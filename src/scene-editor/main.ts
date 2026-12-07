import './style.css'
import { BASE_URL, SCENE_TIMELINE_THUMB_MAX_WIDTH } from '../config'

// ─────────────────────────────────────────────────────────────────────────────
// Scene Editor renderer
// ─────────────────────────────────────────────────────────────────────────────
// Entry: ?id=<library.id>&name=<filename>
// The video is streamed by the media://library/<id> protocol handler registered in main.

const DEFAULT_FPS = 30
const FRAME = 1 / DEFAULT_FPS
/** Default playhead/cut nudge step (seconds). Shift = 1 second, Ctrl = 1 frame */
const STEP_SEC_DEFAULT = 5
const STEP_SEC_SHIFT = 1
const STEP_SEC_KEYPAD_JUMP = 30
/** One keyboard volume step (%) */
const VOLUME_STEP_PCT = 5
/** Touch tolerance (seconds) used only when jumping to the previous/next marker. Same-marker matching uses the server marker.epsSec */
const MARKER_EPS = 0.05
/** Drift allowance (seconds) so a marker just passed is skipped when jumping markers during playback */
const MARKER_NAV_DRIFT_SEC = 3
/** How close (px) a cut-handle drag must be to snap to the playhead */
const HANDLE_SNAP_PX = 10
/** Timeline zoom — scale per button click, scale per wheel step, and the shortest span (seconds) still visible at max zoom */
const TIMELINE_ZOOM_BUTTON_FACTOR = 2
const TIMELINE_ZOOM_WHEEL_FACTOR = 1.25
const TIMELINE_MIN_VIEW_SEC = 10
/** Auto-scroll the timeline while scrubbing once the cursor is within this distance (px) of an edge */
const TIMELINE_EDGE_SCROLL_PX = 24

const params = new URLSearchParams(location.search)
const idStr = params.get('id')
const fileName = params.get('name') ?? 'Untitled'
const filePath = params.get('path') || fileName
const movieNoRaw = parseInt(params.get('mvNo') ?? '', 10)
const movieNo = Number.isFinite(movieNoRaw) && movieNoRaw > 0 ? movieNoRaw : 0

function parseSecParam(key: string, fallback: number, allowZero = false): number {
  const v = parseInt(params.get(key) ?? '', 10)
  if (!Number.isFinite(v)) return fallback
  if (v === 0) return allowZero ? 0 : fallback
  return v > 0 ? v : fallback
}
const publicMinSec = parseSecParam('publicMinSec', 5)
const publicMaxSec = parseSecParam('publicMaxSec', 600)
const privateMinSec = parseSecParam('privateMinSec', 5)
const privateMaxSec = parseSecParam('privateMaxSec', 0, true)
/** Max export video width (px) — server isLogin `scene.maxExportVideoWidth` */
const maxExportVideoWidth = parseSecParam('exportWidth', 400)
/** Same-marker tolerance (seconds) — server isLogin `marker.epsSec` */
const markerEpsRaw = parseFloat(params.get('markerEps') ?? '')
const markerEpsSec = Number.isFinite(markerEpsRaw) && markerEpsRaw >= 0 ? markerEpsRaw : 5
/** Play button and similar: hide the cut-edit UI, play the original directly, and use markers only */
let playOnlyMode = params.get('playOnly') === '1' || params.get('playOnly') === 'true'
/** Play-mode start time (seconds) — applied once after loadedmetadata */
let playStartSec = Math.max(0, parseFloat(params.get('t') ?? '') || 0)
/** Playhead to keep when reopening cut mode. null if t is missing */
const openAtSec = params.has('t') ? playStartSec : null
let pendingOpenAtSec: number | null = openAtSec
function querySec(key: string): number | null {
  if (!params.has(key)) return null
  const v = parseFloat(params.get(key) ?? '')
  return Number.isFinite(v) ? v : null
}
/** Work area passed across a mode switch. Use the saved value if none was passed */
const handoffCutStart = querySec('cs')
const handoffCutEnd = querySec('ce')

const app = document.getElementById('scene-app')!
// Scene registration is on hold. Hide only the related controls; keep the markup and behavior.
app.classList.add('scene-reg-paused')

if (!idStr) {
  app.innerHTML = `<div style="padding:2rem;color:#f87171">Missing id in query string.</div>`
  throw new Error('Missing id')
}
const id = parseInt(idStr, 10)
if (!Number.isFinite(id)) {
  app.innerHTML = `<div style="padding:2rem;color:#f87171">Invalid id in query string.</div>`
  throw new Error('Invalid id')
}

// Chromium reuses media data for the same URL, so the original→proxy switch must change the URL query to force a new request
const mediaBaseSrc = `media://library/${encodeURIComponent(String(id))}`
let mediaSrc = mediaBaseSrc
let mediaLoadSeq = 0

// ── Layout ───────────────────────────────────────────────────────────────────
app.innerHTML = `
  <header class="scene-header">
    <div class="scene-title-group">
      <div class="scene-title" title="${escape(filePath)}">${escape(filePath)}</div>
      ${movieNo ? `<button type="button" class="scene-title-view" id="btn-movie-view">View</button>` : ''}
    </div>
    <div class="scene-time" id="header-time">00:00.000 / 00:00.000</div>
  </header>

  <section class="scene-previews">
    <div class="preview preview--start">
      <span class="preview-label">Cut Start</span>
      <video id="vid-start" preload="metadata" muted></video>
      <img id="still-start" class="preview-still" alt="" hidden>
      <span class="preview-time" id="time-start">--:--.---</span>
    </div>
    <div class="preview preview--main">
      <div class="preview-stage" id="stage-main">
        <video id="vid-main" preload="metadata"></video>
      </div>
      <div class="preview-chrome">
        <span class="preview-label preview-label--bar">Playhead</span>
        <div class="preview-audio" id="preview-audio">
          <button type="button" class="preview-audio-btn" id="btn-mute" title="Mute" aria-label="Mute" aria-pressed="false">
            <span class="preview-audio-icon" id="icon-mute" aria-hidden="true"></span>
          </button>
          <input type="range" class="preview-volume" id="volume-slider" min="0" max="100" value="100" aria-label="Volume">
        </div>
        <span class="preview-time" id="time-main">--:--.---</span>
      </div>
    </div>
    <div class="preview preview--end">
      <span class="preview-label">Cut End</span>
      <video id="vid-end" preload="metadata" muted></video>
      <img id="still-end" class="preview-still" alt="" hidden>
      <span class="preview-time" id="time-end">--:--.---</span>
    </div>
  </section>

  <section class="scene-timeline-wrap">
    <div class="timeline-controls">
      <div class="timeline-controls-side timeline-zoom" role="group" aria-label="Timeline zoom">
        <button type="button" class="btn-secondary timeline-zoom-btn" id="btn-zoom-out" title="Zoom out timeline (Numpad -)" aria-label="Zoom out timeline" disabled>−</button>
        <button type="button" class="btn-secondary timeline-zoom-btn" id="btn-zoom-in" title="Zoom in timeline (Numpad +)" aria-label="Zoom in timeline">+</button>
        <span class="timeline-zoom-label" id="timeline-zoom-label">1x</span>
      </div>
      <div class="timeline-controls-center">
      <div class="marker-nav" role="group" aria-label="Marker navigation">
        <button type="button" class="btn-secondary timeline-toggle" id="btn-nav-settings" title="Marker navigation settings" aria-label="Marker navigation settings">
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M19.14 12.94c.04-.3.06-.61.06-.94s-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7 7 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.47.47 0 0 0-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.48.48 0 0 0-.59.22L2.74 8.87a.47.47 0 0 0 .12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.48.48 0 0 0-.12-.61zM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2z"/>
            </svg>
          </span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle marker-nav-pick" id="btn-nav-filter" title="Actress / My Category filter" aria-label="Actress and My Category filter" disabled>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
            </svg>
          </span>
          <span class="marker-nav-count" id="nav-actress-count">0</span>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M22 11V3h-7v3H9V3H2v8h7V8h2v10h4v3h7v-8h-7v3h-2V8h2v3z"/>
            </svg>
          </span>
          <span class="marker-nav-count" id="nav-category-count">0</span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle marker-nav-step" id="btn-nav-prev" title="Previous (navigation history)" aria-label="Previous in navigation history" disabled>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M15.5 19.1 8.4 12l7.1-7.1 1.4 1.4L11.2 12l5.7 5.7z"/>
            </svg>
          </span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle marker-nav-star-btn" id="btn-nav-star-prev" title="Nearest lower-rated marker" aria-label="Nearest lower-rated marker" disabled><span class="marker-nav-star" aria-hidden="true">☆</span></button>
        <span class="marker-nav-stars" id="nav-stars"></span>
        <button type="button" class="btn-secondary timeline-toggle marker-nav-star-btn" id="btn-nav-star-next" title="Nearest higher-rated marker" aria-label="Nearest higher-rated marker" disabled><span class="marker-nav-star is-half" aria-hidden="true">★</span></button>
        <button type="button" class="btn-secondary timeline-toggle marker-nav-step" id="btn-nav-next" title="Next marker" aria-label="Next marker" disabled>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M8.5 4.9 15.6 12l-7.1 7.1-1.4-1.4L12.8 12 7.1 6.3z"/>
            </svg>
          </span>
        </button>
      </div>
      <button type="button" class="btn-secondary timeline-toggle" id="btn-play-stop" title="Play (Space, Numpad 0)" aria-label="Play" aria-pressed="false">
        <span class="timeline-icon" id="icon-play-stop" aria-hidden="true">
          <svg viewBox="0 0 24 24" class="timeline-svg-icon timeline-svg-icon--play">
            <path d="M8 5v14l11-7z"/>
          </svg>
        </span>
      </button>
      <button type="button" class="btn-secondary timeline-toggle" id="btn-loop-toggle" title="Loop Off" aria-label="Loop Off" aria-pressed="false">
        <span class="timeline-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" class="timeline-svg-icon timeline-svg-icon--loop">
            <path d="M7 7h9V4l5 4-5 4V9H7a4 4 0 0 0 0 8h3v2H7a6 6 0 0 1 0-12zm10 10H8v3l-5-4 5-4v3h9a4 4 0 1 0 0-8h-3V5h3a6 6 0 0 1 0 12z"/>
          </svg>
        </span>
      </button>
      <div class="timeline-toggle-group" role="group" aria-label="Markers">
        <button type="button" class="btn-secondary timeline-toggle" id="btn-marker-prev" title="Previous marker (tap Numpad 7, hold for cut start)" aria-label="Previous marker" disabled>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M15.5 19.1 8.4 12l7.1-7.1 1.4 1.4L11.2 12l5.7 5.7z"/>
            </svg>
          </span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle" id="btn-marker-toggle" title="Add marker (Numpad 5)" aria-label="Add marker" aria-pressed="false">
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M6 3h12v18l-6-4-6 4z"/>
            </svg>
          </span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle" id="btn-marker-category" title="My Category (Numpad .)" aria-label="My Category">
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M22 11V3h-7v3H9V3H2v8h7V8h2v10h4v3h7v-8h-7v3h-2V8h2v3z"/>
            </svg>
          </span>
        </button>
        <button type="button" class="btn-secondary timeline-toggle" id="btn-marker-next" title="Next marker (tap Numpad 9, hold for cut end)" aria-label="Next marker" disabled>
          <span class="timeline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" class="timeline-svg-icon">
              <path d="M8.5 4.9 15.6 12l-7.1 7.1-1.4-1.4L12.8 12 7.1 6.3z"/>
            </svg>
          </span>
        </button>
      </div>
      </div>
      <div class="timeline-controls-side timeline-controls-side--end">
        <div class="scene-visibility" id="scene-visibility" role="group" aria-label="Scene visibility">
          <button type="button" class="btn-secondary scene-visibility-btn is-active" data-visibility="public" title="Public scene: shared with everyone, cut length limited">Public</button>
          <button type="button" class="btn-secondary scene-visibility-btn" data-visibility="private" title="Private scene: only you can see it, no max cut length, registered instantly">Private</button>
        </div>
        <button type="button" class="btn-primary" id="btn-register-scene">Register scene</button>
      </div>
    </div>
    <div class="scene-timeline" id="timeline">
      <div class="timeline-track" id="timeline-track">
      <div class="timeline-seek-strip" id="timeline-seek-strip" title="Click to seek"></div>
      <div class="timeline-scenes" id="timeline-scenes"></div>
      <div class="timeline-markers" id="timeline-markers"></div>
      <div class="cut-area" id="cut-area" title="Drag to move selection">
        <span class="cut-area-duration" id="cut-area-duration"></span>
      </div>
      <div class="cut-handle cut-handle--start" id="cut-handle-start" title="Cut start ([)"></div>
      <div class="cut-handle cut-handle--end" id="cut-handle-end" title="Cut end (])"></div>
      <div class="playhead" id="playhead">
        <div class="playhead-line"></div>
        <div class="playhead-grip" id="playhead-grip" title="Drag playhead"></div>
      </div>
      </div>
    </div>
    <div class="timeline-ruler" id="ruler"></div>
  </section>

  <footer class="scene-bottom">
    <div class="bottom-info" id="cut-info">Cut: 00:00.000 — 00:00.000 (0.000s)</div>
    <div class="bottom-actions">
      <button type="button" class="btn-secondary" id="btn-shortcuts">Shortcuts</button>
    </div>
  </footer>

  <div class="prep-overlay" id="prep-overlay">
    <div class="prep-box">
      <div class="prep-title" id="prep-title">Preparing video…</div>
      <div class="prep-sub"   id="prep-sub">Initializing</div>
      <div class="prep-bar"><div class="prep-bar-fill" id="prep-bar-fill"></div></div>
      <div class="prep-hint">First open may take a moment. Subsequent opens are instant.</div>
    </div>
  </div>
`

// ── DOM references ───────────────────────────────────────────────────────────
const vidMain  = document.getElementById('vid-main')  as HTMLVideoElement
const vidStart = document.getElementById('vid-start') as HTMLVideoElement
const vidEnd   = document.getElementById('vid-end')   as HTMLVideoElement
const timeline   = document.getElementById('timeline')!
const timelineTrack = document.getElementById('timeline-track')!
const btnZoomIn  = document.getElementById('btn-zoom-in') as HTMLButtonElement
const btnZoomOut = document.getElementById('btn-zoom-out') as HTMLButtonElement
const zoomLabelEl = document.getElementById('timeline-zoom-label')!
const timelineMarkersEl = document.getElementById('timeline-markers')!
const timelineScenesEl = document.getElementById('timeline-scenes')!
const sceneVisibilityEl = document.getElementById('scene-visibility')!
const cutAreaEl  = document.getElementById('cut-area')!
const cutAreaDurationEl = document.getElementById('cut-area-duration')!
const handleStart = document.getElementById('cut-handle-start')!
const handleEnd   = document.getElementById('cut-handle-end')!
const playheadEl  = document.getElementById('playhead')!
const playheadGrip = document.getElementById('playhead-grip')!
const rulerEl     = document.getElementById('ruler')!
const headerTime  = document.getElementById('header-time')!
const btnMovieView = document.getElementById('btn-movie-view') as HTMLButtonElement | null
btnMovieView?.addEventListener('click', () => {
  if (!movieNo) return
  void window.ipcRenderer.invoke('penijoy-open-external', `${BASE_URL}/index.php?link=penijoy/movie/v/${movieNo}`)
})
const timeStartEl = document.getElementById('time-start')!
const timeMainEl  = document.getElementById('time-main')!
const timeEndEl   = document.getElementById('time-end')!
const cutInfoEl   = document.getElementById('cut-info')!
const btnPlayStop = document.getElementById('btn-play-stop') as HTMLButtonElement
const btnLoopToggle = document.getElementById('btn-loop-toggle') as HTMLButtonElement
const btnMarkerPrev = document.getElementById('btn-marker-prev') as HTMLButtonElement
const btnMarkerToggle = document.getElementById('btn-marker-toggle') as HTMLButtonElement
const btnMarkerCategory = document.getElementById('btn-marker-category') as HTMLButtonElement
const btnMarkerNext = document.getElementById('btn-marker-next') as HTMLButtonElement
const btnShortcuts = document.getElementById('btn-shortcuts') as HTMLButtonElement
const btnRegister  = document.getElementById('btn-register-scene') as HTMLButtonElement
const prepOverlay  = document.getElementById('prep-overlay') as HTMLDivElement
const prepTitle    = document.getElementById('prep-title')!
const prepSub      = document.getElementById('prep-sub')!
const prepBarFill  = document.getElementById('prep-bar-fill') as HTMLDivElement
const previewsEl   = document.querySelector('.scene-previews') as HTMLElement
const previewStartEl = document.querySelector('.preview--start') as HTMLElement
const previewEndEl   = document.querySelector('.preview--end') as HTMLElement
const btnMute        = document.getElementById('btn-mute') as HTMLButtonElement
const iconMute       = document.getElementById('icon-mute')!
const volumeSlider   = document.getElementById('volume-slider') as HTMLInputElement
const previewMainEl  = document.querySelector('.preview--main') as HTMLElement
const previewAudioEl = document.getElementById('preview-audio') as HTMLElement
const btnNavSettings = document.getElementById('btn-nav-settings') as HTMLButtonElement
const btnNavFilter = document.getElementById('btn-nav-filter') as HTMLButtonElement
const btnNavPrev = document.getElementById('btn-nav-prev') as HTMLButtonElement
const btnNavStarPrev = document.getElementById('btn-nav-star-prev') as HTMLButtonElement
const btnNavStarNext = document.getElementById('btn-nav-star-next') as HTMLButtonElement
const btnNavNext = document.getElementById('btn-nav-next') as HTMLButtonElement
const navActressCountEl = document.getElementById('nav-actress-count')!
const navCategoryCountEl = document.getElementById('nav-category-count')!
const navStarsEl = document.getElementById('nav-stars')!

// Set the video src only after the proxy is ready.

// ── State ────────────────────────────────────────────────────────────────────
let duration = 0
let cutStart = 0
let cutEnd   = 0
let loopEnabled = false
let markers: number[] = []
/** Marker time (ms) → server mr_no. The category window opens with this id. */
const markerNos = new Map<number, number>()
/** Marker time (ms) → number of scene categories I registered */
const markerCats = new Map<number, number>()
const markerRatings = new Map<number, number>()
/** mr_no → rating. Draw the badge from this even if it drifts from the timeline key. */
const markerRatingByNo = new Map<number, number>()
let markerBusy = false

/** Marker navigation — every marker I own whose file is in the local library */
type NavMarker = { mr_no: number; mv_no: number; file_id: number; ms: number; rating: number; actresses: number[]; categories: number[] }
type NavActress = { ac_no: number; name: string; name_ja: string; thumb: string; count: number }
type NavCategory = { ct_no: number; name: string; depth: number }
type NavPrefs = {
  settings: { actress: 'same' | 'random'; movie: 'same' | 'random'; categoryOp: 'and' | 'or' }
  actresses: number[]
  categories: number[]
  /** Filter rating in half stars (0 = every marker) */
  minRating: number
}
type NavEntry = { mr_no: number; file_id: number; ms: number }
/** Filters and settings survive app restarts. History lives per window and survives the reload that switches files. */
const NAV_PREFS_KEY = 'penijoy-marker-nav'
const NAV_HISTORY_KEY = 'penijoy-marker-nav-history'
const NAV_DISPLAY_KEY = 'penijoy-marker-nav-display'
const NAV_HISTORY_MAX = 500
const navPrefs = loadNavPrefs()
const navHistory = loadNavHistory()
let navMarkers: NavMarker[] = []
let navFileMarkers: NavMarker[] = []
let navActresses: NavActress[] = []
let navCategories: NavCategory[] = []
let navPoolCount = 0
let navLoaded = false
let navBusy = false
let navReloadTimer: ReturnType<typeof setTimeout> | null = null
let navStarsKey = ''
/** Marker opened from the web — its cast and My Category become the filters once navigation data loads */
let navPendingMrNo = Math.max(0, parseInt(params.get('navMr') ?? '', 10) || 0)
type NavFilter = { actresses: number[]; categories: number[]; categoryOp: 'and' | 'or' }
/** Filters from web MY MARKER "PLAY MARKERS" — used instead of the opened marker's own cast/category/rating */
let navPendingFilter = parseNavFilter(params.get('navFilter'))

function parseNavFilter(raw: unknown): NavFilter | null {
  let v = raw
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return null }
  }
  if (!v || typeof v !== 'object') return null
  const f = v as Partial<NavFilter>
  const ids = (a: unknown) => (Array.isArray(a) ? a : []).map((n) => Math.round(Number(n))).filter((n) => n > 0)
  return { actresses: ids(f.actresses), categories: ids(f.categories), categoryOp: f.categoryOp === 'and' ? 'and' : 'or' }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
let editorStateLoaded = false
let sidePreviewsVisible = true
let savedVolume = 1
/** Private tab: no max cut length, and register immediately with no form */
let scenePrivate = false

function activeMinSec(): number {
  return scenePrivate ? privateMinSec : publicMinSec
}
function activeMaxSec(): number {
  return scenePrivate ? privateMaxSec : publicMaxSec
}
/** Timeline zoom (1 = full duration) and the time (seconds) at the left edge of the view */
let timelineZoom = 1
let timelineViewStart = 0
/** Range-playback end time — pause when reached. Cleared when the user moves the playhead */
let playStopAtSec: number | null = null
/** Range-playback end time received before the video loaded (?e=) */
let pendingStopAtSec: number | null = querySec('e')

let usingMpv = false
let mediaReady = false
let regPreviewOn = false
let regPreviewHandler: ((time: number) => void) | null = null
let scrubbing = false
let pendingSeekTime: number | null = null
let scrubSeekTimer = 0
let seekHoldTimer = 0
let seekExact = false
const clock = { time: 0, paused: true }
const stillStart = document.getElementById('still-start') as HTMLImageElement
const stillEnd = document.getElementById('still-end') as HTMLImageElement
const stageMain = document.getElementById('stage-main') as HTMLElement
const stillToken = { start: { n: 0 }, end: { n: 0 } }
let lastMpvState: { time?: number; paused?: boolean; duration?: number } | null = null
/** Briefly ignore a stale mpv paused value right after a local play/pause */
let transportLockUntil = 0
let transportLockPaused: boolean | null = null

function lockTransportPaused(paused: boolean) {
  transportLockPaused = paused
  transportLockUntil = performance.now() + 250
}

function mediaTime(): number {
  return usingMpv ? clock.time : vidMain.currentTime
}

function mediaPaused(): boolean {
  return usingMpv ? clock.paused : vidMain.paused
}

function writeVolume(v: number) {
  const next = Math.max(0, Math.min(1, v))
  vidMain.volume = next
  if (usingMpv) window.ipcRenderer.send('penijoy-mpv-volume', { volume: next, muted: vidMain.muted })
}

function writeMuted(m: boolean) {
  vidMain.muted = m
  if (usingMpv) window.ipcRenderer.send('penijoy-mpv-volume', { volume: vidMain.volume, muted: m })
}

function armSeekHold() {
  if (seekHoldTimer) window.clearTimeout(seekHoldTimer)
  seekHoldTimer = window.setTimeout(() => {
    if (scrubbing) return
    pendingSeekTime = null
    renderPlayhead()
  }, 1500)
}

function setMediaTime(t: number, exact = true) {
  if (!usingMpv) {
    vidMain.currentTime = t
    return
  }
  clock.time = t
  pendingSeekTime = t
  seekExact = !scrubbing && exact
  if (scrubbing || !exact) {
    armSeekHold()
    if (scrubSeekTimer) return
    scrubSeekTimer = window.setTimeout(() => {
      scrubSeekTimer = 0
      window.ipcRenderer.send('penijoy-mpv-seek', { time: clock.time, exact: false })
    }, 40)
    return
  }
  if (scrubSeekTimer) {
    window.clearTimeout(scrubSeekTimer)
    scrubSeekTimer = 0
  }
  window.ipcRenderer.send('penijoy-mpv-seek', { time: t, exact: true })
  armSeekHold()
}

function mediaPlay(): Promise<void> {
  if (usingMpv) {
    clock.paused = false
    lockTransportPaused(false)
    window.ipcRenderer.send('penijoy-mpv-play')
    renderTransportButtons()
    scheduleCategoryPlayheadSync()
    return Promise.resolve()
  }
  const p = vidMain.play().then(() => {}, () => {})
  scheduleCategoryPlayheadSync()
  return p
}

function mediaPause() {
  if (usingMpv) {
    clock.paused = true
    lockTransportPaused(true)
    window.ipcRenderer.send('penijoy-mpv-pause')
    renderTransportButtons()
    scheduleCategoryPlayheadSync(true)
    return
  }
  vidMain.pause()
  scheduleCategoryPlayheadSync(true)
}

