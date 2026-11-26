import fs from 'node:fs'
import path from 'node:path'
import { extractMvId } from './extractor'
import {
  batchInsertLibrary,
  getAllFilePathsForRoots,
  getMvIdsToDeactivateForPaths,
  deleteLibraryByPaths,
  getFilePathsByDirPath,
  getAllUniqueDirPathsForRoots,
  deleteLibraryByDirPaths,
  getScanDoneMvIdsToDeactivate,
} from '../db'
import { Menu } from 'electron'
import type { BrowserWindow } from 'electron'
import { MEDIA_EXTENSIONS, SCAN_CHUNK } from '../../src/config'

function setMenuEnabled(enabled: boolean): void {
  const menu = Menu.getApplicationMenu()
  if (!menu) return
  menu.items.forEach((item) => { item.enabled = enabled })
}

const MEDIA_EXT = new Set(MEDIA_EXTENSIONS)

type MediaFile = { filePath: string; fileSize: number }

async function collectMediaFiles(
  rootPaths: string[],
  onFolder?: (folder: string) => void
): Promise<MediaFile[]> {
  const results: MediaFile[] = []
  for (const root of rootPaths) {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(root, { recursive: true, withFileTypes: true })
    } catch {
      continue
    }
    let lastFolder = ''
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).slice(1).toLowerCase()
      if (!MEDIA_EXT.has(ext)) continue
      const parentPath = (entry as fs.Dirent & { parentPath?: string; path?: string }).parentPath
        ?? (entry as fs.Dirent & { parentPath?: string; path?: string }).path
        ?? root
      if (parentPath !== lastFolder) {
        lastFolder = parentPath
        onFolder?.(parentPath)
      }
      const filePath = path.join(parentPath, entry.name)
      let fileSize = 0
      try {
        const stat = await fs.promises.stat(filePath)
        fileSize = stat.size
      } catch { /* keep 0 if stat fails */ }
      results.push({ filePath, fileSize })
    }
  }
  return results
}

const CHUNK_SIZE = SCAN_CHUNK

export async function runScan(
  rootPaths: string[],
  win: BrowserWindow | null,
): Promise<void> {
  if (!rootPaths.length) return

  // Step 1: collect files — show the current folder in the UI whenever it changes
  const files = await collectMediaFiles(rootPaths, (folder) => {
    win?.webContents.send('library-scan-preparing', { folder })
  })

  const total = files.length
  if (total === 0) return

  // Step 2: notify that the bulk insert is starting
  win?.webContents.send('library-scan-start', { total })

  // Step 3: bulk insert in chunks of 5000
  for (let i = 0; i < files.length; i += CHUNK_SIZE) {
    const chunk = files.slice(i, i + CHUNK_SIZE).map(({ filePath, fileSize }) => {
      const dirPath  = path.dirname(filePath)
      const fileName = path.basename(filePath)
      const mvId     = extractMvId(fileName)
      return {
        file_path: filePath,
        dir_path:  dirPath,
        file_name: fileName,
        file_size: fileSize,
        mv_id:     mvId,
        status:    mvId ? 'scan_pending' : 'no_mv_id',
      }
    })
    batchInsertLibrary(chunk)
    win?.webContents.send('library-scan-progress', {
      done: Math.min(i + CHUNK_SIZE, total),
      total,
    })
  }
}

export function runScanInBackground(
  rootPaths: string[],
  win: BrowserWindow | null,
  onComplete?: () => void
): void {
  setMenuEnabled(false)

  if (win && !win.isDestroyed()) {
    win.webContents.send('library-scan-preparing', { folder: '' })
  }

  // Start the scan after the loading UI has rendered
  setTimeout(() =>
    runScan(rootPaths, win)
      .then(async () => {
        setMenuEnabled(true)
        if (win && !win.isDestroyed()) {
          win.webContents.send('library-scan-complete', {})
        }
        await new Promise<void>(resolve => setTimeout(resolve, 500))
        onComplete?.()
      })
      .catch(async () => {
        setMenuEnabled(true)
        if (win && !win.isDestroyed()) {
          win.webContents.send('library-scan-complete', {})
        }
        await new Promise<void>(resolve => setTimeout(resolve, 500))
        onComplete?.()
      }),
  1000)
}

