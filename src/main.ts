import './style.css'
import { BASE_URL as PENIJOY_BASE, CHUNK, ROW_H, BUFFER, APP_VERSION, COLLECTOR_DOWNLOAD_URL, COLLECTOR_ICON_URL } from './config'

document.title = `Penijoy Collector ${APP_VERSION}`

// ── User info for the server (received from penijoy-check-auth) ──────────────
// @ts-ignore TS6133 — reserved for a later integration
let currentMbNo: number | null = null

function isVersionLower(current: string, target: string): boolean {
  const parse = (v: string) => v.split('.').map(Number)
  const c = parse(current)
  const t = parse(target)
  for (let i = 0; i < Math.max(c.length, t.length); i++) {
    const a = c[i] ?? 0
    const b = t[i] ?? 0
    if (a < b) return true
    if (a > b) return false
  }
  return false
}

function escapeHtmlLite(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Forced-update notice plus a download button (when #login-message exists) */
function showVersionRequiredLoginNotice(latestVersion: string): void {
  const messageEl = document.getElementById('login-message')
  if (!messageEl) return
  const v = escapeHtmlLite(latestVersion)
  messageEl.className = 'login-message error login-message--version'
  messageEl.innerHTML =
    `<p class="login-version-text">Update required (v${v}). Please download the latest version.</p>` +
    `<button type="button" class="btn-download-collector">Download</button>`
  messageEl.querySelector('.btn-download-collector')?.addEventListener('click', () => {
    void window.ipcRenderer.invoke('penijoy-open-external', COLLECTOR_DOWNLOAD_URL)
  })
}

// ── Login View ────────────────────────────────────────────────────────────────

function renderLogin() {
  document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
    <div class="login-wrap">
      <div class="login-container">
        <h1>Penijoy Collector</h1>
        <p class="subtitle">Sign in to get started.</p>
        <form id="login-form" class="login-form">
          <label>
            <span>Email</span>
            <input type="email" id="login-email" name="email" placeholder="you@example.com" required autocomplete="email" />
          </label>
          <label>
            <span>Password</span>
            <input type="password" id="login-password" name="password" placeholder="Password" required autocomplete="current-password" />
          </label>
          <button type="submit" id="login-btn">Sign In</button>
        </form>
        <div id="login-message" class="login-message" aria-live="polite"></div>
      </div>
    </div>
  `

  const form        = document.getElementById('login-form')     as HTMLFormElement
  const emailInput  = document.getElementById('login-email')    as HTMLInputElement
  const pwInput     = document.getElementById('login-password') as HTMLInputElement
  const loginBtn    = document.getElementById('login-btn')      as HTMLButtonElement
  const messageEl   = document.getElementById('login-message')!

  function setMessage(text: string, isError: boolean) {
    messageEl.textContent = text
    messageEl.className = 'login-message ' + (isError ? 'error' : 'success')
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const email    = emailInput.value.trim()
    const password = pwInput.value

    if (!email || !password) {
      setMessage('Please enter your email and password.', true)
      return
    }

    loginBtn.disabled = true
    setMessage('Signing in…', false)

    try {
      const result = await window.ipcRenderer.invoke('penijoy-login', {
        email,
        password,
      })
      if (result.ok) {
        const authInfo = await window.ipcRenderer.invoke('penijoy-check-auth')
        if (authInfo.version?.required && isVersionLower(APP_VERSION, authInfo.version.latest)) {
          await window.ipcRenderer.invoke('penijoy-logout')
          showVersionRequiredLoginNotice(authInfo.version.latest)
          return
        }
        currentMbNo = authInfo.mb_no ?? null
        await showMenu()
        renderLibrary(authInfo.mb_nick)
      } else {
        setMessage(result.message, true)
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'An unexpected error occurred.', true)
    } finally {
      loginBtn.disabled = false
    }
  })
}

// ── Menu helpers ──────────────────────────────────────────────────────────────

async function showMenu() {
  await window.ipcRenderer.invoke('penijoy-menu-show')
}

async function hideMenu() {
  await window.ipcRenderer.invoke('penijoy-menu-hide')
}

async function doLogout() {
  const off = (window as unknown as { _libraryListenersOff?: () => void })._libraryListenersOff
  if (off) off()
  await window.ipcRenderer.invoke('penijoy-logout')
  await hideMenu()
  renderLogin()
}

async function doRebuild() {
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay'
  overlay.id = 'rebuild-confirm-modal'
  overlay.innerHTML = `
    <div class="modal-dialog modal-dialog--sm">
      <div class="modal-header">
        <h2>Rebuild Library</h2>
      </div>
      <div class="modal-body">
        <p class="rebuild-warn">This will clear all library records and re-scan your folders from scratch.<br>This action cannot be undone.<br><br>Your media files will <strong>not</strong> be deleted.</p>
      </div>
      <div class="modal-footer">
        <button type="button" id="rebuild-confirm-btn" class="btn-danger">Rebuild</button>
        <button type="button" id="rebuild-cancel-btn" class="btn-secondary">Cancel</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  await new Promise<void>((resolve) => {
    overlay.querySelector('#rebuild-confirm-btn')!.addEventListener('click', async () => {
      overlay.remove()
      // Reset filters, then start rebuild
      ;(window as unknown as { _libraryResetFilters?: () => void })._libraryResetFilters?.()
      const rebuildResult = await window.ipcRenderer.invoke('penijoy-rebuild')
      if (rebuildResult && !rebuildResult.ok) {
        alert('Rebuild failed: server is unreachable or session has expired.')
      }
      resolve()
    })
    overlay.querySelector('#rebuild-cancel-btn')!.addEventListener('click', () => {
      overlay.remove()
      resolve()
    })
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { overlay.remove(); resolve() }
    })
  })
}

async function doQuickScan() {
  ;(window as unknown as { _libraryResetFilters?: () => void })._libraryResetFilters?.()
  const result = await window.ipcRenderer.invoke('penijoy-quick-scan')
  if (result && !result.ok) {
    if (result.reason === 'scan_running') {
      alert('A scan is already in progress.')
    } else if (result.reason === 'no_library_paths') {
      alert('No library folders configured. Add folders in Settings first.')
    } else {
      alert('Quick Scan failed: server is unreachable or session has expired.')
    }
  }
}

