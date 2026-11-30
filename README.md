# DSH Judgment Vault（判断金库）

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) · [![dsh-plugin](https://img.shields.io/badge/dsh--plugin-compatible-green.svg)](https://github.com/topics/dsh-plugin) · [![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-green.svg)](cordis.patch.yml)

许可证：MIT · 版本：1.1.0

> 装完之后，模型跨会话复用你已经验证过的判断，而不是每次都从零试错。
>
> 三条设计约束：只收 agent 主动判断 · 检索吃中文连写词 · 每次检索在正文交代命中。

## 安装

```bash
dsh plugin --profile web add github:cyhgit2026/dsh-judgment-vault
```

GitHub 源可直接安装，不需要 npm 账号。装完重启 DSH 生效。npm 发布后安装命令将简化为 `dsh plugin --profile web add dsh-judgment-vault`。

库是空的？装完后用 `/distill force` 让**当前模型**扫一遍历史会话，补种第一批经验——不需要另配 key。

## 和普通记忆/日志的区别

大多数“记忆”插件解决的是“记住发生了什么”；judgment vault 解决的是“记住什么做法是对的”。

| 普通记忆/日志 | judgment vault |
|---|---|
| 按会话存，什么都说 | 只收 agent 主动判断的可复用结论 |
| 召回靠上下文邻近 | 召回靠概念命中，支持中文连写词 |
| 用户看不见检索发生 | 每次检索在正文交代命中情况 |

**和全量采集路线的区别**：judgment vault 不靠事后验证来筛，而是在入库那一刻由 agent 主动判断 + 质量门槛拒收；用后反馈只做次级排序，不替代入库判断。它不是“另一个经验库”，而是“入口更窄、入库更确定”的那一个。

> 检索基线（可复现）：compound 查询 R@1 85.4% / R@5 100%；20 个无意义查询 100% 正确拒绝。详见 `scripts/eval-*`。

## 它解决什么问题

模型每次都从零开始：这次踩过的坑，下次还会踩；这次想通的做法，下次还得再想一遍。经验库让这些判断能跨会话留存。

## 四个工具

| 工具 | 用途 |
|---|---|
| `experience_search(keyword)` | 按概念检索，返回每条一句话摘要 |
| `experience_get(id, L2\|L3)` | L2 读完整条目；L3 取 `{session_id, seq_range}` 位置指针 |
| `experience_feedback(id, result)` | 用后回报 `helped` / `hurt` / `neutral`，影响以后排序 |
| `experience_distill({title, insight})` | 写入一条经验 |

### 用后反馈：让库知道哪些经验真的有用

只写不反馈，库就无法区分好经验和坏经验。用了某条经验之后，回报一句：

```
experience_feedback({id, result: "helped"})   // 按它做成了
experience_feedback({id, result: "hurt"})     // 它是错的/误导了
experience_feedback({id, result: "neutral"})  // 看了，但没起决定作用
```

反馈是**稀疏信号**，只作次级排序键：`trigger` 命中永远优先，反馈只在同档内把 helped 往前、hurt 往后挪，不会让一条不相干的经验靠高反馈压过真正相关的。

效果实测（`docs/` 下的评测可复现）：给目标标 helped、给干扰项标 hurt 后，compound 查询的 R@1 从 85.4% 升到 86.6%（+1.2 个百分点）。增幅不大但方向正确——真实收益取决于用户是否真的回报。

### 自带的行为引导

插件通过 `ctx.systemPrompt.section()` 内置了一段引导，让模型**装上就会用**，不依赖用户手写 `AGENTS.md`：

```
## 经验库
任务开始前先调用 experience_search(keyword) 查一次可复用经验。
被质疑、出错或解释原因时用事实说话：先回到日志、代码、工具结果等一手证据再回应，不确定就说明不确定，绝不编一个合理的解释来填空。查经验库只是获取事实的途径之一，不能代替对当前证据的核查。
每次检索后，在回复正文用一句话说明命中几条、用没用、为什么不用——工具行默认折叠，用户看不见，不说明就等于没查。
学到可复用的判断，当场用 experience_distill 写入，不要攒着、也不要反问用户要不要记。
```

这几条覆盖的是工具 `description` 管不到的地方——「要不要去查库」「被质疑时先查证据还是先编」「学到东西要不要主动沉淀」这些决定发生在看到工具之前，必须由系统提示词驱动。具体用法（get 下钻、L3 指针、title 写场景）仍留在各工具的 `description` 里。

### 写入时的两条要求

**title 写触发场景，不是操作动作：**

- ✅ 「PDF 全文抽取用 Ghostscript 的边界」
- ❌ 「整理 PDF」

**insight 写可复用结论，带上成立条件。**

### L3 只是指针

L3 返回 `{session_id, seq_range}`，原文用 `sessionQuery.readEvent` 回读。这样库不存原文，不会膨胀，也逼着引用可回溯。

> 兼容性：L3 回读依赖 DSH 的 `sessionQuery` 服务（由 `dsh-session-query-sqlite` 提供，随 DSH 桌面/Web 版一起安装）。精简配置若未挂载该服务，`experience_get(id, 'L2')` 仍可用，只有 L3 回读会失败。

## 质量门槛

写入前检查，不合格当场拒收，而不是先入库再清理：

| 拦住的内容 | 为什么 |
|---|---|
| 占位符 `(see source turn)` | 不是内容 |
| 工具参数 JSON / 命令回显 | 不是判断 |
| 任务指令（"请把…安装到…"） | 是要求做什么，不是学到什么 |
| 权限申请叙述 | 是本次任务的授权理由 |
| 经验库自身的维护动作 | 对未来任务零复用价值 |
| title 过短 / 过长 / insight 过短 | 形态不合格 |

判定权限叙述时要求「权限词汇」与「本次指代」**同时**出现。只提环境事实（"工作区沙箱对 ~/.dsh 一律 EPERM"）会放行——那是可复用的事实，不是本次的理由。

## 触发途径

只有两条：

1. **agent 主动调用 `experience_distill`** —— 主路，随时沉淀
2. **`/distill` 命令** —— 冷启动补种，用**当前模型**判断历史会话里哪些值得记

两条路用的是**同一种判断能力**（语义理解），区别只是触发时机：一个是干活中主动，一个是冷启动时补种。

### `/distill` 用当前模型做判断

冷启动时库是空的。`/distill force` 会扫描历史会话，把候选片段交给**当前 agent 正在用的模型**判断：

- 模型选择复用 `agent.options` → `agentDefaultModel.currentSelection()`，**不要求用户另配 key**
- 正则只做粗筛省 token，**决定写入的是模型的语义判断**
- 模型输出过不了质量门槛的照样拒收
- 模型判断失败（解析不出内容）时**不落库、也不回退到逐行截取**——宁可这次不补种，也不灌垃圾

这解决了一个真实问题：早期版本的逐字抽取实测 10 条候选里 9 条被门槛拦、剩下 1 条还是授权说明噪声。冷启动一辈子就跑一两次，这一次 LLM 调用完全划算。

### 为什么没有自动蒸馏

`agent/pre-step` 的自动路默认关闭。它用的是零 LLM 的逐字抽取，而这种方法分不清「操作叙述」与「可复用判断」——实测 47 条产出真经验 0 条。继续叠加正则只是重蹈覆辙。要恢复设 `DSH_DISTILL_AUTO=1`，但那条路现在没有语义判断，不建议开。

## 检索为什么能命中连写词

FTS5 trigram 要求整串连续子串，而库里存的是短词，所以「沙箱权限」匹配不到只含「沙箱」的条目——实测这类查询 10/10 落空且不报错。

修法：对较长的中文片段补一层二元组（bigram），完整词元权重 2、二元组权重 1，合并后按累计分排序。精确匹配仍排前面，宽匹配只负责「别漏」。

### 片段匹配会被标出来

如果一条结果只靠二元组凑上，`mode` 会是 `weak_fragments`，结果开头会写：

> 注意：以下按两字片段匹配，没有完整词元命中，是否相关请下钻确认。

这是必要的：搜「量子纠缠拓扑绝缘体」本来该无结果，但二元组能凑出几条字符重合的条目。不加标记就会把噪声当成「库里有」。

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `EXPERIENCE_DB` | `~/.dsh/experience-library/experience.db` | 库位置 |
| `DSH_DISTILL_AUTO` | 关闭 | 设为 `1` 开启自动蒸馏 |
| `DSH_DISTILL_THRESHOLD` | 100 | 待蒸馏内容阈值 |
| `DSH_DISTILL_SCAN_EVERY` | 30 | 每多少 step 检查一次 |

## 测试

```bash
node scripts/test-contract.cjs   # 插件契约：导出面、工具定义、命令注册、降级路径
node scripts/test-gate.cjs       # 质量门槛：该拦的拦住，该放的放行
node scripts/test-recall.cjs     # 检索召回：连写词、相关性、精确性、边界
node scripts/test-llm-distill.cjs # LLM 蒸馏判断：解析、拒收、不回退、模型选择
node scripts/test-feedback.cjs   # 用后反馈：记录、校验、排序影响、不越级
node scripts/test-render.cjs     # 结果渲染：L2/L3、拒收、增量、极端输入
```

不启动 DSH 即可跑，全部 159 项通过。改完代码先跑这六个再重启，能挡住绝大多数低级错误。

检索质量评测（可复现，结果落 `docs/eval-*.json`）：

```bash
node scripts/eval-retrieval.cjs --save=baseline   # R@1/R@3/R@5 + no-match 拒绝率
node scripts/eval-feedback-impact.cjs             # 注入反馈前后的排序对比
```

当前基线：compound 查询 R@1=85.4% / R@5=100%，20 个无意义查询 100% 正确拒绝。评测口径诚实——只把精确命中算 R@k，片段弱匹配单独统计。

## 兼容性声明（给市场扫描器）

安装源为 GitHub 仓库（`github:cyhgit2026/dsh-judgment-vault`）；`package.json` 声明了 `dsh.bundle.patch`（`./cordis.patch.yml`），仓库带有 `dsh-plugin` topic，可被社区市场自动收录。当前在 DSH `0.2.2-rc.5` 上验证通过（见 `dsh.compatibility.dshReleases`）。

> 注：`dsh-experience-library` 这个 npm 名已被同类项目占用，故改用 `dsh-judgment-vault`；当前通过 GitHub 源安装，无需 npm 账号。

## 目录约定

```
lib/index.js        插件主入口（唯一加载的文件）
vendor/             自包含的流水线模块，不依赖外部包
locale/             插件详情页文案
scripts/            测试与一次性维护脚本
docs/archive/       历史过程文档（不参与加载）
docs/backup/        历史版本备份（不参与加载）
docs/scripts-archive/  已退役的一次性脚本
```