function stageBounds() {
  const rect = stageMain.getBoundingClientRect()
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

function syncMpvBounds() {
  if (!usingMpv) return
  window.ipcRenderer.send('penijoy-mpv-bounds', stageBounds())
}

function syncMpvCover() {
  if (!usingMpv) return
  const covered = !!document.querySelector('.modal-overlay')
  window.ipcRenderer.send('penijoy-mpv-visible', { visible: !covered })
  const blockPreview = !!document.querySelector('.scene-reg-cat-modal-overlay')
  window.ipcRenderer.send('penijoy-mpv-preview-visible', { visible: regPreviewOn && !blockPreview })
}

async function paintStill(img: HTMLImageElement, t: number, token: { n: number }) {
  const mine = ++token.n
  const slot = img.id.replace(/^(scene-reg-)?still-/, '')
  const r = await window.ipcRenderer.invoke('penijoy-mpv-frame', { id, time: t, slot }) as { ok?: boolean; dataUrl?: string }
  if (mine !== token.n || !r?.ok || !r.dataUrl) return
  img.src = r.dataUrl
  img.hidden = false
}

function onMediaReady(nextDuration: number) {
  if (!(nextDuration > 0) || mediaReady) return
  mediaReady = true
  duration = nextDuration
  void window.ipcRenderer.invoke('penijoy-library-remember-duration', {
    id,
    durationSec: Math.floor(nextDuration),
  })
  initCutRange()
  applyHandoffCutRange()
  timelineZoom = 1
  timelineViewStart = 0
  renderTimelineView()
  renderCutInfo()
  renderPlayhead()
  schedulePreviewSeek('start')
  schedulePreviewSeek('end')
  void loadEditorState()
  void loadMyScenes()
  if (playOnlyMode) {
    const t = pendingOpenAtSec !== null ? pendingOpenAtSec : (playStartSec > 0 ? playStartSec : null)
    if (t !== null) {
      seekMain(t)
      playStartSec = 0
      pendingOpenAtSec = null
    }
    playStopAtSec = pendingStopAtSec
    pendingStopAtSec = null
    if (usingMpv) startPlayOnlyPlayback()
  }
}

function onMediaTick() {
  const t = mediaTime()
  if (playStopAtSec !== null && t >= playStopAtSec) {
    playStopAtSec = null
    mediaPause()
  }
  if (loopEnabled && cutEnd > cutStart && t >= cutEnd) {
    const nextTime = clamp(cutStart, 0, duration)
    pendingSeekTime = nextTime
    renderPlayhead(nextTime)
    setMediaTime(nextTime)
    return
  }
  if (scrubbing) return
  if (pendingSeekTime !== null) {
    if (!usingMpv && Math.abs(t - pendingSeekTime) < 0.75) pendingSeekTime = null
    else return
  }
  renderPlayhead()
  scheduleCategoryPlayheadSync()
}

function applyMpvState(p: { time?: number; paused?: boolean; duration?: number }) {
  const wasPaused = clock.paused
  if (typeof p.time === 'number' && p.time >= 0) {
    if (pendingSeekTime !== null) {
      if (seekExact && Math.abs(p.time - pendingSeekTime) <= 0.45) {
        pendingSeekTime = null
        clock.time = p.time
      }
    } else if (!scrubbing) {
      clock.time = p.time
    }
  }
  if (typeof p.paused === 'boolean') {
    const locked = performance.now() < transportLockUntil && transportLockPaused !== null
    if (locked && p.paused !== transportLockPaused) {
      // Drop a stale paused that arrives right after a local toggle (avoids button flicker and a one-step toggle offset)
    } else {
      clock.paused = p.paused
      if (locked && p.paused === transportLockPaused) {
        transportLockUntil = 0
        transportLockPaused = null
      }
    }
  }
  if (typeof p.duration === 'number' && p.duration > 0) onMediaReady(p.duration)
  if (wasPaused !== clock.paused) renderTransportButtons()
  if (mediaReady) onMediaTick()
}

type MyScene = {
  sc_no: number
  type: 'scene' | 'scenePrivate'
  sc_start_sec: number
  sc_end_sec: number
  start_image: string
  end_image: string
}
/** Scenes I registered for this title — top timeline lane */
let myScenes: MyScene[] = []

// ── Utilities ────────────────────────────────────────────────────────────────
function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function fmt(t: number): string {
  if (!Number.isFinite(t) || t < 0) return '00:00.000'
  const m = Math.floor(t / 60)
  const s = t - m * 60
  const sec = Math.floor(s)
  const ms  = Math.round((s - sec) * 1000)
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

/** Center label for the work area — 45s, 60s, 1min 25s, 2min */
function fmtCutDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec))
  if (total < 60) return `${total}s`
  const min = Math.floor(total / 60)
  const s = total % 60
  if (s === 0) return `${min}min`
  return `${min}min ${s}s`
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function pctOf(t: number): number {
  if (duration <= 0) return 0
  return (t / duration) * 100
}

function xToTime(clientX: number): number {
  const rect = timelineTrack.getBoundingClientRect()
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
  return ratio * duration
}

/** Apply zoom and pan to the track (full duration = track width) */
function renderTimelineView() {
  const maxZoom = Math.max(1, duration / TIMELINE_MIN_VIEW_SEC)
  timelineZoom = clamp(timelineZoom, 1, maxZoom)
  const span = duration / timelineZoom
  timelineViewStart = clamp(timelineViewStart, 0, Math.max(0, duration - span))
  timelineTrack.style.width = `${timelineZoom * 100}%`
  timelineTrack.style.left = `${duration > 0 ? -(timelineViewStart / duration) * timelineZoom * 100 : 0}%`
  timeline.classList.toggle('is-zoomed', timelineZoom > 1)
  btnZoomOut.disabled = timelineZoom <= 1
  btnZoomIn.disabled = timelineZoom >= maxZoom - 1e-6 || duration <= 0
  zoomLabelEl.textContent = `${timelineZoom < 10 ? timelineZoom.toFixed(1).replace(/\.0$/, '') : Math.round(timelineZoom)}x`
  renderRuler()
  renderCutArea()
}

/** Zoom so anchorSec stays at anchorRatio (0–1) on screen */
function zoomTimeline(nextZoom: number, anchorSec: number, anchorRatio: number) {
  if (duration <= 0) return
  timelineZoom = clamp(nextZoom, 1, Math.max(1, duration / TIMELINE_MIN_VIEW_SEC))
  timelineViewStart = anchorSec - anchorRatio * (duration / timelineZoom)
  renderTimelineView()
  renderMyScenes()
}

function snapSecThreshold(): number {
  const rect = timelineTrack.getBoundingClientRect()
  const pxPerSec = rect.width > 0 && duration > 0 ? rect.width / duration : 0
  if (pxPerSec <= 0) return 0
  return HANDLE_SNAP_PX / pxPerSec
}

function maybeSnapToPlayhead(t: number): number {
  const snapSec = snapSecThreshold()
  if (snapSec <= 0) return t
  if (Math.abs(t - mediaTime()) <= snapSec) return mediaTime()
  return t
}

/** Max cut length for the current tab. maxDurationSec 0 means the whole video */
function maxCutSec(): number {
  const cap = activeMaxSec()
  if (cap <= 0) return Math.max(activeMinSec(), duration)
  return cap
}

/** Cut start — with the end fixed, clamp to min/max length and the video range */
function clampCutStart(start: number, end: number): number {
  const lo = Math.max(0, end - maxCutSec())
  const hi = Math.min(end - activeMinSec(), end - FRAME)
  return clamp(start, lo, hi)
}

/** Cut end — with the start fixed, clamp to min/max length and the video range */
function clampCutEnd(start: number, end: number): number {
  const lo = Math.min(duration, start + activeMinSec())
  const hi = Math.min(duration, start + maxCutSec())
  return clamp(end, lo, hi)
}

function setCutStart(next: number) {
  cutStart = clampCutStart(next, cutEnd)
  renderCutArea()
  renderCutInfo()
  schedulePreviewSeek('start')
  schedulePersistEditorState()
}

function setCutEnd(next: number) {
  cutEnd = clampCutEnd(cutStart, next)
  renderCutArea()
  renderCutInfo()
  schedulePreviewSeek('end')
  schedulePersistEditorState()
}

/** Move the whole cut while keeping its length. Snap if the start or end is near the playhead. If len is given, resize to that length first, then move */
function moveCutRange(newStart: number, len = cutEnd - cutStart) {
  if (duration > 0) len = Math.min(Math.max(0, len), duration)
  const playhead = mediaTime()
  const snapSec = snapSecThreshold()

  let start = newStart
  let end = start + len

  if (snapSec > 0) {
    const snapStart = Math.abs(start - playhead) <= snapSec
    const snapEnd = Math.abs(end - playhead) <= snapSec
    if (snapStart && snapEnd) {
      if (Math.abs(start - playhead) <= Math.abs(end - playhead)) {
        start = playhead
        end = start + len
      } else {
        end = playhead
        start = end - len
      }
    } else if (snapStart) {
      start = playhead
      end = start + len
    } else if (snapEnd) {
      end = playhead
      start = end - len
    }
  }

  start = clamp(start, 0, Math.max(0, duration - len))
  cutStart = start
  cutEnd = start + len
  renderCutArea()
  renderCutInfo()
  schedulePreviewSeek('start')
  schedulePreviewSeek('end')
  schedulePersistEditorState()
}

function initCutRange() {
  cutStart = 0
  cutEnd = Math.min(duration, activeMaxSec())
  if (cutEnd - cutStart < activeMinSec()) {
    cutEnd = Math.min(duration, activeMinSec())
  }
}

type SceneEditorPersistState = {
  cutStartSec: number
  cutEndSec: number
  markers: number[]
  markerRows?: { ms: number; mr_no: number; categoryCount?: number; rating?: number }[]
}

function markerKey(t: number): number {
  return Math.round(t * 1000)
}

function applyMarkerRows(rows: { ms: number; mr_no: number; categoryCount?: number; rating?: number }[] | undefined, replace: boolean) {
  if (replace) {
    markerNos.clear()
    markerCats.clear()
    markerRatings.clear()
    markerRatingByNo.clear()
  }
  for (const row of rows ?? []) {
    const ms = Math.round(Number(row.ms))
    const mrNo = Math.round(Number(row.mr_no))
    const count = Math.max(0, Math.round(Number(row.categoryCount ?? 0)))
    const rating = Math.max(0, Math.min(10, Math.round(Number(row.rating ?? 0))))
    if (!(ms >= 0)) continue
    if (mrNo > 0) {
      markerNos.set(ms, mrNo)
      markerRatingByNo.set(mrNo, rating)
    }
    if (Number.isFinite(count)) markerCats.set(ms, count)
    if (Number.isFinite(rating)) markerRatings.set(ms, rating)
  }
}

function persistEditorStateNow() {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  // Saving before the cut range is loaded would overwrite it with the default. Markers live only on the server.
  if (!editorStateLoaded) return Promise.resolve()
  return window.ipcRenderer.invoke('penijoy-scene-editor-state-save', {
    libraryId: id,
    cutStartSec: cutStart,
    cutEndSec: cutEnd,
  }).catch(() => {})
}

function schedulePersistEditorState() {
  if (!editorStateLoaded) return
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    void persistEditorStateNow()
  }, 400)
}

/** Restore the saved cut into the video length and min/max limits. Keep ranges whose start is not 0. */
function applySavedCutRange(savedStart: number, savedEnd: number): boolean {
  if (!(duration > 0 && savedEnd > savedStart)) return false
  let len = savedEnd - savedStart
  // If it exceeds the public max but fits the private limit, restore it on the Private tab
  if (len > publicMaxSec && (privateMaxSec <= 0 || len <= privateMaxSec) && len <= duration) scenePrivate = true
  if (len < activeMinSec() || len > maxCutSec()) return false
  len = clamp(len, activeMinSec(), maxCutSec())
  let start = clamp(savedStart, 0, Math.max(0, duration - activeMinSec()))
  let end = start + len
  if (end > duration) {
    end = duration
    start = Math.max(0, end - len)
  }
  if (end - start < activeMinSec() - 1e-6) return false
  cutStart = start
  cutEnd = end
  return true
}

function applyHandoffCutRange(): boolean {
  if (handoffCutStart === null || handoffCutEnd === null) return false
  return applySavedCutRange(handoffCutStart, handoffCutEnd)
}

async function loadEditorState() {
  const r = await window.ipcRenderer.invoke('penijoy-scene-editor-state-load', id) as
    | { ok: true; state: SceneEditorPersistState; pbfAdded: number }
    | { ok: false; error?: string }
  // If loading fails, also block saving the cut
  if (!r.ok || !r.state) {
    if (r && !r.ok && r.error) showToast(r.error)
    if (applyHandoffCutRange()) {
      renderCutArea()
      renderCutInfo()
      schedulePreviewSeek('start')
      schedulePreviewSeek('end')
    }
    if (!playOnlyMode && pendingOpenAtSec !== null) {
      seekMain(pendingOpenAtSec)
      pendingOpenAtSec = null
    }
    return
  }
  const saved = r.state
  const restoredDb = applySavedCutRange(saved.cutStartSec, saved.cutEndSec)
  const restoredHandoff = applyHandoffCutRange()
  const restored = restoredHandoff || restoredDb
  markers = saved.markers
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= duration)
  markers.sort((a, b) => a - b)
  applyMarkerRows(saved.markerRows, true)
  editorStateLoaded = true
  renderCutArea()
  renderCutInfo()
  renderMarkers()
  schedulePreviewSeek('start')
  schedulePreviewSeek('end')
  if (!playOnlyMode && pendingOpenAtSec !== null) {
    seekMain(pendingOpenAtSec)
    pendingOpenAtSec = null
  } else if (restored && !playOnlyMode) {
    seekMain(cutStart)
  }
  if (r.pbfAdded > 0) showToast(`Imported ${r.pbfAdded} markers from .pbf`)
}

function markerIndexAt(t: number): number {
  return markers.findIndex((m) => Math.abs(m - t) <= MARKER_EPS)
}

/** Nearest marker within markerEpsSec of a time. On a tie, the earlier time wins. */
function markerIndexNear(t: number): number {
  let best = -1
  let bestDist = Infinity
  for (let i = 0; i < markers.length; i++) {
    const d = Math.abs(markers[i]! - t)
    if (d <= markerEpsSec && d < bestDist) {
      bestDist = d
      best = i
    }
  }
  return best
}

function playheadTime(): number {
  return pendingSeekTime ?? mediaTime()
}

/** Marker immediately before/after the playhead. null if there is none (no wrap). */
function markerNavTarget(direction: 'prev' | 'next', t: number): number | null {
  if (direction === 'prev') {
    let best = -Infinity
    for (const m of markers) {
      if (m < t - MARKER_EPS && m > best) best = m
    }
    return best === -Infinity ? null : best
  }
  let best = Infinity
  for (const m of markers) {
    if (m > t + MARKER_EPS && m < best) best = m
  }
  return best === Infinity ? null : best
}

function markerNoAt(t: number): number | null {
  const idx = markerIndexNear(t)
  if (idx < 0) return null
  const mrNo = markerNos.get(markerKey(markers[idx]!))
  return mrNo && mrNo > 0 ? mrNo : null
}

function renderMarkerControls(time?: number) {
  const t = time !== undefined ? time : playheadTime()
  const currentIdx = markerIndexNear(t)
  const onMarker = currentIdx >= 0
  const current = onMarker ? markers[currentIdx]! : null
  const catCount = current != null ? (markerCats.get(markerKey(current)) ?? 0) : 0
  btnMarkerToggle.classList.toggle('is-active', onMarker)
  btnMarkerToggle.title = onMarker ? 'Remove marker (Numpad 5)' : 'Add marker (Numpad 5)'
  btnMarkerToggle.setAttribute('aria-label', onMarker ? 'Remove marker' : 'Add marker')
  btnMarkerToggle.setAttribute('aria-pressed', String(onMarker))
  btnMarkerPrev.disabled = markerNavTarget('prev', t) == null
  btnMarkerNext.disabled = markerNavTarget('next', t) == null
  btnMarkerCategory.disabled = false
  btnMarkerCategory.classList.toggle('is-active', catCount > 0)
  btnMarkerCategory.title = 'My Category (Numpad .)'
  btnMarkerCategory.setAttribute('aria-label', 'My Category')
  const nodes = timelineMarkersEl.children
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i] as HTMLElement
    const mt = Number(el.dataset.t)
    el.classList.toggle('is-current', current != null && Number.isFinite(mt) && Math.abs(mt - current) <= MARKER_EPS)
  }
  renderMarkerNav()
}

function shrinkDataUrl(dataUrl: string, maxW: number): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, maxW / Math.max(1, img.naturalWidth || img.width))
      const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale))
      const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve(dataUrl)
        return
      }
      ctx.drawImage(img, 0, 0, w, h)
      resolve(canvas.toDataURL('image/jpeg', 0.75))
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

async function capturePlayheadThumb(timeSec: number): Promise<string | undefined> {
  try {
    const r = await window.ipcRenderer.invoke('penijoy-mpv-frame', {
      id,
      time: timeSec,
      slot: 'category-thumb',
    }) as { ok?: boolean; dataUrl?: string }
    if (!r?.ok || !r.dataUrl) return undefined
    return shrinkDataUrl(r.dataUrl, SCENE_TIMELINE_THUMB_MAX_WIDTH)
  } catch {
    return undefined
  }
}

/** Playhead preview in the category window — follows play and pause (throttled while playing) */
let categoryPlayheadSyncGen = 0
let categoryPlayheadSyncTimer: ReturnType<typeof setTimeout> | null = null
let categoryPlayheadLastSyncAt = 0
let categoryPlayheadOpenCache: boolean | null = null
let categoryPlayheadOpenCheckedAt = 0
let categoryPlayheadForceClear = false

function scheduleCategoryPlayheadSync(immediate = false, forceClear = false) {
  if (forceClear) categoryPlayheadForceClear = true
  if (immediate) {
    if (categoryPlayheadSyncTimer != null) {
      clearTimeout(categoryPlayheadSyncTimer)
      categoryPlayheadSyncTimer = null
    }
    categoryPlayheadLastSyncAt = performance.now()
    void syncCategoryPlayheadIfOpen()
    return
  }
  // Scrub: debounce / playback and seek: throttle (resetting every tick would delay updates forever during playback)
  if (scrubbing) {
    if (categoryPlayheadSyncTimer != null) clearTimeout(categoryPlayheadSyncTimer)
    categoryPlayheadSyncTimer = setTimeout(() => {
      categoryPlayheadSyncTimer = null
      categoryPlayheadLastSyncAt = performance.now()
      void syncCategoryPlayheadIfOpen()
    }, 140)
    return
  }
  if (categoryPlayheadSyncTimer != null) return
  const gap = mediaPaused() ? 50 : 450
  const wait = Math.max(0, gap - (performance.now() - categoryPlayheadLastSyncAt))
  categoryPlayheadSyncTimer = setTimeout(() => {
    categoryPlayheadSyncTimer = null
    categoryPlayheadLastSyncAt = performance.now()
    void syncCategoryPlayheadIfOpen()
  }, wait)
}

async function syncCategoryPlayheadIfOpen() {
  const gen = ++categoryPlayheadSyncGen
  const now = performance.now()
  if (categoryPlayheadOpenCache === null || now - categoryPlayheadOpenCheckedAt > 2000) {
    try {
      categoryPlayheadOpenCache = !!(await window.ipcRenderer.invoke('penijoy-marker-category-is-open'))
    } catch {
      if (gen === categoryPlayheadSyncGen) categoryPlayheadForceClear = false
      return
    }
    categoryPlayheadOpenCheckedAt = now
  }
  if (!categoryPlayheadOpenCache || gen !== categoryPlayheadSyncGen) {
    if (gen === categoryPlayheadSyncGen) categoryPlayheadForceClear = false
    return
  }
  const t = playheadTime()
  const thumbDataUrl = await capturePlayheadThumb(t)
  if (gen !== categoryPlayheadSyncGen) return
  const forceClear = categoryPlayheadForceClear
  categoryPlayheadForceClear = false
  try {
    const mrNo = markerNoAt(t)
    const r = await window.ipcRenderer.invoke('penijoy-update-marker-category-playhead', {
      timeSec: t,
      timeLabel: fmt(t),
      thumbDataUrl,
      mrNo: mrNo ?? 0,
      forceClear: forceClear && !(mrNo && mrNo > 0),
    }) as { open?: boolean }
    categoryPlayheadOpenCache = !!r?.open
    categoryPlayheadOpenCheckedAt = performance.now()
  } catch {
    // ignore
  }
}

async function toggleMarkerCategoryWindow() {
  let open = false
  try {
    open = !!(await window.ipcRenderer.invoke('penijoy-marker-category-is-open'))
  } catch {
    return
  }
  if (open) {
    categoryPlayheadOpenCache = false
    categoryPlayheadOpenCheckedAt = performance.now()
    await window.ipcRenderer.invoke('penijoy-close-marker-category').catch(() => {})
    return
  }
  openMarkerCategory(markerNoAt(playheadTime()) ?? 0)
}

function openMarkerCategory(mrNo: number, timeSec?: number) {
  const markerId = mrNo > 0 ? mrNo : 0
  const t = timeSec !== undefined && Number.isFinite(timeSec) ? timeSec : playheadTime()
  if (timeSec !== undefined && Number.isFinite(timeSec)) {
    mediaPause()
    seekMain(timeSec)
  }
  categoryPlayheadOpenCache = true
  categoryPlayheadOpenCheckedAt = performance.now()
  void (async () => {
    const thumbDataUrl = await capturePlayheadThumb(t)
    const raw = await window.ipcRenderer.invoke('penijoy-open-marker-category', {
      mrNo: markerId,
      libraryId: id,
      timeSec: t,
      timeLabel: fmt(t),
      thumbDataUrl,
    })
    const r = raw as { ok?: boolean; error?: string; opened?: boolean }
    if (!r?.ok) {
      categoryPlayheadOpenCache = false
      showToast(r?.error || 'Could not open category')
    } else {
      categoryPlayheadOpenCache = r.opened !== false
    }
  })().catch(() => {
    showToast('Could not open category')
  })
}

function renderMarkers() {
  timelineMarkersEl.innerHTML = markers.map((t) => {
    const ms = markerKey(t)
    const count = markerCats.get(ms) ?? 0
    const mrNo = markerNos.get(ms) ?? 0
    const rating = mrNo > 0 && markerRatingByNo.has(mrNo) ? markerRatingByNo.get(mrNo)! : (markerRatings.get(ms) ?? 0)
    const ratingClass = rating > 0 ? ` rating-${rating}` : ''
    const title = `${fmt(t)} · rating ${rating} · ${count} categories`
    return `<div class="timeline-marker${ratingClass}" style="left:${pctOf(t)}%" title="${escape(title)}" data-t="${t}" data-mr-no="${mrNo}">` +
      `<button type="button" class="timeline-marker-count${ratingClass}" data-t="${t}" data-mr-no="${mrNo}" title="${escape(title)}" aria-label="${escape(title)}">` +
      `<span class="timeline-marker-rating">${rating}</span><span class="timeline-marker-cats">${count}</span>` +
      `</button></div>`
  }).join('')
  renderMarkerControls()
}

async function toggleMarkerAt(t: number) {
  if (markerBusy || !editorStateLoaded) return
  const clamped = Math.round(clamp(t, 0, duration) * 1000) / 1000
  const idx = markerIndexNear(clamped)
  const removing = idx >= 0
  const timeSec = removing ? markers[idx]! : clamped
  markerBusy = true
  btnMarkerToggle.disabled = true
  try {
    const r = await window.ipcRenderer.invoke('penijoy-scene-marker-toggle', {
      libraryId: id,
      timeSec,
      remove: removing,
    }) as { ok: true; timeSec: number; mr_no?: number } | { ok: false; error?: string }
    if (!r.ok) {
      showToast(r.error || 'Could not update marker')
      return
    }
    if (removing) {
      const ms = Math.round(timeSec * 1000)
      markers = markers.filter((m) => Math.round(m * 1000) !== ms)
      const removedNo = markerNos.get(ms)
      if (removedNo) markerRatingByNo.delete(removedNo)
      markerNos.delete(ms)
      markerCats.delete(ms)
      markerRatings.delete(ms)
      scheduleCategoryPlayheadSync(true, true)
      scheduleMarkerNavReload()
      showToast('Marker removed')
    } else if (!markers.some((m) => Math.abs(m - r.timeSec) <= MARKER_EPS)) {
      markers.push(r.timeSec)
      markers.sort((a, b) => a - b)
      scheduleMarkerNavReload()
      if (typeof r.mr_no === 'number' && r.mr_no > 0) {
        const addedMs = Math.round(r.timeSec * 1000)
        markerNos.set(addedMs, r.mr_no)
        if (!markerCats.has(addedMs)) markerCats.set(addedMs, 0)
        if (!markerRatings.has(addedMs)) markerRatings.set(addedMs, markerRatingByNo.get(r.mr_no) ?? 0)
        void window.ipcRenderer.invoke('penijoy-apply-form-categories-to-marker', { mrNo: r.mr_no })
      }
      showToast('Marker added')
    } else if (typeof r.mr_no === 'number' && r.mr_no > 0) {
      markerNos.set(Math.round(r.timeSec * 1000), r.mr_no)
    }
    renderMarkers()
  } catch {
    showToast('Could not update marker')
  } finally {
    markerBusy = false
    btnMarkerToggle.disabled = false
    renderMarkerControls()
  }
}

function navigateMarker(direction: 'prev' | 'next') {
  if (!markers.length) {
    showToast('No markers')
    return
  }
  const t = pendingSeekTime ?? mediaTime()
  let target: number

  if (direction === 'prev') {
    const atIdx = markerIndexAt(t)
    if (atIdx >= 0) {
      // If the playhead is on or near a marker, skip that marker and go to the previous one
      target = atIdx > 0 ? markers[atIdx - 1]! : markers[markers.length - 1]!
    } else {
      let bestIdx = -1
      for (let i = 0; i < markers.length; i++) {
        if (markers[i]! < t - MARKER_EPS) bestIdx = i
      }
      if (bestIdx < 0) {
        target = markers[markers.length - 1]!
      } else {
        const best = markers[bestIdx]!
        // If playback has just slipped past a marker, step one further back
        if (t - best < MARKER_NAV_DRIFT_SEC && bestIdx > 0) {
          target = markers[bestIdx - 1]!
        } else if (t - best < MARKER_NAV_DRIFT_SEC && bestIdx === 0) {
          target = markers[markers.length - 1]!
        } else {
          target = best
        }
      }
    }
  } else {
    const atIdx = markerIndexAt(t)
    if (atIdx >= 0) {
      target = atIdx < markers.length - 1 ? markers[atIdx + 1]! : markers[0]!
    } else {
      const nextIdx = markers.findIndex((m) => m > t + MARKER_EPS)
      if (nextIdx < 0) {
        target = markers[0]!
      } else {
        const next = markers[nextIdx]!
        if (next - t < MARKER_NAV_DRIFT_SEC && nextIdx < markers.length - 1) {
          target = markers[nextIdx + 1]!
        } else if (next - t < MARKER_NAV_DRIFT_SEC && nextIdx === markers.length - 1) {
          target = markers[0]!
        } else {
          target = next
        }
      }
    }
  }
  seekMain(target)
  scheduleCategoryPlayheadSync(true)
}

