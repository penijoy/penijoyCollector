import { app, BrowserWindow, type Session } from 'electron'
import path from 'node:path'
import { getDb } from '../db'
import { BASE_URL, COLLECTOR_UA, fetchSceneDurationLimits, getCachedMarkerEpsSec } from './api'
import { getWindowState, trackWindowState } from './windowState'
import { readPbfMarkersForVideo } from './pbfMarkers'

// Map used to focus an already-open scene editor for the same file
const openWindows = new Map<number, BrowserWindow>()

type SceneEditorDeps = {
  viteDevServerUrl: string | undefined
  rendererDist: string
  preloadPath: string
  iconPath: string
}

let deps: SceneEditorDeps | null = null

/** Marker navigation filters handed to the editor (web MY MARKER → PLAY MARKERS) */
export type NavFilter = { actresses: number[]; categories: number[]; categoryOp: 'and' | 'or' }

export function configureSceneEditor(d: SceneEditorDeps): void {
  deps = d
}

export function getSceneMediaInfo(id: number): { file_path: string; file_name: string; mv_no: number | null } | null {
  const row = getDb()
    .prepare(`SELECT file_path, file_name, mv_no FROM library WHERE id = ?`)
    .get(id) as { file_path: string; file_name: string; mv_no: number | null } | undefined
  return row ?? null
}

/** Marker times (seconds) from the .pbf named like this library item's video. [] if there is none. */
export function getScenePbfMarkers(id: number): number[] {
  if (!Number.isFinite(id)) return []
  const info = getSceneMediaInfo(id)
  if (!info) return []
  return readPbfMarkersForVideo(info.file_path)
}

function sceneEditorTitle(fileName: string): string {
  return `Scene Editor - Edit — ${fileName}`
}

/** On Windows, focus() alone does not bring the window forward when another window (including DevTools in dev) has focus. */
function bringSceneEditorToFront(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  app.focus({ steal: true })
  win.show()
  win.setAlwaysOnTop(true)
  win.moveTop()
  win.focus()
  win.webContents.focus()
  setTimeout(() => {
    if (!win.isDestroyed()) win.setAlwaysOnTop(false)
  }, 200)
}

export async function openSceneEditor(
  id: number,
  ses: Session,
  options?: { playOnly?: boolean; startSec?: number; endSec?: number; cutStartSec?: number; cutEndSec?: number; navMrNo?: number; navFilter?: NavFilter },
): Promise<{ ok: boolean; error?: string }> {
  if (!deps) return { ok: false, error: 'Scene editor not configured' }
  if (!Number.isFinite(id)) return { ok: false, error: 'Invalid id' }

  const info = getSceneMediaInfo(id)
  if (!info) return { ok: false, error: 'File not found' }

  const startSec = options?.startSec !== undefined && Number.isFinite(options.startSec) && options.startSec >= 0
    ? options.startSec
    : null
  // Range playback: pause at this time (cleared when the editor moves the playhead)
  const endSec = options?.endSec !== undefined && Number.isFinite(options.endSec) && options.endSec > (startSec ?? 0)
    ? options.endSec
    : null

  const existing = openWindows.get(id)
  if (existing && !existing.isDestroyed()) {
    if (options?.playOnly) {
      existing.setTitle(sceneEditorTitle(info.file_name))
      existing.webContents.send('scene-editor-play-only', { startSec, endSec, navMrNo: options.navMrNo, navFilter: options.navFilter })
    } else {
      // Scene button and similar — restore the side previews
      existing.setTitle(sceneEditorTitle(info.file_name))
      existing.webContents.send('scene-editor-edit-mode')
    }
    bringSceneEditorToFront(existing)
    return { ok: true }
  }

  const query = await sceneEditorQuery(id, info, ses, { ...options, startSec, endSec })

  const state = getWindowState('sceneEditor', 1280, 800)
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 600,
    icon: deps.iconPath,
    title: sceneEditorTitle(info.file_name),
    backgroundColor: '#111',
    show: false,
    webPreferences: {
      preload: deps.preloadPath,
    },
  })
  if (state.isMaximized) win.maximize()
  trackWindowState(win, 'sceneEditor')

  win.setMenu(null)

  loadSceneEditorPage(win, query)
  if (deps.viteDevServerUrl) {
    // Dev mode: open DevTools but leave focus on the editor.
    win.webContents.once('did-finish-load', () => {
      try { win.webContents.openDevTools({ mode: 'detach', activate: false }) } catch { /* ignore */ }
    })
    win.webContents.once('devtools-opened', () => {
      setTimeout(() => bringSceneEditorToFront(win), 50)
    })
  }

  win.once('ready-to-show', () => {
    bringSceneEditorToFront(win)
  })

  openWindows.set(id, win)
  win.on('focus', () => {
    if (win.isDestroyed()) return
    win.webContents.focus()
    win.webContents.send('scene-editor-focus')
  })
  win.on('closed', () => {
    for (const [openId, openWin] of openWindows) {
      if (openWin === win) openWindows.delete(openId)
    }
  })

  return { ok: true }
}

