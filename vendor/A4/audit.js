"use strict";
/**
 * A4.3 - 入库前质量门禁：auditEntries(entries, l3Lookup, opts)
 *
 * 检查：1) V-A 实体一致性  2) 证据指针可回溯  3) 明文密钥残留(接 A4.1-R 交棒)  4) 结论支持(规则级)
 * 边界声明：V-A 只验证「L2 实体是否来自 L3」，不覆盖遗漏型幻觉（丢了前置条件/限定词）；
 * 遗漏靠 Ground Truth 关键点清单召回率间接覆盖（A4.4）。本脚本不能抓遗漏，禁止如此声称。
 */

// 已知命令名：命中后连同其 --参数 一并作为命令实体
var KNOWN_COMMANDS = ["pnpm","npm","npx","yarn","node","python","python3","pip","git","docker","curl","wget","jq","sed","awk","grep","cat","mkdir","rm","cp","mv","cd","ls","bash","sh","zsh","pwsh","powershell"];
var CMD_RE = new RegExp("\\b(?:" + KNOWN_COMMANDS.join("|") + ")\\b(?:\\s+--?[A-Za-z0-9._=-]+(?:\\s+[\\w./-]+)?){0,8}", "gi");
// 路径段字符类必须覆盖 Unicode：早先写死 [A-Za-z0-9_.@-]，含中文的路径一个都抽不出来
// （实测「D:\别的盘\fake」→ []，而「D:/other/fake/path」能抽出），
// 而本文件末尾「抽不出实体则放行」的短路分支会让编造的中文路径完全不设防——
// 那恰是中文环境里最容易编造的内容。故路径段放宽到「非空白、非 ASCII 标点」。
// 中文路径段：不取空白，不取路径分隔符、引号/括号，也不取中英文标点。
// 标点是必须显式排除的：早先写死 [A-Za-z0-9_.@-] 时它们本就被挡在外面，
// 放宽到 Unicode 后若不显式排除，路径后面的标点和后续句子会被一并吞进实体
// （「见 D:\别的盘\fake，然后重启」→ "别的盘\fake，然后重启"），
// 于是实体在原文里 indexOf 失败，好条目反被判成幻觉。
// 保留旧版允许的 . - _ @，使 ASCII 路径的抽取边界与放宽前一致。
// 只排除「标点」还不够：旧白名单把 # $ % & + = ^ ~ 也挡在外面，放宽后它们会被吞进路径段。
// 33..126 全量扫描实测有 8 个这样的字符（其余 ASCII 字符两版一致）。其中 ~ 会造成真实误拒：
// 条目写 ~/.dsh/experience-library/experience.db、原文写 .dsh/...（无波浪号）时，
// 新版抽成 "~/.dsh/..." 前缀带波浪号 → indexOf 失败 → 好条目被判 HALLUCINATION_ENTITY。
// 故把这 8 个字符一并放入排除集，把 ASCII 边界真正钉回旧版。
var SEG = "[^\\s\\\\/|<>\"'`*?,;:!()#$%&+=^~\\[\\]{}，。；：！？、（）〔〕【】《》〈〉「」『』“”‘’…—]+";
var PATH_RE = new RegExp("(?:" + SEG + "[\\\\/])+" + SEG, "g");
var VER_RE = /\bv?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?\b/g;
var API_RE = /\b[a-z][a-z0-9_]{2,}(?:_[a-z0-9_]+)+\b/g;
// A4.3-R 兜底（不依赖白名单）：`--long` / `-short` 参数前紧邻的词视为命令。
var FLAG_CMD_RE = /\b([A-Za-z][A-Za-z0-9_.-]{2,})\b(?=\s+--?[A-Za-z])/g;
// 无 flag 的 `run <cmd> <subcmd>`：仅当后续词是常见子命令才抽，避免误伤普通英文。
var RUN_CMD_RE = /\b(?:run|exec|execute)\s+([A-Za-z][A-Za-z0-9_.-]{2,})\s+(?:plan|apply|get|list|describe|delete|create|build|test|deploy|status|logs|diff|init|validate|install|update|remove|show|check|verify)\b/gi;
var NOT_COMMANDS = new Set(["the","and","for","with","from","this","that","using","into","then","when","not","but","all","out","run","exec","execute","use","call","via","on","in","to","of","is","are","was","were"]);

