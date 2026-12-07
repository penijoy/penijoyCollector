import { app, BrowserWindow, ipcMain, session, Menu, shell, dialog, Tray, nativeImage, protocol, screen } from 'electron'

// Avoid GPU cache errors (error code 0x5)
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
// Suppress the DevTools CDP Autofill.enable unsupported error (Electron 30 vs DevTools version mismatch)
app.commandLine.appendSwitch('disable-features', 'PasswordManagerRedesign,AutofillServerCommunication,Autofill')
import { loginWithBrowserWindow } from './services/auth'
import { checkAuthStatus, apiFetch, COLLECTOR_UA, BASE_URL, setAuthFailureHandler, notifyAuthFailure, isAuthFailureResponse, resetAuthFailureState, fetchMovieView, searchActorsAutocomplete, fetchCategorySceneTree, fetchCategoryScenePath, searchCategoryScene, registerScene, fetchMyScenes, deleteMyScene, fetchMarkerNav } from './services/api'
import { APP_VERSION, SCENE_AI_FRAMES_MAX, SCENE_TIMELINE_THUMB_MAX_WIDTH, SYNC_CHUNK, QUICK_SCAN_STARTUP_INTERVAL_MS } from '../src/config'
import { runScanInBackground, runStartupDiffScanInBackground, runQuickScanInBackground } from './services/scanner'
import { initDb, getLibraryPage, getLibraryCount, getLibraryStatusCounts, searchLibrary, deleteLibraryByRoot, deleteLibraryByPath, getMvIdForDeactivation, getPendingMvIds, getStaleNoResultMvIds, batchSetMovieActive, getLibraryItemsByMvIds, syncFromServerLibrary, getScanDoneMvIdsToDeactivate, getDb, getLibraryItemById, getLibraryItemByPath, getSceneEditorState, saveSceneEditorState, rememberLibraryDuration, replaceLibraryFile } from './db'
import { startWatcher, stopWatcher, updateWatcherPaths } from './services/watcher'
import { startLocalServer, stopLocalServer, notifySceneRegistered, notifySceneDeleted, registerCollectorLan } from './services/localServer'
import { type NavFilter, configureSceneEditor, applyFormCategoriesToOpenMarker, clearOpenMarkerContext, closeMarkerCategoryWindow, getMarkerCategoryLibraryId, getSceneMediaInfo, isMarkerCategoryWindowOpen, openMarkerCategoryWindow, openMarkerNavPicker, openMarkerPerformerWindow, openSceneEditor, refreshOpenMarkerCast, swapSceneEditorFile, setMarkerCategoryUrlIdx, syncOpenMarkerContext, updateMarkerCategoryPlayhead } from './services/sceneEditor'
import { closeMpv, grabMpvFrame, openMpv, openMpvPreview, pauseMpv, playMpv, seekMpv, setMpvShown, setMpvVolume, stopMpvPreview, updateMpvBounds, type MpvBounds } from './services/mpvPlayer'
import { configureMarkerSync, loadEditorMarkers, addServerMarker, removeServerMarkers, purgeFileMarkers, cancelMarkerSync, moveFileMarkers } from './services/markerSync'
import { configureMediaProxy, prepareProxy, getProxyPath, deleteProxyCache, isFfmpegAvailable, listProxyQueue, onProxyQueueChange, cancelProxyJob, retryProxyJob, removeProxyJobs, setOriginalReplacer, type OriginalReplacer, type ProxyProgress } from './services/mediaProxy'
import { captureSceneFrame, captureSceneEndFrame, captureSceneFrames, isSceneCaptureAvailable, type SceneCaptureProgress } from './services/sceneCapture'
import { encodeSceneClip, isSceneExportAvailable, type SceneEncodeProgress } from './services/sceneExport'
import { unlinkMediaFile } from './services/unlinkFile'
import { buildDefaultSceneAiSampleTimes } from './services/sceneAiSuggest'
import { getWindowState, trackWindowState } from './services/windowState'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import path from 'node:path'
import fs from 'node:fs'

function isValidSceneAiSampleTimes(
  value: unknown,
  startSec: number,
  endSec: number,
): value is number[] {
  return Array.isArray(value)
    && value.length >= 1
    && value.length <= SCENE_AI_FRAMES_MAX
    && value.every(
      (timeSec) =>
        typeof timeSec === 'number'
        && Number.isFinite(timeSec)
        && timeSec >= startSec
        && timeSec <= endSec,
    )
}

// The media:// custom protocol must be declared privileged before app.whenReady().
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
    },
  },
])

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
;(global as unknown as { __filename?: string }).__filename = __filename

// The built directory structure
//
// ??????????dist
// ?????????? index.html
// ????
// ????????dist-electron
// ?????????? main.js
// ?????????? preload.mjs
//
process.env.APP_ROOT = path.join(__dirname, '..')

export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

/**
 * Penijoy ??? ??? (persist:penijoy).
 * - BrowserWindow ?????????????? ?? ???????
 * - ??? apiFetch() ??? ????? ?????? ?? ??? ???
 * - Chromium ?????? ??? ??? ??Cloudflare TLS ???????????
 */
export let penijoySession: ReturnType<typeof session.fromPartition>

// ── Custom protocol (penijoycollector://) ──────────────────────────────────
const PROTOCOL = 'penijoycollector'
if (app.isPackaged) {
  app.setAsDefaultProtocolClient(PROTOCOL)
} else {
  app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
}

// Single-instance lock. A normal second launch replaces the running process
// (so a new build or a fresh start wins). A penijoycollector:// launch only
// notifies the running instance and then exits.
// The loser cannot take the lock later, so it relaunches until the previous
// process has exited and released the lock. The attempt cap stops a loop if
// that process never quits.
const protocolLaunch = process.argv.some((arg) => arg.startsWith(`${PROTOCOL}://`))
const gotTheLock = app.requestSingleInstanceLock({ replace: !protocolLaunch })
if (!gotTheLock) {
  if (protocolLaunch) {
    app.quit()
  } else {
    const prev = process.argv.find((arg) => arg.startsWith('--pj-replace='))
    const attempt = prev ? Number.parseInt(prev.slice('--pj-replace='.length), 10) : 0
    if (!Number.isFinite(attempt) || attempt >= 25) {
      app.exit(1)
    } else {
      setTimeout(() => {
        const args = process.argv.slice(1).filter((arg) => !arg.startsWith('--pj-replace='))
        args.push(`--pj-replace=${attempt + 1}`)
        app.relaunch({ args })
        app.exit(0)
      }, 350)
    }
  }
}

let win: BrowserWindow | null
let tray: Tray | null = null
let isSyncing     = false
let isScanRunning = false
let forceQuit     = false
let replaceQuitStarted = false

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
let lastClosedPath = '' // set after the userData path is known
let settingsPath   = '' // set after the userData path is known

const readSettings = (): Record<string, unknown> => {
  if (!settingsPath) return {}
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8')
    const o = JSON.parse(raw)
    return typeof o === 'object' && o !== null ? o : {}
  } catch {
    return {}
  }
}

const writeSettings = (o: Record<string, unknown>): void => {
  if (!settingsPath) return
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(o, null, 2), 'utf8')
}

function saveLastClosedTime() {
  if (!lastClosedPath) return
  try { fs.writeFileSync(lastClosedPath, JSON.stringify({ ts: Date.now() })) } catch { /* ignore */ }
}

function getLastClosedAge(): number {
  if (!lastClosedPath) return 0
  try {
    const data = JSON.parse(fs.readFileSync(lastClosedPath, 'utf-8'))
    if (typeof data.ts === 'number') return Date.now() - data.ts
  } catch { /* missing file = first run */ }
  return 0
}

function saveLastScanTimestamp(): void {
  const o = readSettings()
  o.lastScanTimestamp = Date.now()
  writeSettings(o)
}

function getLastScanTimestamp(): number | null {
  const o = readSettings()
  return typeof o.lastScanTimestamp === 'number' ? o.lastScanTimestamp : null
}

function getScreenshotDir(settings: Record<string, unknown>): string {
  return typeof settings.markerScreenshotDir === 'string' && settings.markerScreenshotDir
    ? settings.markerScreenshotDir
    : path.join(app.getPath('pictures'), 'Penijoy Markers')
}

function getProxyCacheDir(settings: Record<string, unknown>): string {
  return typeof settings.proxyCacheDir === 'string' && settings.proxyCacheDir
    ? settings.proxyCacheDir
    : path.join(app.getPath('userData'), 'scene-cache')
}

function getReplaceOriginal(settings: Record<string, unknown>): boolean {
  return settings.replaceOriginalAfterEncode === true
}