async function sceneEditorQuery(
  id: number,
  info: { file_path: string; file_name: string; mv_no: number | null },
  ses: Session,
  options: { playOnly?: boolean; startSec: number | null; endSec: number | null; cutStartSec?: number; cutEndSec?: number; navMrNo?: number; navFilter?: NavFilter },
): Promise<Record<string, string>> {
  const lim = await fetchSceneDurationLimits(ses)
  const query: Record<string, string> = {
    id: String(id),
    name: info.file_name,
    path: info.file_path,
    publicMinSec: String(lim.public.minDurationSec),
    publicMaxSec: String(lim.public.maxDurationSec),
    privateMinSec: String(lim.private.minDurationSec),
    privateMaxSec: String(lim.private.maxDurationSec),
    exportWidth: String(lim.maxExportVideoWidth),
    markerEps: String(getCachedMarkerEpsSec()),
  }
  if (info.mv_no && info.mv_no > 0) query.mvNo = String(info.mv_no)
  if (options.playOnly) query.playOnly = '1'
  if (options.startSec !== null) query.t = String(options.startSec)
  if (options.endSec !== null) query.e = String(options.endSec)
  if (options.navMrNo && options.navMrNo > 0) query.navMr = String(options.navMrNo)
  if (options.navFilter) query.navFilter = JSON.stringify(options.navFilter)
  if (
    options.cutStartSec !== undefined && options.cutEndSec !== undefined
    && Number.isFinite(options.cutStartSec) && Number.isFinite(options.cutEndSec)
    && options.cutEndSec > options.cutStartSec
  ) {
    query.cs = String(options.cutStartSec)
    query.ce = String(options.cutEndSec)
  }
  return query
}

function loadSceneEditorPage(win: BrowserWindow, query: Record<string, string>): void {
  if (!deps) return
  if (deps.viteDevServerUrl) {
    void win.loadURL(`${deps.viteDevServerUrl}/scene-editor.html?${new URLSearchParams(query).toString()}`)
  } else {
    void win.loadFile(path.join(deps.rendererDist, 'scene-editor.html'), { query })
  }
}

/** Marker navigation: reload this editor window with another library file. The page unload closes mpv and saves the cut. */
export async function swapSceneEditorFile(
  win: BrowserWindow,
  id: number,
  ses: Session,
  options: { playOnly: boolean; startSec: number },
): Promise<{ ok: boolean; error?: string }> {
  if (!deps) return { ok: false, error: 'Scene editor not configured' }
  const info = getSceneMediaInfo(id)
  if (!info) return { ok: false, error: 'File not found' }
  const other = openWindows.get(id)
  if (other && other !== win && !other.isDestroyed()) other.close()
  for (const [openId, openWin] of openWindows) {
    if (openWin === win) openWindows.delete(openId)
  }
  openWindows.set(id, win)
  const query = await sceneEditorQuery(id, info, ses, {
    playOnly: options.playOnly,
    startSec: Math.max(0, options.startSec),
    endSec: null,
  })
  // The reloaded page keeps the navigation rating level only for this swap
  query.navSwap = '1'
  win.setTitle(sceneEditorTitle(info.file_name))
  loadSceneEditorPage(win, query)
  return { ok: true }
}

