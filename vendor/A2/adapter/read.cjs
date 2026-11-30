"use strict"

/**
 * A2.2 单文件 zstd 多帧解压读取器：filePath -> { header, events, diagnostics, meta }。
 * 不解压整文件一次、不用流式 decoder（两者均只出首帧），必须逐帧。
 */

var fs = require("fs")
var os = require("os")
var path = require("path")
var zlib = require("zlib")

// schema / 算法变化时只改这里
var ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
var HEADER_TYPE = "session"
var ENVELOPE_FIELDS = ["type", "seq", "time", "data"]
var KNOWN_TYPES = new Set([
  "session", "permission/preset", "sandbox/mode", "approval/policy",
  "agent/inbox/spliced", "turn/start", "step/start", "step/end", "turn/end",
  "system/message", "user/message", "assistant/message", "developer/message",
  "assistant/attempt", "request/header", "request/context", "session/title",
  "session/title-llm-request", "session-log-deepseek/delivery-accepted",
  "tool/call", "tool/result", "job/registered", "job/settled",
  "todo/write", "approval/asked", "approval/decided", "deliverables/presented",
  "workspace/changes", "llm/retry", "llm/retry-started", "session/end-seed",
  "web/deepseek-search-llm-request", "subagent/descriptor",
  "subagent/catalog", "model/selection", "team/mode",
  "agent-preset/selected", "tool/ptc-dispatch-start", "tool/ptc-dispatch"
])

function diag(code, extra) {
  var d = { code: code }
  if (extra) Object.keys(extra).forEach(function (k) { d[k] = extra[k] })
  return d
}

function findFrameOffsets(buf) {
  var offs = []
  var a = ZSTD_MAGIC[0], b = ZSTD_MAGIC[1], cc = ZSTD_MAGIC[2], d = ZSTD_MAGIC[3]
  for (var i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === a && buf[i + 1] === b && buf[i + 2] === cc && buf[i + 3] === d) offs.push(i)
  }
  return offs
}

/**
 * @param {string} filePath
 * @param {number} [lastSeq] 传入则只返回 seq > lastSeq 的事件（全量解压后内存过滤）
 * @returns {{header:Object|null, events:Array<Object>, diagnostics:Array<Object>, meta:Object}}
 */
