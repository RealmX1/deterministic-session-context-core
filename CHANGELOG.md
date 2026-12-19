# Changelog

## Unreleased（Parser 2.2.1 — 双写去重不再丢原生消息 ID 与来源分类，双写只与自己那条配对，异步作答核对原提问）

- **修复（宿主升级注意）**：`DSCC_PARSER_VERSION` 升至 `2.2.1`。Codex 同一条用户消息双写成 `event_msg:user_message` 与 `response_item` 两条记录时，保留 `event_msg` 那条、丢掉 `response_item` 那条；原生消息 ID 与来源分类原先只在被丢掉的 `response_item` 上，去重后丢失。现在不管两条记录谁先谁后，保留下来的 `event_msg` 那条都带上与它配对的 `response_item` 的 `nativeMessageId`，并按正文形状得到 `codex_skill_expansion` / `codex_async_question_reply`（含 `asyncQuestionReplies`）；普通正文的 `promptSource` 仍是 `codex_event_user_message`，`text` 与行号定位不变。
- **修复（行为变更）**：Codex 双写的配对不再按「整个会话里同文的出现次序」做。此前先有一条只写了 `response_item` 的消息、后面又有一条同文的双写消息时，先前那条会被当成回显丢掉，它的 ID 串到后面那条上，后面那条的 `response_item` 反而被留下（两条都落在后面的时间点）。现在一条 `event_msg` 只和它自己那条 `response_item` 配对：正文相同；两条都有时间戳时相差不超过 1 秒；并且两条在文件里紧挨着，或者（都有时间戳时）中间只夹着不带消息内容的簿记记录。推理和完成项也会隔开消息。连续同文时优先配成最多的对，再比较时间差。配上对的，丢掉的就是配对的那条 `response_item`，ID 取自它；配不上对的 `event_msg` 没有 `nativeMessageId`，没被配对的 `response_item` 照常输出、用自己的 ID。因此同文但隔得远的 `event_msg` 与 `response_item` 现在会各输出一条，不再合并。
- **修复（行为变更）**：Codex 异步提问的作答（`asyncQuestionReplies`）现在核对原提问。作答包装是一条用户消息，里面的调用 ID 和题面都可以随便写；此前只按调用 ID 和题号取选项，题面照抄包装，也不看那次调用是不是提问工具。现在按调用 ID 和题号找到原提问后，要求那次调用确实是 `request_user_input_async`，并且包装里的题面与原提问的题面相同（只统一换行、去首尾空白，区分大小写）；对不上的那道题 `askedQuestionFound` 为 false、`offeredOptionLabels` 为 null，`questionText` 仍是包装里写的原文但未经核对。
- **新增（只增不改）**：`asyncQuestionReplies` 的每道题带可选字段 `askedQuestionFound`（boolean），表示同一份转录里找到了它回答的那次提问并通过上面的核对，与那道题有没有选项无关。没给选项的自由输入题此前只能靠 `offeredOptionLabels !== null` 判断，会被误当成找不到提问；这类题现在是 `askedQuestionFound: true`、`offeredOptionLabels: null`。`offeredOptionLabels` 的含义不变。
- **新增（只增不改）**：Claude 驳回计划后的那句输入（`plan_lifecycle_event`，`stage` 为 `rejected_followup`）含粘贴块时带 `followupInstructionSegments`，含义与 `user_prompt` 的 `inputSegments` 相同，各段拼接恒等于 `followupInstructionText`；不含粘贴块时没有这个字段。
- **修复**：Claude 排队命令的 `isMeta` 挂在 `attachment` 上；`attachment.isMeta === true` 的记录不再产出用户消息（原因码仍是 `claude_queued_command_not_human_prompt`）。

## Unreleased（Parser 2.2.0 — 回合中途的用户消息与粘贴块分段）