let categoryWin: BrowserWindow | null = null
let categoryUrl = ''
let categorySaved: (() => void) | null = null
let categorySaveTimer: ReturnType<typeof setTimeout> | null = null
let categorySaveWatching = false
let categoryPlayhead: { timeSec: number; timeLabel: string; thumbDataUrl?: string } | null = null
let categoryLibraryId: number | null = null
let categoryContextMrNo = 0
let categoryContextPending = 0
let categoryContextFailed = 0
let categoryContextGen = 0
/** Clear on leave only when the editor marker list knows this context. Avoids a clear immediately after ensure. */
let categoryContextFromEditor = false
/** Playhead time (seconds) of the marker just created. Leaving this time by more than epsSec also clears the rating. */
let categoryContextAnchorSec: number | null = null

/** Forward timeline shortcuts to the scene editor unless the category window is taking text input. */
function injectCategoryShortcutForwarder(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  void win.webContents.executeJavaScript(`(() => {
    if (window.__penijoyShortcutForward) return;
    window.__penijoyShortcutForward = true;
    var codes = {
      KeyK: 1, KeyL: 1, Semicolon: 1, Quote: 1,
      ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1,
      Home: 1, End: 1,
      Numpad0: 1, Numpad1: 1, Numpad2: 1, Numpad3: 1, Numpad4: 1,
      Numpad5: 1, Numpad6: 1, Numpad7: 1, Numpad8: 1, Numpad9: 1,
      NumpadDecimal: 1, NumpadAdd: 1, NumpadSubtract: 1
    };
    function typing(e) {
      var el = e.target;
      if (!el || !el.tagName) return false;
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return !!el.isContentEditable;
    }
    function isShortcut(e) {
      var key = e.key;
      if (key === ' ' || key === 'Enter' || key === '[' || key === ']' || key === 'o' || key === 'O' || key === 'p' || key === 'P') return true;
      return !!codes[e.code];
    }
    function forward(type, e) {
      if (typing(e) || !isShortcut(e) || !window.ipcRenderer) return;
      e.preventDefault();
      e.stopPropagation();
      window.ipcRenderer.send('penijoy-scene-shortcut', {
        type: type,
        key: e.key,
        code: e.code,
        repeat: !!e.repeat,
        shiftKey: !!e.shiftKey,
        ctrlKey: !!e.ctrlKey,
        altKey: !!e.altKey,
        metaKey: !!e.metaKey
      });
    }
    window.addEventListener('keydown', function (e) { forward('keydown', e); }, true);
    window.addEventListener('keyup', function (e) { forward('keyup', e); }, true);
  })()`).catch(() => {})
}

function injectCategoryPlayhead(win: BrowserWindow): void {
  const ph = categoryPlayhead
  if (!ph || win.isDestroyed()) return
  const payload = JSON.stringify({
    timeSec: Number.isFinite(ph.timeSec) ? ph.timeSec : 0,
    timeLabel: ph.timeLabel || '',
    thumbDataUrl: typeof ph.thumbDataUrl === 'string' ? ph.thumbDataUrl : '',
  })
  void win.webContents.executeJavaScript(`(() => {
    const root = document.querySelector('.scene-cat-playhead');
    if (!root) return;
    const data = ${payload};
    root.hidden = false;
    root.setAttribute('data-time-sec', String(data.timeSec));
    const time = root.querySelector('.scene-cat-playhead-time');
    if (time) time.textContent = data.timeLabel || '';
    const img = root.querySelector('.scene-cat-playhead-thumb');
    if (!img) return;
    if (data.thumbDataUrl) {
      img.src = data.thumbDataUrl;
      img.hidden = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
    }
  })()`).catch(() => {})
}

export function getMarkerCategoryLibraryId(): number | null {
  return categoryLibraryId && categoryLibraryId > 0 ? categoryLibraryId : null
}

