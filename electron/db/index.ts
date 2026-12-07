import path from 'node:path'
import Database from 'better-sqlite3'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS _schema (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS scan_roots (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL UNIQUE, dir_path TEXT NOT NULL, file_name TEXT NOT NULL, file_size INTEGER NOT NULL DEFAULT 0, mv_id TEXT, mv_no INTEGER, status TEXT NOT NULL DEFAULT 'scan_pending' CHECK (status IN ('scan_pending', 'scan_done', 'no_result', 'no_mv_id')), scanned_at TEXT NOT NULL DEFAULT (datetime('now')), synced_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_library_file_path ON library(file_path);
CREATE INDEX IF NOT EXISTS idx_library_dir_path ON library(dir_path);
CREATE INDEX IF NOT EXISTS idx_library_mv_id ON library(mv_id);
CREATE INDEX IF NOT EXISTS idx_library_mv_no ON library(mv_no);
CREATE INDEX IF NOT EXISTS idx_library_status ON library(status);
CREATE INDEX IF NOT EXISTS idx_library_status_mvid ON library(status, mv_id);
CREATE TABLE IF NOT EXISTS scene_markers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id INTEGER NOT NULL,
  time_sec REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scene_markers_library_time ON scene_markers(library_id, time_sec);
CREATE INDEX IF NOT EXISTS idx_scene_markers_library_id ON scene_markers(library_id);
CREATE TABLE IF NOT EXISTS scene_editor_state (
  library_id INTEGER PRIMARY KEY,
  cut_start_sec REAL NOT NULL DEFAULT 0,
  cut_end_sec REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`

const MIGRATIONS = [
  // v1: add the file_size column (compatible with existing DBs)
  `ALTER TABLE library ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0`,
  // v2: scene editor markers + cut state
  `CREATE TABLE IF NOT EXISTS scene_markers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    library_id INTEGER NOT NULL,
    time_sec REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_scene_markers_library_time ON scene_markers(library_id, time_sec)`,
  `CREATE INDEX IF NOT EXISTS idx_scene_markers_library_id ON scene_markers(library_id)`,
  `CREATE TABLE IF NOT EXISTS scene_editor_state (
    library_id INTEGER PRIMARY KEY,
    cut_start_sec REAL NOT NULL DEFAULT 0,
    cut_end_sec REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // v3: marker server sync (server_mk_no: server mk_no, deleted: tombstone waiting for server delete)
  `ALTER TABLE scene_markers ADD COLUMN server_mk_no INTEGER`,
  `ALTER TABLE scene_markers ADD COLUMN meta_synced INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scene_markers ADD COLUMN image_synced INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scene_markers ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`,
  // v4: flag that the file's .pbf markers have been imported once
  `ALTER TABLE library ADD COLUMN pbf_imported INTEGER NOT NULL DEFAULT 0`,
  // v5: probed full duration in seconds. 0 = not probed, -1 = probe failed
  `ALTER TABLE library ADD COLUMN duration_sec INTEGER NOT NULL DEFAULT 0`,
]

let db: Database.Database | null = null

export type LibraryItem = {
  id: number
  file_path: string
  dir_path: string
  file_name: string
  file_size: number
  duration_sec?: number
  mv_id: string | null
  mv_no: number | null
  status: string
  scanned_at: string
  synced_at: string | null
  marker_count?: number
}

export function initDb(dbPath: string): void {
  if (db) return
  db = new Database(dbPath)
  db.exec(SCHEMA)
  // Performance PRAGMAs — applied after the schema exists (separate calls for Windows compatibility)
  try { db.pragma('journal_mode=WAL') } catch { /* ignore if WAL is unsupported */ }
  db.pragma('synchronous=NORMAL')
  db.pragma('cache_size=-32000')
  db.pragma('temp_store=MEMORY')
  // Run the migration when an existing DB is missing the column
  for (const sql of MIGRATIONS) {
    try { db.exec(sql) } catch { /* ignore if it already exists */ }
  }
}

export function getDb(): Database.Database {
  if (!db) throw new Error('DB not initialized')
  return db
}

export function insertLibraryItem(
  item: {
    file_path: string
    dir_path: string
    file_name: string
    file_size: number
    mv_id: string | null
    mv_no: number | null
    status: string
  }
): LibraryItem {
  const ins = getDb().prepare(`
    INSERT INTO library (file_path, dir_path, file_name, file_size, mv_id, mv_no, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET dir_path=excluded.dir_path, file_name=excluded.file_name,
      duration_sec=CASE WHEN library.file_size != excluded.file_size THEN 0 ELSE library.duration_sec END,
      file_size=excluded.file_size, mv_id=excluded.mv_id,
      mv_no=CASE WHEN status = 'scan_done' THEN mv_no ELSE excluded.mv_no END,
      status=CASE WHEN status = 'scan_done' THEN status ELSE excluded.status END,
      scanned_at=datetime('now'), updated_at=datetime('now')
  `)
  ins.run(item.file_path, item.dir_path, item.file_name, item.file_size, item.mv_id, item.mv_no, item.status)
  const row = getDb().prepare('SELECT id, file_path, dir_path, file_name, file_size, mv_id, mv_no, status, scanned_at, synced_at FROM library WHERE file_path = ?').get(item.file_path)
  return row as LibraryItem
}

type BatchItem = {
  file_path: string
  dir_path: string
  file_name: string
  file_size: number
  mv_id: string | null
  status: string
}

export function batchInsertLibrary(items: BatchItem[]): void {
  if (!items.length) return
  const stmt = getDb().prepare(`
    INSERT INTO library (file_path, dir_path, file_name, file_size, mv_id, mv_no, status)
    VALUES (?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(file_path) DO UPDATE SET dir_path=excluded.dir_path, file_name=excluded.file_name,
      duration_sec=CASE WHEN library.file_size != excluded.file_size THEN 0 ELSE library.duration_sec END,
      file_size=excluded.file_size, mv_id=excluded.mv_id,
      mv_no=CASE WHEN status = 'scan_done' THEN mv_no ELSE excluded.mv_no END,
      status=CASE WHEN status = 'scan_done' THEN status ELSE excluded.status END,
      scanned_at=datetime('now'), updated_at=datetime('now')
  `)
  getDb().transaction((rows: BatchItem[]) => {
    for (const r of rows) stmt.run(r.file_path, r.dir_path, r.file_name, r.file_size, r.mv_id, r.status)
  })(items)
}

export function getLibraryPage(limit: number, offset: number): LibraryItem[] {
  const stmt = getDb().prepare(`
    SELECT id, file_path, dir_path, file_name, file_size, duration_sec, mv_id, mv_no, status, scanned_at, synced_at
    FROM library ORDER BY id DESC LIMIT ? OFFSET ?
  `)
  return stmt.all(limit, offset) as LibraryItem[]
}

export function getLibraryCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) as c FROM library').get() as { c: number }
  return row.c
}

export function searchLibrary(
  term: string,
  statuses: string[],
  limit: number,
  offset: number
): { items: LibraryItem[]; total: number } {
  if (!statuses.length) return { items: [], total: 0 }
  const like = `%${term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
  const ph = statuses.map(() => '?').join(',')
  const items = getDb().prepare(`
    SELECT id, file_path, dir_path, file_name, file_size, duration_sec, mv_id, mv_no, status, scanned_at, synced_at
    FROM library
    WHERE (mv_id LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR dir_path LIKE ? ESCAPE '\\')
      AND status IN (${ph})
    ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(like, like, like, ...statuses, limit, offset) as LibraryItem[]

  const row = getDb().prepare(`
    SELECT COUNT(*) as c FROM library
    WHERE (mv_id LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR dir_path LIKE ? ESCAPE '\\')
      AND status IN (${ph})
  `).get(like, like, like, ...statuses) as { c: number }

  return { items, total: row.c }
}

export function getLibraryStatusCounts(): Record<string, number> {
  const rows = getDb().prepare(
    `SELECT status, COUNT(*) as c FROM library GROUP BY status`
  ).all() as { status: string; c: number }[]
  const result: Record<string, number> = {}
  for (const r of rows) result[r.status] = r.c
  return result
}

export function deleteLibraryByPath(filePath: string): void {
  const item = getLibraryItemByPath(filePath)
  if (item) deleteSceneEditorData(item.id)
  getDb().prepare('DELETE FROM library WHERE file_path = ?').run(filePath)
}

export function clearLibrary(): void {
  getDb().exec('DELETE FROM scene_markers')
  getDb().exec('DELETE FROM scene_editor_state')
  getDb().exec('DELETE FROM library')
}

export function getPendingMvIds(): string[] {
  const rows = getDb().prepare(
    `SELECT DISTINCT mv_id FROM library WHERE status = 'scan_pending' AND mv_id IS NOT NULL`
  ).all() as { mv_id: string }[]
  return rows.map(r => r.mv_id)
}

export function getStaleNoResultMvIds(): string[] {
  const rows = getDb().prepare(
    `SELECT DISTINCT mv_id FROM library WHERE status = 'no_result' AND mv_id IS NOT NULL AND (synced_at IS NULL OR synced_at < datetime('now', '-7 days'))`
  ).all() as { mv_id: string }[]
  return rows.map(r => r.mv_id)
}

export function getLibraryItemByPath(filePath: string): LibraryItem | null {
  const row = getDb().prepare(
    `SELECT id, file_path, dir_path, file_name, file_size, mv_id, mv_no, status, scanned_at, synced_at FROM library WHERE file_path = ?`
  ).get(filePath)
  return (row as LibraryItem) ?? null
}

export function getLibraryItemById(id: number): LibraryItem | null {
  const row = getDb().prepare(
    `SELECT id, file_path, dir_path, file_name, file_size, mv_id, mv_no, status, scanned_at, synced_at FROM library WHERE id = ?`
  ).get(id)
  return (row as LibraryItem) ?? null
}

/** Stored seconds. 0 = not measured, -1 = probe failed, above 0 = duration. */
export function getLibraryDurationSec(id: number): number {
  const row = getDb().prepare('SELECT duration_sec FROM library WHERE id = ?').get(id) as { duration_sec?: number } | undefined
  return row?.duration_sec ?? 0
}

export function setLibraryDuration(id: number, durationSec: number): void {
  getDb().prepare(
    `UPDATE library SET duration_sec = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(durationSec, id)
}

/** The original was swapped for its encode: same row (id), new path, size and duration. */
export function replaceLibraryFile(id: number, filePath: string, fileSize: number, durationSec: number): void {
  getDb().prepare(
    `UPDATE library SET file_path = ?, dir_path = ?, file_name = ?, file_size = ?, duration_sec = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(filePath, path.dirname(filePath), path.basename(filePath), fileSize, durationSec > 0 ? durationSec : 0, id)
}

/** Store a playback duration once. Returns false when the row already has one. */
export function rememberLibraryDuration(id: number, durationSec: number): boolean {
  const sec = Math.floor(durationSec)
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(sec) || sec <= 0) return false
  if (getLibraryDurationSec(id) > 0) return false
  setLibraryDuration(id, sec)
  return true
}

export function markLibraryDurationFailed(ids: number[]): void {
  if (!ids.length) return
  const stmt = getDb().prepare(
    `UPDATE library SET duration_sec = -1, updated_at = datetime('now') WHERE id = ?`
  )
  getDb().transaction((rows: number[]) => {
    for (const id of rows) stmt.run(id)
  })(ids)
}

export function resetLibraryItemToPending(
  filePath: string,
  data: { dir_path: string; file_name: string; file_size: number; mv_id: string | null }
): LibraryItem {
  const status = data.mv_id ? 'scan_pending' : 'no_mv_id'
  const result = getDb().prepare(
    `UPDATE library SET dir_path=?, file_name=?,
     duration_sec=CASE WHEN file_size != ? THEN 0 ELSE duration_sec END,
     file_size=?, mv_id=?, mv_no=NULL,
     status=?, synced_at=NULL, updated_at=datetime('now')
     WHERE file_path=?`
  ).run(data.dir_path, data.file_name, data.file_size, data.file_size, data.mv_id, status, filePath)

  if (result.changes === 0) {
    return insertLibraryItem({
      file_path: filePath,
      dir_path: data.dir_path,
      file_name: data.file_name,
      file_size: data.file_size,
      mv_id: data.mv_id,
      mv_no: null,
      status,
    })
  }
  return getDb().prepare(
    `SELECT id, file_path, dir_path, file_name, file_size, mv_id, mv_no, status, scanned_at, synced_at FROM library WHERE file_path = ?`
  ).get(filePath) as LibraryItem
}

export function syncFromServerLibrary(
  items: { mv_id: string; mv_no: number }[]
): void {
  const update = getDb().prepare(
    `UPDATE library SET status = 'scan_done', mv_no = ?, synced_at = datetime('now'), updated_at = datetime('now')
     WHERE mv_id = ? AND status != 'no_mv_id'`
  )

  // scan_done rows missing from the server → reset to scan_pending
  const reset = getDb().prepare(
    `UPDATE library SET status = 'scan_pending', mv_no = NULL, synced_at = NULL, updated_at = datetime('now')
     WHERE status = 'scan_done' AND mv_id IS NOT NULL AND mv_id NOT IN (SELECT value FROM json_each(?))`
  )

  const serverMvIds = JSON.stringify(items.map(i => i.mv_id))

  const run = getDb().transaction(() => {
    for (const item of items) update.run(item.mv_no, item.mv_id)
    if (items.length > 0) reset.run(serverMvIds)
    // Skip the reset when items is empty (API error, etc.) so status is not changed for nothing
  })
  run()
}

export function getLibraryItemsByMvIds(mvIds: string[]): LibraryItem[] {
  if (!mvIds.length) return []
  const placeholders = mvIds.map(() => '?').join(',')
  return getDb().prepare(
    `SELECT id, file_path, dir_path, file_name, file_size, duration_sec, mv_id, mv_no, status, scanned_at, synced_at
     FROM library WHERE mv_id IN (${placeholders})`
  ).all(...mvIds) as LibraryItem[]
}

export function batchSetMovieActive(
  results: { mv_id: string; mv_no: number }[],
  requestedMvIds: string[]
): void {
  const foundMap = new Map<string, number>()
  for (const r of results) foundMap.set(r.mv_id, r.mv_no)

  const updateDone  = getDb().prepare(
    `UPDATE library SET status = 'scan_done', mv_no = ?, synced_at = datetime('now'), updated_at = datetime('now') WHERE mv_id = ?`
  )
  const updateNoResult = getDb().prepare(
    `UPDATE library SET status = 'no_result', synced_at = datetime('now'), updated_at = datetime('now') WHERE mv_id = ?`
  )

  const run = getDb().transaction(() => {
    for (const mvId of requestedMvIds) {
      if (foundMap.has(mvId)) {
        updateDone.run(foundMap.get(mvId)!, mvId)
      } else {
        updateNoResult.run(mvId)
      }
    }
  })
  run()
}

export function deleteLibraryByRoot(rootPath: string): number {
  const sep = rootPath.endsWith('\\') || rootPath.endsWith('/') ? '' : '\\'
  const escaped = (rootPath + sep).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
  const ids = getDb().prepare(
    `SELECT id FROM library WHERE file_path LIKE ? ESCAPE '\\'`
  ).all(escaped + '%') as { id: number }[]
  for (const r of ids) deleteSceneEditorData(r.id)
  const stmt = getDb().prepare(
    `DELETE FROM library WHERE file_path LIKE ? ESCAPE '\\'`
  )
  const result = stmt.run(escaped + '%')
  return result.changes as number
}

function rootToLikePattern(rootPath: string): string {
  const sep = rootPath.endsWith('\\') || rootPath.endsWith('/') ? '' : '\\'
  return (rootPath + sep).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_') + '%'
}

/**
 * mv_id to deactivate on the server when a single file is deleted.
 * Returned only when that file is scan_done and no other file shares the same mv_id.
 */
export function getMvIdForDeactivation(filePath: string): string | null {
  const item = getDb().prepare(
    `SELECT mv_id FROM library WHERE file_path = ? AND status = 'scan_done' AND mv_id IS NOT NULL`
  ).get(filePath) as { mv_id: string } | null
  if (!item) return null
  const other = getDb().prepare(
    `SELECT 1 FROM library WHERE mv_id = ? AND file_path != ? LIMIT 1`
  ).get(item.mv_id, filePath)
  return other ? null : item.mv_id
}

/**
 * mv_id list to deactivate on the server when a folder is removed.
 * Only rows that are scan_done inside removedRootPaths and whose mv_id does not exist in any other folder.
 */
export function getScanDoneMvIdsToDeactivate(removedRootPaths: string[]): string[] {
  if (!removedRootPaths.length) return []

  const patterns    = removedRootPaths.map(rootToLikePattern)
  const inRemoved    = patterns.map(() => `a.file_path LIKE ? ESCAPE '\\'`).join(' OR ')
  const notInRemoved = patterns.map(() => `b.file_path NOT LIKE ? ESCAPE '\\'`).join(' AND ')

  // NOT EXISTS + idx_library_mv_id short-circuits: stop as soon as the same mv_id
  // exists on another path, which is much faster than collecting the full NOT IN set
  const sql = `
    SELECT DISTINCT a.mv_id FROM library a
    WHERE a.status = 'scan_done'
      AND a.mv_id IS NOT NULL
      AND (${inRemoved})
      AND NOT EXISTS (
        SELECT 1 FROM library b
        WHERE b.mv_id = a.mv_id
          AND (${notInRemoved})
      )
  `
  const rows = getDb().prepare(sql).all(...patterns, ...patterns) as { mv_id: string }[]
  return rows.map(r => r.mv_id)
}

/**
 * Every file_path under the given root paths (for the startup diff).
 */
export function getAllFilePathsForRoots(rootPaths: string[]): string[] {
  if (!rootPaths.length) return []
  const patterns = rootPaths.map(rootToLikePattern)
  const where = patterns.map(() => `file_path LIKE ? ESCAPE '\\'`).join(' OR ')
  const rows = getDb().prepare(`SELECT file_path FROM library WHERE ${where}`)
    .all(...patterns) as { file_path: string }[]
  return rows.map(r => r.file_path)
}

/**
 * mv_id values that need deactivation among paths about to be deleted.
 * Only when the file is scan_done with mv_id IS NOT NULL and no file outside the delete list shares that mv_id.
 */
export function getMvIdsToDeactivateForPaths(filePaths: string[]): string[] {
  if (!filePaths.length) return []
  const ph = filePaths.map(() => '?').join(',')
  const sql = `
    SELECT DISTINCT a.mv_id FROM library a
    WHERE a.file_path IN (${ph})
      AND a.status = 'scan_done'
      AND a.mv_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM library b
        WHERE b.mv_id = a.mv_id
          AND b.file_path NOT IN (${ph})
      )
  `
  const rows = getDb().prepare(sql).all(...filePaths, ...filePaths) as { mv_id: string }[]
  return rows.map(r => r.mv_id)
}

/**
 * Other rows in the same root with the same file_name and a different file_path.
 * Used to find the orphaned original (B) when a file moves B→A.
 */
export function getLibraryItemsSameNameDifferentPath(
  fileName: string,
  excludeFilePath: string,
  rootPathPrefix: string
): LibraryItem[] {
  const sep = rootPathPrefix.endsWith('\\') || rootPathPrefix.endsWith('/') ? '' : '\\'
  const pattern = (rootPathPrefix + sep).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_') + '%'
  const rows = getDb().prepare(
    `SELECT id, file_path, dir_path, file_name, file_size, mv_id, mv_no, status, scanned_at, synced_at
     FROM library
     WHERE file_name = ? AND file_path != ? AND file_path LIKE ? ESCAPE '\\'`
  ).all(fileName, excludeFilePath, pattern) as LibraryItem[]
  return rows
}

/**
 * Delete a list of file paths in one transaction.
 */
export function deleteLibraryByPaths(filePaths: string[]): void {
  if (!filePaths.length) return
  const ids = getDb().prepare(
    `SELECT id FROM library WHERE file_path IN (${filePaths.map(() => '?').join(',')})`
  ).all(...filePaths) as { id: number }[]
  if (ids.length) {
    getDb().transaction((rows: { id: number }[]) => {
      for (const r of rows) deleteSceneEditorData(r.id)
    })(ids)
  }
  const stmt = getDb().prepare('DELETE FROM library WHERE file_path = ?')
  getDb().transaction((paths: string[]) => {
    for (const p of paths) stmt.run(p)
  })(filePaths)
}

/**
 * Every file_path under a dir_path (Quick Scan phase 2).
 * Uses the idx_library_dir_path index.
 */
export function getFilePathsByDirPath(dirPath: string): string[] {
  const rows = getDb().prepare(
    `SELECT file_path FROM library WHERE dir_path = ?`
  ).all(dirPath) as { file_path: string }[]
  return rows.map(r => r.file_path)
}

/**
 * Distinct dir_path values under roots (Quick Scan phase 3 — detect deleted directories).
 */
export function getAllUniqueDirPathsForRoots(rootPaths: string[]): string[] {
  if (!rootPaths.length) return []
  const patterns = rootPaths.map(rootToLikePattern)
  const where = patterns.map(() => `dir_path LIKE ? ESCAPE '\\'`).join(' OR ')
  const rows = getDb().prepare(`SELECT DISTINCT dir_path FROM library WHERE ${where}`)
    .all(...patterns) as { dir_path: string }[]
  return rows.map(r => r.dir_path)
}

/**
 * Bulk-delete every row under the given deleted directory paths (Quick Scan phase 3).
 */
export function deleteLibraryByDirPaths(dirPaths: string[]): void {
  if (!dirPaths.length) return
  const ids = getDb().prepare(
    `SELECT id FROM library WHERE dir_path IN (${dirPaths.map(() => '?').join(',')})`
  ).all(...dirPaths) as { id: number }[]
  if (ids.length) {
    getDb().transaction((rows: { id: number }[]) => {
      for (const r of rows) deleteSceneEditorData(r.id)
    })(ids)
  }
  const stmt = getDb().prepare('DELETE FROM library WHERE dir_path = ?')
  getDb().transaction((dirs: string[]) => {
    for (const d of dirs) stmt.run(d)
  })(dirPaths)
}

// ── Scene editor persistence (cut range shared by mv_id). Markers live on the server. ───

export type SceneEditorState = {
  cutStartSec: number
  cutEndSec: number
}

export function deleteSceneEditorData(libraryId: number): void {
  // scene_markers is unused. Old rows are cleaned up only when the file is deleted.
  getDb().prepare('DELETE FROM scene_markers WHERE library_id = ?').run(libraryId)
  getDb().prepare('DELETE FROM scene_editor_state WHERE library_id = ?').run(libraryId)
}

export function isPbfImported(libraryId: number): boolean {
  const row = getDb().prepare('SELECT pbf_imported FROM library WHERE id = ?').get(libraryId) as { pbf_imported: number } | undefined
  return !!row?.pbf_imported
}

export function setPbfImported(libraryId: number): void {
  getDb().prepare('UPDATE library SET pbf_imported = 1 WHERE id = ?').run(libraryId)
}

/** Cut range: prefer the most recently saved value for the same title (mv_id). */
export function getSceneEditorState(libraryId: number): SceneEditorState {
  const item = getLibraryItemById(libraryId)
  let row: { cut_start_sec: number; cut_end_sec: number } | undefined

  const mvId = item?.mv_id?.trim()
  if (mvId) {
    row = getDb().prepare(`
      SELECT s.cut_start_sec, s.cut_end_sec
      FROM scene_editor_state s
      INNER JOIN library l ON l.id = s.library_id
      WHERE l.mv_id = ?
        AND s.cut_end_sec > s.cut_start_sec
      ORDER BY s.updated_at DESC
      LIMIT 1
    `).get(mvId) as { cut_start_sec: number; cut_end_sec: number } | undefined
  }

  if (!row) {
    row = getDb().prepare(
      `SELECT cut_start_sec, cut_end_sec FROM scene_editor_state WHERE library_id = ?`
    ).get(libraryId) as { cut_start_sec: number; cut_end_sec: number } | undefined
  }

  return {
    cutStartSec: row ? Number(row.cut_start_sec) : 0,
    cutEndSec: row ? Number(row.cut_end_sec) : 0,
  }
}

export function saveSceneEditorState(libraryId: number, cutStartSec: number, cutEndSec: number): void {
  getDb().prepare(`
    INSERT INTO scene_editor_state (library_id, cut_start_sec, cut_end_sec, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(library_id) DO UPDATE SET
      cut_start_sec = excluded.cut_start_sec,
      cut_end_sec = excluded.cut_end_sec,
      updated_at = datetime('now')
  `).run(libraryId, cutStartSec, cutEndSec)
}
