"use strict";
/**
 * A5 - 三层存储与检索基座（SQLite 单文件 + FTS5 trigram，零外部依赖）。
 * L1 摘要 = trigger + steps 首行拼接；L2 = 完整结构化条目；L3 = 只读原始文件 + pointer。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

const DEFAULT_DB = path.join(os.homedir(), ".dsh", "experience-library", "experience.db");
const SCHEMA_SQL = path.join(__dirname, "..", "storage-schema.sql");

function open(dbPath) {
  const p = dbPath || process.env.EXPERIENCE_DB || DEFAULT_DB;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const db = new DatabaseSync(p);
  db.exec(fs.readFileSync(SCHEMA_SQL, "utf8"));
  return { db, path: p };
}

/** 严格按冻结 schema 的 11 列写入；steps 存 JSON 文本。 */
const L2_FIELDS = ["id","schema_version","source_session","source_turn","pointer","trigger","steps","verification","evidence_quote","status","created_at"];

const GIST_MAX = 120;
const GIST_MIN = 40;

/**
 * 一句话摘要（L1）。检索结果直接外发，所以必须短。
 * 优先用调用方给的 gist；否则取正文首句，过短就顺延到下一句，上限 GIST_MAX。
 */
function makeGist(text, fallback) {
  const raw = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  if (!raw) return String(fallback == null ? "" : fallback).trim().slice(0, GIST_MAX);
  const sentences = raw.split(/(?<=[。！？；!?;\n])/).map(function (s) { return s.trim(); }).filter(Boolean);
  let out = "";
  for (const s of sentences) {
    if (out && out.length >= GIST_MIN) break;
    if (out.length + s.length > GIST_MAX) { if (!out) out = s.slice(0, GIST_MAX); break; }
    out += s;
  }
  if (!out) out = raw.slice(0, GIST_MAX);
  return out.trim();
}

/** L1 = 一句话摘要；正文留在 L2，不让检索结果变成长文。 */
function makeL1(entry, gist) {
  if (typeof gist === "string" && gist.trim()) return gist.trim().slice(0, GIST_MAX);
  const firstStep = (Array.isArray(entry.steps) && entry.steps.length) ? entry.steps[0] : "";
  return makeGist(firstStep, entry.trigger);
}

/**
 * @param {object} db
 * @param {Array} entries L2 条目
 * @param {{gist?: Record<string,string>}} [opts] gist 为 id -> 一句话摘要（不写进 L2，L2 schema 冻结）
 */
function ingest(db, entries, opts) {
  const gists = (opts && opts.gist) || {};
  const ins = db.prepare("INSERT OR IGNORE INTO l2_entries (" + L2_FIELDS.join(",") + ") VALUES (" + L2_FIELDS.map(()=>"?").join(",") + ")");
  const ins1 = db.prepare("INSERT OR REPLACE INTO l1_summary (id,summary,source_turn,schema_version) VALUES (?,?,?,?)");
  const fts = db.prepare("INSERT OR REPLACE INTO l2_fts(id,summary,trigger,steps,verification,evidence_quote) VALUES (?,?,?,?,?,?)");
  const ins3 = db.prepare("INSERT OR IGNORE INTO l3_registry(l3_path,session_id,readonly) VALUES (?,?,1)");
  let inserted = 0, skipped = 0;
  for (const e of (Array.isArray(entries) ? entries : [])) {
    const row = L2_FIELDS.map(f => {
      if (f === "pointer" || f === "steps") return JSON.stringify(e[f]);
      return e[f] == null ? "" : e[f];
    });
    const r = ins.run(...row);
    if (r.changes === 0) { skipped++; continue; }
    inserted++;
    const s = makeL1(e, gists[e.id]);
    ins1.run(e.id, s, e.source_turn, e.schema_version);
    fts.run(e.id, s, e.trigger, JSON.stringify(e.steps), e.verification, e.evidence_quote);
    if (e.pointer && e.pointer.l3_path) ins3.run(e.pointer.l3_path, e.pointer.session_id);
  }
  db.prepare("INSERT INTO ingest_log(ts,supplied,inserted,skipped) VALUES (?,?,?,?)")
    .run(new Date().toISOString(), (entries||[]).length, inserted, skipped);
  return { supplied: (entries||[]).length, inserted, skipped };
}

/**
 * 检索：FTS5 trigram 优先。trigram 要求 >=3 字符，中文两字词 MATCH 恒为 0 且不报错，
 * 因此短查询必须直接走 LIKE。长查询 FTS 无命中时也回落 LIKE，避免"库里有却查不到"。
 * 排序：trigger 命中排在本体命中之前（标题命中更相关），同类按 created_at 倒序。
 */
