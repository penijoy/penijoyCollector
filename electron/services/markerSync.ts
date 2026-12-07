import fs from 'node:fs'
import path from 'node:path'
import type { Session } from 'electron'
import {
  getDb,
  getLibraryDurationSec,
  getLibraryItemById,
  markLibraryDurationFailed,
  setLibraryDuration,
  isPbfImported,
  setPbfImported,
  type LibraryItem,
} from '../db'
import { saveMarker, deleteMarker, fetchMarkers, moveMarkerFile, type ServerMarker, type ServerMarkerImage } from './api'
import { captureSceneFrame } from './sceneCapture'
import { probeDurationSec } from './mediaProxy'
import { getScenePbfMarkers } from './sceneEditor'
import { MARKER_SCREENSHOT_MAX_WIDTH } from '../../src/config'

// ─────────────────────────────────────────────────────────────────────────────
// Marker sync
// Marker times come only from the server list_penijoy_marker table. Local scene_markers are not read.
// Per file (library): capture and upload only missing screenshots, and register .pbf once when the server has no markers.
// ─────────────────────────────────────────────────────────────────────────────

export type MarkerSyncEvent =
  | { type: 'started' }
  | { type: 'meta_uploaded'; ms: number; mr_no: number }
  | { type: 'capturing'; ms: number }
  | { type: 'uploaded'; ms: number; mr_no: number; image: ServerMarkerImage | null }
  | { type: 'pending'; ms: number }
  | { type: 'deleted'; ms: number; mr_no: number }
  | { type: 'pbf'; added: number }
  | { type: 'progress'; current: number; total: number }
  | { type: 'done' }

type Deps = {
  session: Session
  getScreenshotDir: () => string
  onCount?: (libraryId: number, count: number) => void
}

type Listed =
  | { ok: true; markers: ServerMarker[] }
  | { ok: false; error: string; auth?: boolean }

let deps: Deps | null = null

export function configureMarkerSync(d: Deps): void {
  deps = d
}

export function markerImagePath(item: LibraryItem, ms: number): string {
  const folder = (item.mv_id?.trim() || `library-${item.id}`).replace(/[<>:"/\\|?*]/g, '_')
  return path.join(deps!.getScreenshotDir(), folder, `${item.file_size}_${ms}.jpg`)
}

// ── Event subscription (SSE) ───────────────────────────────────────────────────
const listeners = new Map<number, Set<(e: MarkerSyncEvent) => void>>()

export function subscribeMarkerSync(libraryId: number, cb: (e: MarkerSyncEvent) => void): () => void {
  let set = listeners.get(libraryId)
  if (!set) listeners.set(libraryId, set = new Set())
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) listeners.delete(libraryId)
  }
}

function emit(libraryId: number, e: MarkerSyncEvent): void {
  for (const cb of listeners.get(libraryId) ?? []) cb(e)
}

// Times deleted while a capture or .pbf upload is in flight. When that save finishes, delete them on the server again.
const droppedMs = new Map<number, Set<number>>()

function markDropped(libraryId: number, ms: number): void {
  let set = droppedMs.get(libraryId)
  if (!set) droppedMs.set(libraryId, set = new Set())
  set.add(ms)
}

function unmarkDropped(libraryId: number, ms: number): void {
  droppedMs.get(libraryId)?.delete(ms)
}

function isDropped(libraryId: number, ms: number): boolean {
  return droppedMs.get(libraryId)?.has(ms) === true
}

const importTails = new Map<number, Promise<unknown>>()

function importPbfQueued(item: LibraryItem): Promise<{ added: number; auth: boolean }> {
  const prev = importTails.get(item.id) ?? Promise.resolve()
  const run = prev.then(() => importPbf(item), () => importPbf(item))
  importTails.set(item.id, run.then(() => {}, () => {}))
  return run
}

// ── Work queue (capture and pbf, one file at a time) ───────────────────────────
type Job = { libraryId: number; captureMissing: boolean; mergePbf: boolean }

const queue: Job[] = []
const cancelled = new Set<number>()
const running = new Set<number>()
let draining = false

/** Cancel in-flight and queued extraction when a file is deleted. */
export function cancelMarkerSync(libraryId: number): void {
  cancelled.add(libraryId)
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].libraryId === libraryId) queue.splice(i, 1)
  }
  emit(libraryId, { type: 'done' })
}

function isCancelled(libraryId: number): boolean {
  return cancelled.has(libraryId) || !getLibraryItemById(libraryId)
}

function finishLive(libraryId: number): void {
  if (running.has(libraryId) || queue.some((j) => j.libraryId === libraryId)) return
  emit(libraryId, { type: 'done' })
}