// ── Render ───────────────────────────────────────────────────────────────────
function renderCutArea() {
  cutAreaEl.style.left  = `${pctOf(cutStart)}%`
  cutAreaEl.style.width = `${pctOf(cutEnd - cutStart)}%`
  handleStart.style.left = `${pctOf(cutStart)}%`
  handleEnd.style.left   = `${pctOf(cutEnd)}%`

  cutAreaDurationEl.textContent = fmtCutDuration(cutEnd - cutStart)
  const rect = timelineTrack.getBoundingClientRect()
  const areaPx = duration > 0 ? ((cutEnd - cutStart) / duration) * rect.width : 0
  cutAreaDurationEl.hidden = areaPx < 36
}

/** Playhead UI. When `time` is omitted, use the video `currentTime` (keeps playback in sync). */
function renderPlayhead(time?: number) {
  const t = time !== undefined ? time : mediaTime()
  // While zoomed, if playback or a marker jump moves the playhead off screen, pan so the playhead is centered.
  // Edge scrolling while scrubbing is scrubEdgeTick; do not follow while the user is dragging
  if (timelineZoom > 1 && !scrubbing && !timelinePan) {
    const span = duration / timelineZoom
    if (t < timelineViewStart || t > timelineViewStart + span) {
      timelineViewStart = t - span / 2
      renderTimelineView()
    }
  }
  playheadEl.style.left = `${pctOf(t)}%`
  timeMainEl.textContent = fmt(t)
  headerTime.textContent = `${fmt(t)} / ${fmt(duration)}`
  renderMarkerControls(t)
}

function cutLengthSec(): number {
  return Math.max(0, cutEnd - cutStart)
}

function isCutLengthValid(): boolean {
  const d = cutLengthSec()
  return d >= activeMinSec() - 1e-6 && d <= maxCutSec() + 1e-6
}

function renderCutInfo() {
  const d = cutLengthSec()
  const ok = isCutLengthValid()
  const max = activeMaxSec()
  const allowed = max > 0 ? `${activeMinSec()}–${max}s` : `${activeMinSec()}s or longer`
  cutInfoEl.textContent = `Cut: ${fmt(cutStart)} — ${fmt(cutEnd)} (${d.toFixed(3)}s) — allowed ${allowed}`
  for (const btn of sceneVisibilityEl.querySelectorAll<HTMLButtonElement>('.scene-visibility-btn')) {
    const active = (btn.dataset.visibility === 'private') === scenePrivate
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-pressed', String(active))
  }
  cutInfoEl.classList.remove('cut-info--ok', 'cut-info--bad')
  cutInfoEl.classList.add(ok ? 'cut-info--ok' : 'cut-info--bad')
  timeStartEl.textContent = fmt(cutStart)
  timeEndEl.textContent   = fmt(cutEnd)
  btnRegister.disabled = !ok
}

function renderTransportButtons() {
  const isPlaying = !mediaPaused()
  btnPlayStop.title = isPlaying ? 'Pause (Space, Numpad 0)' : 'Play (Space, Numpad 0)'
  btnPlayStop.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play')
  btnPlayStop.setAttribute('aria-pressed', String(isPlaying))
  const playIcon = btnPlayStop.querySelector('#icon-play-stop')
  if (playIcon) {
    playIcon.innerHTML = isPlaying
      ? `<svg viewBox="0 0 24 24" class="timeline-svg-icon timeline-svg-icon--play"><path d="M8 5h3v14H8zm5 0h3v14h-3z"/></svg>`
      : `<svg viewBox="0 0 24 24" class="timeline-svg-icon timeline-svg-icon--play"><path d="M8 5v14l11-7z"/></svg>`
  }
  btnPlayStop.classList.toggle('is-active', isPlaying)
  btnLoopToggle.title = loopEnabled ? 'Loop On' : 'Loop Off'
  btnLoopToggle.setAttribute('aria-label', loopEnabled ? 'Loop On' : 'Loop Off')
  btnLoopToggle.setAttribute('aria-pressed', String(loopEnabled))
  btnLoopToggle.classList.toggle('is-active', loopEnabled)
}

/** Whether the Cut Start/End previews are shown */
function setSidePreviewsVisible(visible: boolean) {
  sidePreviewsVisible = visible
  previewsEl.classList.toggle('scene-previews--sides-hidden', !visible)
  previewStartEl.setAttribute('aria-hidden', visible ? 'false' : 'true')
  previewEndEl.setAttribute('aria-hidden', visible ? 'false' : 'true')
  requestAnimationFrame(syncMpvBounds)
}

/** Toggle the Cut Start/End previews — when hidden, the Playhead area expands to full width */
function toggleSidePreviews() {
  setSidePreviewsVisible(!sidePreviewsVisible)
}

function startPlayOnlyPlayback() {
  if (usingMpv) {
    void mediaPlay()
    renderTransportButtons()
    return
  }
  const startPlay = () => {
    void mediaPlay()
    renderTransportButtons()
  }
  if (vidMain.readyState >= 2) startPlay()
  else vidMain.addEventListener('canplay', startPlay, { once: true })
}

function updateWindowTitle() {
  document.title = `Scene Editor - Edit — ${fileName}`
}

/** External playback — keep the edit UI, hide only the sides (same as Enter), then play */
function enterPlayOnlyMode() {
  playOnlyMode = true
  setSidePreviewsVisible(false)
  updateWindowTitle()
}

function exitPlayOnlyMode() {
  if (!playOnlyMode) return
  playOnlyMode = false
  playStopAtSec = null
  if (!sidePreviewsVisible) setSidePreviewsVisible(true)
  if (!usingMpv && mediaSrc) {
    if (!vidStart.src) vidStart.src = mediaSrc
    if (!vidEnd.src) vidEnd.src = mediaSrc
  }
  if (usingMpv || mediaSrc) {
    schedulePreviewSeek('start')
    schedulePreviewSeek('end')
  }
  updateWindowTitle()
}

const ICON_VOLUME_ON = `<svg viewBox="0 0 24 24" class="preview-svg-icon"><path d="M3 10v4h4l5 5V5L7 10H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>`
const ICON_VOLUME_OFF = `<svg viewBox="0 0 24 24" class="preview-svg-icon"><path d="M4.27 3L3 4.27l3.73 3.73H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.97 8.97 0 0 0 21 12a9 9 0 0 0-9-9v2.06c2.89.86 5 3.54 5 6.71z"/></svg>`

function renderAudioControls() {
  const muted = vidMain.muted || vidMain.volume === 0
  iconMute.innerHTML = muted ? ICON_VOLUME_OFF : ICON_VOLUME_ON
  btnMute.title = muted ? 'Unmute' : 'Mute'
  btnMute.setAttribute('aria-label', muted ? 'Unmute' : 'Mute')
  btnMute.setAttribute('aria-pressed', String(muted))
  btnMute.classList.toggle('is-muted', muted)
  const pct = muted ? 0 : Math.round(vidMain.volume * 100)
  if (document.activeElement !== volumeSlider) {
    volumeSlider.value = String(pct)
  }
}

let volumeHydrated = false
let volumeTouched = false
let volumeSaveTimer: ReturnType<typeof setTimeout> | null = null

function persistPlayerVolumeNow() {
  if (!volumeHydrated) return
  if (volumeSaveTimer) {
    clearTimeout(volumeSaveTimer)
    volumeSaveTimer = null
  }
  const muted = vidMain.muted || vidMain.volume === 0
  const volume = Math.round((muted ? savedVolume : vidMain.volume) * 100)
  void window.ipcRenderer.invoke('penijoy-set-player-volume', { volume, muted }).catch(() => {})
}

function schedulePersistPlayerVolume() {
  if (!volumeHydrated) return
  if (volumeSaveTimer) clearTimeout(volumeSaveTimer)
  volumeSaveTimer = setTimeout(() => {
    volumeSaveTimer = null
    persistPlayerVolumeNow()
  }, 200)
}

function applyVolume(pct: number) {
  volumeTouched = true
  const v = Math.max(0, Math.min(100, pct)) / 100
  if (v <= 0) {
    if (!vidMain.muted && vidMain.volume > 0) savedVolume = vidMain.volume
    writeVolume(0)
    writeMuted(true)
  } else {
    writeMuted(false)
    writeVolume(v)
    savedVolume = v
  }
  renderAudioControls()
  schedulePersistPlayerVolume()
}

function toggleMute() {
  volumeTouched = true
  if (vidMain.muted || vidMain.volume === 0) {
    writeMuted(false)
    writeVolume(savedVolume > 0 ? savedVolume : 1)
    savedVolume = vidMain.volume
  } else {
    savedVolume = vidMain.volume > 0 ? vidMain.volume : 1
    writeMuted(true)
  }
  renderAudioControls()
  schedulePersistPlayerVolume()
}

function stepVolume(direction: 1 | -1) {
  if (direction > 0 && (vidMain.muted || vidMain.volume === 0)) {
    applyVolume(Math.max(VOLUME_STEP_PCT, Math.round(savedVolume * 100)))
    return
  }
  const current = Math.round(vidMain.volume * 100)
  applyVolume(current + direction * VOLUME_STEP_PCT)
}

function renderRuler() {
  rulerEl.innerHTML = ''
  if (duration <= 0) return
  // While zoomed, draw ticks only for the span on screen
  const span = duration / timelineZoom
  const viewEnd = timelineViewStart + span
  const approxTicks = 8
  const rawStep = span / approxTicks
  const niceSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = niceSteps.find(s => s >= rawStep) ?? rawStep
  for (let t = Math.ceil(timelineViewStart / step) * step; t <= viewEnd + 0.001; t += step) {
    const tick = document.createElement('span')
    tick.className = 'ruler-tick'
    tick.style.left = `${((t - timelineViewStart) / span) * 100}%`
    tick.textContent = fmt(t).replace(/\.\d+$/, '')
    rulerEl.appendChild(tick)
  }
}

// ── Preview video seek (debounced) ───────────────────────────────────────────
let startSeekTimer: ReturnType<typeof setTimeout> | null = null
let endSeekTimer:   ReturnType<typeof setTimeout> | null = null

function schedulePreviewSeek(which: 'start' | 'end') {
  const video = which === 'start' ? vidStart : vidEnd
  const timerRef = which === 'start' ? startSeekTimer : endSeekTimer
  if (timerRef) clearTimeout(timerRef)
  const t = which === 'start' ? cutStart : cutEnd
  const run = () => {
    const clamped = clamp(t, 0, Math.max(0, duration - FRAME))
    if (usingMpv) {
      void paintStill(which === 'start' ? stillStart : stillEnd, clamped, stillToken[which])
      return
    }
    if (video.readyState >= 1 && Number.isFinite(t)) video.currentTime = clamped
  }
  const handle = setTimeout(run, 60)
  if (which === 'start') startSeekTimer = handle
  else endSeekTimer = handle
}

// ── Playhead grip drag / work-area body drag ─────────────────────────────────
// On scrub or keyboard seek: update the UI (indicator) first, then set the video currentTime.
let areaDragging = false
let timelinePan: { clientX: number; viewStart: number } | null = null
let scrubClientX = 0
let scrubEdgeRaf = 0
let areaDragOffset = 0

/** Keep focus off toolbar buttons such as mute/volume while the timeline is being used */
function focusAppShell() {
  if (app.tabIndex < 0) app.tabIndex = -1
  app.focus({ preventScroll: true })
}

window.addEventListener('focus', () => focusAppShell())
window.ipcRenderer.on('scene-editor-focus', () => focusAppShell())
window.ipcRenderer.on('scene-editor-shortcut', (_event, raw: {
  type?: string
  key?: string
  code?: string
  repeat?: boolean
  shiftKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  metaKey?: boolean
}) => {
  if (raw?.type !== 'keydown' && raw?.type !== 'keyup') return
  window.dispatchEvent(new KeyboardEvent(raw.type, {
    key: raw.key ?? '',
    code: raw.code ?? '',
    repeat: !!raw.repeat,
    shiftKey: !!raw.shiftKey,
    ctrlKey: !!raw.ctrlKey,
    altKey: !!raw.altKey,
    metaKey: !!raw.metaKey,
    bubbles: true,
    cancelable: true,
  }))
})

playheadGrip.addEventListener('mousedown', (e) => {
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  scrubbing = true
  resetNumpad0Cycle()
  playStopAtSec = null
  const t = clamp(xToTime(e.clientX), 0, duration)
  renderPlayhead(t)
  setMediaTime(t)
  scheduleCategoryPlayheadSync()
})

// Top lane (seek strip): click and drag the playhead / empty bottom lane: pan the timeline
timeline.addEventListener('mousedown', (e) => {
  const target = e.target as HTMLElement | null
  if (target?.closest('.cut-handle, .playhead-grip, .timeline-marker, .cut-area, .timeline-scene')) return
  e.preventDefault()
  focusAppShell()
  if (!target?.closest('.timeline-seek-strip')) {
    timelinePan = { clientX: e.clientX, viewStart: timelineViewStart }
    timeline.classList.add('is-panning')
    return
  }
  scrubbing = true
  resetNumpad0Cycle()
  playStopAtSec = null
  const t = clamp(xToTime(e.clientX), 0, duration)
  renderPlayhead(t)
  setMediaTime(t)
  scheduleCategoryPlayheadSync()
})

// Category counter button: jump to that marker, then open the registration window
timelineMarkersEl.addEventListener('mousedown', (e) => {
  const countBtn = (e.target as HTMLElement).closest('.timeline-marker-count') as HTMLElement | null
  if (countBtn) {
    e.preventDefault()
    e.stopPropagation()
    return
  }
  const markerEl = (e.target as HTMLElement).closest('.timeline-marker') as HTMLElement | null
  if (!markerEl) return
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  seekMain(Number(markerEl.dataset.t))
})

timelineMarkersEl.addEventListener('click', (e) => {
  const countBtn = (e.target as HTMLElement).closest('.timeline-marker-count') as HTMLButtonElement | null
  if (!countBtn) return
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  const t = Number(countBtn.dataset.t)
  const mrNo = Number(countBtn.dataset.mrNo)
  if (!Number.isFinite(t) || !(mrNo > 0)) {
    showToast('Marker is not ready')
    return
  }
  openMarkerCategory(mrNo, t)
})

timelineMarkersEl.addEventListener('contextmenu', (e) => {
  const markerEl = (e.target as HTMLElement).closest('.timeline-marker') as HTMLElement | null
  if (!markerEl) return
  e.preventDefault()
  e.stopPropagation()
  const t = Number(markerEl.dataset.t)
  if (!Number.isFinite(t)) return
  openMarkerMenu(e.clientX, e.clientY, t)
})

let markerMenu: HTMLElement | null = null

function closeMarkerMenu() {
  markerMenu?.remove()
  markerMenu = null
}

function openMarkerMenu(x: number, y: number, timeSec: number) {
  closeSceneMenu()
  closeMarkerMenu()
  const menu = document.createElement('div')
  menu.className = 'timeline-scene-menu'
  menu.innerHTML = `<button type="button" class="timeline-scene-menu-item">Delete</button>`
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  document.body.appendChild(menu)
  const rect = menu.getBoundingClientRect()
  if (rect.right > window.innerWidth) menu.style.left = `${Math.max(0, x - rect.width)}px`
  if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(0, y - rect.height)}px`
  menu.querySelector('button')!.addEventListener('click', () => {
    closeMarkerMenu()
    void toggleMarkerAt(timeSec)
  })
  markerMenu = menu
}

function sceneUnderCut(e: MouseEvent) {
  const cutRect = cutAreaEl.getBoundingClientRect()
  return e.clientX >= cutRect.left && e.clientX <= cutRect.right
    && e.clientY >= cutRect.top && e.clientY <= cutRect.bottom
}

// My scenes on the bottom lane: if they overlap the work area, dragging the selection wins.
timelineScenesEl.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return
  const sceneEl = (e.target as HTMLElement).closest('.timeline-scene') as HTMLElement | null
  if (!sceneEl) return
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  if (!sceneUnderCut(e)) return
  areaDragging = true
  areaDragOffset = xToTime(e.clientX) - cutStart
  cutAreaEl.classList.add('is-dragging')
})

// Double-click a scene on the bottom lane: play only that range.
timelineScenesEl.addEventListener('dblclick', (e) => {
  const sceneEl = (e.target as HTMLElement).closest('.timeline-scene') as HTMLElement | null
  if (!sceneEl || sceneUnderCut(e)) return
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  seekMain(Number(sceneEl.dataset.start))
  playStopAtSec = Number(sceneEl.dataset.end)
  void mediaPlay()
})

timelineScenesEl.addEventListener('contextmenu', (e) => {
  const sceneEl = (e.target as HTMLElement).closest('.timeline-scene') as HTMLElement | null
  if (!sceneEl) return
  e.preventDefault()
  e.stopPropagation()
  const scene = myScenes.find((s) => s.sc_no === Number(sceneEl.dataset.scNo) && s.type === sceneEl.dataset.sceneType)
  if (scene) openSceneMenu(e.clientX, e.clientY, scene)
})

let sceneMenu: HTMLElement | null = null

function closeSceneMenu() {
  sceneMenu?.remove()
  sceneMenu = null
}

function openSceneMenu(x: number, y: number, scene: MyScene) {
  closeSceneMenu()
  const menu = document.createElement('div')
  menu.className = 'timeline-scene-menu'
  menu.innerHTML = `<button type="button" class="timeline-scene-menu-item">Delete</button>`
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  document.body.appendChild(menu)
  const rect = menu.getBoundingClientRect()
  if (rect.right > window.innerWidth) menu.style.left = `${Math.max(0, x - rect.width)}px`
  if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(0, y - rect.height)}px`
  menu.querySelector('button')!.addEventListener('click', () => {
    closeSceneMenu()
    const overlay = document.createElement('div')
    overlay.className = 'modal-overlay'
    const kind = scene.type === 'scenePrivate' ? 'private' : 'public'
    overlay.innerHTML = `
      <div class="modal-dialog scene-uploaded-dialog">
        <div class="modal-header"><h2>Delete scene</h2></div>
        <div class="modal-body">
          <p class="scene-uploaded-msg">Delete this ${kind} scene (${fmt(scene.sc_start_sec)} – ${fmt(scene.sc_end_sec)})?</p>
          <p class="scene-uploaded-sub">This cannot be undone.</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-secondary" id="scene-delete-cancel">Cancel</button>
          <button type="button" class="btn-primary" id="scene-delete-confirm">Delete</button>
        </div>
      </div>
    `
    const close = () => {
      window.removeEventListener('keydown', onKey)
      overlay.remove()
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      close()
    }
    document.body.appendChild(overlay)
    window.addEventListener('keydown', onKey)
    overlay.querySelector('#scene-delete-cancel')!.addEventListener('click', close)
    overlay.querySelector('#scene-delete-confirm')!.addEventListener('click', () => {
      close()
      void deleteTimelineScene(scene)
    })
    ;(overlay.querySelector('#scene-delete-cancel') as HTMLButtonElement).focus()
  })
  sceneMenu = menu
}

async function deleteTimelineScene(scene: MyScene) {
  const r = await window.ipcRenderer.invoke('penijoy-delete-my-scene', {
    libraryId: id,
    sc_no: scene.sc_no,
    type: scene.type,
  }).catch(() => null) as { ok: true } | { ok: false; error?: string } | null
  if (!r?.ok) {
    showToast(r?.error ?? 'Failed to delete scene')
    return
  }
  myScenes = myScenes.filter((s) => !(s.sc_no === scene.sc_no && s.type === scene.type))
  sceneEdgeFrames.delete(`${scene.sc_start_sec}-${scene.sc_end_sec}`)
  renderMyScenes()
  showToast('Scene deleted')
}

window.addEventListener('mousedown', (e) => {
  if (sceneMenu && !sceneMenu.contains(e.target as Node)) closeSceneMenu()
  if (markerMenu && !markerMenu.contains(e.target as Node)) closeMarkerMenu()
})
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  closeSceneMenu()
  closeMarkerMenu()
})
window.addEventListener('blur', () => {
  closeSceneMenu()
  closeMarkerMenu()
})

btnMarkerPrev.addEventListener('mousedown', (e) => { e.preventDefault() })
btnMarkerToggle.addEventListener('mousedown', (e) => { e.preventDefault() })
btnMarkerCategory.addEventListener('mousedown', (e) => { e.preventDefault() })
btnMarkerNext.addEventListener('mousedown', (e) => { e.preventDefault() })
btnMarkerToggle.addEventListener('click', () => {
  toggleMarkerAt(playheadTime())
})
btnMarkerCategory.addEventListener('click', () => {
  openMarkerCategory(markerNoAt(playheadTime()) ?? 0)
})

function navigateMarkerByButton(direction: 'prev' | 'next') {
  const target = markerNavTarget(direction, playheadTime())
  if (target == null) return
  mediaPause()
  seekMain(target)
  scheduleCategoryPlayheadSync(true)
}
btnMarkerPrev.addEventListener('click', () => { navigateMarkerByButton('prev') })
btnMarkerNext.addEventListener('click', () => { navigateMarkerByButton('next') })

// ── Marker navigation ────────────────────────────────────────────────────────
function loadNavPrefs(): NavPrefs {
  const prefs: NavPrefs = {
    settings: { actress: 'same', movie: 'same', categoryOp: 'and' },
    actresses: [],
    categories: [],
    minRating: 0,
  }
  try {
    const saved = JSON.parse(localStorage.getItem(NAV_PREFS_KEY) ?? 'null') as Partial<NavPrefs> | null
    if (!saved) return prefs
    if (saved.settings?.actress === 'random') prefs.settings.actress = 'random'
    if (saved.settings?.movie === 'random') prefs.settings.movie = 'random'
    if (saved.settings?.categoryOp === 'or') prefs.settings.categoryOp = 'or'
    prefs.actresses = (saved.actresses ?? []).map(Number).filter((n) => n > 0)
    prefs.categories = (saved.categories ?? []).map(Number).filter((n) => n > 0)
    // The rating level starts at 0 on play; only a marker navigation file swap carries it over
    if (params.get('navSwap') === '1') prefs.minRating = clamp(Math.round(Number(saved.minRating) || 0), 0, 10)
  } catch { /* keep defaults */ }
  return prefs
}

function saveNavPrefs() {
  localStorage.setItem(NAV_PREFS_KEY, JSON.stringify(navPrefs))
}

function loadNavHistory(): { entries: NavEntry[]; cursor: number; visited: number[] } {
  try {
    const saved = JSON.parse(sessionStorage.getItem(NAV_HISTORY_KEY) ?? 'null') as { entries?: NavEntry[]; cursor?: number; visited?: number[] } | null
    if (saved && Array.isArray(saved.entries) && saved.entries.length) {
      return {
        entries: saved.entries,
        cursor: clamp(Math.round(Number(saved.cursor) || 0), 0, saved.entries.length - 1),
        visited: Array.isArray(saved.visited) ? saved.visited : [],
      }
    }
  } catch { /* start a new history */ }
  return { entries: [], cursor: -1, visited: [] }
}

function saveNavHistory() {
  sessionStorage.setItem(NAV_HISTORY_KEY, JSON.stringify(navHistory))
}

async function loadMarkerNav() {
  const r = await window.ipcRenderer.invoke('penijoy-marker-nav-load').catch(() => null) as
    | {
      ok: true
      markers: { mr_no: number; mv_no: number; file_id: number; mr_time_ms: number; user_rating: number; actresses: number[]; categories: number[] }[]
      actresses: NavActress[]
      categories: NavCategory[]
    }
    | { ok: false; error?: string }
    | null
  if (!r?.ok) {
    if (!navLoaded) showToast(r?.error ? `Marker navigation: ${r.error}` : 'Could not load marker navigation')
    return
  }
  navMarkers = r.markers.map((m) => ({
    mr_no: m.mr_no,
    mv_no: m.mv_no,
    file_id: m.file_id,
    ms: m.mr_time_ms,
    rating: m.user_rating,
    actresses: m.actresses,
    categories: m.categories,
  }))
  navFileMarkers = navMarkers.filter((m) => m.file_id === id)
  navActresses = r.actresses
  navCategories = r.categories
  const actressIds = new Set(navActresses.map((a) => a.ac_no))
  const categoryIds = new Set(navCategories.map((c) => c.ct_no))
  navPrefs.actresses = navPrefs.actresses.filter((n) => actressIds.has(n))
  navPrefs.categories = navPrefs.categories.filter((n) => categoryIds.has(n))
  navLoaded = true
  applyNavPendingMarker()
  refreshNavPool()
}

function applyNavPendingMarker() {
  if (!navPendingMrNo || !navLoaded) return
  const marker = navMarkers.find((m) => m.mr_no === navPendingMrNo)
  const filter = navPendingFilter
  navPendingMrNo = 0
  navPendingFilter = null
  if (!marker) return
  if (filter) {
    navPrefs.actresses = filter.actresses
    navPrefs.categories = filter.categories
    navPrefs.settings.categoryOp = filter.categoryOp
    navPrefs.minRating = 0
    navHistory.visited = []
  } else {
    navPrefs.actresses = [...marker.actresses]
    navPrefs.categories = [...marker.categories]
    navPrefs.minRating = marker.rating
  }
  // 별 표시는 히스토리의 현재 마커를 보므로, 이 마커를 현재 위치로 둔다
  navHistory.entries.splice(Math.max(0, navHistory.cursor + 1))
  const last = navHistory.entries[navHistory.entries.length - 1]
  if (!last || last.mr_no !== marker.mr_no) {
    navHistory.entries.push({ mr_no: marker.mr_no, file_id: marker.file_id, ms: marker.ms })
    navHistory.visited.push(marker.mr_no)
    if (navHistory.entries.length > NAV_HISTORY_MAX) navHistory.entries.splice(0, navHistory.entries.length - NAV_HISTORY_MAX)
  }
  navHistory.cursor = navHistory.entries.length - 1
  saveNavHistory()
  refreshNavPool()
}

/** Reload after marker, category or cast changes made elsewhere */
function scheduleMarkerNavReload() {
  if (navReloadTimer) clearTimeout(navReloadTimer)
  navReloadTimer = setTimeout(() => {
    navReloadTimer = null
    void loadMarkerNav()
  }, 1500)
}

function navMatches(m: NavMarker, minRating: number): boolean {
  if (minRating > 0 && m.rating < minRating) return false
  if (navPrefs.actresses.length && !m.actresses.some((a) => navPrefs.actresses.includes(a))) return false
  const cats = navPrefs.categories
  if (!cats.length) return true
  return navPrefs.settings.categoryOp === 'and'
    ? cats.every((c) => m.categories.includes(c))
    : cats.some((c) => m.categories.includes(c))
}

