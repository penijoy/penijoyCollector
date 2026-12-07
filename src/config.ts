// ── App Config ────────────────────────────────────────────────────────────────
// Application-wide configuration constants.
// Shared by the renderer (src/main.ts) and the Electron main process.

/** App version — synced from package.json version by `npm run build` */
export const APP_VERSION = '0.4.0'

/** Server base URL (development: 192.168.0.104 / production: penijoy.com) */
export const BASE_URL = import.meta.env.DEV ? 'http://192.168.0.104' : 'https://penijoy.com'

/** Collector download page (forced-update notice) */
export const COLLECTOR_DOWNLOAD_URL = `${BASE_URL}/index.php?link=dpage/dnCollector`

/** App icon (public/icon.png → dist/icon.png at build) — relative path for file:// compatibility */
export const COLLECTOR_ICON_URL = './icon.png'

/** API request User-Agent (full string used to look like a browser) */
export const COLLECTOR_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 PenijoyCollector/1.0'

/** Number of library items loaded at once (page size) */
export const CHUNK = 100

/** mv_id count per sync API request (movieActive / deactivate) */
export const SYNC_CHUNK = 1000

/** Files processed per scan batch insert */
export const SCAN_CHUNK = 5000

/** Media file extensions watched and scanned */
export const MEDIA_EXTENSIONS = ['mp4', 'mkv', 'avi', 'wmv', 'mov', 'webm', 'flv', 'm4v']

/** Virtual-scroll row height (px) — must match the tr height in style.css */
export const ROW_H = 38

/** Virtual-scroll buffer rows above and below the viewport */
export const BUFFER = 15

/** Maximum marker screenshot width (px) */
export const MARKER_SCREENSHOT_MAX_WIDTH = 640

/** Max width (px) of my-scene start/end thumbnails on the scene editor top lane */
export const SCENE_TIMELINE_THUMB_MAX_WIDTH = 160

/** Startup quick-scan interval (ms). Skip the startup quick scan if the last scan (full or quick) is newer than this. */
export const QUICK_SCAN_STARTUP_INTERVAL_MS = 60 * 60 * 6000

/** Interval (ms) for re-registering this collector's LAN address with the server so LAN players (Quest) can find it. Server cache TTL is 5 minutes. */
export const COLLECTOR_LAN_HEARTBEAT_MS = 2 * 60 * 1000

/** Server ob_flush progress-stream separator (matches progressSeparator in config/setup.php) */
export const PROGRESS_SEPARATOR = '<--|.*.|-->'

/** Scene-registration frame interval (seconds) — target spacing for even samples across the cut (0–100%) */
export const SCENE_AI_FRAME_INTERVAL_SEC = 14

/** Min/max frame count captured when registering a scene */
export const SCENE_AI_FRAMES_MIN = 9
export const SCENE_AI_FRAMES_MAX = 18
