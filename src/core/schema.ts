/**
 * 多 Harness 确定性会话缩略与用户意图证据核心契约（零 node:* 依赖，浏览器与 Node 通用）。
 * 全部采用 TypeScript erasable syntax，兼容 Node 24 直接执行与 tsc 构建。
 */

import type {
  DispositionReasonCode,
  RawLineClassification,
} from "./disposition-reason-codes.ts";

export type { DispositionReasonCode, RawLineClassification };

export type HarnessKind = "claude" | "codex" | "antigravity" | "kimi" | "omp";

export const DSCC_PARSER_VERSION = "2.2.1";

export type TranscriptDialect =
  | "claude.native.v1"
  | "claude.stream-json.v1"
  | "codex.rollout.v2"
  | "codex.exec-json.v1"
  | "antigravity.native.v1"
  | "antigravity.stream-json.v1"
  | "kimi.wire.v1"
  | "omp.session.v1"
  | "unknown_dialect";

export type Digest = `sha256:${string}`;

export interface AdapterDiagnostic {
  code:
    | "harness_unavailable"
    | "unknown_dialect"
    | "source_conflict"
    | "parse_warning"
    | "incomplete_step"
    | "capability_denial";
  subcode?: string | null;
  severity: "info" | "warning" | "error";
  message: string;
  lineNumbers?: number[];
  details?: Record<string, unknown>;
}

export interface SourceConflictRecord {
  conflictId: string;
  kind:
    | "terminal_state_mismatch"
    | "session_id_mismatch"
    | "step_key_reuse"
    | "incompatible_step_terminals"
    | "missing_required_source";
  severity: "warning" | "error";
  resolved: boolean;
  summary: string;
  conversationId: string | null;
  stepIndex: number | null;
  sources: Array<{
    sourceKind: string;
    state: string;
    sourceRefs: string[];
  }>;
}

export type AssistantTier =
  | "turn_final_response"
  | "pre_decision_context"
  | "mid_turn_substantive_analysis"
  | "mid_turn_narration";

export type MessageAuthorship =
  | "human_typed"
  | "human_decision_selection"
  | "human_decision_note"
  | "human_plan_verdict"
  | "human_tool_rejection"
  | "programmatic_injection"
  | "agent_authored"
  | "system_generated";

/** 与 ac08e 严格对齐的 11 个用户意图证据通道。 */
export type IntentChannel =
  | "typed_user_prompt"
  | "structured_question_selected_option"
  | "structured_question_free_text_note"
  | "plan_rejection_followup_instruction"
  | "plan_acceptance_sidelong_endorsement"
  | "tool_use_rejection"
  | "agent_posed_decision_question_with_options"
  | "plan_rejection_repudiated_plan_body"
  | "user_maintained_agent_instruction_file_section"
  | "agent_proposed_plan_body_without_recorded_user_verdict"
  | "programmatic_prompt_injection_declared_by_delivery_layer";

export type IntentChannelConfidence = "high" | "medium" | "low";

export const INTENT_CHANNEL_CONFIDENCE: Readonly<Record<IntentChannel, IntentChannelConfidence>> = {
  typed_user_prompt: "high",
  structured_question_free_text_note: "high",
  plan_rejection_followup_instruction: "high",
  structured_question_selected_option: "medium",
  tool_use_rejection: "medium",
  plan_rejection_repudiated_plan_body: "medium",
  user_maintained_agent_instruction_file_section: "medium",
  plan_acceptance_sidelong_endorsement: "low",
  agent_posed_decision_question_with_options: "low",
  agent_proposed_plan_body_without_recorded_user_verdict: "low",
  programmatic_prompt_injection_declared_by_delivery_layer: "low",
};

export const AGENT_AUTHORED_INTENT_CHANNELS: ReadonlySet<IntentChannel> = new Set<IntentChannel>([
  "plan_acceptance_sidelong_endorsement",
  "plan_rejection_repudiated_plan_body",
  "agent_proposed_plan_body_without_recorded_user_verdict",
  "agent_posed_decision_question_with_options",
  "programmatic_prompt_injection_declared_by_delivery_layer",
]);

export type NoiseDetectorKind =
  | "machine_authored_rvf_decision_point_banner"
  | "machine_authored_rvf_dispatch_or_followup_trigger"
  | "pasted_rvf_handoff_marker_or_body"
  | "subagent_dispatch_boilerplate_prompt"
  | "harness_injected_reminder_or_notification_block"
  | "bare_skill_or_slash_command_invocation_literal"
  | "duplicate_text_from_forked_transcript_copy"
  | "acknowledgement_only_prompt_without_extractable_claim";