function refreshNavPool() {
  navPoolCount = navMarkers.filter((m) => navMatches(m, navPrefs.minRating)).length
  saveNavPrefs()
  renderMarkerNav()
}

/** Navigation marker of this file under the playhead (within the same-marker tolerance) */
function navMarkerAtPlayhead(): NavMarker | null {
  const t = playheadTime() * 1000
  let best: NavMarker | null = null
  let bestDist = Infinity
  for (const m of navFileMarkers) {
    const d = Math.abs(m.ms - t)
    if (d <= markerEpsSec * 1000 && d < bestDist) {
      best = m
      bestDist = d
    }
  }
  return best
}

/** Stars kept on screen while a file switch reloads the page and the marker list is not back yet. */
function heldNavDisplay(): number | null {
  const raw = sessionStorage.getItem(NAV_DISPLAY_KEY)
  const n = Number(raw)
  return raw && Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : null
}

/** Rating of the marker navigation last moved to (this file only), or null. The playhead does not change it. */
function navMarkRating(): number | null {
  const entry = navHistory.entries[navHistory.cursor]
  const marker = entry && entry.file_id === id ? navMarkers.find((m) => m.mr_no === entry.mr_no) : undefined
  if (marker) return marker.rating
  if (!navLoaded) return heldNavDisplay()
  return null
}

/** Base rating for ★+ / ★−: the marker's own rating, otherwise the filter rating */
function navDisplayRating(): number {
  return navMarkRating() ?? navPrefs.minRating
}

function navRatingLabel(rating: number): string {
  return `${rating / 2} star${rating === 2 ? '' : 's'}`
}

function renderMarkerNav() {
  const ready = navLoaded && !navBusy
  const display = navDisplayRating()
  const atEnd = navHistory.cursor >= navHistory.entries.length - 1
  btnNavFilter.disabled = !ready
  btnNavPrev.disabled = !ready || navHistory.cursor <= 0
  btnNavStarPrev.disabled = !ready || navStarTarget(-1) === null
  btnNavNext.disabled = !ready || (navPoolCount === 0 && atEnd)
  btnNavStarNext.disabled = !ready || navStarTarget(1) === null
  navActressCountEl.textContent = String(navPrefs.actresses.length)
  navCategoryCountEl.textContent = String(navPrefs.categories.length)
  navActressCountEl.classList.toggle('has-selection', navPrefs.actresses.length > 0)
  navCategoryCountEl.classList.toggle('has-selection', navPrefs.categories.length > 0)

  navStarsEl.classList.toggle('is-disabled', !ready)
  navStarsEl.title = `${navRatingLabel(display)} · filter ${navPrefs.minRating > 0 ? `${navRatingLabel(navPrefs.minRating)} or higher` : 'all ratings'} · ${navPoolCount} markers · click to set the filter rating`
  const mark = navMarkRating()
  const key = `${navPrefs.minRating}:${mark ?? ''}`
  if (key === navStarsKey || navStarsEl.classList.contains('is-preview')) return
  navStarsKey = key
  sessionStorage.setItem(NAV_DISPLAY_KEY, mark === null ? '' : String(mark))
  paintNavStars(navPrefs.minRating, mark)
}

/** level (the filter rating being played) in the level color over mark (the marker's own rating) in a dimmer color, per half star */
function paintNavStars(level: number, mark: number | null = null) {
  const half = (n: number) => n < level ? 'var(--star-level)' : mark !== null && n < mark ? 'var(--star-mark)' : 'var(--star-blank)'
  let html = ''
  for (let i = 0; i < 5; i++) {
    html += `<span class="marker-nav-star" style="--l: ${half(i * 2)}; --r: ${half(i * 2 + 1)}">★</span>`
  }
  navStarsEl.innerHTML = html
}

/** Star strip position → 0–10 (half stars), the same split as the web rating widget */
function navStarsValueAt(clientX: number): number {
  const rect = navStarsEl.getBoundingClientRect()
  if (!rect.width) return 0
  const ratio = (clientX - rect.left) / rect.width
  if (ratio <= 0) return 0
  if (ratio >= 1) return 10
  return Math.min(10, Math.max(0, Math.floor(ratio * 11)))
}

/** Clicked star rating becomes the filter rating, then next runs with it (forward history is dropped). */
async function setNavFilterRating(rating: number) {
  if (!navLoaded || navBusy) return
  if (rating > 0 && !navMarkers.some((m) => navMatches(m, rating))) {
    showToast(`No markers rated ${navRatingLabel(rating)} or higher`)
    return
  }
  navPrefs.minRating = rating
  navHistory.entries.splice(navHistory.cursor + 1)
  saveNavHistory()
  refreshNavPool()
  await navNext()
}

/** Nearest rating above (+1) or below (-1) the shown stars that has a marker matching the actress/category filters */
function navStarTarget(dir: 1 | -1): number | null {
  const base = navDisplayRating()
  const ratings = navMarkers
    .filter((m) => (dir > 0 ? m.rating > base : m.rating < base) && navMatches(m, 0))
    .map((m) => m.rating)
  if (!ratings.length) return null
  return dir > 0 ? Math.min(...ratings) : Math.max(...ratings)
}

/** Pick the next unvisited marker: closest rating, then same actress, then same title, then time order. onlyRating limits it to one rating. */
function pickNavCandidate(minRating: number, onlyRating?: number): { marker: NavMarker; looped: boolean } | null {
  const pool = navMarkers.filter((m) => navMatches(m, minRating) && (onlyRating === undefined || m.rating === onlyRating))
  if (!pool.length) return null
  const ref = navMarkerAtPlayhead()
  const visited = new Set(navHistory.visited)
  let looped = false
  let cands = pool.filter((m) => !visited.has(m.mr_no))
  if (!cands.length) {
    looped = true
    navHistory.visited = []
    cands = pool.filter((m) => m.mr_no !== ref?.mr_no)
    if (!cands.length) cands = pool
  }
  if (minRating > 0) {
    const closest = Math.min(...cands.map((m) => m.rating))
    cands = cands.filter((m) => m.rating === closest)
  }
  if (navPrefs.settings.actress === 'same' && ref?.actresses.length) {
    const same = cands.filter((m) => m.actresses.some((a) => ref.actresses.includes(a)))
    if (same.length) cands = same
  }
  const fileIds = [...new Set(cands.map((m) => m.file_id))]
  let fileId = fileIds[Math.floor(Math.random() * fileIds.length)]!
  if (navPrefs.settings.movie === 'same') {
    const sameTitle = cands.filter((m) => movieNo > 0 && m.mv_no === movieNo)
    if (fileIds.includes(id)) fileId = id
    else if (sameTitle.length) fileId = sameTitle[0]!.file_id
  }
  const inFile = cands.filter((m) => m.file_id === fileId).sort((a, b) => a.ms - b.ms)
  let marker = inFile[0]!
  if (fileId === id) {
    const t = playheadTime() * 1000 + MARKER_EPS * 1000
    marker = inFile.find((m) => m.ms > t) ?? marker
  }
  return { marker, looped }
}

async function navGoTo(entry: NavEntry): Promise<boolean> {
  saveNavHistory()
  if (entry.file_id === id) {
    seekMain(entry.ms / 1000)
    renderMarkerNav()
    return true
  }
  navBusy = true
  renderMarkerNav()
  const r = await window.ipcRenderer.invoke('penijoy-scene-editor-swap', {
    id: entry.file_id,
    startSec: entry.ms / 1000,
    playOnly: playOnlyMode,
  }).catch(() => null) as { ok: boolean; error?: string } | null
  if (r?.ok) return true
  navBusy = false
  renderMarkerNav()
  showToast(r?.error ?? 'Could not open the file')
  return false
}

async function navNext() {
  if (!navLoaded || navBusy) return
  if (navHistory.cursor < navHistory.entries.length - 1) {
    navHistory.cursor++
    if (!await navGoTo(navHistory.entries[navHistory.cursor]!)) navHistory.cursor--
    return
  }
  const picked = pickNavCandidate(navPrefs.minRating)
  if (!picked) {
    showToast('No markers match the filters')
    return
  }
  await navMoveToCandidate(picked)
}

/** ★+ / ★−: jump straight to the nearest higher / lower rating (skipping empty ones) and make it the filter rating. Forward history is dropped. */
async function navStar(dir: 1 | -1) {
  if (!navLoaded || navBusy) return
  const target = navStarTarget(dir)
  const picked = target === null ? null : pickNavCandidate(target, target)
  if (target === null || !picked) {
    showToast(dir > 0 ? 'No higher-rated markers' : 'No lower-rated markers')
    renderMarkerNav()
    return
  }
  navPrefs.minRating = target
  navHistory.entries.splice(navHistory.cursor + 1)
  refreshNavPool()
  await navMoveToCandidate(picked)
}

async function navMoveToCandidate(picked: { marker: NavMarker; looped: boolean }) {
  if (!navHistory.entries.length) {
    const ref = navMarkerAtPlayhead()
    navHistory.entries.push({ mr_no: ref?.mr_no ?? 0, file_id: id, ms: Math.round(playheadTime() * 1000) })
    if (ref) navHistory.visited.push(ref.mr_no)
  }
  const { marker } = picked
  navHistory.entries.push({ mr_no: marker.mr_no, file_id: marker.file_id, ms: marker.ms })
  navHistory.visited.push(marker.mr_no)
  if (navHistory.entries.length > NAV_HISTORY_MAX) navHistory.entries.splice(0, navHistory.entries.length - NAV_HISTORY_MAX)
  navHistory.cursor = navHistory.entries.length - 1
  if (picked.looped) showToast('Visited every matching marker — starting a new round')
  if (!await navGoTo(navHistory.entries[navHistory.cursor]!)) {
    navHistory.entries.pop()
    navHistory.cursor = navHistory.entries.length - 1
    saveNavHistory()
  }
}

async function navPrev() {
  if (!navLoaded || navBusy) return
  if (navHistory.cursor <= 0) {
    showToast('This is the first position')
    return
  }
  navHistory.cursor--
  if (!await navGoTo(navHistory.entries[navHistory.cursor]!)) navHistory.cursor++
}

function closeNavModal(overlay: HTMLElement, onKey: (e: KeyboardEvent) => void) {
  window.removeEventListener('keydown', onKey, true)
  overlay.remove()
  focusAppShell()
}

function openNavModal(title: string, bodyHtml: string, onApply: (overlay: HTMLElement) => void, onClear?: (overlay: HTMLElement) => void) {
  if (document.querySelector('.modal-overlay')) return
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay'
  overlay.innerHTML = `
    <div class="modal-dialog marker-nav-dialog">
      <div class="modal-header"><h2>${escape(title)}</h2></div>
      <div class="modal-body">${bodyHtml}</div>
      <div class="modal-footer">
        ${onClear ? '<button type="button" class="btn-secondary marker-nav-clear">Clear</button>' : ''}
        <button type="button" class="btn-secondary marker-nav-cancel">Cancel</button>
        <button type="button" class="btn-primary marker-nav-apply">Apply</button>
      </div>
    </div>
  `
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    closeNavModal(overlay, onKey)
  }
  document.body.appendChild(overlay)
  window.addEventListener('keydown', onKey, true)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeNavModal(overlay, onKey) })
  overlay.querySelector('.marker-nav-cancel')!.addEventListener('click', () => closeNavModal(overlay, onKey))
  overlay.querySelector('.marker-nav-clear')?.addEventListener('click', () => onClear?.(overlay))
  overlay.querySelector('.marker-nav-apply')!.addEventListener('click', () => {
    onApply(overlay)
    closeNavModal(overlay, onKey)
    refreshNavPool()
  })
  const search = overlay.querySelector<HTMLInputElement>('.marker-nav-search')
  search?.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase()
    for (const row of overlay.querySelectorAll<HTMLElement>('.marker-nav-row')) {
      row.hidden = q !== '' && !(row.dataset.search ?? '').includes(q)
    }
  })
  search?.focus()
}

function openNavSettings() {
  const s = navPrefs.settings
  const radio = (name: string, value: string, label: string, on: boolean) =>
    `<label class="marker-nav-option"><input type="radio" name="${name}" value="${value}"${on ? ' checked' : ''}> ${label}</label>`
  openNavModal(
    'Marker navigation',
    `<div class="marker-nav-setting">
       <div class="marker-nav-setting-label">Next marker — actress</div>
       ${radio('nav-actress', 'same', 'Same actress first', s.actress === 'same')}
       ${radio('nav-actress', 'random', 'Random', s.actress === 'random')}
     </div>
     <div class="marker-nav-setting">
       <div class="marker-nav-setting-label">Next marker — title</div>
       ${radio('nav-movie', 'same', 'Same title first', s.movie === 'same')}
       ${radio('nav-movie', 'random', 'Random', s.movie === 'random')}
     </div>
     <div class="marker-nav-setting">
       <div class="marker-nav-setting-label">Category filter</div>
       ${radio('nav-cat-op', 'and', 'AND (all selected)', s.categoryOp === 'and')}
       ${radio('nav-cat-op', 'or', 'OR (any selected)', s.categoryOp === 'or')}
     </div>`,
    (overlay) => {
      const value = (name: string) => overlay.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value
      s.actress = value('nav-actress') === 'random' ? 'random' : 'same'
      s.movie = value('nav-movie') === 'random' ? 'random' : 'same'
      s.categoryOp = value('nav-cat-op') === 'or' ? 'or' : 'and'
    },
  )
}

for (const btn of [btnNavSettings, btnNavFilter, btnNavPrev, btnNavStarPrev, btnNavStarNext, btnNavNext]) {
  btn.addEventListener('mousedown', (e) => { e.preventDefault() })
}
btnNavSettings.addEventListener('click', openNavSettings)
// 선택기에서 연산자를 누를 때마다 설정에 저장되므로 APPLY 의 변경 판단은 연 시점 값과 비교한다
let navPickerOpenOp = navPrefs.settings.categoryOp
btnNavFilter.addEventListener('click', () => {
  navPickerOpenOp = navPrefs.settings.categoryOp
  void window.ipcRenderer.invoke('penijoy-open-marker-nav-picker', {
    actresses: navPrefs.actresses,
    categories: navPrefs.categories,
    categoryOp: navPrefs.settings.categoryOp,
  })
})
window.ipcRenderer.on('scene-editor-nav-picker', (_event, p: { actresses?: number[]; categories?: number[]; categoryOp?: string }) => {
  const ids = (v: unknown) => (Array.isArray(v) ? v : []).map((n) => Math.round(Number(n))).filter((n) => n > 0)
  const sameIds = (a: number[], b: number[]) => a.length === b.length && a.every((n) => b.includes(n))
  const actresses = ids(p?.actresses)
  const categories = ids(p?.categories)
  const categoryOp = p?.categoryOp === 'or' ? 'or' : 'and'
  const changed = !sameIds(actresses, navPrefs.actresses) || !sameIds(categories, navPrefs.categories)
    || (categories.length > 1 && categoryOp !== navPickerOpenOp)
  navPrefs.actresses = actresses
  navPrefs.categories = categories
  navPrefs.settings.categoryOp = categoryOp
  if (changed) {
    // 앞쪽 히스토리는 이전 조건으로 고른 것이라 버리고 새 조건으로 고른다
    navHistory.entries.splice(navHistory.cursor + 1)
    saveNavHistory()
  }
  refreshNavPool()
  if (changed) void navNext()
  // 선택기 창에서 카테고리를 추가·편집했을 수 있다
  scheduleMarkerNavReload()
})
window.ipcRenderer.on('scene-editor-nav-op', (_event, op: string) => {
  navPrefs.settings.categoryOp = op === 'or' ? 'or' : 'and'
  refreshNavPool()
})
navStarsEl.addEventListener('mousedown', (e) => { e.preventDefault() })
// The mpv video is a native child window: the page gets no mouseleave when the pointer jumps onto it, so poll the real cursor while previewing
let navPreviewTimer: ReturnType<typeof setInterval> | null = null
function endNavStarsPreview() {
  if (navPreviewTimer) clearInterval(navPreviewTimer)
  navPreviewTimer = null
  navStarsEl.classList.remove('is-preview')
  navStarsKey = ''
  renderMarkerNav()
}
navStarsEl.addEventListener('mousemove', (e) => {
  if (!navLoaded || navBusy) return
  navStarsEl.classList.add('is-preview')
  paintNavStars(navStarsValueAt(e.clientX))
  navPreviewTimer ??= setInterval(async () => {
    const p = await window.ipcRenderer.invoke('penijoy-cursor-client-point').catch(() => null) as { x: number; y: number } | null
    if (!navPreviewTimer) return
    const r = navStarsEl.getBoundingClientRect()
    if (!p || p.x < r.left || p.x > r.right || p.y < r.top || p.y > r.bottom) endNavStarsPreview()
  }, 150)
})
navStarsEl.addEventListener('mouseleave', endNavStarsPreview)
navStarsEl.addEventListener('click', (e) => {
  if (!navLoaded || navBusy) return
  const rating = navStarsValueAt(e.clientX)
  endNavStarsPreview()
  void setNavFilterRating(rating)
})
btnNavPrev.addEventListener('click', () => { void navPrev() })
btnNavStarPrev.addEventListener('click', () => { void navStar(-1) })
btnNavStarNext.addEventListener('click', () => { void navStar(1) })
btnNavNext.addEventListener('click', () => { void navNext() })

cutAreaEl.addEventListener('mousedown', (e) => {
  e.preventDefault()
  e.stopPropagation()
  focusAppShell()
  areaDragging = true
  areaDragOffset = xToTime(e.clientX) - cutStart
  cutAreaEl.classList.add('is-dragging')
})

window.addEventListener('mousemove', (e) => {
  if (areaDragging) {
    moveCutRange(xToTime(e.clientX) - areaDragOffset)
    return
  }
  if (timelinePan) {
    const trackWidth = timelineTrack.getBoundingClientRect().width
    if (trackWidth > 0) {
      timelineViewStart = timelinePan.viewStart - ((e.clientX - timelinePan.clientX) / trackWidth) * duration
      renderTimelineView()
    }
    return
  }
  if (!scrubbing) return
  scrubClientX = e.clientX
  scrubTo(e.clientX)
  if (!scrubEdgeRaf) scrubEdgeRaf = requestAnimationFrame(scrubEdgeTick)
})

/** Scrub position — a cursor that leaves the screen (timeline viewport) is clamped to the edge */
function scrubTo(clientX: number) {
  const view = timeline.getBoundingClientRect()
  const t = clamp(xToTime(clamp(clientX, view.left, view.right)), 0, duration)
  renderPlayhead(t)
  setMediaTime(t)
  scheduleCategoryPlayheadSync()
}

/** Keep scrolling in that direction while the playhead is dragged into the timeline edge zone */
function scrubEdgeTick() {
  scrubEdgeRaf = 0
  if (!scrubbing || timelineZoom <= 1) return
  const view = timeline.getBoundingClientRect()
  let over = 0
  if (scrubClientX > view.right - TIMELINE_EDGE_SCROLL_PX) over = scrubClientX - (view.right - TIMELINE_EDGE_SCROLL_PX)
  else if (scrubClientX < view.left + TIMELINE_EDGE_SCROLL_PX) over = scrubClientX - (view.left + TIMELINE_EDGE_SCROLL_PX)
  if (over === 0) return
  const span = duration / timelineZoom
  const before = timelineViewStart
  timelineViewStart += span * 0.01 * clamp(over / TIMELINE_EDGE_SCROLL_PX, -4, 4)
  renderTimelineView()
  if (timelineViewStart === before) return
  scrubTo(scrubClientX)
  scrubEdgeRaf = requestAnimationFrame(scrubEdgeTick)
}
window.addEventListener('mouseup', () => {
  const wasScrubbing = scrubbing
  scrubbing = false
  if (wasScrubbing && usingMpv) setMediaTime(mediaTime())
  if (areaDragging) cutAreaEl.classList.remove('is-dragging')
  areaDragging = false
  if (timelinePan) timeline.classList.remove('is-panning')
  timelinePan = null
})

// Wheel over the bottom lane: zoom the timeline around the cursor (the top lane wheel still adjusts volume)
timeline.addEventListener('wheel', (e) => {
  const rect = timeline.getBoundingClientRect()
  if (e.clientY < rect.top + rect.height / 2 || e.deltaY === 0) return
  e.preventDefault()
  e.stopPropagation()
  const factor = e.deltaY < 0 ? TIMELINE_ZOOM_WHEEL_FACTOR : 1 / TIMELINE_ZOOM_WHEEL_FACTOR
  zoomTimeline(timelineZoom * factor, xToTime(e.clientX), clamp((e.clientX - rect.left) / rect.width, 0, 1))
}, { passive: false })

// Buttons: zoom around the playhead if it is on screen, otherwise around the center of the view
function zoomTimelineByButton(factor: number) {
  const span = duration / timelineZoom
  const t = playheadTime()
  const anchorSec = t >= timelineViewStart && t <= timelineViewStart + span ? t : timelineViewStart + span / 2
  zoomTimeline(timelineZoom * factor, anchorSec, span > 0 ? (anchorSec - timelineViewStart) / span : 0.5)
}
btnZoomIn.addEventListener('mousedown', (e) => { e.preventDefault() })
btnZoomOut.addEventListener('mousedown', (e) => { e.preventDefault() })
btnZoomIn.addEventListener('click', () => { zoomTimelineByButton(TIMELINE_ZOOM_BUTTON_FACTOR) })
btnZoomOut.addEventListener('click', () => { zoomTimelineByButton(1 / TIMELINE_ZOOM_BUTTON_FACTOR) })

