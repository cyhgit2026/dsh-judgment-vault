"use strict";
/**
 * B2 - agent 自助查询：experience_search(关键词) + experience_get(id, level)。
 * 锁死脱敏边界：
 *  - L2：复用 A5 入库时已脱敏的条目（A3.2 safeEvidence + A4.3 明文密钥门禁），返回完整结构化条目。
 *  - L3：**只返回 pointer + 文件/行号 + 脱敏 evidence 片段**；绝不读取/返回 L3 原文全文。
 *  - 工具层再做一次 redact + 明文密钥扫描作为纵深防御，防绕过 A3。
 */

const store = require("../../A5/storage/store.js");
const { redact } = require("../../A3/redactor/redact.cjs");
const { scanPlaintextSecret } = require("../../A4/audit.js");

const EMPTY_TEXT = "未找到相关经验，请按自己的方式继续";
const DEFAULT_LIMIT = 10;

/** experience_search(keyword) -> {found, count, message, results:[{id, gist, status}]} */
function experience_search(db, keyword, opts) {
  if (typeof keyword !== "string" || keyword.trim().length === 0) {
    return { found: false, count: 0, message: EMPTY_TEXT, results: [] };
  }
  const o = Object.assign({ limit: DEFAULT_LIMIT, includeHurt: false }, opts || {});
  const r = store.search(db, keyword.trim(), o);
  if (!r.hits || r.hits.length === 0) {
    return { found: false, count: 0, message: EMPTY_TEXT, results: [] };
  }
  // 每条只给一句话摘要：够判断是否相关，正文用 experience_get(L2) 取。
  // 纵深防御：gist 是唯一直接外发给模型的字段，写入侧虽已脱敏，这里再过一次，
  // 防止历史脏数据（旧版本写入的未脱敏 gist）绕过边界。
  const results = r.hits.map(h => ({
    id: h.id,
    gist: safeOutbound(h.summary).text,
    status: h.status
  }));
  return { found: true, count: results.length, mode: r.mode, message: "", results,
           hint: "用 experience_get(id, 'L2') 看完整条目；'L3' 取回原文位置" };
}

/** 防御：对任何外发文本再脱敏一次并确认无明文密钥。 */
function safeOutbound(text) {
  const r = redact(String(text == null ? "" : text), { enableRegex: true, enableDetector: true });
  if (scanPlaintextSecret(r.text)) return { text: "[REDACTED_BY_POLICY]", blocked: true };
  return { text: r.text, blocked: false };
}

/** 校验 id 形态：必须是 64 hex，挡超长/特殊字符绕行尝试。 */
function validId(id) { return typeof id === "string" && /^[0-9a-f]{64}$/.test(id); }

/**
 * experience_get(id, level)
 * level='L2' -> 完整脱敏 L2 条目（steps 还原为数组）
 * level='L3' -> 仅指针 + 文件/行号 + 脱敏 evidence 片段；绝不读 L3 原文
 */
function experience_get(db, id, level) {
  if (!validId(id)) return { ok: false, code: "INVALID_ID", message: EMPTY_TEXT };
  const d = store.drill(db, id);
  if (!d || !d.ok) return { ok: false, code: "NOT_FOUND", message: EMPTY_TEXT };

  if (level === "L2") {
    const e = d.l2;
    const ev = safeOutbound(e.evidence_quote);
    return {
      ok: true, level: "L2",
      entry: {
        id: e.id, schema_version: e.schema_version, source_session: e.source_session,
        source_turn: e.source_turn, pointer: e.pointer, trigger: safeOutbound(e.trigger).text,
        steps: e.steps.map(s => safeOutbound(s).text), verification: safeOutbound(e.verification).text,
        evidence_quote: ev.text, status: e.status, created_at: e.created_at
      }
    };
  }

  if (level === "L3") {
    const p = d.l3;
    // L3 = 只读指针，只给位置；原文由 agent 用宿主 sessionQuery 回读。
    // 不再凭空构造 l3/*.md 路径（那个文件从来不存在），也不再重复 L2 已有的 evidence。
    return {
      ok: true, level: "L3",
      pointer: { session_id: p.session_id, seq_range: p.turn_range },
      how_to_read: "sessionQuery.readEvent({sessionId, seq}) 按 seq_range 回读原始事件"
    };
  }

  return { ok: false, code: "INVALID_LEVEL", message: "level 必须是 L2 或 L3" };
}

module.exports = { experience_search, experience_get, safeOutbound, validId, EMPTY_TEXT };
