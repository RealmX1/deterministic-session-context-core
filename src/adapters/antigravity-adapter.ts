/**
 * Antigravity CLI 双协议纯函数适配器（零 node:* 依赖）：
 *  1. `antigravity.native.v1`（transcript_full.jsonl / transcript.jsonl）
 *     - 支持 /brain/<uuid>/ 与 /antigravity-brain/<uuid>/ 路径恢复 sessionId；
 *     - <USER_REQUEST> 解包与尾部 <ADDITIONAL_METADATA> / <CONTEXT_SUMMARY> 剥离；
 *     - PLANNER_RESPONSE.tool_calls 中 ask_question 与紧随 GENERIC（A1:/A2: 回答）聚合为一等公民问答卡；
 *     - 保留 GENERIC step_index 与原始状态（DONE/ERROR/CANCELED/RUNNING）供双源融合校验。
 *  2. `antigravity.stream-json.v1`（headless stream-json stdout）
 *     - 解析 init / step_update / result；
 *     - 实现确定性 step_update 状态机：同键 ACTIVE 折叠、相同终态重放去重、终态优先于迟到 ACTIVE、
 *       不兼容终态与不兼容工具重用生成显式 SourceConflictRecord、text_delta 增量聚合与未闭合 incomplete 标记。
 */

import { sha256CanonicalJsonHex } from "../core/crypto-and-canonical-json.ts";
import type {
  AdapterDiagnostic,
  RawJsonlLineRecord,
  SourceConflictRecord,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
  TranscriptDialect,
} from "../core/schema.ts";
import { ANTIGRAVITY_STREAM_KNOWN_STEP_TYPES } from "./known-record-types.ts";
import {
  asString,
  asTimestampIso,
  buildParsedLineIndex,
  claimRawLineAsMetadata,
  classifyToolKind,
  extractTouchedFilesFromArgs,
  isDecisionToolName,
  isRecord,
  makeInitialRawLineRecord,
  markRawLineUnrecognized,
  matchOptionLabelsFromAnswerText,
  parseRawJsonlLines,
  spanFromLines,
  splitKanbanWorkspacePreamble,
  stringifyCompact,
  summarizeReasoningText,
  summarizeToolTarget,
} from "./shared-utils.ts";
import type {
  AdapterDraftItem,
  AdapterDraftToolStep,
  AdapterParseOutput,
} from "./types.ts";

export type AntigravityStepState =
  | "ACTIVE"
  | "RUNNING"
  | "DONE"
  | "ERROR"
  | "CANCELED"
  | "UNKNOWN";

export interface AntigravityNativeStepRecord {
  stepIndex: number;
  type: string;
  toolName: string | null;
  status: AntigravityStepState;
  observedStatuses: AntigravityStepState[];
  lineNumbers: number[];
  sourceRefs: string[];
  outputText: string;
  errorText: string;
}

export interface AntigravityStreamStepRecord {
  logicalKey: string;
  conversationId: string | null;
  stepIndex: number;
  stepType: string;
  incarnation: number;
  toolName: string | null;
  paramsFingerprint: string | null;
  state: AntigravityStepState;
  lifecycleState: "complete" | "incomplete" | "conflict";
  terminalStatesObserved: AntigravityStepState[];
  text: string;
  toolInput: unknown;
  toolOutput: string;
  errorText: string;
  durationSeconds: number | null;
  rawLineNumbers: number[];
  sourceRefs: string[];
}

export interface AntigravityDeniedAction {
  action: string;
  command?: string | null;
  reason?: string | null;
  raw: Record<string, unknown>;
}

export interface AntigravityStreamResultTelemetry {
  conversationId: string | null;
  status: string | null;
  response: string;
  deniedActions: AntigravityDeniedAction[];
  usage: Record<string, unknown> | null;
  lineNumber: number;
}

export interface ParseAntigravityOptions {
  explicitSessionId?: string | null;
  invocationId?: string | null;
}

export interface AntigravityParseOutput extends AdapterParseOutput {
  antigravityNativeSteps?: AntigravityNativeStepRecord[];
  antigravityStreamSteps?: AntigravityStreamStepRecord[];
  antigravityResultTelemetry?: AntigravityStreamResultTelemetry | null;
  antigravityDeclaredTools?: string[];
}

interface PendingAntigravityCall {
  kind: "ask_question" | "tool";
  toolName: string;
  args: unknown;
  lineNumber: number;
  timestampIso: string | null;
  questions?: StructuredDecisionQuestion[];
  toolStepDraft?: AdapterDraftToolStep;
}

const ANTIGRAVITY_BRAIN_PATH_RE =
  /(?:^|[/\\])(?:antigravity-)?brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f-]{8,})(?:[/\\]|$)/i;

/** 从 Antigravity 路径提取会话 ID，兼容 /brain/<uuid>/ 与 /antigravity-brain/<uuid>/ 及 Windows 分隔符。 */
export function extractAntigravitySessionIdFromPath(filePath: string): string | null {
  const match = ANTIGRAVITY_BRAIN_PATH_RE.exec(filePath);
  return match ? match[1]! : null;
}

function normalizeAntigravityState(raw: string | null): AntigravityStepState {
  const upper = (raw ?? "").trim().toUpperCase();
  if (upper === "ACTIVE") return "ACTIVE";
  if (upper === "RUNNING" || upper === "IN_PROGRESS" || upper === "PENDING") return "RUNNING";
  if (upper === "DONE" || upper === "COMPLETED" || upper === "SUCCESS") return "DONE";
  if (upper === "ERROR" || upper === "FAILED") return "ERROR";
  if (upper === "CANCELED" || upper === "CANCELLED") return "CANCELED";
  return "UNKNOWN";
}

function isTerminalAntigravityState(state: AntigravityStepState): boolean {
  return state === "DONE" || state === "ERROR" || state === "CANCELED";
}

