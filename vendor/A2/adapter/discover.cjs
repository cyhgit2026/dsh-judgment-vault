'use strict'

/**
 * A2.1 会话文件发现器：只枚举会话日志文件，不解压、不解析、不归一。
 * 结构: <dshHome>/sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd
 */

const fs = require('fs')
const path = require('path')
const os = require('os')

// schema 变化时只改这里，便于 DSH 升级后单点修改
const SESSION_FILE_NAMES = ['session.v4.jsonl.zstd']
const SESSIONS_DIR = 'sessions'
const EXCLUDED_DIRS = new Set(['session-trash'])

/** 解析 dshHome: 显式入参 > DSH_HOME > ~/.dsh；空白视为未设。 */
function resolveDshHome(dshHome) {
  function pick(v) { return (typeof v === 'string' && v.trim() !== '') ? v.trim() : undefined }
  var home = pick(dshHome) || pick(process.env.DSH_HOME) || path.join(os.homedir(), '.dsh')
  return path.resolve(home)
}

/**
 * 枚举会话日志文件。
 * @param {string} [dshHome]
 * @returns {Array<{sessionId: string, workspaceSlug: string, filePath: string}>}
 */
function discoverSessionFiles(dshHome) {
  var home = resolveDshHome(dshHome)
  var sessionsRoot = path.join(home, SESSIONS_DIR)
  var results = []
  var diagnostics = []
  var workspaces
  try {
    workspaces = fs.readdirSync(sessionsRoot, { withFileTypes: true })
  } catch (err) {
    diagnostics.push('cannot read sessions root "' + sessionsRoot + '": ' + (err && err.message ? err.message : err))
    discoverSessionFiles.lastDiagnostics = diagnostics
    return results
  }
  for (var i = 0; i < workspaces.length; i++) {
    var ws = workspaces[i]
    if (!ws.isDirectory()) continue
    if (EXCLUDED_DIRS.has(ws.name.toLowerCase())) continue
    var wsPath = path.join(sessionsRoot, ws.name)
    var sessionDirs
    try { sessionDirs = fs.readdirSync(wsPath, { withFileTypes: true }) }
    catch (err) { diagnostics.push('cannot read workspace "' + wsPath + '": ' + (err && err.message ? err.message : err)); continue }
    for (var j = 0; j < sessionDirs.length; j++) {
      var sd = sessionDirs[j]
      if (!sd.isDirectory()) continue
      if (EXCLUDED_DIRS.has(sd.name.toLowerCase())) continue
      for (var k = 0; k < SESSION_FILE_NAMES.length; k++) {
        var fp = path.join(wsPath, sd.name, SESSION_FILE_NAMES[k])
        try {
          if (fs.statSync(fp).isFile()) {
            results.push({
              sessionId: sd.name,
              workspaceSlug: ws.name,
              filePath: fp
            })
          }
        } catch (err) {
          diagnostics.push('skip "' + fp + '": ' + (err && err.message ? err.message : err))
        }
      }
    }
  }
  discoverSessionFiles.lastDiagnostics = diagnostics
  return results
}

module.exports = {
  discoverSessionFiles: discoverSessionFiles,
  resolveDshHome: resolveDshHome,
  SESSION_FILE_NAMES: SESSION_FILE_NAMES,
  SESSIONS_DIR: SESSIONS_DIR,
  EXCLUDED_DIRS: EXCLUDED_DIRS
}

// CLI 自测入口：node discover.cjs [dshHome]  -> 打印总数/按 workspace 分布/诊断
if (require.main === module) {
  var files = discoverSessionFiles(process.argv[2])
  var byWs = {}
  files.forEach(function (f) { byWs[f.workspaceSlug] = (byWs[f.workspaceSlug] || 0) + 1 })
  var forms = files.reduce(function (a, f) {
    var k = /^session-/.test(f.sessionId) ? 'prefixed' : 'bare'
    a[k] = (a[k] || 0) + 1
    return a
  }, {})
  console.log('resolved home: ' + resolveDshHome(process.argv[2]))
  console.log('TOTAL: ' + files.length)
  console.log('BY WORKSPACE: ' + JSON.stringify(byWs))
  console.log('ID FORMS: ' + JSON.stringify(forms))
  console.log('TRASH entries: ' + files.filter(function (f) { return /session-trash/i.test(f.filePath) }).length)
  console.log('ALL ABSOLUTE: ' + files.every(function (f) { return path.isAbsolute(f.filePath) }))
  console.log('ALL EXIST: ' + files.every(function (f) { return fs.existsSync(f.filePath) }))
  console.log('DIAGNOSTICS: ' + JSON.stringify(discoverSessionFiles.lastDiagnostics))
}