export interface NoiseFlag {
  detector: NoiseDetectorKind;
  reason: string;
  matchedMarker: string | null;
  recommendedForRemovalByDefault: boolean;
  forkCopyEvidenceAnchor?:
    | "copy_preserved_original_timestamp_and_source_locator"
    | "copy_written_in_one_second_history_replay_batch";
  earliestOccurrenceSignalId?: string;
  earliestOccurrenceTimestampIso?: string | null;
  duplicateCopyCount?: number;
}

export type ToolKind =
  | "read"
  | "search"
  | "edit"
  | "command"
  | "web"
  | "agent"
  | "decision"
  | "plan"
  | "other";

export type ExecutionStatus = "running" | "passed" | "failed" | "cancelled" | "unknown";

/** PR-3 一等命令执行事实记录（对齐审计规格 §5 PR-3.E）。 */
export interface ExecutionRecord {
  executionId: string;
  parentCallId: string | null;
  processId: string | null;
  commandText: string;
  commandDigest: Digest;
  exitCode: number | null;
  signal: string | null;
  status: ExecutionStatus;
  requiredForVerification: boolean;
  expectedExitCodes: readonly number[];
  sourceRefs: readonly string[];
  lineNumber: number;
}

export interface ExecutionStatsSummary {
  totalCount: number;
  passedCount: number;
  nonzeroExitCount: number;
  failedCount: number;
  cancelledCount: number;
  unknownCount: number;
}

export type RawRecordDisposition =
  | "kept_level0"
  | "folded_level1_narrative"
  | "folded_level1_skeleton_level2_body"
  | "folded_opaque_reasoning"
  | "removed_noise_or_meta"
  | "removed_duplicate_envelope";

export interface RawJsonlLineRecord {
  /** 1-based 行号 */
  lineNumber: number;
  /** UTF-8 字节偏移（单行在原文中的起始字节） */
  byteOffset: number;
  /** UTF-8 字节长度 */
  byteLength: number;
  /** 脱敏后的单行预览文本 */
  rawPreview: string;
  /** 是否 JSON 解析失败 */
  parseError: boolean;
  /** 原始记录摘要类型（如 user / assistant / PLANNER_RESPONSE / event_msg:user_message） */
  recordType: string;
  timestampIso: string | null;
  /** 显式认领分类：初始 unclassified，解析失败 unparseable，挂语义项 mapped，白名单认领 known_metadata */
  classification: RawLineClassification;
  /** 封闭处置原因码（供统计与质量事实消费，不含上游原值） */
  reasonCode: DispositionReasonCode;
  /** 同一行内被跳过但未识别的内容块数量 */
  unrecognizedContentBlocks: number;
  /** 最终在该会话缩略投影中的处置结果 */
  disposition: RawRecordDisposition;
  /** 展示用处置原因文本（可含上游原值，永不进入质量事实） */
  dispositionReason: string;
  /** 人类可读的中文处置说明 */
  dispositionDetail: string;
  canonicalItemIds: string[];
  groupId: string | null;
  level2ItemIds: string[];
}

export interface SourceSpan {
  startLine: number;
  endLine: number;
  startByteOffset: number;
  endByteOffset: number;
  sourceLocator: string;
}

export interface StructuredDecisionOption {
  label: string;
  description: string | null;
}

export interface StructuredDecisionQuestion {
  id: string;
  header: string | null;
  questionText: string;
  options: StructuredDecisionOption[];
  multiSelect: boolean;
  selectedOptionLabels: string[];
  freeTextNote: string | null;
  rawAnswerText: string | null;
}

export type StructuredDecisionResolutionState =
  | "answered"
  | "user_rejected_without_answering"
  | "abandoned_without_recorded_tool_result"
  | "pending_or_no_answer_recorded";

export interface CanonicalItemBase {
  id: string;
  /** 内容寻址摘要（脱离顺序号与宿主机绝对路径）。 */
  contentDigest: Digest;
  turnNumber: number;
  timestampIso: string | null;
  authorship: MessageAuthorship;
  sourceSpan: SourceSpan;
  rawBytes: number;
  redactionHits: string[];
}

/**
 * 用户输入里一段连续文字的来历。`pasted_content_block` 是 harness 标出的粘贴块正文，
 * `typed` 是其余部分。粘贴块既可能是用户贴进来的别人写的内容，也可能是宿主用
 * bracketed paste 代为送达的整条消息，二者只有宿主的投递登记能区分。
 */