/**
 * On app start, compare disk and DB and apply files that changed while the app was offline.
 * - Added files (on disk, missing from DB) → insert as scan_pending
 * - Deleted files (in DB, missing from disk) → delete from DB and call the deactivation API
 * Even when nothing changed, finish through the same path and invoke the completion callback.
 */
export function runStartupDiffScanInBackground(
  rootPaths: string[],
  win: BrowserWindow | null,
  deactivateFn: (mvIds: string[]) => Promise<void>,
  onComplete?: () => void,
  label = 'Check Change'
): void {
  if (!rootPaths.length) {
    onComplete?.()
    return
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('library-scan-preparing', { label, folder: '' })
  }

  const run = async () => {
    // 1. Collect media files from disk
    const diskFiles = await collectMediaFiles(rootPaths, (folder) => {
      win?.webContents.send('library-scan-preparing', { label, folder })
    })
    const diskPathSet = new Set(diskFiles.map(f => f.filePath))

    // 2. Collect file_path rows for this root from the DB
    const dbPaths = getAllFilePathsForRoots(rootPaths)
    const dbPathSet = new Set(dbPaths)

    // 3. Compute the diff
    const added   = diskFiles.filter(f => !dbPathSet.has(f.filePath))
    const removed = dbPaths.filter(p => !diskPathSet.has(p))

    // 4. Deleted files: deactivate, then delete from the DB
    if (removed.length) {
      const mvIds = getMvIdsToDeactivateForPaths(removed)
      deleteLibraryByPaths(removed)
      if (mvIds.length) await deactivateFn(mvIds).catch(console.error)
    }

    // 5. Added files: insert as scan_pending
    if (added.length) {
      const chunk = added.map(({ filePath, fileSize }) => {
        const dirPath  = path.dirname(filePath)
        const fileName = path.basename(filePath)
        const mvId     = extractMvId(fileName)
        return {
          file_path: filePath,
          dir_path:  dirPath,
          file_name: fileName,
          file_size: fileSize,
          mv_id:     mvId,
          status:    mvId ? 'scan_pending' : 'no_mv_id',
        }
      })
      batchInsertLibrary(chunk)
    }
  }

  setTimeout(() =>
    run()
      .catch(err => console.error('[startup-diff] error:', err))
      .finally(() => onComplete?.()),
  500)
}

/**
 * Quick Scan: inspect files only in directories whose mtime changed since the last scan.
 * Phase 1: walk the directory tree and collect directories with mtime > lastScanTs
 * Phase 2: compare files in those directories with the DB (add/delete)
 * Phase 3: bulk-delete directories that are in the DB but gone from disk
 */
