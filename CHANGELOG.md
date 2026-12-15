# Changelog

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
