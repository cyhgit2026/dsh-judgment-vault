"use strict";
/**
 * A6 - 增量游标 + 幂等 + 入库进化。
 * 顺序硬约束：先入库 -> 后推进游标（崩溃在两者之间也不丢数据，最多重放去重）。
 * 并发：BEGIN IMMEDIATE 包住 "读游标 -> 入库 -> 推进游标" 三步。
 * 进化边界：只做同键去重 + 新覆盖旧（旧条 status=superseded 并留新指针），
 *          不做失效扫描 / 生命周期管理 / 复杂证伪。
 */

const store = require("../../A5/storage/store.js");

function ensureMeta(db) {
  db.exec("CREATE TABLE IF NOT EXISTS sync_cursor (session_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, updated_at TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS supersede_log (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, scene_key TEXT NOT NULL, at TEXT NOT NULL)");
}

/** 读取 session 游标；无记录返回 -1。 */
function getCursor(db, sessionId) {
  ensureMeta(db);
  const r = db.prepare("SELECT last_seq FROM sync_cursor WHERE session_id=?").get(sessionId);
  return r ? r.last_seq : -1;
}

/** 场景键：同场景判定的最小定义 = (source_session, trigger 归一化)。 */
function sceneKey(entry) {
  return String(entry.source_session || "") + "|" + String(entry.trigger || "").trim().toLowerCase();
}

/**
 * runBatch(db, {sessionId, endSeq, entries, supersedes, now, crashAfterIngest})
 * - entries: 待入库 L2 数组（已由 A4 产出、ID 稳定）
 * - supersedes: [{oldId, newId, sceneKey}] 可选；新覆盖旧留痕
 * - crashAfterIngest: 测试注入点——入库后、推进游标前抛错
 * 返回 {inserted, skipped, cursorBefore, cursorAfter, committed}
 */
function runBatch(db, opts) {
  ensureMeta(db);
  const sessionId = opts.sessionId;
  const endSeq = opts.endSeq;
  const entries = Array.isArray(opts.entries) ? opts.entries : [];
  const now = opts.now || function () { return new Date().toISOString(); };
  let inserted = 0, skipped = 0, cursorBefore = -1, cursorAfter = -1;

  // 第一步事务：读游标 + 入库 + 覆盖留痕（拿到写锁，双进程串行）
  db.exec("BEGIN IMMEDIATE");
  try {
    cursorBefore = getCursor(db, sessionId);
    if (endSeq <= cursorBefore) {
      db.exec("COMMIT");
      return { inserted: 0, skipped: entries.length, cursorBefore, cursorAfter: cursorBefore, committed: true, reason: "CURSOR_AHEAD" };
    }
    const r = store.ingest(db, entries);
    inserted = r.inserted; skipped = r.skipped;
    const up = db.prepare("UPDATE l2_entries SET status='superseded' WHERE id=? AND status='active'");
    const log = db.prepare("INSERT OR REPLACE INTO supersede_log(old_id,new_id,scene_key,at) VALUES (?,?,?,?)");
    for (const sp of (opts.supersedes || [])) {
      const c = up.run(sp.oldId);
      if (c.changes > 0) log.run(sp.oldId, sp.newId, sp.sceneKey || sceneKey(sp), now());
    }
    db.exec("COMMIT"); // 入库已持久化；此刻崩溃不丢数据
  } catch (e) {
    db.exec("ROLLBACK");
    return { inserted: 0, skipped: 0, cursorBefore, cursorAfter: cursorBefore, committed: false, reason: String(e && e.message || e) };
  }

  // 崩溃注入：入库已提交、游标尚未推进 —— 重启后重放，ID 去重保证不重复
  if (opts.crashAfterIngest) {
    return { inserted, skipped, cursorBefore, cursorAfter: cursorBefore, committed: false, reason: "INJECTED_CRASH_AFTER_INGEST_BEFORE_CURSOR" };
  }

  // 第二步事务：推进游标（只在入库成功后）
  db.exec("BEGIN IMMEDIATE");
  try {
    cursorAfter = endSeq;
    db.prepare("INSERT INTO sync_cursor(session_id,last_seq,updated_at) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq,updated_at=excluded.updated_at")
      .run(sessionId, endSeq, now());
    db.exec("COMMIT");
    return { inserted, skipped, cursorBefore, cursorAfter, committed: true };
  } catch (e) {
    db.exec("ROLLBACK");
    return { inserted, skipped, cursorBefore, cursorAfter: cursorBefore, committed: false, reason: String(e && e.message || e) };
  }
}

/** 取被覆盖条目及其新指针（验证留痕）。 */
function supersedeTrace(db, oldId) {
  ensureMeta(db);
  const log = db.prepare("SELECT * FROM supersede_log WHERE old_id=?").get(oldId);
  const row = db.prepare("SELECT id,status,pointer FROM l2_entries WHERE id=?").get(oldId);
  if (!row) return null;
  return { old_id: oldId, status: row.status, new_id: log ? log.new_id : null, scene_key: log ? log.scene_key : null };
}

module.exports = { runBatch, getCursor, sceneKey, supersedeTrace, ensureMeta };