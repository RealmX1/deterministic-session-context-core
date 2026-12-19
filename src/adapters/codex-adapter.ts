/**
 * Codex 双协议纯函数适配器（零 node:* 依赖）：
 *  1. `codex.rollout.v2`：兼容新旧 rollout 格式，优先 event_msg:user_message 与原生 phase 标记，
 *     一等解析 event_msg.item_completed(CommandExecution / AgentMessage) 与数组 custom_tool_call_output，
 *     忠实向上传播嵌套非零退出码。
 *  2. `codex.exec-json.v1`：支持 `codex exec --json` 事件流（thread.started / turn.* / item.started|completed / error）。
 */

import { sha256Digest } from "../core/crypto-and-canonical-json.ts";
import {
  isRealUserPrompt,
  normalizePromptExactCaseForEnvelopeDedup,
  parseProgrammaticPromptInjectionProvenanceBlock,
} from "../core/redaction-and-noise.ts";
import type {
  AdapterDiagnostic,
  ExecutionRecord,
  ExecutionStatus,
  RawJsonlLineRecord,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
  TranscriptDialect,
  UserPromptAsyncQuestionReply,
} from "../core/schema.ts";
import {
  CODEX_EXEC_KNOWN_ITEM_TYPES,
  CODEX_KNOWN_EVENT_METADATA_TYPES,
  CODEX_KNOWN_RESPONSE_ITEM_META_TYPES,
} from "./known-record-types.ts";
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

const CODEX_KNOWN_STRUCTURAL_GAPS: readonly string[] = [
  "Codex rollout 不落盘 plan 接受/拒绝事件，因此无法产出 plan_acceptance / plan_rejection 信号",
  "Codex 命令与补丁审批拒绝不落盘，因此无法产出 tool_use_rejection 信号",
];

function safeParseJsonValue(raw: unknown): unknown | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "object") {
    return raw;
  }
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> | null {
  const parsed = safeParseJsonValue(raw);
  return isRecord(parsed) ? parsed : null;
}

function normalizeCommandText(rawCmd: unknown): string {
  if (typeof rawCmd === "string") {
    return rawCmd;
  }
  if (Array.isArray(rawCmd)) {
    return rawCmd
      .map((part) => (typeof part === "string" ? part : String(part ?? "")))
      .filter((s) => s.length > 0)
      .join(" ");
  }
  return "";
}

function mapCodexExecutionStatus(
  rawStatus: string | null,
  exitCode: number | null,
): ExecutionStatus {
  const s = (rawStatus ?? "").trim().toLowerCase();
  if (s === "cancelled" || s === "canceled") {
    return "cancelled";
  }
  if (s === "in_progress" || s === "running" || s === "started") {
    return "running";
  }
  if (s === "failed" || s === "error" || s === "rejected") {
    return "failed";
  }
  if (exitCode !== null) {
    return exitCode === 0 ? "passed" : "failed";
  }
  if (s === "completed" || s === "passed" || s === "succeeded") {
    // 仅有外层 completed 但未观察到具体 exitCode 时不得臆断成功，标记 unknown
    return "unknown";
  }
  return "unknown";
}

function isRealCodexUserText(text: string): boolean {
  const declared = parseProgrammaticPromptInjectionProvenanceBlock(text);
  const body = declared ? declared.body : text;
  if (!isRealUserPrompt(body)) {
    return false;
  }
  const trimmed = body.trimStart();
  if (
    trimmed.startsWith("# AGENTS.md instructions") ||
    trimmed.startsWith("<environment_context>") ||
    trimmed.startsWith("<user_instructions>") ||
    trimmed.startsWith("<permissions instructions>") ||
    trimmed.startsWith("<collaboration_mode>") ||
    trimmed.startsWith("<app-context>")
  ) {
    return false;
  }
  return true;
}

/** `response_item` 用户消息里去掉环境注入块之后的正文；一块真实正文都没有时为 null。 */
function readCodexResponseItemRealUserText(payload: Record<string, unknown>): string | null {
  const content = Array.isArray(payload.content) ? payload.content : [];
  const realBlocks = content
    .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
    .filter((t) => Boolean(t) && isRealCodexUserText(t))
    .map((t) => t.trim());
  return realBlocks.length > 0 ? realBlocks.join("\n\n") : null;
}

/** 用户写 `$技能名` 后，Codex 另起一条用户消息放技能正文：整条就是一个 `<skill>…</skill>` 块。 */
function isCodexSkillExpansionText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("<skill>") && trimmed.endsWith("</skill>");
}

const CODEX_ASYNC_QUESTION_REPLY_PATTERN =
  /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/u;

/** 异步提问工具的名字；作答包装指向的那次工具调用必须是它，才算找到了原提问。 */
const CODEX_ASYNC_QUESTION_TOOL_NAME = "request_user_input_async";

/**
 * 原提问里一道题的题面可能落在的字段。真实转录（Codex 0.171–0.179）里题面只在 `title`；
 * `question` / `prompt` 是同步提问工具 `request_user_input` 用过的写法，一并认。
 */
const CODEX_ASKED_QUESTION_TEXT_FIELDS = ["title", "question", "prompt"] as const;

/** 作答包装指向的那道题在原提问里的样子；`null` 表示这份转录里没有能对上的提问。 */
type CodexAskedAsyncQuestionLookup = (
  toolCallId: string,
  questionIndex: number,
  repliedQuestionText: string,
) => { offeredOptionLabels: string[] | null } | null;

/**
 * 核对作答包装指向的原提问：那次调用必须是异步提问工具、题号上确有一道题、
 * 而且包装里写的题面与原提问的题面一致。任何一项对不上都返回 null——
 * 包装是一条用户消息，里面的题面和调用 ID 可以随便写，不核对就会让别的话冒充成对某个提问的作答。
 *
 * 题面的比较判据：真实转录里包装的 `question` 是原提问 `title` 的原样照抄（本机 15 条作答全部逐字相等），
 * 所以只做与去重相同的归一化（换行统一、去首尾空白），区分大小写，不折叠中间的空白。
 */
function lookUpCodexAskedAsyncQuestion(
  asked: { toolName: string; argsObj: Record<string, unknown> | null } | undefined,
  questionIndex: number,
  repliedQuestionText: string,
): { offeredOptionLabels: string[] | null } | null {
  if (!asked || asked.toolName !== CODEX_ASYNC_QUESTION_TOOL_NAME || !Array.isArray(asked.argsObj?.questions)) {
    return null;
  }
  const question: unknown = asked.argsObj.questions[questionIndex];
  if (!isRecord(question)) {
    return null;
  }
  const repliedKey = normalizePromptExactCaseForEnvelopeDedup(repliedQuestionText);
  const questionTextMatches = CODEX_ASKED_QUESTION_TEXT_FIELDS.some((field) => {
    const askedText = question[field];
    return (
      typeof askedText === "string" &&
      askedText.trim() !== "" &&
      normalizePromptExactCaseForEnvelopeDedup(askedText) === repliedKey
    );
  });
  if (!questionTextMatches) {
    return null;
  }
  if (!Array.isArray(question.options)) {
    // 没给选项的自由输入题：提问找到了，只是没有选项可列。
    return { offeredOptionLabels: null };
  }
  return {
    offeredOptionLabels: question.options
      .map((option) =>
        typeof option === "string"
          ? option
          : isRecord(option)
            ? (asString(option.label) ?? asString(option.title) ?? "")
            : "",
      )
      .filter(Boolean),
  };
}

/**
 * `request_user_input_async` 的作答不走工具结果，而是一条用户消息：包装里是一个 JSON 数组，
 * 每项有 `question`、`answer` 和 `questionItemId`（JSON 字符串 `[工具名, call_id, 第几题]`）。
 * 形状对不上时返回 null，调用方按普通用户消息处理。
 * 每道题另经 `lookUpAskedQuestion` 核对原提问，结果记在 `askedQuestionFound` 上。
 */