// Quest encode finished next to the source: send the original to the Recycle Bin and keep the same library row.
// The folder watcher polls 2s after a change, so the row already points at the new path when it looks.
const replaceOriginalFile: OriginalReplacer = async (id, srcPath, encodedPath, durationSec) => {
  const before = getLibraryItemById(id)
  if (!before || before.file_path !== srcPath) throw new Error('Library file changed during encoding')
  const finalPath = path.join(path.dirname(srcPath), path.parse(srcPath).name + '.mp4')
  if (finalPath.toLowerCase() !== srcPath.toLowerCase() && fs.existsSync(finalPath)) {
    throw new Error(`File already exists: ${finalPath}`)
  }
  await shell.trashItem(srcPath)
  await fs.promises.rename(encodedPath, finalPath)
  const fileSize = (await fs.promises.stat(finalPath)).size
  replaceLibraryFile(id, finalPath, fileSize, durationSec)
  void moveFileMarkers(before, fileSize, durationSec).catch((err) => {
    console.error('[replaceOriginal] marker move failed:', finalPath, err)
  })
  if (win && !win.isDestroyed()) {
    win.webContents.send('library-file-replaced', {
      id,
      file_path: finalPath,
      file_name: path.basename(finalPath),
      file_size: fileSize,
      duration_sec: durationSec,
    })
  }
  return finalPath
}

type PlayerMode = 'penijoy' | 'system'

function getPlayerMode(settings: Record<string, unknown>): PlayerMode {
  return settings.playerMode === 'system' ? 'system' : 'penijoy'
}

function getPlayerVolume(settings: Record<string, unknown>): { volume: number; muted: boolean } {
  const v = typeof settings.playerVolume === 'number' ? settings.playerVolume : 100
  return {
    volume: Math.max(0, Math.min(100, Math.round(v))),
    muted: settings.playerMuted === true,
  }
}

/** Play a library item with the configured player. When startSec is set, always use Penijoy Player regardless of settings (the system player cannot seek to a start time) */
async function playLibraryItem(id: number, startSec?: number, endSec?: number, navMrNo?: number): Promise<{ ok: boolean; error?: string }> {
  const row = getLibraryItemById(id)
  if (!row) return { ok: false, error: 'File not found' }
  if (startSec === undefined && getPlayerMode(readSettings()) === 'system') {
    const errMsg = await shell.openPath(row.file_path)
    return errMsg ? { ok: false, error: errMsg } : { ok: true }
  }
  return openSceneEditor(id, penijoySession, { playOnly: true, startSec, endSec, navMrNo })
}

/** Member markers with a local file (matched by mv_no + file size) */
async function loadLocalNavMarkers() {
  const r = await fetchMarkerNav(penijoySession)
  if (!r.ok) return { ok: false as const, error: r.error }
  const files = getDb()
    .prepare(`SELECT id, mv_no, file_size FROM library WHERE mv_no > 0 AND file_size > 0 ORDER BY id`)
    .all() as { id: number; mv_no: number; file_size: number }[]
  const fileByKey = new Map<string, number>()
  for (const f of files) {
    const key = `${f.mv_no}:${f.file_size}`
    if (!fileByKey.has(key)) fileByKey.set(key, f.id)
  }
  const markers = r.markers.flatMap((m) => {
    const fileId = fileByKey.get(`${m.mv_no}:${m.src_file_size_bytes}`)
    return fileId ? [{ ...m, file_id: fileId }] : []
  })
  return { ok: true as const, markers, actresses: r.actresses, categories: r.categories }
}

/** Web MY MARKER "PLAY MARKERS": open the player on a matching local marker with these navigation filters */
async function playNavMarkers(filter: NavFilter): Promise<{ ok: boolean; error?: string }> {
  const r = await loadLocalNavMarkers()
  if (!r.ok) return { ok: false, error: r.error }
  const pool = r.markers.filter((m) => {
    if (filter.actresses.length && !m.actresses.some((a) => filter.actresses.includes(a))) return false
    if (!filter.categories.length) return true
    return filter.categoryOp === 'and'
      ? filter.categories.every((c) => m.categories.includes(c))
      : filter.categories.some((c) => m.categories.includes(c))
  })
  if (!pool.length) return { ok: false, error: 'No markers match in your local library' }
  // 에디터의 첫 후보와 같은 규칙: 무작위 파일, 그 파일의 가장 이른 마커
  const fileIds = [...new Set(pool.map((m) => m.file_id))]
  const fileId = fileIds[Math.floor(Math.random() * fileIds.length)]!
  const first = pool.filter((m) => m.file_id === fileId).sort((a, b) => a.mr_time_ms - b.mr_time_ms)[0]!
  return openSceneEditor(fileId, penijoySession, {
    playOnly: true,
    startSec: first.mr_time_ms / 1000,
    navMrNo: first.mr_no,
    navFilter: filter,
  })
}
// Async init flag (pendingSyncForce: force value waiting for sync)
let pendingSyncForce: boolean | null = null

// watcher ????????? IPC ?? ???
function makeWatcherProgressCb() {
  return (current: number, total: number, folder: string) => {
    if (!win || win.isDestroyed()) return
    if (!folder && current >= total) {
      win.webContents.send('watcher-init-complete', {})
    } else {
      win.webContents.send('watcher-init-progress', { current, total, folder })
    }
  }
}

// watcher??? ??scan_pending ??? ??? ??5???????? ????????????
let watcherSyncTimer: ReturnType<typeof setTimeout> | null = null
function scheduleSyncAfterWatch() {
  if (watcherSyncTimer) clearTimeout(watcherSyncTimer)
  watcherSyncTimer = setTimeout(() => {
    watcherSyncTimer = null
    runMovieSyncLoop(true)
  }, 5000)
}

async function deactivateMvIds(
  mvIds: string[],
  progressCb?: (done: number, total: number) => void
): Promise<void> {
  if (!mvIds.length) return
  const total = mvIds.length
  for (let i = 0; i < total; i += SYNC_CHUNK) {
    const chunk = mvIds.slice(i, i + SYNC_CHUNK)
    const params = new URLSearchParams()
    for (const id of chunk) params.append('mv_ids[]', id)
    params.append('force', 'false')
    try {
      const res = await apiFetch('/index.php?link=page/api/movieActive.json', {
        method: 'POST',
        body: params.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }, penijoySession)
      if (res.ok) {
        try {
          const data = await res.json() as unknown
          if (isAuthFailureResponse(data)) notifyAuthFailure()
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    progressCb?.(Math.min(i + SYNC_CHUNK, total), total)
  }
}

async function runLibraryPull(): Promise<boolean> {
  try {
    const res = await apiFetch(
      '/index.php?link=page/api/movieGetLibrary.json',
      { method: 'GET' }, penijoySession
    )
    if (!res.ok) return false
    const data = await res.json() as unknown
    if (isAuthFailureResponse(data)) { notifyAuthFailure(); return false }
    if (!Array.isArray(data)) return false
    syncFromServerLibrary(data as { mv_id: string; mv_no: number }[])
    return true
  } catch { return false }
}

async function runMovieSyncLoop(force: boolean): Promise<void> {
  if (isSyncing || isScanRunning) {
    // ??? ???????????? ??? ????? ???????
    pendingSyncForce = force
    return
  }
  pendingSyncForce = null
  isSyncing = true

  try {


    while (true) {
      // ??? ????? ??? ?? (?? ?? ? ????)
      if (isScanRunning) {
        pendingSyncForce = force
        break
      }

      const pending = getPendingMvIds()
      const stale   = getStaleNoResultMvIds()
      const mv_ids  = [...new Set([...pending, ...stale])]

      if (!mv_ids.length) break

      win?.webContents.send('library-sync-start', { total: mv_ids.length })

      let serverError = false

      for (let i = 0; i < mv_ids.length; i += SYNC_CHUNK) {
        // ?? ?? ??? ??? ???? ?? ??
        if (isScanRunning) {
          pendingSyncForce = force
          serverError = true  // ?? while ??? ??
          break
        }

        const chunk = mv_ids.slice(i, i + SYNC_CHUNK)
        const params = new URLSearchParams()
        for (const id of chunk) params.append('mv_ids[]', id)
        params.append('force', force ? 'true' : 'false')

        
        let chunkResults: { mv_id: string; mv_no: number }[] = []
        try {
          const res = await apiFetch('/index.php?link=page/api/movieActive.json', {
            method: 'POST',
            body: params.toString(),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          }, penijoySession)

          if (!res.ok) { serverError = true; break }

          const data = await res.json() as unknown
          if (isAuthFailureResponse(data)) { notifyAuthFailure(); serverError = true; break }
          if (!Array.isArray(data)) { serverError = true; break }
          chunkResults = data as { mv_id: string; mv_no: number }[]
        } catch {
          serverError = true
          break
        }

        // ???? ??????? DB ??????
        batchSetMovieActive(chunkResults, chunk)

        // ??????????? ?????? ????????
        const updatedItems = getLibraryItemsByMvIds(chunk)
        win?.webContents.send('library-sync-items-updated', updatedItems)

        win?.webContents.send('library-sync-progress', {
          done: Math.min(i + SYNC_CHUNK, mv_ids.length),
          total: mv_ids.length,
        })
      }

      if (serverError) break
    }
  } finally {
    isSyncing = false
    win?.webContents.send('library-sync-complete', {})
    // ????????????????? ??????? ?????
    if (pendingSyncForce !== null && !isScanRunning) {
      const f = pendingSyncForce
      pendingSyncForce = null
      runMovieSyncLoop(f)
    }
  }
}

/** ??????????????? ???? */
function buildAppMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        {
          label: 'Logout',
          click: () => win?.webContents.send('menu-action', 'logout'),
        },
        { type: 'separator' },
        { label: 'Exit', role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        {
          label: 'Settings',
          click: () => win?.webContents.send('menu-action', 'settings'),
        },
        {
          label: 'Rebuild',
          click: () => win?.webContents.send('menu-action', 'rebuild'),
        },
        {
          label: 'Quick Scan',
          click: () => win?.webContents.send('menu-action', 'quickscan'),
        },
        {
          label: 'Conversion Queue',
          click: () => win?.webContents.send('menu-action', 'queue'),
        },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Go Penijoy',
          click: () => shell.openExternal(BASE_URL),
        },
        {
          label: 'About Penijoy Collector',
          click: () => win?.webContents.send('menu-action', 'about'),
        },
      ],
    },
  ])
}

