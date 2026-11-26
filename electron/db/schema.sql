-- Penijoy Collector SQLite Schema (v1)
-- Database path: app.getPath('userData')/penijoy-collector.db

-- Schema version for migrations
CREATE TABLE IF NOT EXISTS _schema (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Root folders to scan (설정 메뉴에서 추가/삭제)
CREATE TABLE IF NOT EXISTS scan_roots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Library items: scanned files + Penijoy 매칭 결과
-- status: 스캔·검색 진행 상태
--   scan_pending   : 스캔 대기
--   scan_done      : 스캔 완료
--   no_result      : 검색 결과 없음 (서버에 데이터 없음)
--   no_mv_id       : 품번 추출 불가 (파일명에서 mv_id 파싱 실패)
CREATE TABLE IF NOT EXISTS library (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL UNIQUE,
  dir_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mv_id TEXT,
  mv_no INTEGER,
  status TEXT NOT NULL DEFAULT 'scan_pending' CHECK (status IN ('scan_pending', 'scan_done', 'no_result', 'no_mv_id')),
  scanned_at TEXT NOT NULL DEFAULT (datetime('now')),
  synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_library_file_path ON library(file_path);
CREATE INDEX IF NOT EXISTS idx_library_dir_path ON library(dir_path);
CREATE INDEX IF NOT EXISTS idx_library_mv_id ON library(mv_id);
CREATE INDEX IF NOT EXISTS idx_library_mv_no ON library(mv_no);
CREATE INDEX IF NOT EXISTS idx_library_status ON library(status);

-- Scene editor: markers per library file; cut range shared by mv_id via latest scene_editor_state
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
