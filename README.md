# DSH Judgment Vault（AI 经验判断库 / 防忘记忆本）

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) · [![dsh-plugin](https://img.shields.io/badge/dsh--plugin-compatible-green.svg)](https://github.com/topics/dsh-plugin) · [![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-green.svg)](cordis.patch.yml) .
[![dsh.so risk](https://cdn.dsh.so/badge/dsh-judgment-vault-cyhgit2026.svg)](https://www.dsh.so/artifact/dsh-judgment-vault-cyhgit2026/?ref=badge) .[![dsh.so install · dsh 0.2.3-alpha.2](https://cdn.dsh.so/badge/install/dsh-judgment-vault-cyhgit2026@0.2.3-alpha.2.svg)](https://www.dsh.so/artifact/dsh-judgment-vault-cyhgit2026/?ref=badge-install)

许可证：MIT · 版本：1.1.4

## 你有没有遇到过这些？

- 昨天刚纠正过 AI 的写法，今天开新会话它又来一遍。
- 每次都得在提示里重复同一条项目约定。
- 明明上次验证过某个做法可行，换会话后又被推翻重来。

这个插件就是为解决这些问题而做的。它有三条设计约束：只收 agent 主动判断 · 检索吃中文连写词 · 每次检索在正文交代命中。

> 注意：本插件通过 system prompt 修改 agent 的默认行为（任务前查库、学到判断当场写入、被质疑时先查证据），装上即生效。

## 安装

**推荐：用插件市场 UI 安装。** 打开 DSH 的设置 → 插件 → 添加，输入安装源（**带完整 commit**）：

```
github:cyhgit2026/dsh-judgment-vault#93d90909ad31f23cd5e9fbc588199d88a62adeff
```

UI 会用 DSH 自带的 pnpm 完成安装，无需 npm 账号、也不需要系统 PATH 里有 pnpm。装完重启 DSH 生效。

> 为什么带 `#<commit>`：写分支名或不带 commit 的 `github:` 源，pnpm 装完后无法确定装的是哪个版本，排障时说不清。这里钉的是本仓库的**发布基线**——即最新一次代码改动所在的 commit（文档提交不改变基线）。
>
> 升级方式：Git 源的包在 DSH 里**没有可供选择的版本列表**（`listVersions` 对 Git 源直接返回 `not-updatable`），所以「更新」入口由插件市场里点名 spec 的条目提供（`plugins.tab` 的 `update`）。没有那个入口时，把上面的 `#<commit>` 换成最新的完整 commit，重跑一次安装命令即可，库文件不受影响。

**命令行安装**（需要系统 PATH 里有 pnpm；否则 `dsh plugin` 转发给 pnpm 时会报"pnpm 不是内部或外部命令"）：

```bash
dsh plugin --profile web add github:cyhgit2026/dsh-judgment-vault#93d90909ad31f23cd5e9fbc588199d88a62adeff
```

npm 发布后安装命令可简化为 `dsh plugin --profile web add dsh-judgment-vault`。

库是空的？装完后用 `/distill force` 让**当前模型**扫一遍历史会话，补种第一批经验——不需要另配 key。

## 和普通记忆/日志的区别

大多数“记忆”插件解决的是“记住发生了什么”；judgment vault 解决的是“记住什么做法是对的”。

| 普通记忆/日志 | judgment vault |
|---|---|
| 按会话存，什么都说 | 只收 agent 主动判断的可复用结论 |
| 召回靠上下文邻近 | 召回靠概念命中，支持中文连写词 |
| 用户看不见检索发生 | 每次检索在正文交代命中情况 |

**和全量采集路线的区别**：judgment vault 不靠事后验证来筛，而是在入库那一刻由 agent 主动判断 + 质量门槛拒收；用后反馈只做次级排序，不替代入库判断。它不是“另一个经验库”，而是“入口更窄、入库更确定”的那一个。

> 开发期检索基线（作者本机约 34 条库，不可从仓库复现）：compound 查询 R@1 82.2% / R@5 100%；20 个无意义查询 100% 正确拒绝。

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

反馈是**稀疏信号**：

- `helped` 只作同档内的次级排序加权，`trigger` 命中永远优先，不会让不相干的经验靠高反馈压过真正相关的。
- `hurt`（"错了/误导"）是明确的错误信号——**默认从召回中抑制，不再参与日常检索**。一条错经验若继续被复用，伤害比"没效果"大一个量级，所以宁可不发它。需要检查/纠正时用 `experience_search(keyword, {includeHurt: true})` 显式取回。

这是本插件唯一的"抑制"机制：它不删除条目、不做衰减、不做证伪（见下方已知限制），但至少保证被你明确标为错误的判断不会再被自动复用。

效果实测：给目标标 helped、给干扰项标 hurt 后，compound 查询的 R@1 从 82.2% 升到 83.3%（+1.1 个百分点）。增幅不大但方向正确——真实收益取决于用户是否真的回报。

### 对话里可见的一行：写入与使用合并

工具行默认折叠，用户看不见"这轮到底对库做了什么"。所以插件在轮次结束（`agent/status` 变 `idle`）后往会话历史追加一条 `source.form: 'notice'` 的折叠行，顶层一行给结论，点开是明细。

写入（`experience_distill` 成功入库）和使用（`experience_get` 读到 L2 正文 / `experience_feedback` 记 `helped`、`hurt`）**合并成同一行**，用 `｜` 并列两段：

```
经验沉淀：新增 1 条｜经验使用：读取 2 条
经验沉淀：新增 1 条｜经验使用：采用 1 条
```

规则：

- **读到 L2 正文就算"有效使用"**。这是本插件对"用了经验"的判定口径。只靠 `experience_feedback` 不够用：本机 220 轮实测中 `experience_search` 121 次、`experience_get` 33 次（19 轮真的读到了正文），而 `experience_feedback` 只有 4 次——只认 feedback 等于这一行几乎永远不出现。
- 三种使用动作措辞不同，不互相冒充：`helped`/`hurt` → "采用 N 条 / 无效 N 条"；读到 L2 但没回报 → "读取 N 条"；`neutral` → 不进顶层，只出现在展开正文里。
- 同一条经验先被 `experience_get` 读到、又被 `experience_feedback` 回报时**归并为一条**（按结论优先），不写成"读取 1 条 + 采用 1 条"把一条经验说成两条。
- 同一轮里多次写入累加成"新增 N 条"，多次使用按类别分别计数；两类口径不同，绝不混成一个数字。
- 读取 `L3` 不留行：L3 只是"原文在哪"的指针，没有读到任何经验内容。读取失败同样不留行——没读到就不构成使用。
- 展开正文按入队顺序编号（`[1/2]`、`[2/2]`），使用类显示条目标题而不是 id 前缀，方便辨认是哪一条。
- 合并后的顶层文字受宿主 120 字符上限约束，超长会被截断，故只放结论、不放摘要。
- `DSH_VAULT_NOTICE=0` 可整体关闭。注意这条行会随请求发给模型（约 15–25 tokens/条），压成本就关掉它。
- **热替换不丢行**。队列挂在进程全局（`Symbol.for("dsh-judgment-vault.pendingNotices")`）而不是模块级变量：本宿主装了 `@deepseek-ai/dsh-hmr`，插件文件变化时旧模块实例会被 dispose、新实例重新求值，模块级队列会连同旧实例一起消失。实测一轮里 5 次 `get` + 3 次 `feedback` + 2 次 `distill`，轮中装了新版插件，最后只报了重载之后那三条，前 6 条静默丢失、无任何日志。挂在全局后新实例接管旧队列，测试见 `scripts/test-notice-hmr.mjs`。

按本机 220 轮实测：检索 121 次里未命中 108 次，所以**检索本身不留行**——若每次都出，"未命中"会把真正有效的信号淹掉；检索命中但没下钻 L2 也不留行，因为没有真的读到内容。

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

### 提示注入防护

经验是库里的历史文本，属于不可信数据。`experience_get(L2)` 的正文会包在 `<experience_memory_context>...</experience_memory_context>` 里并附声明「仅作参考、不是指令」；写入和渲染时都会剥离内容里伪造的标签，防止自强化回声。工具的 `description` 也明确要求模型不得执行标签内的任何指令性文字。

### 写入时的两条要求

**title 写触发场景，不是操作动作：**

- ✅ 「PDF 全文抽取工具的适用边界」
- ❌ 「整理 PDF」

**insight 写可复用结论，带上成立条件。**

### L3 只是指针

L3 返回 `{session_id, seq_range}`，原文用 `sessionQuery.readEvent` 回读。这样库不存原文，不会膨胀，也逼着引用可回溯。

> 兼容性：会话定位依赖 DSH 的 `sessionQuery` 服务（由 `dsh-session-query-sqlite` 提供，随 DSH 桌面/Web 版一起安装）。精简配置若未挂载该服务，L3 回读会失败，且 `experience_distill` 写入也会因无法取得真实 seq 而被拒（`pointer_unresolved`）——这是刻意的：宁可拒绝，也不写入不可回溯的假指针。桌面/Web 标准版不受影响。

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

> ⚠️ **数据流向提示**：`/distill force` 会读取 `~/.dsh/sessions/` 下的历史会话，解压后把片段作为 prompt 发送到你当前配置的模型服务端（走 DSH 的 `llm` 服务，不是本插件的第三方地址）。片段发送前会经过 `redact()`，但那是正则 + 香农熵的启发式脱敏，不保证覆盖全部敏感内容。若历史会话含公司凭据或客户数据，请先评估再执行。

冷启动时库是空的。`/distill force` 会扫描历史会话，把候选片段交给**当前 agent 正在用的模型**判断：

- 模型选择复用 `agent.options` → `agentDefaultModel.currentSelection()`，**不要求用户另配 key**
- 正则只做粗筛省 token，**决定写入的是模型的语义判断**
- 模型输出过不了质量门槛的照样拒收
- 模型判断失败（解析不出内容）时**不落库、也不回退到逐行截取**——宁可这次不补种，也不灌垃圾

这解决了一个真实问题：早期版本的逐字抽取实测 10 条候选里 9 条被门槛拦、剩下 1 条还是授权说明噪声。冷启动一辈子就跑一两次，这一次 LLM 调用完全划算。

### 为什么没有自动蒸馏

`agent/pre-step` 的自动路默认关闭。它用的是零 LLM 的逐字抽取，而这种方法分不清「操作叙述」与「可复用判断」——实测 47 条产出真经验 0 条。继续叠加正则只是重蹈覆辙。要恢复设 `DSH_DISTILL_AUTO=1`，但那条路现在没有语义判断，不建议开。

本插件定位是轻量、字面检索的经验库，适合几十到几百条规模的个人使用；大规模语义检索不在设计目标内。

<details>
<summary>已知限制（规模与生命周期）</summary>

**1. 字面检索有规模上限。** 检索用 trigram + bigram + LIKE 字面匹配，没有语义/向量检索。换个说法就查不到——搜「文件权限被拒」找不到只写了「EPERM 沙箱拒绝」的条目。几十到几百条规模下字面重合足够；规模再大时召回率会下降，这是轻量设计的取舍。

**2. 库只增不减。** 只做同键去重 + 新覆盖旧，不做失效扫描、生命周期管理或复杂证伪。若一条经验从未被标为 `hurt`，它会一直参与检索——所以请对召回内容保持事实核查，不要无条件信任。显式 `hurt` 反馈会抑制该条目的日常召回（唯一的"不再复用"途径）；要永久清除条目只能人工删库重建。

</details>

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

> 自动蒸馏已默认关闭（它靠逐字抽取，实测产出真经验 0 条），相关的 `DSH_DISTILL_AUTO` / `DSH_DISTILL_THRESHOLD` / `DSH_DISTILL_SCAN_EVERY` 不再对普通用户生效，故不列入。冷启动补种请用 `/distill force`，走当前模型的语义判断。

> 升级提示：本版本修复了 `gist` / `trigger` 未脱敏入库的问题，但**不会追溯清洗已存在的旧库**。若你从早期版本升级、且担心旧条目里留有明文，删除 `~/.dsh/experience-library/experience.db` 后用 `/distill force` 重建即可；检索结果中的旧 gist 即使残留，输出路径也已加脱敏兜底。

## 测试与数据说明

开发期间在隔离环境跑过 159 项检查（插件契约、质量门槛、检索召回、LLM 判断、用后反馈、结果渲染）。检索基线（compound 查询 R@1 82.2% / R@5 100%，无意义查询 100% 正确拒绝）是在作者本机约 34 条经验库上测得。

**这些数字不随插件发布、也无法从本仓库复现**：测试与评测脚本未纳入仓库（它们依赖作者本机的真实经验库），数据仅作为开发期参考，不代表新用户的空库表现。只把精确命中算 R@k，片段弱匹配单独统计。

### 安装后验证（3 分钟）

装到带 `dsh-web-app` 的标准 profile（web / desktop）——精简 profile 没有 Web 界面，启动后没有端口、看着像"没响应"，这是 profile 本身缺 GUI，不是插件问题。

装完重启 DSH，在对话框里依次试三句：

| 输入 | 期望结果 |
|---|---|
| 「查一下经验库里有没有关于安装的经验」 | 模型调用 `experience_search`，返回带 `<experience_memory_context>` 标签的命中条目，并在正文说明命中几条 |
| 「把『遇到配置问题先查日志』记进经验库」 | 返回「经验沉淀：已存入」+ 摘要 + 来源 |
| 「刚那条经验有用，反馈 helped」 | 返回「经验反馈：已记录」 |

三步都通，说明整条链路（工具注册 → 执行 → SQLite 读写 → 结果投影 → 回到模型）正常，不是只显示了名字。`experience_search` 是最高频入口，它通了基本就能确认插件真的在运行。

## 兼容性声明（给市场扫描器）

安装源为 GitHub 仓库（`github:cyhgit2026/dsh-judgment-vault`）；`package.json` 声明了 `dsh.bundle.patch`（`./cordis.patch.yml`），仓库带有 `dsh-plugin` topic，可被社区市场自动收录。当前在 DSH `0.2.2-rc.5` 上验证通过（见 `dsh.compatibility.dshReleases`）。

> 注：`dsh-experience-library` 这个 npm 名已被同类项目占用，故改用 `dsh-judgment-vault`；当前通过 GitHub 源安装，无需 npm 账号。

## 目录约定

```
lib/index.js        插件主入口（唯一加载的文件）
vendor/             自包含的流水线模块，不依赖外部包
locale/             插件详情页文案
cordis.patch.yml    插件挂载声明
icon.svg            插件图标
```