/** Web detail and scene editor: register .pbf and capture server markers that have no screenshot. Do not upload local markers back to the server. */
export function requestMarkerSync(libraryId: number, captureMissing: boolean, mergePbf = false): void {
  if (!getLibraryItemById(libraryId)) return
  cancelled.delete(libraryId)
  const queued = queue.find((j) => j.libraryId === libraryId)
  if (queued) {
    queued.captureMissing ||= captureMissing
    queued.mergePbf ||= mergePbf
  } else {
    queue.push({ libraryId, captureMissing, mergePbf })
  }
  void drain()
}

async function drain(): Promise<void> {
  if (draining || !deps) return
  draining = true
  try {
    while (queue.length) {
      const job = queue.shift()!
      running.add(job.libraryId)
      let authFailed = false
      try {
        authFailed = await runJob(job)
      } catch (err) {
        console.error('[markerSync] job failed:', err)
      } finally {
        running.delete(job.libraryId)
      }
      if (authFailed) {
        for (const j of queue.splice(0)) emit(j.libraryId, { type: 'done' })
      }
      if (!queue.some((j) => j.libraryId === job.libraryId)) emit(job.libraryId, { type: 'done' })
    }
  } finally {
    draining = false
    if (queue.length) void drain()
  }
}

async function listForItem(item: LibraryItem): Promise<Listed> {
  if (!deps) return { ok: false, error: 'Marker sync is not ready' }
  if (!item.mv_no) return { ok: true, markers: [] }
  const listed = await fetchMarkers(deps.session, item.mv_no)
  if (!listed.ok) return { ok: false, error: listed.error, auth: listed.auth }
  return { ok: true, markers: listed.markers.filter((m) => m.src_file_size_bytes === item.file_size) }
}

async function markerSavePayload(item: LibraryItem, ms: number): Promise<{
  mv_no: number
  src_file_size_bytes: number
  mr_time_ms: number
  src_duration_sec?: number
}> {
  let durationSec = getLibraryDurationSec(item.id)
  if (durationSec === 0 && fs.existsSync(item.file_path)) {
    const dur = await probeDurationSec(item.file_path)
    const sec = dur != null && dur > 0 ? Math.floor(dur) : 0
    if (sec > 0) {
      setLibraryDuration(item.id, sec)
      durationSec = sec
    } else {
      markLibraryDurationFailed([item.id])
    }
  }
  if (durationSec < 0) durationSec = 0
  return {
    mv_no: item.mv_no!,
    src_file_size_bytes: item.file_size,
    mr_time_ms: ms,
    ...(durationSec > 0 ? { src_duration_sec: durationSec } : {}),
  }
}

function markerTimes(markers: ServerMarker[]): number[] {
  return markers.map((m) => m.mr_time_ms / 1000).sort((a, b) => a - b)
}

function editorMarkerRows(markers: ServerMarker[]): { ms: number; mr_no: number; categoryCount: number; rating: number }[] {
  return markers.map((m) => ({
    ms: m.mr_time_ms,
    mr_no: m.mr_no,
    categoryCount: Math.max(0, Math.round(Number(m.category_count ?? 0))),
    rating: Math.max(0, Math.min(10, Math.round(Number(m.user_rating ?? 0)))),
  }))
}

async function readMarkerImage(item: LibraryItem, ms: number): Promise<Buffer | undefined> {
  const imagePath = markerImagePath(item, ms)
  if (!fs.existsSync(imagePath)) return undefined
  try {
    return await fs.promises.readFile(imagePath)
  } catch {
    return undefined
  }
}

async function captureMarkerImage(item: LibraryItem, ms: number): Promise<Buffer | undefined> {
  if (!fs.existsSync(item.file_path)) return undefined
  const imagePath = markerImagePath(item, ms)
  try {
    const buf = await captureSceneFrame(item.file_path, ms / 1000, { maxWidth: MARKER_SCREENSHOT_MAX_WIDTH })
    await fs.promises.mkdir(path.dirname(imagePath), { recursive: true })
    await fs.promises.writeFile(imagePath, buf)
    return buf
  } catch (err) {
    console.error('[markerSync] capture failed:', item.file_path, ms, err instanceof Error ? err.message : err)
    return undefined
  }
}

function unlinkMarkerImage(item: LibraryItem, ms: number): void {
  fs.promises.unlink(markerImagePath(item, ms)).catch(() => {})
}

/**
 * Upload .pbf times only when the server has no markers for this file.
 * If the server already has them, do not import (record the flag only).
 * If the flag is set but the server is empty (for example after a delete), register again.
 */
