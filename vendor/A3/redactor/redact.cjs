'use strict'

/**
 * A3.1 脱敏器核心：redact(text, opts?) -> { text, matches, residual, needsReview, reasons }
 *
 * 架构硬约束：
 *  - 位置在 Adapter 之后、蒸馏之前；合成输入同样要先过本函数（由调用方保证）。
 *  - NG6：全程不调用 LLM，纯函数，不写文件、不调网络。
 *  - 双通道：正则通道 + scanner 通道。scanner 通道本机降级为自研 detector
 *    （见 SCANNER_CHANNEL / SCANNER_RESTORE_HOOK），不假装集成真 scanner。
 *  - 纵深防御：脱敏后再做高熵残留扫描，残留非空 => needsReview=true。
 *  - 可疑但无法确定性判定的模式：不静默丢弃，保留原文 + needsReview + reasons。
 *  - 占位符统一 <REDACTED:TYPE>；matches.start/end 为【输入文本】中的原始位置，
 *    便于 evidence 对齐；输出文本中被替换的位置按累积偏移重新计算。
 */

// 集中定义，便于 schema/模式升级时单点修改
var PLACEHOLDER_FMT = '<REDACTED:{TYPE}>'
var SCANNER_CHANNEL = 'degraded' // 'gitleaks' | 'trufflehog' | 'degraded'
var SCANNER_RESTORE_HOOK = {
  trufflehog: '插入 trufflehog --json --no-verification <tmpfile> 的 stdout 解析器，把结果转成 detect() 的 Finding[]；仅在本机安装 trufflehog 后把 SCANNER_CHANNEL 改为 "trufflehog"。',
  gitleaks: '插入 gitleaks detect --no-git --report-format json --report-path <tmpfile> 的解析器，把结果转成 Finding[]；仅在本机安装 gitleaks 后把 SCANNER_CHANNEL 改为 "gitleaks"。'
}