function getTrayOnClose(settings: Record<string, unknown>): boolean {
  return typeof settings.trayOnClose === 'boolean' ? settings.trayOnClose : true
}

function ensureWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

/**
 * Handle penijoycollector:// URLs.
 * - penijoycollector://open  — bring the app to the foreground
 * - more actions can be added later (play, scan, and so on)
 */
function handleProtocolUrl(url: string): void {
  try {
    const parsed = new URL(url)
    const action = parsed.hostname || parsed.pathname.replace(/^\/+/, '')
    switch (action) {
      case 'open':
      default:
        ensureWindow()
        break
    }
  } catch { /* malformed URL — ignore */ }
}

function showWindowFromTray() {
  ensureWindow()
}

function createTray(iconPath: string) {
  if (tray) return
  const img = nativeImage.createFromPath(iconPath)
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img)
  tray.setToolTip('Penijoy Collector')

  const menu = Menu.buildFromTemplate([
    { label: 'Show', click: showWindowFromTray },
    { type: 'separator' },
    { label: 'Quit', click: () => { forceQuit = true; app.quit() } },
  ])
  tray.setContextMenu(menu)
  tray.on('double-click', showWindowFromTray)
}

function destroyTray() {
  if (tray) { tray.destroy(); tray = null }
}

function createWindow() {
  const state = getWindowState('main', 1200, 675)
  win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    title: `Penijoy Collector ${APP_VERSION}`,
    icon: path.join(process.env.VITE_PUBLIC, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
    },
  })
  if (state.isMaximized) win.maximize()
  trackWindowState(win, 'main')

  win.on('close', (e) => {
    if (forceQuit) return
    const settings = readSettings()
    if (getTrayOnClose(settings)) {
      e.preventDefault()
      win?.hide()
      const iconPath = path.join(process.env.VITE_PUBLIC!, 'icon.png')
      createTray(iconPath)
    }
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
    // Dev mode: open the main window DevTools automatically (detached)
    const mainWin = win
    mainWin.webContents.once('did-finish-load', () => {
      try { mainWin.webContents.openDevTools({ mode: 'detach' }) } catch { /* ignore */ }
    })
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
  const replace = !!additionalData && typeof additionalData === 'object' && (additionalData as { replace?: boolean }).replace === true
  const protocolUrl = argv.find(a => a.startsWith(`${PROTOCOL}://`))
  if (!replace) {
    ensureWindow()
    if (protocolUrl) handleProtocolUrl(protocolUrl)
    return
  }
  if (replaceQuitStarted) return
  replaceQuitStarted = true
  forceQuit = true
  app.quit()
  // beforeunload or the tray close path can stall quit; release the lock by exiting
  setTimeout(() => app.exit(0), 3000)
})

