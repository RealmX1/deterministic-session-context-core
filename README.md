# deterministic-session-context-core

多 Agent Harness（Claude Code、Codex、Antigravity CLI、Kimi Code、OMP/Pi）的**确定性、零 LLM**会话缩略（Conversation Condensation）与用户意图证据（User Intent Evidence）单源 TypeScript 核心包。

## 设计目标与导出边界

- **零第三方 runtime 依赖**（`dependencies: {}`）。
- **`./core`、`./adapters` 与 `./quality` 零 `node:*` 依赖**：纯函数实现，可直接运行于浏览器（离线 HTML 可视化器、`cline-kanban/web-ui` Vite 前端）与 Node 后端，由 `npm run typecheck:browser` 与隔离测试静态守护。
- **`./bundle` 与 `./cli`（Node 侧）**：提供 3 级分层上下文包落盘（供零 Bash 的 `by_the_way`、Peer Session 与 Handover 通过 `Read`/`Grep` 逐级下探）以及 Headless CLI。

## 子路径导出

| 导出路径 | 环境 | 用途 |
| --- | --- | --- |
| `deterministic-session-context-core/core` | 浏览器 / Node | 契约类型、封闭原因码、受保护信号预算裁剪、脱敏与 8 类噪声检测、规范化语义时间线与 3 种投影 |
| `deterministic-session-context-core/adapters` | 浏览器 / Node | 5 家 Harness JSONL 适配器、已知记录类型白名单与自动嗅探 |
| `deterministic-session-context-core/quality` | 浏览器 / Node | 无内容 `QualityFacts` v1、多源重放身份、不抛错提取观测包装、运行时白名单校验与指标归约 |
| `deterministic-session-context-core/bundle` | Node | 3 级分层上下文包落盘（含受保护信号可达性硬校验与 L2 四态验证）与只读检视器 |
| `deterministic-session-context-core/cli` | Node | Headless CLI（`extract` / `materialize-bundle` / `verify-bundle` / `inspect-bundle` / `discover-local-sessions`） |

## 快速使用

```bash
# 类型检查（Node 与浏览器安全隔离）、构建与全量单元测试
npm run typecheck && npm run typecheck:browser && npm run build && npm test

# CLI 抽取单条会话并输出不含内容的质量事实（成功与业务失败均落盘）
node src/cli/index.ts extract --input <transcript.jsonl> --projection condensed --quality-facts-out facts.json

# 物化人机同构 3 级分层上下文包
node src/cli/index.ts materialize-bundle --input <transcript.jsonl> --out-dir /tmp/session-bundle --quality-facts-out bundle-facts.json

# 像 Agent 一样逐级下探包内数据
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --level condensed
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --group ag-001
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --item item-001
```

## 持续质量回归闭环与公开仓样本规范

本仓为**公开仓库**，所有回归用例（`test/regression-cases.test.ts` 与 `test/failure-challenge-fixtures.test.ts`）**只收手写的最小合成样本**；任何真实转录及其匿名化版本一律不进仓库、issue 或 PR 描述。假密钥须通过字符串拼接构造，避免误触发密钥扫描。

最短改善闭环：

1. 发现异常（解析失败、未认领行漂移、预算裁剪丢信号等）；
2. 根据 `QualityFacts` 定位失败阶段与原因码；
3. 在 `test/regression-cases.test.ts` 新增一条手写最小合成 `RegressionCase`（含语义断言与 `knownBadRevision`）；
4. 确认新用例在旧提交上失败、在修复后通过；
5. 合入并由 GitHub Actions（`ubuntu` / `macos` × Node 22.18 / 24）长期保护，随后宿主升级锁定 commit SHA。
