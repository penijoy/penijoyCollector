import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { app, net, type Session, type BrowserWindow } from 'electron'
import { generate } from 'selfsigned'
import { apiFetch, checkAuthStatus, getCachedMarkerEpsSec, isAuthFailureResponse, notifyAuthFailure } from './api'
import { getDb, deleteLibraryByPath, getMvIdForDeactivation, getLibraryItemById, getLibraryItemByPath, rememberLibraryDuration } from '../db'
import { type NavFilter, openSceneEditor, notifySceneMarkersRemoved } from './sceneEditor'
import { subscribeMarkerSync, requestMarkerSync, purgeFileMarkers, cancelMarkerSync, countServerMarkers, loadEditorMarkers, addServerMarker, removeServerMarkers } from './markerSync'
import { deleteProxyCache, enqueueProxy, listProxyQueue, prepareProxy, type PlaybackCaps } from './mediaProxy'
import { unlinkMediaFile } from './unlinkFile'
import { COLLECTOR_LAN_HEARTBEAT_MS } from '../../src/config'

const PORT = 41321
// LAN players load the site over HTTPS, so they can only call an HTTPS collector. The certificate is self-signed: the Quest accepts its warning once.
const LAN_PORT = 41322
const isDev = !!process.env['VITE_DEV_SERVER_URL']
// localhost:8083 is the dev site on the Quest through adb reverse — WebXR only runs in a secure context (HTTPS or localhost)
const ALLOWED_ORIGINS = isDev ? ['http://192.168.0.104', 'http://localhost:8083'] : ['https://penijoy.com']

// New every run. LAN players (Quest) get it only from the server for the same account, and must send it on every request.
const lanKey = crypto.randomBytes(24).toString('hex')
// The only paths a LAN player may call. Playing on the PC, deleting files, and the scene editor stay loopback-only.
const LAN_PATHS = new Set(['/api/status', '/api/movie', '/api/stream/prepare', '/api/stream', '/api/proxy-queue', '/api/markers/list', '/api/markers', '/api/markers/nav', '/api/duration'])

let server: http.Server | null = null
let lanServer: https.Server | null = null
let lanTimer: ReturnType<typeof setInterval> | null = null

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
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Vary', 'Origin')
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body)
}

function lanAddrs(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n!.address)
}

/** Kept across runs: a new certificate makes the Quest show the warning again. Renewed a month before it expires. */
async function loadLanCert(): Promise<{ key: string; cert: string }> {
  const file = path.join(app.getPath('userData'), 'lan-cert.json')
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { key: string; cert: string }
    if (new Date(new crypto.X509Certificate(saved.cert).validTo).getTime() > Date.now() + 30 * 86400_000) return saved
  } catch { /* missing or unreadable — make a new one */ }
  const notAfterDate = new Date()
  notAfterDate.setDate(notAfterDate.getDate() + 397)
  const pems = await generate([{ name: 'commonName', value: 'Penijoy Collector' }], {
    keyType: 'ec',
    algorithm: 'sha256',
    notAfterDate,
    extensions: [{ name: 'subjectAltName', altNames: lanAddrs().map((ip) => ({ type: 7, ip })) }],
  })
  const tls = { key: pems.private, cert: pems.cert }
  fs.writeFileSync(file, JSON.stringify(tls))
  return tls
}

function getFilePathById(id: number): string | null {
  const row = getDb()
    .prepare(`SELECT file_path FROM library WHERE id = ?`)
    .get(id) as { file_path: string } | undefined
  return row?.file_path ?? null
}

