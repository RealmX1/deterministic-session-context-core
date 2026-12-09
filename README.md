# deterministic-session-context-core

多 Agent Harness（Claude Code、Codex、Antigravity CLI、Kimi Code、OMP/Pi）的**确定性、零 LLM**会话缩略（Conversation Condensation）与用户意图证据（User Intent Evidence）单源 TypeScript 核心包。

## 设计目标与导出边界

- **零第三方 runtime 依赖**（`dependencies: {}`）。
- **`./core` 与 `./adapters` 零 `node:*` 依赖**：纯函数实现，可直接运行于浏览器（离线 HTML 可视化器、`cline-kanban/web-ui` Vite 前端）与 Node 后端，避免前后端两套解析器漂移。
- **`./bundle` 与 `./cli`（Node 侧）**：提供 3 级分层上下文包落盘（供零 Bash 的 `by_the_way`、Peer Session 与 Handover 通过 `Read`/`Grep` 逐级下探）以及 Headless CLI。

## 子路径导出

| 导出路径 | 环境 | 用途 |
| --- | --- | --- |
| `deterministic-session-context-core/core` | 浏览器 / Node | 契约类型、脱敏与 8 类噪声检测、规范化语义时间线、4 档 Assistant 分级与 3 种投影 |
| `deterministic-session-context-core/adapters` | 浏览器 / Node | 5 家 Harness JSONL 适配器与自动嗅探 |
| `deterministic-session-context-core/bundle` | Node | 3 级分层上下文包落盘（`00-condensed-context.md` → `groups/ag-*.md` → `items/item-*.txt`）与只读检视器 |
| `deterministic-session-context-core/cli` | Node | Headless CLI（`extract` / `materialize-bundle` / `inspect-bundle` / `discover-local-sessions`） |

## 快速使用

```bash
# Node 24 直接运行单元测试
node --test test/*.test.ts

# 构建 dist/*.js 与 dist/*.d.ts
npm run build

# CLI 抽取单条会话（JSON / Markdown）
node src/cli/index.ts extract --input <transcript.jsonl> --projection condensed

# 物化人机同构 3 级分层上下文包
node src/cli/index.ts materialize-bundle --input <transcript.jsonl> --out-dir /tmp/session-bundle

# 像 Agent 一样逐级下探包内数据
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --level condensed
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --group ag-001
node src/cli/index.ts inspect-bundle --bundle-dir /tmp/session-bundle --item item-001
```