function parseCodexAsyncQuestionReplyText(
  text: string,
  lookUpAskedQuestion: CodexAskedAsyncQuestionLookup,
): UserPromptAsyncQuestionReply[] | null {
  const match = CODEX_ASYNC_QUESTION_REPLY_PATTERN.exec(text.trim());
  if (!match) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1] ?? "");
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const replies: UserPromptAsyncQuestionReply[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.answer !== "string" || typeof entry.question !== "string") {
      return null;
    }
    let toolCallId: string | null = null;
    let questionIndex: number | null = null;
    if (typeof entry.questionItemId === "string") {
      try {
        const itemId: unknown = JSON.parse(entry.questionItemId);
        if (Array.isArray(itemId)) {
          toolCallId = typeof itemId[1] === "string" ? itemId[1] : null;
          questionIndex = typeof itemId[2] === "number" && Number.isInteger(itemId[2]) ? itemId[2] : null;
        }
      } catch {
        // 题目定位读不出来时只是找不到原提问，作答本身照收。
      }
    }
    const askedQuestion =
      toolCallId !== null && questionIndex !== null
        ? lookUpAskedQuestion(toolCallId, questionIndex, entry.question)
        : null;
    replies.push({
      toolCallId,
      questionIndex,
      questionText: entry.question,
      answerText: entry.answer,
      offeredOptionLabels: askedQuestion?.offeredOptionLabels ?? null,
      askedQuestionFound: askedQuestion !== null,
    });
  }
  return replies;
}

function parseCodexQuestions(argsObj: Record<string, unknown> | null): StructuredDecisionQuestion[] {
  if (!argsObj || !Array.isArray(argsObj.questions)) {
    return [];
  }
  const questions: StructuredDecisionQuestion[] = [];
  for (let i = 0; i < argsObj.questions.length; i += 1) {
    const q = argsObj.questions[i];
    if (!isRecord(q)) {
      continue;
    }
    const id = asString(q.id) ?? `q${i + 1}`;
    const questionText = asString(q.question) ?? asString(q.prompt) ?? `Question ${i + 1}`;
    const header = asString(q.header);
    const multiSelect = q.multi_select === true || q.multiSelect === true;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === "string") {
          return { label: o, description: null };
        }
        if (isRecord(o)) {
          const label = asString(o.label) ?? asString(o.title) ?? "";
          if (!label) {
            return null;
          }
          return { label, description: asString(o.description) };
        }
        return null;
      })
      .filter((x): x is { label: string; description: string | null } => x !== null);

    questions.push({
      id,
      header,
      questionText,
      options,
      multiSelect,
      selectedOptionLabels: [],
      freeTextNote: null,
      rawAnswerText: null,
    });
  }
  return questions;
}

function applyCodexRequestUserInputOutput(
  questions: StructuredDecisionQuestion[],
  outputRaw: unknown,
): { outcome: "answered" | "rejected" | "error_or_empty" } {
  const parsed = safeParseJsonObject(outputRaw);
  const answersMap = parsed && isRecord(parsed.answers) ? parsed.answers : null;

  if (!answersMap) {
    const rawStr = typeof outputRaw === "string" ? outputRaw.trim() : stringifyCompact(outputRaw, 4000).trim();
    if (!rawStr) {
      return { outcome: "error_or_empty" };
    }
    if (
      /user\s+(?:rejected|cancelled|canceled|declined|dismissed)/i.test(rawStr) ||
      (parsed &&
        (parsed.cancelled === true ||
          parsed.canceled === true ||
          parsed.rejected === true ||
          asString(parsed.status) === "cancelled" ||
          asString(parsed.status) === "rejected"))
    ) {
      return { outcome: "rejected" };
    }
    return { outcome: "error_or_empty" };
  }

  let anyAnswered = false;
  for (const q of questions) {
    const entry = answersMap[q.id] ?? answersMap[q.questionText];
    if (isRecord(entry)) {
      if (Array.isArray(entry.answers)) {
        const rawList = entry.answers.map((x) => String(x).trim()).filter(Boolean);
        const selected: string[] = [];
        const inlineNotes: string[] = [];
        for (const item of rawList) {
          const noteMatch = /^user_note\s*:\s*([\s\S]+)$/i.exec(item);
          if (noteMatch) {
            inlineNotes.push(noteMatch[1]!.trim());
          } else {
            selected.push(item);
          }
        }
        q.selectedOptionLabels = selected;
        if (rawList.length > 0) {
          q.rawAnswerText = rawList.join(", ");
          anyAnswered = true;
        }
        if (inlineNotes.length > 0 && !q.freeTextNote) {
          q.freeTextNote = inlineNotes.join("\n");
          anyAnswered = true;
        }
      } else if (typeof entry.answer === "string" && entry.answer.trim()) {
        const ans = entry.answer.trim();
        q.rawAnswerText = ans;
        anyAnswered = true;
        if (q.multiSelect) {
          const matched = matchOptionLabelsFromAnswerText(ans, q.options, true);
          q.selectedOptionLabels = matched.selectedLabels;
          if (matched.freeTextRemainder && !q.freeTextNote) {
            q.freeTextNote = matched.freeTextRemainder;
          }
        } else {
          q.selectedOptionLabels = [ans];
        }
      }
      const note = asString(entry.user_note) ?? asString(entry.note);
      if (note && note.trim()) {
        q.freeTextNote = q.freeTextNote ? `${q.freeTextNote}\n${note.trim()}` : note.trim();
        anyAnswered = true;
      }
    } else if (typeof entry === "string" && entry.trim()) {
      const ans = entry.trim();
      q.rawAnswerText = ans;
      anyAnswered = true;
      if (q.multiSelect) {
        const matched = matchOptionLabelsFromAnswerText(ans, q.options, true);
        q.selectedOptionLabels = matched.selectedLabels;
        if (matched.freeTextRemainder && !q.freeTextNote) {
          q.freeTextNote = matched.freeTextRemainder;
        }
      } else {
        q.selectedOptionLabels = [ans];
      }
    }
  }
  return { outcome: anyAnswered ? "answered" : "error_or_empty" };
}

interface ExtractedStructuredExecOutcome {
  exitCode: number | null;
  status: ExecutionStatus;
  commandText: string;
  processId: string | null;
}

/**
 * 仅从结构化 JSON 对象、数组及 Codex `[{ type: "input_text", text: "<json>" }]` 包装载荷中
 * 提取真实结构化执行退出码，严禁对任意文本做全文正则搜索 `exit_code`。
 */
function extractStructuredExecOutcomes(outputRaw: unknown): {
  outcomes: ExtractedStructuredExecOutcome[];
  hasStructuredError: boolean;
} {
  const outcomes: ExtractedStructuredExecOutcome[] = [];
  let hasStructuredError = false;

  const inspectObject = (obj: Record<string, unknown>): void => {
    const rawStatus = asString(obj.status);
    // Promise.allSettled 包装项：fulfilled 仅说明 JS Promise 完成，必须检查内层 value.exit_code
    if (rawStatus === "rejected") {
      hasStructuredError = true;
      outcomes.push({
        exitCode: null,
        status: "failed",
        commandText: asString(obj.command) ?? stringifyCompact(obj.reason ?? "rejected", 160),
        processId: null,
      });
      return;
    }
    if (rawStatus === "fulfilled" && isRecord(obj.value)) {
      inspectObject(obj.value);
      return;
    }

    const exitCode =
      typeof obj.exit_code === "number"
        ? obj.exit_code
        : typeof obj.exitCode === "number"
          ? obj.exitCode
          : isRecord(obj.metadata) && typeof obj.metadata.exit_code === "number"
            ? obj.metadata.exit_code
            : isRecord(obj.metadata) && typeof obj.metadata.exitCode === "number"
              ? obj.metadata.exitCode
              : null;

    const explicitErrFlag =
      obj.is_error === true ||
      obj.isError === true ||
      rawStatus === "error" ||
      rawStatus === "failed" ||
      rawStatus === "cancelled" ||
      rawStatus === "canceled";

    if (exitCode !== null || explicitErrFlag) {
      const status = mapCodexExecutionStatus(
        explicitErrFlag ? (rawStatus ?? "failed") : rawStatus,
        exitCode,
      );
      if (status === "failed" || status === "cancelled" || (exitCode !== null && exitCode !== 0)) {
        hasStructuredError = true;
      }
      outcomes.push({
        exitCode,
        status,
        commandText: normalizeCommandText(obj.command ?? obj.cmd ?? ""),
        processId: asString(obj.process_id) ?? asString(obj.chunk_id) ?? null,
      });
    }
  };

  const visit = (val: unknown, depth: number): void => {
    if (depth > 4 || val === null || val === undefined) {
      return;
    }
    if (typeof val === "string") {
      const parsed = safeParseJsonValue(val);
      if (parsed !== null) {
        visit(parsed, depth + 1);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const elem of val) {
        if (isRecord(elem) && elem.type === "input_text" && typeof elem.text === "string") {
          const parsedInner = safeParseJsonValue(elem.text);
          if (parsedInner !== null) {
            visit(parsedInner, depth + 1);
          }
          continue;
        }
        visit(elem, depth + 1);
      }
      return;
    }
    if (isRecord(val)) {
      inspectObject(val);
    }
  };

  visit(outputRaw, 0);
  return { outcomes, hasStructuredError };
}