- **重要行为变更（宿主升级注意）**：`DSCC_PARSER_VERSION` 升至 `2.2.0`。Claude Code 用户在 agent 回合进行中发出的消息只写成 `attachment`（`queued_command`）记录、不写 `user` 记录，此前整条不产出；现在人类来源的这类记录输出为 `user_prompt`（`promptSource` 为 `mid_turn_queued_command`，定位是该 attachment 记录的 uuid），因此同一份转录的用户消息条数、回合切分和严格意图信号都可能增加。非人类来源、非 prompt 模式或来历不明的排队命令不产出用户消息；同一条命令另有 `user` 记录时只算一次。
- **新增（只增不改）**：Codex 的两种不是用户逐字输入的用户消息现在有标记，`text` 与是否产出都不变。用户写 `$技能名` 后由 Codex 展开的技能正文（整条是一个 `<skill>…</skill>` 块）的 `promptSource` 为 `codex_skill_expansion`；`request_user_input_async` 的作答包装（`<send_user_message_question_reply>`）的 `promptSource` 为 `codex_async_question_reply`，并在 `asyncQuestionReplies` 里给出逐题的问题、回答和提问时的选项（同一份转录里找不到那次提问时选项为 null）。
- **宿主注意**：排队记录里不只有人写的话。宿主用 bracketed paste 代投的程序消息落下的是同一种记录，且 Claude 同样标成人类来源；它是不是真人输入，仍须由宿主的投递登记或来源声明块判断。
- **新增（只增不改）**：`user_prompt` 可带 `inputSegments`，按原顺序标出哪些文字来自粘贴块（`pasted_content_block`）、哪些是键入的（`typed`）；各段拼接恒等于 `text`，密钥跨越分段边界时并成一段 `unresolved_after_redaction`，不在分段里留明文；`./adapters` 新增导出 `splitClaudeCodePastedContentSegments` 与 `CLAUDE_MID_TURN_QUEUED_COMMAND_PROMPT_SOURCE`。Codex 的 `response_item` 用户消息带上原生记录的消息 ID（`nativeMessageId`，分叉后不变；原有的行号定位不变）。新增封闭原因码 `claude_queued_command_not_human_prompt`、`claude_queued_command_duplicate_of_user_record`。

## Unreleased（Parser 2.1.0 — 持续质量闭环 Phase 0）

- **重要行为变更（宿主升级注意）**：`DSCC_PARSER_VERSION` 升至 `2.1.0`（传入 `expectedParserVersion` 的宿主将自动重建旧缓存）。整包预算裁剪不再静默丢弃末尾人类否决或无文字结构化拒绝：当 `maxTotalBytes` 过小以致在首尾保留前提下仍无法容纳全部受保护人类信号时，将从原先静默裁剪改为抛出 `E_PROTECTED_EVENT_LOST`（退出码 4）；任意预算或正文截断均将 `manifest.completeness` 降级为 `partial_with_known_structural_gaps`。**宿主升级前请先以自身配置的 `maxTotalBytes` 做一次回归验证。**
- **PR-1（CI 与浏览器隔离闸）**：新增 GitHub Actions 多平台验证矩阵（ubuntu / macOS × Node 22.18 / 24）、`tsconfig.browser.json`（`types: []`、`lib: ["ES2022", "DOM"]`）与 `npm run typecheck:browser`，强化纯模块静态导入隔离测试。
- **PR-2（预算保真与 L2 四态验证）**：新增受保护人类信号筛选、O(N) 预算感知 L0 渲染与首尾保留意图裁剪；新增不抛错入口 `tryMaterializeProgressiveContextBundle` / `tryVerifyProgressiveContextBundle`，按总计与按 `kind` 精确记录 L2 四态验证进度。
- **PR-3（行显式认领与封闭原因码）**：`RawJsonlLineRecord` 增量新增 `classification`（默认 `unclassified`）、封闭 `reasonCode` 与 `unrecognizedContentBlocks`；5 家适配器引入已知记录类型白名单并统一改用显式认领工具。
- **PR-4（浏览器安全 `./quality` 入口）**：新增无内容 `QualityFacts` v1、多源重放身份、不抛错提取观测包装 `observeExtraction`、运行时白名单校验 `assertQualityFacts` 与按 harness 隔离的指标归约；正常路径复用已解析行数据避免二次 JSON 解析（本机 1 / 10 / 50 MiB 基准：45 ms / 530 ms / 5.07 s，RSS 107 / 441 / 1,048 MiB）。
- **PR-5（CLI 事实输出与回归闭环）**：`extract` / `materialize-bundle` 新增 `--quality-facts-out <file>`（含输入/输出/包目录路径冲突防护），新增手写最小合成回归用例 `R1`–`R3` 及 `F01`–`F10` 保护映射。

## 0.1.0

- 初始发布独立 git npm 包形态的多 Harness 确定性会话缩略与用户意图证据核心（零 runtime 依赖）。
- 覆盖 5 家 Harness（Claude Code / Codex / Antigravity CLI / Kimi Code / OMP）纯函数解析器与自动嗅探。
- 实现一等公民结构化问答（问题/选项/选择/自由备注）、计划生命周期、工具拒绝、4 档 Assistant 确定性分级、8 类噪声标注、纯确认词白名单过滤与强制 secrets 脱敏。
- 实现人机同构 3 级逐级下探模型（Level 0 主干 / Level 1 完整过渡句与折叠分析段落正文 + 工具推理骨架 / Level 2 重体积工具与推理原文）及零 Bash 文件系统分层包与 Headless CLI。
