# AGENTS.md

本仓库为 `deterministic-session-context-core` 独立 git npm 包（供 `cline-kanban`、`my-ai-setup` 等宿主以 `github:RealmX1/deterministic-session-context-core#<commit-sha>` 引用）。

## 语言与注释规范

- **必须以中文为主进行回复、生成计划、撰写文档、comment 代码**；重要技术术语保留英文并在括号内给中文，专有名词保持英文。
- 克制写注释：WHY 级解释优先写进 commit message，代码内仅保留看代码本身推不出的隐藏约束或针对具体 bug 的 workaround。

## 架构红线

- **零第三方 runtime 依赖**（`dependencies: {}`）。
- **`src/core/` 与 `src/adapters/` 严禁导入 `node:*` 或 Node 内置模块**：必须保持纯浏览器安全（供 `cline-kanban/web-ui` Vite 前端与离线 HTML 可视化直接复用），由 `test/bundle-and-isolation.test.ts` 静态断言守护。
- 全部源码保持 TypeScript `erasableSyntaxOnly` 兼容（同时兼容 Node 24 直接运行与 `tsc -p tsconfig.build.json` 构建）。

## 验证命令

```bash
npm run typecheck && npm run build && npm test
```

## 提交与远端

- 遵循 conventional commit；默认只提交到当前本地分支，未经用户明确要求不 push。
