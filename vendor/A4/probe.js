"use strict";
/**
 * A4.2 - 规则探针：先用零成本规则筛出值得送 LLM 的 turn。
 * 信号优先级（就高原则）：P0 认知修正 > P1 失败经验/副作用/惨胜 > P2 成功模式/环境事实/用户偏好。
 * 中文命中采用关键词 + 字符 trigram/子串规则，不引入分词依赖。
 * 无信号的 turn 不送 LLM（省钱）。
 */

// 集中定义便于升级；priority 数字越小越高。
var PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };

var SIGNALS = [
  // ---------------- P0：认知修正（abort / steer / 改文件 / 否定） ----------------
  { id: "P0_ABORT",      priority: "P0", re: /\b(abort|aborted|aborting|cancel(?:led|lation)?|stop\s+now|kill\s+it)\b/i,             label: "abort/中断" },
  { id: "P0_STEER",      priority: "P0", re: /(?:别|不要|先不|改成|改为|换(?:成|用)|重做|回退|撤回|不是这个|方向错| misunderstood|instead\s+of|rather\s+than|change\s+(?:it|that|course))/i, label: "steer/纠偏" },
  { id: "P0_EDIT_FILE",  priority: "P0", re: /(?:改(?:了)?文件|修改(?:了)?文件|重写|覆盖(?:了)?文件|patch(?:ed|ing)?|edit(?:ed|ing)?\s+(?:file|the)|overwrite|改写|落地到文件)/i, label: "改文件" },
  { id: "P0_NEGATION",   priority: "P0", re: /(?:不对|错了|不是这样|否定|否决|wrong|incorrect|that(?:'s| is)\s+not|nope|推翻|不成立|不对劲)/i, label: "否定/纠错" },
  // ---------------- P1：失败经验 / 工具副作用 / 惨胜 ----------------
  { id: "P1_FAILURE",    priority: "P1", re: /(?:失败|报错|异常|崩溃|超时|重试|回退|error|failed|failure|exception|timeout|crash|traceback|non-?zero|build\s+fail|test\s+fail)/i, label: "失败经验" },
  { id: "P1_SIDEEFFECT", priority: "P1", re: /(?:副作用|误删|污染|泄漏|写坏|覆盖了|side[ -]?effect|unintended|deleted\s+by|clobber|corrupt|dirty\s+(?:tree|state))/i, label: "工具副作用" },
  { id: "P1_PYRRHIC",    priority: "P1", re: /(?:惨胜|勉强|险胜|绕过去|临时方案|workaround|hack|凑合|先这样|代价是|总算.*但|finally.*but|barely|pyrrhic)/i, label: "惨胜" },
  // ---------------- P2：成功模式 / 环境事实 / 用户偏好 ----------------
  { id: "P2_SUCCESS",    priority: "P2", re: /(?:成功|搞定|解决(?:了)?|通过(?:了)?|fix(?:ed)?|resolved|solved|pass(?:ed)?|works?\s+now|终于)/i, label: "成功模式" },
  { id: "P2_ENVFACT",    priority: "P2", re: /(?:环境|版本|依赖|路径|配置|需要安装|必须|node\s*v?\d|python\s*v?\d|pnpm|npm|requires?|depends?\s+on|env(?:ironment)?\s+fact)/i, label: "环境事实" },
  { id: "P2_PREFERENCE", priority: "P2", re: /(?:喜欢|偏好|希望|习惯|以后都|始终|默认用|prefer|always|by default|i\s*like|keep\s+using)/i, label: "用户偏好" },
  // ---------------- P2：权限/沙箱/边界（A4.2-R 补；不硬抬 P0，明确失败交由 P1_FAILURE 就高接管） ----------------
  // 种子措辞 + 本机 46 session 实扫补充：escalate sandbox(71) / danger-full-access(71) /
  // sandbox(85) / 更宽权限(12) / 工作区之外(17) / 写模式被沙箱拒绝(1) /
  // profile changes persist(14) / outside the workspace sandbox(14) /
  // 完全控制权限(1) / 唯一写口(2) / 明确授权|已获授权(2) / 精确写入|精确编辑|精确移动(7)
  { id: "P2_PERMISSION", priority: "P2", re: /(?:escalate\s+sandbox|danger-full-access|\bsandbox\b|\bpermission\b|需要更宽权限|更宽权限|工作区之外|权限不足|越权|bypass.{0,20}permission|写模式被沙箱拒绝|profile\s+changes\s+persist|outside\s+the\s+workspace\s+sandbox|完全控制权限|唯一写口|明确授权|已获授权|精确写入|精确编辑|精确移动)/i, label: "权限/沙箱/边界事实" }
];

/** 从 A2 的事件中提取可匹配的文本（user/assistant/developer/tool 消息等）。 */
function turnText(turn) {
  if (!turn || !Array.isArray(turn.events)) return "";
  var parts = [];
  for (var i = 0; i < turn.events.length; i++) {
    var ev = turn.events[i];
    if (!ev || typeof ev !== "object") continue;
    var d = ev.data;
    if (!d || typeof d !== "object") continue;
    // 常见文本载体：text / content / message / output / error / delta；stream[] 也拼进来
    var candidates = [d.text, d.content, d.message, d.output, d.error, d.reason];
    if (Array.isArray(d.stream)) {
      for (var s = 0; s < d.stream.length; s++) {
        var chunk = d.stream[s];
        if (chunk && typeof chunk === "object") candidates.push(chunk.text || chunk.content || chunk.delta);
        else candidates.push(chunk);
      }
    }
    for (var c = 0; c < candidates.length; c++) {
      var v = candidates[c];
      if (typeof v === "string" && v.length) parts.push(v);
      else if (v && typeof v === "object" && typeof v.text === "string") parts.push(v.text);
    }
  }
  return parts.join("\n");
}

/** 轻量中文 trigram：把连续中文切成 3 字滑窗，增强关键词命中鲁棒性。 */
function trigrams(s) {
  var han = (s.match(/[\u4e00-\u9fff]+/g) || []).join("");
  var out = [];
  for (var i = 0; i + 3 <= han.length; i++) out.push(han.slice(i, i + 3));
  return out;
}

/**
 * probeSignals(turn) -> { priority: "P0"|"P1"|"P2"|null, hit: boolean, signals: Array<{id,priority,label,match}> }
 * 就高原则：命中多个优先级时取最高（P0 > P1 > P2）。
 */
function probeSignals(turn) {
  var text = turnText(turn);
  var grams = trigrams(text).join(" ");
  var hay = text + " " + grams;
  var hits = [];
  for (var i = 0; i < SIGNALS.length; i++) {
    var sig = SIGNALS[i];
    sig.re.lastIndex = 0;
    var m = sig.re.exec(hay);
    if (m) hits.push({ id: sig.id, priority: sig.priority, label: sig.label, match: m[0].slice(0, 40) });
  }
  if (hits.length === 0) return { priority: null, hit: false, signals: [] };
  hits.sort(function (a, b) { return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]; });
  return { priority: hits[0].priority, hit: true, signals: hits };
}

module.exports = { probeSignals, turnText, trigrams, SIGNALS, PRIORITY_RANK };
