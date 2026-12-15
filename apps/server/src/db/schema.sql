CREATE TABLE IF NOT EXISTS kanban_columns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kanban_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  column_id INTEGER NOT NULL REFERENCES kanban_columns(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  position INTEGER NOT NULL,
  tags TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_kanban_cards_column ON kanban_cards(column_id, position);

CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS launch_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  env_json TEXT,
  -- project 標記色（colors.js 的 key 或 NULL）；舊 DB 由 db/index.js 的 migration 補上這欄
  color TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------- CODD Artifact（Claude 發布給使用者看的 HTML 頁面 / 設計畫布）----------
-- 刪除用 soft delete（deleted_at），不實際刪列

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,                       -- 12 字元 [a-z0-9]
  kind TEXT NOT NULL CHECK (kind IN ('html','canvas')),
  title TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  origin_terminal_id TEXT,                   -- 建立它的 CODD PTY id；host token 建立的是 NULL
  origin_label TEXT,                         -- 建立當下的 session 顯示名（session 結束後列表仍可顯示）
  created_at TEXT NOT NULL,                  -- ISO 8601
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_artifacts_updated ON artifacts(updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_origin ON artifacts(origin_terminal_id);

CREATE TABLE IF NOT EXISTS artifact_versions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,                     -- html：HTML 字串；canvas：正規化後的 spec JSON（含 frame html）
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE IF NOT EXISTS artifact_drafts (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  payload TEXT NOT NULL,                     -- 正規化後的回覆 payload JSON
  updated_at TEXT NOT NULL,                  -- 也是併發檢查的版本標記：標成已讀不能動它
  read_payload TEXT,                         -- Claude 上次讀到的 payload（比對出還沒讀的部分）；NULL = 沒讀過
  read_at TEXT,                              -- Claude 上次讀草稿的時間
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE IF NOT EXISTS artifact_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                      -- 每個 artifact 從 1 起算
  version INTEGER NOT NULL,
  payload TEXT NOT NULL,
  notify_status TEXT NOT NULL DEFAULT 'none',-- none|pending|sent|no_session|expired|failed|disabled|skipped
  created_at TEXT NOT NULL,
  read_at TEXT,                              -- Claude 用 artifact_read_submissions 讀過的時間
  UNIQUE (artifact_id, seq)
);

-- ---------- 終端機 session 的持久化（server 重啟後還原 / 接續）----------
-- 每個 server 行程一列：判斷某個 session 是不是還有「活著的 server」在管（多個 server 共用同一個 DB 時不互相干擾）
CREATE TABLE IF NOT EXISTS codd_instances (
  id TEXT PRIMARY KEY,                       -- 隨機 UUID，每次啟動換一個
  pid INTEGER NOT NULL,
  data_dir TEXT NOT NULL,                    -- CODD_DATA_DIR（session log、MCP 設定檔、PTY holder 的目錄）
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,                -- 每 15 秒更新；太久沒更新 = 那個 server 已經不在
  stopped_at TEXT                            -- 正常關機時填
);

CREATE TABLE IF NOT EXISTS terminal_sessions (
  id TEXT PRIMARY KEY,                       -- PTY id（= CODD_TERMINAL_ID = log 檔名）
  data_dir TEXT NOT NULL,                    -- 只有同一個 data_dir 的 server 會還原 / 接手這列
  owner_instance TEXT,                       -- 正在管它的 codd_instances.id
  profile_id INTEGER,                        -- 不加 FK：project 刪掉後紀錄還在
  profile_name TEXT,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL,                      -- running | exited
  backend TEXT NOT NULL DEFAULT 'local',     -- local（PTY 在 server 行程裡）| holder（獨立的 PTY holder 行程）
  pid INTEGER,
  started_at TEXT NOT NULL,
  exited_at TEXT,
  exit_code TEXT,
  interrupted_at TEXT,                       -- 因為 server 停止 / 崩潰 / holder 不見而結束的時間
  interrupt_reason TEXT,                     -- crash | shutdown | holder_lost
  kill_requested INTEGER NOT NULL DEFAULT 0, -- 使用者按了 KILL / 移除（之後結束不算中斷）
  restart_count INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  cols INTEGER,
  rows INTEGER,
  color TEXT,
  claude_session_id TEXT,                    -- spawn 時帶的 --session-id / --resume
  last_reported_session_id TEXT,             -- hook 回報的（/clear 之後會換）；hook 檔不見時的備份
  claude_config_dir TEXT,                    -- 這個 PTY 的 CLAUDE_CONFIG_DIR（artifact 通知查 registry 用）
  replaced_by TEXT,                          -- 重開 / 接續後接手的新 id
  account_mode TEXT NOT NULL DEFAULT 'default',
  account_number INTEGER,
  account_isolated INTEGER NOT NULL DEFAULT 0,
  mcp INTEGER NOT NULL DEFAULT 0,            -- 有沒有掛 artifact MCP
  resume_attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_terminal_sessions_owner ON terminal_sessions(data_dir, owner_instance);
CREATE INDEX IF NOT EXISTS idx_terminal_sessions_replaced ON terminal_sessions(replaced_by);
