/**
 * Antigravity CLI transcript_full.jsonl / transcript.jsonl 纯函数适配器（零 node:* 依赖）。
 * 重点解决：
 *  - <USER_REQUEST> 解包与尾部 <ADDITIONAL_METADATA> / <CONTEXT_SUMMARY> 剥离；
 *  - PLANNER_RESPONSE.tool_calls 中 ask_question 与紧随 GENERIC（A1:/A2: 回答）聚合为一等公民问答卡；
 *  - 其余 tool_calls 与 GENERIC 工具输出按顺序配对；
 *  - thinking 抽离为 reasoning_block，CHECKPOINT / SYSTEM_MESSAGE / ERROR_MESSAGE 精确留档。
 */

import type {
  RawJsonlLineRecord,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
} from "../core/schema.ts";
import {
  asString,
  asTimestampIso,
  buildParsedLineIndex,
  classifyToolKind,
  extractTouchedFilesFromArgs,
  isDecisionToolName,
  isRecord,
  makeInitialRawLineRecord,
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

interface PendingAntigravityCall {
  kind: "ask_question" | "tool";
  toolName: string;
  args: unknown;
  lineNumber: number;
  timestampIso: string | null;
  questions?: StructuredDecisionQuestion[];
  toolStepDraft?: AdapterDraftToolStep;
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
    // 超长提示词截断导致缺失闭合 </USER_REQUEST> 时保留完整剩余正文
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

/**
 * 解析 Antigravity `ask_question` 紧随的 GENERIC 回答正文（形如 `A1: ... \n A2: ...`）。
 * 自动区分「命中预设 option」与「用户手打自定义回答/自由备注」。
 */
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
      // 用户选择了 Other 或直接输入自由文本，保留为高置信 freeTextNote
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

export function parseAntigravityTranscript(
  jsonlText: string,
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  const lineIndex = buildParsedLineIndex(parsedLines);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let modelId: string | null = null;

  // 从路径猜测 brain/<uuid> 会话 ID
  const pathUuidMatch = /\/brain\/([0-9a-f-]{8,})\//i.exec(sourceFile);
  if (pathUuidMatch) {
    sessionId = pathUuidMatch[1]!;
  }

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

  const hasLaterHumanAdvancing = (afterLineNumber: number): boolean => {
    for (const l of parsedLines) {
      if (l.lineNumber > afterLineNumber && l.value && isAntigravityLineHumanAdvancing(l.value)) {
        return true;
      }
    }
    return false;
  };

  // 进入新用户轮次或下一轮规划时结算未闭环的残留调用，避免跨轮 FIFO 偏移串线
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

      // 尝试从工作区提示里提取 cwd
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
        rawRec.dispositionReason = "antigravity_empty_user_input";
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
      continue;
    }

    if (type === "GENERIC") {
      const status = (asString(val.status) ?? "").toUpperCase();
      if (status === "RUNNING" || status === "IN_PROGRESS" || status === "PENDING") {
        // 非终态进度行不消耗待配对工具队首
        rawRec.disposition = "removed_noise_or_meta";
        rawRec.dispositionReason = `antigravity_generic_non_terminal:${status}`;
        rawRec.dispositionDetail = `Antigravity 非终态 GENERIC 进度记录 (${status})，不消耗工具配对队列`;
        continue;
      }

      const rawContent = asString(val.content) ?? "";
      const errorText = asString(val.error) ?? "";
      const body = stripGenericTimestampsHeader(rawContent);
      const pending = pendingQueue.shift();

      if (pending && pending.kind === "ask_question") {
        const questions = pending.questions ?? [];
        const spanLines = [pending.lineNumber, line.lineNumber];
        const isGenericError =
          status === "ERROR" || status === "FAILED" || Boolean(errorText.trim());
        const hasStructuredPrefix = /^A\d+\s*:/m.test(body);
        const rejectionPattern =
          /^\s*(?:error\s*:\s*)?(?:the\s+)?user\s+(?:cancelled|canceled|rejected|declined|dismissed)\b/i;
        // 仅当状态为取消、出错附带取消说明，或无 A1: 前缀的简短系统拒绝回执时判拒绝；
        // 不因成功 A1: 回答正文提及“user rejected”而误杀真实回答。
        const isCancelledOrRejected =
          status === "CANCELLED" ||
          status === "CANCELED" ||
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
          status === "ERROR" ||
          status === "FAILED" ||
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

      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = "antigravity_unpaired_generic_step";
      rawRec.dispositionDetail = "未配对到前置 tool_call 的 GENERIC 记录";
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
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `antigravity_${type.toLowerCase()}`;
      rawRec.dispositionDetail =
        type === "CHECKPOINT"
          ? "Antigravity 会话压缩检查点（Compaction Checkpoint）"
          : type === "ERROR_MESSAGE"
            ? "Antigravity API/运行时错误事件"
            : "Antigravity 系统注入通知消息";
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: type.toLowerCase(),
        summary: `${type}: ${text.replace(/\s+/g, " ").slice(0, 84)}`,
        text,
        dispositionReason: `antigravity_${type.toLowerCase()}`,
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    rawRec.disposition = "removed_noise_or_meta";
    rawRec.dispositionReason = `antigravity_unmapped:${type}`;
  }

  // 补发无 GENERIC 回答的 ask_question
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

  return {
    harness: "antigravity",
    sessionId,
    cwd,
    gitBranch: null,
    modelId,
    sourceFile,
    knownStructuralGaps: [
      "Antigravity CLI 当前未单独结构化落盘计划审批或普通工具拒绝事件（ask_question 已一等公民支持）",
    ],
    rawLines,
    draftItems,
  };
}