export async function runQuickScan(
  rootPaths: string[],
  lastScanTs: number,
  win: BrowserWindow | null,
  deactivateFn: (mvIds: string[]) => Promise<void>,
): Promise<void> {
  if (!rootPaths.length) return

  // Phase 1: walk the directory tree and collect changed directories by mtime
  const discoveredDirs = new Set<string>()
  const changedDirs: string[] = []

  for (const root of rootPaths) {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(root, { recursive: true, withFileTypes: true })
    } catch { continue }

    // Also inspect the root itself
    try {
      const rootStat = await fs.promises.stat(root)
      discoveredDirs.add(root)
      if (rootStat.mtimeMs > lastScanTs) changedDirs.push(root)
    } catch { continue }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const parentPath = (entry as fs.Dirent & { parentPath?: string; path?: string }).parentPath
        ?? (entry as fs.Dirent & { parentPath?: string; path?: string }).path
        ?? root
      const dirPath = path.join(parentPath, entry.name)
      discoveredDirs.add(dirPath)
      try {
        const stat = await fs.promises.stat(dirPath)
        if (stat.mtimeMs > lastScanTs) changedDirs.push(dirPath)
      } catch { /* ignore stat failures */ }
    }
  }

  win?.webContents.send('library-scan-preparing', { label: 'Quick Scan', folder: `${changedDirs.length} changed folders` })

  // Phase 2: inspect files only in changed directories
  const allAdded: MediaFile[] = []
  const allRemoved: string[] = []

  for (const dirPath of changedDirs) {
    win?.webContents.send('library-scan-preparing', { label: 'Quick Scan', folder: dirPath })

    // Collect media files in this directory from disk (non-recursive)
    let dirEntries: fs.Dirent[]
    try {
      dirEntries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    } catch { continue }

    const diskFiles = new Map<string, number>()
    for (const entry of dirEntries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).slice(1).toLowerCase()
      if (!MEDIA_EXT.has(ext)) continue
      const filePath = path.join(dirPath, entry.name)
      let fileSize = 0
      try {
        const stat = await fs.promises.stat(filePath)
        fileSize = stat.size
      } catch { /* 0 if stat fails */ }
      diskFiles.set(filePath, fileSize)
    }

    // File list for this dir_path from the DB
    const dbFilePaths = getFilePathsByDirPath(dirPath)
    const dbPathSet = new Set(dbFilePaths)

    // Added files
    for (const [filePath, fileSize] of diskFiles) {
      if (!dbPathSet.has(filePath)) {
        allAdded.push({ filePath, fileSize })
      }
    }

    // Deleted files
    for (const dbPath of dbFilePaths) {
      if (!diskFiles.has(dbPath)) {
        allRemoved.push(dbPath)
      }
    }
  }

  // Phase 3: detect deleted directories
  const dbDirPaths = getAllUniqueDirPathsForRoots(rootPaths)
  const deletedDirs = dbDirPaths.filter(d => !discoveredDirs.has(d))

  if (deletedDirs.length) {
    const mvIds = getScanDoneMvIdsToDeactivate(deletedDirs)
    deleteLibraryByDirPaths(deletedDirs)
    if (mvIds.length) await deactivateFn(mvIds).catch(console.error)
  }

  // Handle deleted files
  if (allRemoved.length) {
    const mvIds = getMvIdsToDeactivateForPaths(allRemoved)
    deleteLibraryByPaths(allRemoved)
    if (mvIds.length) await deactivateFn(mvIds).catch(console.error)
  }

  // Handle added files
  if (allAdded.length) {
    const items = allAdded.map(({ filePath, fileSize }) => {
      const dirPath  = path.dirname(filePath)
      const fileName = path.basename(filePath)
      const mvId     = extractMvId(fileName)
      return {
        file_path: filePath,
        dir_path:  dirPath,
        file_name: fileName,
        file_size: fileSize,
        mv_id:     mvId,
        status:    mvId ? 'scan_pending' : 'no_mv_id',
      }
    })
    batchInsertLibrary(items)
  }
}

export function runQuickScanInBackground(
  rootPaths: string[],
  lastScanTs: number,
  win: BrowserWindow | null,
  deactivateFn: (mvIds: string[]) => Promise<void>,
  onComplete?: () => void,
): void {
  if (!rootPaths.length) {
    onComplete?.()
    return
  }

  setMenuEnabled(false)

  if (win && !win.isDestroyed()) {
    win.webContents.send('library-scan-preparing', { label: 'Quick Scan', folder: '' })
  }

  setTimeout(() =>
    runQuickScan(rootPaths, lastScanTs, win, deactivateFn)
      .then(async () => {
        setMenuEnabled(true)
        if (win && !win.isDestroyed()) {
          win.webContents.send('library-scan-complete', {})
        }
        await new Promise<void>(resolve => setTimeout(resolve, 500))
        onComplete?.()
      })
      .catch(async (err) => {
        console.error('[quick-scan] error:', err)
        setMenuEnabled(true)
        if (win && !win.isDestroyed()) {
          win.webContents.send('library-scan-complete', {})
        }
        await new Promise<void>(resolve => setTimeout(resolve, 500))
        onComplete?.()
      }),
  500)
}