function stripGenericTimestampsHeader(content: string): string {
  const lines = content.split(/\r?\n/);
  let idx = 0;
  while (
    idx < lines.length &&
    /^(?:Created At|Completed At|Duration|Status|Exit Code):/i.test((lines[idx] ?? "").trim())
  ) {
    idx += 1;
  }
  return lines.slice(idx).join("\n").trim();
}

const USER_REQUEST_OPEN_TAG = "<USER_REQUEST>";
const USER_REQUEST_CLOSE_TAG = "</USER_REQUEST>";
const LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_RE =
  /^<CONTEXT_SUMMARY>([\s\S]*?)<\/CONTEXT_SUMMARY>(?:\r?\n)?(?=<USER_REQUEST>)/u;
const TRAILING_ANTIGRAVITY_SYSTEM_TAGS = [
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
] as const;

function stripTrailingAntigravitySystemBlocks(text: string): string {
  let current = text;
  while (true) {
    const trimmedEnd = current.trimEnd();
    let stripped = false;
    for (const tag of TRAILING_ANTIGRAVITY_SYSTEM_TAGS) {
      const closeTag = `</${tag}>`;
      const openTag = `<${tag}>`;
      if (!trimmedEnd.endsWith(closeTag)) {
        continue;
      }
      const openIndex = trimmedEnd.lastIndexOf(openTag, trimmedEnd.length - closeTag.length);
      if (openIndex < 0) {
        continue;
      }
      current = trimmedEnd.slice(0, openIndex).replace(/\r?\n$/u, "");
      stripped = true;
      break;
    }
    if (!stripped) {
      return current;
    }
  }
}

/**
 * 对齐 cline-kanban/antigravity-native-transcript.ts：
 * 仅锚定开头紧邻 <USER_REQUEST> 的 <CONTEXT_SUMMARY>，从尾部反向剥离系统附注与最外层 </USER_REQUEST>，
 * 避免正文自身提及 </USER_REQUEST> 或 <ADDITIONAL_METADATA> 时提前截断。
 */
export function unwrapAntigravityUserInput(rawContent: string): {
  contextSummary: string | null;
  userRequestBody: string;
} {
  let contextSummary: string | null = null;
  let working = rawContent;

  const summaryMatch = LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_RE.exec(rawContent);
  if (summaryMatch) {
    contextSummary = summaryMatch[1]!.trim();
    working = rawContent.slice(summaryMatch[0].length);
  }

  if (working.startsWith(USER_REQUEST_OPEN_TAG)) {
    const afterOpenTag = working.slice(USER_REQUEST_OPEN_TAG.length).replace(/^\r?\n/u, "");
    const strippedTrailing = stripTrailingAntigravitySystemBlocks(afterOpenTag).trimEnd();
    if (strippedTrailing.endsWith(USER_REQUEST_CLOSE_TAG)) {
      const inner = strippedTrailing
        .slice(0, strippedTrailing.length - USER_REQUEST_CLOSE_TAG.length)
        .replace(/\r?\n$/u, "");
      return { contextSummary, userRequestBody: inner.trim() };
    }
    return { contextSummary, userRequestBody: afterOpenTag.trim() };
  }

  const cleaned = stripTrailingAntigravitySystemBlocks(working).trim();
  return { contextSummary, userRequestBody: cleaned };
}

function parseAntigravityQuestions(args: unknown): StructuredDecisionQuestion[] {
  if (!isRecord(args) || !Array.isArray(args.questions)) {
    return [];
  }
  const out: StructuredDecisionQuestion[] = [];
  for (let i = 0; i < args.questions.length; i += 1) {
    const q = args.questions[i];
    if (!isRecord(q)) {
      continue;
    }
    const questionText = asString(q.question) ?? `Question ${i + 1}`;
    const multiSelect = q.is_multi_select === true || q.multiSelect === true;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === "string") {
          return { label: o, description: null };
        }
        if (isRecord(o)) {
          const label = asString(o.label) ?? asString(o.text) ?? "";
          return label ? { label, description: asString(o.description) } : null;
        }
        return null;
      })
      .filter((x): x is { label: string; description: string | null } => x !== null);

    out.push({
      id: `A${i + 1}`,
      header: `Q${i + 1}`,
      questionText,
      options,
      multiSelect,
      selectedOptionLabels: [],
      freeTextNote: null,
      rawAnswerText: null,
    });
  }
  return out;
}

function applyAntigravityGenericAnswers(
  questions: StructuredDecisionQuestion[],
  genericBody: string,
): boolean {
  const answerByIndex = new Map<number, string>();
  const lines = genericBody.split(/\r?\n/);
  let currentIdx: number | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    if (currentIdx !== null) {
      answerByIndex.set(currentIdx, buffer.join("\n").trim());
    }
    buffer = [];
  };

  for (const line of lines) {
    const m = /^A(\d+)\s*:\s*(.*)$/.exec(line);
    if (m) {
      flush();
      currentIdx = Number.parseInt(m[1]!, 10) - 1;
      buffer.push(m[2]!);
    } else if (currentIdx !== null) {
      buffer.push(line);
    }
  }
  flush();

  const normalizeOpt = (s: string): string => s.replace(/^\(Recommended\)\s*/i, "").trim();
  let anyMatched = false;

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const rawAns = answerByIndex.get(i) ?? (questions.length === 1 ? genericBody.trim() : "");
    if (!rawAns) {
      continue;
    }
    anyMatched = true;
    q.rawAnswerText = rawAns;

    const matchedLabels: string[] = [];
    for (const opt of q.options) {
      if (rawAns === opt.label || normalizeOpt(rawAns) === normalizeOpt(opt.label)) {
        matchedLabels.push(opt.label);
      }
    }

    if (matchedLabels.length > 0) {
      q.selectedOptionLabels = matchedLabels;
    } else if (q.multiSelect) {
      const matched = matchOptionLabelsFromAnswerText(rawAns, q.options, true);
      q.selectedOptionLabels = matched.selectedLabels;
      if (matched.freeTextRemainder) {
        q.freeTextNote = matched.freeTextRemainder;
      }
    } else {
      q.freeTextNote = rawAns;
    }
  }
  return anyMatched;
}

