import { Worker } from 'worker_threads'
import path from 'node:path'
import fs from 'node:fs'
import type { BrowserWindow } from 'electron'
import { extractMvId } from './extractor'
import {
  insertLibraryItem,
  deleteLibraryByPath,
  deleteLibraryByRoot,
  getLibraryItemByPath,
  getLibraryItemsSameNameDifferentPath,
  resetLibraryItemToPending,
  getMvIdForDeactivation,
  getScanDoneMvIdsToDeactivate,
  getAllFilePathsForRoots,
  getMvIdsToDeactivateForPaths,
  deleteLibraryByPaths,
} from '../db'
import { MEDIA_EXTENSIONS } from '../../src/config'

// ── Worker thread source (inline string) ───────────────────────
//
// Run fs.watch on a worker thread so the main thread's event loop stays isolated.
// Even if the OS delivers thousands of IOCP completions during a download, only the worker handles them,
// and the main thread receives a single message once the file has stabilized.
//
// eval: true runs it in Node's default CJS context, so require() is available
// MEDIA_EXTENSIONS is injected as a string from the config value at build time.
const WATCHER_WORKER_CODE = `
const { workerData, parentPort } = require('worker_threads')
const fs   = require('fs')
const path = require('path')

// ── Constants ─────────────────────────────────────────────────
const MEDIA_EXT       = new Set(${JSON.stringify(MEDIA_EXTENSIONS)})
const KNOWN_TEMP_EXT  = new Set(['crdownload', 'part', 'tmp', 'temp', 'downloading', 'opdownload', 'partial', '!ut', '!qb'])
const FILE_INITIAL_MS = 2000
const FILE_POLL_MS    = 3000

// ── State ─────────────────────────────────────────────────────
const activeWriteFiles = new Map()   // filePath -> rootPath
const pendingFileTimers = new Map()  // filePath -> timer
const dirWatchers = new Map()        // dirPath  -> FSWatcher

// ── File-stability polling ─────────────────────────────────────

function scheduleFileEvent(filePath, rootPath) {
  if (activeWriteFiles.has(filePath)) return
  activeWriteFiles.set(filePath, rootPath)
  const t = setTimeout(() => {
    pendingFileTimers.delete(filePath)
    pollFileUntilStable(filePath)
  }, FILE_INITIAL_MS)
  pendingFileTimers.set(filePath, t)
}

function releaseFileLock(filePath) {
  activeWriteFiles.delete(filePath)
}

async function statSize(filePath) {
  try { return (await fs.promises.stat(filePath)).size }
  catch { return null }
}

async function pollFileUntilStable(filePath) {
  const size1 = await statSize(filePath)
  if (size1 === null) {
    releaseFileLock(filePath)
    parentPort.postMessage({ type: 'file-deleted', filePath })
    return
  }
  await new Promise(r => setTimeout(r, FILE_POLL_MS))
  const size2 = await statSize(filePath)
  if (size2 === null) {
    releaseFileLock(filePath)
    parentPort.postMessage({ type: 'file-deleted', filePath })
    return
  }
  if (size1 !== size2) {
    const t = setTimeout(() => {
      pendingFileTimers.delete(filePath)
      pollFileUntilStable(filePath)
    }, FILE_POLL_MS)
    pendingFileTimers.set(filePath, t)
    return
  }
  releaseFileLock(filePath)
  parentPort.postMessage({ type: 'file-stable', filePath, fileSize: size2 })
}

// ── Per-directory watchers ─────────────────────────────────────
//
// fs.watch(rootPath, { recursive: true }) on Windows often reports filename as null
// or only a partial path for events in subfolders.
// Registering a non-recursive watcher on each directory means
// filename is always just the immediate file or folder name, which is reliable.

// Remove the watcher for dirPath and every watcher under it
function removeDirWatchers(dirPath) {
  const prefix = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep
  for (const [p, w] of dirWatchers) {
    if (p === dirPath || p.startsWith(prefix)) {
      try { w.close() } catch {}
      dirWatchers.delete(p)
    }
  }
}

// Register a non-recursive watcher on a single directory
function watchDir(dirPath, rootPath) {
  if (dirWatchers.has(dirPath)) return
  let watcher
  try {
    watcher = fs.watch(dirPath, { persistent: true }, (_event, filename) => {
      if (!filename) return
      const fullPath = path.join(dirPath, String(filename))
      const ext = path.extname(String(filename)).slice(1).toLowerCase()
      const isMedia = MEDIA_EXT.has(ext)

      if (KNOWN_TEMP_EXT.has(ext)) return
      if (activeWriteFiles.has(fullPath)) return

      if (isMedia) {
        // Media file: detect add/delete/change via stability polling
        scheduleFileEvent(fullPath, rootPath)
        return
      }

      // Non-media (directory, or a folder whose name starts with a dot): decide with stat
      setTimeout(async () => {
        let stat = null
        try { stat = await fs.promises.stat(fullPath) } catch {}

        if (stat === null) {
          // Path is gone: if a watcher exists for this name, the folder was deleted
          if (dirWatchers.has(fullPath)) {
            parentPort.postMessage({ type: 'dir-deleted', dirPath: fullPath })
            removeDirWatchers(fullPath)
          }
          // If it was a file, polling is already handling it or it is ignored
        } else if (stat.isDirectory()) {
          // New or moved directory: add a watcher and look for media files
          await watchNewDirTree(fullPath, rootPath)
        }
      }, 300)
    })
    watcher.on('error', () => { dirWatchers.delete(dirPath) })
    dirWatchers.set(dirPath, watcher)
  } catch (err) {
    console.error('[watcher-worker] watchDir failed:', dirPath, err.message)
  }
}

// New directory tree: add watchers and scheduleFileEvent for media files inside
async function watchNewDirTree(dirPath, rootPath) {
  watchDir(dirPath, rootPath)
  let entries
  try { entries = await fs.promises.readdir(dirPath, { withFileTypes: true }) }
  catch { return }
  for (const entry of entries) {
    const child = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      await watchNewDirTree(child, rootPath)
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).slice(1).toLowerCase()
      if (MEDIA_EXT.has(ext)) scheduleFileEvent(child, rootPath)
    }
  }
}

// ── Init: register watchers on the existing directory tree (no file scan) ───

async function initWatchersForRoot(rootPath) {
  watchDir(rootPath, rootPath)
  let entries
  try {
    entries = await fs.promises.readdir(rootPath, { recursive: true, withFileTypes: true })
  } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const parentPath = entry.parentPath ?? entry.path ?? rootPath
    watchDir(path.join(parentPath, entry.name), rootPath)
  }
}

;(async () => {
  for (const rootPath of workerData.roots) {
    await initWatchersForRoot(rootPath)
  }
})()
`