function isCodexToolOutputError(toolKind: string, outputRaw: unknown, outputText: string): boolean {
  const { hasStructuredError } = extractStructuredExecOutcomes(outputRaw);
  if (hasStructuredError) {
    return true;
  }
  // 启发式文本退出码仅限命令执行类工具，避免误伤 read/grep 返回的源码正文
  if (toolKind === "command") {
    return /^(?:Process exited with code|Command exited with code|Exit code:)\s*(?:-[1-9]\d*|[1-9]\d*)/im.test(
      outputText,
    );
  }
  return false;
}

function isCodexLineHumanConversationAdvancing(val: Record<string, unknown>): boolean {
  const outerType = asString(val.type);
  const payload = isRecord(val.payload) ? val.payload : null;
  const payloadType = payload ? asString(payload.type) : null;
  if (outerType === "event_msg" && payload) {
    if (payloadType === "user_message") {
      const msg = asString(payload.message) ?? "";
      return isRealCodexUserText(msg);
    }
    if (payloadType === "agent_message") {
      return Boolean((asString(payload.message) ?? "").trim());
    }
    return false;
  }
  if (outerType === "response_item" && payload && payloadType === "message") {
    const role = asString(payload.role);
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content
      .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!text) {
      return false;
    }
    if (role === "assistant") {
      return true;
    }
    if (role === "user") {
      return isRealCodexUserText(text);
    }
  }
  return false;
}

function looksLikeCodexExecJson(parsedLines: ReturnType<typeof parseRawJsonlLines>): boolean {
  let execHits = 0;
  let rolloutHits = 0;
  for (const line of parsedLines.slice(0, 60)) {
    const val = line.value;
    if (!val) continue;
    const t = asString(val.type) ?? "";
    if (
      t === "thread.started" ||
      t === "turn.started" ||
      t === "turn.completed" ||
      t === "turn.failed" ||
      (t === "item.started" && isRecord(val.item)) ||
      (t === "item.completed" && isRecord(val.item))
    ) {
      execHits += 1;
    }
    if (
      t === "session_meta" ||
      t === "turn_context" ||
      t === "response_item" ||
      t === "event_msg" ||
      t === "compacted"
    ) {
      rolloutHits += 1;
    }
  }
  return execHits > 0 && execHits >= rolloutHits;
}

/**
 * 解析 `codex exec --json` 事件流（`codex.exec-json.v1`）：
 * 按 (threadId, turnOrdinal, item.id) 配对 item.started / item.completed，
 * 产出完整 assistant_message、tool_step 与一等 ExecutionRecord。
 */