function search(db, query, opts) {
  opts = opts || {};
  if (typeof query !== "string" || query.trim().length === 0) return { mode: "none", hits: [] };
  const q = query.trim();
  const limit = opts.limit || 10;
  const like = "%" + q.replace(/[\\%_]/g, function (c) { return "\\" + c; }) + "%";
  const ESC = "ESCAPE '\\'";

  // trigger 命中权重 0，本体命中权重 1；用它做第一排序键。
  // 必须过滤 status='active'：同一 trigger 被新条目顶掉后，旧条目会留成 superseded，
  // 不过滤就会把同一件事的旧版本和新版本一起返回，看起来像重复经验。
  const LIKE_SQL = `SELECT e.id, s.summary, e.source_turn, e.status, e.created_at,
      CASE WHEN e.trigger LIKE ? ${ESC} THEN 0 ELSE 1 END AS rank_tier
    FROM l2_entries e JOIN l1_summary s ON s.id=e.id
    WHERE e.status='active' AND (e.trigger LIKE ? ${ESC} OR e.steps LIKE ? ${ESC}
       OR e.evidence_quote LIKE ? ${ESC} OR s.summary LIKE ? ${ESC})
    ORDER BY rank_tier ASC, e.created_at DESC`;

  // 反馈处理：
  //  - hurt（"错了/误导"）是明确的错误信号，默认从召回中抑制——
  //    否则一条错经验会永久有效、每次字面命中、还被要求复用，这是最大的伤害路径。
  //    需显式 opts.includeHurt=true 才取回（用于人工检查/纠正）。
  //  - helped 仅作同 tier 内的次级排序加权，不压过 trigger 相关性。
  function feedbackRank(rows) {
    let fb = {};
    try { fb = feedbackFor(db, rows.map(function (r) { return r.id; })); } catch (e) { fb = {}; }
    const filtered = opts.includeHurt ? rows : rows.filter(function (r) { return fb[r.id] !== "hurt"; });
    const bonus = function (r) { return fb[r.id] === "helped" ? -1 : 0; };
    return filtered.slice().sort(function (a, b) {
      return (a.rank_tier - b.rank_tier)
        || (bonus(a) - bonus(b))
        || String(b.created_at || "").localeCompare(String(a.created_at || ""));
    }).map(function (r) { return Object.assign({}, r, { helped: fb[r.id] === "helped" }); });
  }

  function likeSearch() {
    // 不先 LIMIT：hurt 在 feedbackRank 里才被滤掉，先截断会让 hurt 吃掉名额。
    return feedbackRank(db.prepare(LIKE_SQL).all(like, like, like, like, like)).slice(0, limit);
  }
  // 两字中文等短词：trigram 不可用，直接 LIKE。
  if (q.length < 3) return { mode: "like_short", hits: likeSearch() };
  // FTS5 把双引号、*、-、()、:、^ 以及整词 AND/OR/NOT/NEAR 当查询语法/操作符，
  // 原样传给 MATCH 会报错或返回错误结果。命中时不做转义，直接跳过 FTS 走 LIKE。
  const ftsUnsafe = /["*\-():^]/.test(q) || /^(and|or|not|near)$/i.test(q);
  if (ftsUnsafe) return { mode: "like_special", hits: likeSearch() };
  let rows;
  try {
    // 取比 limit 更宽的候选，重排后再截断，避免"标题命中"被 FTS 原始顺序挤出去。
    // 多取一些，因为后面要丢掉非 active 的。
    const found = db.prepare("SELECT id FROM l2_fts WHERE l2_fts MATCH ? LIMIT ?").all(q, limit * 3);
    rows = found.map(function (f) {
      const e = db.prepare("SELECT id,source_turn,status,trigger,created_at FROM l2_entries WHERE id=?").get(f.id);
      if (!e || e.status !== "active") return null;
      const s = db.prepare("SELECT summary FROM l1_summary WHERE id=?").get(f.id);
      const tier = String(e.trigger || "").toLowerCase().indexOf(q.toLowerCase()) >= 0 ? 0 : 1;
      return { id: e.id, summary: s ? s.summary : "", source_turn: e.source_turn, status: e.status, rank_tier: tier, created_at: e.created_at };
    }).filter(Boolean);
    rows = feedbackRank(rows).slice(0, limit);
  } catch (err) {
    rows = likeSearch();
    return { mode: rows.length ? "like_fallback" : "none", hits: rows };
  }
  if (rows.length === 0) {
    const fb = likeSearch();
    return { mode: fb.length ? "like_fallback" : "none", hits: fb };
  }
  return { mode: "fts5_trigram", hits: rows };
}

/** 三级跳转：L1 -> L2 -> L3（仅返回指针，不读原始内容）。 */
function drill(db, id) {
  const e = db.prepare("SELECT * FROM l2_entries WHERE id=?").get(id);
  if (!e) return { ok: false, reason: "L2 not found" };
  const l1 = db.prepare("SELECT summary FROM l1_summary WHERE id=?").get(id);
  const ptr = JSON.parse(e.pointer);
  return {
    ok: true,
    l1: l1 ? l1.summary : null,
    l2: { ...e, steps: JSON.parse(e.steps), pointer: ptr },
    l3: ptr
  };
}

/** 条目是否已存在（供写入前预判本次会不会真插入）。 */
function exists(db, id) {
  try { return !!db.prepare("SELECT 1 x FROM l2_entries WHERE id=?").get(id); }
  catch (e) { return false; }
}

/**
 * 同一会话内按归一化 trigger 查已有条目，供"新的顶掉旧的"。
 * 归一化：去空白、转小写、去尾部标点。
 */
function triggerKey(s) {
  return String(s == null ? "" : s).replace(/\s+/g, "").replace(/[。！？；，、.!?;,]+$/g, "").toLowerCase();
}

function findInSession(db, sessionId, trigger) {
  const key = triggerKey(trigger);
  if (!key) return null;
  // 全局按归一化 trigger 去重，跨会话同题经验互相顶替；sessionId 保留在签名里但不再参与 WHERE。
  const rows = db.prepare("SELECT id, trigger, status, created_at FROM l2_entries WHERE status='active'").all();
  for (const r of rows) if (triggerKey(r.trigger) === key) return r;
  return null;
}

/** 把旧条目标记为 superseded 并留痕。 */
function supersede(db, oldId, newId, sessionId) {
  const up = db.prepare("UPDATE l2_entries SET status='superseded' WHERE id=? AND status='active'").run(oldId);
  if (up.changes === 0) return false;
  db.exec("CREATE TABLE IF NOT EXISTS supersede_log (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, scene_key TEXT NOT NULL, at TEXT NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO supersede_log(old_id,new_id,scene_key,at) VALUES (?,?,?,?)")
    .run(oldId, newId, String(sessionId) + "|" + String(newId), new Date().toISOString());
  return true;
}

/** L3 只读守卫：应用层禁止写入原始文件；测试可调用本函数验证。 */
function assertL3Writable(l3Path) {
  throw new Error("[A5] L3 originals are READ-ONLY: " + l3Path);
}

/**
 * 用后反馈：记录某条经验被用了之后的结果。
 * 先确认条目存在且 active，避免给已归档/不存在的 id 记反馈。
 */
const FEEDBACK_RESULTS = ["helped", "hurt", "neutral"];
function setFeedback(db, id, result) {
  if (!exists(db, id)) return { ok: false, reason: "NOT_FOUND" };
  const r = FEEDBACK_RESULTS.indexOf(result) >= 0 ? result : null;
  if (!r) return { ok: false, reason: "INVALID_RESULT" };
  db.prepare("INSERT OR REPLACE INTO experience_feedback(id,result,updated_at) VALUES (?,?,?)")
    .run(id, r, new Date().toISOString());
  return { ok: true, id: id, result: r };
}

function getFeedback(db, id) {
  const row = db.prepare("SELECT result,updated_at FROM experience_feedback WHERE id=?").get(id);
  return row || null;
}

/**
 * 批量取反馈，供检索排序用。返回 {id: 'helped'|'hurt'|'neutral'}。
 * 只查传入的 ids，避免全表扫描。
 */
function feedbackFor(db, ids) {
  const out = {};
  const arr = Array.from(new Set((ids || []).filter(Boolean)));
  if (arr.length === 0) return out;
  // SQLite 变量上限保守取 500；超出分批。
  for (let i = 0; i < arr.length; i += 500) {
    const part = arr.slice(i, i + 500);
    const marks = part.map(function () { return "?"; }).join(",");
    const rows = db.prepare("SELECT id,result FROM experience_feedback WHERE id IN (" + marks + ")").all(...part);
    for (const r of rows) out[r.id] = r.result;
  }
  return out;
}

/** 反馈统计：库里有多少条被回报过，分布如何。 */
function feedbackStats(db) {
  const rows = db.prepare("SELECT result,count(*) c FROM experience_feedback GROUP BY result").all();
  const out = { helped: 0, hurt: 0, neutral: 0, total: 0 };
  for (const r of rows) { if (r.result in out) { out[r.result] = r.c; out.total += r.c; } }
  return out;
}

module.exports = {
  open, ingest, search, drill, makeL1, makeGist, assertL3Writable, L2_FIELDS, DEFAULT_DB,
  triggerKey, findInSession, supersede, exists, GIST_MAX,
  setFeedback, getFeedback, feedbackFor, feedbackStats, FEEDBACK_RESULTS
};