// ── Cut handle drag ─────────────────────────────────────────────────────────
function startHandleDrag(which: 'start' | 'end') {
  return (ev: MouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    focusAppShell()
    const move = (e: MouseEvent) => {
      const t = maybeSnapToPlayhead(xToTime(e.clientX))
      if (which === 'start') setCutStart(t)
      else setCutEnd(t)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
}
handleStart.addEventListener('mousedown', startHandleDrag('start'))
handleEnd.addEventListener('mousedown', startHandleDrag('end'))

// ── Video events ─────────────────────────────────────────────────────────────
vidMain.addEventListener('loadedmetadata', () => {
  onMediaReady(vidMain.duration)
})
vidMain.addEventListener('timeupdate', () => {
  onMediaTick()
})
vidMain.addEventListener('seeked', () => {
  pendingSeekTime = null
  if (!scrubbing) renderPlayhead()
})
vidMain.addEventListener('play', renderTransportButtons)
vidMain.addEventListener('pause', renderTransportButtons)

vidStart.addEventListener('loadedmetadata', () => { vidStart.pause() })
vidEnd.addEventListener('loadedmetadata',   () => { vidEnd.pause() })

// ── Playhead audio controls (replaces native controls) ──────────────────────
writeVolume(1)
writeMuted(false)
renderAudioControls()
focusAppShell()

async function hydratePlayerVolume() {
  try {
    const r = await window.ipcRenderer.invoke('penijoy-get-player-volume') as { volume?: number; muted?: boolean }
    if (!volumeTouched && r && typeof r.volume === 'number' && Number.isFinite(r.volume)) {
      const level = Math.max(0, Math.min(100, r.volume)) / 100
      if (r.muted || level <= 0) {
        savedVolume = level > 0 ? level : 1
        writeVolume(savedVolume)
        writeMuted(true)
      } else {
        writeMuted(false)
        writeVolume(level)
        savedVolume = level
      }
      renderAudioControls()
    }
  } catch { /* default to 100% when nothing is saved */ }
  volumeHydrated = true
  if (volumeTouched) schedulePersistPlayerVolume()
}
void hydratePlayerVolume()

/** A mouse click must not focus the mute button (keyboard Tab still can) */
btnMute.addEventListener('mousedown', (e) => {
  e.preventDefault()
})

btnMute.addEventListener('click', () => {
  toggleMute()
})

volumeSlider.addEventListener('input', () => {
  applyVolume(parseInt(volumeSlider.value, 10) || 0)
})

/** Wheel anywhere in the window changes volume (up = louder, down = quieter). Modal scrolling is left alone. */
function handleVolumeWheel(e: WheelEvent) {
  if ((e.target as HTMLElement | null)?.closest('.modal-overlay')) return
  e.preventDefault()
  if (e.deltaY === 0) return
  stepVolume(e.deltaY < 0 ? 1 : -1)
}
document.addEventListener('wheel', handleVolumeWheel, { passive: false })

// ── Shortcuts ────────────────────────────────────────────────────────────────
/** Default 5 seconds · Shift 1 second · Ctrl 1 frame (Ctrl wins) */
function stepDelta(e: KeyboardEvent): number {
  if (e.ctrlKey) return FRAME
  if (e.shiftKey) return STEP_SEC_SHIFT
  return STEP_SEC_DEFAULT
}

function nudgeCut(which: 'start' | 'end', direction: -1 | 1, e: KeyboardEvent) {
  const delta = stepDelta(e) * direction
  const prevStart = cutStart
  const prevEnd = cutEnd

  if (which === 'start') {
    const nextStart = clampCutStart(cutStart + delta, cutEnd)
    // If a length limit blocks one handle, keep that limited length and move the whole range by step
    if (Math.abs(nextStart - prevStart) < FRAME / 2) {
      moveCutRange(prevStart + delta)
      return
    }
    setCutStart(nextStart)
    return
  }

  const nextEnd = clampCutEnd(cutStart, cutEnd + delta)
  if (Math.abs(nextEnd - prevEnd) < FRAME / 2) {
    moveCutRange(prevStart + delta)
    return
  }
  setCutEnd(nextEnd)
}

/** Seek the playhead — if it was playing, keep playing after the seek */
function seekMain(t: number, exact = true) {
  resetNumpad0Cycle()
  playStopAtSec = null
  const target = clamp(t, 0, duration)
  const shouldResume = !mediaPaused()
  pendingSeekTime = target
  renderPlayhead(target)
  setMediaTime(target, exact)
  if (shouldResume && !usingMpv) {
    const onSeeked = () => {
      vidMain.removeEventListener('seeked', onSeeked)
      if (mediaPaused()) void mediaPlay()
    }
    vidMain.addEventListener('seeked', onSeeked)
  }
  scheduleCategoryPlayheadSync(!shouldResume)
}

function stepPlayhead(direction: -1 | 1, e: KeyboardEvent) {
  const delta = stepDelta(e) * direction
  seekMain(playheadTime() + delta, !e.repeat)
}

/** Move the cut start to the playhead. Hold `[` or Numpad 7 */
function setCutStartToPlayhead() {
  const p = mediaTime()
  const newLen = cutEnd - p
  if (newLen >= activeMinSec() && newLen <= maxCutSec()) {
    setCutStart(p)
  } else if (newLen > maxCutSec()) {
    const fit = Math.min(maxCutSec(), Math.max(0, duration - p))
    moveCutRange(p, fit >= activeMinSec() ? fit : cutEnd - cutStart)
  } else {
    moveCutRange(p)
  }
}

/** Move the cut end to the playhead. Hold `]` or Numpad 9 */
function setCutEndToPlayhead() {
  const p = mediaTime()
  const len = cutEnd - cutStart
  const newLen = p - cutStart
  if (newLen >= activeMinSec() && newLen <= maxCutSec()) {
    setCutEnd(p)
  } else if (newLen > maxCutSec()) {
    const fit = Math.min(maxCutSec(), Math.max(0, p))
    if (fit >= activeMinSec()) moveCutRange(p - fit, fit)
    else moveCutRange(p - len)
  } else {
    moveCutRange(p - len)
  }
}

/** Release before key-repeat starts to jump markers. Once repeat starts, stick the cut edge to the playhead. */
const numpadEdgeHeld = { Numpad7: false, Numpad9: false }

function shortcutBlocked(e: KeyboardEvent) {
  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true
  return !!document.querySelector('.modal-overlay')
}

window.addEventListener('keydown', (e) => {
  // Disable shortcuts while a modal or an <input> has focus
  if (shortcutBlocked(e)) return

  if (e.key === ' ') {
    e.preventDefault()
    if (e.repeat) return
    // Space also clicks a focused button. Block that on keyup and toggle only here.
    toggleMainPlayback()
    return
  }

  if (e.key === 'Enter') {
    e.preventDefault()
    toggleSidePreviews()
    return
  }

  if (e.key === '[') {
    e.preventDefault()
    setCutStartToPlayhead()
    return
  }
  if (e.key === ']') {
    e.preventDefault()
    setCutEndToPlayhead()
    return
  }

  // O / P: move the playhead to the start or end of the cut
  if (e.key === 'o' || e.key === 'O') {
    e.preventDefault()
    seekMain(cutStart)
    return
  }
  if (e.key === 'p' || e.key === 'P') {
    e.preventDefault()
    seekMain(cutEnd)
    return
  }

  // Cut start: K earlier, L later
  if (e.code === 'KeyK') {
    e.preventDefault()
    nudgeCut('start', -1, e)
    return
  }
  if (e.code === 'KeyL') {
    e.preventDefault()
    nudgeCut('start', 1, e)
    return
  }
  // Cut end: ; earlier, ' later (physical key codes, independent of keyboard layout)
  if (e.code === 'Semicolon') {
    e.preventDefault()
    nudgeCut('end', -1, e)
    return
  }
  if (e.code === 'Quote') {
    e.preventDefault()
    nudgeCut('end', 1, e)
    return
  }

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    stepPlayhead(e.key === 'ArrowLeft' ? -1 : 1, e)
    return
  }

  if (e.key === 'ArrowUp' || e.code === 'Numpad8') {
    e.preventDefault()
    stepVolume(1)
    return
  }
  if (e.key === 'ArrowDown' || e.code === 'Numpad2') {
    e.preventDefault()
    stepVolume(-1)
    return
  }

  if (e.key === 'Home') {
    e.preventDefault()
    seekMain(0)
    return
  }
  if (e.key === 'End') {
    e.preventDefault()
    seekMain(duration)
    return
  }

  if (e.code === 'Numpad5') {
    e.preventDefault()
    toggleMarkerAt(mediaTime())
    return
  }
  if (e.code === 'Numpad7' || e.code === 'Numpad9') {
    e.preventDefault()
    const code = e.code
    if (!e.repeat) {
      numpadEdgeHeld[code] = false
      return
    }
    numpadEdgeHeld[code] = true
    if (code === 'Numpad7') setCutStartToPlayhead()
    else setCutEndToPlayhead()
    return
  }
  if (e.code === 'Numpad4') {
    e.preventDefault()
    stepPlayhead(-1, e)
    return
  }
  if (e.code === 'Numpad6') {
    e.preventDefault()
    stepPlayhead(1, e)
    return
  }
  if (e.code === 'Numpad1') {
    e.preventDefault()
    seekMain(playheadTime() - STEP_SEC_KEYPAD_JUMP, !e.repeat)
    return
  }
  if (e.code === 'Numpad3') {
    e.preventDefault()
    seekMain(playheadTime() + STEP_SEC_KEYPAD_JUMP, !e.repeat)
    return
  }
  if (e.code === 'Numpad0') {
    e.preventDefault()
    if (e.repeat) return
    toggleNumpad0Playback()
    return
  }
  if (e.code === 'NumpadDecimal') {
    e.preventDefault()
    if (e.repeat) return
    void toggleMarkerCategoryWindow()
    return
  }
  if (e.code === 'NumpadAdd') {
    e.preventDefault()
    zoomTimelineByButton(TIMELINE_ZOOM_BUTTON_FACTOR)
    return
  }
  if (e.code === 'NumpadSubtract') {
    e.preventDefault()
    zoomTimelineByButton(1 / TIMELINE_ZOOM_BUTTON_FACTOR)
    return
  }
})

window.addEventListener('keyup', (e) => {
  // Stop Space/Enter from synthesizing a click on the focused play button (that would toggle twice).
  if (!shortcutBlocked(e) && (e.key === ' ' || e.key === 'Enter' || e.code === 'Numpad0')) {
    e.preventDefault()
  }
  if (usingMpv && !seekExact && !shortcutBlocked(e) && (e.code === 'ArrowLeft' || e.code === 'ArrowRight' || e.code === 'Numpad4' || e.code === 'Numpad6' || e.code === 'Numpad1' || e.code === 'Numpad3')) {
    seekMain(playheadTime(), true)
  }
  if (e.code !== 'Numpad7' && e.code !== 'Numpad9') return
  if (shortcutBlocked(e)) {
    numpadEdgeHeld[e.code] = false
    return
  }
  const held = numpadEdgeHeld[e.code]
  numpadEdgeHeld[e.code] = false
  if (held) return
  e.preventDefault()
  navigateMarker(e.code === 'Numpad7' ? 'prev' : 'next')
})

window.addEventListener('blur', () => {
  numpadEdgeHeld.Numpad7 = true
  numpadEdgeHeld.Numpad9 = true
})

// ── Bottom bar buttons ───────────────────────────────────────────────────────
/** Numpad 0 only: remember the play start → stop → return there (paused) → play */
let numpad0MarkSec: number | null = null
let numpad0ReturnPending = false

/** If another action (seek, scrub, …) moves the playhead, restart the Numpad 0 cycle. */
function resetNumpad0Cycle() {
  numpad0MarkSec = null
  numpad0ReturnPending = false
}

function toggleNumpad0Playback() {
  if (!mediaPaused()) {
    // Playing → stop. The next 0 returns to the remembered time.
    mediaPause()
    numpad0ReturnPending = numpad0MarkSec !== null
    renderTransportButtons()
    return
  }
  if (numpad0ReturnPending && numpad0MarkSec !== null) {
    // Just stopped → move to the remembered time and stay paused (seekMain would reset the cycle)
    const t = clamp(numpad0MarkSec, 0, duration)
    pendingSeekTime = t
    renderPlayhead(t)
    setMediaTime(t)
    numpad0ReturnPending = false
    renderTransportButtons()
    scheduleCategoryPlayheadSync(true)
    return
  }
  // Paused (return finished, or the first press) → remember the current time and play
  if (loopEnabled && (mediaTime() < cutStart || mediaTime() > cutEnd)) {
    const t = clamp(cutStart, 0, duration)
    pendingSeekTime = t
    renderPlayhead(t)
    setMediaTime(t)
  }
  numpad0MarkSec = playheadTime()
  numpad0ReturnPending = false
  mediaPlay()
  renderTransportButtons()
}

function toggleMainPlayback() {
  // Reset so a Space or button toggle does not mix with the Numpad 0 cycle
  resetNumpad0Cycle()
  if (mediaPaused()) {
    if (loopEnabled && (mediaTime() < cutStart || mediaTime() > cutEnd)) {
      const t = clamp(cutStart, 0, duration)
      pendingSeekTime = t
      renderPlayhead(t)
      setMediaTime(t)
    }
    mediaPlay()
  } else {
    mediaPause()
  }
  renderTransportButtons()
}

btnPlayStop.addEventListener('click', () => {
  toggleMainPlayback()
  // Move focus back to the app shell so the Space shortcut does not also click this button.
  btnPlayStop.blur()
  focusAppShell()
})

/** Drag the main video to move the window; double-click to play/pause. Audio controls are excluded. */
const WINDOW_DRAG_THRESHOLD = 5
const VIDEO_DBLCLICK_MS = 400
let windowDrag: { pointerId: number; screenX: number; screenY: number; moved: boolean } | null = null
let lastVideoClickAt = 0

function endWindowDrag(e: PointerEvent) {
  if (!windowDrag || e.pointerId !== windowDrag.pointerId) return
  const wasClick = !windowDrag.moved && e.type === 'pointerup'
  if (previewMainEl.hasPointerCapture(e.pointerId)) previewMainEl.releasePointerCapture(e.pointerId)
  windowDrag = null
  if (!wasClick) {
    lastVideoClickAt = 0
    return
  }
  const now = performance.now()
  if (now - lastVideoClickAt <= VIDEO_DBLCLICK_MS) {
    lastVideoClickAt = 0
    toggleMainPlayback()
  } else {
    lastVideoClickAt = now
  }
}

previewMainEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  if (previewAudioEl.contains(e.target as Node)) return
  e.preventDefault()
  focusAppShell()
  windowDrag = { pointerId: e.pointerId, screenX: e.screenX, screenY: e.screenY, moved: false }
  previewMainEl.setPointerCapture(e.pointerId)
})

previewMainEl.addEventListener('pointermove', (e) => {
  if (!windowDrag || e.pointerId !== windowDrag.pointerId) return
  const dx = e.screenX - windowDrag.screenX
  const dy = e.screenY - windowDrag.screenY
  if (!windowDrag.moved) {
    if (Math.abs(dx) < WINDOW_DRAG_THRESHOLD && Math.abs(dy) < WINDOW_DRAG_THRESHOLD) return
    windowDrag.moved = true
  }
  windowDrag.screenX = e.screenX
  windowDrag.screenY = e.screenY
  if (dx !== 0 || dy !== 0) window.ipcRenderer.send('penijoy-scene-editor-move-by', { dx, dy })
})

previewMainEl.addEventListener('pointerup', endWindowDrag)
previewMainEl.addEventListener('pointercancel', endWindowDrag)

btnLoopToggle.addEventListener('click', () => {
  loopEnabled = !loopEnabled
  if (loopEnabled && (mediaTime() < cutStart || mediaTime() > cutEnd)) {
    const t = clamp(cutStart, 0, duration)
    pendingSeekTime = t
    renderPlayhead(t)
    setMediaTime(t)
  }
  renderTransportButtons()
})

btnRegister.addEventListener('click', () => {
  void (scenePrivate ? registerPrivateScene() : openSceneRegisterFlow())
})

sceneVisibilityEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('.scene-visibility-btn') as HTMLButtonElement | null
  if (!btn) return
  const next = btn.dataset.visibility === 'private'
  if (next === scenePrivate) return
  scenePrivate = next
  // Switching back to Public trims the end of a cut that is longer than the max
  if (scenePrivate) renderCutInfo()
  else setCutEnd(cutEnd)
})

/** Private scene — register the range and start/end frames immediately, with no form */
async function registerPrivateScene() {
  if (!isCutLengthValid()) {
    showToast('Cut length is outside the allowed range')
    return
  }
  btnRegister.disabled = true
  btnRegister.textContent = 'Registering…'
  try {
    const r = await window.ipcRenderer.invoke('penijoy-register-scene', {
      libraryId: id,
      private: true,
      sc_start_sec: cutStart,
      sc_end_sec: cutEnd,
      src_duration_sec: Math.floor(duration),
    }) as { ok: true; sc_no: number } | { ok: false; error?: string }
    if (!r.ok) {
      showToast(r.error ?? 'Registration failed.')
      return
    }
    showToast('Private scene registered')
    void loadMyScenes()
  } catch (err) {
    showToast(String(err))
  } finally {
    btnRegister.textContent = 'Register scene'
    btnRegister.disabled = !isCutLengthValid()
  }
}

async function loadMyScenes() {
  const r = await window.ipcRenderer.invoke('penijoy-fetch-my-scenes', id).catch(() => null) as
    | { ok: true; scenes: MyScene[] }
    | { ok: false; error?: string }
    | null
  if (!r || !r.ok) return
  myScenes = r.scenes
  renderMyScenes()
}

/** Local start/end frames (data URL) per range. null = capturing or failed */
const sceneEdgeFrames = new Map<string, { start: string; end: string } | null>()

/** If the block fits one 16:9 thumbnail, show the start frame; if it fits two, also show the end frame */
function renderMyScenes() {
  const trackW = timelineTrack.getBoundingClientRect().width
  const thumbW = Math.max(1, ((timelineScenesEl.clientHeight - 6) * 16) / 9)
  timelineScenesEl.innerHTML = myScenes.map((s) => {
    const label = `${s.type === 'scenePrivate' ? 'Private' : 'Public'} scene: ${fmt(s.sc_start_sec)} — ${fmt(s.sc_end_sec)}. Double-click to play`
    const widthPx = duration > 0 ? ((s.sc_end_sec - s.sc_start_sec) / duration) * trackW : 0
    const fit = widthPx >= thumbW * 2 ? 2 : widthPx >= thumbW ? 1 : 0
    const key = `${s.sc_start_sec}-${s.sc_end_sec}`
    if (fit > 0 && !sceneEdgeFrames.has(key)) void loadSceneEdgeFrames(key, s)
    const frames = fit > 0 ? sceneEdgeFrames.get(key) : null
    const img = (src: string, edge: 'start' | 'end') =>
      `<img class="timeline-scene-thumb timeline-scene-thumb--${edge}" src="${src}" alt="" draggable="false">`
    const thumbs = frames ? img(frames.start, 'start') + (fit === 2 ? img(frames.end, 'end') : '') : ''
    return `
      <div class="timeline-scene${s.type === 'scenePrivate' ? ' timeline-scene--private' : ''}"
           style="left:${pctOf(s.sc_start_sec)}%;width:${pctOf(s.sc_end_sec - s.sc_start_sec)}%"
           data-sc-no="${s.sc_no}" data-scene-type="${s.type}"
           data-start="${s.sc_start_sec}" data-end="${s.sc_end_sec}" title="${escape(label)}">${thumbs}</div>`
  }).join('')
}

async function loadSceneEdgeFrames(key: string, s: MyScene) {
  sceneEdgeFrames.set(key, null)
  const r = await window.ipcRenderer.invoke('penijoy-capture-scene-edge-frames', {
    libraryId: id,
    sc_start_sec: s.sc_start_sec,
    sc_end_sec: s.sc_end_sec,
  }).catch(() => null) as { ok: true; start: string; end: string } | { ok: false } | null
  if (!r || !r.ok) return
  sceneEdgeFrames.set(key, { start: r.start, end: r.end })
  renderMyScenes()
}

window.addEventListener('resize', renderMyScenes)

// Apply scenes deleted on the web
window.addEventListener('focus', () => { if (duration > 0) void loadMyScenes() })

// ── Scene register form (fetch only — submit TBD) ───────────────────────────
type SceneRegisterLibrary = {
  id: number
  mv_id: string | null
  mv_no: number
  file_name: string
  file_size: number
}

type SceneActorMember = {
  ak_no: number
  name: string
  nameJa: string
  thumbUrl: string
}

type SceneActorSearchOk = { ok: true; actors: SceneActorMember[] }
type SceneActorSearchFail = { ok: false; error?: string; auth?: boolean }

const ACTOR_SEARCH_DEBOUNCE_MS = 280
const CATEGORY_SEARCH_DEBOUNCE_MS = 280

type CategoryTreeNode = {
  ct_no: number
  title: string
  labelEn: string
  labelKo: string
  labelJa: string
  isOption: boolean
  hasChildren: boolean
}

type SelectedCategory = CategoryTreeNode & { axisLabel: string; pathCtNos?: number[] }

type CategoryTreeFetchOk = { ok: true; nodes: CategoryTreeNode[] }
type CategoryTreeFetchFail = { ok: false; error?: string; auth?: boolean }

type CategorySearchNode = {
  ct_no: number
  title: string
  labelEn: string
  labelKo: string
  labelJa: string
  titlePath: string
  pathCtNos?: number[]
}
type CategorySearchOk = { ok: true; nodes: CategorySearchNode[] }
type CategorySearchFail = { ok: false; error?: string; auth?: boolean }

type CategoryPathOk = { ok: true; pathCtNos: number[] }
type CategoryPathFail = { ok: false; error?: string; auth?: boolean }

type CategoryController = {
  ensureAxes: () => Promise<CategoryTreeNode[]>
  getAxes: () => CategoryTreeNode[]
  getFrameCategories: (frameIndex: number) => SelectedCategory[]
  toggleForFrame: (frameIndex: number, node: CategoryTreeNode, axisLabel: string, pathCtNos?: number[]) => void
  removeFromFrame: (frameIndex: number, ctNo: number) => void
  removeEverywhere: (ctNo: number) => void
  getAllCtNos: () => number[]
  openCategoryModal: (frameIndex: number, focusCtNo?: number) => void
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/gi, "'")
}

function categoryDisplayName(node: Pick<CategoryTreeNode, 'labelEn' | 'title'>): string {
  return decodeHtmlEntities(node.labelEn || node.title).trim()
}

function categorySubLabels(node: Pick<CategoryTreeNode, 'labelJa' | 'labelKo'>): string {
  return [node.labelJa, node.labelKo]
    .map((s) => decodeHtmlEntities(s ?? '').trim())
    .filter(Boolean)
    .join(' / ')
}

/** EN primary + JA / KO secondary (all category buttons). */
function categoryLabelHtml(node: Pick<CategoryTreeNode, 'labelEn' | 'labelJa' | 'labelKo' | 'title'>): string {
  const en = escape(categoryDisplayName(node))
  const sub = categorySubLabels(node)
  return `<span class="scene-reg-cat-en">${en}</span>${
    sub ? `<span class="scene-reg-cat-sub">${escape(sub)}</span>` : ''
  }`
}

function axisTabLabel(node: CategoryTreeNode): string {
  const raw = categoryDisplayName(node)
  if (/direction/i.test(raw)) return 'Direction'
  if (/^contact/i.test(raw)) return 'Contact'
  const cut = raw.split(/\s*[\/&]\s*/)[0]?.trim()
  return cut || raw
}

function isNavigableFolder(node: CategoryTreeNode): boolean {
  return !node.isOption && node.hasChildren
}

function isHybridOption(node: CategoryTreeNode): boolean {
  return node.isOption && node.hasChildren
}

function isLeafOption(node: CategoryTreeNode): boolean {
  return node.isOption && !node.hasChildren
}

async function fetchCategoryChildren(parentCtNo: number | null): Promise<CategoryTreeNode[]> {
  const r = await window.ipcRenderer.invoke(
    'penijoy-fetch-category-scene-tree',
    parentCtNo,
  ) as CategoryTreeFetchOk | CategoryTreeFetchFail
  if (!r.ok) throw new Error(r.error ?? 'Failed to load categories')
  return r.nodes
}

async function fetchCategoryPathCtNos(ctNo: number): Promise<number[] | null> {
  const r = await window.ipcRenderer.invoke(
    'penijoy-fetch-category-scene-path',
    ctNo,
  ) as CategoryPathOk | CategoryPathFail
  if (!r.ok || !r.pathCtNos?.length) return null
  return r.pathCtNos
}