function isAntigravityLineHumanAdvancing(val: Record<string, unknown>): boolean {
  const type = asString(val.type);
  if (type === "USER_INPUT") {
    return true;
  }
  if (type === "PLANNER_RESPONSE") {
    const hasContent = Boolean((asString(val.content) ?? "").trim());
    const hasTools = Array.isArray(val.tool_calls) && val.tool_calls.length > 0;
    return hasContent || hasTools;
  }
  return false;
}

const NON_ANSWER_TOOL_OUTPUT_RE =
  /^(?:Showing lines \d+|Applied \d+ edit|Command exited with code|Exit code:|Wrote \d+ bytes|Error:|Traceback \(most recent call last\))/m;

function looksLikeAntigravityStreamJson(
  parsedLines: ReturnType<typeof parseRawJsonlLines>,
): boolean {
  let streamHits = 0;
  let nativeHits = 0;
  for (const line of parsedLines.slice(0, 60)) {
    const val = line.value;
    if (!val) continue;
    const ev = asString(val.event);
    if (
      (ev === "init" && (isRecord(val.init) || typeof val.conversation_id === "string")) ||
      (ev === "step_update" && isRecord(val.step_update)) ||
      (ev === "result" && isRecord(val.result))
    ) {
      streamHits += 1;
    }
    const type = asString(val.type);
    if (
      (type === "USER_INPUT" ||
        type === "PLANNER_RESPONSE" ||
        type === "GENERIC" ||
        type === "CHECKPOINT" ||
        type === "SYSTEM_MESSAGE") &&
      typeof val.step_index === "number"
    ) {
      nativeHits += 1;
    }
  }
  return streamHits > 0 && streamHits >= nativeHits;
}

function parseDeniedActions(raw: unknown): AntigravityDeniedAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: AntigravityDeniedAction[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      out.push({ action: entry, command: null, reason: null, raw: { action: entry } });
      continue;
    }
    if (isRecord(entry)) {
      const action = asString(entry.action) ?? asString(entry.tool) ?? asString(entry.type) ?? "unknown";
      const command =
        asString(entry.command) ??
        asString(entry.commandLine) ??
        asString(entry.target) ??
        null;
      const reason = asString(entry.reason) ?? asString(entry.message) ?? null;
      out.push({ action, command, reason, raw: entry });
    }
  }
  return out;
}

