CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  parent_session_id TEXT,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  model TEXT,
  provider TEXT,
  title TEXT
);

CREATE TABLE entries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_id TEXT,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  ts INTEGER NOT NULL,
  data TEXT NOT NULL,
  UNIQUE(session_id, seq)
);

CREATE VIRTUAL TABLE message_search USING fts5(
  text,
  session_id UNINDEXED,
  entry_id UNINDEXED,
  ts UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE bindings (
  key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE skill_usage (
  name TEXT PRIMARY KEY,
  created_at INTEGER,
  created_by TEXT,
  use_count INTEGER DEFAULT 0,
  patch_count INTEGER DEFAULT 0,
  last_used_at INTEGER
);

CREATE TABLE cron_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  chat_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER,
  last_status TEXT,
  last_error TEXT
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decision TEXT
);

CREATE TABLE grants (
  key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  payload TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  cache_write_tokens INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