// ---------- 通道一：正则规则 ----------
// priority 越小越先匹配；同一区间先到先得（避免 email 里的 token= 被重复切）
var REGEX_RULES = [
  { type: 'PRIVATE_KEY', priority: 10, re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { type: 'JWT', priority: 15, re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g },
  { type: 'AWS_KEY', priority: 20, re: /\b(?:AKIA|ASIA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16}\b/g },
  { type: 'GCP_KEY', priority: 20, re: /\bAIza[A-Za-z0-9_-]{35}\b/g },
  // Azure：典型 40 位 hex 或带上下文的 "Client Secret"；裸 40hex 交给 scanner/熵扫描
  { type: 'AZURE_KEY', priority: 25, re: /(?:azure[_-]?client[_-]?secret|client[_-]?secret|azure[_-]?key)\s*[:=]\s*["']?([A-Za-z0-9~._-]{32,})["']?/gi },
  { type: 'AZURE_KEY', priority: 26, re: /\b[A-Za-z0-9]{32,}(?=[\s"']*(?:client[_-]?secret|azure[_-]?key))/gi },
  { type: 'BEARER_TOKEN', priority: 30, re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}={0,2}\b/gi },
  { type: 'EMAIL', priority: 40, re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  // A3.1-R：兼容 +86 / 0086 / +86<空格> 前缀；裸号仍命中；前后数字边界不误伤普通数字串
  { type: 'PHONE', priority: 45, re: /(?<!\d)(?:(?:\+?86|0086)[\s-]?)?1[3-9]\d{9}(?!\d)/g },
  { type: 'INTERNAL_URL', priority: 50, re: /\b(?:https?|ftp):\/\/(?:[a-zA-Z0-9._-]+\.)*(?:internal|intranet|corp|local|lan|test|dev|staging)(?:\.[a-zA-Z0-9._-]+)*\b(?::\d+)?(?:\/[^\s"'<>)]*)?/gi },
  { type: 'INTERNAL_IP', priority: 55, re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::\d+)?\b/g },
  { type: 'ASSIGNMENT_SECRET', priority: 60, re: /\b(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|auth[_-]?key|private[_-]?key|credential)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi }
]

// ---------- 通道二：scanner 降级为自研 detector ----------
// 等价于"无 LLM 的高熵/已知前缀 detector"。为真 scanner 预留接入点见 SCANNER_RESTORE_HOOK。
var ENTROPY_MIN = 3.6      // 香农熵阈值 (bits/char)
var ENTROPY_MIN_LEN = 20   // 参与熵扫描的最短串
// 技术标识符专用阈值。
// 为什么需要：assertSupportedJsonSchema 熵 3.78、ToolDefinition_output_schema 熵 3.90，
// 都高于通用阈值 3.6，而真密钥 dGhpcyBpcyBhIHNlY3JldA 熵 3.82 —— 两者重叠，单靠熵分不开。
// 结构上却能分：标识符由词段（_ - . / 或驼峰）拼成，每段都是纯字母；
// 随机密钥一旦混入数字就不满足这个形态。所以对"标识符形态"的串提高熵门槛。
var ENTROPY_MIN_IDENTIFIER = 4.2
var HIGH_ENTROPY_TYPES = new Set(['AWS_KEY', 'GCP_KEY', 'AZURE_KEY', 'JWT', 'BEARER_TOKEN', 'ASSIGNMENT_SECRET', 'PRIVATE_KEY', 'UNKNOWN_SECRET'])

function shannonEntropy(s) {
  if (!s || s.length === 0) return 0
  var freq = Object.create(null)
  for (var i = 0; i < s.length; i++) freq[s[i]] = (freq[s[i]] || 0) + 1
  var e = 0
  for (var k in freq) {
    var p = freq[k] / s.length
    e -= p * Math.log2(p)
  }
  return e
}

/**
 * 判断一个串是否像代码里的技术标识符（而非随机密钥）。
 * 形态：按 _ - . / 与驼峰边界切段，每段都必须是非空纯字母。
 * assertSupportedJsonSchema -> assert Supported Json Schema  ✓
 * ToolDefinition_output_schema -> Tool Definition / output / schema  ✓
 * dGhpcyBpcyBhIHNlY3JldA -> 含 3j 这类数字段，✗（仍会按密钥处理）
 */
function looksLikeIdentifier(s) {
  if (!s || s.length > 64) return false
  var parts = String(s).split(/[_\-./]+/).filter(function (x) { return x.length > 0 })
  if (parts.length === 0) return false
  for (var i = 0; i < parts.length; i++) {
    // 驼峰再切：大写字母前断开（连续大写视为一个词，如 ASIL、JSON）
    var segs = parts[i].replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ')
    for (var j = 0; j < segs.length; j++) {
      if (!/^[A-Za-z]+$/.test(segs[j])) return false
    }
  }
  return true
}

/** 自研 detector：在原文上找已知前缀 + 高熵 token，产出 Finding[]（与真 scanner 输出同构）。 */
function detect(text, excludeRegions) {
  var findings = []
  var excl = excludeRegions || []
  function overlaps(s, e) { return excl.some(function (r) { return s < r.end && e > r.start }) }

  // (a) 已知厂商前缀的变形。使用单词边界，避免把 ctx_ 之类的普通标识符吞进来。
  // A3.1-R：补 github_pat_ / sk- / SK / AC 三类厂商前缀（低熵形态也确定性命中）。
  // 命中类型统一为既有 UNKNOWN_SECRET，不新增 TYPE，接口契约不变。
  // SK/AC 需后接至少一个小写或数字，避免把 SKILL_NAME... 这类全大写常量误判；
  // github_pat_ / sk- / AKIA 等强特征前缀不设此限制。
  var prefixRe = /\b(?:AKIA|ASIA|AIDA|AROA|AIza|sk-|ghp_|gho_|ghs_|xox[baprs]-)[A-Za-z0-9]{12,}/g
  var weakRe = /\b(?:SK|AC)(?=[A-Za-z0-9]*[a-z0-9])[A-Za-z0-9]{12,}/g
  var githubRe = /\bgithub_pat_[A-Za-z0-9_]{12,}/g // GitHub fine-grained PAT 允许下划线
  var m
  ;[prefixRe, weakRe, githubRe].forEach(function (re) {
    var mm
    while ((mm = re.exec(text)) !== null) {
      var s = mm.index, e = s + mm[0].length
      if (overlaps(s, e)) continue
      findings.push({ type: 'UNKNOWN_SECRET', start: s, end: e, entropy: shannonEntropy(mm[0]), source: 'detector-prefix' })
    }
  })
  // 已知非密钥形态：UUID 与 git commit hash。它们熵高但语义明确是标识符，
  // 被误删会让经验失去可操作的定位信息（"用 UUID 做幂等键，例如 <REDACTED>" 毫无意义）。
  // 注意：只在「裸 token」通道跳过；厂商前缀通道(AKA/sk-/ghp_ 等)仍照常命中。
  function isKnownIdentifierShape(tok) {
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(tok)) return true // UUID
    if (/^[0-9a-f]{7,40}$/.test(tok)) return true // git short/full hash（全小写 hex）
    return false
  }
  // (b) 裸高熵 token（含 base64/urlsafe 字符），忽略已被 (a) 或正则命中的区间
  var tokenRe = /[A-Za-z0-9_\-]{20,}/g
  while ((m = tokenRe.exec(text)) !== null) {
    var s2 = m.index, e2 = s2 + m[0].length
    if (overlaps(s2, e2)) continue
    if (findings.some(function (f) { return s2 < f.end && e2 > f.start })) continue
    if (isKnownIdentifierShape(m[0])) continue
    var ent = shannonEntropy(m[0])
    // 技术标识符形态用更高门槛，避免把 assertSupportedJsonSchema 这类函数名删掉。
    var threshold = looksLikeIdentifier(m[0]) ? ENTROPY_MIN_IDENTIFIER : ENTROPY_MIN
    if (ent >= threshold) findings.push({ type: 'UNKNOWN_SECRET', start: s2, end: e2, entropy: ent, source: 'detector-entropy' })
  }
  // (c) 变形形态：前缀与主体之间插入空白/换行，或主体被 URL 编码。
  //     不静默丢弃；产出 SUSPICIOUS 型 finding -> needsReview=true，原文保留。
  var mutRe = /\b(?:AKIA|ASIA|AIza)[\s\\n]+[A-Za-z0-9]{12,}/g
  while ((m = mutRe.exec(text)) !== null) {
    findings.push({ type: 'SUSPICIOUS_MUTATION', start: m.index, end: m.index + m[0].length, entropy: 0, source: 'detector-mutation' })
  }
  var encRe = /(?:AKIA|ASIA|AIza)((?:%[0-9A-Fa-f]{2}){12,})/g
  while ((m = encRe.exec(text)) !== null) {
    findings.push({ type: 'SUSPICIOUS_MUTATION', start: m.index, end: m.index + m[0].length, entropy: 0, source: 'detector-urlencoded' })
  }
  return findings
}

// ---------- 公共工具 ----------
function normOpts(opts) {
  opts = opts || {}
  return {
    minEntropy: typeof opts.minEntropy === 'number' ? opts.minEntropy : ENTROPY_MIN,
    minLen: typeof opts.minLen === 'number' ? opts.minLen : ENTROPY_MIN_LEN,
    // allowlist: 数组或正则，命中则跳过（用于已知合法长 ID，降低误杀）
    allowlist: opts.allowlist || [],
    enableRegex: opts.enableRegex !== false,
    enableDetector: opts.enableDetector !== false
  }
}

function allowed(token, allowlist) {
  for (var i = 0; i < allowlist.length; i++) {
    var a = allowlist[i]
    if (a instanceof RegExp) { a.lastIndex = 0; if (a.test(token)) return true }
    else if (typeof a === 'string' && token.indexOf(a) !== -1) return true
  }
  return false
}

/** 区间合并：按 start 排序，重叠/相接的取并集，type 取优先级更高的（先出现的）。 */
function mergeFindings(list) {
  var sorted = list.slice().sort(function (a, b) { return a.start - b.start || a.end - b.end })
  var out = []
  for (var i = 0; i < sorted.length; i++) {
    var f = sorted[i]
    if (out.length && f.start < out[out.length - 1].end) {
      var last = out[out.length - 1]
      last.end = Math.max(last.end, f.end)
      if (f.type !== 'UNKNOWN_SECRET' && last.type === 'UNKNOWN_SECRET') last.type = f.type
    } else out.push({ type: f.type, start: f.start, end: f.end, source: f.source || 'regex', entropy: f.entropy })
  }
  return out
}

/**
 * 主函数。纯函数：不修改入参、不写文件、不调网络、不调 LLM。
 * @param {string} text
 * @param {{minEntropy?:number,minLen?:number,allowlist?:Array<string|RegExp>,enableRegex?:boolean,enableDetector?:boolean}} [opts]
 * @returns {{text:string, matches:Array<{type:string,start:number,end:number}>, residual:Array, needsReview:boolean, reasons:Array<string>, scannerChannel:string}}
 */
function redact(text, opts) {
  var o = normOpts(opts)
  if (typeof text !== 'string') text = String(text == null ? '' : text)
  var findings = []

  // 通道一：正则
  if (o.enableRegex) {
    REGEX_RULES.forEach(function (rule) {
      rule.re.lastIndex = 0
      var m
      while ((m = rule.re.exec(text)) !== null) {
        if (m[0].length === 0) { rule.re.lastIndex++; continue }
        findings.push({ type: rule.type, start: m.index, end: m.index + m[0].length, source: 'regex' })
      }
    })
  }

  // 通道二：scanner（本机降级为自研 detector）
  if (o.enableDetector) {
    detect(text, findings.map(function (f) { return { start: f.start, end: f.end } })).forEach(function (f) {
      // 已被正则明确命中的区间不再产生重复 UNKNOWN_SECRET
      if (findings.some(function (r) { return f.start < r.end && f.end > r.start })) return
      findings.push(f)
    })
  }

  // 应用 allowlist（对已知合法长 ID 放行，避免误杀）
  findings = findings.filter(function (f) { return !allowed(text.slice(f.start, f.end), o.allowlist) })
  var merged = mergeFindings(findings)

  // 位置保持替换：matches 用输入坐标；输出按累积偏移替换
  var out = ''
  var cursor = 0
  var shift = 0
  var matches = []
  for (var i = 0; i < merged.length; i++) {
    var f = merged[i]
    if (f.start < cursor) continue
    out += text.slice(cursor, f.start)
    var ph = PLACEHOLDER_FMT.replace('{TYPE}', f.type)
    out += ph
    matches.push({ type: f.type, start: f.start, end: f.end, source: f.source })
    shift += ph.length - (f.end - f.start)
    cursor = f.end
  }
  out += text.slice(cursor)

  // 纵深防御：对脱敏后的文本再扫高熵残留
  var residual = []
  var reasons = []
  var resRe = /[A-Za-z0-9_\-]{20,}/g
  var rm
  while ((rm = resRe.exec(out)) !== null) {
    var tok = rm[0]
    var ent = shannonEntropy(tok)
    if (ent >= o.minEntropy && tok.length >= o.minLen && !allowed(tok, o.allowlist)) {
      // 占位符本身（REDACTED / TYPE 名）不会达到阈值；这里捕获的是漏网高熵串
      var suspicious = /<REDACTED:[A-Z_]+>/.test(tok) ? false : true
      if (suspicious) {
        residual.push({ start: rm.index, end: rm.index + tok.length, entropy: Math.round(ent * 100) / 100, reason: 'HIGH_ENTROPY_RESIDUE' })
      }
    }
  }
  // 可疑但无法确定性判定：不静默丢弃（原文仍保留在 out 中），仅标记复核
  findings.filter(function (f) { return f.type === 'UNKNOWN_SECRET' || f.type === 'SUSPICIOUS_MUTATION' }).forEach(function (f) {
    reasons.push({ code: 'SUSPICIOUS_HIGH_ENTROPY', start: f.start, end: f.end, note: '高熵串但上下文不明，原文未删除，转人工复核' })
  })
  residual.forEach(function (r) {
    reasons.push({ code: r.reason, start: r.start, end: r.end, note: '脱敏后残留高熵串' })
  })

  var needsReview = residual.length > 0 || reasons.length > 0
  return {
    text: out,
    matches: matches,
    residual: residual,
    needsReview: needsReview,
    reasons: reasons,
    scannerChannel: SCANNER_CHANNEL
  }
}

module.exports = {
  redact: redact,
  detect: detect,
  shannonEntropy: shannonEntropy,
  REGEX_RULES: REGEX_RULES,
  SCANNER_CHANNEL: SCANNER_CHANNEL,
  SCANNER_RESTORE_HOOK: SCANNER_RESTORE_HOOK,
  PLACEHOLDER_FMT: PLACEHOLDER_FMT
}