// ── Batched events ─────────────────────────────────────────────
type WatchEvent = { type: 'added' | 'updated' | 'removed'; payload: unknown }
const BATCH_DELAY = 400

let batchTimer: ReturnType<typeof setTimeout> | null = null
let pendingEvents: WatchEvent[] = []
let currentWin: BrowserWindow | null = null
let onNewPendingCb: (() => void) | null = null
let onNeedDeactivateCb: ((mvIds: string[]) => void) | null = null

let watcherWorker: Worker | null = null
let watcherRootPaths: string[] = []

// ── Flush the batch ─────────────────────────────────────────────

function flushBatch() {
  if (!pendingEvents.length) return
  const events = pendingEvents.splice(0)
  if (!currentWin || currentWin.isDestroyed()) return

  const added   = events.filter(e => e.type === 'added').map(e => e.payload)
  const updated = events.filter(e => e.type === 'updated').map(e => e.payload)
  const removed = events.filter(e => e.type === 'removed').map(e => e.payload)

  if (added.length)   currentWin.webContents.send('watch-files-added',   added)
  if (updated.length) currentWin.webContents.send('watch-files-updated', updated)
  if (removed.length) currentWin.webContents.send('watch-files-removed', removed)
}

function scheduleBatch() {
  if (batchTimer) clearTimeout(batchTimer)
  batchTimer = setTimeout(flushBatch, BATCH_DELAY)
}

function pushEvent(event: WatchEvent) {
  const payload = event.payload as { file_path?: string }
  if (payload?.file_path) {
    const idx = pendingEvents.findIndex(
      e => (e.payload as { file_path?: string }).file_path === payload.file_path
    )
    if (idx !== -1) {
      const existing = pendingEvents[idx]
      if (existing.type === 'added' && event.type === 'updated') {
        pendingEvents[idx] = { type: 'added', payload: event.payload }
        scheduleBatch()
        return
      }
      pendingEvents.splice(idx, 1)
    }
  }
  pendingEvents.push(event)
  scheduleBatch()
}

// ── File handling (main thread) ─────────────────────────────────

function handleFileDeletion(filePath: string): void {
  try {
    const mvId = getMvIdForDeactivation(filePath)
    deleteLibraryByPath(filePath)
    pushEvent({ type: 'removed', payload: { file_path: filePath } })
    if (mvId) onNeedDeactivateCb?.([mvId])
  } catch (err) {
    console.error('[watcher] handleFileDeletion error:', filePath, err)
  }
}

function handleDirDeletion(dirPath: string): void {
  try {
    const mvIds = getScanDoneMvIdsToDeactivate([dirPath])
    deleteLibraryByRoot(dirPath)
    pushEvent({ type: 'removed', payload: { dir_path: dirPath } })
    if (mvIds.length) onNeedDeactivateCb?.(mvIds)
  } catch (err) {
    console.error('[watcher] handleDirDeletion error:', dirPath, err)
  }
}

