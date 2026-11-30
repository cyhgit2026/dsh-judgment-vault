-- A5 - SQLite schema for three-layer experience library.
-- Frozen L2 contract (A4.1+R): strictly aligned columns.
-- SQLite 3.53 / FTS5 trigram tokenizer; no vector DB, no external service, no extra dependency.

PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS l2_entries (
  id              TEXT PRIMARY KEY,
  schema_version  TEXT NOT NULL,
  source_session  TEXT NOT NULL,
  source_turn     TEXT NOT NULL,
  pointer         TEXT NOT NULL,   -- JSON: {session_id, turn_range:[startSeq,endSeq], l3_path}
  trigger         TEXT NOT NULL,
  steps           TEXT NOT NULL,   -- JSON array text; restore on read
  verification    TEXT NOT NULL,
  evidence_quote  TEXT NOT NULL,
  status          TEXT NOT NULL CHECK(status IN ('active','superseded')),
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_l2_status ON l2_entries(status);
CREATE INDEX IF NOT EXISTS idx_l2_session ON l2_entries(source_session);

-- L1 summary = trigger + first step line (generated, no extra LLM call).
CREATE TABLE IF NOT EXISTS l1_summary (
  id            TEXT PRIMARY KEY REFERENCES l2_entries(id),
  summary       TEXT NOT NULL,
  source_turn   TEXT NOT NULL,
  schema_version TEXT NOT NULL
);

-- L3 = read-only raw jsonl files on disk; this table holds only pointer metadata,
-- never file content. Writes to raw L3 are forbidden by store.js (application guard)
-- and by physical read-only file permission where available.
CREATE TABLE IF NOT EXISTS l3_registry (
  l3_path       TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  readonly      INTEGER NOT NULL DEFAULT 1
);

-- FTS5 with trigram tokenizer: Chinese substrings hit without a tokenizer plugin.
CREATE VIRTUAL TABLE IF NOT EXISTS l2_fts USING fts5(
  id UNINDEXED, summary, trigger, steps, verification, evidence_quote,
  tokenize='trigram'
);

-- Audit of ingests (statistics only).
CREATE TABLE IF NOT EXISTS ingest_log (
  ts       TEXT NOT NULL,
  supplied INTEGER NOT NULL,
  inserted INTEGER NOT NULL,
  skipped  INTEGER NOT NULL
);

-- 用后反馈：记下 agent 用了某条经验之后的结果（helped/hurt/neutral）。
-- 这是稀疏信号：只有真正下钻并回报过的条目才有记录。
-- result 用字符串而非整数，便于人工检查和将来扩展。
CREATE TABLE IF NOT EXISTS experience_feedback (
  id          TEXT PRIMARY KEY,
  result      TEXT NOT NULL CHECK(result IN ('helped','hurt','neutral')),
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_result ON experience_feedback(result);