function createCategoryController(onChange: () => void): CategoryController {
  const byFrame = new Map<number, Map<number, SelectedCategory>>()
  const children = new Map<number | 'root', CategoryTreeNode[]>()
  const loaded = new Set<number | 'root'>()
  let axes: CategoryTreeNode[] = []

  const frameMap = (frameIndex: number) => {
    let m = byFrame.get(frameIndex)
    if (!m) {
      m = new Map()
      byFrame.set(frameIndex, m)
    }
    return m
  }

  const loadChildren = async (key: number | 'root') => {
    if (loaded.has(key)) return children.get(key) ?? []
    const nodes = await fetchCategoryChildren(key === 'root' ? null : key)
    children.set(key, nodes)
    loaded.add(key)
    return nodes
  }

  const ensureAxes = async () => {
    const roots = await loadChildren('root')
    axes = roots.filter((n) => !n.isOption || n.hasChildren)
    if (!axes.length) axes = roots
    return axes
  }

  const toggleForFrame = (
    frameIndex: number,
    node: CategoryTreeNode,
    axisLabel: string,
    pathCtNos?: number[],
  ) => {
    if (!node.isOption) return
    const m = frameMap(frameIndex)
    if (m.has(node.ct_no)) m.delete(node.ct_no)
    else m.set(node.ct_no, { ...node, axisLabel, pathCtNos })
    onChange()
  }

  const removeFromFrame = (frameIndex: number, ctNo: number) => {
    frameMap(frameIndex).delete(ctNo)
    onChange()
  }

  const removeEverywhere = (ctNo: number) => {
    for (const m of byFrame.values()) m.delete(ctNo)
    onChange()
  }

  const openCategoryModal = (frameIndex: number, focusCtNo?: number) => {
    if (document.querySelector('.scene-reg-cat-modal-overlay')) return
    let navStack: CategoryTreeNode[] = []
    let expandedHybridCtNo: number | null = null
    let loadingKey: number | 'root' | null = null
    let error = ''
    let searchTimer: ReturnType<typeof setTimeout> | null = null
    let searchSeq = 0

    const pathCtNosForNav = (): number[] => {
      const base = navStack.map((n) => n.ct_no)
      if (expandedHybridCtNo != null) base.push(expandedHybridCtNo)
      return base
    }

    const applyFoundPath = async (found: CategoryTreeNode[]) => {
      if (!found.length) return
      const target = found[found.length - 1]!
      if (isHybridOption(target)) {
        navStack = found.slice(0, -1)
        expandedHybridCtNo = target.ct_no
        await loadChildren(target.ct_no)
        return
      }
      if (isLeafOption(target) && found.length >= 2) {
        const parent = found[found.length - 2]!
        if (isHybridOption(parent)) {
          navStack = found.slice(0, -2)
          expandedHybridCtNo = parent.ct_no
          await loadChildren(parent.ct_no)
          return
        }
        navStack = found.slice(0, -1)
        expandedHybridCtNo = null
        return
      }
      if (isNavigableFolder(target)) {
        navStack = found
        expandedHybridCtNo = null
      } else {
        navStack = found.slice(0, -1)
        expandedHybridCtNo = null
      }
    }

    const buildFoundFromPath = async (pathCtNos: number[]): Promise<CategoryTreeNode[] | null> => {
      if (!pathCtNos.length) return null
      await loadChildren('root')
      const parents = pathCtNos.slice(0, -1)
      await Promise.all(parents.map((id) => loadChildren(id)))
      const found: CategoryTreeNode[] = []
      for (let i = 0; i < pathCtNos.length; i += 1) {
        const ctNo = pathCtNos[i]!
        const siblings = i === 0
          ? (children.get('root') ?? [])
          : (children.get(pathCtNos[i - 1]!) ?? [])
        const node = siblings.find((n) => n.ct_no === ctNo)
        if (!node) return null
        found.push(node)
      }
      return found
    }

    /** Path-first jump: cached pathCtNos → server sKeyPath → (rare) BFS fallback. */
    const navigateToFocus = async (targetCtNo: number) => {
      await ensureAxes()

      let pathCtNos = frameMap(frameIndex).get(targetCtNo)?.pathCtNos
      if (!pathCtNos?.length) {
        pathCtNos = (await fetchCategoryPathCtNos(targetCtNo)) ?? undefined
      }

      if (pathCtNos?.length) {
        const found = await buildFoundFromPath(pathCtNos)
        if (found?.length) {
          await applyFoundPath(found)
          const sel = frameMap(frameIndex).get(targetCtNo)
          if (sel) sel.pathCtNos = pathCtNos
          return
        }
      }

      // Fallback: BFS only if path resolve failed (should be rare)
      type PathItem = { node: CategoryTreeNode; path: CategoryTreeNode[] }
      const queue: PathItem[] = []
      const roots = await loadChildren('root')
      for (const n of roots) queue.push({ node: n, path: [n] })
      let found: CategoryTreeNode[] | null = null
      while (queue.length) {
        const { node, path } = queue.shift()!
        if (node.ct_no === targetCtNo) {
          found = path
          break
        }
        if (!node.hasChildren && !isNavigableFolder(node) && !isHybridOption(node)) continue
        const kids = await loadChildren(node.ct_no)
        for (const child of kids) queue.push({ node: child, path: [...path, child] })
      }
      if (!found?.length) return
      await applyFoundPath(found)
      const sel = frameMap(frameIndex).get(targetCtNo)
      if (sel) sel.pathCtNos = found.map((n) => n.ct_no)
    }

    const modal = document.createElement('div')
    modal.className = 'modal-overlay scene-reg-cat-modal-overlay'
    modal.innerHTML = `
      <div class="modal-dialog scene-reg-cat-modal">
        <div class="modal-header">
          <h2>Categories · Frame #${frameIndex + 1}</h2>
        </div>
        <div class="modal-body scene-reg-cat-modal-body">
          <div class="scene-reg-category-search-wrap">
            <input type="text" class="scene-reg-category-search" id="scene-reg-cat-modal-search" placeholder="Search categories…" autocomplete="off" spellcheck="false" />
            <div class="scene-reg-category-results" id="scene-reg-cat-modal-results" hidden></div>
          </div>
          <div class="scene-reg-axis-body scene-reg-scrollbar" id="scene-reg-cat-modal-body"></div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-primary" id="scene-reg-cat-modal-done">Done</button>
        </div>
      </div>
    `
    document.body.appendChild(modal)
    const bodyEl = modal.querySelector('#scene-reg-cat-modal-body') as HTMLElement
    const searchInput = modal.querySelector('#scene-reg-cat-modal-search') as HTMLInputElement
    const searchResults = modal.querySelector('#scene-reg-cat-modal-results') as HTMLElement
    const selected = () => frameMap(frameIndex)

    const parentKey = (): number | 'root' =>
      navStack.length ? navStack[navStack.length - 1]!.ct_no : 'root'

    const currentAxis = () => (navStack.length ? navStack[0]! : null)

    const currentAxisLabel = () => {
      const axis = currentAxis()
      return axis ? axisTabLabel(axis) : 'Other'
    }

    const displayNode = (node: CategoryTreeNode): CategoryTreeNode => {
      if (navStack.length === 0) {
        return { ...node, labelEn: axisTabLabel(node) }
      }
      return node
    }

    const hideSearchResults = () => {
      searchResults.hidden = true
      searchResults.innerHTML = ''
    }

    const renderChipRow = (
      nodes: CategoryTreeNode[],
      opts: {
        activeCtNo?: number | null
        onClick: (node: CategoryTreeNode) => void
        selectable?: boolean
      },
    ) => {
      const wrap = document.createElement('div')
      wrap.className = 'scene-reg-axis-chips'
      for (const node of nodes) {
        const shown = displayNode(node)
        const btn = document.createElement('button')
        btn.type = 'button'
        const selectedCls = opts.selectable && selected().has(node.ct_no) ? ' is-selected' : ''
        const activeCls = opts.activeCtNo === node.ct_no ? ' is-active' : ''
        btn.className = `scene-reg-axis-chip${selectedCls}${activeCls}`
        btn.innerHTML = categoryLabelHtml(shown)
        if (isHybridOption(node) || isNavigableFolder(node)) {
          btn.classList.add('scene-reg-axis-chip--branch')
        }
        btn.onclick = () => opts.onClick(node)
        wrap.appendChild(btn)
      }
      return wrap
    }

    const renderLeafGrid = (nodes: CategoryTreeNode[]) => {
      const wrap = document.createElement('div')
      wrap.className = 'scene-reg-axis-leaf-grid'
      const axisLabel = currentAxisLabel()
      for (const node of nodes) {
        if (!node.isOption) continue
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = `scene-reg-axis-leaf${selected().has(node.ct_no) ? ' is-selected' : ''}`
        btn.innerHTML = categoryLabelHtml(node)
        btn.onclick = () => {
          toggleForFrame(frameIndex, node, axisLabel, [...pathCtNosForNav(), node.ct_no])
          renderBody()
        }
        wrap.appendChild(btn)
      }
      return wrap
    }

    const ensureParent = async () => {
      const key = parentKey()
      loadingKey = key
      renderBody()
      try {
        await loadChildren(key)
        error = ''
      } catch (err) {
        error = String(err)
      } finally {
        loadingKey = null
        renderBody()
      }
    }

    const renderBody = () => {
      const key = parentKey()
      if (loadingKey === key) {
        bodyEl.innerHTML = '<div class="scene-reg-cat-loading">Loading…</div>'
        return
      }
      if (error && !loaded.has(key)) {
        bodyEl.innerHTML = `<div class="scene-reg-cat-error">${escape(error)}</div>`
        return
      }
      bodyEl.innerHTML = ''
      if (navStack.length) {
        const crumb = document.createElement('div')
        crumb.className = 'scene-reg-axis-crumb'
        const back = document.createElement('button')
        back.type = 'button'
        back.className = 'scene-reg-axis-back'
        back.textContent = '← Back'
        back.onclick = () => {
          navStack = navStack.slice(0, -1)
          expandedHybridCtNo = null
          void ensureParent()
        }
        const path = document.createElement('span')
        path.className = 'scene-reg-axis-crumb-path'
        path.textContent = navStack
          .map((n, i) => (i === 0 ? axisTabLabel(n) : categoryDisplayName(n)))
          .join(' › ')
        crumb.append(back, path)
        bodyEl.appendChild(crumb)
      }
      const nodes = children.get(key) ?? []
      if (!nodes.length) {
        const empty = document.createElement('div')
        empty.className = 'scene-reg-cat-empty'
        empty.textContent = 'No categories'
        bodyEl.appendChild(empty)
        return
      }
      const folders = nodes.filter(isNavigableFolder)
      const hybrids = nodes.filter(isHybridOption)
      const leaves = nodes.filter(isLeafOption)
      const axisLabel = currentAxisLabel()

      if (folders.length) {
        bodyEl.appendChild(renderChipRow(folders, {
          onClick: (node) => {
            navStack = [...navStack, node]
            expandedHybridCtNo = null
            void ensureParent()
          },
        }))
      }

      if (hybrids.length) {
        bodyEl.appendChild(renderChipRow(hybrids, {
          activeCtNo: expandedHybridCtNo,
          selectable: true,
          onClick: (node) => {
            toggleForFrame(frameIndex, node, axisLabel, [...navStack.map((n) => n.ct_no), node.ct_no])
            if (expandedHybridCtNo === node.ct_no) {
              expandedHybridCtNo = null
              renderBody()
              return
            }
            expandedHybridCtNo = node.ct_no
            void (async () => {
              loadingKey = node.ct_no
              renderBody()
              try {
                await loadChildren(node.ct_no)
              } finally {
                loadingKey = null
                renderBody()
              }
            })()
          },
        }))
        if (expandedHybridCtNo != null) {
          const hybrid = hybrids.find((h) => h.ct_no === expandedHybridCtNo)
          const subHead = document.createElement('div')
          subHead.className = 'scene-reg-axis-subhead'
          subHead.textContent = hybrid
            ? `Under ${categoryDisplayName(hybrid)}`
            : 'Under selection'
          bodyEl.appendChild(subHead)
          if (loadingKey === expandedHybridCtNo) {
            const loading = document.createElement('div')
            loading.className = 'scene-reg-cat-loading'
            loading.textContent = 'Loading…'
            bodyEl.appendChild(loading)
          } else {
            const sub = children.get(expandedHybridCtNo) ?? []
            const subFolders = sub.filter(isNavigableFolder)
            const subLeaves = sub.filter((n) => n.isOption)
            if (subFolders.length) {
              bodyEl.appendChild(renderChipRow(subFolders, {
                onClick: (node) => {
                  navStack = [...navStack, node]
                  expandedHybridCtNo = null
                  void ensureParent()
                },
              }))
            }
            if (subLeaves.length) bodyEl.appendChild(renderLeafGrid(subLeaves))
            else if (!subFolders.length) {
              const empty = document.createElement('div')
              empty.className = 'scene-reg-cat-empty'
              empty.textContent = 'No positions'
              bodyEl.appendChild(empty)
            }
          }
        }
      }

      if (leaves.length) bodyEl.appendChild(renderLeafGrid(leaves))
    }

    const pathMatchesCurrentAxis = (titlePath: string) => {
      const axis = currentAxis()
      if (!axis) return true
      const path = titlePath.toLowerCase()
      const keys = [
        axisTabLabel(axis),
        categoryDisplayName(axis),
        axis.labelKo,
        axis.labelJa,
        axis.title,
      ]
        .map((s) => decodeHtmlEntities(s).trim().toLowerCase())
        .filter(Boolean)
      return keys.some((k) => path.includes(k))
    }

    const axisLabelFromSearchPath = (titlePath: string) => {
      const axis = currentAxis()
      if (axis) return axisTabLabel(axis)
      const first = titlePath.split(/[›>\/]/).map((s) => s.trim()).filter(Boolean)[0]
      if (!first) return 'Other'
      for (const a of axes) {
        const keys = [axisTabLabel(a), categoryDisplayName(a), a.labelKo, a.labelJa]
          .map((s) => decodeHtmlEntities(s).trim().toLowerCase())
          .filter(Boolean)
        if (keys.some((k) => first.toLowerCase().includes(k) || k.includes(first.toLowerCase()))) {
          return axisTabLabel(a)
        }
      }
      return first
    }

    const renderSearchResults = (nodes: CategorySearchNode[]) => {
      const filtered = nodes.filter((n) => pathMatchesCurrentAxis(n.titlePath || n.title))
      if (!filtered.length) {
        searchResults.innerHTML = '<div class="scene-reg-category-result-empty">No matches</div>'
        searchResults.hidden = false
        return
      }
      searchResults.innerHTML = filtered.map((node) => {
        const selectedCls = selected().has(node.ct_no) ? ' is-selected' : ''
        return `<button type="button" class="scene-reg-category-result${selectedCls}" data-ct-no="${node.ct_no}">
          ${categoryLabelHtml(node)}
          <span class="scene-reg-category-result-path">${escape(node.titlePath || node.title)}</span>
        </button>`
      }).join('')
      searchResults.hidden = false
      const nodeMap = new Map(filtered.map((n) => [n.ct_no, n]))
      searchResults.querySelectorAll<HTMLButtonElement>('.scene-reg-category-result').forEach((btn) => {
        btn.onclick = () => {
          const ctNo = parseInt(btn.dataset.ctNo ?? '', 10)
          const node = nodeMap.get(ctNo)
          if (!node) return
          toggleForFrame(frameIndex, {
            ct_no: node.ct_no,
            title: node.title,
            labelEn: node.labelEn,
            labelKo: node.labelKo,
            labelJa: node.labelJa,
            isOption: true,
            hasChildren: false,
          }, axisLabelFromSearchPath(node.titlePath || node.title), node.pathCtNos)
          searchInput.value = ''
          hideSearchResults()
          renderBody()
          searchInput.focus()
        }
      })
    }

    searchInput.addEventListener('input', () => {
      const term = searchInput.value.trim()
      if (searchTimer) clearTimeout(searchTimer)
      if (!term) {
        searchSeq++
        hideSearchResults()
        return
      }
      searchTimer = setTimeout(async () => {
        const mySeq = ++searchSeq
        searchResults.innerHTML = '<div class="scene-reg-category-result-empty">Searching…</div>'
        searchResults.hidden = false
        try {
          const r = await window.ipcRenderer.invoke('penijoy-search-category-scene', term) as
            CategorySearchOk | CategorySearchFail
          if (mySeq !== searchSeq) return
          if (!r.ok) {
            searchResults.innerHTML = `<div class="scene-reg-category-result-empty">${escape(r.error ?? 'Search failed')}</div>`
            return
          }
          renderSearchResults(r.nodes)
        } catch (err) {
          if (mySeq !== searchSeq) return
          searchResults.innerHTML = `<div class="scene-reg-category-result-empty">${escape(String(err))}</div>`
        }
      }, CATEGORY_SEARCH_DEBOUNCE_MS)
    })
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        hideSearchResults()
        searchInput.blur()
      }
    })

    const close = () => {
      window.removeEventListener('keydown', onEsc, true)
      modal.remove()
      onChange()
    }
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      if (!searchResults.hidden) {
        hideSearchResults()
        return
      }
      if (navStack.length) {
        navStack = navStack.slice(0, -1)
        expandedHybridCtNo = null
        void ensureParent()
        return
      }
      ev.preventDefault()
      close()
    }
    modal.querySelector('#scene-reg-cat-modal-done')!.addEventListener('click', close)
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close()
    })
    modal.addEventListener('mousedown', (e) => {
      const t = e.target as HTMLElement
      if (!t.closest('.scene-reg-category-search-wrap')) hideSearchResults()
    })
    window.addEventListener('keydown', onEsc, true)
    void (async () => {
      bodyEl.innerHTML = '<div class="scene-reg-cat-loading">Loading…</div>'
      try {
        if (focusCtNo != null && focusCtNo > 0) await navigateToFocus(focusCtNo)
        else await ensureAxes()
        await ensureParent()
      } catch (err) {
        error = String(err)
        renderBody()
      }
      searchInput.focus()
    })()
  }

  return {
    ensureAxes,
    getAxes: () => axes,
    getFrameCategories: (frameIndex) => [...frameMap(frameIndex).values()],
    toggleForFrame,
    removeFromFrame,
    removeEverywhere,
    getAllCtNos: () => {
      const set = new Set<number>()
      for (const m of byFrame.values()) {
        for (const ctNo of m.keys()) set.add(ctNo)
      }
      return [...set]
    },
    openCategoryModal,
  }
}

function renderFrameCategoryTagsHtml(cats: SelectedCategory[]): string {
  if (!cats.length) return ''
  return `<div class="scene-reg-frame-tags">${cats.map((node) => `
    <div class="scene-reg-frame-tag" data-ct-no="${node.ct_no}" title="${escape(node.axisLabel)}">
      <button type="button" class="scene-reg-frame-tag-open">
        ${categoryLabelHtml(node)}
      </button>
      <button type="button" class="scene-reg-frame-tag-remove" aria-label="Remove ${escape(categoryDisplayName(node))}">×</button>
    </div>
  `).join('')}</div>`
}


type SceneCastMember = {
  ac_no: number
  name: string
  nameJa: string
  thumbUrl: string
}

type SceneRegisterMovie = {
  mv_no: number
  mv_id: string
  thumbUrl: string
  title: string
  cast: SceneCastMember[]
  actors: SceneActorMember[]
}

type SceneRegisterFetchOk = {
  ok: true
  library: SceneRegisterLibrary
  movie: SceneRegisterMovie
}

type SceneRegisterFetchFail = {
  ok: false
  error?: string
  auth?: boolean
}

async function openSceneRegisterFlow() {
  if (!isCutLengthValid()) {
    showToast('Cut length is outside the allowed range')
    return
  }
  if (document.querySelector('.scene-register-overlay')) return

  btnRegister.disabled = true
  try {
    const r = await window.ipcRenderer.invoke('penijoy-fetch-scene-register-data', id) as
      SceneRegisterFetchOk | SceneRegisterFetchFail
    if (!r.ok) {
      showToast(r.error ?? 'Failed to load movie info')
      return
    }
    openSceneRegisterModal(r.library, r.movie)
  } catch (err) {
    showToast(String(err))
  } finally {
    btnRegister.disabled = !isCutLengthValid()
  }
}

function renderCastChipHtml(member: SceneCastMember, selected: boolean): string {
  const thumb = member.thumbUrl
    ? `<img class="scene-reg-cast-thumb" src="${escape(member.thumbUrl)}" alt="" />`
    : `<span class="scene-reg-cast-thumb scene-reg-cast-thumb--empty" aria-hidden="true"></span>`
  const sub = member.nameJa && member.nameJa !== member.name
    ? `<span class="scene-reg-cast-sub">${escape(member.nameJa)}</span>`
    : ''
  return `
    <div class="scene-reg-cast-chip${selected ? ' is-selected' : ''}" data-ac-no="${member.ac_no}">
      <button type="button" class="scene-reg-cast-body" aria-pressed="${selected ? 'true' : 'false'}">
        ${thumb}
        <span class="scene-reg-cast-text">
          <span class="scene-reg-cast-name">${escape(member.name)}</span>
          ${sub}
        </span>
      </button>
      <button type="button" class="scene-reg-cast-profile" title="Open profile" aria-label="Open ${escape(member.name)} profile">
        <svg viewBox="0 0 24 24" class="scene-reg-cast-profile-icon" aria-hidden="true">
          <path d="M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42 9.3-9.29H14V3z"/>
          <path d="M5 5h6V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6h-2v6H5V5z"/>
        </svg>
      </button>
      <button type="button" class="scene-reg-cast-toggle" aria-pressed="${selected ? 'true' : 'false'}" aria-label="Select ${escape(member.name)}">
        <span class="scene-reg-cast-check" aria-hidden="true">✓</span>
      </button>
    </div>
  `
}

function setCastChipSelected(chip: HTMLElement, selected: boolean) {
  chip.classList.toggle('is-selected', selected)
  chip.querySelector('.scene-reg-cast-body')?.setAttribute('aria-pressed', String(selected))
  chip.querySelector('.scene-reg-cast-toggle')?.setAttribute('aria-pressed', String(selected))
}

function initCastPicker(overlay: HTMLElement, cast: SceneCastMember[]) {
  const picker = overlay.querySelector('#scene-reg-cast') as HTMLElement | null
  if (!picker || !cast.length) return

  const single = cast.length === 1
  const chips = [...picker.querySelectorAll<HTMLElement>('.scene-reg-cast-chip')]

  chips.forEach((chip) => {
    const acNo = chip.dataset.acNo
    const profileBtn = chip.querySelector('.scene-reg-cast-profile') as HTMLButtonElement | null
    profileBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!acNo) return
      window.ipcRenderer.invoke(
        'penijoy-open-external',
        `${BASE_URL}/index.php?link=penijoy/actress/v/${acNo}`
      ).catch(() => {})
    })

    const toggle = () => {
      if (single) return
      setCastChipSelected(chip, !chip.classList.contains('is-selected'))
    }

    chip.querySelector('.scene-reg-cast-body')?.addEventListener('click', toggle)
    chip.querySelector('.scene-reg-cast-toggle')?.addEventListener('click', toggle)

    if (single) {
      setCastChipSelected(chip, true)
      ;(chip.querySelector('.scene-reg-cast-body') as HTMLButtonElement).disabled = true
      ;(chip.querySelector('.scene-reg-cast-toggle') as HTMLButtonElement).disabled = true
    }
  })
}

function getSelectedCastAcNos(overlay: HTMLElement): number[] {
  const picker = overlay.querySelector('#scene-reg-cast')
  if (!picker) return []
  return [...picker.querySelectorAll<HTMLElement>('.scene-reg-cast-chip.is-selected')]
    .map((el) => parseInt(el.dataset.acNo ?? '', 10))
    .filter((n) => Number.isFinite(n))
}

function renderActorPickerChipHtml(member: SceneActorMember, selected: boolean): string {
  const thumb = member.thumbUrl
    ? `<img class="scene-reg-cast-thumb" src="${escape(member.thumbUrl)}" alt="" />`
    : `<span class="scene-reg-cast-thumb scene-reg-cast-thumb--empty" aria-hidden="true"></span>`
  const sub = member.nameJa && member.nameJa !== member.name
    ? `<span class="scene-reg-cast-sub">${escape(member.nameJa)}</span>`
    : ''
  return `
    <div class="scene-reg-cast-chip scene-reg-actor-picker-chip${selected ? ' is-selected' : ''}" data-ak-no="${member.ak_no}">
      <button type="button" class="scene-reg-cast-body" aria-pressed="${selected ? 'true' : 'false'}">
        ${thumb}
        <span class="scene-reg-cast-text">
          <span class="scene-reg-cast-name">${escape(member.name)}</span>
          ${sub}
        </span>
      </button>
      <button type="button" class="scene-reg-cast-profile" title="Open profile" aria-label="Open ${escape(member.name)} profile">
        <svg viewBox="0 0 24 24" class="scene-reg-cast-profile-icon" aria-hidden="true">
          <path d="M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42 9.3-9.29H14V3z"/>
          <path d="M5 5h6V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6h-2v6H5V5z"/>
        </svg>
      </button>
      <button type="button" class="scene-reg-cast-toggle" aria-pressed="${selected ? 'true' : 'false'}" aria-label="Select ${escape(member.name)}">
        <span class="scene-reg-cast-check" aria-hidden="true">✓</span>
      </button>
    </div>
  `
}

function setActorChipSelected(chip: HTMLElement, selected: boolean) {
  chip.classList.toggle('is-selected', selected)
  chip.querySelector('.scene-reg-cast-body')?.setAttribute('aria-pressed', String(selected))
  chip.querySelector('.scene-reg-cast-toggle')?.setAttribute('aria-pressed', String(selected))
}

function initActorPicker(overlay: HTMLElement, actors: SceneActorMember[]) {
  const picker = overlay.querySelector('#scene-reg-actor-picker') as HTMLElement | null
  if (!picker || !actors.length) return

  const chips = [...picker.querySelectorAll<HTMLElement>('.scene-reg-actor-picker-chip')]

  chips.forEach((chip) => {
    const akNo = chip.dataset.akNo
    const profileBtn = chip.querySelector('.scene-reg-cast-profile') as HTMLButtonElement | null
    profileBtn?.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!akNo) return
      window.ipcRenderer.invoke(
        'penijoy-open-external',
        `${BASE_URL}/index.php?link=penijoy/actor/v/${akNo}`
      ).catch(() => {})
    })

    // Even a single actor stays a toggle and is never auto-selected.
    const toggle = () => {
      setActorChipSelected(chip, !chip.classList.contains('is-selected'))
    }

    chip.querySelector('.scene-reg-cast-body')?.addEventListener('click', toggle)
    chip.querySelector('.scene-reg-cast-toggle')?.addEventListener('click', toggle)
  })
}

function renderActorSelectedChipHtml(member: SceneActorMember): string {
  const thumb = member.thumbUrl
    ? `<img class="scene-reg-cast-thumb" src="${escape(member.thumbUrl)}" alt="" />`
    : `<span class="scene-reg-cast-thumb scene-reg-cast-thumb--empty" aria-hidden="true"></span>`
  const sub = member.nameJa && member.nameJa !== member.name
    ? `<span class="scene-reg-cast-sub">${escape(member.nameJa)}</span>`
    : ''
  return `
    <div class="scene-reg-cast-chip scene-reg-actor-chip is-selected" data-ak-no="${member.ak_no}">
      <button type="button" class="scene-reg-cast-body" aria-pressed="true">
        ${thumb}
        <span class="scene-reg-cast-text">
          <span class="scene-reg-cast-name">${escape(member.name)}</span>
          ${sub}
        </span>
      </button>
      <button type="button" class="scene-reg-cast-toggle" aria-pressed="true" aria-label="Select ${escape(member.name)}">
        <span class="scene-reg-cast-check" aria-hidden="true">✓</span>
      </button>
      <button type="button" class="scene-reg-cast-profile scene-reg-actor-profile" title="Open profile" aria-label="Open ${escape(member.name)} profile">
        <svg viewBox="0 0 24 24" class="scene-reg-cast-profile-icon" aria-hidden="true">
          <path d="M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42 9.3-9.29H14V3z"/>
          <path d="M5 5h6V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6h-2v6H5V5z"/>
        </svg>
      </button>
      <button type="button" class="scene-reg-actor-remove" title="Remove" aria-label="Remove ${escape(member.name)}">×</button>
    </div>
  `
}

function renderActorResultRowHtml(member: SceneActorMember): string {
  const thumb = member.thumbUrl
    ? `<img class="scene-reg-actor-result-thumb" src="${escape(member.thumbUrl)}" alt="" />`
    : `<span class="scene-reg-actor-result-thumb scene-reg-actor-result-thumb--empty" aria-hidden="true"></span>`
  const sub = member.nameJa && member.nameJa !== member.name
    ? `<span class="scene-reg-actor-result-sub">${escape(member.nameJa)}</span>`
    : ''
  return `
    <button type="button" class="scene-reg-actor-result" data-ak-no="${member.ak_no}">
      ${thumb}
      <span class="scene-reg-actor-result-text">
        <span class="scene-reg-actor-result-name">${escape(member.name)}</span>
        ${sub}
      </span>
    </button>
  `
}

function initActorSearch(overlay: HTMLElement, _movieActors: SceneActorMember[]) {
  const searchInput = overlay.querySelector('#scene-reg-actor-search') as HTMLInputElement
  const resultsEl = overlay.querySelector('#scene-reg-actor-results') as HTMLDivElement
  const selectedEl = overlay.querySelector('#scene-reg-actor-selected') as HTMLDivElement
  if (!searchInput || !resultsEl || !selectedEl) return

  const selected = new Map<number, SceneActorMember>()
  const deselected = new Set<number>()
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let searchSeq = 0

  const renderSelected = () => {
    if (selected.size === 0) {
      selectedEl.innerHTML = ''
      selectedEl.hidden = true
      return
    }
    selectedEl.hidden = false
    selectedEl.innerHTML = [...selected.values()].map(renderActorSelectedChipHtml).join('')
    selectedEl.querySelectorAll<HTMLElement>('.scene-reg-actor-chip').forEach((chip) => {
      const akNo = parseInt(chip.dataset.akNo ?? '', 10)
      if (Number.isFinite(akNo) && deselected.has(akNo)) setActorChipSelected(chip, false)
    })
    bindSelectedActorActions()
  }

  const bindSelectedActorActions = () => {
    selectedEl.querySelectorAll<HTMLElement>('.scene-reg-actor-chip').forEach((chip) => {
      const akNo = parseInt(chip.dataset.akNo ?? '', 10)
      const toggle = () => {
        const next = !chip.classList.contains('is-selected')
        setActorChipSelected(chip, next)
        if (Number.isFinite(akNo)) {
          if (next) deselected.delete(akNo)
          else deselected.add(akNo)
        }
      }
      chip.querySelector('.scene-reg-cast-body')?.addEventListener('click', toggle)
      chip.querySelector('.scene-reg-cast-toggle')?.addEventListener('click', toggle)
    })
    selectedEl.querySelectorAll<HTMLButtonElement>('.scene-reg-actor-profile').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation()
        const chip = btn.closest('.scene-reg-actor-chip') as HTMLElement | null
        const akNo = chip?.dataset.akNo
        if (!akNo) return
        window.ipcRenderer.invoke(
          'penijoy-open-external',
          `${BASE_URL}/index.php?link=penijoy/actor/v/${akNo}`
        ).catch(() => {})
      }
    })
    selectedEl.querySelectorAll<HTMLButtonElement>('.scene-reg-actor-remove').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation()
        const chip = btn.closest('.scene-reg-actor-chip') as HTMLElement | null
        const akNo = parseInt(chip?.dataset.akNo ?? '', 10)
        if (!Number.isFinite(akNo)) return
        selected.delete(akNo)
        deselected.delete(akNo)
        renderSelected()
      }
    })
  }

  const hideResults = () => {
    resultsEl.hidden = true
    resultsEl.innerHTML = ''
  }

  const showResults = (actors: SceneActorMember[], emptyLabel: string) => {
    if (!actors.length) {
      resultsEl.innerHTML = `<div class="scene-reg-actor-results-empty">${escape(emptyLabel)}</div>`
      resultsEl.hidden = false
      return
    }
    resultsEl.innerHTML = actors.map(renderActorResultRowHtml).join('')
    resultsEl.hidden = false
    resultsEl.querySelectorAll<HTMLButtonElement>('.scene-reg-actor-result').forEach((btn) => {
      btn.addEventListener('click', () => {
        const akNo = parseInt(btn.dataset.akNo ?? '', 10)
        if (!Number.isFinite(akNo)) return
        const actor = actors.find((a) => a.ak_no === akNo)
        if (!actor) return
        selected.set(akNo, actor)
        renderSelected()
        searchInput.value = ''
        hideResults()
        searchInput.focus()
      })
    })
  }

  const runSearch = async (query: string) => {
    const seq = ++searchSeq
    resultsEl.innerHTML = `<div class="scene-reg-actor-results-empty">Searching…</div>`
    resultsEl.hidden = false

    const r = await window.ipcRenderer.invoke('penijoy-search-actors', query) as
      SceneActorSearchOk | SceneActorSearchFail
    if (seq !== searchSeq) return
    if (!r.ok) {
      resultsEl.innerHTML = `<div class="scene-reg-actor-results-empty scene-reg-actor-results-empty--error">${escape(r.error ?? 'Search failed')}</div>`
      resultsEl.hidden = false
      return
    }

    const available = r.actors.filter((a) => !selected.has(a.ak_no))
    const label = query.trim()
      ? 'No matching performers'
      : 'No performers found'
    showResults(available, label)
  }

  const scheduleSearch = (query: string) => {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => { void runSearch(query) }, ACTOR_SEARCH_DEBOUNCE_MS)
  }

  searchInput.addEventListener('input', () => {
    scheduleSearch(searchInput.value)
  })

  searchInput.addEventListener('focus', () => {
    scheduleSearch(searchInput.value)
  })

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideResults()
      searchInput.blur()
    }
  })

  overlay.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (!target.closest('.scene-reg-actor-search-wrap')) hideResults()
  })

  renderSelected()
}