async function importPbf(item: LibraryItem): Promise<{ added: number; auth: boolean }> {
  if (!deps || !item.mv_no) return { added: 0, auth: false }
  const times = getScenePbfMarkers(item.id)
  if (!times.length) return { added: 0, auth: false }
  const listed = await listForItem(item)
  if (!listed.ok) return { added: 0, auth: listed.auth === true }
  // Do not mix in .pbf if this file already has even one size-matched marker
  if (listed.markers.length > 0) {
    if (!isPbfImported(item.id)) setPbfImported(item.id)
    return { added: 0, auth: false }
  }

  const pbfMs = [...new Set(times.map((t) => Math.round(t * 1000)))]
  let added = 0
  let failed = false
  for (let step = 0; step < pbfMs.length; step++) {
    const ms = pbfMs[step]!
    if (isCancelled(item.id)) return { added, auth: false }
    if (isDropped(item.id, ms)) continue
    emit(item.id, { type: 'progress', current: step + 1, total: pbfMs.length })
    const image = await readMarkerImage(item, ms)
    const r = await saveMarker(deps.session, await markerSavePayload(item, ms), image)
    if (isCancelled(item.id) || isDropped(item.id, ms)) {
      if (r.ok) void deleteMarker(deps.session, { mr_no: r.mr_no })
      if (isCancelled(item.id)) return { added, auth: false }
      continue
    }
    if (!r.ok) {
      failed = true
      emit(item.id, { type: 'pending', ms })
      if (r.auth) return { added, auth: true }
      continue
    }
    added++
    if (image) emit(item.id, { type: 'uploaded', ms, mr_no: r.mr_no, image: r.image })
    else emit(item.id, { type: 'meta_uploaded', ms, mr_no: r.mr_no })
  }
  if (!failed) setPbfImported(item.id)
  return { added, auth: false }
}

/** Capture and upload only server markers that have no image. @returns auth failure */
async function captureMissingImages(item: LibraryItem): Promise<boolean> {
  if (!deps || !item.mv_no) return false
  const listed = await listForItem(item)
  if (!listed.ok) return listed.auth === true
  const missing = listed.markers.filter((m) => !m.image)
  let captureFails = 0
  let index = 0
  for (const marker of missing) {
    if (isCancelled(item.id)) return false
    const ms = marker.mr_time_ms
    if (isDropped(item.id, ms)) continue
    emit(item.id, { type: 'progress', current: ++index, total: missing.length })
    let image = await readMarkerImage(item, ms)
    if (!image && captureFails < 2) {
      emit(item.id, { type: 'capturing', ms })
      image = await captureMarkerImage(item, ms)
      if (!image) {
        captureFails++
        emit(item.id, { type: 'pending', ms })
        continue
      }
      captureFails = 0
    }
    if (!image) {
      emit(item.id, { type: 'pending', ms })
      continue
    }
    const r = await saveMarker(deps.session, {
      mv_no: item.mv_no,
      src_file_size_bytes: item.file_size,
      mr_time_ms: ms,
    }, image)
    if (isCancelled(item.id) || isDropped(item.id, ms)) {
      if (r.ok && isDropped(item.id, ms)) void deleteMarker(deps.session, { mr_no: r.mr_no })
      if (isCancelled(item.id)) return false
      continue
    }
    if (!r.ok) {
      emit(item.id, { type: 'pending', ms })
      if (r.auth) return true
      continue
    }
    emit(item.id, { type: 'uploaded', ms, mr_no: r.mr_no, image: r.image })
  }
  return false
}

async function runJob(job: Job): Promise<boolean> {
  if (!deps || isCancelled(job.libraryId)) return false
  const item = getLibraryItemById(job.libraryId)
  if (!item?.mv_no) return false
  // Tell the page before listForItem (markerList + media) so the web "Checking…" label does not stick through a long wait.
  emit(item.id, { type: 'started' })

  if (job.mergePbf) {
    const pbf = await importPbfQueued(item)
    emit(item.id, { type: 'pbf', added: pbf.added })
    if (pbf.auth) return true
    if (pbf.added) {
      const listed = await listForItem(item)
      if (listed.ok) deps.onCount?.(item.id, listed.markers.length)
    }
  }
  if (job.captureMissing) return captureMissingImages(item)
  return false
}

/**
 * For the scene editor. Returns server markers only. If there are none, register .pbf on the server and queue screenshot capture.
 */
export async function loadEditorMarkers(libraryId: number): Promise<
  | { ok: true; times: number[]; rows: { ms: number; mr_no: number; categoryCount: number; rating: number }[]; pbfAdded: number }
  | { ok: false; error: string; auth?: boolean }