function readSessionFile(filePath, lastSeq) {
  var diagnostics = []
  var meta = { frameCount: 0, frameFailures: 0, decompressedBytes: 0, lineCount: 0, parseErrorCount: 0, eventCount: 0, filteredOut: 0 }
  var result = { header: null, events: [], diagnostics: diagnostics, meta: meta }
  // Node 版本能力检查：zstdDecompressSync 自 Node v22.15.0 起提供。
  // 缺失时若不显式报错，会走 FRAME_DECOMPRESS_FAILED 诊断，最终表现为
  // "/distill 扫描 N 个会话、新增 0 条"——静默失败，用户根本想不到是运行时版本问题。
  if (typeof zlib.zstdDecompressSync !== "function") {
    diagnostics.push(diag("ZSTD_UNSUPPORTED", { hint: "需要 Node >= 22.15.0，当前 " + process.version }))
    return result
  }
  var buf
  try { buf = fs.readFileSync(filePath) }
  catch (e) { diagnostics.push(diag("READ_FAILED", { reason: String((e && e.message) || e) })); return result }
  if (buf.length === 0) { diagnostics.push(diag("EMPTY_FILE")); return result }
  var offs = findFrameOffsets(buf)
  meta.frameCount = offs.length
  if (offs.length === 0) { diagnostics.push(diag("NO_FRAMES")); return result }
  if (offs[0] !== 0) diagnostics.push(diag("LEADING_BYTES", { bytes: offs[0] }))
  var parts = []
  for (var i = 0; i < offs.length; i++) {
    var start = offs[i]
    var end = (i + 1 < offs.length) ? offs[i + 1] : buf.length
    if (end <= start) { meta.frameFailures++; diagnostics.push(diag("EMPTY_FRAME_SEGMENT", { index: i, offset: start })); continue }
    try {
      var out = zlib.zstdDecompressSync(buf.subarray(start, end))
      meta.decompressedBytes += out.length
      parts.push(out)
    } catch (e) {
      meta.frameFailures++
      diagnostics.push(diag("FRAME_DECOMPRESS_FAILED", { index: i, offset: start, reason: String((e && e.message) || e) }))
    }
  }
  if (parts.length === 0) { diagnostics.push(diag("NO_DECOMPRESSED_FRAMES")); return result }
  var text = Buffer.concat(parts).toString("utf8")
  var lines = text.split("\n").filter(function (l) { return l.trim().length > 0 })
  meta.lineCount = lines.length
  var objs = []
  for (var j = 0; j < lines.length; j++) {
    try { objs.push(JSON.parse(lines[j])) }
    catch (e) { meta.parseErrorCount++; diagnostics.push(diag("LINE_PARSE_FAILED", { line: j, reason: String((e && e.message) || e) })) }
  }
  if (objs.length === 0) { diagnostics.push(diag("NO_PARSEABLE_LINES")); return result }
  var first = objs[0]
  if (first && first.type === HEADER_TYPE) result.header = first
  else diagnostics.push(diag("HEADER_MISSING", { firstType: (first && first.type) || null }))
  var events = objs.slice(result.header ? 1 : 0)
  for (var k = 0; k < events.length; k++) {
    var ev = events[k]
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) { diagnostics.push(diag("EVENT_NOT_OBJECT", { line: k + 1 })); continue }
    if (!KNOWN_TYPES.has(ev.type)) diagnostics.push(diag("UNKNOWN_EVENT_TYPE", { type: String(ev.type), line: k + 1 }))
    else {
      var missing = ENVELOPE_FIELDS.filter(function (f) { return !(f in ev) })
      if (missing.length) {
        diagnostics.push(diag("LEGACY_EVENT", { type: ev.type, seq: ev.seq, missing: missing }))
        try { Object.defineProperty(ev, "__legacyMissing", { value: missing, enumerable: false, configurable: true }) } catch (e) {}
      }
    }
    if (typeof ev.seq !== "number") diagnostics.push(diag("EVENT_WITHOUT_SEQ", { type: String(ev.type), line: k + 1 }))
  }
  var seqs = events.filter(function (e) { return e && typeof e.seq === "number" }).map(function (e) { return e.seq })
  for (var s = 1; s < seqs.length; s++) {
    if (seqs[s] !== seqs[s - 1] + 1) diagnostics.push(diag("SEQ_GAP", { from: seqs[s - 1], to: seqs[s] }))
  }
  if (seqs.length && seqs[0] !== 0) diagnostics.push(diag("SEQ_START_NOT_ZERO", { seq: seqs[0] }))
  if (seqs.length) { meta.seqMin = seqs[0]; meta.seqMax = seqs[seqs.length - 1] }
  if (typeof lastSeq === "number") {
    var before = events.length
    events = events.filter(function (e) { return e && typeof e.seq === "number" && e.seq > lastSeq })
    meta.filteredOut = before - events.length
  }
  events.sort(function (x, y) {
    var a1 = (x && typeof x.seq === "number") ? x.seq : Number.MAX_SAFE_INTEGER
    var b1 = (y && typeof y.seq === "number") ? y.seq : Number.MAX_SAFE_INTEGER
    return a1 - b1
  })
  result.events = events
  meta.eventCount = events.length
  return result
}

module.exports = { readSessionFile: readSessionFile, findFrameOffsets: findFrameOffsets, ZSTD_MAGIC: ZSTD_MAGIC, KNOWN_TYPES: KNOWN_TYPES, HEADER_TYPE: HEADER_TYPE }

// CLI: node read.cjs <filePath> [lastSeq] -> 只打印统计数字（无事件正文）
if (require.main === module) {
  var f = process.argv[2]
  if (!f) { console.log('usage: node read.cjs <filePath> [lastSeq]'); process.exit(1) }
  var r = readSessionFile(f, process.argv[3] === undefined ? undefined : Number(process.argv[3]))
  console.log(JSON.stringify({ meta: r.meta, hasHeader: !!r.header, diagnostics: r.diagnostics.map(function (d) { return d.code }) }))
}