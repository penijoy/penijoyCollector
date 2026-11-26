import http from 'node:http'
import { type Session, type BrowserWindow } from 'electron'
import { apiFetch, checkAuthStatus } from './api'
import { getDb, deleteLibraryByPath, getMvIdForDeactivation, getLibraryItemById, getLibraryItemByPath } from '../db'
import { openSceneEditor, notifySceneMarkersRemoved } from './sceneEditor'
import { subscribeMarkerSync, requestMarkerSync, purgeFileMarkers, cancelMarkerSync, countServerMarkers, removeServerMarkers } from './markerSync'
import { deleteProxyCache } from './mediaProxy'
import { unlinkMediaFile } from './unlinkFile'

const PORT = 41321
const isDev = !!process.env['VITE_DEV_SERVER_URL']
const ALLOWED_ORIGIN = isDev ? 'http://192.168.0.104' : 'https://penijoy.com'

let server: http.Server | null = null

// /api/status answers running immediately. isLogin refreshes in the background, and a network failure must not overwrite the previous loggedIn.
let lastLoggedIn = false
let authCheck: Promise<void> | null = null

export type SceneRegisteredEvent = { sc_no: number; type: 'scene' | 'scenePrivate' }
type SceneSyncEvent = SceneRegisteredEvent & { kind: 'registered' | 'deleted'; version: number }

// SSE subscribers for a web detail page (per title) — scene add/delete updates SCENES BOOKMARK immediately
const sceneListeners = new Map<number, Set<(e: SceneSyncEvent) => void>>()
// Per-title scene add/delete counts. The web uses this to tell whether it missed events while off-screen.
const sceneVersions = new Map<number, number>()

function emitScene(mvNo: number, e: Omit<SceneSyncEvent, 'version'>): void {
  const version = (sceneVersions.get(mvNo) ?? 0) + 1
  sceneVersions.set(mvNo, version)
  for (const cb of sceneListeners.get(mvNo) ?? []) cb({ ...e, version })
}

export function notifySceneRegistered(mvNo: number, e: SceneRegisteredEvent): void {
  emitScene(mvNo, { kind: 'registered', ...e })
}

export function notifySceneDeleted(mvNo: number, e: SceneRegisteredEvent): void {
  emitScene(mvNo, { kind: 'deleted', ...e })
}

function setCorsHeaders(res: http.ServerResponse, origin: string | undefined): void {
  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN)
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Vary', 'Origin')
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body)
}

function getFilePathById(id: number): string | null {
  const row = getDb()
    .prepare(`SELECT file_path FROM library WHERE id = ?`)
    .get(id) as { file_path: string } | undefined
  return row?.file_path ?? null
}

function getMovieByMvNo(mvNo: number): { id: number; mv_id: string; mv_no: number; file_path: string; file_name: string; file_size: number }[] {
  return getDb()
    .prepare(
      `SELECT id, mv_id, mv_no, file_path, file_name, file_size
       FROM library
       WHERE mv_no = ? AND status = 'scan_done'`
    )
    .all(mvNo) as { id: number; mv_id: string; mv_no: number; file_path: string; file_name: string; file_size: number }[]
}