function initCoStarSection(overlay: HTMLElement, movieActors: SceneActorMember[]) {
  initActorPicker(overlay, movieActors)
  initActorSearch(overlay, movieActors)
}

function getSelectedActorAkNos(overlay: HTMLElement): number[] {
  const fromPicker = [...overlay.querySelectorAll<HTMLElement>('#scene-reg-actor-picker .scene-reg-actor-picker-chip.is-selected')]
    .map((el) => parseInt(el.dataset.akNo ?? '', 10))
  const fromSearch = [...overlay.querySelectorAll<HTMLElement>('#scene-reg-actor-selected .scene-reg-actor-chip.is-selected')]
    .map((el) => parseInt(el.dataset.akNo ?? '', 10))
  return [...new Set([...fromPicker, ...fromSearch])].filter((n) => Number.isFinite(n))
}

function openSceneRegisterModal(library: SceneRegisterLibrary, movie: SceneRegisterMovie) {
  if (document.querySelector('.scene-register-overlay')) return

  const cast = movie.cast ?? []
  const movieActors = movie.actors ?? []
  const singleCast = cast.length === 1
  const castSectionHtml = cast.length > 0 ? `
        <div class="scene-reg-cast-section" id="scene-reg-cast-section">
          <div class="scene-reg-field-label-row">
            <label class="scene-reg-field-label" for="scene-reg-cast">Actress</label>
            <span class="scene-reg-field-hint">${singleCast ? 'Auto-selected · only performer in this title' : 'Optional · who appears in this clip'}</span>
          </div>
          <div class="scene-reg-cast-picker${singleCast ? ' scene-reg-cast-picker--single' : ''}" id="scene-reg-cast" role="listbox" aria-multiselectable="${singleCast ? 'false' : 'true'}">
            ${cast.map((m) => renderCastChipHtml(m, singleCast)).join('')}
          </div>
        </div>
  ` : ''

  const actorPickerHtml = movieActors.length > 0 ? `
          <div class="scene-reg-cast-picker scene-reg-actor-picker" id="scene-reg-actor-picker" role="listbox" aria-multiselectable="true">
            ${movieActors.map((m) => renderActorPickerChipHtml(m, false)).join('')}
          </div>
  ` : ''

  const actorSearchLabel = 'Actor'
  const actorHint = movieActors.length > 0
    ? 'Optional · pick from title or search to add'
    : 'Optional · search male performers'

  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay scene-register-overlay'
  overlay.innerHTML = `
    <div class="modal-dialog scene-register-dialog">
      <div class="modal-header">
        <h2>Register scene</h2>
      </div>
      <div class="scene-register-layout">
        <aside class="scene-reg-frame-sidebar" aria-label="AI analysis frames">
          <div class="scene-reg-tree-sidebar-head">Analysis frames</div>
          <div class="scene-reg-analysis-frames scene-reg-scrollbar" id="scene-reg-analysis-frames">
            <div class="scene-reg-analysis-state">Extracting frames…</div>
          </div>
        </aside>
        <div class="scene-reg-main-panel scene-reg-scrollbar">
        <div class="scene-reg-movie">
          <div class="scene-reg-thumb-wrap">
            <img class="scene-reg-thumb" id="scene-reg-thumb" alt="" />
          </div>
          <div class="scene-reg-movie-meta">
            <div class="scene-reg-mv-id">${escape(movie.mv_id)}</div>
            ${movie.title ? `<div class="scene-reg-mv-title">${escape(movie.title)}</div>` : ''}
            <div class="scene-reg-mv-no">mv_no: ${movie.mv_no}</div>
            <div class="scene-reg-file" title="${escape(library.file_name)}">${escape(library.file_name)}</div>
          </div>
        </div>

        <div class="scene-reg-section-label">Selection preview</div>
        <div class="scene-reg-previews">
          <div class="scene-reg-previews-ends">
            <div class="scene-reg-preview">
              <span class="scene-reg-preview-label">Start</span>
              <video id="scene-reg-vid-start" class="scene-reg-preview-video" preload="metadata" muted playsinline></video>
              <img id="scene-reg-still-start" class="scene-reg-still" alt="" hidden>
              <span class="scene-reg-preview-time" id="scene-reg-time-start">${fmt(cutStart)}</span>
            </div>
            <div class="scene-reg-preview">
              <span class="scene-reg-preview-label">End</span>
              <video id="scene-reg-vid-end" class="scene-reg-preview-video" preload="metadata" muted playsinline></video>
              <img id="scene-reg-still-end" class="scene-reg-still" alt="" hidden>
              <span class="scene-reg-preview-time" id="scene-reg-time-end">${fmt(cutEnd)}</span>
            </div>
          </div>
          <div class="scene-reg-preview scene-reg-preview--playhead">
            <span class="scene-reg-preview-label">Playhead</span>
            <video id="scene-reg-vid-playhead" class="scene-reg-preview-video" preload="metadata" muted playsinline></video>
            <img id="scene-reg-still-playhead" class="scene-reg-still" alt="" hidden>
            <button type="button" class="scene-reg-playhead-toggle" id="scene-reg-playhead-toggle" aria-label="Play">▶</button>
            <span class="scene-reg-preview-time" id="scene-reg-time-playhead">${fmt(cutStart)}</span>
          </div>
        </div>

        <div class="scene-reg-selection-timeline-wrap">
          <div class="scene-reg-selection-timeline-head">
            <span>Selection timeline</span>
          </div>
          <div class="scene-reg-selection-ruler" aria-hidden="true">
            <span>${fmt(cutStart)}</span>
            <span>${fmt(cutEnd)}</span>
          </div>
          <div
            class="scene-reg-selection-timeline"
            id="scene-reg-selection-timeline"
            role="slider"
            tabindex="0"
            aria-label="Selection playhead"
            aria-valuemin="${cutStart}"
            aria-valuemax="${cutEnd}"
            aria-valuenow="${cutStart}"
            aria-valuetext="${fmt(cutStart)}"
          >
            <div class="scene-reg-selection-track"></div>
            <div class="scene-reg-selection-playhead" id="scene-reg-selection-playhead"></div>
          </div>
        </div>

        <div class="scene-reg-times">
          <div class="scene-reg-time-row">
            <span class="scene-reg-time-key">Start</span>
            <span class="scene-reg-time-val">${fmt(cutStart)}</span>
          </div>
          <div class="scene-reg-time-row">
            <span class="scene-reg-time-key">End</span>
            <span class="scene-reg-time-val">${fmt(cutEnd)}</span>
          </div>
          <div class="scene-reg-time-row scene-reg-time-row--duration">
            <span class="scene-reg-time-key">Duration</span>
            <span class="scene-reg-time-val">${fmtCutDuration(cutEnd - cutStart)} (${(cutEnd - cutStart).toFixed(3)}s)</span>
          </div>
        </div>

        ${castSectionHtml}

        <div class="scene-reg-actor-section">
          <div class="scene-reg-field-label-row">
            <label class="scene-reg-field-label" for="scene-reg-actor-search">${actorSearchLabel}</label>
            <span class="scene-reg-field-hint">${actorHint}</span>
          </div>
          <div class="scene-reg-actor-search-wrap">
            <input type="text" id="scene-reg-actor-search" class="scene-reg-actor-search" placeholder="Search by name…" autocomplete="off" spellcheck="false" />
            <div class="scene-reg-actor-results" id="scene-reg-actor-results" hidden></div>
          </div>
          <div class="scene-reg-actor-chips" id="scene-reg-actor-chips">
            ${actorPickerHtml}
            <div class="scene-reg-actor-selected" id="scene-reg-actor-selected" hidden></div>
          </div>
        </div>

        <div class="scene-reg-category-tags-section">
          <div class="scene-reg-section-label">Selected categories</div>
          <div id="scene-reg-category-tags" class="scene-reg-category-tags">
            <span class="scene-reg-category-tags-empty">No categories selected</span>
          </div>
        </div>

        <label class="scene-reg-field-label" for="scene-reg-description">Description</label>
        <textarea id="scene-reg-description" class="scene-reg-description" rows="4" placeholder="Scene note (optional)"></textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn-secondary" id="scene-reg-cancel">Cancel</button>
        <button type="button" class="btn-primary" id="scene-reg-submit">Register</button>
      </div>
    </div>
  `

  document.body.appendChild(overlay)

  const thumbEl = overlay.querySelector('#scene-reg-thumb') as HTMLImageElement
  if (movie.thumbUrl) {
    thumbEl.src = movie.thumbUrl
    thumbEl.alt = movie.mv_id
  } else {
    thumbEl.style.display = 'none'
  }

  const vidRegStart = overlay.querySelector('#scene-reg-vid-start') as HTMLVideoElement
  const vidRegPlayhead = overlay.querySelector('#scene-reg-vid-playhead') as HTMLVideoElement
  const vidRegEnd = overlay.querySelector('#scene-reg-vid-end') as HTMLVideoElement
  const playheadTimeEl = overlay.querySelector('#scene-reg-time-playhead') as HTMLElement
  const playheadToggleBtn = overlay.querySelector('#scene-reg-playhead-toggle') as HTMLButtonElement
  const selectionTimeline = overlay.querySelector('#scene-reg-selection-timeline') as HTMLElement
  const selectionPlayhead = overlay.querySelector('#scene-reg-selection-playhead') as HTMLElement
  const analysisFramesEl = overlay.querySelector('#scene-reg-analysis-frames') as HTMLElement
  const categoryTagsEl = overlay.querySelector('#scene-reg-category-tags') as HTMLElement
  const selectionStart = cutStart
  const selectionEnd = cutEnd
  type AnalysisFrame = {
    timeSec: number
    dataUrl: string
    reasons?: string[]
    manual?: boolean
    status?: 'Ready' | 'Pending'
  }
  let analysisFrames: AnalysisFrame[] = []
  let loadingAnalysisFrames = false
  /** Locked from the first extracted frame so grid cells share one thumbnail aspect. */
  let lockedFrameAspect: string | null = null
  let playheadTime = selectionStart
  let timelineDragging = false
  let modalDisposed = false
  let categoryCtrl: CategoryController | null = null
  const thumbnailJobId = `thumb-${library.id}-${Date.now()}`
  let submitting = false

  const syncMainCategoryTags = () => {
    if (!categoryTagsEl || !categoryCtrl) return
    const byCt = new Map<number, SelectedCategory>()
    for (let i = 0; i < analysisFrames.length; i++) {
      for (const cat of categoryCtrl.getFrameCategories(i)) {
        if (!byCt.has(cat.ct_no)) byCt.set(cat.ct_no, cat)
      }
    }
    if (!byCt.size) {
      categoryTagsEl.innerHTML = '<span class="scene-reg-category-tags-empty">No categories selected</span>'
      return
    }
    const groups = new Map<string, SelectedCategory[]>()
    for (const node of byCt.values()) {
      const key = node.axisLabel || 'Other'
      const list = groups.get(key) ?? []
      list.push(node)
      groups.set(key, list)
    }
    categoryTagsEl.innerHTML = [...groups.entries()].map(([axis, nodes]) => `
      <div class="scene-reg-category-tag-group">
        <div class="scene-reg-category-tag-group-label">${escape(axis)}</div>
        <div class="scene-reg-category-tag-group-items">
          ${nodes.map((node) => `
            <span class="scene-reg-category-tag" data-ct-no="${node.ct_no}">
              ${categoryLabelHtml(node)}
              <button type="button" class="scene-reg-category-tag-remove" aria-label="Remove">×</button>
            </span>
          `).join('')}
        </div>
      </div>
    `).join('')
    categoryTagsEl.querySelectorAll<HTMLButtonElement>('.scene-reg-category-tag-remove').forEach((btn) => {
      btn.onclick = () => {
        const tag = btn.closest('.scene-reg-category-tag') as HTMLElement | null
        const ctNo = parseInt(tag?.dataset.ctNo ?? '', 10)
        if (!Number.isFinite(ctNo) || !categoryCtrl) return
        categoryCtrl.removeEverywhere(ctNo)
      }
    })
  }
  const regTokens = { start: { n: 0 }, playhead: { n: 0 }, end: { n: 0 } }
  const regStillEl = (video: HTMLVideoElement) => {
    if (video === vidRegStart) return document.getElementById('scene-reg-still-start') as HTMLImageElement
    if (video === vidRegEnd) return document.getElementById('scene-reg-still-end') as HTMLImageElement
    return document.getElementById('scene-reg-still-playhead') as HTMLImageElement
  }
  const seekPreview = (video: HTMLVideoElement, t: number) => {
    const clamped = clamp(t, 0, Math.max(0, duration - FRAME))
    if (usingMpv) {
      const img = regStillEl(video)
      const token = video === vidRegStart ? regTokens.start : video === vidRegEnd ? regTokens.end : regTokens.playhead
      if (img) void paintStill(img, clamped, token)
      return
    }
    const run = () => {
      if (video.readyState >= 1) video.currentTime = clamped
    }
    if (video.readyState >= 1) run()
    else video.addEventListener('loadedmetadata', run, { once: true })
  }
  if (usingMpv) {
    mediaPause()
    vidRegStart.hidden = true
    vidRegPlayhead.hidden = true
    vidRegEnd.hidden = true
  } else {
    vidRegStart.src = mediaSrc
    vidRegPlayhead.src = mediaSrc
    vidRegEnd.src = mediaSrc
  }
  vidRegPlayhead.muted = true
  vidRegPlayhead.defaultMuted = true
  vidRegPlayhead.volume = 0
  seekPreview(vidRegStart, cutStart)
  seekPreview(vidRegPlayhead, playheadTime)
  seekPreview(vidRegEnd, cutEnd)
  vidRegStart.addEventListener('loadedmetadata', () => { vidRegStart.pause() })
  vidRegPlayhead.addEventListener('loadedmetadata', () => {
    vidRegPlayhead.muted = true
    vidRegPlayhead.pause()
  })
  vidRegEnd.addEventListener('loadedmetadata', () => { vidRegEnd.pause() })

  const updatePlayheadToggleUi = () => {
    const playing = usingMpv ? regPreviewOn : (!vidRegPlayhead.paused && !vidRegPlayhead.ended)
    playheadToggleBtn.textContent = playing ? '⏹' : '▶'
    playheadToggleBtn.setAttribute('aria-label', playing ? 'Stop' : 'Play')
    playheadToggleBtn.classList.toggle('is-playing', playing)
  }

  const syncSelectionPlayheadUi = (time: number) => {
    playheadTime = clamp(time, selectionStart, selectionEnd)
    const selectionLength = selectionEnd - selectionStart
    const position = selectionLength > 0 ? ((playheadTime - selectionStart) / selectionLength) * 100 : 0
    selectionPlayhead.style.left = `${position}%`
    playheadTimeEl.textContent = fmt(playheadTime)
    selectionTimeline.setAttribute('aria-valuenow', String(playheadTime))
    selectionTimeline.setAttribute('aria-valuetext', fmt(playheadTime))
  }

  const syncSelectionPlayhead = (time: number) => {
    if (usingMpv && regPreviewOn) {
      regPreviewOn = false
      window.ipcRenderer.send('penijoy-mpv-preview-stop')
    } else {
      vidRegPlayhead.pause()
    }
    syncSelectionPlayheadUi(time)
    seekPreview(vidRegPlayhead, playheadTime)
    updatePlayheadToggleUi()
  }

  const playPlayheadVideo = async () => {
    if (usingMpv) {
      const box = vidRegPlayhead.closest('.scene-reg-preview') as HTMLElement | null
      const rect = (box ?? vidRegPlayhead).getBoundingClientRect()
      if (playheadTime >= selectionEnd - 0.05) syncSelectionPlayheadUi(selectionStart)
      const opened = await window.ipcRenderer.invoke('penijoy-mpv-preview-open', {
        bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        time: playheadTime,
      }) as { ok?: boolean; error?: string }
      if (!opened?.ok) {
        showToast(opened?.error ?? 'Could not play the selection')
        return
      }
      regPreviewOn = true
      window.ipcRenderer.send('penijoy-mpv-preview-visible', { visible: true })
      updatePlayheadToggleUi()
      return
    }
    vidRegPlayhead.muted = true
    vidRegPlayhead.volume = 0
    if (playheadTime >= selectionEnd - 0.05) {
      syncSelectionPlayheadUi(selectionStart)
      seekPreview(vidRegPlayhead, playheadTime)
    }
    const start = () => {
      vidRegPlayhead.muted = true
      void vidRegPlayhead.play().finally(updatePlayheadToggleUi)
    }
    if (vidRegPlayhead.readyState >= 1 && Math.abs(vidRegPlayhead.currentTime - playheadTime) > 0.05) {
      const onSeeked = () => {
        vidRegPlayhead.removeEventListener('seeked', onSeeked)
        start()
      }
      vidRegPlayhead.addEventListener('seeked', onSeeked)
      vidRegPlayhead.currentTime = clamp(playheadTime, 0, Math.max(0, duration - FRAME))
      return
    }
    start()
  }

  const playFromSelectionTime = (time: number) => {
    syncSelectionPlayheadUi(time)
    seekPreview(vidRegPlayhead, playheadTime)
    void playPlayheadVideo()
  }

  const seekSelectionFromPointer = (clientX: number) => {
    const rect = selectionTimeline.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
    syncSelectionPlayhead(selectionStart + ratio * (selectionEnd - selectionStart))
  }

  const onTimelinePointerMove = (e: PointerEvent) => {
    if (!timelineDragging) return
    seekSelectionFromPointer(e.clientX)
  }

  const onTimelinePointerUp = () => {
    timelineDragging = false
    selectionTimeline.classList.remove('is-dragging')
  }

  selectionTimeline.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    timelineDragging = true
    selectionTimeline.classList.add('is-dragging')
    selectionTimeline.focus()
    seekSelectionFromPointer(e.clientX)
  })
  selectionTimeline.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    if (e.key === 'Home') syncSelectionPlayhead(selectionStart)
    else if (e.key === 'End') syncSelectionPlayhead(selectionEnd)
    else syncSelectionPlayhead(playheadTime + (e.key === 'ArrowLeft' ? -0.1 : 0.1))
  })
  playheadToggleBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (usingMpv ? regPreviewOn : !vidRegPlayhead.paused) {
      if (usingMpv) {
        regPreviewOn = false
        window.ipcRenderer.send('penijoy-mpv-preview-stop')
        const img = regStillEl(vidRegPlayhead)
        if (img) void paintStill(img, playheadTime, regTokens.playhead)
      } else {
        vidRegPlayhead.pause()
      }
      updatePlayheadToggleUi()
      return
    }
    void playPlayheadVideo()
  })
  vidRegPlayhead.addEventListener('timeupdate', () => {
    if (vidRegPlayhead.paused) return
    const t = vidRegPlayhead.currentTime
    if (t >= selectionEnd - 0.02) {
      vidRegPlayhead.pause()
      syncSelectionPlayheadUi(selectionEnd)
      seekPreview(vidRegPlayhead, selectionEnd)
      updatePlayheadToggleUi()
      return
    }
    syncSelectionPlayheadUi(t)
  })
  vidRegPlayhead.addEventListener('play', updatePlayheadToggleUi)
  vidRegPlayhead.addEventListener('pause', updatePlayheadToggleUi)
  vidRegPlayhead.addEventListener('ended', () => {
    syncSelectionPlayheadUi(selectionEnd)
    updatePlayheadToggleUi()
  })
  regPreviewHandler = (time) => {
    if (!regPreviewOn || modalDisposed) return
    if (time >= selectionEnd - 0.05) {
      regPreviewOn = false
      window.ipcRenderer.send('penijoy-mpv-preview-stop')
      syncSelectionPlayheadUi(selectionEnd)
      const img = regStillEl(vidRegPlayhead)
      if (img) void paintStill(img, selectionEnd, regTokens.playhead)
      updatePlayheadToggleUi()
      return
    }
    syncSelectionPlayheadUi(time)
  }
  window.addEventListener('pointermove', onTimelinePointerMove)
  window.addEventListener('pointerup', onTimelinePointerUp)
  window.addEventListener('pointercancel', onTimelinePointerUp)
  syncSelectionPlayhead(selectionStart)
  updatePlayheadToggleUi()

  const syncAnalysisFrameRowHeights = () => {
    const cards = [...analysisFramesEl.querySelectorAll<HTMLElement>('.scene-reg-analysis-frame')]
    for (const card of cards) card.style.minHeight = ''
    for (let i = 0; i < cards.length; i += 4) {
      const row = cards.slice(i, i + 4)
      let maxHeight = 0
      for (const card of row) {
        maxHeight = Math.max(maxHeight, card.scrollHeight)
      }
      for (const card of row) {
        card.style.minHeight = `${maxHeight}px`
      }
    }
  }

  const lockFrameAspectFromImg = (img: HTMLImageElement) => {
    if (lockedFrameAspect || modalDisposed) return
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (!(w > 0 && h > 0)) return
    lockedFrameAspect = `${w} / ${h}`
    analysisFramesEl.style.setProperty('--scene-frame-aspect', lockedFrameAspect)
    requestAnimationFrame(() => {
      if (!modalDisposed) syncAnalysisFrameRowHeights()
    })
  }

  const renderAnalysisFrames = (state?: string, isError = false) => {
    if (state) {
      analysisFramesEl.innerHTML = `<div class="scene-reg-analysis-state${isError ? ' scene-reg-analysis-state--error' : ''}">${escape(state)}</div>`
      syncMainCategoryTags()
      return
    }
    const visibleFrames = analysisFrames.filter((frame) => frame && frame.dataUrl)
    if (!visibleFrames.length) {
      analysisFramesEl.innerHTML = `<div class="scene-reg-analysis-state">${loadingAnalysisFrames ? 'Extracting frames…' : 'No analysis frames yet.'}</div>`
      syncMainCategoryTags()
      return
    }
    analysisFramesEl.innerHTML = analysisFrames.map((frame, index) => {
      if (!frame?.dataUrl) {
        return `<div class="scene-reg-analysis-frame" data-frame-index="${index}" data-status="Pending">
          <div class="scene-reg-frame-image scene-reg-frame-image--pending" aria-hidden="true">
            <span>Capturing…</span>
            <span class="scene-reg-frame-index">${index + 1}</span>
          </div>
          <div class="scene-reg-analysis-frame-meta">
            <span>—</span>
            <span class="scene-reg-analysis-status">Pending</span>
          </div>
        </div>`
      }
      const status = frame.status ?? 'Ready'
      const frameCats = categoryCtrl?.getFrameCategories(index) ?? []
      return `
      <div class="scene-reg-analysis-frame${frame.manual ? ' is-manual' : ''}" data-frame-index="${index}" data-status="${escape(status)}">
        <button type="button" class="scene-reg-frame-image" data-frame-index="${index}" aria-label="Play frame ${index + 1} at ${escape(fmt(frame.timeSec))}">
          <img src="${escape(frame.dataUrl)}" alt="Analysis frame ${index + 1} at ${escape(fmt(frame.timeSec))}" />
          <span class="scene-reg-frame-index" aria-hidden="true">${index + 1}</span>
          <span class="scene-reg-frame-play" aria-hidden="true">▶</span>
        </button>
        <div class="scene-reg-analysis-frame-meta">
          <span>${escape(fmt(frame.timeSec))}</span>
          <span class="scene-reg-analysis-status">${escape(status)}</span>
        </div>
        <div class="scene-reg-frame-actions">
          <button type="button" class="scene-reg-add-category" data-frame-index="${index}">ADD CATEGORY</button>
        </div>
        ${renderFrameCategoryTagsHtml(frameCats)}
      </div>
    `
    }).join('')
    analysisFramesEl.querySelectorAll<HTMLButtonElement>('.scene-reg-frame-image').forEach((btn) => {
      if (btn.classList.contains('scene-reg-frame-image--pending')) return
      btn.onclick = () => {
        const index = parseInt(btn.dataset.frameIndex ?? '', 10)
        const frame = analysisFrames[index]
        if (!frame) return
        playFromSelectionTime(frame.timeSec)
      }
    })
    analysisFramesEl.querySelectorAll<HTMLImageElement>('.scene-reg-frame-image img').forEach((img) => {
      if (img.complete && img.naturalWidth > 0) lockFrameAspectFromImg(img)
      else img.addEventListener('load', () => lockFrameAspectFromImg(img), { once: true })
    })
    analysisFramesEl.querySelectorAll<HTMLButtonElement>('.scene-reg-add-category').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation()
        const frameIndex = parseInt(btn.dataset.frameIndex ?? '', 10)
        if (!Number.isFinite(frameIndex) || !categoryCtrl) return
        analysisFrames[frameIndex]!.manual = true
        categoryCtrl.openCategoryModal(frameIndex)
      }
    })
    analysisFramesEl.querySelectorAll<HTMLButtonElement>('.scene-reg-frame-tag-open').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation()
        const tag = btn.closest('.scene-reg-frame-tag') as HTMLElement | null
        const frameEl = btn.closest('.scene-reg-analysis-frame') as HTMLElement | null
        const frameIndex = parseInt(frameEl?.dataset.frameIndex ?? '', 10)
        const ctNo = parseInt(tag?.dataset.ctNo ?? '', 10)
        if (!Number.isFinite(frameIndex) || !Number.isFinite(ctNo) || !categoryCtrl) return
        categoryCtrl.openCategoryModal(frameIndex, ctNo)
      }
    })
    analysisFramesEl.querySelectorAll<HTMLButtonElement>('.scene-reg-frame-tag-remove').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation()
        const tag = btn.closest('.scene-reg-frame-tag') as HTMLElement | null
        const frameEl = btn.closest('.scene-reg-analysis-frame') as HTMLElement | null
        const frameIndex = parseInt(frameEl?.dataset.frameIndex ?? '', 10)
        const ctNo = parseInt(tag?.dataset.ctNo ?? '', 10)
        if (!Number.isFinite(frameIndex) || !Number.isFinite(ctNo) || !categoryCtrl) return
        categoryCtrl.removeFromFrame(frameIndex, ctNo)
      }
    })

    syncAnalysisFrameRowHeights()
    syncMainCategoryTags()
  }

  const onSceneAiProgress = (
    _event: unknown,
    progress: {
      jobId?: string
      phase?: 'thumbnail'
      index?: number
      total?: number
      frame?: { timeSec: number; dataUrl: string; reasons?: string[] }
      timeSec?: number
      dataUrl?: string
      reasons?: string[]
    },
  ) => {
    if (modalDisposed || progress.jobId !== thumbnailJobId) return
    if (progress.phase !== 'thumbnail') return
    const index = Number(progress.index)
    if (!Number.isInteger(index) || index < 0) return
    const framePayload = progress.frame ?? (
      typeof progress.dataUrl === 'string' && progress.dataUrl
        ? {
            timeSec: Number(progress.timeSec),
            dataUrl: progress.dataUrl,
            reasons: Array.isArray(progress.reasons) ? progress.reasons : undefined,
          }
        : null
    )
    if (!framePayload?.dataUrl) return
    const total = Number(progress.total)
    if (Number.isInteger(total) && total > 0 && analysisFrames.length < total) {
      analysisFrames = Array.from({ length: total }, (_, i) => analysisFrames[i] ?? {
        timeSec: 0,
        dataUrl: '',
        status: 'Pending' as const,
      })
    }
    while (analysisFrames.length <= index) {
      analysisFrames.push({
        timeSec: 0,
        dataUrl: '',
        status: 'Pending',
      })
    }
    analysisFrames[index] = {
      timeSec: Number.isFinite(framePayload.timeSec) ? framePayload.timeSec : 0,
      dataUrl: framePayload.dataUrl,
      reasons: framePayload.reasons,
      status: 'Ready',
    }
    loadingAnalysisFrames = false
    renderAnalysisFrames()
  }
  window.ipcRenderer.on('scene-ai-progress', onSceneAiProgress)

  const submitBtn = overlay.querySelector('#scene-reg-submit') as HTMLButtonElement

  loadingAnalysisFrames = true
  renderAnalysisFrames()
  void (async () => {
    try {
      const r = await window.ipcRenderer.invoke('penijoy-scene-ai-thumbnails', {
        libraryId: library.id,
        sc_start_sec: cutStart,
        sc_end_sec: cutEnd,
        jobId: thumbnailJobId,
      }) as {
        ok: true
        data: { frames: Array<{ timeSec: number; dataUrl: string; reasons?: string[] }> }
      } | { ok: false; error?: string }
      if (modalDisposed) return
      loadingAnalysisFrames = false
      if (!r.ok) {
        renderAnalysisFrames(r.error ?? 'Failed to load analysis frames.', true)
        return
      }
      analysisFrames = r.data.frames
        .filter((frame) => Number.isFinite(frame.timeSec) && Boolean(frame.dataUrl))
        .map((frame) => ({
          timeSec: frame.timeSec,
          dataUrl: frame.dataUrl,
          reasons: Array.isArray(frame.reasons) ? frame.reasons : ['interval'],
          status: 'Ready' as const,
        }))
      renderAnalysisFrames()
    } catch (err) {
      if (modalDisposed) return
      loadingAnalysisFrames = false
      renderAnalysisFrames(`Failed to load analysis frames: ${String(err)}`, true)
    }
  })()

  renderAnalysisFrames()

  initCastPicker(overlay, cast)
  initCoStarSection(overlay, movieActors)
  categoryCtrl = createCategoryController(() => {
    renderAnalysisFrames()
  })

  ;(overlay as HTMLElement & {
    getSceneSelections?: () => { castAcNos: number[]; actorAkNos: number[]; categoryCtNos: number[] }
  }).getSceneSelections = () => ({
    castAcNos: getSelectedCastAcNos(overlay),
    actorAkNos: getSelectedActorAkNos(overlay),
    categoryCtNos: categoryCtrl?.getAllCtNos() ?? [],
  })

  const close = () => {
    modalDisposed = true
    regPreviewOn = false
    regPreviewHandler = null
    window.ipcRenderer.send('penijoy-mpv-preview-stop', { kill: true })
    window.ipcRenderer.off('scene-ai-progress', onSceneAiProgress)
    timelineDragging = false
    window.removeEventListener('pointermove', onTimelinePointerMove)
    window.removeEventListener('pointerup', onTimelinePointerUp)
    window.removeEventListener('pointercancel', onTimelinePointerUp)
    vidRegStart.removeAttribute('src')
    vidRegPlayhead.removeAttribute('src')
    vidRegEnd.removeAttribute('src')
    vidRegStart.load()
    vidRegPlayhead.load()
    vidRegEnd.load()
    analysisFrames = []
    overlay.remove()
  }

  overlay.querySelector('#scene-reg-cancel')!.addEventListener('click', close)

  submitBtn.addEventListener('click', () => {
    if (submitting) return
  if (!isCutLengthValid()) {
      showToast('Cut length is outside allowed range.')
      return
    }

    const selections = (overlay as HTMLElement & {
      getSceneSelections?: () => { castAcNos: number[]; actorAkNos: number[]; categoryCtNos: number[] }
    }).getSceneSelections?.()
    if (!selections) return

    submitting = true
    submitBtn.disabled = true
    const cancelBtn = overlay.querySelector('#scene-reg-cancel') as HTMLButtonElement
    cancelBtn.disabled = true

    const regOverlay = document.createElement('div')
    regOverlay.className = 'prep-overlay scene-register-progress-overlay'
    regOverlay.innerHTML = `
      <div class="prep-card">
        <div class="prep-title" id="scene-reg-prog-title">Registering scene…</div>
        <div class="prep-sub" id="scene-reg-prog-sub">Capturing frames…</div>
        <div class="prep-bar"><div class="prep-bar-fill" id="scene-reg-prog-bar"></div></div>
      </div>
    `
    document.body.appendChild(regOverlay)

    const progTitle = regOverlay.querySelector('#scene-reg-prog-title') as HTMLElement
    const progSub = regOverlay.querySelector('#scene-reg-prog-sub') as HTMLElement
    const progBar = regOverlay.querySelector('#scene-reg-prog-bar') as HTMLElement

    const onProgress = (
      _event: unknown,
      p: { phase: string; current?: number; total?: number; timeSec?: number; percentage?: number; loaded?: number },
    ) => {
      if (p.phase === 'capture' && p.current != null && p.total != null) {
        progTitle.textContent = 'Capturing frames…'
        progSub.textContent = `Frame ${p.current} / ${p.total}`
        progBar.style.width = `${Math.min(100, (p.current / p.total) * 100)}%`
      } else if (p.phase === 'encode') {
        progTitle.textContent = 'Encoding video…'
        const pct = typeof p.percentage === 'number' ? Math.min(100, Math.max(0, p.percentage)) : 0
        progSub.textContent = `${Math.round(pct)}%`
        progBar.style.width = `${pct}%`
      } else if (p.phase === 'upload') {
        progTitle.textContent = 'Uploading to server…'
        if (typeof p.percentage === 'number') {
          progSub.textContent =
            p.loaded != null && p.total != null ? `Processing ${p.loaded} / ${p.total}` : `${p.percentage}%`
          progBar.style.width = `${Math.min(100, Math.max(0, p.percentage))}%`
        } else {
          progSub.textContent = 'Uploading…'
          progBar.style.width = '0%'
        }
      }
    }
    window.ipcRenderer.on('scene-register-progress', onProgress)

    void (async () => {
      try {
        const description = (overlay.querySelector('#scene-reg-description') as HTMLTextAreaElement).value.trim()
        const r = await window.ipcRenderer.invoke('penijoy-register-scene', {
          libraryId: library.id,
          sc_start_sec: cutStart,
          sc_end_sec: cutEnd,
          src_duration_sec: Math.floor(duration),
          sc_note: description,
          maxExportVideoWidth,
          sceneActressIds: selections.castAcNos,
          sceneActorIds: selections.actorAkNos,
          categoryCtNos: selections.categoryCtNos,
        }) as { ok: true; sc_no: number; data?: Record<string, unknown> } | { ok: false; error?: string }

        if (!r.ok) {
          showToast(r.error ?? 'Registration failed.')
          return
        }
        close()
        void loadMyScenes()
        openSceneUploadedDialog(r.sc_no, resolveSceneUrl(r.data))
      } catch (err) {
        showToast(String(err))
      } finally {
        window.ipcRenderer.off('scene-register-progress', onProgress)
        regOverlay.remove()
        submitting = false
        submitBtn.disabled = false
        cancelBtn.disabled = false
      }
    })()
  })
}