function categoryMrNoFromUrl(url: string): number {
  const m = /[?&]idx=(\d+)/.exec(url)
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

function rememberCategoryContext(url: string): void {
  categoryContextMrNo = categoryMrNoFromUrl(url)
  categoryContextPending = 0
  categoryContextFailed = 0
  categoryContextGen += 1
  categoryContextFromEditor = categoryContextMrNo > 0
  categoryContextAnchorSec = null
}

export function setMarkerCategoryUrlIdx(mrNo: number, fromEditor = true): void {
  if (!(mrNo > 0) || !categoryUrl) return
  categoryUrl = categoryUrl.replace(/([?&]idx=)\d+/, `$1${mrNo}`)
  rememberCategoryContext(categoryUrl)
  categoryContextFromEditor = fromEditor
  if (!fromEditor) {
    const t = categoryPlayhead?.timeSec
    categoryContextAnchorSec = typeof t === 'number' && Number.isFinite(t) ? t : null
  }
}

let performerWin: BrowserWindow | null = null
let navPickerWin: BrowserWindow | null = null

/** Actress + My Category filter in one window. Same lists as the web MY MARKER page. */
export function openMarkerNavPicker(
  parent: BrowserWindow,
  ses: Session,
  actresses: number[],
  categories: number[],
  categoryOp: 'and' | 'or',
): boolean {
  if (!deps || parent.isDestroyed()) return false
  const url = `${BASE_URL}/index.php?link=page/markerNavPicker&actresses=${actresses.slice(0, 200).join(',')}&categories=${categories.slice(0, 200).join(',')}&op=${categoryOp}&isModal=1`
  const title = 'Marker Filter'
  if (navPickerWin && !navPickerWin.isDestroyed()) {
    if (navPickerWin.getParentWindow() !== parent) {
      navPickerWin.close()
    } else {
      void navPickerWin.loadURL(url)
      if (navPickerWin.isMinimized()) navPickerWin.restore()
      navPickerWin.show()
      navPickerWin.focus()
      return true
    }
  }
  const state = getWindowState('markerNavPicker', 760, 760)
  const win = new BrowserWindow({
    parent,
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 600,
    minHeight: 480,
    title,
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    icon: deps.iconPath,
    webPreferences: {
      preload: deps.preloadPath,
      session: ses,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })
  if (state.isMaximized) win.maximize()
  win.setMenu(null)
  win.webContents.setUserAgent(COLLECTOR_UA)
  win.on('page-title-updated', (e) => { e.preventDefault() })
  trackWindowState(win, 'markerNavPicker')
  navPickerWin = win
  win.on('closed', () => {
    if (navPickerWin === win) navPickerWin = null
  })
  void win.loadURL(url)
  return true
}

export function openMarkerPerformerWindow(parent: BrowserWindow, mrNo: number, timeSec: number | null): boolean {
  if (!deps || parent.isDestroyed() || !(mrNo > 0)) return false
  let url = `${BASE_URL}/index.php?link=penijoy/marker/w/${Math.round(mrNo)}&form_group=addperformer&sceneCategory=1&isModal=1`
  if (timeSec != null && Number.isFinite(timeSec) && timeSec >= 0) {
    url += `&playheadSec=${encodeURIComponent(String(timeSec))}`
  }
  if (performerWin && !performerWin.isDestroyed()) {
    if (performerWin.getParentWindow() !== parent) {
      performerWin.close()
    } else {
      void performerWin.loadURL(url)
      if (performerWin.isMinimized()) performerWin.restore()
      performerWin.show()
      performerWin.focus()
      return true
    }
  }
  const win = new BrowserWindow({
    parent,
    width: 760,
    height: 860,
    minWidth: 420,
    minHeight: 520,
    title: 'Add Performer',
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    icon: deps.iconPath,
    webPreferences: {
      preload: deps.preloadPath,
      session: parent.webContents.session,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })
  win.setMenu(null)
  win.webContents.setUserAgent(COLLECTOR_UA)
  performerWin = win
  win.on('closed', () => {
    if (performerWin === win) performerWin = null
  })
  void win.loadURL(url)
  return true
}

/** Keep the category window open and redraw only this marker's cast. */
export function refreshOpenMarkerCast(mrNo: number): boolean {
  if (!isMarkerCategoryWindowOpen() || !(mrNo > 0)) return false
  const id = Math.round(mrNo)
  void categoryWin!.webContents.executeJavaScript(
    `typeof window.penijoyRefreshMarkerCast==='function'&&window.penijoyRefreshMarkerCast(${id})`,
  ).catch(() => {})
  return true
}

/** Save the form's current selection onto this marker without refreshing the open category window. */
export async function applyFormCategoriesToOpenMarker(mrNo: number): Promise<boolean> {
  if (!isMarkerCategoryWindowOpen() || !(mrNo > 0)) return false
  const id = Math.round(mrNo)
  setMarkerCategoryUrlIdx(id)
  try {
    await categoryWin!.webContents.executeJavaScript(
      `typeof window.penijoySaveFormToMarker==='function'&&window.penijoySaveFormToMarker(${id})`,
    )
    return true
  } catch {
    return false
  }
}

export function isMarkerCategoryWindowOpen(): boolean {
  return !!categoryWin && !categoryWin.isDestroyed()
}

export function closeMarkerCategoryWindow(): boolean {
  if (!categoryWin || categoryWin.isDestroyed()) return false
  categoryWin.close()
  return true
}

/** Update only the playhead time and thumbnail in the open category window (no page reload). */
export function updateMarkerCategoryPlayhead(
  playhead: { timeSec: number; timeLabel: string; thumbDataUrl?: string } | null,
): boolean {
  if (!isMarkerCategoryWindowOpen()) return false
  categoryPlayhead = playhead
  if (playhead) injectCategoryPlayhead(categoryWin!)
  return true
}

/** Swap the open category window's cast and categories for this marker's. Do not reopen the page. */
export function syncOpenMarkerContext(mrNo: number): void {
  if (!isMarkerCategoryWindowOpen() || !(mrNo > 0)) return
  if (categoryContextFailed && mrNo !== categoryContextFailed) categoryContextFailed = 0
  if (mrNo === categoryContextMrNo || mrNo === categoryContextPending || mrNo === categoryContextFailed) {
    if (mrNo === categoryContextMrNo) categoryContextFromEditor = true
    return
  }
  const win = categoryWin!
  const gen = ++categoryContextGen
  categoryContextPending = mrNo
  void win.webContents.executeJavaScript(
    `window.penijoyLoadMarkerContext&&window.penijoyLoadMarkerContext(${mrNo})`,
  ).then((applied) => {
    if (gen !== categoryContextGen) return
    categoryContextPending = 0
    if (applied === true) setMarkerCategoryUrlIdx(mrNo, true)
    else if (applied === 'skip') categoryContextFailed = mrNo
  }).catch(() => {
    if (gen !== categoryContextGen) return
    categoryContextPending = 0
  })
}

/** Clear rating, cast, and category bridges when the playhead leaves the marker (epsSec) or the marker is deleted. */
export function clearOpenMarkerContext(force = false): void {
  if (!isMarkerCategoryWindowOpen()) return
  if (!force && !categoryContextFromEditor) {
    const t = categoryPlayhead?.timeSec
    const anchor = categoryContextAnchorSec
    const stillInside = t != null && anchor != null && Math.abs(t - anchor) <= getCachedMarkerEpsSec()
    if (anchor == null || stillInside) return
  }
  if (!force && categoryContextPending === -1) return
  if (!force && categoryContextMrNo === 0 && categoryContextPending === 0) return
  const win = categoryWin!
  const gen = ++categoryContextGen
  categoryContextPending = -1
  categoryContextFailed = 0
  const discard = force ? 'true' : 'false'
  void win.webContents.executeJavaScript(
    `typeof window.penijoyClearMarkerContext==='function'?window.penijoyClearMarkerContext(${discard}):false`,
  ).then((applied) => {
    if (gen !== categoryContextGen) return
    categoryContextPending = 0
    if (applied === true) {
      categoryContextMrNo = 0
      categoryContextFromEditor = false
      categoryContextAnchorSec = null
      if (categoryUrl) categoryUrl = categoryUrl.replace(/([?&]idx=)\d+/, (_m, prefix: string) => `${prefix}0`)
    }
  }).catch(() => {
    if (gen !== categoryContextGen) return
    categoryContextPending = 0
  })
}

export function getMarkerCategoryPlayheadTimeSec(): number | null {
  const t = categoryPlayhead?.timeSec
  return typeof t === 'number' && Number.isFinite(t) && t >= 0 ? t : null
}

function watchMarkerCategorySaves(ses: Session): void {
  if (categorySaveWatching) return
  categorySaveWatching = true
  ses.webRequest.onCompleted({ urls: ['http://*/*', 'https://*/*'] }, (details) => {
    if (details.method !== 'POST') return
    // Both writer and index: ...?link=penijoy/marker/ctbu/123 or the path form /penijoy/marker/ctbu/123
    if (!/(?:[?&]link=|\/)penijoy\/marker\/ctbu\/\d+/.test(details.url)) return
    if (!categoryWin || categoryWin.isDestroyed()) return
    if (categorySaveTimer) clearTimeout(categorySaveTimer)
    categorySaveTimer = setTimeout(() => {
      categorySaveTimer = null
      categorySaved?.()
    }, 250)
  })
}

/** Marker scene categories. isModal=1 strips the site header and footer; the OS title bar moves the window. */
export function openMarkerCategoryWindow(
  parent: BrowserWindow,
  ses: Session,
  url: string,
  onSaved?: () => void,
  opts?: {
    onlyIfOpen?: boolean
    libraryId?: number
    playhead?: { timeSec: number; timeLabel: string; thumbDataUrl?: string } | null
  },
): { ok: true; opened: boolean } {
  categorySaved = onSaved ?? null
  if (opts && 'playhead' in opts) categoryPlayhead = opts.playhead ?? null
  if (opts?.libraryId && opts.libraryId > 0) categoryLibraryId = opts.libraryId
  watchMarkerCategorySaves(ses)
  if (categoryWin && !categoryWin.isDestroyed() && categoryWin.getParentWindow() !== parent) {
    const old = categoryWin
    categoryWin = null
    categoryUrl = ''
    old.close()
  }

  if (categoryWin && !categoryWin.isDestroyed()) {
    const nextMrNo = categoryMrNoFromUrl(url)
    if (categoryUrl !== url) {
      if (nextMrNo > 0) syncOpenMarkerContext(nextMrNo)
      else {
        categoryUrl = url
        rememberCategoryContext(categoryUrl)
        void categoryWin.loadURL(url)
      }
    }
    injectCategoryPlayhead(categoryWin)
    if (!opts?.onlyIfOpen) {
      if (categoryWin.isMinimized()) categoryWin.restore()
      categoryWin.show()
      categoryWin.focus()
    }
    return { ok: true, opened: true }
  }

  if (opts?.onlyIfOpen) return { ok: true, opened: false }

  const state = getWindowState('markerCategory', 640, 760)
  const win = new BrowserWindow({
    parent,
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 420,
    minHeight: 480,
    title: 'My Category',
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    icon: deps?.iconPath,
    webPreferences: {
      preload: deps?.preloadPath,
      session: ses,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })
  if (state.isMaximized) win.maximize()
  win.setMenu(null)
  win.webContents.setUserAgent(COLLECTOR_UA)
  win.on('page-title-updated', (e) => {
    e.preventDefault()
  })
  win.webContents.on('did-finish-load', () => {
    if (categoryWin !== win) return
    injectCategoryShortcutForwarder(win)
    injectCategoryPlayhead(win)
  })
  trackWindowState(win, 'markerCategory')
  categoryWin = win
  categoryUrl = url
  rememberCategoryContext(categoryUrl)
  win.on('closed', () => {
    if (categoryWin === win) {
      categoryWin = null
      categoryUrl = ''
      categoryPlayhead = null
      categoryLibraryId = null
      categoryContextMrNo = 0
      categoryContextPending = 0
      categoryContextFailed = 0
      categoryContextFromEditor = false
      categoryContextAnchorSec = null
      categoryContextGen += 1
      categorySaved?.()
    }
  })
  void win.loadURL(url)
  return { ok: true, opened: true }
}

/** Apply a marker deleted on the web to the open editor so saving on close does not restore it */
export function notifySceneMarkersRemoved(id: number, removedMs: number[]): void {
  const w = openWindows.get(id)
  if (w && !w.isDestroyed()) w.webContents.send('scene-editor-markers-removed', { removedMs })
}

export function closeAllSceneEditors(): void {
  for (const w of openWindows.values()) {
    if (!w.isDestroyed()) w.close()
  }
  openWindows.clear()
}