> {
  const item = getLibraryItemById(libraryId)
  if (!item) return { ok: false, error: 'File not found' }
  if (!item.mv_no) return { ok: true, times: [], rows: [], pbfAdded: 0 }
  const pbf = await importPbfQueued(item)
  if (pbf.auth) return { ok: false, error: 'Session expired', auth: true }
  const listed = await listForItem(item)
  if (!listed.ok) return { ok: false, error: listed.error, auth: listed.auth }
  if (pbf.added) emit(item.id, { type: 'pbf', added: pbf.added })
  deps?.onCount?.(item.id, listed.markers.length)
  requestMarkerSync(libraryId, true, false)
  return {
    ok: true,
    times: markerTimes(listed.markers),
    rows: editorMarkerRows(listed.markers),
    pbfAdded: pbf.added,
  }
}

export async function addServerMarker(libraryId: number, timeSec: number): Promise<
  | { ok: true; timeSec: number; mr_no: number; count: number; created: boolean }
  | { ok: false; error: string; auth?: boolean }
> {
  if (!deps) return { ok: false, error: 'Marker sync is not ready' }
  const item = getLibraryItemById(libraryId)
  if (!item) return { ok: false, error: 'File not found' }
  if (!item.mv_no) return { ok: false, error: 'Movie is not linked yet' }
  const ms = Math.round(timeSec * 1000)
  if (!Number.isFinite(ms) || ms < 0) return { ok: false, error: 'Invalid time' }
  unmarkDropped(libraryId, ms)

  // Save the row first. The server snaps to an existing marker within eps and returns created.
  const r = await saveMarker(deps.session, await markerSavePayload(item, ms))
  if (!r.ok) return { ok: false, error: r.error, auth: r.auth }
  const finalMs = Number.isFinite(r.mr_time_ms) ? Number(r.mr_time_ms) : ms
  const created = r.created === true
  if (isCancelled(item.id) || isDropped(item.id, ms) || isDropped(item.id, finalMs)) {
    if (created) void deleteMarker(deps.session, { mr_no: r.mr_no })
    return { ok: false, error: 'Cancelled' }
  }

  const session = deps.session
  const mrNo = r.mr_no
  const mvNo = item.mv_no
  const fileSize = item.file_size
  void (async () => {
    const dropped = () => isCancelled(item.id) || isDropped(item.id, ms) || isDropped(item.id, finalMs)
    const countTask = listForItem(item).then((listed) => {
      if (listed.ok) deps?.onCount?.(item.id, listed.markers.length)
    })
    try {
      if (dropped()) {
        if (created) void deleteMarker(session, { mr_no: mrNo })
        return
      }
      emit(item.id, { type: 'capturing', ms: finalMs })
      const image = (await readMarkerImage(item, finalMs)) ?? (await captureMarkerImage(item, finalMs))
      if (dropped()) {
        if (created) void deleteMarker(session, { mr_no: mrNo })
        return
      }
      if (!image) {
        emit(item.id, { type: 'meta_uploaded', ms: finalMs, mr_no: mrNo })
        emit(item.id, { type: 'pending', ms: finalMs })
        return
      }
      const uploaded = await saveMarker(session, {
        mv_no: mvNo,
        src_file_size_bytes: fileSize,
        mr_time_ms: finalMs,
      }, image)
      if (dropped()) {
        if (uploaded.ok) void deleteMarker(session, { mr_no: uploaded.mr_no })
        else if (created) void deleteMarker(session, { mr_no: mrNo })
        return
      }
      if (!uploaded.ok) {
        emit(item.id, { type: 'meta_uploaded', ms: finalMs, mr_no: mrNo })
        emit(item.id, { type: 'pending', ms: finalMs })
        return
      }
      emit(item.id, { type: 'uploaded', ms: finalMs, mr_no: uploaded.mr_no, image: uploaded.image })
    } catch (err) {
      console.error('[markerSync] image upload failed:', item.file_path, finalMs, err)
      if (!dropped()) emit(item.id, { type: 'pending', ms: finalMs })
    } finally {
      await countTask
      finishLive(item.id)
    }
  })()

  return { ok: true, timeSec: finalMs / 1000, mr_no: mrNo, count: 0, created }
}

export async function removeServerMarkers(libraryId: number, msList: number[]): Promise<
  | { ok: true; removed: number[]; count: number }
  | { ok: false; error: string; auth?: boolean }