export function parseCodexExecJsonTranscript(
  jsonlText: string,
  sourceFile = "<memory.stdout>",
): AdapterParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  const lineIndex = buildParsedLineIndex(parsedLines);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];
  const executionRecords: ExecutionRecord[] = [];
  const diagnostics: AdapterDiagnostic[] = [];

  let sessionId: string | null = null;
  let turnOrdinal = 0;

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const type = asString(val.type) ?? "unknown";
    const itemType = isRecord(val.item) ? asString(val.item.type) : null;
    const recordType = itemType ? `${type}:${itemType}` : type;
    const ts = asTimestampIso(val.timestamp);
    rawLines.push(makeInitialRawLineRecord(line, recordType, ts));
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  interface PendingExecItem {
    pairKey: string;
    itemId: string;
    itemType: string;
    startLine: number;
    timestampIso: string | null;
    commandText: string;
    rawItem: Record<string, unknown>;
    completed: boolean;
  }

  const pendingByKey = new Map<string, PendingExecItem>();

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) continue;
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.timestamp);

    if (type === "thread.started") {
      sessionId = asString(val.thread_id) ?? sessionId;
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "codex_exec_thread_started",
        detail: "Codex exec-json 线程启动元数据",
      });
      continue;
    }

    if (type === "turn.started") {
      turnOrdinal += 1;
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "codex_exec_turn_started",
        detail: `Codex exec-json 第 ${turnOrdinal} 轮开始`,
      });
      continue;
    }

    if (type === "turn.completed") {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "codex_exec_turn_completed",
        detail: "Codex exec-json 轮次完成及用量汇总",
      });
      continue;
    }

    if (type === "turn.failed" || type === "error") {
      const errMsg =
        asString(val.message) ??
        (isRecord(val.error) ? asString(val.error.message) : null) ??
        stringifyCompact(val, 300);
      diagnostics.push({
        code: "parse_warning",
        subcode: type === "turn.failed" ? "codex_turn_failed" : "codex_stream_error",
        severity: "error",
        message: `Codex exec-json 报告错误 (${type})：${errMsg}`,
        lineNumbers: [line.lineNumber],
      });
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: type === "turn.failed" ? "codex_exec_turn_failed" : "codex_exec_error",
        detail: `Codex exec-json 错误事件 (${type})`,
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: type,
        summary: `Codex ${type}: ${errMsg.slice(0, 120)}`,
        text: errMsg,
        dispositionReason: `codex_exec_${type.replace(/\./g, "_")}`,
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `line-${line.lineNumber}`),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if ((type === "item.started" || type === "item.completed") && isRecord(val.item)) {
      const item = val.item;
      const itemId = asString(item.id) ?? `line-${line.lineNumber}`;
      const itemType = asString(item.type) ?? "unknown";
      if (!CODEX_EXEC_KNOWN_ITEM_TYPES.has(itemType)) {
        markRawLineUnrecognized(
          rawRec,
          itemType,
          `未在 Codex exec-json 已知白名单中的 item.type (${itemType})`,
        );
        continue;
      }
      const pairKey = `${sessionId ?? "no-thread"}|t${turnOrdinal}|${itemId}`;

      if (type === "item.started") {
        pendingByKey.set(pairKey, {
          pairKey,
          itemId,
          itemType,
          startLine: line.lineNumber,
          timestampIso: ts,
          commandText: normalizeCommandText(item.command),
          rawItem: item,
          completed: false,
        });
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "codex_exec_item_started",
          upstreamValue: itemType,
          detail: `Codex exec-json 开始项 (${itemType}: ${itemId})`,
        });
        continue;
      }

      // type === "item.completed"
      const started = pendingByKey.get(pairKey);
      if (started) {
        started.completed = true;
      }
      const spanLines = started
        ? [started.startLine, line.lineNumber]
        : [line.lineNumber];
      const locator = `turn-${turnOrdinal}:${itemId}`;

      if (itemType === "agent_message") {
        const text = (asString(item.text) ?? "").trim();
        if (text) {
          draftItems.push({
            kind: "assistant_message",
            timestampIso: ts ?? started?.timestampIso ?? null,
            text,
            nativePhase: null,
            accompaniedToolNames: [],
            precedesDecisionTool: false,
            sourceSpan: spanFromLines(lineIndex, spanLines, locator),
            rawLineNumbers: spanLines,
          });
        } else {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "codex_empty_agent_message",
            detail: "Codex exec-json 空 agent_message 完成帧",
          });
        }
        continue;
      }

      if (itemType === "reasoning") {
        const text = (asString(item.text) ?? asString(item.summary) ?? "").trim();
        if (text) {
          draftItems.push({
            kind: "reasoning_block",
            timestampIso: ts ?? started?.timestampIso ?? null,
            summary: summarizeReasoningText(text),
            text,
            sourceSpan: spanFromLines(lineIndex, spanLines, locator),
            rawLineNumbers: spanLines,
          });
        } else {
          const cipherRaw = asString(item.encrypted_content) ?? line.rawLine;
          draftItems.push({
            kind: "opaque_reasoning",
            timestampIso: ts ?? started?.timestampIso ?? null,
            ciphertextDigest: sha256Digest(cipherRaw),
            sourceRef: `stdout:L${line.lineNumber}`,
            sourceSpan: spanFromLines(lineIndex, spanLines, locator),
            rawLineNumbers: spanLines,
          });
        }
        continue;
      }

      if (itemType === "command_execution") {
        const cmdText = normalizeCommandText(item.command) || started?.commandText || "";
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const rawStatus = asString(item.status);
        const execStatus = mapCodexExecutionStatus(rawStatus, exitCode);
        const signal = asString(item.signal);
        const outputText = asString(item.aggregated_output) ?? asString(item.output) ?? "";
        const hasError =
          execStatus === "failed" ||
          execStatus === "cancelled" ||
          execStatus === "running" ||
          (exitCode !== null && exitCode !== 0);

        const execRecord: ExecutionRecord = {
          executionId: `${sessionId ?? "exec"}:t${turnOrdinal}:${itemId}`,
          parentCallId: locator,
          processId: asString(item.process_id),
          commandText: cmdText,
          commandDigest: sha256Digest(cmdText),
          exitCode,
          signal,
          status: execStatus,
          requiredForVerification: true,
          expectedExitCodes: [0],
          sourceRefs: spanLines.map((ln) => `stdout:L${ln}`),
          lineNumber: line.lineNumber,
        };
        executionRecords.push(execRecord);

        draftItems.push({
          kind: "tool_step",
          timestampIso: ts ?? started?.timestampIso ?? null,
          toolCallId: locator,
          toolName: "command_execution",
          toolKind: "command",
          targetSummary: summarizeToolTarget("command_execution", { command: cmdText }),
          touchedFiles: extractTouchedFilesFromArgs({ command: cmdText }),
          inputText: cmdText,
          outputText,
          hasError,
          resultLineNumber: line.lineNumber,
          exitCode,
          executionStatus: execStatus,
          childExecutions: [execRecord],
          sourceSpan: spanFromLines(lineIndex, spanLines, locator),
          rawLineNumbers: spanLines,
        });
        continue;
      }

      // file_change / mcp_tool_call / web_search 等工具事件
      const toolName = asString(item.tool) ?? asString(item.name) ?? itemType;
      const rawStatus = asString(item.status);
      const hasError =
        rawStatus === "failed" ||
        rawStatus === "error" ||
        rawStatus === "cancelled" ||
        Boolean(item.error);
      draftItems.push({
        kind: "tool_step",
        timestampIso: ts ?? started?.timestampIso ?? null,
        toolCallId: locator,
        toolName,
        toolKind: classifyToolKind(toolName),
        targetSummary: summarizeToolTarget(toolName, item),
        touchedFiles: extractTouchedFilesFromArgs(item),
        inputText: stringifyCompact(item.arguments ?? item.changes ?? item),
        outputText: stringifyCompact(item.result ?? item.output ?? item.error ?? ""),
        hasError,
        resultLineNumber: line.lineNumber,
        sourceSpan: spanFromLines(lineIndex, spanLines, locator),
        rawLineNumbers: spanLines,
      });
      continue;
    }

    markRawLineUnrecognized(
      rawRec,
      type,
      `未识别的 Codex exec-json 记录类型 (${type})`,
    );
  }

  // 未闭合的 item.started 不得默认为通过，标为 running / hasError=true
  for (const pending of pendingByKey.values()) {
    if (pending.completed) continue;
    const locator = pending.pairKey;
    if (pending.itemType === "command_execution") {
      const execRecord: ExecutionRecord = {
        executionId: pending.pairKey,
        parentCallId: locator,
        processId: null,
        commandText: pending.commandText,
        commandDigest: sha256Digest(pending.commandText),
        exitCode: null,
        signal: null,
        status: "running",
        requiredForVerification: true,
        expectedExitCodes: [0],
        sourceRefs: [`stdout:L${pending.startLine}`],
        lineNumber: pending.startLine,
      };
      executionRecords.push(execRecord);
      diagnostics.push({
        code: "incomplete_step",
        subcode: "codex_unclosed_command_execution",
        severity: "warning",
        message: `Codex exec-json 命令 ${pending.itemId} 未收到 item.completed，标记为 running`,
        lineNumbers: [pending.startLine],
      });
      draftItems.push({
        kind: "tool_step",
        timestampIso: pending.timestampIso,
        toolCallId: locator,
        toolName: "command_execution",
        toolKind: "command",
        targetSummary: summarizeToolTarget("command_execution", { command: pending.commandText }),
        touchedFiles: extractTouchedFilesFromArgs({ command: pending.commandText }),
        inputText: pending.commandText,
        outputText: "[incomplete: item.started without matching item.completed]",
        hasError: true,
        resultLineNumber: null,
        exitCode: null,
        executionStatus: "running",
        childExecutions: [execRecord],
        sourceSpan: spanFromLines(lineIndex, [pending.startLine], locator),
        rawLineNumbers: [pending.startLine],
      });
    }
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "codex",
    dialect: "codex.exec-json.v1",
    sessionId,
    cwd: null,
    gitBranch: null,
    modelId: null,
    sourceFile,
    knownStructuralGaps: [...CODEX_KNOWN_STRUCTURAL_GAPS],
    diagnostics,
    executionRecords,
    rawLines,
    draftItems,
  };
}

/** 预扫描时记下的一条真实用户消息记录，供双写配对用。 */
interface CodexUserMessageRecordForDualWritePairing {
  recordKind: "event_msg" | "response_item";
  lineNumber: number;
  /** 在已解析行序列里的序号（空行不占序号）。 */
  parsedLineOrdinal: number;
  bodyKey: string;
  timestampMs: number | null;
  /** 仅 `response_item` 有。 */
  nativeMessageId: string | undefined;
  /** 文件里排在这条之前的「带消息内容的记录」条数，见 `isCodexDualWrittenUserMessagePair`。 */
  contentRecordsBefore: number;
}

/** 双写的两条记录时间戳最多相差这么多毫秒；超过就不是同一条消息。 */
const CODEX_DUAL_WRITE_MAX_TIMESTAMP_GAP_MS = 1000;

function parseCodexTimestampMs(timestampIso: string | null): number | null {
  const ms = timestampIso === null ? Number.NaN : Date.parse(timestampIso);
  return Number.isNaN(ms) ? null : ms;
}

function codexUserMessageRecordTimestampGapMs(
  a: CodexUserMessageRecordForDualWritePairing,
  b: CodexUserMessageRecordForDualWritePairing,
): number | null {
  return a.timestampMs === null || b.timestampMs === null ? null : Math.abs(a.timestampMs - b.timestampMs);
}

/**
 * `earlier` 与 `later`（按文件顺序，且两者之间没有别的真实用户消息记录）是不是同一条消息的双写。
 *
 * 判据的依据：本包夹具里双写的两条都是相邻行、时间戳相同或都没有时间戳，两种先后顺序都有；
 * 手头 Codex 0.163–0.179 的真实转录没有一份写 `event_msg:user_message`，旧式双写的间距没有实测数据，
 * 所以按「同一时刻由同一进程连写两条」从严定：
 *  1. 一条是 `event_msg`、一条是 `response_item`，正文归一化后相同；
 *  2. 两条都有时间戳时相差不超过 1 秒，超过就否决（哪怕行号相邻）；
 *  3. 并且满足其一：(a) 两条在文件里紧挨着（中间没有别的记录）；
 *     (b) 两条都有时间戳（已满足第 2 点），中间只夹着不带消息内容的簿记记录
 *     （不夹任何 `response_item`、`compacted`、解析失败的行，也不夹用户消息、回答、推理或完成项事件）。
 * 没有时间戳又不相邻的不算双写：宁可两条都留，也不把别的消息当回显丢掉。
 */
