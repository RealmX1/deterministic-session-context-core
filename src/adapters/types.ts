/**
 * 多 Harness 适配器内部共享类型（零 node:* 依赖）。
 */

import type {
  AdapterDiagnostic,
  Digest,
  ExecutionRecord,
  ExecutionStatus,
  HarnessKind,
  PlanLifecycleStage,
  RawJsonlLineRecord,
  RawRecordDisposition,
  SourceConflictRecord,
  SourceSpan,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
  ToolKind,
  TranscriptDialect,
  UserPromptAsyncQuestionReply,
  UserPromptInputSegment,
} from "../core/schema.ts";

export interface ParsedJsonlLine {
  lineNumber: number;
  byteOffset: number;
  byteLength: number;
  rawLine: string;
  parseError: boolean;
  nonObjectJson?: boolean;
  value: Record<string, unknown> | null;
}

export interface AdapterDraftUserPrompt {
  kind: "user_prompt";
  timestampIso: string | null;
  text: string;
  /** 输入含粘贴块时的分段；各段拼接必须等于 `text`。 */
  inputSegments?: UserPromptInputSegment[];
  /** 原生记录自带的消息 ID（如 Codex `response_item` 的 `payload.id`）；分叉出的转录里不变。没有时不填。 */
  nativeMessageId?: string;
  /** 整条消息是 Codex 异步提问的作答包装时，拆出来的各题作答；每题是否对上了原提问见 `askedQuestionFound`。 */
  asyncQuestionReplies?: UserPromptAsyncQuestionReply[];
  rawTextBeforeUnwrap?: string;
  promptSource: string | null;
  forceProgrammatic?: boolean;
  forceProgrammaticReason?: string;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftStructuredDecision {
  kind: "structured_user_decision";
  timestampIso: string | null;
  decisionToolName: string;
  toolCallId: string | null;
  questions: StructuredDecisionQuestion[];
  resolutionState: StructuredDecisionResolutionState;
  followupPromptExcerpt: string | null;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftPlanLifecycle {
  kind: "plan_lifecycle_event";
  timestampIso: string | null;
  stage: PlanLifecycleStage;
  toolCallId: string | null;
  planText: string | null;
  planFilePath: string | null;
  approvalEvidence: string | null;
  followupInstructionText: string | null;
  /** 驳回计划后的输入含粘贴块时的分段；各段拼接必须等于 `followupInstructionText`。 */
  followupInstructionSegments?: UserPromptInputSegment[];
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftToolRejection {
  kind: "tool_rejection_event";
  timestampIso: string | null;
  toolCallId: string | null;
  toolName: string;
  toolInputSummary: string | null;
  rejectionText: string;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftAssistantMessage {
  kind: "assistant_message";
  timestampIso: string | null;
  text: string;
  nativePhase: string | null;
  accompaniedToolNames: string[];
  precedesDecisionTool: boolean;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftToolStep {
  kind: "tool_step";
  timestampIso: string | null;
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
  childExecutions?: ExecutionRecord[];
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftReasoningBlock {
  kind: "reasoning_block";
  timestampIso: string | null;
  summary: string;
  text: string;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftOpaqueReasoning {
  kind: "opaque_reasoning";
  timestampIso: string | null;
  ciphertextDigest: Digest;
  sourceRef: string;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export interface AdapterDraftSystemEvent {
  kind: "system_event";
  timestampIso: string | null;
  systemKind: string;
  summary: string;
  text: string;
  dispositionReason: string;
  isDuplicateEnvelope: boolean;
  sourceSpan: SourceSpan;
  rawLineNumbers: number[];
}

export type AdapterDraftItem =
  | AdapterDraftUserPrompt
  | AdapterDraftStructuredDecision
  | AdapterDraftPlanLifecycle
  | AdapterDraftToolRejection
  | AdapterDraftAssistantMessage
  | AdapterDraftToolStep
  | AdapterDraftReasoningBlock
  | AdapterDraftOpaqueReasoning
  | AdapterDraftSystemEvent;

export interface AdapterLineHint {
  recordType: string;
  timestampIso: string | null;
  defaultDisposition?: RawRecordDisposition;
  defaultReason?: string;
  defaultDetail?: string;
}

export interface AdapterParseOutput {
  harness: HarnessKind;
  dialect?: TranscriptDialect;
  sourceDigest?: Digest;
  rawInputBytes?: number;
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  modelId: string | null;
  sourceFile: string;
  knownStructuralGaps: string[];
  diagnostics?: AdapterDiagnostic[];
  unresolvedSourceConflicts?: SourceConflictRecord[];
  executionRecords?: ExecutionRecord[];
  rawLines: RawJsonlLineRecord[];
  draftItems: AdapterDraftItem[];
}
