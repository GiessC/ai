-- Threads: one conversation as seen by a client.
CREATE TABLE IF NOT EXISTS threads (
  id            TEXT PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  title         TEXT,
  client_user   TEXT,
  last_agent_id TEXT,
  last_route_at INTEGER,
  turn_count    INTEGER NOT NULL DEFAULT 0,
  -- Consecutive turns handled by last_agent_id. Drives sticky routing expiry.
  agent_turns   INTEGER NOT NULL DEFAULT 0,
  meta          TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  role         TEXT NOT NULL,
  content      TEXT,
  tool_calls   TEXT,
  tool_call_id TEXT,
  name         TEXT,
  agent_id     TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, seq);

-- Cached summaries so context compaction is paid for once per thread prefix.
CREATE TABLE IF NOT EXISTS summaries (
  thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  up_to_seq  INTEGER NOT NULL,
  summary    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, up_to_seq)
);

-- Long-term facts. FTS5 only; no embeddings and no vector store in v1.
CREATE TABLE IF NOT EXISTS facts (
  id         TEXT PRIMARY KEY,
  fact       TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '[]',
  scope      TEXT NOT NULL DEFAULT 'shared',
  agent_id   TEXT,
  thread_id  TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope, agent_id);

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  fact,
  tags,
  content='facts',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, fact, tags) VALUES (new.rowid, new.fact, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact, tags) VALUES ('delete', old.rowid, old.fact, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, fact, tags) VALUES ('delete', old.rowid, old.fact, old.tags);
  INSERT INTO facts_fts(rowid, fact, tags) VALUES (new.rowid, new.fact, new.tags);
END;

-- Traces and spans.
CREATE TABLE IF NOT EXISTS traces (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  model_field TEXT,
  client      TEXT,
  final_agent TEXT,
  status      TEXT NOT NULL DEFAULT 'running',
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_traces_started ON traces(started_at DESC);

CREATE TABLE IF NOT EXISTS spans (
  id         TEXT PRIMARY KEY,
  trace_id   TEXT NOT NULL REFERENCES traces(id) ON DELETE CASCADE,
  parent_id  TEXT,
  type       TEXT NOT NULL,
  name       TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  status     TEXT NOT NULL DEFAULT 'running',
  attrs      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id, started_at);