function isCodexDualWrittenUserMessagePair(
  earlier: CodexUserMessageRecordForDualWritePairing,
  later: CodexUserMessageRecordForDualWritePairing,
): boolean {
  if (earlier.recordKind === later.recordKind || earlier.bodyKey !== later.bodyKey) {
    return false;
  }
  const timestampGapMs = codexUserMessageRecordTimestampGapMs(earlier, later);
  if (timestampGapMs !== null && timestampGapMs > CODEX_DUAL_WRITE_MAX_TIMESTAMP_GAP_MS) {
    return false;
  }
  if (later.parsedLineOrdinal === earlier.parsedLineOrdinal + 1) {
    return true;
  }
  // `earlier` 自己是带消息内容的记录，差值为 1 即两条之间没有别的。
  return timestampGapMs !== null && later.contentRecordsBefore - earlier.contentRecordsBefore === 1;
}

/**
 * 把双写的 `event_msg` 与 `response_item` 一一配对：一条 `event_msg` 只和它自己那条 `response_item` 配，
 * 不按「整个会话里同文的出现次序」配——否则先前一条只写了 `response_item` 的同文消息会被当成后面消息的回显丢掉，
 * ID 也跟着串到后面那条上。
 *
 * 连续同文双写时，中间两行有时比各自的回显还近。只在相邻用户记录间配对，
 * 先让配对数最多，再选时间差总和最小的方案，平局优先配较早的一对。
 */
function pairCodexDualWrittenUserMessages(records: readonly CodexUserMessageRecordForDualWritePairing[]): {
  /** 保留下来的 `event_msg` 行号 → 与它配对的 `response_item`。 */
  pairedResponseByEventLine: Map<number, CodexUserMessageRecordForDualWritePairing>;
  /** 作为回显丢掉的 `response_item` 行号。 */
  echoResponseLines: Set<number>;
} {
  const pairedResponseByEventLine = new Map<number, CodexUserMessageRecordForDualWritePairing>();
  const echoResponseLines = new Set<number>();
  // 从末尾计算每段后缀的最优选择。配对后跳过两行，不配则只跳过当前行。
  const pairHere = new Uint8Array(records.length);
  let nextBest = { count: 0, gap: 0 };
  let afterNextBest = nextBest;
  for (let i = records.length - 2; i >= 0; i -= 1) {
    const current = records[i]!;
    const next = records[i + 1]!;
    let best = nextBest;
    if (isCodexDualWrittenUserMessagePair(current, next)) {
      const count = afterNextBest.count + 1;
      const gap = afterNextBest.gap + (codexUserMessageRecordTimestampGapMs(current, next) ?? 0);
      if (count > best.count || (count === best.count && gap <= best.gap)) {
        pairHere[i] = 1;
        best = { count, gap };
      }
    }
    afterNextBest = nextBest;
    nextBest = best;
  }
  for (let i = 0; i + 1 < records.length; i += 1) {
    if (!pairHere[i]) continue;
    const current = records[i]!;
    const next = records[i + 1]!;
    const [eventRecord, responseRecord] = current.recordKind === "event_msg" ? [current, next] : [next, current];
    pairedResponseByEventLine.set(eventRecord.lineNumber, responseRecord);
    echoResponseLines.add(responseRecord.lineNumber);
    i += 1;
  }
  return { pairedResponseByEventLine, echoResponseLines };
}

interface PendingCodexCall {
  callId: string;
  toolName: string;
  argsObj: Record<string, unknown> | null;
  rawArgsText: string;
  lineNumber: number;
  timestampIso: string | null;
  resolved: boolean;
  toolStepDraft?: AdapterDraftToolStep;
  childExecutions: ExecutionRecord[];
}