// When the worker sends root-reconcile (for example a filename=null event):
// Check every file path stored for that root and drop rows whose files no longer exist.
async function handleRootReconcile(rootPath: string): Promise<void> {
  try {
    const allPaths = getAllFilePathsForRoots([rootPath])
    if (!allPaths.length) return
    const missing: string[] = []
    for (const p of allPaths) {
      try { await fs.promises.access(p) }
      catch { missing.push(p) }
    }
    if (!missing.length) return
    const mvIds = getMvIdsToDeactivateForPaths(missing)
    deleteLibraryByPaths(missing)
    for (const p of missing) {
      pushEvent({ type: 'removed', payload: { file_path: p } })
    }
    if (mvIds.length) onNeedDeactivateCb?.(mvIds)
  } catch (err) {
    console.error('[watcher] handleRootReconcile error:', rootPath, err)
  }
}

async function processFileData(filePath: string, fileSize: number): Promise<void> {
  try {
    const dirPath  = path.dirname(filePath)
    const fileName = path.basename(filePath)
    const newMvId  = extractMvId(fileName)
    const existing = getLibraryItemByPath(filePath)

    // Move B→A: fs.watch can miss a subfolder delete, so remove the orphaned previous path with the same filename
    const root = watcherRootPaths.find(
      (r) => filePath === r || filePath.startsWith(r + path.sep) || filePath.startsWith(r + '/')
    )
    if (root) {
      const staleItems = getLibraryItemsSameNameDifferentPath(fileName, filePath, root)
      for (const stale of staleItems) {
        try {
          if (fs.existsSync(stale.file_path)) continue
        } catch {
          continue
        }
        const mvId = getMvIdForDeactivation(stale.file_path)
        deleteLibraryByPath(stale.file_path)
        pushEvent({ type: 'removed', payload: { file_path: stale.file_path } })
        if (mvId) onNeedDeactivateCb?.([mvId])
      }
    }

    let item
    if (existing && existing.mv_id !== newMvId) {
      item = resetLibraryItemToPending(filePath, {
        dir_path: dirPath, file_name: fileName, file_size: fileSize, mv_id: newMvId,
      })
    } else {
      item = insertLibraryItem({
        file_path: filePath, dir_path: dirPath, file_name: fileName,
        file_size: fileSize, mv_id: newMvId, mv_no: null,
        status: newMvId ? 'scan_pending' : 'no_mv_id',
      })
    }

    const isNew = !existing
    pushEvent({ type: isNew ? 'added' : 'updated', payload: item })
    if (item.status === 'scan_pending') onNewPendingCb?.()
  } catch (err) {
    console.error('[watcher] processFileData error:', filePath, err)
  }
}

// ── Worker thread management ───────────────────────────────────

type WorkerMsg =
  | { type: 'file-stable'; filePath: string; fileSize: number }
  | { type: 'file-deleted'; filePath: string }
  | { type: 'dir-deleted'; dirPath: string }
  | { type: 'root-reconcile'; rootPath: string }

function spawnWorker(rootPaths: string[]): void {
  watcherRootPaths = rootPaths
  watcherWorker = new Worker(WATCHER_WORKER_CODE, {
    eval: true,
    workerData: { roots: rootPaths },
  })

  watcherWorker.on('message', async (msg: WorkerMsg) => {
    switch (msg.type) {
      case 'file-stable':
        await processFileData(msg.filePath, msg.fileSize)
        break
      case 'file-deleted':
        handleFileDeletion(msg.filePath)
        break
      case 'dir-deleted':
        handleDirDeletion(msg.dirPath)
        break
      case 'root-reconcile':
        await handleRootReconcile(msg.rootPath)
        break
    }
  })

  watcherWorker.on('error', (err) => {
    console.error('[watcher] worker error:', err)
  })
}

// ── Public API ─────────────────────────────────────────────────

export function startWatcher(
  rootPaths: string[],
  win: BrowserWindow | null,
  onNewPending?: () => void,
  onNeedDeactivate?: (mvIds: string[]) => void,
  onProgress?: (current: number, total: number, folder: string) => void
): void {
  stopWatcher()
  if (!rootPaths.length) return

  currentWin         = win
  onNewPendingCb     = onNewPending    ?? null
  onNeedDeactivateCb = onNeedDeactivate ?? null

  onProgress?.(rootPaths.length, rootPaths.length, '')
  spawnWorker(rootPaths)
}

export function stopWatcher(): void {
  if (watcherWorker) {
    watcherWorker.terminate()
    watcherWorker = null
  }
  watcherRootPaths = []
  if (batchTimer) { clearTimeout(batchTimer); batchTimer = null }
  pendingEvents = []
  currentWin = null
}

export function updateWatcherPaths(
  rootPaths: string[],
  win: BrowserWindow | null,
  onNewPending?: () => void,
  onNeedDeactivate?: (mvIds: string[]) => void,
  onProgress?: (current: number, total: number, folder: string) => void
): void {
  startWatcher(rootPaths, win, onNewPending, onNeedDeactivate, onProgress)
}