async function openAboutModal() {
  const auth = await window.ipcRenderer.invoke('penijoy-check-auth') as {
    loggedIn: boolean
    version?: { latest: string; required: boolean }
  }
  const latestVersion =
    auth.loggedIn && auth.version?.latest != null && String(auth.version.latest).trim() !== ''
      ? String(auth.version.latest).trim()
      : '—'

  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay about-modal-overlay'
  overlay.id = 'about-modal'
  overlay.innerHTML = `
    <div class="modal-dialog modal-dialog--sm about-modal-dialog">
      <div class="modal-header">
        <h2>About Penijoy Collector</h2>
        <button type="button" class="modal-close" aria-label="Close">&times;</button>
      </div>
      <div class="modal-body about-modal-body">
        <div class="about-modal-brand">
          <img src="${COLLECTOR_ICON_URL}" width="72" height="72" alt="" class="about-modal-icon" />
          <p class="about-modal-title">Penijoy Collector</p>
        </div>
        <ul class="about-modal-features">
          <li>Scan local folders for video files and extract product IDs.</li>
          <li>Match and sync your library with your Penijoy account.</li>
          <li>Quick Scan, full rebuild, and live file watching.</li>
        </ul>
        <dl class="about-modal-versions">
          <div class="about-modal-version-row">
            <dt>Current version</dt>
            <dd>${escapeHtmlLite(APP_VERSION)}</dd>
          </div>
          <div class="about-modal-version-row">
            <dt>Latest version</dt>
            <dd>${escapeHtmlLite(latestVersion)}</dd>
          </div>
        </dl>
        ${!auth.loggedIn || latestVersion === '—' ? '<p class="about-modal-hint">Sign in to load the latest version from the server.</p>' : ''}
      </div>
      <div class="modal-footer">
        <button type="button" id="about-modal-ok" class="btn-primary">OK</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  const close = () => overlay.remove()
  overlay.querySelector('.modal-close')!.addEventListener('click', close)
  overlay.querySelector('#about-modal-ok')!.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
}

type LibraryWindowHooks = {
  _libraryListenersOff?: () => void
  _libraryReloadAll?: () => void
  _libraryResetFilters?: () => void
  _libraryRemoveRow?: (filePath: string) => void
}

/** Confirm, then delete the file from disk and its library record. Resolves true when it was deleted. */
function confirmDeleteFile(filePath: string): Promise<boolean> {
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath
  const modal = document.createElement('div')
  modal.className = 'modal-overlay'
  modal.innerHTML = `
    <div class="modal-dialog modal-dialog--sm">
      <div class="modal-header">
        <h2>Delete</h2>
      </div>
      <div class="modal-body">
        <p class="delete-modal-filename" title="${escapeHtmlLite(filePath)}">${escapeHtmlLite(fileName)}</p>
        <p class="delete-modal-desc">Remove this item from the library?</p>
        <p class="delete-modal-warn">The file will also be permanently deleted from disk. This cannot be undone.</p>
      </div>
      <div class="modal-footer">
        <button type="button" id="delete-confirm-btn" class="btn-danger">Delete</button>
        <button type="button" id="delete-cancel-btn" class="btn-secondary">Cancel</button>
      </div>
    </div>
  `
  document.body.appendChild(modal)

  return new Promise<boolean>((resolve) => {
    modal.querySelector('#delete-confirm-btn')!.addEventListener('click', async () => {
      modal.remove()
      const result = await window.ipcRenderer.invoke('penijoy-delete-file', filePath) as { ok: boolean; error?: string }
      if (!result.ok) alert(`Delete failed:\n${result.error ?? ''}`)
      resolve(result.ok)
    })
    modal.querySelector('#delete-cancel-btn')!.addEventListener('click', () => {
      modal.remove()
      resolve(false)
    })
    modal.addEventListener('click', (e) => {
      if (e.target === modal) { modal.remove(); resolve(false) }
    })
  })
}

// ── Conversion Queue ─────────────────────────────────────────────────────────

type ProxyQueueItem = {
  key: string
  id: number
  lan: boolean
  filePath: string
  fileName: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  mode: 'remux' | 'audio-encode' | 'transcode'
  timeSec?: number
  durationSec?: number
  error?: string
}

const QUEUE_MODE_LABELS: Record<ProxyQueueItem['mode'], string> = {
  'remux':        'Remuxing',
  'audio-encode': 'Converting audio',
  'transcode':    'Transcoding',
}

let queueJobs: ProxyQueueItem[] = []
// Rows are rebuilt only when this changes; progress ticks update bars in place so a button is not swapped out mid-click
let queueListShape = ''

function queuePercent(j: ProxyQueueItem): number {
  if (j.status === 'done') return 100
  if (j.status !== 'running' || !j.timeSec || !j.durationSec) return 0
  return Math.min(99, Math.floor(j.timeSec / j.durationSec * 100))
}

function queueStatusText(j: ProxyQueueItem): string {
  if (j.status === 'running') return `${QUEUE_MODE_LABELS[j.mode]} ${queuePercent(j)}%`
  if (j.status === 'queued') return 'Waiting'
  if (j.status === 'done') return 'Done'
  if (j.status === 'failed') return 'Failed'
  return 'Cancelled'
}

function renderQueue() {
  const active = queueJobs.filter(j => j.status === 'queued' || j.status === 'running').length
  const spinner = document.getElementById('btn-queue-spinner')
  const count = document.getElementById('btn-queue-count')
  if (spinner && count) {
    spinner.hidden = active === 0
    count.hidden = active === 0
    count.textContent = String(active)
  }

  const list = document.getElementById('queue-list')
  if (!list) return
  const shape = queueJobs.map(j => `${j.key}:${j.status}`).join(',')
  if (shape !== queueListShape) {
    queueListShape = shape
    list.innerHTML = queueJobs.length
      ? queueJobs.map(j => {
          const actions = j.status === 'queued' || j.status === 'running'
            ? '<button type="button" class="btn-secondary" data-queue-action="cancel">Cancel</button>'
            : (j.status === 'done' ? '' : '<button type="button" class="btn-secondary" data-queue-action="retry">Retry</button>')
              + (j.status === 'failed' ? '<button type="button" class="btn-danger" data-queue-action="delete">Delete Library</button>' : '')
              + '<button type="button" class="btn-secondary" data-queue-action="remove">Remove</button>'
          return `<li class="queue-item queue-item--${j.status}" data-key="${escapeHtmlLite(j.key)}">` +
            `<div class="queue-item-head">` +
              `<span class="queue-item-name" title="${escapeHtmlLite(j.fileName)}">${escapeHtmlLite(j.fileName)}</span>` +
              (j.lan ? '<span class="queue-item-tag">VR</span>' : '') +
              `<span class="queue-item-status" title="${escapeHtmlLite(j.error ?? '')}"></span>` +
            `</div>` +
            `<div class="queue-item-bar"><span></span></div>` +
            `<div class="queue-item-actions">${actions}</div>` +
          `</li>`
        }).join('')
      : '<li class="queue-empty">No conversions in the queue.</li>'
  }
  list.querySelectorAll<HTMLLIElement>('.queue-item').forEach((li, i) => {
    const j = queueJobs[i]
    li.querySelector<HTMLElement>('.queue-item-status')!.textContent = queueStatusText(j)
    li.querySelector<HTMLElement>('.queue-item-bar > span')!.style.width = `${queuePercent(j)}%`
  })
}

function openQueueModal() {
  if (document.getElementById('queue-modal')) return
  const overlay = document.createElement('div')
  overlay.className = 'modal-overlay'
  overlay.id = 'queue-modal'
  overlay.innerHTML = `
    <div class="modal-dialog queue-modal-dialog">
      <div class="modal-header">
        <h2>Conversion Queue</h2>
        <button type="button" class="modal-close" aria-label="Close">&times;</button>
      </div>
      <div class="modal-body">
        <p class="settings-hint">Videos that need converting for playback are processed one at a time. Closing the player or scene editor keeps them in the queue.</p>
        <ul class="queue-list" id="queue-list"></ul>
      </div>
      <div class="modal-footer">
        <button type="button" id="queue-clear-btn" class="btn-secondary">Clear Finished</button>
        <button type="button" id="queue-close-btn" class="btn-primary">Close</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)
  queueListShape = ''
  renderQueue()

  const close = () => overlay.remove()
  overlay.querySelector('.modal-close')!.addEventListener('click', close)
  overlay.querySelector('#queue-close-btn')!.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
  overlay.querySelector('#queue-clear-btn')!.addEventListener('click', () => {
    window.ipcRenderer.invoke('penijoy-proxy-queue-remove').catch(() => {})
  })
  overlay.querySelector('#queue-list')!.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-queue-action]')
    const key = btn?.closest<HTMLLIElement>('.queue-item')?.dataset.key
    if (!btn || !key) return
    if (btn.dataset.queueAction === 'delete') {
      // Deleting the file also drops its queue entries
      const job = queueJobs.find(j => j.key === key)
      if (!job) return
      void confirmDeleteFile(job.filePath).then((ok) => {
        if (ok) (window as unknown as LibraryWindowHooks)._libraryRemoveRow?.(job.filePath)
      })
      return
    }
    window.ipcRenderer.invoke(`penijoy-proxy-queue-${btn.dataset.queueAction}`, key).catch(() => {})
  })
}

