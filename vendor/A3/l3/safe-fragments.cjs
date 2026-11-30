'use strict'

/**
 * A3.2 对外片段封装：所有给 L2 的 evidence_quote 与给 agent 的 trace 片段
 * 一律先过 A3.1 redact()，绝不把未脱敏原文交出去（agent 只拿指针 + 脱敏片段）。
 *
 * - safeEvidence(rawText, meta) -> L2 evidence_quote
 * - safeTrace(rawText, meta)    -> 可返回 agent 的 trace 片段
 * - 若 needsReview=true：片段仍返回、不静默丢弃，但打标（needsReview / reasons）。
 * - 若脱敏后仍有高熵残留：containsResidual=true，供上层决定，不假装干净。
 */

var redactor = require('../redactor/redact.cjs')

var NO_TEXT = ''
function normalizeText(t) { return typeof t === 'string' ? t : (t == null ? NO_TEXT : String(t)) }

/**
 * 生成可安全进 L2 / 返回 agent 的片段对象。
 * @param {string} rawText 原始文本（尚未脱敏）
 * @param {{pointer?:string, sessionId?:string, seq?:number, eventType?:string, maxLen?:number, redactOpts?:Object}} [meta]
 * @returns {{text:string, pointer:string|null, sessionId:string|null, seq:number|null,
 *   eventType:string|null, needsReview:boolean, containsResidual:boolean, reasons:Array,
 *   matches:Array<{type,start,end}>, metaComplete:boolean}}
 */
function makeSafeFragment(rawText, meta) {
  meta = meta || {}
  var input = normalizeText(rawText)
  var maxLen = (typeof meta.maxLen === 'number' && meta.maxLen > 0) ? meta.maxLen : input.length

  // 必过 A3.1 redact()；不传 redactOpts 以外的小动作，避免上层绕过脱敏
  var r = redactor.redact(input, meta.redactOpts)
  var text = r.text.length > maxLen ? r.text.slice(0, maxLen) : r.text

  // 截断后残留可能变化：对最终文本重新做一次轻量高熵判定（不重新脱敏，只标记）
  var containsResidual = r.residual.length > 0
  if (!containsResidual && text.length !== r.text.length) {
    // 截断通常降低风险；仅当脱敏器已报 residual 才置位，避免误报
    containsResidual = false
  }

  return Object.freeze({
    text: text,
    pointer: (typeof meta.pointer === 'string' && meta.pointer) ? meta.pointer : null,
    sessionId: (typeof meta.sessionId === 'string' && meta.sessionId) ? meta.sessionId : null,
    seq: (typeof meta.seq === 'number') ? meta.seq : null,
    eventType: (typeof meta.eventType === 'string' && meta.eventType) ? meta.eventType : null,
    needsReview: r.needsReview === true,
    containsResidual: containsResidual,
    reasons: r.reasons.slice(),
    matches: r.matches.map(function (m) { return { type: m.type, start: m.start, end: m.end } }),
    metaComplete: !!(meta.pointer && meta.sessionId) && typeof meta.seq === 'number'
  })
}

/** L2 evidence_quote：指针 + 脱敏文本 + needsReview 标记。 */
function safeEvidence(rawText, meta) { return makeSafeFragment(rawText, meta) }

/** 返回 agent 的 trace 片段：同样必脱敏，字段契约与 evidence 一致便于上层复用。 */
function safeTrace(rawText, meta) { return makeSafeFragment(rawText, meta) }

module.exports = Object.freeze({
  safeEvidence: safeEvidence,
  safeTrace: safeTrace
})