> {
  if (!deps) return { ok: false, error: 'Marker sync is not ready' }
  const item = getLibraryItemById(libraryId)
  if (!item) return { ok: false, error: 'File not found' }
  const want = new Set(msList.filter((ms) => Number.isFinite(ms)))
  for (const ms of want) markDropped(libraryId, ms)
  if (!item.mv_no || !want.size) {
    finishLive(libraryId)
    return { ok: true, removed: [], count: 0 }
  }
  const listed = await listForItem(item)
  if (!listed.ok) {
    for (const ms of want) unmarkDropped(libraryId, ms)
    return { ok: false, error: listed.error, auth: listed.auth }
  }

  const removed: number[] = []
  for (const marker of listed.markers) {
    if (!want.has(marker.mr_time_ms)) continue
    if (isCancelled(item.id)) break
    const r = await deleteMarker(deps.session, { mr_no: marker.mr_no })
    if (!r.ok) {
      unmarkDropped(libraryId, marker.mr_time_ms)
      return { ok: false, error: r.error, auth: r.auth }
    }
    unlinkMarkerImage(item, marker.mr_time_ms)
    emit(item.id, { type: 'deleted', ms: marker.mr_time_ms, mr_no: marker.mr_no })
    removed.push(marker.mr_time_ms)
  }
  const count = listed.markers.length - removed.length
  deps.onCount?.(item.id, count)
  finishLive(item.id)
  return { ok: true, removed, count }
}

/** Server marker counts for the requested files. The same title and file size is counted once. null if the lookup fails. */
export async function countServerMarkers(libraryIds: number[]): Promise<number | null> {
  if (!deps) return null
  const items = [...new Set(libraryIds.filter((id) => Number.isInteger(id) && id > 0))]
    .map((id) => getLibraryItemById(id))
    .filter((item): item is LibraryItem => !!item?.mv_no)
  if (!items.length) return 0
  const byMovie = new Map<number, Set<number>>()
  for (const item of items) {
    let sizes = byMovie.get(item.mv_no!)
    if (!sizes) byMovie.set(item.mv_no!, sizes = new Set())
    sizes.add(item.file_size)
  }
  let count = 0
  for (const [mvNo, sizes] of byMovie) {
    const listed = await fetchMarkers(deps.session, mvNo)
    if (!listed.ok) return null
    for (const marker of listed.markers) {
      if (sizes.has(marker.src_file_size_bytes)) count++
    }
  }
  return count
}

/**
 * When a file is deleted, clear server markers (every marker for this title and file size) and local screenshots. Call this before deleting the library row.
 * Server markers and screenshots are keyed by title + file size, so skip cleanup if another copy of the same size is still in the library.
 */
export async function purgeFileMarkers(item: LibraryItem): Promise<void> {
  if (!deps) return
  const copy = getDb().prepare(
    'SELECT 1 FROM library WHERE mv_no = ? AND file_size = ? AND id != ? LIMIT 1'
  ).get(item.mv_no, item.file_size, item.id)
  if (copy) return

  const dir = path.dirname(markerImagePath(item, 0))
  fs.promises.readdir(dir).then((names) => {
    for (const name of names) {
      if (name.startsWith(`${item.file_size}_`)) fs.promises.unlink(path.join(dir, name)).catch(() => {})
    }
  }).catch(() => {})

  if (!item.mv_no) return
  const r = await deleteMarker(deps.session, { mv_no: item.mv_no, src_file_size_bytes: item.file_size })
  if (!r.ok) console.error('[markerSync] server marker purge failed:', item.file_path, r.error)
}

/**
 * The original was replaced by its encode, so the file size changed: move server markers / scenes and local screenshots
 * to the new size. `before` is the row as it was before the swap. Skipped while another copy still has the old size.
 */
export async function moveFileMarkers(before: LibraryItem, newSize: number, durationSec: number): Promise<void> {
  if (!deps || !before.mv_no || before.file_size === newSize) return
  const copy = getDb().prepare(
    'SELECT 1 FROM library WHERE mv_no = ? AND file_size = ? AND id != ? LIMIT 1'
  ).get(before.mv_no, before.file_size, before.id)
  if (copy) return

  const dir = path.dirname(markerImagePath(before, 0))
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  for (const name of names) {
    if (!name.startsWith(`${before.file_size}_`)) continue
    const moved = `${newSize}_${name.slice(`${before.file_size}_`.length)}`
    await fs.promises.rename(path.join(dir, name), path.join(dir, moved)).catch(() => {})
  }

  const r = await moveMarkerFile(deps.session, {
    mv_no: before.mv_no,
    from_size: before.file_size,
    to_size: newSize,
    src_duration_sec: durationSec,
  })
  if (!r.ok) console.error('[markerSync] server marker move failed:', before.file_path, r.error)
}