app.on('window-all-closed', () => {
  // If the tray is still alive, keep the app in the background instead of quitting
  if (tray) return
  stopWatcher()
  stopLocalServer()
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(() => {
  if (!gotTheLock) return

  // Hide the app menu (a custom menu is used)
  Menu.setApplicationMenu(null)

  penijoySession = session.fromPartition('persist:penijoy')
  startLocalServer(
    penijoySession,
    () => win,
    mvIds => deactivateMvIds(mvIds),
    playLibraryItem,
    playNavMarkers,
    loadLocalNavMarkers,
  )

  const userData = app.getPath('userData')
  lastClosedPath = path.join(userData, 'last-closed.json')

  const dbPath = path.join(userData, 'penijoy-collector.db')
  initDb(dbPath)

  // Initialize the media proxy (ffmpeg) cache path
  configureMediaProxy(getProxyCacheDir(readSettings()))
  setOriginalReplacer(getReplaceOriginal(readSettings()) ? replaceOriginalFile : null)

  // media://library/<id> — serves the file for the scene editor <video>.
  // Streams the file chosen by prepareProxy (original or proxy MP4) with Range support.
  // <video> seek needs a 206 Partial Content response with Content-Range.
  const MIME_BY_EXT: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/mp4',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
  }
  protocol.handle('media', async (req) => {
    try {
      const url = new URL(req.url)
      if (url.hostname !== 'library') return new Response('Not Found', { status: 404 })
      const idStr = url.pathname.replace(/^\/+/, '')
      const id = parseInt(idStr, 10)
      if (!Number.isFinite(id)) return new Response('Bad Request', { status: 400 })

      const filePath = getProxyPath(id, url.searchParams.has('lan'))
      if (!filePath) return new Response('Proxy not ready', { status: 409 })

      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(filePath)
      } catch {
        return new Response('File Not Found', { status: 404 })
      }

      const fileSize = stat.size
      const ext = path.extname(filePath).toLowerCase()
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'

      const rangeHeader = req.headers.get('range')
      if (rangeHeader) {
        const m = rangeHeader.match(/bytes=(\d*)-(\d*)/)
        if (!m) {
          return new Response('Invalid Range', {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` },
          })
        }
        const startStr = m[1]
        const endStr = m[2]
        const start = startStr ? parseInt(startStr, 10) : 0
        const end = endStr
          ? Math.min(parseInt(endStr, 10), fileSize - 1)
          : fileSize - 1
        if (
          !Number.isFinite(start) || !Number.isFinite(end) ||
          start < 0 || end < 0 || start > end || start >= fileSize
        ) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` },
          })
        }
        const chunkSize = end - start + 1
        const nodeStream = fs.createReadStream(filePath, { start, end })
        const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream
        return new Response(webStream, {
          status: 206,
          headers: {
            'Content-Type': mime,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          },
        })
      }

      const nodeStream = fs.createReadStream(filePath)
      const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream
      return new Response(webStream, {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      })
    } catch (err) {
      return new Response(`Bad Request: ${String(err)}`, { status: 400 })
    }
  })

  // Shared dependencies for creating the scene editor BrowserWindow
  configureSceneEditor({
    viteDevServerUrl: VITE_DEV_SERVER_URL,
    rendererDist: RENDERER_DIST,
    preloadPath: path.join(__dirname, 'preload.mjs'),
    iconPath: path.join(process.env.VITE_PUBLIC!, 'icon.png'),
  })

  configureMarkerSync({
    session: penijoySession,
    getScreenshotDir: () => getScreenshotDir(readSettings()),
    onCount: (libraryId, count) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('penijoy-scene-markers-updated', { libraryId, count })
      }
    },
  })

  // Auto logout when the server reports an auth failure (result:0)
  setAuthFailureHandler(() => {
    pendingSyncForce = null
    stopWatcher()
    win?.webContents.send('force-logout', {})
  })

  app.on('before-quit', () => {
    destroyTray()
    stopWatcher()
    stopLocalServer()
    saveLastClosedTime()
  })

  ipcMain.handle('penijoy-check-auth', async () => {
    const stale = getLastClosedAge() > SEVEN_DAYS_MS
    const authStatus = await checkAuthStatus(penijoySession)
    if (!authStatus.loggedIn) return { loggedIn: false, stale }
    return { ...authStatus, stale }
  })

  ipcMain.handle(
    'penijoy-login',
    async (_event, credentials: { email: string; password: string }) => {
      const result = await loginWithBrowserWindow(
        { email: credentials.email, password: credentials.password },
        penijoySession
      )
      if (result.ok) {
        resetAuthFailureState()
        registerCollectorLan(penijoySession)
      }
      return result
    }
  )

  // ????????? ???? ?????????
  ipcMain.handle('penijoy-menu-show', () => {
    Menu.setApplicationMenu(buildAppMenu())
  })

  ipcMain.handle('penijoy-menu-hide', () => {
    Menu.setApplicationMenu(null)
  })

  // Initialize the settings path (after userData is known)
  settingsPath = path.join(app.getPath('userData'), 'settings.json')

  // In dev, electron.exe itself would be registered, so this runs only in a packaged build
  const APP_EXE = app.getPath('exe')

  ipcMain.handle('penijoy-get-startup', () => {
    if (!app.isPackaged) return { enabled: false, devMode: true }
    const l = app.getLoginItemSettings({ path: APP_EXE })
    return { enabled: l.openAtLogin }
  })

  ipcMain.handle('penijoy-set-startup', (_e, enabled: boolean) => {
    if (!app.isPackaged) return { ok: false, reason: 'dev_mode' }
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: APP_EXE,
      args: [],
    })
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-tray-on-close', () => {
    const o = readSettings()
    return { enabled: getTrayOnClose(o) }
  })

  ipcMain.handle('penijoy-set-tray-on-close', (_e, enabled: boolean) => {
    const o = readSettings()
    o.trayOnClose = enabled
    writeSettings(o)
    // If it is turned off while the tray is still up, remove the tray
    if (!enabled) destroyTray()
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-player-mode', () => {
    return { mode: getPlayerMode(readSettings()) }
  })

  ipcMain.handle('penijoy-set-player-mode', (_e, mode: string) => {
    const o = readSettings()
    o.playerMode = mode === 'system' ? 'system' : 'penijoy'
    writeSettings(o)
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-player-volume', () => {
    return getPlayerVolume(readSettings())
  })

  ipcMain.handle('penijoy-set-player-volume', (_e, raw: { volume?: number; muted?: boolean }) => {
    const o = readSettings()
    const v = typeof raw?.volume === 'number' ? raw.volume : 100
    o.playerVolume = Math.max(0, Math.min(100, Math.round(v)))
    o.playerMuted = raw?.muted === true
    writeSettings(o)
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-screenshot-dir', () => {
    return { path: getScreenshotDir(readSettings()) }
  })

  ipcMain.handle('penijoy-choose-dir', async (_e, current: string, title: string) => {
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory', 'createDirectory'],
      title,
      defaultPath: current || undefined,
    })
    return { path: r.canceled || !r.filePaths?.length ? null : r.filePaths[0] }
  })

  ipcMain.handle('penijoy-set-screenshot-dir', (_e, dir: string) => {
    const o = readSettings()
    o.markerScreenshotDir = typeof dir === 'string' ? dir : ''
    writeSettings(o)
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-proxy-cache-dir', () => {
    return { path: getProxyCacheDir(readSettings()) }
  })

  ipcMain.handle('penijoy-set-proxy-cache-dir', (_e, dir: string) => {
    const o = readSettings()
    o.proxyCacheDir = typeof dir === 'string' ? dir : ''
    writeSettings(o)
    configureMediaProxy(getProxyCacheDir(o))
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-replace-original', () => {
    return { enabled: getReplaceOriginal(readSettings()) }
  })

  ipcMain.handle('penijoy-set-replace-original', (_e, enabled: boolean) => {
    const o = readSettings()
    o.replaceOriginalAfterEncode = enabled === true
    writeSettings(o)
    setOriginalReplacer(o.replaceOriginalAfterEncode ? replaceOriginalFile : null)
    return { ok: true }
  })

  ipcMain.handle('penijoy-get-library-paths', (): string[] => {
    const o = readSettings()
    return Array.isArray(o.libraryPaths) ? o.libraryPaths : []
  })

  ipcMain.handle('penijoy-set-library-paths', async (_e, paths: string[]) => {
    try {
      const o = readSettings()
      const prev: string[] = Array.isArray(o.libraryPaths) ? o.libraryPaths : []
      const next = Array.isArray(paths) ? paths : []

      const removed = prev.filter((p) => !next.includes(p))

      // ??? ?? ? ?? ???? ?? scan_done mv_id? ?? ???? ?? ??
      const toDeactivate = removed.length ? getScanDoneMvIdsToDeactivate(removed) : []

      // Show the deactivation progress UI when a folder is removed
      if (toDeactivate.length) {
        win?.webContents.send('library-scan-preparing', { folder: 'Deactivating removed folders…' })
      }

      // Delete the entry from settings
      for (const r of removed) deleteLibraryByRoot(r)

      o.libraryPaths = next
      writeSettings(o)

      // Call the deactivation API and send progress to the UI
      if (toDeactivate.length) {
        const total = toDeactivate.length
        win?.webContents.send('library-scan-start', { total })
        await deactivateMvIds(toDeactivate, (done) => {
          win?.webContents.send('library-scan-progress', { done, total })
        })
        win?.webContents.send('library-scan-complete', {})
      }

      // deactivation ??? ??watcher ?? ?? ?????????? ??????
      setImmediate(() =>
        updateWatcherPaths(next, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
      )

      return { ok: true, removed }
    } catch (err) {
      win?.webContents.send('library-scan-complete', {})
      return { ok: false, error: String(err) }
    }
  })

  ipcMain.handle('penijoy-add-library-folder', async () => {
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory'],
      title: 'Select library folder',
    })
    if (r.canceled || !r.filePaths?.length) return { path: null, paths: null }
    const newPath = r.filePaths[0]
    const o = readSettings()
    const current: string[] = Array.isArray(o.libraryPaths) ? o.libraryPaths : []
    if (current.includes(newPath)) return { path: newPath, paths: current }
    const updated = [...current, newPath]
    o.libraryPaths = updated
    writeSettings(o)
    return { path: newPath, paths: updated }
  })

  ipcMain.handle('penijoy-get-library', (_e, page: number, pageSize: number) => {
    const limit = Math.min(Math.max(1, pageSize), 500)
    const offset = Math.max(0, (page - 1) * limit)
    return {
      items: getLibraryPage(limit, offset),
      total: getLibraryCount(),
      page,
    }
  })

  ipcMain.handle('penijoy-get-status-counts', () => {
    return getLibraryStatusCounts()
  })

  ipcMain.handle('penijoy-search-library', (_e, term: string, statuses: string[], page: number, pageSize: number) => {
    const limit  = Math.min(Math.max(1, pageSize), 500)
    const offset = Math.max(0, (page - 1) * limit)
    return searchLibrary(term, statuses, limit, offset)
  })

  ipcMain.handle('penijoy-start-scan', async () => {
    const o = readSettings()
    const paths: string[] = Array.isArray(o.libraryPaths) ? o.libraryPaths : []
    isScanRunning = true
    runScanInBackground(paths, win, async () => {
      isScanRunning = false
      saveLastScanTimestamp()
      await runMovieSyncLoop(true)
      setImmediate(() =>
        startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
      )
    })
    return { ok: true }
  })

  ipcMain.handle('penijoy-rebuild', async () => {
    const reachable = await runLibraryPull()
    if (!reachable) return { ok: false, reason: 'server_unreachable' }

    stopWatcher()
    const o = readSettings()
    const paths: string[] = Array.isArray(o.libraryPaths) ? o.libraryPaths : []
    isScanRunning = true
    runStartupDiffScanInBackground(paths, win, deactivateMvIds, async () => {
      isScanRunning = false
      saveLastScanTimestamp()
      await runLibraryPull()
      win?.webContents.send('library-scan-complete', {})
      await runMovieSyncLoop(true)
      setImmediate(() =>
        startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
      )
    }, 'Rebuild')
    return { ok: true }
  })

  ipcMain.handle('penijoy-quick-scan', async () => {
    if (isScanRunning) return { ok: false, reason: 'scan_running' }

    const o = readSettings()
    const paths: string[] = Array.isArray(o.libraryPaths) ? o.libraryPaths : []
    if (!paths.length) return { ok: false, reason: 'no_library_paths' }

    const lastTs = getLastScanTimestamp()
    if (lastTs === null) {
      // fallback: no lastScanTimestamp → same full diff scan as rebuild
      const reachable = await runLibraryPull()
      if (!reachable) return { ok: false, reason: 'server_unreachable' }

      stopWatcher()
      isScanRunning = true
      runStartupDiffScanInBackground(paths, win, deactivateMvIds, async () => {
        isScanRunning = false
        saveLastScanTimestamp()
        await runLibraryPull()
        win?.webContents.send('library-scan-complete', {})
        await runMovieSyncLoop(true)
        setImmediate(() =>
          startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
        )
      }, 'Quick Scan')
      return { ok: true }
    }

    stopWatcher()
    isScanRunning = true
    runQuickScanInBackground(paths, lastTs, win, deactivateMvIds, async () => {
      isScanRunning = false
      saveLastScanTimestamp()
      await runLibraryPull()
      await runMovieSyncLoop(true)
      if (win && !win.isDestroyed()) {
        win.webContents.send('library-scan-complete', {})
      }
      setImmediate(() =>
        startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
      )
    })
    return { ok: true }
  })

  ipcMain.handle('penijoy-open-scene-editor', async (_e, rawId: number | string) => {
    const id = typeof rawId === 'number' ? rawId : parseInt(String(rawId), 10)
    return openSceneEditor(id, penijoySession)
  })

  ipcMain.on('penijoy-scene-editor-move-by', (event, raw: { dx?: number; dy?: number }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) return
    const dx = Math.round(Number(raw?.dx) || 0)
    const dy = Math.round(Number(raw?.dy) || 0)
    if (dx === 0 && dy === 0) return
    if (win.isMaximized()) win.unmaximize()
    const [x, y] = win.getPosition()
    win.setPosition(x + dx, y + dy)
  })

  const mpvBounds = (raw: Partial<MpvBounds> | undefined): MpvBounds => ({
    x: Number(raw?.x) || 0,
    y: Number(raw?.y) || 0,
    width: Number(raw?.width) || 0,
    height: Number(raw?.height) || 0,
  })

  ipcMain.handle('penijoy-mpv-open', async (event, raw: { id?: number; bounds?: Partial<MpvBounds> }) => {
    const id = Number(raw?.id)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !Number.isFinite(id)) return { ok: false, error: 'Invalid player request' }
    const info = getSceneMediaInfo(id)
    if (!info?.file_path) return { ok: false, error: 'File not found' }
    return openMpv({
      webContentsId: event.sender.id,
      win,
      filePath: info.file_path,
      bounds: mpvBounds(raw.bounds),
    })
  })

  ipcMain.on('penijoy-mpv-bounds', (event, raw: Partial<MpvBounds>) => {
    updateMpvBounds(event.sender.id, 'main', mpvBounds(raw))
  })

  ipcMain.on('penijoy-mpv-play', (event) => { playMpv(event.sender.id) })
  ipcMain.on('penijoy-mpv-pause', (event) => { pauseMpv(event.sender.id) })
  ipcMain.on('penijoy-mpv-seek', (event, raw: { time?: number; exact?: boolean }) => {
    seekMpv(event.sender.id, Number(raw?.time) || 0, raw?.exact !== false)
  })
  ipcMain.on('penijoy-mpv-volume', (event, raw: { volume?: number; muted?: boolean }) => {
    setMpvVolume(event.sender.id, Number(raw?.volume) || 0, !!raw?.muted)
  })
  ipcMain.on('penijoy-mpv-visible', (event, raw: { visible?: boolean }) => {
    setMpvShown(event.sender.id, 'main', raw?.visible !== false)
  })
  ipcMain.on('penijoy-mpv-close', (event) => { closeMpv(event.sender.id) })

  ipcMain.handle('penijoy-mpv-frame', async (event, raw: { id?: number; time?: number; slot?: string }) => {
    const id = Number(raw?.id)
    const info = Number.isFinite(id) ? getSceneMediaInfo(id) : null
    if (!info?.file_path) return { ok: false, error: 'File not found' }
    const time = Math.max(0, Number(raw?.time) || 0)
    const slot = `${event.sender.id}:${typeof raw?.slot === 'string' ? raw.slot : 'still'}`
    try {
      let buf: Buffer | null = null
      try {
        buf = await grabMpvFrame(slot, info.file_path, time)
      } catch (err) {
        if (err instanceof Error && err.message === 'superseded') return { ok: false, error: 'superseded' }
        buf = null
      }
      if (!buf) buf = await captureSceneFrame(info.file_path, time, { maxWidth: 1280 })
      return { ok: true, dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}` }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('penijoy-mpv-preview-open', async (event, raw: { bounds?: Partial<MpvBounds>; time?: number }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false, error: 'No window' }
    return openMpvPreview({
      webContentsId: event.sender.id,
      win,
      bounds: mpvBounds(raw?.bounds),
      time: Math.max(0, Number(raw?.time) || 0),
    })
  })
  ipcMain.on('penijoy-mpv-preview-seek', (event, raw: { time?: number }) => {
    seekMpv(event.sender.id, Number(raw?.time) || 0, true, 'preview')
  })
  ipcMain.on('penijoy-mpv-preview-stop', (event, raw: { kill?: boolean } | undefined) => {
    stopMpvPreview(event.sender.id, !!raw?.kill)
  })
  ipcMain.on('penijoy-mpv-preview-visible', (event, raw: { visible?: boolean }) => {
    setMpvShown(event.sender.id, 'preview', raw?.visible !== false)
  })

  ipcMain.handle('penijoy-play-library-item', async (_e, rawId: number | string) => {
    const id = typeof rawId === 'number' ? rawId : parseInt(String(rawId), 10)
    if (!Number.isFinite(id)) return { ok: false, error: 'Invalid id' }
    return playLibraryItem(id)
  })

  // Scene editor proxy prep: look up the file path in the DB and build a temp MP4 with ffmpeg.
  // Progress is sent to the caller's webContents as scene-proxy-progress.
  ipcMain.handle('penijoy-prepare-scene-proxy', async (event, rawId: number | string, options?: { direct?: boolean }) => {
    const id = typeof rawId === 'number' ? rawId : parseInt(String(rawId), 10)
    if (!Number.isFinite(id)) return { ok: false, error: 'Invalid id' }
    if (!isFfmpegAvailable()) return { ok: false, error: 'ffmpeg binary not found' }

    const row = getDb()
      .prepare(`SELECT file_path FROM library WHERE id = ?`)
      .get(id) as { file_path: string } | undefined
    if (!row) return { ok: false, error: 'File not found in library' }

    const sender = event.sender
    const onProgress = (p: ProxyProgress) => {
      if (sender.isDestroyed()) return
      sender.send('scene-proxy-progress', p)
    }

    try {
      await prepareProxy(id, row.file_path, onProgress, { direct: options?.direct === true })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // Conversion queue: ffmpeg progress ticks are frequent, so send the latest list at most every 250ms
  let queueSendTimer: ReturnType<typeof setTimeout> | null = null
  onProxyQueueChange(() => {
    if (queueSendTimer) return
    queueSendTimer = setTimeout(() => {
      queueSendTimer = null
      if (win && !win.isDestroyed()) win.webContents.send('proxy-queue-update', listProxyQueue())
    }, 250)
  })
  ipcMain.handle('penijoy-proxy-queue-list', () => listProxyQueue())
  ipcMain.handle('penijoy-proxy-queue-cancel', (_e, key: string) => cancelProxyJob(String(key)))
  ipcMain.handle('penijoy-proxy-queue-retry', (_e, key: string) => retryProxyJob(String(key)))
  ipcMain.handle('penijoy-proxy-queue-remove', (_e, key?: string) => removeProxyJobs(key === undefined ? undefined : String(key)))

  ipcMain.handle('penijoy-library-remember-duration', (_e, raw: { id?: number; durationSec?: number }) => {
    const id = Number(raw?.id)
    const sec = Math.floor(Number(raw?.durationSec))
    if (rememberLibraryDuration(id, sec) && win && !win.isDestroyed()) {
      win.webContents.send('library-duration-updated', { id, duration_sec: sec })
    }
    return { ok: Number.isFinite(id) && id > 0 && Number.isFinite(sec) && sec > 0 }
  })

  ipcMain.handle('penijoy-scene-editor-state-load', async (_e, rawLibraryId: number | string) => {
    const libraryId = typeof rawLibraryId === 'number' ? rawLibraryId : parseInt(String(rawLibraryId), 10)
    if (!Number.isFinite(libraryId)) return { ok: false as const, error: 'Invalid library id' }
    if (!getLibraryItemById(libraryId)) return { ok: false as const, error: 'File not found' }
    const loaded = await loadEditorMarkers(libraryId)
    if (!loaded.ok) return { ok: false as const, error: loaded.error }
    const cut = getSceneEditorState(libraryId)
    return {
      ok: true as const,
      state: { ...cut, markers: loaded.times, markerRows: loaded.rows },
      pbfAdded: loaded.pbfAdded,
    }
  })

  ipcMain.handle('penijoy-marker-nav-load', () => loadLocalNavMarkers())

  ipcMain.handle('penijoy-scene-editor-swap', async (event, raw: { id?: number; startSec?: number; playOnly?: boolean }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const id = Number(raw?.id)
    if (!win || !Number.isFinite(id)) return { ok: false, error: 'Invalid request' }
    return swapSceneEditorFile(win, id, penijoySession, {
      playOnly: !!raw?.playOnly,
      startSec: Number(raw?.startSec) || 0,
    })
  })

  // Cursor in the sender window's content coordinates (DIP), for hover state over native child windows such as mpv
  ipcMain.handle('penijoy-cursor-client-point', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    const cursor = screen.getCursorScreenPoint()
    const bounds = win.getContentBounds()
    const zoom = event.sender.getZoomFactor()
    return { x: (cursor.x - bounds.x) / zoom, y: (cursor.y - bounds.y) / zoom }
  })

  ipcMain.handle('penijoy-scene-editor-state-save', (_e, rawPayload: unknown) => {
    const p = rawPayload as {
      libraryId?: number | string
      cutStartSec?: number
      cutEndSec?: number
    }
    const libraryId = typeof p.libraryId === 'number'
      ? p.libraryId
      : parseInt(String(p.libraryId ?? ''), 10)
    if (!Number.isFinite(libraryId)) return { ok: false as const, error: 'Invalid library id' }
    if (!getLibraryItemById(libraryId)) return { ok: false as const, error: 'File not found' }
    saveSceneEditorState(libraryId, Number(p.cutStartSec) || 0, Number(p.cutEndSec) || 0)
    return { ok: true as const }
  })

  ipcMain.handle('penijoy-scene-marker-toggle', async (_e, rawPayload: unknown) => {
    const p = rawPayload as { libraryId?: number | string; timeSec?: number; remove?: boolean }
    const libraryId = typeof p.libraryId === 'number'
      ? p.libraryId
      : parseInt(String(p.libraryId ?? ''), 10)
    if (!Number.isFinite(libraryId)) return { ok: false as const, error: 'Invalid library id' }
    const timeSec = Number(p.timeSec)
    if (!Number.isFinite(timeSec)) return { ok: false as const, error: 'Invalid time' }
    if (p.remove) {
      const removed = await removeServerMarkers(libraryId, [Math.round(timeSec * 1000)])
      return removed.ok ? { ok: true as const, timeSec } : removed
    }
    return addServerMarker(libraryId, timeSec)
  })

  ipcMain.handle('penijoy-open-marker-category', (event, raw: unknown) => {
    const p = raw as {
      mrNo?: number
      libraryId?: number
      onlyIfOpen?: boolean
      timeSec?: number
      timeLabel?: string
      thumbDataUrl?: string
    } | null
    const rawMrNo = Math.round(Number(p?.mrNo))
    const mrNo = Number.isFinite(rawMrNo) && rawMrNo > 0 ? rawMrNo : 0
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) return { ok: false as const, error: 'Scene editor is not open' }
    const url = `${BASE_URL}/index.php?link=page/form/categoryUserPicker&moduleType=penijoy/marker&idx=${mrNo}&isModal=1`
    const timeSec = Number(p?.timeSec)
    const timeLabel = typeof p?.timeLabel === 'string' ? p.timeLabel.trim() : ''
    const thumbDataUrl = typeof p?.thumbDataUrl === 'string' && p.thumbDataUrl.startsWith('data:image/')
      ? p.thumbDataUrl
      : undefined
    const libraryId = Math.round(Number(p?.libraryId))
    const r = openMarkerCategoryWindow(parent, penijoySession, url, undefined, {
      onlyIfOpen: !!p?.onlyIfOpen,
      libraryId: Number.isFinite(libraryId) && libraryId > 0 ? libraryId : undefined,
      playhead: timeLabel || thumbDataUrl || Number.isFinite(timeSec)
        ? { timeSec: Number.isFinite(timeSec) && timeSec >= 0 ? timeSec : 0, timeLabel, thumbDataUrl }
        : null,
    })
    return { ok: true as const, opened: r.opened }
  })

  ipcMain.on('penijoy-marker-category-count', (event, raw: unknown) => {
    const p = raw as { mrNo?: number; count?: number } | null
    const mrNo = Math.round(Number(p?.mrNo))
    const count = Math.max(0, Math.round(Number(p?.count)))
    if (!(mrNo > 0) || !Number.isFinite(count)) return
    let owner = BrowserWindow.fromWebContents(event.sender)
    while (owner && !owner.isDestroyed()) {
      const next = owner.getParentWindow()
      if (!next || next.isDestroyed()) break
      owner = next
    }
    if (!owner || owner.isDestroyed()) return
    owner.webContents.send('scene-editor-marker-category-count', { mrNo, count })
  })

  ipcMain.on('penijoy-marker-rating', (event, raw: unknown) => {
    const p = raw as { mrNo?: number; rating?: number } | null
    const mrNo = Math.round(Number(p?.mrNo))
    let rating = Math.round(Number(p?.rating))
    if (!(mrNo > 0) || !Number.isFinite(rating)) return
    rating = Math.max(0, Math.min(10, rating))
    let owner = BrowserWindow.fromWebContents(event.sender)
    while (owner && !owner.isDestroyed()) {
      const next = owner.getParentWindow()
      if (!next || next.isDestroyed()) break
      owner = next
    }
    if (!owner || owner.isDestroyed()) return
    owner.webContents.send('scene-editor-marker-rating', { mrNo, rating })
  })

  ipcMain.handle('penijoy-marker-category-is-open', () => isMarkerCategoryWindowOpen())

  ipcMain.handle('penijoy-close-marker-category', () => ({ ok: closeMarkerCategoryWindow() }))

  ipcMain.on('penijoy-scene-shortcut', (event, payload: unknown) => {
    const from = BrowserWindow.fromWebContents(event.sender)
    const parent = from?.getParentWindow()
    if (!parent || parent.isDestroyed()) return
    const p = payload as { type?: unknown } | null
    if (p?.type !== 'keydown' && p?.type !== 'keyup') return
    parent.webContents.send('scene-editor-shortcut', payload)
  })

  ipcMain.handle('penijoy-apply-form-categories-to-marker', async (_event, raw: unknown) => {
    const mrNo = Math.round(Number((raw as { mrNo?: number } | null)?.mrNo))
    if (!Number.isFinite(mrNo) || mrNo <= 0) return { ok: false as const, error: 'Marker is not ready' }
    const applied = await applyFormCategoriesToOpenMarker(mrNo)
    return { ok: true as const, applied }
  })

  ipcMain.handle('penijoy-update-marker-category-playhead', (_event, raw: unknown) => {
    if (!isMarkerCategoryWindowOpen()) return { ok: true as const, open: false }
    const p = raw as { timeSec?: number; timeLabel?: string; thumbDataUrl?: string; mrNo?: number } | null
    const timeSec = Number(p?.timeSec)
    const timeLabel = typeof p?.timeLabel === 'string' ? p.timeLabel.trim() : ''
    const thumbDataUrl = typeof p?.thumbDataUrl === 'string' && p.thumbDataUrl.startsWith('data:image/')
      ? p.thumbDataUrl
      : undefined
    if (!timeLabel && !thumbDataUrl && !Number.isFinite(timeSec)) return { ok: true as const, open: true }
    updateMarkerCategoryPlayhead({
      timeSec: Number.isFinite(timeSec) && timeSec >= 0 ? timeSec : 0,
      timeLabel,
      thumbDataUrl,
    })
    const mrNo = Math.round(Number(p?.mrNo))
    const forceClear = (p as { forceClear?: boolean } | null)?.forceClear === true
    if (Number.isFinite(mrNo) && mrNo > 0) syncOpenMarkerContext(mrNo)
    else clearOpenMarkerContext(forceClear)
    return { ok: true as const, open: true }
  })

  /** Before saving picker categories: if there is no marker at the playhead, add one and return mr_no */
  ipcMain.handle('penijoy-category-ensure-marker-at', async (event, raw: unknown) => {
    const timeSec = Number((raw as { timeSec?: number } | null)?.timeSec)
    if (!Number.isFinite(timeSec) || timeSec < 0) return { ok: false as const, error: 'Invalid playhead time' }
    const libraryId = getMarkerCategoryLibraryId()
    if (!libraryId) return { ok: false as const, error: 'Scene editor is not linked' }
    let owner = BrowserWindow.fromWebContents(event.sender)
    while (owner && !owner.isDestroyed()) {
      const next = owner.getParentWindow()
      if (!next || next.isDestroyed()) break
      owner = next
    }
    const r = await addServerMarker(libraryId, timeSec)
    if (!r.ok) return { ok: false as const, error: r.error, auth: r.auth }
    setMarkerCategoryUrlIdx(r.mr_no, !r.created)
    if (owner && !owner.isDestroyed()) {
      owner.webContents.send('scene-editor-marker-upsert', {
        timeSec: r.timeSec,
        mr_no: r.mr_no,
      })
    }
    return { ok: true as const, mrNo: r.mr_no, timeSec: r.timeSec, created: r.created }
  })

  const navPickerIds = (v: unknown): number[] => Array.isArray(v)
    ? v.map((n) => Math.round(Number(n))).filter((n) => Number.isFinite(n) && n > 0)
    : []

  ipcMain.handle('penijoy-open-marker-nav-picker', (event, raw: unknown) => {
    const p = raw as { actresses?: unknown; categories?: unknown; categoryOp?: unknown } | null
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) return { ok: false as const, error: 'Scene editor is not open' }
    const op = p?.categoryOp === 'or' ? 'or' : 'and'
    return { ok: openMarkerNavPicker(parent, penijoySession, navPickerIds(p?.actresses), navPickerIds(p?.categories), op) }
  })

  ipcMain.on('penijoy-marker-nav-picker-apply', (event, raw: unknown) => {
    const from = BrowserWindow.fromWebContents(event.sender)
    const parent = from?.getParentWindow()
    if (!parent || parent.isDestroyed()) return
    const p = raw as { actresses?: unknown; categories?: unknown; categoryOp?: unknown } | null
    parent.webContents.send('scene-editor-nav-picker', {
      actresses: navPickerIds(p?.actresses),
      categories: navPickerIds(p?.categories),
      categoryOp: p?.categoryOp === 'or' ? 'or' : 'and',
    })
    if (from && !from.isDestroyed()) from.close()
  })

  ipcMain.on('penijoy-marker-nav-picker-op', (event, op: unknown) => {
    const parent = BrowserWindow.fromWebContents(event.sender)?.getParentWindow()
    if (!parent || parent.isDestroyed()) return
    parent.webContents.send('scene-editor-nav-op', op === 'or' ? 'or' : 'and')
  })

  ipcMain.handle('penijoy-open-marker-performer', (event, raw: unknown) => {
    const mrNo = Number((raw as { mrNo?: number } | null)?.mrNo)
    const timeSec = Number((raw as { timeSec?: number } | null)?.timeSec)
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent || !(mrNo > 0)) return { ok: false as const }
    const opened = openMarkerPerformerWindow(parent, mrNo, Number.isFinite(timeSec) ? timeSec : null)
    return { ok: opened }
  })

  ipcMain.handle('penijoy-reload-marker-category', (_event, raw: unknown) => {
    const mrNo = Number((raw as { mrNo?: number } | null)?.mrNo)
    if (!Number.isFinite(mrNo) || mrNo <= 0) return { ok: false as const }
    return { ok: refreshOpenMarkerCast(mrNo) }
  })

  ipcMain.handle('penijoy-fetch-scene-register-data', async (_e, rawLibraryId: number | string) => {
    const libraryId = typeof rawLibraryId === 'number' ? rawLibraryId : parseInt(String(rawLibraryId), 10)
    if (!Number.isFinite(libraryId)) return { ok: false, error: 'Invalid library id' }

    const row = getLibraryItemById(libraryId)
    if (!row) return { ok: false, error: 'File not found in library' }
    if (!row.mv_no) {
      return { ok: false, error: 'Movie is not linked yet (mv_no missing). Sync the library first.' }
    }

    const fetched = await fetchMovieView(row.mv_no, penijoySession)
    if (!fetched.ok) return fetched

    return {
      ok: true,
      library: {
        id: row.id,
        mv_id: row.mv_id,
        mv_no: row.mv_no,
        file_name: row.file_name,
        file_size: row.file_size,
        file_path: row.file_path,
      },
      movie: fetched.movie,
    }
  })

  ipcMain.handle('penijoy-scene-ai-thumbnails', async (event, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { ok: false, error: 'Invalid payload' }
    }
    const p = rawPayload as Record<string, unknown>
    const libraryId = typeof p.libraryId === 'number' ? p.libraryId : Number(p.libraryId)
    const scStart = Number(p.sc_start_sec)
    const scEnd = Number(p.sc_end_sec)
    const jobId = typeof p.jobId === 'string' ? p.jobId : ''
    if (!Number.isInteger(libraryId) || libraryId <= 0) {
      return { ok: false, error: 'Invalid library id' }
    }
    if (!Number.isFinite(scStart) || scStart < 0 || !Number.isFinite(scEnd) || scEnd <= scStart) {
      return { ok: false, error: 'Invalid cut range' }
    }
    if (p.sampleTimes !== undefined && !isValidSceneAiSampleTimes(p.sampleTimes, scStart, scEnd)) {
      return { ok: false, error: 'Invalid sample times' }
    }
    const row = getLibraryItemById(libraryId)
    if (!row) return { ok: false, error: 'File not found in library' }
    if (!fs.existsSync(row.file_path)) {
      return { ok: false, error: 'Source file not found on disk' }
    }
    if (!isSceneCaptureAvailable()) {
      return { ok: false, error: 'ffmpeg binary not found' }
    }

    try {
      const sampleTimes = p.sampleTimes === undefined
        ? buildDefaultSceneAiSampleTimes(scStart, scEnd)
        : p.sampleTimes as number[]

      const frames: Array<{ timeSec: number; dataUrl: string; reasons: string[] }> = []
      for (let index = 0; index < sampleTimes.length; index += 1) {
        const timeSec = sampleTimes[index]
        const image = await captureSceneFrame(row.file_path, timeSec, { maxWidth: 320 })
        const frame = {
          timeSec,
          dataUrl: `data:image/jpeg;base64,${image.toString('base64')}`,
          reasons: p.sampleTimes === undefined ? ['interval'] : ['manual'],
        }
        frames.push(frame)
        if (jobId && !event.sender.isDestroyed()) {
          event.sender.send('scene-ai-progress', {
            jobId,
            phase: 'thumbnail',
            index,
            total: sampleTimes.length,
            frame,
          })
        }
      }
      return { ok: true, data: { frames } }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  ipcMain.handle('penijoy-register-scene', async (event, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { ok: false, error: 'Invalid payload' }
    }
    const p = rawPayload as Record<string, unknown>
    const libraryId = typeof p.libraryId === 'number' ? p.libraryId : parseInt(String(p.libraryId ?? ''), 10)
    const scStart = Number(p.sc_start_sec)
    const scEnd = Number(p.sc_end_sec)
    const srcDuration = Number(p.src_duration_sec)
    const scNote = typeof p.sc_note === 'string' ? p.sc_note : ''
    // Private: register immediately with no form, uploading only the start and end frames
    const isPrivate = p.private === true

    if (!Number.isFinite(libraryId)) return { ok: false, error: 'Invalid library id' }
    if (!Number.isFinite(scStart) || !Number.isFinite(scEnd) || scEnd <= scStart) {
      return { ok: false, error: 'Invalid cut range' }
    }

    const row = getLibraryItemById(libraryId)
    if (!row) return { ok: false, error: 'File not found in library' }
    if (!row.mv_no) {
      return { ok: false, error: 'Movie is not linked yet (mv_no missing). Sync the library first.' }
    }
    if (!fs.existsSync(row.file_path)) {
      return { ok: false, error: 'Source file not found on disk' }
    }
    if (!isSceneCaptureAvailable() || (!isPrivate && !isSceneExportAvailable())) {
      return { ok: false, error: 'ffmpeg binary not found' }
    }

    const exportWidthRaw = Number(p.maxExportVideoWidth)
    const maxExportVideoWidth =
      Number.isFinite(exportWidthRaw) && exportWidthRaw >= 64 ? Math.floor(exportWidthRaw) : 400

    const toIntArray = (v: unknown): number[] => {
      if (!Array.isArray(v)) return []
      return [...new Set(v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))]
    }

    const sceneActressIds = toIntArray(p.sceneActressIds ?? p.castAcNos)
    const sceneActorIds = toIntArray(p.sceneActorIds ?? p.actorAkNos)
    const categoryCtNos = toIntArray(p.categoryCtNos)

    const sendProgress = (
      payload:
        | SceneCaptureProgress
        | SceneEncodeProgress
        | { phase: 'upload'; percentage?: number; loaded?: number; total?: number },
    ) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('scene-register-progress', payload)
      }
    }

    try {
      let captured: { thumb: Buffer; screenshots: Buffer[] }
      let video: Buffer | undefined
      if (isPrivate) {
        sendProgress({ phase: 'capture', current: 1, total: 2, timeSec: scStart })
        const startFrame = await captureSceneFrame(row.file_path, scStart)
        sendProgress({ phase: 'capture', current: 2, total: 2, timeSec: scEnd })
        captured = { thumb: startFrame, screenshots: [await captureSceneEndFrame(row.file_path, scStart, scEnd)] }
      } else {
        captured = await captureSceneFrames(
          row.file_path,
          scStart,
          scEnd,
          (prog) => sendProgress(prog),
        )

        video = await encodeSceneClip(
          row.file_path,
          scStart,
          scEnd,
          maxExportVideoWidth,
          (prog) => sendProgress(prog),
        )
      }

      sendProgress({ phase: 'upload' })

      const type = isPrivate ? 'scenePrivate' : 'scene'
      const result = await registerScene(
        penijoySession,
        {
          type,
          mv_no: row.mv_no,
          sc_start_sec: scStart,
          sc_end_sec: scEnd,
          src_duration_sec: Number.isFinite(srcDuration) && srcDuration > 0
            ? Math.floor(srcDuration)
            : Math.floor(scEnd),
          src_file_size_bytes: row.file_size > 0 ? row.file_size : 0,
          sc_note: scNote,
          sceneActressIds,
          sceneActorIds,
          categoryCtNos,
          thumb: captured.thumb,
          screenshots: captured.screenshots,
          video,
        },
        (prog) =>
          sendProgress({
            phase: 'upload',
            percentage: prog.percentage,
            loaded: prog.loaded,
            total: prog.total,
          }),
      )

      if (result.ok) notifySceneRegistered(row.mv_no, { sc_no: result.sc_no, type })
      return result
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  ipcMain.handle('penijoy-fetch-my-scenes', async (_e, rawLibraryId: unknown) => {
    const row = getLibraryItemById(Number(rawLibraryId))
    if (!row?.mv_no) return { ok: false, error: 'Movie is not linked yet' }
    return fetchMyScenes(penijoySession, row.mv_no)
  })

  ipcMain.handle('penijoy-delete-my-scene', async (_e, rawPayload: unknown) => {
    const p = (rawPayload ?? {}) as Record<string, unknown>
    const row = getLibraryItemById(Number(p.libraryId))
    const scNo = Number(p.sc_no)
    const type = p.type === 'scenePrivate' ? 'scenePrivate' : p.type === 'scene' ? 'scene' : ''
    if (!row?.mv_no) return { ok: false as const, error: 'Movie is not linked yet' }
    if (!type || !Number.isInteger(scNo) || scNo <= 0) return { ok: false as const, error: 'Invalid scene' }
    const result = await deleteMyScene(penijoySession, type, scNo)
    if (result.ok) notifySceneDeleted(row.mv_no, { sc_no: scNo, type })
    return result
  })

  // Timeline scene thumbnails — capture start and end frames from the local original instead of a server image
  ipcMain.handle('penijoy-capture-scene-edge-frames', async (_e, rawPayload: unknown) => {
    const p = (rawPayload ?? {}) as Record<string, unknown>
    const row = getLibraryItemById(Number(p.libraryId))
    const scStart = Number(p.sc_start_sec)
    const scEnd = Number(p.sc_end_sec)
    if (!row || !fs.existsSync(row.file_path)) return { ok: false as const, error: 'Source file not found' }
    if (!Number.isFinite(scStart) || scStart < 0 || !Number.isFinite(scEnd) || scEnd <= scStart) {
      return { ok: false as const, error: 'Invalid cut range' }
    }
    try {
      const opts = { maxWidth: SCENE_TIMELINE_THUMB_MAX_WIDTH }
      const start = await captureSceneFrame(row.file_path, scStart, opts)
      const end = await captureSceneEndFrame(row.file_path, scStart, scEnd, opts)
      const toUrl = (b: Buffer) => `data:image/jpeg;base64,${b.toString('base64')}`
      return { ok: true as const, start: toUrl(start), end: toUrl(end) }
    } catch (err) {
      return { ok: false as const, error: String(err) }
    }
  })

  ipcMain.handle('penijoy-search-actors', async (_e, query: unknown) => {
    return searchActorsAutocomplete(typeof query === 'string' ? query : String(query ?? ''), penijoySession)
  })

  ipcMain.handle('penijoy-fetch-category-scene-tree', async (_e, rawParentCtNo: unknown) => {
    const parentCtNo =
      rawParentCtNo == null || rawParentCtNo === ''
        ? null
        : typeof rawParentCtNo === 'number'
          ? rawParentCtNo
          : parseInt(String(rawParentCtNo), 10)
    if (parentCtNo != null && (!Number.isFinite(parentCtNo) || parentCtNo <= 0)) {
      return { ok: false, error: 'Invalid category id' }
    }
    return fetchCategorySceneTree(parentCtNo, penijoySession)
  })

  ipcMain.handle('penijoy-fetch-category-scene-path', async (_e, rawCtNo: unknown) => {
    const ctNo = typeof rawCtNo === 'number' ? rawCtNo : parseInt(String(rawCtNo ?? ''), 10)
    if (!Number.isFinite(ctNo) || ctNo <= 0) {
      return { ok: false, error: 'Invalid category id' }
    }
    return fetchCategoryScenePath(ctNo, penijoySession)
  })

  ipcMain.handle('penijoy-search-category-scene', async (_e, rawTerm: unknown) => {
    const term = typeof rawTerm === 'string' ? rawTerm : String(rawTerm ?? '')
    return searchCategoryScene(term, penijoySession)
  })

  // Back-compat aliases
  ipcMain.handle('penijoy-fetch-category-movie-tree', async (_e, rawParentCtNo: unknown) => {
    const parentCtNo =
      rawParentCtNo == null || rawParentCtNo === ''
        ? null
        : typeof rawParentCtNo === 'number'
          ? rawParentCtNo
          : parseInt(String(rawParentCtNo), 10)
    if (parentCtNo != null && (!Number.isFinite(parentCtNo) || parentCtNo <= 0)) {
      return { ok: false, error: 'Invalid category id' }
    }
    return fetchCategorySceneTree(parentCtNo, penijoySession)
  })

  ipcMain.handle('penijoy-search-category-movie', async (_e, rawTerm: unknown) => {
    const term = typeof rawTerm === 'string' ? rawTerm : String(rawTerm ?? '')
    return searchCategoryScene(term, penijoySession)
  })

  ipcMain.handle('penijoy-record-play', async (_e, mvNo: string, fileId: string) => {
    try {
      const res = await apiFetch(
        `/index.php?link=page/api/moviePlay.json&mv_no=${mvNo}&file_id=${fileId}`,
        { method: 'GET' },
        penijoySession
      )
      if (res.ok) {
        const data = await res.json() as unknown
        if (isAuthFailureResponse(data)) { notifyAuthFailure(); return { ok: false, auth: false } }
      }
      return { ok: res.ok }
    } catch {
      return { ok: false }
    }
  })

  ipcMain.handle('penijoy-open-folder', (_e, dirPath: string) => {
    shell.openPath(dirPath)
    return { ok: true }
  })

  ipcMain.handle('penijoy-open-external', (_e, url: string) => {
    shell.openExternal(url)
    return { ok: true }
  })

  ipcMain.handle('penijoy-rename-file', async (_e, oldPath: string, newName: string) => {
    const sanitized = newName.trim().replace(/[\\/:*?"<>|]/g, '')
    if (!sanitized) return { ok: false, error: '??????? ???? ????????.' }

    const dir     = path.dirname(oldPath)
    const newPath = path.join(dir, sanitized)

    // ??? ??? ?? ???? ??? ???
    try {
      await fs.promises.access(oldPath)
    } catch {
      return { ok: false, error: `ENOENT: ??????? ???????? ??${oldPath}` }
    }

    // ???????????? ?????????? ?????? ???
    try {
      await fs.promises.access(newPath)
      return { ok: false, error: `???? ??? ????????????????? ${sanitized}` }
    } catch { /* ???????? ??rename ?? */ }

    try {
      await fs.promises.rename(oldPath, newPath)
      return { ok: true, newPath }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  ipcMain.handle('penijoy-delete-file', async (_e, filePath: string) => {
    // ENOENT (already gone) is success. unlinkMediaFile releases an Explorer thumbnail lock.
    const removed = await unlinkMediaFile(filePath)
    if (!removed.ok) return removed
    // Do not wait for the watcher: clean the DB and run deactivation directly
    try {
      const mvId = getMvIdForDeactivation(filePath)
      const item = getLibraryItemByPath(filePath)
      if (item) {
        cancelMarkerSync(item.id)
        await purgeFileMarkers(item)
        deleteProxyCache(item.id)
      }
      deleteLibraryByPath(filePath)
      if (mvId) deactivateMvIds([mvId]).catch(console.error)
    } catch (dbErr) {
      console.error('[penijoy-delete-file] db cleanup error:', dbErr)
    }
    return { ok: true }
  })

  ipcMain.handle('penijoy-set-movie-active', (_e, force: boolean) => {
    if (isSyncing) return { ok: false, reason: 'already_running' }
    runMovieSyncLoop(force)
    return { ok: true }
  })

  ipcMain.handle('penijoy-open-folder-dialog', async () => {
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory'],
      title: 'Select library folder',
    })
    if (r.canceled || !r.filePaths?.length) return { path: null }
    return { path: r.filePaths[0] }
  })

  // ??? ????? ??? ???? ??? ?? ????
  ipcMain.handle('penijoy-logout', async () => {
    try {
      await penijoySession.fetch(
        `${BASE_URL}/index.php?link=member/member/logOut`,
        {
          method: 'GET',
          redirect: 'follow',
          headers: {
            'User-Agent': COLLECTOR_UA,
          },
        }
      )
    } catch {
      // ?????? ?????? ?? ????? ????
    }
    await penijoySession.clearStorageData({ storages: ['cookies'] })
    return { ok: true }
  })

  createWindow()

  function triggerStartupWatcher(paths: string[]) {
    if (!paths.length) return
    const lastTs = getLastScanTimestamp()

    const onQuickScanComplete = async () => {
      isScanRunning = false
      saveLastScanTimestamp()
      await runLibraryPull()
      await runMovieSyncLoop(true)
      if (win && !win.isDestroyed()) {
        win.webContents.send('library-scan-complete', {})
      }
      setImmediate(() =>
        startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
      )
    }

    if (lastTs !== null && Date.now() - lastTs < QUICK_SCAN_STARTUP_INTERVAL_MS) {
      void (async () => {
        try {
          await runLibraryPull()
          await runMovieSyncLoop(true)
        } finally {
          setImmediate(() =>
            startWatcher(paths, win, scheduleSyncAfterWatch, mvIds => deactivateMvIds(mvIds).catch(console.error), makeWatcherProgressCb())
          )
        }
      })()
      return
    }

    isScanRunning = true
    if (lastTs !== null) {
      runQuickScanInBackground(paths, lastTs, win, deactivateMvIds, onQuickScanComplete)
    } else {
      runStartupDiffScanInBackground(paths, win, deactivateMvIds, onQuickScanComplete)
    }
  }


  // Sent only when the renderer enters the library screen (only while logged in — replaces a duplicate checkAuthStatus)
  ipcMain.on('penijoy-library-ready', () => {
    const paths: string[] = Array.isArray(readSettings().libraryPaths) ? readSettings().libraryPaths as string[] : []
    if (!paths.length) {
      if (!isSyncing && !isScanRunning) runMovieSyncLoop(true)
      return
    }
    triggerStartupWatcher(paths)
  })

  // First launch via a protocol URL while the app was not running
  const launchUrl = process.argv.find(a => a.startsWith(`${PROTOCOL}://`))
  if (launchUrl) handleProtocolUrl(launchUrl)
})