/** vc / ac are the ffprobe codec names the player decodes (from its Media Capabilities check), tb=1 means 10-bit video */
function playbackCaps(url: URL): PlaybackCaps {
  const codecs = (key: string) => (url.searchParams.get(key) ?? '').split(',').filter((c) => /^[a-z0-9]+$/.test(c))
  return { video: codecs('vc'), audio: codecs('ac'), tenBit: url.searchParams.get('tb') === '1' }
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
  playFn: (id: number, startSec?: number, endSec?: number, navMrNo?: number) => Promise<{ ok: boolean; error?: string }>,
  playMarkersFn: (filter: NavFilter) => Promise<{ ok: boolean; error?: string }>,
  navMarkersFn: () => Promise<unknown>,
): void {
  if (server) return

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const origin = req.headers['origin']
    setCorsHeaders(res, origin)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)

    const remote = req.socket.remoteAddress
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      // Where the Quest lands after accepting the certificate warning
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Penijoy Collector</title>'
          + '<body style="font:20px sans-serif;padding:40px;background:#222;color:#eee">'
          + '<p>Penijoy Collector is connected.</p><p>Close this tab, go back to Penijoy and reload the page.</p>')
        return
      }
      if (!LAN_PATHS.has(url.pathname) || url.searchParams.get('key') !== lanKey) {
        sendJson(res, { error: 'Forbidden' }, 403)
        return
      }
    }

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

      // LAN player: pick the original or build the ffmpeg proxy before /api/stream. A full transcode can take minutes,
      // so this is an SSE stream: progress { mode, timeSec, durationSec } … then ready or failed { error }.
      if (url.pathname === '/api/stream/prepare') {
        const id = parseInt(url.searchParams.get('id') ?? '', 10)
        const filePath = Number.isFinite(id) ? getFilePathById(id) : null
        if (!filePath) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        const send = (type: string, data: unknown) => {
          if (!res.writableEnded && !res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        // Closing the player leaves the job in the conversion queue
        try {
          await prepareProxy(id, filePath, (p) => {
            if (p.mode !== 'ready' && p.mode !== 'error') send('progress', p)
          }, { caps: playbackCaps(url) })
          send('ready', {})
        } catch (err) {
          send('failed', { error: String(err) })
        }
        res.end()
        return
      }

      // LAN player conversion queue state (VR marker navigation retries files whose job is done)
      if (url.pathname === '/api/proxy-queue') {
        sendJson(res, { ok: true, jobs: listProxyQueue() })
        return
      }

      // Range streaming through the same media:// handler the scene editor <video> uses (409 until prepared)
      if (url.pathname === '/api/stream') {
        const id = parseInt(url.searchParams.get('id') ?? '', 10)
        if (!Number.isFinite(id)) {
          sendJson(res, { error: 'id is required and must be a number' }, 400)
          return
        }
        const r = await net.fetch(`media://library/${id}?lan=1`, {
          headers: req.headers.range ? { Range: req.headers.range } : {},
        })
        res.writeHead(r.status, Object.fromEntries(r.headers))
        if (!r.body) {
          res.end()
          return
        }
        // The player aborts requests on every seek, so a closed socket is expected here
        await pipeline(Readable.fromWeb(r.body as unknown as NodeReadableStream), res).catch(() => {})
        return
      }

      if (url.pathname === '/api/play-markers') {
        const ids = (key: string) => (url.searchParams.get(key) ?? '')
          .split(',')
          .map((s) => parseInt(s, 10))
          .filter((n) => Number.isFinite(n) && n > 0)
          .slice(0, 200)
        const r = await playMarkersFn({
          actresses: ids('actresses'),
          categories: ids('categories'),
          categoryOp: url.searchParams.get('op') === 'and' ? 'and' : 'or',
        })
        sendJson(res, r.ok ? { ok: true } : { ok: false, error: r.error ?? 'Failed to play' })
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
        const mrNo = parseInt(url.searchParams.get('mr') ?? '', 10)
        const r = await playFn(
          id,
          Number.isFinite(startSec) && startSec >= 0 ? startSec : undefined,
          Number.isFinite(endSec) && endSec > 0 ? endSec : undefined,
          mrNo > 0 ? mrNo : undefined,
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

      // LAN player marker navigation: the scene editor's data (every member marker mapped to a local file_id, actresses, categories)
      if (url.pathname === '/api/markers/nav') {
        sendJson(res, await navMarkersFn())
        return
      }

      // LAN player timeline: the same server markers the scene editor loads (.pbf import included)
      if (url.pathname === '/api/markers/list') {
        const id = parseInt(url.searchParams.get('id') ?? '', 10)
        if (!Number.isFinite(id) || !getLibraryItemById(id)) {
          sendJson(res, { error: 'File not found' }, 404)
          return
        }
        const loaded = await loadEditorMarkers(id)
        if (!loaded.ok) {
          sendJson(res, { error: loaded.error }, loaded.auth ? 401 : 502)
          return
        }
        sendJson(res, { ok: true, epsSec: getCachedMarkerEpsSec(), markers: loaded.rows })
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

    // ── POST endpoints ───────────────────────────────────────
    // LAN player: store the video duration once, when playback has learned it and the library row has none.
    if (req.method === 'POST' && url.pathname === '/api/duration') {
      const id = parseInt(url.searchParams.get('id') ?? '', 10)
      const sec = Math.floor(parseFloat(url.searchParams.get('sec') ?? ''))
      if (!Number.isFinite(id) || !getLibraryItemById(id) || !Number.isFinite(sec) || sec <= 0) {
        sendJson(res, { error: 'Invalid duration' }, 400)
        return
      }
      const saved = rememberLibraryDuration(id, sec)
      if (saved) {
        const libraryWin = getWin()
        if (libraryWin && !libraryWin.isDestroyed()) {
          libraryWin.webContents.send('library-duration-updated', { id, duration_sec: sec })
        }
      }
      sendJson(res, { ok: true })
      return
    }

    // LAN player: ready answers right away (original or cache); otherwise the file is added to the back of the conversion queue
    if (req.method === 'POST' && url.pathname === '/api/proxy-queue') {
      const id = parseInt(url.searchParams.get('id') ?? '', 10)
      const filePath = Number.isFinite(id) ? getFilePathById(id) : null
      if (!filePath) {
        sendJson(res, { error: 'File not found' }, 404)
        return
      }
      try {
        sendJson(res, { ok: true, ready: await enqueueProxy(id, filePath, playbackCaps(url)) })
      } catch (err) {
        sendJson(res, { ok: false, error: String(err) }, 500)
      }
      return
    }

    // LAN player: add a marker (?id=fileId&t=sec). The server snaps to an existing marker within epsSec.
    if (req.method === 'POST' && url.pathname === '/api/markers') {
      const id = parseInt(url.searchParams.get('id') ?? '', 10)
      const timeSec = parseFloat(url.searchParams.get('t') ?? '')
      if (!Number.isFinite(id) || !getLibraryItemById(id)) {
        sendJson(res, { error: 'File not found' }, 404)
        return
      }
      const added = await addServerMarker(id, timeSec)
      if (!added.ok) {
        sendJson(res, { error: added.error }, added.auth ? 401 : 502)
        return
      }
      sendJson(res, { ok: true, ms: Math.round(added.timeSec * 1000), mr_no: added.mr_no, created: added.created })
      return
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
  }

  server = http.createServer(handle)
  server.listen(PORT, '127.0.0.1')

  loadLanCert()
    .then((tls) => {
      if (!server) return
      lanServer = https.createServer(tls, handle)
      lanServer.listen(LAN_PORT, '0.0.0.0')
    })
    .catch((err) => console.error('[localServer] LAN HTTPS certificate failed', err))

  registerCollectorLan(session)
  lanTimer = setInterval(() => registerCollectorLan(session), COLLECTOR_LAN_HEARTBEAT_MS)
}

export function stopLocalServer(): void {
  if (lanTimer) clearInterval(lanTimer)
  lanTimer = null
  lanServer?.close()
  lanServer = null
  if (!server) return
  server.close()
  server = null
}

/** Tell the server where LAN players can reach this collector. Skipped while logged out; a network failure waits for the next heartbeat. */
export async function registerCollectorLan(session: Session): Promise<void> {
  const addrs = lanAddrs()
  if (!addrs.length) return
  try {
    const auth = await checkAuthStatus(session)
    if (!auth.loggedIn) return
    const params = new URLSearchParams()
    for (const addr of addrs) params.append('addrs[]', addr)
    params.append('port', String(LAN_PORT))
    params.append('key', lanKey)
    const res = await apiFetch('/index.php?link=page/api/collectorLan.json', {
      method: 'POST',
      body: params.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }, session)
    if (!res.ok) return
    const data = await res.json() as unknown
    if (isAuthFailureResponse(data)) notifyAuthFailure()
  } catch { /* offline */ }
}