export function parseCodexTranscript(
  jsonlText: string,
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  if (looksLikeCodexExecJson(parsedLines)) {
    return parseCodexExecJsonTranscript(jsonlText, sourceFile);
  }

  const lineIndex = buildParsedLineIndex(parsedLines);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];
  const executionRecords: ExecutionRecord[] = [];
  const diagnostics: AdapterDiagnostic[] = [];

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let modelId: string | null = null;

  // 同一条消息双写成 event_msg 与 response_item 时保留 event_msg 那条，原生消息 ID 取自与它配对的 response_item；
  // 先按文件顺序记下所有真实用户消息记录，扫完再配对（见 `pairCodexDualWrittenUserMessages`）。
  const userMessageRecordsForDualWritePairing: CodexUserMessageRecordForDualWritePairing[] = [];
  let contentRecordsSeen = 0;
  const responseAssistantQuota = new Map<string, number>();
  const itemCompletedAssistantQuota = new Map<string, number>();

  for (let parsedLineOrdinal = 0; parsedLineOrdinal < parsedLines.length; parsedLineOrdinal += 1) {
    const line = parsedLines[parsedLineOrdinal]!;
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      contentRecordsSeen += 1;
      continue;
    }
    const outerType = asString(val.type) ?? "unknown";
    const payload = isRecord(val.payload) ? val.payload : null;
    const payloadType = payload ? asString(payload.type) : null;
    const contentRecordsBefore = contentRecordsSeen;
    if (
      outerType === "response_item" ||
      outerType === "compacted" ||
      (outerType === "event_msg" &&
        (payloadType === "user_message" || payloadType === "agent_message" ||
          payloadType === "agent_reasoning" || payloadType === "item_completed"))
    ) {
      contentRecordsSeen += 1;
    }
    const nestedItemType =
      payloadType === "item_completed" && payload && isRecord(payload.item)
        ? asString(payload.item.type)
        : null;
    const recordType = nestedItemType
      ? `${outerType}:${payloadType}:${nestedItemType}`
      : payloadType
        ? `${outerType}:${payloadType}`
        : outerType;
    const ts = asTimestampIso(val.timestamp) ?? asTimestampIso(payload?.timestamp);
    rawLines.push(makeInitialRawLineRecord(line, recordType, ts));

    if (outerType === "session_meta" && payload) {
      sessionId = sessionId ?? asString(payload.id);
      cwd = cwd ?? asString(payload.cwd);
      const git = isRecord(payload.git) ? payload.git : null;
      gitBranch = gitBranch ?? asString(git?.branch);
    } else if (outerType === "turn_context" && payload) {
      cwd = cwd ?? asString(payload.cwd);
      modelId = modelId ?? asString(payload.model);
    } else if (outerType === "event_msg" && payloadType === "user_message" && payload) {
      const msg = asString(payload.message);
      if (msg && isRealCodexUserText(msg)) {
        userMessageRecordsForDualWritePairing.push({
          recordKind: "event_msg",
          lineNumber: line.lineNumber,
          parsedLineOrdinal,
          bodyKey: normalizePromptExactCaseForEnvelopeDedup(msg),
          timestampMs: parseCodexTimestampMs(ts),
          nativeMessageId: undefined,
          contentRecordsBefore,
        });
      }
    } else if (
      outerType === "response_item" &&
      payloadType === "message" &&
      payload &&
      asString(payload.role) === "user"
    ) {
      const combined = readCodexResponseItemRealUserText(payload);
      if (combined !== null) {
        userMessageRecordsForDualWritePairing.push({
          recordKind: "response_item",
          lineNumber: line.lineNumber,
          parsedLineOrdinal,
          bodyKey: normalizePromptExactCaseForEnvelopeDedup(combined),
          timestampMs: parseCodexTimestampMs(ts),
          nativeMessageId: asString(payload.id)?.trim() || undefined,
          contentRecordsBefore,
        });
      }
    } else if (
      outerType === "response_item" &&
      payloadType === "message" &&
      payload &&
      asString(payload.role) === "assistant" &&
      Array.isArray(payload.content)
    ) {
      const text = payload.content
        .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (text) {
        const key = normalizePromptExactCaseForEnvelopeDedup(text);
        responseAssistantQuota.set(key, (responseAssistantQuota.get(key) ?? 0) + 1);
        itemCompletedAssistantQuota.set(key, (itemCompletedAssistantQuota.get(key) ?? 0) + 1);
      }
    }
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  const { pairedResponseByEventLine, echoResponseLines } = pairCodexDualWrittenUserMessages(
    userMessageRecordsForDualWritePairing,
  );

  const pendingCalls = new Map<string, PendingCodexCall>();
  const activeCallOrder: PendingCodexCall[] = [];

  const lookUpAskedAsyncQuestion: CodexAskedAsyncQuestionLookup = (toolCallId, questionIndex, repliedQuestionText) =>
    lookUpCodexAskedAsyncQuestion(pendingCalls.get(toolCallId), questionIndex, repliedQuestionText);

  /** 按正文形状判断这条用户消息的来历；event_msg 与 response_item 两种记录共用，谁被保留都得到同样的分类。 */
  const classifyCodexUserPromptSource = (
    rawText: string,
    hasWorkspacePreamble: boolean,
    plainPromptSource: string,
  ): { promptSource: string; asyncQuestionReplies: UserPromptAsyncQuestionReply[] | undefined } => {
    const asyncQuestionReplies = hasWorkspacePreamble
      ? null
      : parseCodexAsyncQuestionReplyText(rawText, lookUpAskedAsyncQuestion);
    return {
      promptSource: asyncQuestionReplies
        ? "codex_async_question_reply"
        : isCodexSkillExpansionText(rawText)
          ? "codex_skill_expansion"
          : plainPromptSource,
      asyncQuestionReplies: asyncQuestionReplies ?? undefined,
    };
  };

  const findLatestActiveExecParent = (): PendingCodexCall | null => {
    for (let idx = activeCallOrder.length - 1; idx >= 0; idx -= 1) {
      const candidate = activeCallOrder[idx]!;
      if (!candidate.resolved && candidate.toolStepDraft && candidate.toolName !== "request_user_input") {
        return candidate;
      }
    }
    return null;
  };

  const lookaheadNextToolNames = (startIdx: number): { names: string[]; precedesDecision: boolean } => {
    const names: string[] = [];
    for (let j = startIdx + 1; j < parsedLines.length; j += 1) {
      const v = parsedLines[j]!.value;
      if (!v) {
        continue;
      }
      const ot = asString(v.type);
      const pl = isRecord(v.payload) ? v.payload : null;
      const pt = pl ? asString(pl.type) : null;
      if (ot === "event_msg" && pt === "user_message") {
        break;
      }
      if (ot === "response_item" && pt === "message" && pl) {
        const role = asString(pl.role);
        if (role === "user" || role === "assistant") {
          break;
        }
      }
      if (
        ot === "response_item" &&
        (pt === "function_call_output" || pt === "custom_tool_call_output")
      ) {
        break;
      }
      if (
        ot === "response_item" &&
        (pt === "function_call" || pt === "custom_tool_call") &&
        pl
      ) {
        const name = asString(pl.name) ?? "tool";
        names.push(name);
      }
    }
    return {
      names,
      precedesDecision: names.some((n) => isDecisionToolName(n)),
    };
  };

  const hasLaterHumanAdvancing = (afterLineNumber: number): boolean => {
    for (const l of parsedLines) {
      if (l.lineNumber > afterLineNumber && l.value && isCodexLineHumanConversationAdvancing(l.value)) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < parsedLines.length; i += 1) {
    const line = parsedLines[i]!;
    const val = line.value;
    if (!val) {
      continue;
    }
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const outerType = asString(val.type) ?? "unknown";
    const payload = isRecord(val.payload) ? val.payload : null;
    const payloadType = payload ? asString(payload.type) : null;
    const ts = asTimestampIso(val.timestamp) ?? asTimestampIso(payload?.timestamp);
    const locator = `line-${line.lineNumber}`;

    if (outerType === "session_meta" || outerType === "turn_context") {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: outerType === "session_meta" ? "codex_session_meta" : "codex_turn_context",
        detail: `Codex 会话/轮次元数据 (${outerType})`,
      });
      continue;
    }

    if (outerType === "compacted") {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "codex_compaction_boundary",
        detail: "Codex 上下文压缩边界记录",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "compacted",
        summary: "Codex 上下文压缩边界",
        text: rawRec.rawPreview,
        dispositionReason: "codex_compaction_boundary",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (outerType === "event_msg" && payload) {
      if (payloadType === "user_message") {
        const msg = asString(payload.message) ?? "";
        if (!isRealCodexUserText(msg)) {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "codex_non_real_user_event",
            detail: "Codex 环境/系统注入型 user_message",
          });
          continue;
        }
        const unwrapped = splitKanbanWorkspacePreamble(msg);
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
        const eventPromptSource = classifyCodexUserPromptSource(
          msg,
          Boolean(unwrapped.preamble),
          "codex_event_user_message",
        );
        draftItems.push({
          kind: "user_prompt",
          timestampIso: ts,
          text: unwrapped.taskBody,
          rawTextBeforeUnwrap: unwrapped.preamble ? msg : undefined,
          promptSource: eventPromptSource.promptSource,
          asyncQuestionReplies: eventPromptSource.asyncQuestionReplies,
          // 只取与这条配对的 response_item 的 ID；配不上对就不填，不借同文的别的消息的。
          nativeMessageId: pairedResponseByEventLine.get(line.lineNumber)?.nativeMessageId,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (payloadType === "agent_message") {
        const msg = (asString(payload.message) ?? "").trim();
        if (!msg) {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "codex_empty_agent_message",
            detail: "Codex agent_message 正文为空",
          });
          continue;
        }
        const key = normalizePromptExactCaseForEnvelopeDedup(msg);
        const quota = responseAssistantQuota.get(key) ?? 0;
        if (quota > 0) {
          responseAssistantQuota.set(key, quota - 1);
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_duplicate_envelope",
            reasonCode: "codex_duplicate_agent_message_envelope",
            detail: "与带原生 phase 的 response_item:assistant 正文重复，保留后者",
          });
          draftItems.push({
            kind: "system_event",
            timestampIso: ts,
            systemKind: "duplicate_envelope",
            summary: "重复的 event_msg:agent_message（已保留 response_item）",
            text: msg.slice(0, 300),
            dispositionReason: "codex_duplicate_agent_message_envelope",
            isDuplicateEnvelope: true,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }
        const look = lookaheadNextToolNames(i);
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: msg,
          nativePhase: asString(payload.phase),
          accompaniedToolNames: look.names,
          precedesDecisionTool: look.precedesDecision,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (payloadType === "agent_reasoning") {
        const text = (asString(payload.text) ?? "").trim();
        if (text) {
          draftItems.push({
            kind: "reasoning_block",
            timestampIso: ts,
            summary: summarizeReasoningText(text),
            text,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
        } else {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "codex_event_metadata",
            upstreamValue: "agent_reasoning",
            detail: "Codex 空 agent_reasoning 事件",
          });
        }
        continue;
      }

      // PR-3 一等解析 event_msg.item_completed（CommandExecution / AgentMessage）
      if (payloadType === "item_completed" && isRecord(payload.item)) {
        const item = payload.item;
        const itemType = asString(item.type) ?? "";

        if (itemType === "CommandExecution") {
          const execId = asString(item.id) ?? `cmd-line-${line.lineNumber}`;
          const processId = asString(item.process_id);
          const cmdText = normalizeCommandText(item.command);
          const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
          const signal = asString(item.signal);
          const rawStatus = asString(item.status);
          const execStatus = mapCodexExecutionStatus(rawStatus, exitCode);
          const parent = findLatestActiveExecParent();

          const execRecord: ExecutionRecord = {
            executionId: execId,
            parentCallId: parent?.callId ?? null,
            processId,
            commandText: cmdText,
            commandDigest: sha256Digest(cmdText),
            exitCode,
            signal,
            status: execStatus,
            requiredForVerification: true,
            expectedExitCodes: [0],
            sourceRefs: [`rollout:L${line.lineNumber}`],
            lineNumber: line.lineNumber,
          };
          executionRecords.push(execRecord);

          const isExecError =
            execStatus === "failed" ||
            execStatus === "cancelled" ||
            execStatus === "running" ||
            (exitCode !== null && exitCode !== 0);

          if (parent && parent.toolStepDraft) {
            parent.childExecutions.push(execRecord);
            parent.toolStepDraft.childExecutions = [...parent.childExecutions];
            parent.toolStepDraft.rawLineNumbers.push(line.lineNumber);
            if (isExecError) {
              parent.toolStepDraft.hasError = true;
              parent.toolStepDraft.executionStatus =
                execStatus === "cancelled" ? "cancelled" : "failed";
              if (exitCode !== null && exitCode !== 0) {
                parent.toolStepDraft.exitCode = exitCode;
              }
            } else if (!parent.toolStepDraft.hasError && parent.toolStepDraft.executionStatus === undefined) {
              parent.toolStepDraft.executionStatus = execStatus;
              parent.toolStepDraft.exitCode = exitCode;
            }
            parent.toolStepDraft.sourceSpan = spanFromLines(
              lineIndex,
              parent.toolStepDraft.rawLineNumbers,
              parent.callId,
            );
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_noise_or_meta",
              reasonCode: "codex_command_execution_child",
              detail: `Codex 一等 CommandExecution (${execId}, status=${execStatus}, exit_code=${exitCode ?? "null"}) 归属父调用 ${parent.callId}`,
            });
          } else {
            const aggOut = asString(item.aggregated_output) ?? "";
            draftItems.push({
              kind: "tool_step",
              timestampIso: ts,
              toolCallId: execId,
              toolName: "CommandExecution",
              toolKind: "command",
              targetSummary: summarizeToolTarget("CommandExecution", { command: cmdText }),
              touchedFiles: extractTouchedFilesFromArgs({ command: cmdText }),
              inputText: cmdText,
              outputText: aggOut,
              hasError: isExecError,
              resultLineNumber: line.lineNumber,
              exitCode,
              executionStatus: execStatus,
              childExecutions: [execRecord],
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], execId),
              rawLineNumbers: [line.lineNumber],
            });
          }
          continue;
        }

        if (itemType === "AgentMessage") {
          const contentArr = Array.isArray(item.content) ? item.content : [];
          const msgText =
            (asString(item.text) ??
              contentArr
                .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
                .filter(Boolean)
                .join("\n"))
              .trim();
          if (msgText) {
            const key = normalizePromptExactCaseForEnvelopeDedup(msgText);
            const quota = itemCompletedAssistantQuota.get(key) ?? 0;
            if (quota > 0) {
              itemCompletedAssistantQuota.set(key, quota - 1);
              claimRawLineAsMetadata(rawRec, {
                disposition: "removed_duplicate_envelope",
                reasonCode: "codex_duplicate_item_completed_agent_message",
                detail: "与 response_item:message 重复的 item_completed(AgentMessage)，按次抵消",
              });
              continue;
            }
            const look = lookaheadNextToolNames(i);
            draftItems.push({
              kind: "assistant_message",
              timestampIso: ts,
              text: msgText,
              nativePhase: asString(item.phase),
              accompaniedToolNames: look.names,
              precedesDecisionTool: look.precedesDecision,
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], asString(item.id) ?? locator),
              rawLineNumbers: [line.lineNumber],
            });
            continue;
          }
        }
      }

      if (payloadType && CODEX_KNOWN_EVENT_METADATA_TYPES.has(payloadType)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "codex_event_metadata",
          upstreamValue: payloadType,
          detail: `Codex 事件流元记录 (${payloadType})`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          payloadType ?? "unknown",
          `未在 Codex event_msg 已知白名单中的事件类型 (${payloadType ?? "unknown"})`,
        );
      }
      continue;
    }

    if (outerType === "response_item" && payload) {
      if (payloadType === "message") {
        const role = asString(payload.role);
        const content = Array.isArray(payload.content) ? payload.content : [];
        const textParts = content
          .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
          .filter(Boolean);

        if (role === "developer" || role === "system") {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode:
              role === "developer"
                ? "codex_developer_instruction_envelope"
                : "codex_system_instruction_envelope",
            detail: `Codex ${role} 系统/开发者指令上下文`,
          });
          continue;
        }

        if (role === "user") {
          const combined = readCodexResponseItemRealUserText(payload);
          if (combined === null) {
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_noise_or_meta",
              reasonCode: "codex_environment_context_injection",
              detail: "Codex 环境注入（AGENTS.md / environment_context / user_instructions）",
            });
            continue;
          }
          if (echoResponseLines.has(line.lineNumber)) {
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_duplicate_envelope",
              reasonCode: "codex_duplicate_user_response_item_echo",
              detail: "与配对的 event_msg:user_message 重复的回显 envelope",
            });
            draftItems.push({
              kind: "system_event",
              timestampIso: ts,
              systemKind: "duplicate_envelope",
              summary: "与 event_msg:user_message 重复的回显记录",
              text: combined.slice(0, 300),
              dispositionReason: "codex_duplicate_user_response_item_echo",
              isDuplicateEnvelope: true,
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
              rawLineNumbers: [line.lineNumber],
            });
            continue;
          }
          const unwrapped = splitKanbanWorkspacePreamble(combined);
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
          const responsePromptSource = classifyCodexUserPromptSource(
            combined,
            Boolean(unwrapped.preamble),
            "codex_response_item_user",
          );
          draftItems.push({
            kind: "user_prompt",
            timestampIso: ts,
            text: unwrapped.taskBody,
            rawTextBeforeUnwrap: unwrapped.preamble ? combined : undefined,
            promptSource: responsePromptSource.promptSource,
            asyncQuestionReplies: responsePromptSource.asyncQuestionReplies,
            nativeMessageId: asString(payload.id)?.trim() || undefined,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }

        if (role === "assistant") {
          const text = textParts.join("\n\n").trim();
          if (!text) {
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_noise_or_meta",
              reasonCode: "codex_empty_assistant_response",
              detail: "Codex assistant response_item 正文为空",
            });
            continue;
          }
          const nativePhase = asString(payload.phase);
          const look = lookaheadNextToolNames(i);
          draftItems.push({
            kind: "assistant_message",
            timestampIso: ts,
            text,
            nativePhase,
            accompaniedToolNames: look.names,
            precedesDecisionTool: look.precedesDecision,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], asString(payload.id) ?? locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }
      }

      if (payloadType === "reasoning") {
        const summaries = Array.isArray(payload.summary)
          ? payload.summary
              .map((s) => (isRecord(s) && typeof s.text === "string" ? s.text : ""))
              .filter(Boolean)
          : [];
        const readableText = summaries.join("\n\n").trim();
        if (readableText) {
          draftItems.push({
            kind: "reasoning_block",
            timestampIso: ts,
            summary: summarizeReasoningText(readableText),
            text: readableText,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], asString(payload.id) ?? locator),
            rawLineNumbers: [line.lineNumber],
          });
        } else {
          // PR-4：无可读 summary 的加密推理块不再伪造 "[encrypted reasoning block]" L2，
          // 改为产出不可读 opaque_reasoning 供边界安全合并为 OpaqueReasoningSpan。
          const cipherRaw = asString(payload.encrypted_content) ?? line.rawLine;
          draftItems.push({
            kind: "opaque_reasoning",
            timestampIso: ts,
            ciphertextDigest: sha256Digest(cipherRaw),
            sourceRef: `rollout:L${line.lineNumber}`,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], asString(payload.id) ?? locator),
            rawLineNumbers: [line.lineNumber],
          });
        }
        continue;
      }

      if (payloadType === "function_call" || payloadType === "custom_tool_call") {
        const callId = asString(payload.call_id) ?? asString(payload.id) ?? locator;
        const toolName = asString(payload.name) ?? "unknown_tool";
        const rawArgs = payload.arguments ?? payload.input ?? "";
        const argsObj = safeParseJsonObject(rawArgs);
        const rawArgsText = stringifyCompact(argsObj ?? rawArgs);

        const pending: PendingCodexCall = {
          callId,
          toolName,
          argsObj,
          rawArgsText,
          lineNumber: line.lineNumber,
          timestampIso: ts,
          resolved: false,
          childExecutions: [],
        };

        if (toolName !== "request_user_input") {
          const step: AdapterDraftToolStep = {
            kind: "tool_step",
            timestampIso: ts,
            toolCallId: callId,
            toolName,
            toolKind: classifyToolKind(toolName),
            targetSummary: summarizeToolTarget(toolName, argsObj ?? rawArgs),
            touchedFiles: extractTouchedFilesFromArgs(argsObj ?? rawArgs),
            inputText: rawArgsText,
            outputText: "",
            hasError: false,
            resultLineNumber: null,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], callId),
            rawLineNumbers: [line.lineNumber],
          };
          pending.toolStepDraft = step;
          draftItems.push(step);
        }

        pendingCalls.set(callId, pending);
        activeCallOrder.push(pending);
        continue;
      }

      if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
        const callId = asString(payload.call_id) ?? locator;
        const pending = pendingCalls.get(callId);
        const outputRaw = payload.output;
        const outputText = stringifyCompact(outputRaw);
        const structured = extractStructuredExecOutcomes(outputRaw);

        if (pending) {
          pending.resolved = true;
          const spanLines = [pending.lineNumber, line.lineNumber];
          if (pending.toolName === "request_user_input") {
            const questions = parseCodexQuestions(pending.argsObj);
            const applied = applyCodexRequestUserInputOutput(questions, outputRaw);
            let resolutionState: StructuredDecisionResolutionState;
            if (applied.outcome === "answered") {
              resolutionState = "answered";
            } else if (applied.outcome === "rejected") {
              resolutionState = "user_rejected_without_answering";
            } else {
              resolutionState = hasLaterHumanAdvancing(line.lineNumber)
                ? "abandoned_without_recorded_tool_result"
                : "pending_or_no_answer_recorded";
            }
            draftItems.push({
              kind: "structured_user_decision",
              timestampIso: ts ?? pending.timestampIso,
              decisionToolName: "request_user_input",
              toolCallId: callId,
              questions,
              resolutionState,
              followupPromptExcerpt: null,
              sourceSpan: spanFromLines(lineIndex, spanLines, callId),
              rawLineNumbers: spanLines,
            });
            continue;
          }
          if (pending.toolStepDraft) {
            const step = pending.toolStepDraft;
            step.outputText = outputText;
            step.resultLineNumber = line.lineNumber;
            step.rawLineNumbers.push(line.lineNumber);

            // 若尚未通过原生 event_msg.item_completed 收集到子执行，但包装数组/对象包含结构化退出码，补齐 ExecutionRecord
            if (pending.childExecutions.length === 0 && structured.outcomes.length > 0) {
              for (let idx = 0; idx < structured.outcomes.length; idx += 1) {
                const outcome = structured.outcomes[idx]!;
                const cmdText = outcome.commandText || step.inputText;
                const rec: ExecutionRecord = {
                  executionId: `${callId}:out-${idx}`,
                  parentCallId: callId,
                  processId: outcome.processId,
                  commandText: cmdText,
                  commandDigest: sha256Digest(cmdText),
                  exitCode: outcome.exitCode,
                  signal: null,
                  status: outcome.status,
                  requiredForVerification: true,
                  expectedExitCodes: [0],
                  sourceRefs: [`rollout:L${line.lineNumber}`],
                  lineNumber: line.lineNumber,
                };
                pending.childExecutions.push(rec);
                executionRecords.push(rec);
              }
              step.childExecutions = [...pending.childExecutions];
            }

            const hasChildError = pending.childExecutions.some(
              (c) =>
                c.status === "failed" ||
                c.status === "cancelled" ||
                c.status === "running" ||
                (c.exitCode !== null && c.exitCode !== 0),
            );
            const outputErr = isCodexToolOutputError(step.toolKind, outputRaw, outputText);
            step.hasError = step.hasError || hasChildError || outputErr;

            if (pending.childExecutions.length > 0) {
              const firstFailed = pending.childExecutions.find(
                (c) => c.status === "failed" || (c.exitCode !== null && c.exitCode !== 0),
              );
              if (firstFailed) {
                step.exitCode = firstFailed.exitCode;
                step.executionStatus = firstFailed.status;
              } else if (pending.childExecutions.every((c) => c.status === "passed")) {
                step.exitCode = 0;
                step.executionStatus = "passed";
              } else {
                step.executionStatus = "unknown";
              }
            } else if (step.toolKind === "command") {
              // 既无原生 CommandExecution 也无结构化退出码：严禁凭 "Script completed" 推断成功
              if (outputErr) {
                step.executionStatus = "failed";
              } else if (step.executionStatus === undefined) {
                step.executionStatus = "unknown";
              }
            }

            step.sourceSpan = spanFromLines(
              lineIndex,
              step.rawLineNumbers,
              callId,
            );
            continue;
          }
        }

        // 修复原第 748-762 行未配对输出硬编码 hasError: false 的漏洞
        const unpairedToolName = pending?.toolName ?? "codex_tool_output";
        const unpairedToolKind = classifyToolKind(unpairedToolName);
        const unpairedHasError = isCodexToolOutputError(unpairedToolKind, outputRaw, outputText);
        const unpairedChildren: ExecutionRecord[] = [];
        for (let idx = 0; idx < structured.outcomes.length; idx += 1) {
          const outcome = structured.outcomes[idx]!;
          const rec: ExecutionRecord = {
            executionId: `${callId}:unpaired-${idx}`,
            parentCallId: callId,
            processId: outcome.processId,
            commandText: outcome.commandText,
            commandDigest: sha256Digest(outcome.commandText),
            exitCode: outcome.exitCode,
            signal: null,
            status: outcome.status,
            requiredForVerification: true,
            expectedExitCodes: [0],
            sourceRefs: [`rollout:L${line.lineNumber}`],
            lineNumber: line.lineNumber,
          };
          unpairedChildren.push(rec);
          executionRecords.push(rec);
        }

        draftItems.push({
          kind: "tool_step",
          timestampIso: ts,
          toolCallId: callId,
          toolName: unpairedToolName,
          toolKind: unpairedToolKind,
          targetSummary: pending?.toolName ?? "unpaired output",
          touchedFiles: [],
          inputText: "",
          outputText,
          hasError: unpairedHasError,
          resultLineNumber: line.lineNumber,
          ...(unpairedChildren.length > 0
            ? {
                childExecutions: unpairedChildren,
                exitCode:
                  unpairedChildren.find((c) => c.exitCode !== null && c.exitCode !== 0)?.exitCode ??
                  unpairedChildren[0]?.exitCode ??
                  null,
                executionStatus: unpairedHasError ? "failed" : unpairedChildren[0]?.status,
              }
            : {}),
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], callId),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (payloadType && CODEX_KNOWN_RESPONSE_ITEM_META_TYPES.has(payloadType)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "codex_response_item_meta",
          upstreamValue: payloadType,
          detail: `Codex response_item 元信息 (${payloadType})`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          payloadType ?? "unknown",
          `未在 Codex response_item 已知白名单中的类型 (${payloadType ?? "unknown"})`,
        );
      }
      continue;
    }

    markRawLineUnrecognized(
      rawRec,
      outerType,
      `未识别的 Codex rollout 顶层记录类型 (${outerType})`,
    );
  }

  // 补发无输出的 request_user_input
  for (const pending of pendingCalls.values()) {
    if (pending.resolved || pending.toolName !== "request_user_input") {
      continue;
    }
    const questions = parseCodexQuestions(pending.argsObj);
    const resolutionState: StructuredDecisionResolutionState = hasLaterHumanAdvancing(
      pending.lineNumber,
    )
      ? "abandoned_without_recorded_tool_result"
      : "pending_or_no_answer_recorded";
    draftItems.push({
      kind: "structured_user_decision",
      timestampIso: pending.timestampIso,
      decisionToolName: "request_user_input",
      toolCallId: pending.callId,
      questions,
      resolutionState,
      followupPromptExcerpt: null,
      sourceSpan: spanFromLines(lineIndex, [pending.lineNumber], pending.callId),
      rawLineNumbers: [pending.lineNumber],
    });
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  const dialect: TranscriptDialect = "codex.rollout.v2";

  return {
    harness: "codex",
    dialect,
    sessionId,
    cwd,
    gitBranch,
    modelId,
    sourceFile,
    knownStructuralGaps: [...CODEX_KNOWN_STRUCTURAL_GAPS],
    diagnostics,
    executionRecords,
    rawLines,
    draftItems,
  };
}
