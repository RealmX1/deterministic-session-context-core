/**
 * 行级分类与封闭处置原因码契约（零 node:* 依赖，浏览器与 Node 通用）。
 * dispositionReason 仅供展示，统计与质量事实一律只消费封闭的 reasonCode。
 */

export type RawLineClassification =
  | "mapped"
  | "known_metadata"
  | "unclassified"
  | "unparseable";

export const RAW_LINE_CLASSIFICATIONS: readonly RawLineClassification[] = [
  "mapped",
  "known_metadata",
  "unclassified",
  "unparseable",
] as const;

export const DISPOSITION_REASON_CODES = [
  // 解析与未认领
  "malformed_json_line",
  "non_object_json_line",
  "unmapped_record",
  // Core 投影层
  "human_user_prompt",
  "first_class_structured_decision",
  "first_class_plan_proposed",
  "first_class_plan_approved",
  "first_class_plan_rejected",
  "first_class_plan_rejected_followup",
  "first_class_plan_proposed_without_recorded_verdict",
  "first_class_tool_rejection",
  "assistant_turn_final_response",
  "assistant_pre_decision_context",
  "assistant_mid_turn_substantive_analysis",
  "folded_level1_narration",
  "folded_level1_substantive_analysis",
  "folded_mid_turn_narration",
  "folded_mid_turn_substantive_analysis",
  "folded_tool_read",
  "folded_tool_search",
  "folded_tool_edit",
  "folded_tool_command",
  "folded_tool_web",
  "folded_tool_agent",
  "folded_tool_decision",
  "folded_tool_plan",
  "folded_tool_other",
  "folded_reasoning_block",
  "folded_opaque_reasoning_span",
  "machine_authored_user_channel_noise",
  "pure_acknowledgement_filtered",
  "kanban_workspace_preamble_unwrapped",
  // Claude 适配器
  "claude_sidechain_subagent",
  "claude_meta_record",
  "claude_stream_json_init",
  "claude_harness_unavailable",
  "claude_stream_json_result_envelope",
  "claude_lifecycle_metadata",
  "claude_missing_message_payload",
  "claude_empty_assistant_content",
  "claude_empty_user_message",
  "claude_non_human_origin",
  "claude_non_prompt_system_wrapper",
  "claude_queued_command_not_human_prompt",
  "claude_queued_command_duplicate_of_user_record",
  // Codex 适配器
  "codex_exec_thread_started",
  "codex_exec_turn_started",
  "codex_exec_turn_completed",
  "codex_exec_turn_failed",
  "codex_exec_error",
  "codex_exec_item_started",
  "codex_session_meta",
  "codex_turn_context",
  "codex_compaction_boundary",
  "codex_non_real_user_event",
  "codex_empty_agent_message",
  "codex_duplicate_agent_message_envelope",
  "codex_command_execution_child",
  "codex_duplicate_item_completed_agent_message",
  "codex_event_metadata",
  "codex_developer_instruction_envelope",
  "codex_system_instruction_envelope",
  "codex_environment_context_injection",
  "codex_duplicate_user_response_item_echo",
  "codex_empty_assistant_response",
  "codex_response_item_meta",
  // Antigravity 适配器
  "antigravity_stream_init",
  "antigravity_stream_step_update",
  "antigravity_stream_result",
  "antigravity_generic_non_terminal",
  "antigravity_unpaired_generic_step",
  "antigravity_empty_user_input",
  "antigravity_empty_planner_response",
  "antigravity_checkpoint",
  "antigravity_system_message",
  "antigravity_error_message",
  "antigravity_compaction_context_summary",
  // Kimi 适配器
  "kimi_non_main_agent",
  "kimi_profile_bind",
  "kimi_empty_turn_prompt",
  "kimi_duplicate_user_append_message",
  "kimi_system_reminder_append_message",
  "kimi_append_message_metadata",
  "kimi_loop_lifecycle",
  "kimi_metadata",
  // OMP 适配器
  "omp_session_header",
  "omp_model_change",
  "omp_thinking_level_change",
  "omp_custom",
  "omp_custom_message",
  "omp_metadata",
  "omp_system_prompt",
  "omp_synthetic_user_message",
  "omp_non_user_attribution",
  "omp_non_real_user_prompt",
  "omp_empty_message_payload",
] as const;

export type DispositionReasonCode = (typeof DISPOSITION_REASON_CODES)[number];

export const DISPOSITION_REASON_CODE_SET: ReadonlySet<string> = new Set<string>(
  DISPOSITION_REASON_CODES,
);

export function isDispositionReasonCode(value: unknown): value is DispositionReasonCode {
  return typeof value === "string" && DISPOSITION_REASON_CODE_SET.has(value);
}

/** 将投影层或展示原因字符串归约到封闭的 DispositionReasonCode。 */
export function resolveDispositionReasonCode(
  reason: string,
  fallback: DispositionReasonCode = "unmapped_record",
): DispositionReasonCode {
  if (DISPOSITION_REASON_CODE_SET.has(reason)) {
    return reason as DispositionReasonCode;
  }
  const colonIdx = reason.indexOf(":");
  if (colonIdx > 0) {
    const prefix = reason.slice(0, colonIdx);
    if (DISPOSITION_REASON_CODE_SET.has(prefix)) {
      return prefix as DispositionReasonCode;
    }
  }
  return fallback;
}
