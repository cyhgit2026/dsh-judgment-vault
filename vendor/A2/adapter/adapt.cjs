"use strict"

/** A2.3 归一与 turn 切分：adaptAll(dshHome) -> Array<Session>。不做脱敏/蒸馏/入库。 */

var discover = require("./discover.cjs")
var reader = require("./read.cjs")

// 边界识别集中定义，turn 边界事件改名时单点修改
var TURN_START = "turn/start"
var TURN_END = "turn/end"
var STEP_START = "step/start"
var STEP_END = "step/end"
function norm(x) { return typeof x === "string" ? x.replace(/^session-/, "") : x }

function diag(code, extra) {
  var d = { code: code }; if (extra) Object.keys(extra).forEach(function (k) { d[k] = extra[k] }); return d
}

/** 以 turn/end 为界切分；无边界事件降级为单 Turn 并记 NO_TURN_BOUNDARY。 */
function splitTurns(events, diagnostics) {
  var turns = []
  var current = null
  function start(ev, forced) {
    current = {
      turnIndex: (ev && typeof ev.data === "object" && typeof ev.data.turn === "number") ? ev.data.turn : turns.length + 1,
      startSeq: ev && typeof ev.seq === "number" ? ev.seq : null,
      startSeqRaw: ev && typeof ev.seq === "number" ? ev.seq : null,
      startRaw: ev && typeof ev.time === "number" ? ev.time : null,
      endSeq: null, endRaw: null, eventCount: 0, events: [], stepBoundaries: [], forced: !!forced
    }
  }
  for (var i = 0; i < events.length; i++) {
    var ev = events[i]
    if (!current) start(ev, false)
    current.events.push(ev)
    current.eventCount++
    if (ev.type === STEP_START || ev.type === STEP_END) {
      current.stepBoundaries.push({ type: ev.type, seq: ev.seq, step: ev.data && ev.data.step })
    }
    if (ev.type === TURN_END) {
      current.endSeq = ev.seq
      current.endRaw = ev.time
      turns.push(current)
      current = null
    }
  }
  if (current) {
    current.endSeq = current.events.length && current.events[current.events.length - 1].seq !== undefined
      ? current.events[current.events.length - 1].seq : null
    current.endRaw = current.events.length && current.events[current.events.length - 1].time !== undefined
      ? current.events[current.events.length - 1].time : null
    diagnostics.push(diag("UNCLOSED_TURN", { turnIndex: current.turnIndex, eventCount: current.eventCount }))
    turns.push(current)
  }
  if (turns.length === 0) diagnostics.push(diag("NO_EVENTS"))
  else if (turns.length === 1 && turns[0].events.length && turns[0].events[0].type !== TURN_START) {
    diagnostics.push(diag("NO_TURN_BOUNDARY", { eventCount: turns[0].eventCount }))
  }
  return turns
}

/**
 * 主流水线：发现 -> 读取 -> 按 session 组装 -> turn 切分。
 * @param {string} [dshHome]
 * @returns {Array<{sessionId:string, header:Object, parentSession:string|null, parent_session:string|null,
 *   parent_missing:boolean, origin:string|null, delegationDepth:number, turns:Array, diagnostics:Array}>}
 */
function adaptAll(dshHome) {
  var files = discover.discoverSessionFiles(dshHome)
  var sessions = []
  var idSet = new Set(files.map(function (f) { return f.sessionId }))
  var normIdSet = new Set(files.map(function (f) { return norm(f.sessionId) }))
  for (var i = 0; i < files.length; i++) {
    var f = files[i]
    var r = reader.readSessionFile(f.filePath)
    var diagnostics = r.diagnostics.slice()
    var header = r.header || {}
    var sid = header.id || f.sessionId
    var rawParent = header.parentSession || null
    var parentNorm = rawParent ? norm(rawParent) : null
    var parentMissing = false
    if (rawParent && !normIdSet.has(parentNorm)) {
      parentMissing = true
      diagnostics.push(diag("PARENT_MISSING", { parentSession: parentNorm }))
    }
    if (header.id && header.id !== f.sessionId) diagnostics.push(diag("HEADER_DIR_MISMATCH", { dir: f.sessionId, headerId: header.id }))
    var turns = splitTurns(r.events, diagnostics)
    sessions.push({
      sessionId: sid,
      workspaceSlug: f.workspaceSlug,
      header: header,
      parentSession: rawParent,
      parent_session: parentNorm,
      parent_missing: parentMissing,
      origin: header.origin || null,
      delegationDepth: typeof header.delegationDepth === "number" ? header.delegationDepth : 0,
      turns: turns,
      diagnostics: diagnostics,
      stats: {
        eventCount: r.events.length,
        turnCount: turns.length,
        stepCount: turns.reduce(function (n, t) { return n + t.stepBoundaries.length }, 0),
        frameCount: r.meta.frameCount,
        parseErrorCount: r.meta.parseErrorCount
      }
    })
  }
  sessions.sort(function (a, b) { return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0 })
  return sessions
}

module.exports = { adaptAll: adaptAll, splitTurns: splitTurns, norm: norm, TURN_START: TURN_START, TURN_END: TURN_END }

// CLI: node adapt.cjs [dshHome] -> 只打印统计数字
if (require.main === module) {
  var ss = adaptAll(process.argv[2])
  var totalEvents = ss.reduce(function (n, s) { return n + s.stats.eventCount }, 0)
  var attached = ss.filter(function (s) { return s.parent_session && !s.parent_missing }).length
  var orphans = ss.filter(function (s) { return s.parent_missing }).length
  var roots = ss.filter(function (s) { return !s.parentSession }).length
  console.log(JSON.stringify({
    sessions: ss.length, totalEvents: totalEvents,
    turnCounts: ss.map(function (s) { return s.stats.turnCount }),
    attached: attached, orphans: orphans, roots: roots,
    sessionsWithDiagnostics: ss.filter(function (s) { return s.diagnostics.length > 0 }).length
  }))
}