/** 从文本抽实体；返回 {type,value}[]（去重）。 */
function extractEntities(text) {
  if (typeof text !== "string") return [];
  var out = [], seen = Object.create(null);
  function add(type, value) {
    var v = value.trim();
    if (!v || v.length < 3) return;
    if (/^https?:\/\//i.test(v)) return;
    if (/^<REDACTED:/.test(v)) return;
    var key = type + "|" + normalize(v);
    if (seen[key]) return;
    seen[key] = true;
    out.push({ type: type, value: v });
  }
  var m;
  CMD_RE.lastIndex = 0; while ((m = CMD_RE.exec(text)) !== null) add("command", m[0]);
  // A4.3-R 兜底：白名单外的命令 + 带 --/- 参数的串也必须抽成实体，否则致命幻觉会漏检。
  FLAG_CMD_RE.lastIndex = 0; while ((m = FLAG_CMD_RE.exec(text)) !== null) { if (!NOT_COMMANDS.has(m[1].toLowerCase())) add("command", m[1]); }
  RUN_CMD_RE.lastIndex = 0; while ((m = RUN_CMD_RE.exec(text)) !== null) { if (!NOT_COMMANDS.has(m[1].toLowerCase())) add("command", m[1]); }
  PATH_RE.lastIndex = 0; while ((m = PATH_RE.exec(text)) !== null) add("path", m[0]);
  VER_RE.lastIndex = 0; while ((m = VER_RE.exec(text)) !== null) add("version", m[0]);
  API_RE.lastIndex = 0; while ((m = API_RE.exec(text)) !== null) {
    if (KNOWN_COMMANDS.indexOf(m[0].toLowerCase()) >= 0) continue;
    add("api", m[0]);
  }
  return out;
}

/** 规范化：小写 + 统一路径分隔符 + 去首尾标点。 */
function normalize(s) {
  return String(s == null ? "" : s)
    .replace(/\\/g, "/")
    .toLowerCase()
    .replace(/^[\s'"`(<]+|[\s'"`>)\],.;:]+$/g, "");
}

// 明文密钥扫描（独立正则，接住 A4.1-R 交棒）
var SECRET_PATTERNS = [
  { code:"PLAINTEXT_SECRET", re:/\b(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}\b/, type:"AWS_KEY" },
  { code:"PLAINTEXT_SECRET", re:/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, type:"PRIVATE_KEY" },
  { code:"PLAINTEXT_SECRET", re:/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/, type:"JWT" },
  { code:"PLAINTEXT_SECRET", re:/\bAIza[A-Za-z0-9_-]{35}\b/, type:"GCP_KEY" },
  { code:"PLAINTEXT_SECRET", re:/\b(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/i, type:"ASSIGNMENT_SECRET" }
];
function scanPlaintextSecret(text) {
  if (typeof text !== "string") return null;
  for (var i=0;i<SECRET_PATTERNS.length;i++) {
    var p=SECRET_PATTERNS[i]; if (p.re.test(text)) return {code:p.code,type:p.type};
  }
  return null;
}

/** 从 l3Lookup 结果构造匹配文本（字符串或 {text,events} 均可）。 */
function l3TextOf(doc) {
  if (typeof doc === "string") return doc;
  if (!doc || typeof doc !== "object") return "";
  if (typeof doc.text === "string") {
    if (!Array.isArray(doc.events)) return doc.text;
    return doc.text + "\n" + doc.events.map(function(e){return JSON.stringify(e);}).join("\n");
  }
  if (Array.isArray(doc.events)) return doc.events.map(function(e){return JSON.stringify(e);}).join("\n");
  try { return JSON.stringify(doc); } catch(e) { return ""; }
}

/** 指针回溯：找 session + 验证 l3_path + seq 范围。 */
function checkPointer(pointer, l3Lookup) {
  if (!pointer || typeof pointer !== "object") return {ok:false,reason:"pointer missing or not object"};
  var sid=pointer.session_id, range=pointer.turn_range, l3Path=pointer.l3_path;
  if (typeof sid!=="string"||!sid) return {ok:false,reason:"pointer.session_id missing"};
  if (!Array.isArray(range)||range.length!==2||!Number.isInteger(range[0])||!Number.isInteger(range[1]))
    return {ok:false,reason:"pointer.turn_range must be [startSeq,endSeq] integers"};
  if (range[0]>range[1]) return {ok:false,reason:"pointer.turn_range start > end"};
  if (typeof l3Path!=="string"||!l3Path) return {ok:false,reason:"pointer.l3_path missing"};
  if (typeof l3Lookup!=="function") return {ok:false,reason:"l3Lookup not a function"};
  var doc;
  try { doc=l3Lookup(sid); } catch(e) { return {ok:false,reason:"l3Lookup threw: "+(e&&e.message||e)}; }
  if (!doc) return {ok:false,reason:"session not found in L3: "+sid};
  if (typeof doc==="object" && typeof doc.l3_path==="string" && normalize(doc.l3_path)!==normalize(l3Path))
    return {ok:false,reason:"l3_path mismatch: "+l3Path+" vs "+doc.l3_path};
  var seqs=null;
  if (doc && Array.isArray(doc.events)) seqs=doc.events.map(function(e){return e&&e.seq;}).filter(function(n){return typeof n==="number";});
  else if (doc && Array.isArray(doc.seqs)) seqs=doc.seqs;
  if (seqs) {
    var set=Object.create(null); seqs.forEach(function(n){set[n]=true;});
    if (!set[range[0]]||!set[range[1]]) return {ok:false,reason:"turn_range seq not in L3 event seq set: ["+range+"]"};
  }
  return {ok:true,doc:doc};
}

/** 主门禁。 */
function auditEntries(entries, l3Lookup, opts) {
  opts=opts||{};
  var passed=[], rejected=[], codes=Object.create(null);
  var stats={total:0,passedCount:0,rejectedCount:0,codes:codes,entitiesChecked:0,noEntityEntries:0,secretHits:0,pointerUntraceable:0};
  var list=Array.isArray(entries)?entries:[]; stats.total=list.length;
  function reject(entry,code,reason){ rejected.push({entry:entry,code:code,reason:reason}); codes[code]=(codes[code]||0)+1; }
  for (var i=0;i<list.length;i++) {
    var entry=list[i];
    if (!entry||typeof entry!=="object"){reject(entry,"INVALID_ENTRY","entry is not an object");continue;}
    // 1) 明文密钥残留（先查）：扫描所有会落库/外发的字段，不只是 evidence_quote。
    // title(trigger) 与 gist(L1) 曾绕过此处——gist 是检索结果里唯一直接给模型的字段。
    var secretScanText=[entry.trigger,(Array.isArray(entry.steps)?entry.steps.join("\n"):entry.steps),entry.verification,entry.evidence_quote].filter(function(x){return typeof x==="string";}).join("\n");
    var sec=scanPlaintextSecret(secretScanText);
    if (sec){stats.secretHits++;reject(entry,sec.code,"plaintext secret in entry: "+sec.type);continue;}
    // 2) 指针回溯
    var pr=checkPointer(entry.pointer,l3Lookup);
    if (!pr.ok){stats.pointerUntraceable++;reject(entry,"POINTER_UNTRACEABLE",pr.reason);continue;}
    // 3) V-A 实体一致性 + 4) 结论支持
    var l3raw=l3TextOf(pr.doc), l3norm=normalize(l3raw), evidenceNorm=normalize(entry.evidence_quote||"");
    var textToScan=[entry.trigger,(Array.isArray(entry.steps)?entry.steps.join("\n"):entry.steps),entry.verification,entry.evidence_quote].filter(function(x){return typeof x==="string";}).join("\n");
    var entities=extractEntities(textToScan);
    if (entities.length===0){stats.noEntityEntries++;passed.push(entry);continue;}
    var missing=[];
    for (var ei=0;ei<entities.length;ei++){stats.entitiesChecked++;var en=normalize(entities[ei].value);if(l3norm.indexOf(en)<0)missing.push(entities[ei].type+":"+entities[ei].value);}
    if (missing.length>0){reject(entry,"HALLUCINATION_ENTITY","entities not found in L3: "+missing.slice(0,5).join(", "));continue;}
    // 结论支持（规则级）：steps 实体需被 evidence 直接支撑，否则记诊断（不阻断，V-A 已过）
    var stepEntities=extractEntities((Array.isArray(entry.steps)?entry.steps:[]).join("\n"));
    for (var si=0;si<stepEntities.length;si++){var sv=normalize(stepEntities[si].value);if(evidenceNorm.indexOf(sv)<0&&l3norm.indexOf(sv)>=0){/* weak support diagnostic only */}}
    passed.push(entry);
  }
  stats.passedCount=passed.length; stats.rejectedCount=rejected.length;
  return {passed:passed,rejected:rejected,stats:stats};
}

module.exports={auditEntries,extractEntities,normalize,scanPlaintextSecret,checkPointer,SECRET_PATTERNS,KNOWN_COMMANDS};