export interface UserPromptInputSegment {
  /** `unresolved_after_redaction`：密钥跨越了分段边界，脱敏后分不清哪部分是粘贴的，整条并成一段。 */
  origin: "typed" | "pasted_content_block" | "unresolved_after_redaction";
  text: string;
}

/**
 * Codex `request_user_input_async` 的一道题的作答；作答以一条用户消息送回，不走工具结果。
 * 作答包装只是一条用户消息，里面的调用 ID 和题面都可以随便写；它是不是真的在回答某次提问，看 `askedQuestionFound`。
 */
export interface UserPromptAsyncQuestionReply {
  /** 提问那次工具调用的 ID，照抄作答包装；包装里没写时为 null。 */
  toolCallId: string | null;
  /** 这是那次提问里的第几道题（从 0 起），照抄作答包装；包装里没写时为 null。 */
  questionIndex: number | null;
  /** 作答包装里写的题面。`askedQuestionFound` 不为 true 时它没有经过核对，不能当成 agent 问过这句话。 */
  questionText: string;
  answerText: string;
  /**
   * 提问时给出的选项。为 null 有两种情况：没找到对应的提问（`askedQuestionFound` 为 false），
   * 或者找到了、但那道题是没给选项的自由输入题。要判断「有没有找到提问」请看 `askedQuestionFound`，不要看这里是否为 null。
   */
  offeredOptionLabels: string[] | null;
  /**
   * 同一份转录里找到了这条作答回答的那次提问，并且核对一致：`toolCallId` 指向的调用确实是
   * `request_user_input_async`，`questionIndex` 上确有一道题，那道题的题面与 `questionText` 相同
   * （只统一换行、去首尾空白，区分大小写）。与那道题有没有选项无关。
   * 任何一项对不上都是 false。字段缺失只出现在加入本字段之前生成的旧数据里，含义是「未核对」。
   */
  askedQuestionFound?: boolean;
}

export interface CanonicalUserPromptItem extends CanonicalItemBase {
  kind: "user_prompt";
  text: string;
  /**
   * 仅当输入含粘贴块、且 `text` 未经来源声明块或工作区前言裁剪时存在；按原顺序排列。
   * 各段拼接恒等于 `text`；密钥跨越分段边界时并成一段 `unresolved_after_redaction`，不留明文。
   */
  inputSegments?: UserPromptInputSegment[];
  /**
   * 原生记录自带的消息 ID；目前只有 Codex 的 `response_item` 用户消息有。
   * 同一条消息双写成 `event_msg` 与 `response_item` 两条记录时，保留 `event_msg` 那条，
   * ID 取自与它配对的 `response_item`；`event_msg` 配不上对时没有这个字段。
   * `sourceSpan.sourceLocator` 对 Codex 是行号，分叉后会变；这个 ID 不变，适合做出处和去重。
   */
  nativeMessageId?: string;
  /**
   * 仅当整条消息是 Codex 异步提问的作答包装时存在（`promptSource` 为 `codex_async_question_reply`）；
   * `text` 仍是原样的包装，这里是拆出来的各题作答。
   */
  asyncQuestionReplies?: UserPromptAsyncQuestionReply[];
  rawTextBeforeUnwrap?: string;
  /**
   * 这条输入在原生转录里的形态。Codex 除普通用户消息外还有两种：`codex_skill_expansion`
   * （用户写 `$技能名` 后由 Codex 展开的技能正文，不是用户写的字）与 `codex_async_question_reply`。
   */
  promptSource: string | null;
  programmaticDeclarationSource: string | null;
  programmaticProvenanceFields: Record<string, string> | null;
  noiseFlags: NoiseFlag[];
  isPureAcknowledgement: boolean;
  isRecommendedForRemovalByDefault: boolean;
}

export interface CanonicalStructuredDecisionItem extends CanonicalItemBase {
  kind: "structured_user_decision";
  decisionToolName: string;
  toolCallId: string | null;
  questions: StructuredDecisionQuestion[];
  resolutionState: StructuredDecisionResolutionState;
  followupPromptExcerpt: string | null;
}

export type PlanLifecycleStage =
  | "proposed"
  | "approved"
  | "rejected"
  | "rejected_followup"
  | "proposed_without_recorded_verdict";