/** Pull the scene URL (seoUrl/href) out of the register response data → absolute URL */
function resolveSceneUrl(data?: Record<string, unknown>): string {
  if (!data) return ''
  const raw =
    (typeof data.seoUrl === 'string' && data.seoUrl) ||
    (typeof data.href === 'string' && data.href) ||
    ''
  return absUrl(raw)
}

/** Server-relative path (./data/…, /…) → absolute URL */
function absUrl(raw: string): string {
  if (!raw) return ''
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw
  if (raw.startsWith('./')) return `${BASE_URL}/${raw.slice(2)}`
  if (raw.startsWith('/')) return `${BASE_URL}${raw}`
  return `${BASE_URL}/${raw}`
}

/** Upload-complete confirm — Confirm opens the scene URL in the external browser */
function openSceneUploadedDialog(scNo: number, sceneUrl: string) {
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay scene-uploaded-overlay'
  overlay.innerHTML = `
    <div class="modal-dialog scene-uploaded-dialog">
      <div class="modal-header"><h2>Upload complete</h2></div>
      <div class="modal-body">
        <p class="scene-uploaded-msg">Scene #${scNo} has been uploaded successfully.</p>
        <p class="scene-uploaded-sub">Open the scene page now?</p>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn-secondary" id="scene-uploaded-close">Close</button>
        <button type="button" class="btn-primary" id="scene-uploaded-confirm"${sceneUrl ? '' : ' disabled'}>Confirm</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)
  const close = () => overlay.remove()
  overlay.querySelector('#scene-uploaded-close')!.addEventListener('click', close)
  overlay.querySelector('#scene-uploaded-confirm')!.addEventListener('click', () => {
    if (sceneUrl) void window.ipcRenderer.invoke('penijoy-open-external', sceneUrl)
    close()
  })
}

btnShortcuts.addEventListener('click', openShortcutsModal)

// ── Shortcuts modal ──────────────────────────────────────────────────────────
function openShortcutsModal() {
  if (document.querySelector('.modal-overlay')) return
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay'
  overlay.innerHTML = `
    <div class="modal-dialog">
      <div class="modal-header"><h2>Keyboard shortcuts</h2></div>
      <div class="modal-body">
        <table class="shortcuts-table">
          <tbody>
            <tr><td>Play / Pause</td><td><kbd>Space</kbd></td></tr>
            <tr><td>Play → Pause → Return to mark → Play</td><td><kbd>Numpad 0</kbd></td></tr>
            <tr><td>Toggle Cut Start / Cut End previews</td><td><kbd>Enter</kbd></td></tr>
            <tr><td>My Category open / close</td><td><kbd>Numpad .</kbd></td></tr>
            <tr><td>Volume up / down</td><td><kbd>↑</kbd> / <kbd>Numpad 8</kbd> · <kbd>↓</kbd> / <kbd>Numpad 2</kbd> · Mouse wheel (<strong>${VOLUME_STEP_PCT}%</strong> step)</td></tr>
            <tr><td>Set cut start to playhead (if playhead is before start, selects max length from playhead)</td><td><kbd>[</kbd> · hold <kbd>Numpad 7</kbd></td></tr>
            <tr><td>Set cut end to playhead (if playhead is past end, selects max length up to playhead)</td><td><kbd>]</kbd> · hold <kbd>Numpad 9</kbd></td></tr>
            <tr><td>Go to cut start / cut end (playhead)</td><td><kbd>O</kbd> / <kbd>P</kbd></td></tr>
            <tr><td>Nudge cut start (earlier / later)</td><td><kbd>K</kbd> / <kbd>L</kbd></td></tr>
            <tr><td>Nudge cut end (earlier / later)</td><td><kbd>;</kbd> / <kbd>'</kbd></td></tr>
            <tr><td colspan="2" class="shortcuts-note">At min/max duration, nudge keeps the limited length and slides the whole range by the nudge amount.</td></tr>
            <tr><td>Move selection (keep duration)</td><td>Drag work area body</td></tr>
            <tr><td>Scrub playhead</td><td>Drag playhead arrow · Click / drag upper timeline</td></tr>
            <tr><td>Zoom timeline</td><td>Mouse wheel on lower timeline · <kbd>−</kbd> / <kbd>+</kbd> buttons · <kbd>Numpad -</kbd> / <kbd>Numpad +</kbd></td></tr>
            <tr><td>Pan timeline (when zoomed)</td><td>Drag lower timeline</td></tr>
            <tr><td>Step playhead</td><td><kbd>←</kbd> / <kbd>→</kbd></td></tr>
            <tr><td>Step / nudge amount</td><td>default <strong>${STEP_SEC_DEFAULT}s</strong> · <kbd>Shift</kbd> <strong>${STEP_SEC_SHIFT}s</strong> · <kbd>Ctrl</kbd> <strong>1 frame</strong></td></tr>
            <tr><td>Go to start / end</td><td><kbd>Home</kbd> / <kbd>End</kbd></td></tr>
            <tr><td>Toggle marker at playhead</td><td><kbd>Numpad 5</kbd></td></tr>
            <tr><td>Previous / next marker</td><td><kbd>Numpad 7</kbd> / <kbd>Numpad 9</kbd> (tap)</td></tr>
            <tr><td>Step playhead (numpad)</td><td><kbd>Numpad 4</kbd> / <kbd>Numpad 6</kbd></td></tr>
            <tr><td>Jump playhead ±30s</td><td><kbd>Numpad 1</kbd> / <kbd>Numpad 3</kbd></td></tr>
            <tr><td>Markers</td><td>Saved on the server (per file size)</td></tr>
            <tr><td>Cut range</td><td>Saved locally for this title</td></tr>
          </tbody>
        </table>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn-secondary" id="shortcuts-close">Close</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)
  const close = () => overlay.remove()
  overlay.querySelector('#shortcuts-close')!.addEventListener('click', close)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  window.addEventListener('keydown', function onEsc(ev) {
    if (ev.key === 'Escape') { close(); window.removeEventListener('keydown', onEsc) }
  })
}

// ── Toast ───────────────────────────────────────────────────────────────────
let toastEl: HTMLDivElement | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
function showToast(msg: string) {
  if (!toastEl) {
    toastEl = document.createElement('div')
    toastEl.className = 'scene-toast'
    document.body.appendChild(toastEl)
  }
  toastEl.textContent = msg
  toastEl.classList.add('visible')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastEl?.classList.remove('visible'), 1600)
}

// ── Proxy preparation ────────────────────────────────────────────────────────
type ProxyProgress = {
  id: number
  mode: 'probe' | 'queued' | 'remux' | 'audio-encode' | 'transcode' | 'ready' | 'error'
  timeSec?: number
  durationSec?: number
  ahead?: number
  message?: string
}

const modeLabels: Record<ProxyProgress['mode'], string> = {
  'probe':        'Analyzing media…',
  'queued':       'Waiting in the conversion queue',
  'remux':        'Fast remux (no re-encoding)',
  'audio-encode': 'Re-encoding audio',
  'transcode':    'Transcoding video (H.264)',
  'ready':        'Ready',
  'error':        'Error',
}

function setPrepProgress(p: ProxyProgress) {
  prepTitle.textContent = p.mode === 'error' ? 'Failed to prepare video' : 'Preparing video…'
  const label = modeLabels[p.mode] ?? p.mode
  let sub = label
  if (p.mode === 'queued' && p.ahead) sub += ` — ${p.ahead} ahead`
  if (p.timeSec != null) {
    const done = fmt(p.timeSec)
    if (p.durationSec) sub += ` — ${done} / ${fmt(p.durationSec)}`
    else sub += ` — ${done}`
  }
  if (p.mode === 'error' && p.message) sub = p.message
  prepSub.textContent = sub

  if (p.timeSec != null && p.durationSec && p.durationSec > 0) {
    const pct = Math.min(100, (p.timeSec / p.durationSec) * 100)
    prepBarFill.style.width = `${pct}%`
  } else if (p.mode === 'ready') {
    prepBarFill.style.width = '100%'
  }
}

function hidePrepOverlay() {
  prepOverlay.classList.add('hidden')
}
function showPrepError(msg: string) {
  prepTitle.textContent = 'Failed to prepare video'
  prepSub.textContent = msg
  prepOverlay.classList.add('error')
}

window.ipcRenderer.on('scene-proxy-progress', (_event, p: ProxyProgress) => {
  if (p.id !== id) return
  setPrepProgress(p)
})

window.ipcRenderer.on('scene-editor-play-only', (_event, p?: { startSec?: number | null; endSec?: number | null; navMrNo?: number; navFilter?: unknown }) => {
  enterPlayOnlyMode()
  const navMrNo = Math.round(Number(p?.navMrNo))
  if (navMrNo > 0) {
    navPendingMrNo = navMrNo
    navPendingFilter = parseNavFilter(p?.navFilter)
    applyNavPendingMarker()
  } else if (navPrefs.minRating) {
    navPrefs.minRating = 0
    refreshNavPool()
  }
  const startSec = Number(p?.startSec)
  const endSec = Number(p?.endSec)
  const stopAt = Number.isFinite(endSec) && endSec > 0 ? endSec : null
  if (Number.isFinite(startSec) && startSec >= 0) {
    if (duration > 0) seekMain(startSec)
    else playStartSec = startSec
  }
  if (duration > 0) playStopAtSec = stopAt
  else pendingStopAtSec = stopAt
  if (vidMain.src) startPlayOnlyPlayback()
})

window.ipcRenderer.on('scene-editor-edit-mode', () => {
  exitPlayOnlyMode()
})

window.ipcRenderer.on('scene-editor-marker-category-count', (_event, p: { mrNo?: number; count?: number }) => {
  const mrNo = Math.round(Number(p?.mrNo))
  const count = Math.max(0, Math.round(Number(p?.count)))
  if (!(mrNo > 0) || !Number.isFinite(count)) return
  let changed = false
  for (const [ms, no] of markerNos) {
    if (no !== mrNo) continue
    markerCats.set(ms, count)
    changed = true
  }
  if (changed) renderMarkers()
  scheduleMarkerNavReload()
})

window.ipcRenderer.on('scene-editor-marker-upsert', (_event, p: { timeSec?: number; mr_no?: number }) => {
  const timeSec = Number(p?.timeSec)
  const mrNo = Math.round(Number(p?.mr_no))
  if (!(Number.isFinite(timeSec) && timeSec >= 0) || !(mrNo > 0)) return
  const ms = markerKey(timeSec)
  if (!markers.some((m) => Math.abs(m - timeSec) <= MARKER_EPS)) {
    markers.push(timeSec)
    markers.sort((a, b) => a - b)
  }
  markerNos.set(ms, mrNo)
  if (!markerCats.has(ms)) markerCats.set(ms, 0)
  if (!markerRatings.has(ms)) markerRatings.set(ms, markerRatingByNo.get(mrNo) ?? 0)
  renderMarkers()
  scheduleMarkerNavReload()
})

window.ipcRenderer.on('scene-editor-marker-rating', (_event, p: { mrNo?: number; rating?: number }) => {
  const mrNo = Math.round(Number(p?.mrNo))
  const rating = Math.max(0, Math.min(10, Math.round(Number(p?.rating))))
  if (!(mrNo > 0) || !Number.isFinite(rating)) return
  markerRatingByNo.set(mrNo, rating)
  for (const [ms, no] of markerNos) {
    if (no !== mrNo) continue
    markerRatings.set(ms, rating)
  }
  const navMarker = navMarkers.find((m) => m.mr_no === mrNo)
  if (navMarker) navMarker.rating = rating
  navStarsKey = ''
  refreshNavPool()
  renderMarkers()
})

window.ipcRenderer.on('scene-editor-markers-removed', (_event, p: { removedMs: number[] }) => {
  const removed = new Set(p.removedMs)
  for (const ms of removed) {
    const removedNo = markerNos.get(ms)
    if (removedNo) markerRatingByNo.delete(removedNo)
    markerNos.delete(ms)
    markerCats.delete(ms)
    markerRatings.delete(ms)
  }
  markers = markers.filter((t) => !removed.has(Math.round(t * 1000)))
  renderMarkers()
  scheduleCategoryPlayheadSync(true, true)
  scheduleMarkerNavReload()
})

window.addEventListener('beforeunload', () => {
  window.ipcRenderer.send('penijoy-mpv-close')
  void persistEditorStateNow()
  persistPlayerVolumeNow()
})

/** Whether play mode is on the original with no proxy — switch to the proxy if playback fails or audio is silent */
let directPlayback = false
let directAudioChecked = false

async function bootProxy(direct = false) {
  try {
    const r = await window.ipcRenderer.invoke('penijoy-prepare-scene-proxy', id, { direct }) as { ok: boolean; error?: string }
    if (!r.ok) {
      showPrepError(r.error ?? 'Unknown error')
      return
    }
    directPlayback = direct
    mediaSrc = `${mediaBaseSrc}?v=${++mediaLoadSeq}`
    vidMain.src = mediaSrc
    if (!playOnlyMode) {
      vidStart.src = mediaSrc
      vidEnd.src   = mediaSrc
    }
    hidePrepOverlay()
    if (playOnlyMode) startPlayOnlyPlayback()
  } catch (err) {
    showPrepError(String(err))
  }
}

function fallbackToProxy() {
  if (!directPlayback) return
  directPlayback = false
  if (mediaTime() > 0) playStartSec = mediaTime()
  mediaPause()
  vidMain.removeAttribute('src')
  vidMain.load()
  prepOverlay.classList.remove('hidden')
  void bootProxy()
}

vidMain.addEventListener('error', () => {
  const code = vidMain.error?.code
  if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED || code === MediaError.MEDIA_ERR_DECODE) fallbackToProxy()
})

// Unsupported video codecs (MPEG-4 Part 2/Xvid and similar) drop the video track with no error and play audio only
vidMain.addEventListener('loadedmetadata', () => {
  if (directPlayback && vidMain.videoWidth === 0) fallbackToProxy()
})

// Unsupported audio codecs (AC3/DTS and similar) play silently with no error, so detect them from decoded audio bytes
vidMain.addEventListener('playing', () => {
  if (!directPlayback || directAudioChecked) return
  setTimeout(() => {
    if (!directPlayback || mediaPaused()) return
    directAudioChecked = true
    const decoded = (vidMain as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount
    if (decoded === 0) fallbackToProxy()
  }, 1500)
})

async function bootEngine() {
  prepTitle.textContent = 'Opening player…'
  prepSub.textContent = 'Starting mpv'
  try {
    const r = await window.ipcRenderer.invoke('penijoy-mpv-open', { id, bounds: stageBounds() }) as { ok?: boolean; duration?: number }
    if (r?.ok) {
      usingMpv = true
      previewsEl.classList.add('is-mpv')
      vidMain.style.visibility = 'hidden'
      if (lastMpvState) applyMpvState(lastMpvState)
      else if (typeof r.duration === 'number' && r.duration > 0) onMediaReady(r.duration)
      hidePrepOverlay()
      syncMpvBounds()
      window.ipcRenderer.send('penijoy-mpv-volume', { volume: vidMain.volume, muted: vidMain.muted })
      requestAnimationFrame(syncMpvBounds)
      return
    }
  } catch { /* if mpv is missing, keep the existing proxy playback */ }
  prepTitle.textContent = 'Preparing video…'
  prepSub.textContent = 'Initializing'
  void bootProxy(playOnlyMode)
}

window.ipcRenderer.on('mpv-state', (_event, p: { time?: number; paused?: boolean; duration?: number }) => {
  if (!usingMpv) {
    lastMpvState = p
    return
  }
  applyMpvState(p)
})
window.ipcRenderer.on('mpv-preview-time', (_event, p: { time?: number }) => {
  if (typeof p?.time === 'number') regPreviewHandler?.(p.time)
})
window.ipcRenderer.on('mpv-failed', () => {
  if (mediaReady || !usingMpv) return
  usingMpv = false
  prepTitle.textContent = 'Preparing video…'
  prepSub.textContent = 'Player exited'
  prepOverlay.classList.remove('hidden')
  void bootProxy(playOnlyMode)
})
new ResizeObserver(() => syncMpvBounds()).observe(stageMain)
window.addEventListener('resize', syncMpvBounds)
new MutationObserver(() => syncMpvCover()).observe(document.body, { childList: true })

renderCutInfo()
if (playOnlyMode) enterPlayOnlyMode()
updateWindowTitle()
void bootEngine()
renderTransportButtons()
void loadMarkerNav()
