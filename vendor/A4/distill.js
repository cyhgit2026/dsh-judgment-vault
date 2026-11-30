"use strict";
/**
 * A4.2 - 蒸馏核心：distill(sessions, opts) -> { entries: Array<L2>, diagnostics: Array }
 * 链路：规则探针 -> LLM 分类/实体提取(level1) -> LLM 深度总结(level2)
 *      -> evidence 必过 A3.2 safeEvidence -> 输出必过 A4.1 validateL2（不合规丢弃并记诊断）。
 * 质量把关（实体一致性 V-A / 结论支持抽检 V-C / is_compromised）属于 A4.3，本卡不做。
 */

var probe = require("./probe.js");
var safe = require("../A3/l3/safe-fragments.cjs");
var l2 = require("./l2.js");

/** 构造 sourceFile（相对 DSH_HOME 的规范化路径）与 l3_path；都是占位/结构路径，不含真实数据。 */
function sourcePaths(session, turn) {
  var ws = session.workspaceSlug || session.header && session.header.workspaceSlug || "ws";
  var sid = session.sessionId || (session.header && session.header.id) || "sid";
  var sourceFile = "sessions/" + ws + "/" + sid + "/session.v4.jsonl.zstd";
  var l3Path = "l3/" + ws + "/" + sid + "/session.v4.md";
  return { sourceFile: sourceFile, l3Path: l3Path, sessionId: sid, ws: ws };
}

/** 默认 source_turn / pointer.turn_range 的固定值，供 mock/真 LLM 回填。 */
function turnFixed(session, turn, paths) {
  var start = (turn && typeof turn.startSeq === "number") ? turn.startSeq : 0;
  var end = (turn && typeof turn.endSeq === "number") ? turn.endSeq : start;
  return {
    schema_version: "1.0.0",
    source_session: paths.sessionId,
    source_turn: "turn-" + (turn && turn.turnIndex !== undefined ? turn.turnIndex : 0),
    pointer: {
      session_id: paths.sessionId,
      turn_range: [start, end],
      l3_path: paths.l3Path
    },
    status: "active",
    created_at: new Date().toISOString()
  };
}

/**
 * 主流水线。
 * @param {Array} sessions A2 adaptAll 的输出
 * @param {{llmBackend?:Object, densityMinHits?:number, now?:function}} [opts]
 */
async function distill(sessions, opts) {
  opts = opts || {};
  var backend = opts.llmBackend;
  if (!backend || typeof backend.call !== "function") {
    throw new Error("[distill] opts.llmBackend is required and must implement call(level,payload). Pass createMockBackend() in tests.");
  }
  var densityMinHits = typeof opts.densityMinHits === "number" ? opts.densityMinHits : 1;
  var now = typeof opts.now === "function" ? opts.now : function () { return new Date().toISOString(); };
  var entries = [];
  var diagnostics = [];
  var sessionsArr = Array.isArray(sessions) ? sessions : [];

  for (var si = 0; si < sessionsArr.length; si++) {
    var session = sessionsArr[si];
    var turns = (session && Array.isArray(session.turns)) ? session.turns : [];
    for (var ti = 0; ti < turns.length; ti++) {
      var turn = turns[ti];
      var probeRes = probe.probeSignals(turn);
      // 密度门槛：无信号或命中数不足的 turn 不送 LLM（省钱）
      if (!probeRes.hit || probeRes.signals.length < densityMinHits) {
        diagnostics.push({ code: "NO_SIGNAL_SKIPPED", session_id: session && session.sessionId, turnIndex: turn && turn.turnIndex });
        continue;
      }

      var paths = sourcePaths(session, turn);
      var fixed = turnFixed(session, turn, paths);
      fixed.created_at = now();
      var rawText = probe.turnText(turn);

      // 级联 level 1：分类 / 实体提取（小成本）
      var r1 = await backend.call(1, {
        priority: probeRes.priority,
        signals: probeRes.signals.map(function (s) { return { id: s.id, priority: s.priority, label: s.label }; }),
        text: rawText
      });
      diagnostics.push({
        code: "LLM_USAGE", level: 1, session_id: paths.sessionId, turn: fixed.source_turn,
        input_tokens: r1.usage && r1.usage.input_tokens || 0,
        output_tokens: r1.usage && r1.usage.output_tokens || 0
      });

      // 级联 level 2：深度总结（产出 L2 字段草稿）
      var r2 = await backend.call(2, {
        priority: probeRes.priority,
        level1: r1.json,
        text: rawText,
        fixed: fixed,
        sourceFile: paths.sourceFile
      });
      diagnostics.push({
        code: "LLM_USAGE", level: 2, session_id: paths.sessionId, turn: fixed.source_turn,
        input_tokens: r2.usage && r2.usage.input_tokens || 0,
        output_tokens: r2.usage && r2.usage.output_tokens || 0
      });

      var drafts = (r2.json && Array.isArray(r2.json.entries)) ? r2.json.entries : [];
      for (var ei = 0; ei < drafts.length; ei++) {
        var draft = drafts[ei] || {};
        // 固定/结构字段一律以流水线值为准，LLM 给的同名字段不信任
        var id = l2.makeId({ sourceFile: paths.sourceFile, turnId: fixed.source_turn, entryIndex: ei });
        var candidate = {
          id: id,
          schema_version: fixed.schema_version,
          source_session: fixed.source_session,
          source_turn: fixed.source_turn,
          pointer: fixed.pointer,
          trigger: draft.trigger,
          steps: draft.steps,
          verification: draft.verification,
          evidence_quote: undefined, // 下面经 A3.2 脱敏后填
          status: fixed.status,
          created_at: fixed.created_at
        };

        // 证据必过 A3.2 safeEvidence：绝不把原文塞进 L2
        var frag = safe.safeEvidence(typeof draft.evidence_quote === "string" ? draft.evidence_quote : rawText, {
          pointer: paths.sourceFile + "#" + fixed.source_turn,
          sessionId: paths.sessionId,
          seq: fixed.pointer.turn_range[0],
          eventType: "distilled-evidence"
        });
        candidate.evidence_quote = frag.text;

        var vr = l2.validateL2(candidate);
        if (!vr.valid) {
          diagnostics.push({
            code: "L2_INVALID_DROPPED", session_id: paths.sessionId, turn: fixed.source_turn,
            entry_index: ei, errors: vr.errors
          });
          continue;
        }
        // 每条 L2 的 token 用量写进 diagnostics（A4.3 汇总；条目本身须严格过 A4.1
        // additionalProperties:false，故不在条目上加任何扩展字段）。超限标记留到 A4.3。
        entries.push(candidate);
        diagnostics.push({
          code: "L2_ACCEPTED", session_id: paths.sessionId, turn: fixed.source_turn,
          entry_index: ei, id: id,
          usage: {
            input_tokens: (r1.usage && r1.usage.input_tokens || 0) + (r2.usage && r2.usage.input_tokens || 0),
            output_tokens: (r1.usage && r1.usage.output_tokens || 0) + (r2.usage && r2.usage.output_tokens || 0),
            cost_usd: undefined
          },
          evidence_needs_review: frag.needsReview === true
        });
      }
    }
  }

  return { entries: entries, diagnostics: diagnostics };
}

module.exports = { distill, sourcePaths, turnFixed };