window.ipcRenderer.on('proxy-queue-update', (_event, jobs: ProxyQueueItem[]) => {
  queueJobs = jobs
  renderQueue()
})

// Register the menu-action listener only once
window.ipcRenderer.on('menu-action', (_event, action: string) => {
  if (action === 'logout')  doLogout()
  if (action === 'settings') openSettingsModal()
  if (action === 'rebuild')  doRebuild()
  if (action === 'quickscan') doQuickScan()
  if (action === 'queue') openQueueModal()
  if (action === 'about') void openAboutModal()
})

// ── Settings Modal ───────────────────────────────────────────────────────────

async function openSettingsModal() {
  const startup = await window.ipcRenderer.invoke('penijoy-get-startup')
  const trayOnClose = await window.ipcRenderer.invoke('penijoy-get-tray-on-close')
  const playerMode: { mode: 'penijoy' | 'system' } = await window.ipcRenderer.invoke('penijoy-get-player-mode')
  const screenshotDir: { path: string } = await window.ipcRenderer.invoke('penijoy-get-screenshot-dir')
  const proxyCacheDir: { path: string } = await window.ipcRenderer.invoke('penijoy-get-proxy-cache-dir')
  const replaceOriginal: { enabled: boolean } = await window.ipcRenderer.invoke('penijoy-get-replace-original')
  const libraryPaths: string[] = await window.ipcRenderer.invoke('penijoy-get-library-paths')

  const modal = document.createElement('div')
  modal.className = 'modal-overlay'
  modal.id = 'settings-modal'
  modal.innerHTML = `
    <div class="modal-dialog">
      <div class="modal-header">
        <h2>Settings</h2>
        <button type="button" class="modal-close" aria-label="Close">&times;</button>
      </div>
      <div class="modal-body">
        <label class="settings-row settings-checkbox${startup.devMode ? ' settings-checkbox--disabled' : ''}">
          <input type="checkbox" id="settings-startup" ${startup.enabled ? 'checked' : ''} ${startup.devMode ? 'disabled' : ''} />
          <span>Run at Windows startup${startup.devMode ? ' <em class="settings-hint-inline">(unavailable in dev mode)</em>' : ''}</span>
        </label>
        <label class="settings-row settings-checkbox">
          <input type="checkbox" id="settings-tray-on-close" ${trayOnClose.enabled ? 'checked' : ''} />
          <span>Minimize to tray on close</span>
        </label>
        <label class="settings-row">
          <span>Default player</span>
          <select id="settings-player-mode">
            <option value="penijoy" ${playerMode.mode === 'penijoy' ? 'selected' : ''}>Penijoy Player</option>
            <option value="system" ${playerMode.mode === 'system' ? 'selected' : ''}>System default player</option>
          </select>
        </label>

        <div class="settings-section">
          <h3>Marker screenshots</h3>
          <p class="settings-hint">Screenshots taken when you add a marker are saved here.</p>
          <div class="library-path-item">
            <span class="path-text" id="settings-screenshot-dir"></span>
            <button type="button" id="settings-screenshot-dir-change" class="btn-add">Change</button>
          </div>
        </div>

        <div class="settings-section">
          <h3>Video cache</h3>
          <p class="settings-hint">Videos converted for playback in the scene editor and player are saved here.</p>
          <div class="library-path-item">
            <span class="path-text" id="settings-proxy-cache-dir"></span>
            <button type="button" id="settings-proxy-cache-dir-open" class="btn-add">Open</button>
            <button type="button" id="settings-proxy-cache-dir-change" class="btn-add">Change</button>
          </div>
          <label class="settings-row settings-checkbox">
            <input type="checkbox" id="settings-replace-original" ${replaceOriginal.enabled ? 'checked' : ''} />
            <span>Replace original after encoding</span>
          </label>
          <p class="settings-hint">Videos converted for the VR player are encoded next to the original, which then goes to the Recycle Bin. Markers and scenes move to the new file.</p>
        </div>

        <div class="settings-section">
          <h3>Library folders</h3>
          <p class="settings-hint">Add folders to scan for media files.</p>
          <ul id="library-paths-list" class="library-paths-list"></ul>
          <button type="button" id="settings-add-folder" class="btn-add">+ Add folder</button>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" id="settings-confirm" class="btn-primary" disabled>Confirm</button>
        <button type="button" id="settings-close" class="btn-secondary">Close</button>
      </div>
    </div>
  `

  const initialStartup = startup.enabled
  const initialTrayOnClose = trayOnClose.enabled
  const initialPlayerMode = playerMode.mode
  const initialScreenshotDir = screenshotDir.path
  let currentScreenshotDir = screenshotDir.path
  const initialProxyCacheDir = proxyCacheDir.path
  let currentProxyCacheDir = proxyCacheDir.path
  const initialReplaceOriginal = replaceOriginal.enabled
  const initialPaths = [...libraryPaths]

  const listEl = modal.querySelector('#library-paths-list') as HTMLUListElement
  const confirmBtn = modal.querySelector('#settings-confirm') as HTMLButtonElement

  const renderPaths = (paths: string[]) => {
    listEl.innerHTML = ''
    paths.forEach((p, i) => {
      const li = document.createElement('li')
      li.className = 'library-path-item'
      li.innerHTML = `
        <span class="path-text" title="${p}">${p}</span>
        <button type="button" class="btn-remove" data-index="${i}" aria-label="Remove">&times;</button>
      `
      listEl.appendChild(li)
    })
  }

  let paths = [...libraryPaths]
  renderPaths(paths)

  const hasChanges = () =>
    (!startup.devMode && (modal.querySelector('#settings-startup') as HTMLInputElement).checked !== initialStartup) ||
    (modal.querySelector('#settings-tray-on-close') as HTMLInputElement).checked !== initialTrayOnClose ||
    (modal.querySelector('#settings-player-mode') as HTMLSelectElement).value !== initialPlayerMode ||
    currentScreenshotDir !== initialScreenshotDir ||
    currentProxyCacheDir !== initialProxyCacheDir ||
    (modal.querySelector('#settings-replace-original') as HTMLInputElement).checked !== initialReplaceOriginal ||
    paths.length !== initialPaths.length ||
    paths.some((p, i) => p !== initialPaths[i])

  const updateConfirmState = () => {
    confirmBtn.disabled = !hasChanges()
  }

  const close = () => {
    modal.remove()
  }

  modal.querySelector('.modal-close')!.addEventListener('click', close)
  modal.querySelector('#settings-close')!.addEventListener('click', close)
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close()
  })

  const startupInput     = modal.querySelector('#settings-startup')      as HTMLInputElement
  const trayOnCloseInput = modal.querySelector('#settings-tray-on-close') as HTMLInputElement
  const playerModeSelect = modal.querySelector('#settings-player-mode') as HTMLSelectElement
  const replaceOriginalInput = modal.querySelector('#settings-replace-original') as HTMLInputElement
  startupInput.addEventListener('change', updateConfirmState)
  trayOnCloseInput.addEventListener('change', updateConfirmState)
  playerModeSelect.addEventListener('change', updateConfirmState)
  replaceOriginalInput.addEventListener('change', updateConfirmState)

  const screenshotDirEl = modal.querySelector('#settings-screenshot-dir') as HTMLSpanElement
  screenshotDirEl.textContent = currentScreenshotDir
  screenshotDirEl.title = currentScreenshotDir
  modal.querySelector('#settings-screenshot-dir-change')!.addEventListener('click', async () => {
    const r: { path: string | null } = await window.ipcRenderer.invoke('penijoy-choose-dir', currentScreenshotDir, 'Select screenshot folder')
    if (!r.path) return
    currentScreenshotDir = r.path
    screenshotDirEl.textContent = r.path
    screenshotDirEl.title = r.path
    updateConfirmState()
  })

  const proxyCacheDirEl = modal.querySelector('#settings-proxy-cache-dir') as HTMLSpanElement
  proxyCacheDirEl.textContent = currentProxyCacheDir
  proxyCacheDirEl.title = currentProxyCacheDir
  modal.querySelector('#settings-proxy-cache-dir-open')!.addEventListener('click', () => {
    window.ipcRenderer.invoke('penijoy-open-folder', currentProxyCacheDir)
  })
  modal.querySelector('#settings-proxy-cache-dir-change')!.addEventListener('click', async () => {
    const r: { path: string | null } = await window.ipcRenderer.invoke('penijoy-choose-dir', currentProxyCacheDir, 'Select video cache folder')
    if (!r.path) return
    currentProxyCacheDir = r.path
    proxyCacheDirEl.textContent = r.path
    proxyCacheDirEl.title = r.path
    updateConfirmState()
  })

  confirmBtn.addEventListener('click', async () => {
    if (!hasChanges()) return
    const removedPaths = initialPaths.filter((p) => !paths.includes(p))
    const addedPaths   = paths.filter((p) => !initialPaths.includes(p))

    if (!startup.devMode) await window.ipcRenderer.invoke('penijoy-set-startup', startupInput.checked)
    await window.ipcRenderer.invoke('penijoy-set-tray-on-close', trayOnCloseInput.checked)
    await window.ipcRenderer.invoke('penijoy-set-player-mode', playerModeSelect.value)
    if (currentScreenshotDir !== initialScreenshotDir) {
      await window.ipcRenderer.invoke('penijoy-set-screenshot-dir', currentScreenshotDir)
    }
    if (currentProxyCacheDir !== initialProxyCacheDir) {
      await window.ipcRenderer.invoke('penijoy-set-proxy-cache-dir', currentProxyCacheDir)
    }
    if (replaceOriginalInput.checked !== initialReplaceOriginal) {
      await window.ipcRenderer.invoke('penijoy-set-replace-original', replaceOriginalInput.checked)
    }
    await window.ipcRenderer.invoke('penijoy-set-library-paths', paths)
    close()

    const ww = window as unknown as { _libraryResetFilters?: () => void; _libraryReloadAll?: () => void }

    // Reset filters for both folder add and delete
    if (removedPaths.length > 0 || addedPaths.length > 0) {
      ww._libraryResetFilters?.()
    }

    // Start a scan if a path was just added
    if (addedPaths.length > 0) {
      await window.ipcRenderer.invoke('penijoy-start-scan')
    }
  })

  modal.querySelector('#settings-add-folder')!.addEventListener('click', async () => {
    const { paths: updated } = await window.ipcRenderer.invoke('penijoy-add-library-folder')
    if (updated) {
      paths = updated
      renderPaths(paths)
      updateConfirmState()
    }
  })

  listEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.btn-remove')
    if (!btn) return
    const i = parseInt(btn.getAttribute('data-index')!, 10)
    paths = paths.filter((_, idx) => idx !== i)
    renderPaths(paths)
    updateConfirmState()
  })

  document.body.appendChild(modal)
}