export interface CanonicalPlanLifecycleItem extends CanonicalItemBase {
  kind: "plan_lifecycle_event";
  stage: PlanLifecycleStage;
  toolCallId: string | null;
  planText: string | null;
  planFilePath: string | null;
  approvalEvidence: string | null;
  followupInstructionText: string | null;
  /**
   * 仅当 `rejected_followup` 的输入含粘贴块时存在，含义与 `CanonicalUserPromptItem.inputSegments` 相同：
   * 按原顺序排列，各段拼接恒等于 `followupInstructionText`；密钥跨越分段边界时并成一段 `unresolved_after_redaction`。
   */
  followupInstructionSegments?: UserPromptInputSegment[];
}

export interface CanonicalToolRejectionItem extends CanonicalItemBase {
  kind: "tool_rejection_event";
  toolCallId: string | null;
  toolName: string;
  toolInputSummary: string | null;
  rejectionText: string;
}

export interface AssistantClassificationMetrics {
  nonWhitespaceChars: number;
  paragraphCount: number;
  hasMarkdownHeading: boolean;
  hasMarkdownTable: boolean;
  hasCodeFence: boolean;
  listItemCount: number;
}

export interface CanonicalAssistantMessageItem extends CanonicalItemBase {
  kind: "assistant_message";
  text: string;
  tier: AssistantTier;
  classificationReason: string;
  hasNativePhase: boolean;
  nativePhase: string | null;
  accompaniedToolNames: string[];
  metrics: AssistantClassificationMetrics;
}

export interface CanonicalToolStepItem extends CanonicalItemBase {
  kind: "tool_step";
  toolCallId: string | null;
  toolName: string;
  toolKind: ToolKind;
  targetSummary: string;
  touchedFiles: string[];
  inputText: string;
  outputText: string;
  hasError: boolean;
  resultLineNumber: number | null;
  exitCode?: number | null;
  executionStatus?: ExecutionStatus;
  childExecutionIds?: string[];
  childExecutions?: ExecutionRecord[];
}

export interface CanonicalReasoningBlockItem extends CanonicalItemBase {
  kind: "reasoning_block";
  summary: string;
  text: string;
}

/** PR-4 连续不可读加密推理占位符合并区间（绝不产出 L2，不标 OK，不跨决策/工具边界折叠）。 */
export interface OpaqueReasoningSpan {
  kind: "opaque_reasoning_span";
  count: number;
  sourceRefs: readonly string[];
  ciphertextDigests: readonly Digest[];
  readable: false;
  startLine: number;
  endLine: number;
  rawLineNumbers: readonly number[];
}

export interface CanonicalOpaqueReasoningSpanItem extends CanonicalItemBase {
  kind: "opaque_reasoning_span";
  span: OpaqueReasoningSpan;
}

export interface CanonicalSystemEventItem extends CanonicalItemBase {
  kind: "system_event";
  systemKind: string;
  summary: string;
  text: string;
  dispositionReason: string;
  isDuplicateEnvelope: boolean;
}

export type CanonicalTimelineItem =
  | CanonicalUserPromptItem
  | CanonicalStructuredDecisionItem
  | CanonicalPlanLifecycleItem
  | CanonicalToolRejectionItem
  | CanonicalAssistantMessageItem
  | CanonicalToolStepItem
  | CanonicalReasoningBlockItem
  | CanonicalOpaqueReasoningSpanItem
  | CanonicalSystemEventItem;

/** Level 1 中直接内联展示的文本项（完整过渡句或被折叠的实质性分析段落）。 */
export interface ActivityGroupNarrativeEntry {
  sourceItemId: string;
  tier: "mid_turn_narration" | "mid_turn_substantive_analysis";
  timestampIso: string | null;
  startLine: number;
  endLine: number;
  byteLength: number;
  /** 默认直接保留完整正文；仅超过 4 KiB 安全阀时存前 2 KiB 预览并置 overflowTruncated=true。 */
  text: string;
  overflowTruncated: boolean;
  overflowItemId: string | null;
  classificationReason: string;
}

/** Level 1 中展示的工具/推理骨架项，点击/下探指向 Level 2 item-NNN。 */
export interface ActivityGroupSkeletonItem {
  itemId: string;
  sourceItemId: string;
  kind: "tool_step" | "reasoning_block";
  timestampIso: string | null;
  startLine: number;
  endLine: number;
  toolName: string | null;
  toolKind: ToolKind | null;
  targetSummary: string;
  hasError: boolean;
  byteLength: number;
  preview: string;
}