export function startLocalServer(
  session: Session,
  getWin: () => BrowserWindow | null,
  deactivateFn: (mvIds: string[]) => Promise<void>,
  playFn: (id: number, startSec?: number, endSec?: number) => Promise<{ ok: boolean; error?: string }>,
): void {
  if (server) return

  server = http.createServer(async (req, res) => {
    const origin = req.headers['origin']
    setCorsHeaders(res, origin)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)

    // ── GET endpoints ────────────────────────────────────────
    if (req.method === 'GET') {
      if (url.pathname === '/api/status') {
        // Free the slot after a timeout so a slow isLogin does not block the next poll.
        authCheck ??= Promise.race([
          checkAuthStatus(session),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
        ])
          .then((auth) => {
            if (auth && !auth.unreachable) lastLoggedIn = auth.loggedIn
          })
          .finally(() => { authCheck = null })
        sendJson(res, { running: true, loggedIn: lastLoggedIn })
        return
      }

      // Web SSO: mint one-time token with collector session cookies
      if (url.pathname === '/api/web-sso/start') {
        try {
          const auth = await checkAuthStatus(session)
          if (!auth.loggedIn) {
            sendJson(res, { ok: false, error: 'not_logged_in' })
            return
          }
          const mintRes = await apiFetch(
            '/index.php?link=page/api/webSsoMint.json',
            { method: 'POST' },
            session
          )
          if (!mintRes.ok) {
            sendJson(res, { ok: false, error: 'mint_http_failed' })
            return
          }
          const mintData = (await mintRes.json()) as { result?: number; token?: string; error?: string }
          if (Number(mintData.result) !== 1 || !mintData.token) {
            sendJson(res, { ok: false, error: mintData.error ?? 'mint_failed' })
            return
          }
          sendJson(res, { ok: true, token: mintData.token })
        } catch (err) {
          sendJson(res, { ok: false, error: String(err) }, 500)
        }
        return
      }

      if (url.pathname === '/api/movie') {
        const mvNoParam = url.searchParams.get('mv_no')
        const mvNo = mvNoParam ? parseInt(mvNoParam, 10) : NaN
        if (isNaN(mvNo)) {
          sendJson(res, { error: 'mv_no is required and must be a number' }, 400)
          return
        }
        sendJson(res, getMovieByMvNo(mvNo))
        return
      }

      if (url.pathname === '/api/play') {
        const idParam = url.searchParams.get('id')
        const id = idParam ? parseInt(idParam, 10) : NaN
        if (isNaN(id)) {
          sendJson(res, { error: 'id is required and must be a number' }, 400)
          return
        }
        const tParam = url.searchParams.get('t')
        const startSec = tParam !== null ? parseFloat(tParam) : NaN
        const endParam = url.searchParams.get('end')
        const endSec = endParam !== null ? parseFloat(endParam) : NaN
        const r = await playFn(
          id,
          Number.isFinite(startSec) && startSec >= 0 ? startSec : undefined,
          Number.isFinite(endSec) && endSec > 0 ? endSec : undefined,
        )
        if (!r.ok) {
          sendJson(res, { error: r.error ?? 'Failed to play' }, r.error === 'File not found' ? 404 : 500)
          return
        }
        sendJson(res, { ok: true })
        return
      }

      // Server marker counts for these files. The web refetches server HTML only when the count differs from what is on screen.
      if (url.pathname === '/api/markers/count') {
        const ids = (url.searchParams.get('ids') ?? '')
          .split(',')
          .map((v) => parseInt(v, 10))
          .filter((id) => Number.isFinite(id) && getFilePathById(id))
        if (!ids.length) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }
        const count = await countServerMarkers(ids)
        if (count === null) {
          sendJson(res, { error: 'Failed to load markers' }, 502)
          return
        }
        sendJson(res, { ok: true, count })
        return
      }

      // When a web detail page (per title, ?ids=fileId,...) connects, start marker sync for each file (.pbf import, capture, upload)
      // and keep the connection until the page closes so markers added or removed in the collector are pushed over SSE.
      // Browsers cap connections per host, so this is one connection per title rather than per file.
      if (url.pathname === '/api/markers/events') {
        const ids = (url.searchParams.get('ids') ?? '')
          .split(',')
          .map((v) => parseInt(v, 10))
          .filter((id) => Number.isFinite(id) && getFilePathById(id))
        if (!ids.length) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        const unsubscribes = ids.map((id) => subscribeMarkerSync(id, (e) => {
          res.write(`event: ${e.type}\ndata: ${JSON.stringify({ ...e, file_id: id })}\n\n`)
        }))
        const ping = setInterval(() => res.write(': ping\n\n'), 30_000)
        res.on('close', () => {
          clearInterval(ping)
          for (const unsubscribe of unsubscribes) unsubscribe()
        })
        for (const id of ids) requestMarkerSync(id, true, true)
        return
      }

      if (url.pathname === '/api/scenes/version') {
        const mvNo = parseInt(url.searchParams.get('mv_no') ?? '', 10)
        if (!Number.isFinite(mvNo) || mvNo <= 0) {
          sendJson(res, { error: 'mv_no is required and must be a number' }, 400)
          return
        }
        sendJson(res, { ok: true, version: sceneVersions.get(mvNo) ?? 0 })
        return
      }

      // Web detail SCENES BOOKMARK — push scenes registered in the collector as registered events (kept until the page closes)
      if (url.pathname === '/api/scenes/events') {
        const mvNo = parseInt(url.searchParams.get('mv_no') ?? '', 10)
        if (!Number.isFinite(mvNo) || mvNo <= 0) {
          sendJson(res, { error: 'mv_no is required and must be a number' }, 400)
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        const cb = (e: SceneSyncEvent) => {
          res.write(`event: ${e.kind}\ndata: ${JSON.stringify({ sc_no: e.sc_no, type: e.type, version: e.version })}\n\n`)
        }
        let set = sceneListeners.get(mvNo)
        if (!set) sceneListeners.set(mvNo, set = new Set())
        set.add(cb)
        const ping = setInterval(() => res.write(': ping\n\n'), 30_000)
        res.on('close', () => {
          clearInterval(ping)
          set!.delete(cb)
          if (!set!.size) sceneListeners.delete(mvNo)
        })
        return
      }

      if (url.pathname === '/api/scene-editor') {
        const idParam = url.searchParams.get('id')
        const id = idParam ? parseInt(idParam, 10) : NaN
        if (isNaN(id)) {
          sendJson(res, { error: 'id is required and must be a number' }, 400)
          return
        }
        const r = await openSceneEditor(id, session)
        if (!r.ok) {
          sendJson(res, { error: r.error ?? 'Failed to open scene editor' }, 404)
          return
        }
        sendJson(res, { ok: true })
        return
      }
    }

    // ── DELETE endpoints ─────────────────────────────────────
    if (req.method === 'DELETE') {
      if (url.pathname === '/api/delete') {
        const idParam = url.searchParams.get('id')
        const id = idParam ? parseInt(idParam, 10) : NaN
        if (isNaN(id)) {
          sendJson(res, { error: 'id is required and must be a number' }, 400)
          return
        }
        const filePath = getFilePathById(id)
        if (!filePath) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }

        // 1) Collect mv_id values to deactivate (query before delete)
        const mvId = getMvIdForDeactivation(filePath)

        // 2) Delete the local file (ENOENT means it is already gone, which is fine)
        const removed = await unlinkMediaFile(filePath)
        if (!removed.ok) {
          sendJson(res, { error: removed.error }, 500)
          return
        }

        // 3) Clean markers (server and screenshots) and the transcode cache, then delete the DB row
        try {
          const item = getLibraryItemByPath(filePath)
          if (item) {
            cancelMarkerSync(item.id)
            await purgeFileMarkers(item)
            deleteProxyCache(item.id)
          }
          deleteLibraryByPath(filePath)
        } catch (dbErr) {
          console.error('[localServer /api/delete] db error:', dbErr)
        }

        // 4) Refresh the renderer UI
        const win = getWin()
        if (win && !win.isDestroyed()) {
          win.webContents.send('watch-files-removed', [{ file_path: filePath }])
        }

        // 5) Server deactivation (fire-and-forget)
        if (mvId) deactivateFn([mvId]).catch(console.error)

        sendJson(res, { ok: true })
        return
      }

      // Delete markers selected on the web detail page (?id=fileId&ms=ms,ms...) on the server.
      // The result is delivered to the web as a deleted event on /api/markers/events.
      if (url.pathname === '/api/markers') {
        const id = parseInt(url.searchParams.get('id') ?? '', 10)
        if (!Number.isFinite(id) || !getLibraryItemById(id)) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }
        const removeMs = (url.searchParams.get('ms') ?? '')
          .split(',')
          .map((v) => parseInt(v, 10))
          .filter((ms) => Number.isFinite(ms))
        const removed = await removeServerMarkers(id, removeMs)
        if (!removed.ok) {
          sendJson(res, { error: removed.error }, removed.auth ? 401 : 502)
          return
        }
        if (removed.removed.length) notifySceneMarkersRemoved(id, removed.removed)
        sendJson(res, { ok: true, removed: removed.removed })
        return
      }
    }

    sendJson(res, { error: 'Not Found' }, 404)
  })

  server.listen(PORT, '127.0.0.1')
}

export function stopLocalServer(): void {
  if (!server) return
  server.close()
  server = null
}