// ── Library View ──────────────────────────────────────────────────────────────

type LibraryRow = {
  id: number
  file_path: string
  dir_path: string
  file_name: string
  file_size: number
  duration_sec?: number
  mv_no: number | null
  mv_id: string | null
  status: string
  marker_count?: number
}

const STATUS_LABELS: Record<string, string> = {
  scan_pending: 'Pending',
  scan_done: 'Done',
  no_result: 'No Result',
  no_mv_id: 'No ID',
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return '—'
  if (bytes >= 1_073_741_824) return (bytes / 1_073_741_824).toFixed(1) + ' GB'
  if (bytes >= 1_048_576)     return (bytes / 1_048_576).toFixed(0) + ' MB'
  if (bytes >= 1_024)         return (bytes / 1_024).toFixed(0) + ' KB'
  return bytes + ' B'
}

function formatDuration(sec: number | undefined): string {
  if (sec == null || sec <= 0) return '—'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function renderStatusBadge(status: string): string {
  const label = STATUS_LABELS[status] ?? status
  return `<span class="status-badge status-badge--${status}">${label}</span>`
}

// Scissors icon (Scene button)
const SCISSORS_SVG =
  '<svg class="btn-scene-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>'

function renderMarkerBadge(count: number): string {
  if (!count || count <= 0) return ''
  return `<span class="marker-badge" title="${count} markers">${count}</span>`
}

function renderSceneButton(fileId: number): string {
  return `<button type="button" class="btn-scene" data-file-id="${fileId}" title="Open scene editor">${SCISSORS_SVG}<span>SCENE</span></button>`
}

/** Markup inside col-filename: [filename][marker badge][SCENE][Edit] */
function filenameCellInner(fileId: number, nameHtml: string, markerCount: number): string {
  return `<div class="filename-cell"><span class="filename-text">${nameHtml}</span>${renderMarkerBadge(markerCount)}${renderSceneButton(fileId)}<button type="button" class="btn-edit">Edit</button></div>`
}


const ALL_STATUSES = ['scan_pending', 'scan_done', 'no_result', 'no_mv_id'] as const

function renderLibrary(mbNick?: string) {
  document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
    <div class="library-container">
      <header class="library-header">
        <h1>${mbNick ? `<span class="library-nick">${mbNick}</span> ` : ''}Local Jav Library</h1>
        <p class="library-count" id="library-count">0 items</p>
        <button type="button" id="btn-queue" class="btn-queue" title="Conversion Queue">
          <span class="btn-queue-spinner" id="btn-queue-spinner" hidden></span>
          <span>Queue</span>
          <span class="btn-queue-count" id="btn-queue-count" hidden>0</span>
        </button>
      </header>

      <div class="library-toolbar">
        <div class="filter-status-group">
          ${ALL_STATUSES.map(s => `
            <button type="button" class="filter-status-btn active" data-status="${s}">
              <span class="status-badge status-badge--${s}">${STATUS_LABELS[s]}</span>
              <span class="status-btn-count" id="status-count-${s}">0</span>
            </button>
          `).join('')}
        </div>
        <div class="filter-search-wrap">
          <input type="text" id="filter-search" class="filter-search-input" placeholder="Search product ID, filename, folder…" autocomplete="off" spellcheck="false" />
          <button type="button" id="filter-search-clear" class="filter-search-clear" aria-label="Clear" hidden>&times;</button>
        </div>
        <button type="button" id="btn-add-library" class="btn-add-library">+ Add Library Folder</button>
      </div>

      <div id="scan-progress-layer" class="scan-progress-layer" aria-hidden="true">
        <span class="scan-progress-spinner" aria-label="Scanning"></span>
        <span class="scan-progress-path" id="scan-progress-path"></span>
      </div>

      <div class="library-table-wrap" id="library-scroll-wrap">
        <div id="empty-state" class="empty-state" hidden>
          <div class="empty-state-icon">📂</div>
          <p class="empty-state-title">No library folders added yet</p>
          <p class="empty-state-desc">Add a folder to start scanning your media files.</p>
          <button type="button" id="btn-empty-add-library" class="btn-add-library">+ Add Library Folder</button>
        </div>
        <table class="library-table">
          <thead id="library-thead">
            <tr>
              <th class="col-index">#</th>
              <th class="col-mvid">Product ID</th>
              <th class="col-filename">Filename</th>
              <th class="col-path">Folder</th>
              <th class="col-filesize">Size</th>
              <th class="col-duration">Length</th>
              <th class="col-status">Status</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody id="library-tbody"></tbody>
        </table>
      </div>


    </div>
  `

  const scrollWrap    = document.getElementById('library-scroll-wrap')!
  const thead         = document.getElementById('library-thead') as HTMLTableSectionElement
  const tbody         = document.getElementById('library-tbody')!
  const countEl       = document.getElementById('library-count')!
  const searchInput   = document.getElementById('filter-search') as HTMLInputElement
  const searchClear   = document.getElementById('filter-search-clear') as HTMLButtonElement
  const btnAddLibrary     = document.getElementById('btn-add-library')       as HTMLButtonElement
  const btnEmptyAddLibrary = document.getElementById('btn-empty-add-library') as HTMLButtonElement
  const emptyState        = document.getElementById('empty-state')!          as HTMLDivElement


  // ── Virtual scroll state ──────────────────────────────────────

  // Normal mode (no search query)
  let allItems: LibraryRow[] = []
  let totalCount  = 0
  let loadedCount = 0
  let isLoading   = false

  // Search mode
  let searchItems: LibraryRow[]  = []
  let searchTotal   = 0
  let searchLoaded  = 0
  let searchLoading = false

  let renderedStart = -1
  let renderedEnd   = -1
  let isRenaming    = false

  // ── Filter state ──────────────────────────────────────────────
  const activeStatuses = new Set<string>(ALL_STATUSES)
  let searchTerm = ''
  let filteredItems: LibraryRow[] = []

  function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  function highlight(text: string, term: string): string {
    if (!term) return escapeHtml(text)
    const escaped = escapeHtml(text)
    const termEsc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return escaped.replace(new RegExp(`(${termEsc})`, 'gi'), '<mark class="hl">$1</mark>')
  }

  async function refreshStatusCounts() {
    const counts: Record<string, number> = await window.ipcRenderer.invoke('penijoy-get-status-counts')
    for (const s of ALL_STATUSES) {
      const el = document.getElementById(`status-count-${s}`)
      if (el) el.textContent = String(counts[s] ?? 0)
    }
  }

  function updateEmptyState() {
    const isEmpty = totalCount === 0 && !searchTerm
    emptyState.hidden = !isEmpty
  }

  // Normal mode: filter allItems by the status toggle
  function applyNormalFilter() {
    filteredItems = allItems.filter(item => activeStatuses.has(item.status))
    countEl.textContent = `${filteredItems.length} / ${totalCount} items`
    renderedStart = -1; renderedEnd = -1
    updateEmptyState()
    paintRows()
  }

  // Search mode: show searchItems as-is (already filtered in the DB)
  function applySearchFilter() {
    filteredItems = searchItems
    countEl.textContent = `${filteredItems.length} / ${searchTotal} items`
    renderedStart = -1; renderedEnd = -1
    updateEmptyState()
    paintRows()
  }

  // Apply the filter for the current mode
  function applyFilter(resetScroll = false) {
    if (resetScroll) scrollWrap.scrollTop = 0
    if (searchTerm) applySearchFilter()
    else applyNormalFilter()
  }

  function buildRowHTMLFiltered(item: LibraryRow, term: string): string {
    const escapedPath = escapeHtml(item.file_path)
    const escapedDir  = escapeHtml(item.dir_path)
    const mvIdContent = item.mv_no != null
      ? `${highlight(item.mv_id ?? '—', term)}<button type="button" class="btn-mv-play" data-mv-no="${item.mv_no}" data-file-id="${item.id}">Play</button><button type="button" class="btn-view" data-mv-no="${item.mv_no}">View</button>`
      : `${highlight(item.mv_id ?? '—', term)}<button type="button" class="btn-mv-play btn-mv-play--dim" data-file-id="${item.id}">Play</button>`
    const mc = item.marker_count ?? 0
    return `<tr data-id="${item.id}" data-path="${escapedPath}" data-dir="${escapedDir}">` +
      `<td class="col-index"><span class="row-id">${item.id}</span></td>` +
      `<td class="col-mvid">${mvIdContent}</td>` +
      `<td class="col-filename" data-marker-count="${mc}">${filenameCellInner(item.id, highlight(item.file_name, term), mc)}</td>` +
      `<td class="col-path"><span class="open-folder-link" title="Open folder">${highlight(item.dir_path, term)}</span></td>` +
      `<td class="col-filesize">${formatFileSize(item.file_size)}</td>` +
      `<td class="col-duration">${formatDuration(item.duration_sec)}</td>` +
      `<td class="col-status">${renderStatusBadge(item.status)}</td>` +
      `<td class="col-actions"><button type="button" class="btn-delete">Delete</button></td>` +
      `</tr>`
  }

  // ── Row rendering ─────────────────────────────────────────────
  function paintRows() {
    if (isRenaming) return   // skip rerender during inline edit
    const src = filteredItems
    const theadH        = thead.offsetHeight || 36
    const dataScrollTop = Math.max(0, scrollWrap.scrollTop - theadH)
    const wrapH         = scrollWrap.clientHeight - theadH

    const firstVisible = Math.floor(dataScrollTop / ROW_H)
    const visibleCount = Math.ceil(wrapH / ROW_H) + 1

    const start = Math.max(0, firstVisible - BUFFER)
    const end   = Math.min(src.length, firstVisible + visibleCount + BUFFER)

    if (start === renderedStart && end === renderedEnd) return
    renderedStart = start
    renderedEnd   = end

    const topPad    = start * ROW_H
    const bottomPad = Math.max(0, (src.length - end) * ROW_H)

    let html = ''
    if (topPad > 0) html += `<tr class="vpad"><td colspan="7" style="height:${topPad}px;padding:0;border:0"></td></tr>`
    for (let i = start; i < end; i++) html += buildRowHTMLFiltered(src[i], searchTerm)
    if (bottomPad > 0) html += `<tr class="vpad"><td colspan="7" style="height:${bottomPad}px;padding:0;border:0"></td></tr>`
    tbody.innerHTML = html
  }

  // ── Normal mode: load the next page ───────────────────────────
  async function fetchNextPage() {
    if (isLoading || (loadedCount > 0 && loadedCount >= totalCount)) return
    isLoading = true
    const page = Math.floor(loadedCount / CHUNK) + 1
    const { items, total } = await window.ipcRenderer.invoke('penijoy-get-library', page, CHUNK)
    totalCount  = total
    loadedCount += (items as LibraryRow[]).length
    allItems    = allItems.concat(items as LibraryRow[])
    applyNormalFilter()
    isLoading = false
  }

  // ── Search mode: load the next page ───────────────────────────
  async function fetchNextSearchPage() {
    if (searchLoading || (searchLoaded > 0 && searchLoaded >= searchTotal)) return
    searchLoading = true
    const page = Math.floor(searchLoaded / CHUNK) + 1
    const statuses = Array.from(activeStatuses)
    const { items, total } = await window.ipcRenderer.invoke('penijoy-search-library', searchTerm, statuses, page, CHUNK)
    searchTotal  = total
    searchLoaded += (items as LibraryRow[]).length
    searchItems  = searchItems.concat(items as LibraryRow[])
    applySearchFilter()
    searchLoading = false
  }

  // ── Enter search mode: reset state, then load the first page ──
  async function startSearch() {
    searchItems  = []
    searchTotal  = 0
    searchLoaded = 0
    renderedStart = -1; renderedEnd = -1
    scrollWrap.scrollTop = 0
    await fetchNextSearchPage()
  }

  // Full reset, then load from the start
  async function reloadAll() {
    allItems      = []
    searchItems   = []
    filteredItems = []
    totalCount    = 0
    loadedCount   = 0
    searchTotal   = 0
    searchLoaded  = 0
    renderedStart = -1
    renderedEnd   = -1
    tbody.innerHTML = ''
    scrollWrap.scrollTop = 0
    if (searchTerm) await startSearch()
    else await fetchNextPage()
    refreshStatusCounts()
  }

  reloadAll()

  // ── Scroll events ─────────────────────────────────────────────
  scrollWrap.addEventListener('scroll', () => {
    paintRows()
    const distFromBottom = scrollWrap.scrollHeight - scrollWrap.scrollTop - scrollWrap.clientHeight
    if (distFromBottom < 300) {
      if (searchTerm) {
        if (!searchLoading && searchLoaded < searchTotal) fetchNextSearchPage()
      } else {
        if (!isLoading && loadedCount < totalCount) fetchNextPage()
      }
    }
  }, { passive: true })

  // ── Filesystem watch events ───────────────────────────────────
  const onWatchFilesAdded = (_e: unknown, items: LibraryRow[]) => {
    for (const item of items) {
      if (!allItems.find(r => r.file_path === item.file_path)) {
        allItems.unshift(item)
        totalCount++
        loadedCount++
      }
    }
    applyFilter()
    refreshStatusCounts()
  }

  const onWatchFilesUpdated = (_e: unknown, items: LibraryRow[]) => {
    for (const item of items) {
      const idx = allItems.findIndex(r => r.file_path === item.file_path)
      if (idx !== -1) allItems[idx] = item
    }
    applyFilter()
    refreshStatusCounts()
  }

  const onWatchFilesRemoved = (_e: unknown, payloads: { file_path?: string; dir_path?: string }[]) => {
    for (const p of payloads) {
      if (p.file_path) {
        const idx = allItems.findIndex(r => r.file_path === p.file_path)
        if (idx !== -1) { allItems.splice(idx, 1); totalCount--; loadedCount-- }
      } else if (p.dir_path) {
        // Directory deleted → remove everything under that path
        const prefix = p.dir_path
        const before = allItems.length
        allItems = allItems.filter(r => !r.file_path.startsWith(prefix))
        const removed = before - allItems.length
        totalCount  -= removed
        loadedCount -= removed
      }
    }
    applyFilter()
    refreshStatusCounts()
  }

  // ── Toggle button events ──────────────────────────────────────
  const allStatusBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-status-btn'))

  const triggerFilter = () => {
    if (searchTerm) startSearch()
    else applyFilter(true)
  }

  allStatusBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const s = btn.dataset.status!
      const isOnlyActive = activeStatuses.size === 1 && activeStatuses.has(s)
      activeStatuses.clear()
      if (isOnlyActive) {
        for (const st of ALL_STATUSES) activeStatuses.add(st)
        allStatusBtns.forEach(b => b.classList.add('active'))
      } else {
        activeStatuses.add(s)
        allStatusBtns.forEach(b => b.classList.toggle('active', b.dataset.status === s))
      }
      triggerFilter()
    })
  })

  // ── Search events ─────────────────────────────────────────────
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  searchInput.addEventListener('input', () => {
    searchTerm = searchInput.value.trim()
    searchClear.hidden = searchTerm.length === 0
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(async () => {
      if (searchTerm) {
        await startSearch()
      } else {
        // Query cleared → back to normal mode and show allItems again
        filteredItems = []
        renderedStart = -1; renderedEnd = -1
        scrollWrap.scrollTop = 0
        applyNormalFilter()
      }
    }, 250)
  })
  searchClear.addEventListener('click', () => {
    searchInput.value = ''
    searchTerm = ''
    searchClear.hidden = true
    filteredItems = []
    renderedStart = -1; renderedEnd = -1
    scrollWrap.scrollTop = 0
    applyNormalFilter()
    searchInput.focus()
  })

  const scanProgressLayer = document.getElementById('scan-progress-layer')!
  const scanProgressPath  = document.getElementById('scan-progress-path')!

  // Create the overlay on body so it covers the top toolbar too
  const blind = document.createElement('div')
  blind.id = 'scan-blind'
  blind.className = 'scan-blind'
  blind.setAttribute('aria-hidden', 'true')
  blind.innerHTML = `
    <div class="scan-blind-inner">
      <span class="scan-blind-spinner"></span>
      <span class="scan-blind-label" id="scan-blind-label">Preparing scan…</span>
      <span class="scan-blind-path" id="scan-blind-path"></span>
    </div>
  `
  document.body.appendChild(blind)

  const blindLabel = document.getElementById('scan-blind-label')!
  const blindPath  = document.getElementById('scan-blind-path')!

  const showBlind = (label: string) => {
    blindLabel.textContent = label
    blindPath.textContent = ''
    blind.classList.add('visible')
    blind.setAttribute('aria-hidden', 'false')
  }

  const hideBlind = () => {
    blind.classList.remove('visible')
    blind.setAttribute('aria-hidden', 'true')
  }

  const onScanPreparing = (_e: unknown, data?: { folder?: string; label?: string }) => {
    const label = data?.label ?? 'Collecting files…'
    if (!blind.classList.contains('visible')) {
      showBlind(label)
    } else {
      blindLabel.textContent = label
    }
    blindPath.textContent = data?.folder ?? ''
  }

  const onScanStart = (_e: unknown, data: { total: number }) => {
    blindLabel.textContent = 'Inserting…'
    blindPath.textContent  = `0 / ${data.total} files`
  }

  const onScanProgress = (_e: unknown, data: { done: number; total: number }) => {
    blindPath.textContent = `${data.done} / ${data.total} files`
  }

  const onScanComplete = () => {
    hideBlind()
    reloadAll()
  }

  document.getElementById('btn-queue')!.addEventListener('click', () => openQueueModal())
  window.ipcRenderer.invoke('penijoy-proxy-queue-list').then((jobs: ProxyQueueItem[]) => {
    queueJobs = jobs
    renderQueue()
  }).catch(() => {})

  // ── Add library folder button ─────────────────────────────────
  btnAddLibrary.addEventListener('click', () => openSettingsModal())
  btnEmptyAddLibrary.addEventListener('click', () => openSettingsModal())

  const onWatcherProgress = () => { /* no-op: footer removed */ }
  const onWatcherComplete = () => { /* no-op: footer removed */ }

  // ── Sync event handlers ───────────────────────────────────────
  const onSyncStart = (_e: unknown, data: { total: number }) => {
    scanProgressPath.textContent = `Syncing… (${data.total} items)`
    scanProgressLayer.classList.add('visible')
    scanProgressLayer.setAttribute('aria-hidden', 'false')
  }

  const onSyncProgress = (_e: unknown, data: { done: number; total: number }) => {
    scanProgressPath.textContent = `Syncing… ${data.done} / ${data.total}`
  }

  const onSyncItemsUpdated = (_e: unknown, items: LibraryRow[]) => {
    for (const item of items) {
      const idx = allItems.findIndex(r => r.id === item.id)
      if (idx !== -1) allItems[idx] = item
    }
    applyFilter()
    refreshStatusCounts()
  }

  const onDurationUpdated = (_e: unknown, payload: { id?: number; duration_sec?: number }) => {
    const libraryId = Number(payload?.id)
    const sec = Number(payload?.duration_sec)
    if (!Number.isFinite(libraryId) || !(sec > 0)) return
    let changed = false
    const a = allItems.find(r => r.id === libraryId)
    if (a && !(a.duration_sec && a.duration_sec > 0)) { a.duration_sec = sec; changed = true }
    const s = searchItems.find(r => r.id === libraryId)
    if (s && !(s.duration_sec && s.duration_sec > 0)) { s.duration_sec = sec; changed = true }
    if (changed) applyFilter()
  }

  const onFileReplaced = (_e: unknown, payload: { id: number; file_path: string; file_name: string; file_size: number; duration_sec: number }) => {
    let changed = false
    for (const row of [allItems.find(r => r.id === payload.id), searchItems.find(r => r.id === payload.id)]) {
      if (!row) continue
      row.file_path = payload.file_path
      row.file_name = payload.file_name
      row.file_size = payload.file_size
      row.duration_sec = payload.duration_sec
      changed = true
    }
    if (changed) applyFilter()
  }

  const onSyncComplete = () => {
    scanProgressLayer.classList.remove('visible')
    scanProgressLayer.setAttribute('aria-hidden', 'true')
    refreshStatusCounts()
  }

  const onForceLogout = () => doLogout()

  // Update the list badge live when a marker is saved in the scene editor
  const onSceneMarkersUpdated = (_e: unknown, payload: { libraryId?: number; count?: number }) => {
    const libraryId = Number(payload?.libraryId)
    const count = Number(payload?.count)
    if (!Number.isFinite(libraryId) || !Number.isFinite(count)) return
    let changed = false
    const a = allItems.find(r => r.id === libraryId)
    if (a) { a.marker_count = count; changed = true }
    const s = searchItems.find(r => r.id === libraryId)
    if (s) { s.marker_count = count; changed = true }
    if (changed) applyFilter()
  }

  window.ipcRenderer.on('library-scan-preparing',    onScanPreparing)
  window.ipcRenderer.on('library-scan-start',        onScanStart)
  window.ipcRenderer.on('library-scan-progress',     onScanProgress)
  window.ipcRenderer.on('library-scan-complete',     onScanComplete)
  window.ipcRenderer.on('watch-files-added',         onWatchFilesAdded)
  window.ipcRenderer.on('watch-files-updated',       onWatchFilesUpdated)
  window.ipcRenderer.on('watch-files-removed',       onWatchFilesRemoved)
  window.ipcRenderer.on('library-sync-start',        onSyncStart)
  window.ipcRenderer.on('library-sync-progress',     onSyncProgress)
  window.ipcRenderer.on('library-sync-items-updated', onSyncItemsUpdated)
  window.ipcRenderer.on('library-sync-complete',     onSyncComplete)
  window.ipcRenderer.on('library-duration-updated',  onDurationUpdated)
  window.ipcRenderer.on('library-file-replaced',     onFileReplaced)
  window.ipcRenderer.on('watcher-init-progress',     onWatcherProgress)
  window.ipcRenderer.on('watcher-init-complete',     onWatcherComplete)
  window.ipcRenderer.on('force-logout',              onForceLogout)
  window.ipcRenderer.on('penijoy-scene-markers-updated', onSceneMarkersUpdated)

  // Tell the main process the renderer is ready (starts the startup watcher)
  window.ipcRenderer.send('penijoy-library-ready')

  const w = window as unknown as LibraryWindowHooks
  w._libraryListenersOff = () => {
    window.ipcRenderer.off('library-scan-preparing',    onScanPreparing)
    window.ipcRenderer.off('library-scan-start',        onScanStart)
    window.ipcRenderer.off('library-scan-progress',     onScanProgress)
    window.ipcRenderer.off('library-scan-complete',     onScanComplete)
    window.ipcRenderer.off('watch-files-added',         onWatchFilesAdded)
    window.ipcRenderer.off('watch-files-updated',       onWatchFilesUpdated)
    window.ipcRenderer.off('watch-files-removed',       onWatchFilesRemoved)
    window.ipcRenderer.off('library-sync-start',        onSyncStart)
    window.ipcRenderer.off('library-sync-progress',     onSyncProgress)
    window.ipcRenderer.off('library-sync-items-updated', onSyncItemsUpdated)
    window.ipcRenderer.off('library-sync-complete',     onSyncComplete)
    window.ipcRenderer.off('library-duration-updated',  onDurationUpdated)
    window.ipcRenderer.off('library-file-replaced',     onFileReplaced)
    window.ipcRenderer.off('watcher-init-progress',     onWatcherProgress)
    window.ipcRenderer.off('watcher-init-complete',     onWatcherComplete)
    window.ipcRenderer.off('force-logout',              onForceLogout)
    window.ipcRenderer.off('penijoy-scene-markers-updated', onSceneMarkersUpdated)
    blind.remove()
  }
  w._libraryReloadAll = () => reloadAll()

  function removeLibraryRow(filePath: string) {
    const idx = allItems.findIndex(r => r.file_path === filePath)
    if (idx !== -1) {
      allItems.splice(idx, 1)
      totalCount--
      loadedCount--
    }
    const sIdx = searchItems.findIndex(r => r.file_path === filePath)
    if (sIdx !== -1) {
      searchItems.splice(sIdx, 1)
      searchTotal--
      searchLoaded--
    }
    renderedStart = -1; renderedEnd = -1
    applyFilter()
    refreshStatusCounts()
  }
  w._libraryRemoveRow = removeLibraryRow

  // Reset every filter, then reload
  w._libraryResetFilters = () => {
    activeStatuses.clear()
    for (const s of ALL_STATUSES) activeStatuses.add(s)
    allStatusBtns.forEach(b => b.classList.add('active'))
    searchTerm = ''
    searchInput.value = ''
    searchClear.hidden = true
    reloadAll()
  }

  function startInlineRename(td: HTMLElement, filePath: string, currentName: string) {
    if (isRenaming) return
    isRenaming = true

    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'inline-rename-input'
    input.value = currentName
    td.innerHTML = ''
    td.appendChild(input)
    input.focus()

    // Select up to, but not including, the extension
    const dotIdx = currentName.lastIndexOf('.')
    input.setSelectionRange(0, dotIdx > 0 ? dotIdx : currentName.length)

    let committed = false   // once commit starts, blur must not cancel

    const fileId = Number(td.closest('tr')?.getAttribute('data-id') ?? 0)
    const markerCount = Number(td.dataset.markerCount ?? 0)

    const restore = () => {
      if (td.isConnected) {
        td.innerHTML = filenameCellInner(fileId, escapeHtml(currentName), markerCount)
      }
    }

    const commit = async () => {
      if (committed) return
      committed = true

      const rawName = input.value.trim()
      // A path separator or an empty name → cancel
      if (!rawName || rawName === currentName || /[\\/:*?"<>|]/.test(rawName)) {
        restore()
        isRenaming = false
        return
      }

      const { ok, error } = await window.ipcRenderer.invoke('penijoy-rename-file', filePath, rawName)
      if (!ok) {
        restore()
        const msg = String(error).includes('ENOENT')
          ? `File not found. It may have been moved or deleted.\n\n${error}`
          : `Rename failed:\n${error}`
        alert(msg)
      } else {
        // Restore td with new filename immediately (watcher will re-render the row later)
        if (td.isConnected) {
          td.innerHTML = filenameCellInner(fileId, escapeHtml(rawName), markerCount)
        }
      }
      isRenaming = false
    }

    const cancel = () => {
      if (committed) return   // ignore cancel while commit is in progress
      restore()
      isRenaming = false
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); commit() }
      if (e.key === 'Escape') { e.preventDefault(); cancel() }
    })
    input.addEventListener('blur', () => {
      // Do not cancel on blur once commit has started
      if (!committed && isRenaming) cancel()
    })
  }

  function callMoviePlayApi(mvNo: string, fileId: string) {
    window.ipcRenderer.invoke('penijoy-record-play', mvNo, fileId).catch(() => {})
  }

  tbody.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement

    // Scene button → open the scene editor in its own window (same path as web /api/scene-editor)
    const sceneBtn = target.closest('.btn-scene')
    if (sceneBtn) {
      const fileIdStr = (sceneBtn as HTMLElement).getAttribute('data-file-id')
      const fileId = fileIdStr ? parseInt(fileIdStr, 10) : NaN
      if (Number.isFinite(fileId)) {
        window.ipcRenderer.invoke('penijoy-open-scene-editor', fileId).catch(() => {})
      }
      return
    }

    // Play button next to mv_id → play with the configured player (Penijoy Player or the system default)
    const mvPlayBtn = target.closest('.btn-mv-play')
    if (mvPlayBtn) {
      const mvNo   = (mvPlayBtn as HTMLElement).getAttribute('data-mv-no')
      const fileId = (mvPlayBtn as HTMLElement).getAttribute('data-file-id')
      const id = fileId ? parseInt(fileId, 10) : NaN
      if (Number.isFinite(id)) {
        window.ipcRenderer.invoke('penijoy-play-library-item', id).catch(() => {})
      }

      // If mv_no is set, only record a play count on the server (fire-and-forget)
      if (mvNo && fileId) callMoviePlayApi(mvNo, fileId)

      return
    }

    // Delete button
    const deleteBtn = target.closest('.btn-delete')
    if (deleteBtn) {
      const row = target.closest('tr') as HTMLTableRowElement | null
      const filePath = row?.getAttribute('data-path')
      if (!filePath) return
      if (await confirmDeleteFile(filePath)) removeLibraryRow(filePath)
      return
    }

    // View button → open movie page in external browser
    const viewBtn = target.closest('.btn-view')
    if (viewBtn) {
      const mvNo = (viewBtn as HTMLElement).getAttribute('data-mv-no')
      if (mvNo) window.ipcRenderer.invoke('penijoy-open-external', `${PENIJOY_BASE}/index.php?link=penijoy/movie/v/${mvNo}`)
      return
    }

    if (isRenaming) return

    const row = target.closest('tr') as HTMLTableRowElement | null
    if (!row) return

    // Open folder link (text inside path cell)
    const folderLink = target.closest('.open-folder-link')
    if (folderLink) {
      const dirPath = row.getAttribute('data-dir')
      if (dirPath) window.ipcRenderer.invoke('penijoy-open-folder', dirPath)
      return
    }

    // Edit button → inline rename
    const editBtn = target.closest('.btn-edit')
    if (editBtn) {
      const filePath = row.getAttribute('data-path')
      const filenameTd = row.querySelector('.col-filename') as HTMLElement | null
      if (filenameTd && filePath) {
        const currentName = (filePath.split('\\').pop() ?? filePath.split('/').pop()) ?? ''
        startInlineRename(filenameTd, filePath, currentName)
      }
    }
  })
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

async function bootstrap() {
  const appEl = document.querySelector<HTMLDivElement>('#app')!
  appEl.innerHTML = ''

  try {
    const { loggedIn, mb_nick, mb_no, version } = await window.ipcRenderer.invoke('penijoy-check-auth')
    if (loggedIn) {
      if (version?.required && isVersionLower(APP_VERSION, version.latest)) {
        await window.ipcRenderer.invoke('penijoy-logout')
        renderLogin()
        showVersionRequiredLoginNotice(version.latest)
        return
      }
      currentMbNo = mb_no ?? null
      await showMenu()
      renderLibrary(mb_nick)
      return
    }
    renderLogin()
  } catch {
    renderLogin()
  }
}

bootstrap()