/** Level 2 重负载原文对象（对应 items/item-NNN.txt 与 UI 二级展开）。 */
export interface Level2HeavyItem {
  itemId: string;
  groupId: string;
  sourceItemId: string;
  kind: "tool_step" | "reasoning_block" | "narrative_overflow" | "source_evidence";
  title: string;
  timestampIso: string | null;
  startLine: number;
  endLine: number;
  startByteOffset: number;
  endByteOffset: number;
  byteLength: number;
  truncated: boolean;
  /** 是否承载可验证的实际证据正文（占位符禁止产出 L2）。 */
  evidenceBearing: boolean;
  /** 与落盘 UTF-8 正文逐字节一致的 SHA-256 摘要。 */
  contentDigest: Digest;
  content: string;
}

export interface ActivityGroupCounts {
  totalSteps: number;
  narrativeCount: number;
  substantiveFoldedCount: number;
  toolCount: number;
  reasoningCount: number;
  errorCount: number;
}

export interface ActivityGroup {
  groupId: string;
  turnNumber: number;
  startLine: number;
  endLine: number;
  timestampIso: string | null;
  level1NarrativeEntries: ActivityGroupNarrativeEntry[];
  level1SkeletonItems: ActivityGroupSkeletonItem[];
  opaqueReasoningSpans: OpaqueReasoningSpan[];
  counts: ActivityGroupCounts;
  touchedFiles: string[];
  rawBytes: number;
  summaryLine: string;
  sourceItemIds: string[];
}

export interface ProjectionOptions {
  /** 是否将第 3 档实质性分析段落保留在 Level 0（默认 true；false 时并入过程组 Level 1）。 */
  keepSubstantiveMidTurnInLevel0?: boolean;
  /** 是否过滤纯确认词自由输入（仅作用于自由输入通道，永不误删结构化决策选项；默认 false 在缩略中保留、在严格意图流中标记）。 */
  dropPureAcknowledgementsInCondensed?: boolean;
  /** 是否在会话缩略 Level 0 隐藏程序化自提示与机器横幅（默认 true，保留在移除/折叠复核列表）。 */
  hideProgrammaticInjectionsInCondensed?: boolean;
  /** Level 1 单条内联叙事安全阀（字节），默认 4096。 */
  level1NarrativeMaxBytes?: number;
  /** Level 2 单文件最大字节数，默认 262144（256 KiB）。 */
  level2ItemMaxBytes?: number;
  /** 是否对所有文本强制运行 secrets 脱敏（默认 true）。 */
  redactSecrets?: boolean;
  /**
   * 规范来源 URI（如 `source://session/codex-round-1`）；提供后替代宿主机绝对路径
   * 用于 signalId、metadata.sourceFile 与 Markdown 头部，确保跨机重放零路径漂移。
   */
  canonicalSourceUri?: string | null;
}

export interface ResolvedProjectionOptions {
  keepSubstantiveMidTurnInLevel0: boolean;
  dropPureAcknowledgementsInCondensed: boolean;
  hideProgrammaticInjectionsInCondensed: boolean;
  level1NarrativeMaxBytes: number;
  level2ItemMaxBytes: number;
  redactSecrets: boolean;
  canonicalSourceUri: string | null;
}

export type Level0Entry =
  | {
      entryKind: "canonical_item";
      itemId: string;
      item:
        | CanonicalUserPromptItem
        | CanonicalStructuredDecisionItem
        | CanonicalPlanLifecycleItem
        | CanonicalToolRejectionItem
        | CanonicalAssistantMessageItem;
    }
  | {
      entryKind: "activity_group";
      groupId: string;
      group: ActivityGroup;
    };

export interface DocumentReaderProjection {
  level0Entries: Level0Entry[];
  activityGroupsById: Record<string, ActivityGroup>;
  level2ItemsById: Record<string, Level2HeavyItem>;
}

export interface CondensedContextStats {
  rawLineCount: number;
  rawTotalBytes: number;
  /** 有效提取出的语义记录总数（排除纯元数据、重复封装与占位符）。 */
  semanticRecordCount: number;
  level0EntryCount: number;
  level0PrimaryItemCount: number;
  activityGroupCount: number;
  level1NarrativeCount: number;
  level1SkeletonCount: number;
  level2ItemCount: number;
  /** 实际承载可验证证据的 L2 项数量。 */
  usableL2ItemCount: number;
  /** 语义覆盖率；可映射语义分母为 0 时为 null，禁止默认为 1。 */
  semanticCoverage: number | null;
  /** 有效 L2 占比；L2 总数为 0 时为 null，禁止默认为 1。 */
  usableL2Ratio: number | null;
  /** 合并后的不可读加密推理区间数量（不计入 L2）。 */
  opaqueReasoningSpanCount: number;
  /** 被合并的原始不可读加密推理记录总数（不计入有效语义/L2）。 */
  opaqueReasoningRecordCount: number;
  removedRecordCount: number;
  condensedMarkdownBytes: number;
  compressionRatio: number;
  redactionHitCount: number;
}