function fingerprintToolParams(params: unknown): string | null {
  if (params === undefined || params === null) {
    return null;
  }
  try {
    return sha256CanonicalJsonHex(params).slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * 解析 Antigravity headless `stream-json` 输出，落地确定性 step_update 状态机去重。
 */
export function parseAntigravityStreamJsonTranscript(
  jsonlText: string,
  sourceFile = "<memory.stdout>",
  options?: ParseAntigravityOptions,
): AntigravityParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  const lineIndex = buildParsedLineIndex(parsedLines);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];
  const diagnostics: AdapterDiagnostic[] = [];
  const conflicts: SourceConflictRecord[] = [];

  // stream-json 附件常存放在宿主会话 brain/<host-uuid>/scratch/... 下，
  // 因此仅对显式传入的 explicitSessionId 与正文 conversation_id 做冲突比对，不把外层目录 UUID 误认作本流会话 ID。
  let sessionId: string | null = options?.explicitSessionId ?? null;
  let conversationId: string | null = null;
  let cwd: string | null = null;
  let modelId: string | null = null;
  let declaredTools: string[] = [];
  let resultTelemetry: AntigravityStreamResultTelemetry | null = null;

  const invocationBoundary = options?.invocationId ?? sourceFile;

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const ev = asString(val.event) ?? asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.timestamp) ?? asTimestampIso(val.created_at);
    rawLines.push(makeInitialRawLineRecord(line, ev, ts));
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  // step_update 状态机：键为 (effectiveSessionId, conversationId, stepIndex, stepType, incarnation)
  const latestIncarnationByBaseKey = new Map<string, number>();
  const stepByLogicalKey = new Map<string, AntigravityStreamStepRecord>();
  const orderedSteps: AntigravityStreamStepRecord[] = [];

  const recordSessionIdObservation = (observedId: string, lineNumber: number): void => {
    if (!conversationId) {
      conversationId = observedId;
    }
    if (!sessionId) {
      sessionId = observedId;
      return;
    }
    if (sessionId !== observedId) {
      const conflictId = `session-mismatch:${sessionId}:${observedId}`;
      if (!conflicts.some((c) => c.conflictId === conflictId)) {
        conflicts.push({
          conflictId,
          kind: "session_id_mismatch",
          severity: "error",
          resolved: false,
          summary: `Antigravity 会话 ID 冲突：已有 ${sessionId}，stdout L${lineNumber} 观测到 ${observedId}`,
          conversationId: observedId,
          stepIndex: null,
          sources: [
            { sourceKind: "explicit_or_path", state: sessionId, sourceRefs: [sourceFile] },
            { sourceKind: "stdout", state: observedId, sourceRefs: [`stdout:L${lineNumber}`] },
          ],
        });
      }
    }
  };

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) continue;
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const ev = asString(val.event) ?? "";
    const ts = asTimestampIso(val.timestamp) ?? asTimestampIso(val.created_at);

    if (ev === "init") {
      const initObj = isRecord(val.init) ? val.init : null;
      const cid = asString(val.conversation_id) ?? asString(initObj?.conversation_id);
      if (cid) {
        recordSessionIdObservation(cid, line.lineNumber);
      }
      if (initObj) {
        if (!modelId) modelId = asString(initObj.model);
        if (!cwd) cwd = asString(initObj.cwd);
        if (Array.isArray(initObj.tools)) {
          declaredTools = initObj.tools.filter((t): t is string => typeof t === "string");
        }
      }
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "antigravity_stream_init",
        detail: "Antigravity stream-json 会话初始化元数据",
      });
      continue;
    }

    if (ev === "step_update" && isRecord(val.step_update)) {
      const su = val.step_update;
      const cid = asString(su.conversation_id) ?? conversationId;
      if (cid) {
        recordSessionIdObservation(cid, line.lineNumber);
      }
      const stepIndex = typeof su.step_index === "number" ? su.step_index : line.lineNumber - 1;
      const stepType = (asString(su.step_type) ?? "unknown").toLowerCase();
      const state = normalizeAntigravityState(asString(su.state));
      const toolInfo = isRecord(su.tool_info) ? su.tool_info : null;
      const toolName =
        asString(su.tool_name) ??
        asString(toolInfo?.name) ??
        null;
      const params = toolInfo?.parameters ?? toolInfo?.args ?? su.parameters ?? null;
      const paramsFp = fingerprintToolParams(params);
      const output =
        asString(toolInfo?.output) ??
        asString(su.output) ??
        "";
      const errText =
        asString(toolInfo?.error) ??
        asString(su.error) ??
        "";
      const textDelta = asString(su.text_delta);
      const snapshotText = asString(su.text) ?? asString(su.content);
      const durationSec = typeof su.duration_seconds === "number" ? su.duration_seconds : null;

      const sessionBoundary = sessionId ?? cid ?? `inv:${invocationBoundary}`;
      const convBoundary = cid ?? `inv:${invocationBoundary}`;
      const baseKey = `${sessionBoundary}|${convBoundary}|${stepIndex}|${stepType}`;
      let incarnation = latestIncarnationByBaseKey.get(baseKey) ?? 0;
      let logicalKey = `${baseKey}#${incarnation}`;
      let existing = stepByLogicalKey.get(logicalKey);

      // 校验同键 tool_name 与参数指纹兼容性：若发生不兼容重用则分配新 incarnation 并记录冲突
      if (existing && stepType === "tool") {
        const nameConflict =
          existing.toolName !== null &&
          toolName !== null &&
          existing.toolName !== toolName;
        const paramsConflict =
          existing.paramsFingerprint !== null &&
          paramsFp !== null &&
          existing.paramsFingerprint !== paramsFp;
        if (nameConflict || paramsConflict) {
          incarnation += 1;
          latestIncarnationByBaseKey.set(baseKey, incarnation);
          logicalKey = `${baseKey}#${incarnation}`;
          const prevToolName = existing.toolName;
          existing = undefined;
          conflicts.push({
            conflictId: `step-key-reuse:${baseKey}:${incarnation}`,
            kind: "step_key_reuse",
            severity: "error",
            resolved: false,
            summary: `step_index=${stepIndex} 被不兼容工具调用重用（${prevToolName ?? "?"} -> ${toolName ?? "?"}）`,
            conversationId: cid ?? null,
            stepIndex,
            sources: [
              {
                sourceKind: "stdout",
                state: `${prevToolName ?? "unknown"} -> ${toolName ?? "unknown"}`,
                sourceRefs: [`stdout:L${line.lineNumber}`],
              },
            ],
          });
        }
      }

      const sourceRef = `stdout:L${line.lineNumber}`;
      if (!existing) {
        existing = {
          logicalKey,
          conversationId: cid ?? null,
          stepIndex,
          stepType,
          incarnation,
          toolName,
          paramsFingerprint: paramsFp,
          state,
          lifecycleState: isTerminalAntigravityState(state) ? "complete" : "incomplete",
          terminalStatesObserved: isTerminalAntigravityState(state) ? [state] : [],
          text: "",
          toolInput: params,
          toolOutput: "",
          errorText: "",
          durationSeconds: durationSec,
          rawLineNumbers: [],
          sourceRefs: [],
        };
        stepByLogicalKey.set(logicalKey, existing);
        latestIncarnationByBaseKey.set(baseKey, incarnation);
        orderedSteps.push(existing);
      }

      existing.rawLineNumbers.push(line.lineNumber);
      existing.sourceRefs.push(sourceRef);
      if (!existing.toolName && toolName) {
        existing.toolName = toolName;
      }
      if (!existing.paramsFingerprint && paramsFp) {
        existing.paramsFingerprint = paramsFp;
        existing.toolInput = params;
      }
      if (output) {
        existing.toolOutput = output;
      }
      if (errText) {
        existing.errorText = existing.errorText ? `${existing.errorText}\n${errText}` : errText;
      }
      if (durationSec !== null) {
        existing.durationSeconds = durationSec;
      }

      // 文本聚合：明确声明 text_delta 按序追加；完整快照 text/content 取最后有效快照
      if (textDelta !== null) {
        existing.text += textDelta;
      } else if (snapshotText !== null && snapshotText.length > 0) {
        existing.text = snapshotText;
      }

      // 状态转换规则：
      // 1) 同键重复 ACTIVE 折叠；
      // 2) 终态优先于迟到 ACTIVE；
      // 3) 相同终态重放幂等追加 evidence span；
      // 4) 不兼容终态并存（如 DONE + ERROR）生成显式冲突。
      if (isTerminalAntigravityState(state)) {
        if (!existing.terminalStatesObserved.includes(state)) {
          existing.terminalStatesObserved.push(state);
        }
        if (existing.terminalStatesObserved.length === 1) {
          existing.state = state;
          existing.lifecycleState = "complete";
        } else {
          existing.lifecycleState = "conflict";
          const conflictId = `step-terminal-conflict:${logicalKey}`;
          const statesJoined = existing.terminalStatesObserved.join(" vs ");
          const existingConflict = conflicts.find((c) => c.conflictId === conflictId);
          if (!existingConflict) {
            conflicts.push({
              conflictId,
              kind: "incompatible_step_terminals",
              severity: "error",
              resolved: false,
              summary: `step_index=${stepIndex} (${stepType}) 在同一 stdout 流中出现不兼容终态：${statesJoined}`,
              conversationId: cid ?? null,
              stepIndex,
              sources: existing.terminalStatesObserved.map((st) => ({
                sourceKind: "stdout",
                state: st,
                sourceRefs: [...existing!.sourceRefs],
              })),
            });
          }
        }
      } else if (!isTerminalAntigravityState(existing.state)) {
        existing.state = state;
      }

      if (ANTIGRAVITY_STREAM_KNOWN_STEP_TYPES.has(stepType)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "antigravity_stream_step_update",
          upstreamValue: `${stepType}:${state.toLowerCase()}`,
          detail: `Antigravity stream-json step_update（step=${stepIndex}, type=${stepType}, state=${state}）`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          stepType,
          `未在 Antigravity stream-json 已知白名单中的 step_type (${stepType})`,
        );
      }
      continue;
    }

    if (ev === "result" && isRecord(val.result)) {
      const resObj = val.result;
      const cid = asString(resObj.conversation_id) ?? asString(val.conversation_id) ?? conversationId;
      if (cid) {
        recordSessionIdObservation(cid, line.lineNumber);
      }
      const status = asString(resObj.status);
      const response = asString(resObj.response) ?? "";
      const deniedActions = parseDeniedActions(resObj.denied_actions);
      const usage = isRecord(resObj.usage) ? resObj.usage : null;
      resultTelemetry = {
        conversationId: cid ?? null,
        status,
        response,
        deniedActions,
        usage,
        lineNumber: line.lineNumber,
      };

      if (deniedActions.length > 0) {
        diagnostics.push({
          code: "capability_denial",
          subcode: "denied_actions_recorded",
          severity: "warning",
          message: `Antigravity result 记录了 ${deniedActions.length} 项被拒动作（${deniedActions.map((d) => d.action).join(", ")}）`,
          lineNumbers: [line.lineNumber],
          details: { deniedActions },
        });
      }

      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "antigravity_stream_result",
        detail: `Antigravity stream-json 终态汇总 (${status ?? "unknown"})`,
      });
      continue;
    }

    markRawLineUnrecognized(
      rawRec,
      ev || "unknown",
      `Antigravity stream-json 未映射事件 (${ev || "unknown"})`,
    );
  }

  // 将状态机结算后的唯一逻辑步骤投影为规范化 DraftItems
  let lastAssistantText = "";
  for (const step of orderedSteps) {
    const firstLineNo = step.rawLineNumbers[0] ?? 1;
    const firstRaw = rawLineByNo.get(firstLineNo);
    const ts = firstRaw?.timestampIso ?? null;
    const locator = `step-${step.stepIndex}${step.incarnation > 0 ? `#inc-${step.incarnation}` : ""}`;

    if (step.lifecycleState === "incomplete") {
      diagnostics.push({
        code: "incomplete_step",
        subcode: `${step.stepType}_unclosed`,
        severity: "warning",
        message: `Antigravity stream-json 步骤 step_index=${step.stepIndex} (${step.stepType}) 处于未闭合 ${step.state} 状态`,
        lineNumbers: [...step.rawLineNumbers],
      });
    }

    if (step.stepType === "user_input") {
      const body = step.text.trim();
      if (body) {
        const unwrapped = unwrapAntigravityUserInput(body);
        const split = splitKanbanWorkspacePreamble(unwrapped.userRequestBody);
        if (split.taskBody.trim()) {
          draftItems.push({
            kind: "user_prompt",
            timestampIso: ts,
            text: split.taskBody.trim(),
            rawTextBeforeUnwrap: split.preamble ? unwrapped.userRequestBody : undefined,
            promptSource: "antigravity_stream_user_input",
            sourceSpan: spanFromLines(lineIndex, step.rawLineNumbers, locator),
            rawLineNumbers: [...step.rawLineNumbers],
          });
        }
      }
      continue;
    }

    if (step.stepType === "tool") {
      const toolName = step.toolName ?? "unknown_tool";
      const hasError =
        step.state === "ERROR" ||
        step.state === "CANCELED" ||
        step.lifecycleState !== "complete" ||
        Boolean(step.errorText.trim());
      const outputParts: string[] = [];
      if (step.toolOutput) outputParts.push(step.toolOutput);
      if (step.errorText) outputParts.push(`[error] ${step.errorText}`);
      if (step.lifecycleState === "incomplete") {
        outputParts.push(`[incomplete: last observed state=${step.state}]`);
      } else if (step.lifecycleState === "conflict") {
        outputParts.push(`[conflict: terminals=${step.terminalStatesObserved.join(", ")}]`);
      }

      const lastLineNo = step.rawLineNumbers[step.rawLineNumbers.length - 1] ?? firstLineNo;
      draftItems.push({
        kind: "tool_step",
        timestampIso: ts,
        toolCallId: locator,
        toolName,
        toolKind: classifyToolKind(toolName),
        targetSummary: summarizeToolTarget(toolName, step.toolInput ?? {}),
        touchedFiles: extractTouchedFilesFromArgs(step.toolInput ?? {}),
        inputText: stringifyCompact(step.toolInput ?? {}),
        outputText: outputParts.join("\n"),
        hasError,
        resultLineNumber: step.lifecycleState === "complete" ? lastLineNo : null,
        sourceSpan: spanFromLines(lineIndex, step.rawLineNumbers, locator),
        rawLineNumbers: [...step.rawLineNumbers],
      });
      continue;
    }

    if (step.stepType === "agent_response") {
      const body = step.text.trim();
      if (body) {
        lastAssistantText = body;
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: body,
          nativePhase: null,
          accompaniedToolNames: [],
          precedesDecisionTool: false,
          sourceSpan: spanFromLines(lineIndex, step.rawLineNumbers, locator),
          rawLineNumbers: [...step.rawLineNumbers],
        });
      }
    }
  }

  // 若 result 携带最终 response 且未被最后一条 agent_response 完整涵盖，则补充为 turn final assistant_message
  if (resultTelemetry && resultTelemetry.response.trim()) {
    const trimmedResp = resultTelemetry.response.trim();
    if (trimmedResp !== lastAssistantText.trim()) {
      const rawResLine = rawLineByNo.get(resultTelemetry.lineNumber);
      draftItems.push({
        kind: "assistant_message",
        timestampIso: rawResLine?.timestampIso ?? null,
        text: trimmedResp,
        nativePhase: "final_answer",
        accompaniedToolNames: [],
        precedesDecisionTool: false,
        sourceSpan: spanFromLines(lineIndex, [resultTelemetry.lineNumber], "stream-result"),
        rawLineNumbers: [resultTelemetry.lineNumber],
      });
    }
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "antigravity",
    dialect: "antigravity.stream-json.v1",
    sessionId,
    cwd,
    gitBranch: null,
    modelId,
    sourceFile,
    knownStructuralGaps: [
      "Antigravity stream-json 仅包含流式事件与工具摘要；完整入参/输出与用户正文建议通过 fuseAntigravitySources 与 native transcript 融合",
    ],
    diagnostics,
    unresolvedSourceConflicts: conflicts,
    rawLines,
    draftItems,
    antigravityStreamSteps: orderedSteps,
    antigravityResultTelemetry: resultTelemetry,
    antigravityDeclaredTools: declaredTools,
  };
}

