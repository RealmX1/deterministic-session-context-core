/**
 * 各 Harness 协议已知元数据/生命周期记录类型白名单（纯常量，零 node:* 依赖）。
 * 只有命中白名单的记录类型才允许由适配器显式认领为 known_metadata；
 * 任何未知的上游新类型必须保持 unclassified，作为协议漂移主信号暴露。
 */

/** Claude Code native & stream-json 已知顶层生命周期/元数据 type（来源：Claude Code JSONL 协议） */
export const CLAUDE_KNOWN_METADATA_RECORD_TYPES: ReadonlySet<string> = new Set([
  "system",
  "summary",
  "progress",
  "file-history-snapshot",
  "queue-operation",
  "custom-title",
  "pr-link",
  "last-prompt",
  "agent-name",
  "permission-mode",
]);

/** Claude Code assistant/user 消息中已知的内容块 type（来源：Anthropic Messages API / Claude Code） */
export const CLAUDE_KNOWN_CONTENT_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
  "tool_result",
  "image",
  "document",
  "server_tool_use",
  "web_search_tool_result",
]);

/** Codex rollout.v2 中 event_msg.payload.type 已知元事件类型（来源：Codex rollout 协议） */
export const CODEX_KNOWN_EVENT_METADATA_TYPES: ReadonlySet<string> = new Set([
  "token_count",
  "turn_started",
  "turn_complete",
  "turn_aborted",
  "task_started",
  "task_complete",
  "context_compacted",
  "thread_rolled_back",
  "entered_review_mode",
  "exited_review_mode",
  "item_started",
  "exec_command_begin",
  "exec_command_end",
  "exec_command_output_delta",
  "patch_apply_begin",
  "patch_apply_end",
  "mcp_tool_call_begin",
  "mcp_tool_call_end",
  "agent_message_delta",
  "agent_reasoning_delta",
  "agent_reasoning_raw_content",
  "agent_reasoning_raw_content_delta",
  "agent_reasoning_section_break",
  "background_event",
  "warning",
  "error",
  "stream_error",
  "plan_update",
  "mcp_startup_update",
  "mcp_startup_complete",
  "item_completed",
]);

/** Codex exec-json.v1 中 item.started / item.completed 已知 item.type（来源：Codex exec --json 协议） */
export const CODEX_EXEC_KNOWN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "agent_message",
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "todo_list",
  "error",
]);

/** Antigravity stream-json.v1 中 step_update 已知且受状态机/元事件支持的 step_type */
export const ANTIGRAVITY_STREAM_KNOWN_STEP_TYPES: ReadonlySet<string> = new Set([
  "user_input",
  "tool",
  "agent_response",
  "thinking",
  "status",
  "checkpoint",
]);

/** Codex rollout.v2 中 response_item.payload.type 已知元记录类型（来源：Codex Responses API） */
export const CODEX_KNOWN_RESPONSE_ITEM_META_TYPES: ReadonlySet<string> = new Set([
  "ghost_snapshot",
  "compaction",
  "web_search_call",
  "local_shell_call",
  "other",
]);

/** Kimi Code context.append_message 已知非 user/assistant 元数据 role（来源：Kimi wire.jsonl） */
export const KIMI_KNOWN_APPEND_MESSAGE_META_ROLES: ReadonlySet<string> = new Set([
  "system",
  "tool",
  "developer",
]);

/** Kimi Code context.append_loop_event 中已知循环生命周期 event.type（来源：Kimi wire.jsonl） */
export const KIMI_KNOWN_LOOP_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  "turn.start",
  "turn.end",
  "step.start",
  "step.end",
  "status",
  "usage",
  "compaction",
  "approval.request",
  "approval.response",
  "subagent.start",
  "subagent.end",
  "notification",
]);

/** Kimi Code 已知顶层会话/用量元数据 type（来源：Kimi wire.jsonl） */
export const KIMI_KNOWN_TOP_LEVEL_META_TYPES: ReadonlySet<string> = new Set([
  "metadata",
  "environment.set_binding",
  "session.init",
  "session.end",
  "session.meta",
  "usage",
  "usage.update",
  "turn.end",
  "turn.finish",
  "status",
  "checkpoint",
  "compaction",
  "heartbeat",
  "notification",
]);

/** Kimi Code content.part / content 数组已知 part.type（来源：Kimi wire.jsonl） */
export const KIMI_KNOWN_CONTENT_PART_TYPES: ReadonlySet<string> = new Set([
  "text",
  "think",
  "image",
]);

/** OMP/Pi 已知顶层元数据 type（来源：OMP/Pi session JSONL） */
export const OMP_KNOWN_TOP_LEVEL_META_TYPES: ReadonlySet<string> = new Set([
  "branch_summary",
  "compaction",
  "label",
  "session_info",
  "usage",
  "checkpoint",
  "settings",
]);