export interface CondensedContextProjection {
  options: ResolvedProjectionOptions;
  level0Entries: Level0Entry[];
  activityGroups: ActivityGroup[];
  level2Items: Level2HeavyItem[];
  renderedMarkdown: string;
  stats: CondensedContextStats;
}

export interface StrictIntentEvidenceSignal {
  signalId: string;
  harness: HarnessKind;
  channel: IntentChannel;
  channelConfidence: IntentChannelConfidence;
  isAgentAuthoredChannel: boolean;
  text: string;
  timestampIso: string | null;
  sourceFile: string;
  sourceLocator: string;
  startLine: number;
  endLine: number;
  decisionContext: Record<string, unknown>;
  noiseFlags: NoiseFlag[];
  isPureAcknowledgement: boolean;
  isRecommendedForRemovalByDefault: boolean;
  redactionHits: string[];
}

export interface StrictIntentEvidenceProjection {
  schemaVersion: "1.0";
  harness: HarnessKind;
  sessionId: string | null;
  sourceFile: string;
  completeness: "complete" | "partial_with_known_structural_gaps";
  knownStructuralGaps: string[];
  signals: StrictIntentEvidenceSignal[];
  channelCounts: Partial<Record<IntentChannel, number>>;
  /** 兼容 cline-kanban TaskMainSessionHandoverMaterial.userIntentContext 的轻量摘要。 */
  handoverIntentSummary: {
    highConfidenceHumanSignalsCount: number;
    structuredDecisionCount: number;
    planVerdictCount: number;
    toolRejectionCount: number;
    topHumanDirectives: string[];
  };
}

/** 现行 cline-kanban 4 类投影模拟（严格对齐 read-task-session-intent-material.ts 四类，用于可视化前后对照）。 */
export interface LegacyKanbanFourKindItem {
  legacyKind:
    | "user_prompt"
    | "agent_turn_final_response"
    | "user_question"
    | "user_question_answer";
  sourceItemId: string;
  startLine: number;
  endLine: number;
  textPreview: string;
}

export interface LegacyKanbanMissedItem {
  sourceItemId: string;
  kind: string;
  startLine: number;
  reasonMissedInLegacy: string;
  preview: string;
}

export interface LegacyKanbanComparisonProjection {
  capturedItems: LegacyKanbanFourKindItem[];
  missedItems: LegacyKanbanMissedItem[];
}

export interface SessionMetadata {
  harness: HarnessKind;
  dialect: TranscriptDialect;
  parserVersion: string;
  sourceDigest: Digest;
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  modelId: string | null;
  sourceFile: string;
  startedAtIso: string | null;
  endedAtIso: string | null;
  knownStructuralGaps: string[];
  diagnostics: AdapterDiagnostic[];
  unresolvedSourceConflicts: SourceConflictRecord[];
}

export interface SessionExtractionTrace {
  schemaVersion: "1.0";
  metadata: SessionMetadata;
  options: ResolvedProjectionOptions;
  rawLines: RawJsonlLineRecord[];
  canonicalItems: CanonicalTimelineItem[];
  opaqueReasoningSpans: OpaqueReasoningSpan[];
  executionRecords: ExecutionRecord[];
  executionStats: ExecutionStatsSummary;
  documentReader: DocumentReaderProjection;
  condensed: CondensedContextProjection;
  strictIntent: StrictIntentEvidenceProjection;
  legacyComparison: LegacyKanbanComparisonProjection;
}

export const DEFAULT_PROJECTION_OPTIONS: ResolvedProjectionOptions = {
  keepSubstantiveMidTurnInLevel0: true,
  dropPureAcknowledgementsInCondensed: false,
  hideProgrammaticInjectionsInCondensed: true,
  level1NarrativeMaxBytes: 4096,
  level2ItemMaxBytes: 262144,
  redactSecrets: true,
  canonicalSourceUri: null,
};