export function parseAntigravityTranscript(
  jsonlText: string,
  sourceFile = "<memory.jsonl>",
  options?: ParseAntigravityOptions,
): AntigravityParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  if (looksLikeAntigravityStreamJson(parsedLines)) {
    return parseAntigravityStreamJsonTranscript(jsonlText, sourceFile, options);
  }

  const lineIndex = buildParsedLineIndex(parsedLines);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];
  const diagnostics: AdapterDiagnostic[] = [];
  const conflicts: SourceConflictRecord[] = [];

  const pathSessionId = extractAntigravitySessionIdFromPath(sourceFile);
  let sessionId: string | null = options?.explicitSessionId ?? pathSessionId;
  if (
    options?.explicitSessionId &&
    pathSessionId &&
    options.explicitSessionId !== pathSessionId
  ) {
    conflicts.push({
      conflictId: `native-session-mismatch:${options.explicitSessionId}:${pathSessionId}`,
      kind: "session_id_mismatch",
      severity: "error",
      resolved: false,
      summary: `显式传入 sessionId (${options.explicitSessionId}) 与 native 路径会话 ID (${pathSessionId}) 不一致`,
      conversationId: options.explicitSessionId,
      stepIndex: null,
      sources: [
        { sourceKind: "explicit_session_id", state: options.explicitSessionId, sourceRefs: [sourceFile] },
        { sourceKind: "native_path", state: pathSessionId, sourceRefs: [sourceFile] },
      ],
    });
  }

  let cwd: string | null = null;
  let modelId: string | null = null;

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.created_at) ?? asTimestampIso(val.timestamp);
    rawLines.push(makeInitialRawLineRecord(line, type, ts));
    if (!modelId && type === "PLANNER_RESPONSE") {
      modelId = asString(val.model);
    }
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  const pendingQueue: PendingAntigravityCall[] = [];
  const nativeStepsByIndex = new Map<number, AntigravityNativeStepRecord>();

  const recordNativeStep = (
    stepIndex: number,
    type: string,
    status: AntigravityStepState,
    lineNumber: number,
    toolName: string | null,
    outputText: string,
    errorText: string,
  ): void => {
    const ref = `native:L${lineNumber}`;
    const existing = nativeStepsByIndex.get(stepIndex);
    if (!existing) {
      nativeStepsByIndex.set(stepIndex, {
        stepIndex,
        type,
        toolName,
        status,
        observedStatuses: [status],
        lineNumbers: [lineNumber],
        sourceRefs: [ref],
        outputText,
        errorText,
      });
      return;
    }
    existing.lineNumbers.push(lineNumber);
    existing.sourceRefs.push(ref);
    if (!existing.observedStatuses.includes(status)) {
      existing.observedStatuses.push(status);
    }
    if (!existing.toolName && toolName) {
      existing.toolName = toolName;
    }
    if (outputText) {
      existing.outputText = outputText;
    }
    if (errorText) {
      existing.errorText = existing.errorText ? `${existing.errorText}\n${errorText}` : errorText;
    }
    // 终态优先于 RUNNING
    if (isTerminalAntigravityState(status) || !isTerminalAntigravityState(existing.status)) {
      existing.status = status;
    }
  };

  const hasLaterHumanAdvancing = (afterLineNumber: number): boolean => {
    for (const l of parsedLines) {
      if (l.lineNumber > afterLineNumber && l.value && isAntigravityLineHumanAdvancing(l.value)) {
        return true;
      }
    }
    return false;
  };

  const flushStalePendingQueue = (): void => {
    while (pendingQueue.length > 0) {
      const stale = pendingQueue.shift()!;
      if (stale.kind === "ask_question") {
        draftItems.push({
          kind: "structured_user_decision",
          timestampIso: stale.timestampIso,
          decisionToolName: "ask_question",
          toolCallId: `line-${stale.lineNumber}#ask_question`,
          questions: stale.questions ?? [],
          resolutionState: "abandoned_without_recorded_tool_result",
          followupPromptExcerpt: null,
          sourceSpan: spanFromLines(lineIndex, [stale.lineNumber], `line-${stale.lineNumber}`),
          rawLineNumbers: [stale.lineNumber],
        });
      }
    }
  };

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      continue;
    }
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.created_at) ?? asTimestampIso(val.timestamp);
    const stepIndex = typeof val.step_index === "number" ? val.step_index : line.lineNumber - 1;
    const locator = `step-${stepIndex}`;

    if (type === "USER_INPUT") {
      flushStalePendingQueue();
      const content = asString(val.content) ?? "";
      const { contextSummary, userRequestBody } = unwrapAntigravityUserInput(content);

      if (contextSummary) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "antigravity_compaction_context_summary",
          detail: "Compaction 恢复注入的 <CONTEXT_SUMMARY> 上下文摘要",
        });
        draftItems.push({
          kind: "system_event",
          timestampIso: ts,
          systemKind: "context_summary",
          summary: "Compaction 恢复注入的 <CONTEXT_SUMMARY> 上下文摘要",
          text: contextSummary,
          dispositionReason: "antigravity_compaction_context_summary",
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${locator}#summary`),
          rawLineNumbers: [line.lineNumber],
        });
      }

      if (!cwd) {
        const wsMatch = /工作区[：:]\s*`?(\/[^\s`；;，,]+)`?/.exec(userRequestBody);
        if (wsMatch) {
          cwd = wsMatch[1]!;
        }
      }

      const unwrapped = splitKanbanWorkspacePreamble(userRequestBody);
      if (unwrapped.preamble) {
        draftItems.push({
          kind: "system_event",
          timestampIso: ts,
          systemKind: "kanban_workspace_preamble",
          summary: "Kanban Task Workspace 工作区注入指引（已与真实 # Task 正文拆分）",
          text: unwrapped.preamble,
          dispositionReason: "kanban_workspace_preamble_unwrapped",
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${locator}#preamble`),
          rawLineNumbers: [line.lineNumber],
        });
      }

      if (unwrapped.taskBody.trim()) {
        draftItems.push({
          kind: "user_prompt",
          timestampIso: ts,
          text: unwrapped.taskBody.trim(),
          rawTextBeforeUnwrap: unwrapped.preamble ? userRequestBody : undefined,
          promptSource: asString(val.source) ?? "USER_EXPLICIT",
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
      } else {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "antigravity_empty_user_input",
          detail: "Antigravity USER_INPUT 无有效任务正文",
        });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      flushStalePendingQueue();
      const thinking = asString(val.thinking) ?? "";
      const content = (asString(val.content) ?? "").trim();
      const rawToolCalls = Array.isArray(val.tool_calls) ? val.tool_calls : [];

      const toolNames: string[] = [];
      for (const tc of rawToolCalls) {
        if (isRecord(tc) && typeof tc.name === "string") {
          toolNames.push(tc.name);
        }
      }

      if (thinking.trim()) {
        draftItems.push({
          kind: "reasoning_block",
          timestampIso: ts,
          summary: summarizeReasoningText(thinking),
          text: thinking,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${locator}#thinking`),
          rawLineNumbers: [line.lineNumber],
        });
      }

      if (content) {
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: content,
          nativePhase: null,
          accompaniedToolNames: toolNames,
          precedesDecisionTool: toolNames.some((n) => isDecisionToolName(n)),
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
      }

      for (let tIdx = 0; tIdx < rawToolCalls.length; tIdx += 1) {
        const tc = rawToolCalls[tIdx];
        if (!isRecord(tc)) {
          continue;
        }
        const toolName = asString(tc.name) ?? "unknown_tool";
        const args = tc.args ?? tc.arguments ?? {};
        if (toolName === "ask_question") {
          pendingQueue.push({
            kind: "ask_question",
            toolName,
            args,
            lineNumber: line.lineNumber,
            timestampIso: ts,
            questions: parseAntigravityQuestions(args),
          });
        } else {
          const step: AdapterDraftToolStep = {
            kind: "tool_step",
            timestampIso: ts,
            toolCallId: `${locator}#call-${tIdx}`,
            toolName,
            toolKind: classifyToolKind(toolName),
            targetSummary: summarizeToolTarget(toolName, args),
            touchedFiles: extractTouchedFilesFromArgs(args),
            inputText: stringifyCompact(args),
            outputText: "",
            hasError: false,
            resultLineNumber: null,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${locator}#call-${tIdx}`),
            rawLineNumbers: [line.lineNumber],
          };
          draftItems.push(step);
          pendingQueue.push({
            kind: "tool",
            toolName,
            args,
            lineNumber: line.lineNumber,
            timestampIso: ts,
            toolStepDraft: step,
          });
        }
      }
      if (!thinking.trim() && !content && rawToolCalls.length === 0) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "antigravity_empty_planner_response",
          detail: "Antigravity 空 PLANNER_RESPONSE 记录",
        });
      }
      continue;
    }

    if (type === "GENERIC") {
      const rawStatus = (asString(val.status) ?? "").toUpperCase();
      const normStatus = normalizeAntigravityState(rawStatus);
      const rawContent = asString(val.content) ?? "";
      const errorText = asString(val.error) ?? "";
      const body = stripGenericTimestampsHeader(rawContent);

      if (rawStatus === "RUNNING" || rawStatus === "IN_PROGRESS" || rawStatus === "PENDING") {
        // 保留 native step 状态以供双源融合检出 DONE vs RUNNING，同时不消耗待配对工具队首
        recordNativeStep(
          stepIndex,
          "GENERIC",
          "RUNNING",
          line.lineNumber,
          pendingQueue[0]?.toolName ?? null,
          body || rawContent,
          errorText,
        );
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "antigravity_generic_non_terminal",
          upstreamValue: rawStatus,
          detail: `Antigravity 非终态 GENERIC 进度记录 (${rawStatus})，不消耗工具配对队列`,
        });
        continue;
      }

      const pending = pendingQueue.shift();
      recordNativeStep(
        stepIndex,
        "GENERIC",
        normStatus,
        line.lineNumber,
        pending?.toolName ?? null,
        body || rawContent,
        errorText,
      );

      if (pending && pending.kind === "ask_question") {
        const questions = pending.questions ?? [];
        const spanLines = [pending.lineNumber, line.lineNumber];
        const isGenericError =
          rawStatus === "ERROR" || rawStatus === "FAILED" || Boolean(errorText.trim());
        const hasStructuredPrefix = /^A\d+\s*:/m.test(body);
        const rejectionPattern =
          /^\s*(?:error\s*:\s*)?(?:the\s+)?user\s+(?:cancelled|canceled|rejected|declined|dismissed)\b/i;
        const isCancelledOrRejected =
          rawStatus === "CANCELLED" ||
          rawStatus === "CANCELED" ||
          (isGenericError &&
            /\buser\s+(?:cancelled|canceled|rejected|declined|dismissed)\b/i.test(
              `${body}\n${errorText}`,
            )) ||
          (!hasStructuredPrefix && body.trim().length <= 240 && rejectionPattern.test(body));
        const looksLikeNonAnswerOutput =
          !body.trim() ||
          (questions.length > 1 && !hasStructuredPrefix) ||
          (!hasStructuredPrefix && NON_ANSWER_TOOL_OUTPUT_RE.test(body));

        let resolutionState: StructuredDecisionResolutionState;
        if (isCancelledOrRejected) {
          resolutionState = "user_rejected_without_answering";
        } else if (isGenericError || looksLikeNonAnswerOutput) {
          resolutionState = hasLaterHumanAdvancing(line.lineNumber)
            ? "abandoned_without_recorded_tool_result"
            : "pending_or_no_answer_recorded";
        } else {
          const matched = applyAntigravityGenericAnswers(questions, body);
          resolutionState = matched
            ? "answered"
            : hasLaterHumanAdvancing(line.lineNumber)
              ? "abandoned_without_recorded_tool_result"
              : "pending_or_no_answer_recorded";
        }

        draftItems.push({
          kind: "structured_user_decision",
          timestampIso: ts ?? pending.timestampIso,
          decisionToolName: "ask_question",
          toolCallId: `step-${stepIndex}`,
          questions,
          resolutionState,
          followupPromptExcerpt: null,
          sourceSpan: spanFromLines(lineIndex, spanLines, `${locator}#ask_question`),
          rawLineNumbers: spanLines,
        });
        continue;
      }

      if (pending && pending.toolStepDraft) {
        const combinedOutput = [body || rawContent, errorText ? `[error] ${errorText}` : ""]
          .filter(Boolean)
          .join("\n");
        pending.toolStepDraft.outputText = combinedOutput;
        pending.toolStepDraft.resultLineNumber = line.lineNumber;
        pending.toolStepDraft.hasError =
          rawStatus === "ERROR" ||
          rawStatus === "FAILED" ||
          rawStatus === "CANCELED" ||
          rawStatus === "CANCELLED" ||
          Boolean(errorText.trim()) ||
          (pending.toolStepDraft.toolKind === "command" &&
            /Command exited with code [1-9]|^Error:/m.test(body));
        pending.toolStepDraft.rawLineNumbers.push(line.lineNumber);
        pending.toolStepDraft.sourceSpan = spanFromLines(
          lineIndex,
          pending.toolStepDraft.rawLineNumbers,
          pending.toolStepDraft.toolCallId ?? locator,
        );
        continue;
      }

      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "antigravity_unpaired_generic_step",
        detail: "未配对到前置 tool_call 的 GENERIC 记录",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "unpaired_generic",
        summary: (body || errorText).replace(/\s+/g, " ").slice(0, 96) || "GENERIC 输出",
        text: [body || rawContent, errorText ? `[error] ${errorText}` : ""]
          .filter(Boolean)
          .join("\n"),
        dispositionReason: "antigravity_unpaired_generic_step",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (type === "CHECKPOINT" || type === "SYSTEM_MESSAGE" || type === "ERROR_MESSAGE") {
      const text = asString(val.content) ?? asString(val.error) ?? rawRec.rawPreview;
      const reasonCode =
        type === "CHECKPOINT"
          ? "antigravity_checkpoint"
          : type === "ERROR_MESSAGE"
            ? "antigravity_error_message"
            : "antigravity_system_message";
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode,
        detail:
          type === "CHECKPOINT"
            ? "Antigravity 会话压缩检查点（Compaction Checkpoint）"
            : type === "ERROR_MESSAGE"
              ? "Antigravity API/运行时错误事件"
              : "Antigravity 系统注入通知消息",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: type.toLowerCase(),
        summary: `${type}: ${text.replace(/\s+/g, " ").slice(0, 84)}`,
        text,
        dispositionReason: reasonCode,
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    markRawLineUnrecognized(
      rawRec,
      type,
      `未识别的 Antigravity native 记录类型 (${type})`,
    );
  }

  for (const pending of pendingQueue) {
    if (pending.kind !== "ask_question") {
      continue;
    }
    draftItems.push({
      kind: "structured_user_decision",
      timestampIso: pending.timestampIso,
      decisionToolName: "ask_question",
      toolCallId: `line-${pending.lineNumber}#ask_question`,
      questions: pending.questions ?? [],
      resolutionState: hasLaterHumanAdvancing(pending.lineNumber)
        ? "abandoned_without_recorded_tool_result"
        : "pending_or_no_answer_recorded",
      followupPromptExcerpt: null,
      sourceSpan: spanFromLines(lineIndex, [pending.lineNumber], `line-${pending.lineNumber}`),
      rawLineNumbers: [pending.lineNumber],
    });
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  const nativeSteps = [...nativeStepsByIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  const dialect: TranscriptDialect = "antigravity.native.v1";

  return {
    harness: "antigravity",
    dialect,
    sessionId,
    cwd,
    gitBranch: null,
    modelId,
    sourceFile,
    knownStructuralGaps: [
      "Antigravity CLI 当前未单独结构化落盘计划审批或普通工具拒绝事件（ask_question 已一等公民支持）",
    ],
    diagnostics,
    unresolvedSourceConflicts: conflicts,
    rawLines,
    draftItems,
    antigravityNativeSteps: nativeSteps,
  };
}
