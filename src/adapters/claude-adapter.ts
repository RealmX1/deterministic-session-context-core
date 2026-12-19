/**
 * Claude Code transcript (.jsonl) 纯函数适配器（零 node:* 依赖）。
 */

import { sha256Digest } from "../core/crypto-and-canonical-json.ts";
import {
  isRealUserPrompt,
  legacyProgrammaticInjectionMarkerIn,
  parseProgrammaticPromptInjectionProvenanceBlock,
} from "../core/redaction-and-noise.ts";
import type {
  AdapterDiagnostic,
  RawJsonlLineRecord,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
  TranscriptDialect,
  UserPromptInputSegment,
} from "../core/schema.ts";
import {
  CLAUDE_KNOWN_CONTENT_BLOCK_TYPES,
  CLAUDE_KNOWN_METADATA_RECORD_TYPES,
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
  ParsedJsonlLine,
} from "./types.ts";

interface PendingClaudeToolUse {
  toolUseId: string;
  toolName: string;
  input: unknown;
  lineNumber: number;
  timestampIso: string | null;
  resolved: boolean;
  toolStepDraft?: AdapterDraftToolStep;
}

function extractQuestionsFromAskInput(input: unknown): StructuredDecisionQuestion[] {
  if (!isRecord(input) || !Array.isArray(input.questions)) {
    return [];
  }
  const questions: StructuredDecisionQuestion[] = [];
  for (let i = 0; i < input.questions.length; i += 1) {
    const raw = input.questions[i];
    if (!isRecord(raw)) {
      continue;
    }
    const questionText = asString(raw.question) ?? asString(raw.text) ?? `Question ${i + 1}`;
    const header = asString(raw.header);
    const multiSelect = raw.multiSelect === true || raw.is_multi_select === true;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options = rawOptions
      .map((opt) => {
        if (typeof opt === "string") {
          return { label: opt, description: null };
        }
        if (isRecord(opt)) {
          const label = asString(opt.label) ?? asString(opt.title) ?? "";
          if (!label) {
            return null;
          }
          return {
            label,
            description: asString(opt.description),
          };
        }
        return null;
      })
      .filter((x): x is { label: string; description: string | null } => x !== null);

    questions.push({
      id: asString(raw.id) ?? `q${i + 1}`,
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

/** 回合中途排队命令产出的 user_prompt 所带的 promptSource；Claude 自己的 user 记录不会出现这个值。 */
export const CLAUDE_MID_TURN_QUEUED_COMMAND_PROMPT_SOURCE = "mid_turn_queued_command";

// Claude Code 2.1.330+ PTY bracketed paste 包装精确解包（仅用于 Claude 来源）。
const CLAUDE_PASTED_OPEN_PREFIX = '<pasted_content id="';
const CLAUDE_PASTED_OPEN_SUFFIX = '">\n';
const CLAUDE_PASTED_ID_LENGTH = 4;
const CLAUDE_PASTED_MAX_ABSORBED_NEWLINES = 2;

function isClaudePastedId(candidate: string): boolean {
  if (candidate.length !== CLAUDE_PASTED_ID_LENGTH) {
    return false;
  }
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) {
      return false;
    }
  }
  return true;
}

/**
 * 按粘贴包装把 Claude 用户正文切成「键入」与「粘贴块」分段；各段拼接等于解包后的正文。
 * 不含任何粘贴块时返回 null。
 */
export function splitClaudeCodePastedContentSegments(
  text: string,
): UserPromptInputSegment[] | null {
  if (!text.includes(CLAUDE_PASTED_OPEN_PREFIX)) {
    return null;
  }
  const parts: UserPromptInputSegment[] = [];
  let hasBlock = false;
  let consumedUntil = 0;
  let searchFrom = 0;

  for (;;) {
    const openStart = text.indexOf(CLAUDE_PASTED_OPEN_PREFIX, searchFrom);
    if (openStart === -1) {
      break;
    }
    const idStart = openStart + CLAUDE_PASTED_OPEN_PREFIX.length;
    const id = text.slice(idStart, idStart + CLAUDE_PASTED_ID_LENGTH);
    if (
      !isClaudePastedId(id) ||
      !text.startsWith(CLAUDE_PASTED_OPEN_SUFFIX, idStart + CLAUDE_PASTED_ID_LENGTH)
    ) {
      searchFrom = idStart;
      continue;
    }
    const bodyStart = idStart + CLAUDE_PASTED_ID_LENGTH + CLAUDE_PASTED_OPEN_SUFFIX.length;
    const closeTag = `</pasted_content id="${id}">`;
    const closeTagStart = text.indexOf(`\n${closeTag}`, bodyStart - 1) + 1;
    if (closeTagStart === 0) {
      break;
    }

    let blockStart = openStart;
    for (
      let absorbed = 0;
      absorbed < CLAUDE_PASTED_MAX_ABSORBED_NEWLINES &&
      blockStart > consumedUntil &&
      text[blockStart - 1] === "\n";
      absorbed += 1
    ) {
      blockStart -= 1;
    }
    if (blockStart > consumedUntil) {
      parts.push({ origin: "typed", text: text.slice(consumedUntil, blockStart) });
    }

    consumedUntil = closeTagStart + closeTag.length;
    for (
      let absorbed = 0;
      absorbed < CLAUDE_PASTED_MAX_ABSORBED_NEWLINES && text[consumedUntil] === "\n";
      absorbed += 1
    ) {
      consumedUntil += 1;
    }

    parts.push({
      origin: "pasted_content_block",
      text: text.slice(bodyStart, Math.max(bodyStart, closeTagStart - 1)),
    });
    hasBlock = true;
    searchFrom = consumedUntil;
  }

  if (!hasBlock) {
    return null;
  }
  if (consumedUntil < text.length) {
    parts.push({ origin: "typed", text: text.slice(consumedUntil) });
  }
  return parts;
}

export function unwrapClaudeCodePastedContentWrappers(text: string): string {
  const segments = splitClaudeCodePastedContentSegments(text);
  return segments ? segments.map((segment) => segment.text).join("") : text;
}

function extractInlineUserInstructionAfterRejection(resultText: string): string | null {
  const patterns = [
    /To tell you how to proceed, the user said:\s*([\s\S]+)$/i,
    /the user said:\s*([\s\S]+)$/i,
    /User provided feedback:\s*([\s\S]+)$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(resultText);
    if (m && m[1]?.trim()) {
      return m[1].trim();
    }
  }
  return null;
}

interface ClaudeUserInput {
  text: string;
  /** 含粘贴块时的分段，拼接等于 text；不含时为 null。 */
  segments: UserPromptInputSegment[] | null;
}

function readClaudeTextContent(content: unknown): string | null {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const textBlocks: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      textBlocks.push(block.text);
    }
  }
  return textBlocks.length > 0 ? textBlocks.join("\n\n") : null;
}

function buildClaudeUserInput(baseText: string, pastedContents: unknown): ClaudeUserInput {
  const segments = splitClaudeCodePastedContentSegments(baseText);
  const unwrappedBase = segments ? segments.map((segment) => segment.text).join("") : baseText;

  // 解包 Claude Code 的 pastedContents 附件（若存在）
  if (isRecord(pastedContents)) {
    const extras: string[] = [];
    for (const val of Object.values(pastedContents)) {
      if (isRecord(val) && typeof val.content === "string" && val.content.trim()) {
        extras.push(val.content.trim());
      } else if (typeof val === "string" && val.trim()) {
        extras.push(val.trim());
      }
    }
    if (extras.length > 0) {
      const withExtras: UserPromptInputSegment[] = segments
        ? [...segments]
        : [{ origin: "typed", text: unwrappedBase }];
      for (const extra of extras) {
        withExtras.push({ origin: "typed", text: "\n\n" });
        withExtras.push({ origin: "pasted_content_block", text: extra });
      }
      return { text: `${unwrappedBase}\n\n${extras.join("\n\n")}`, segments: withExtras };
    }
  }
  return { text: unwrappedBase, segments };
}

function extractUserInputFromClaudeRecord(record: Record<string, unknown>): ClaudeUserInput | null {
  const message = isRecord(record.message) ? record.message : null;
  if (!message) {
    return null;
  }
  const baseText = readClaudeTextContent(message.content);
  if (baseText === null) {
    return null;
  }
  return buildClaudeUserInput(baseText, record.pastedContents);
}

function extractUserTextFromClaudeRecord(record: Record<string, unknown>): string | null {
  return extractUserInputFromClaudeRecord(record)?.text ?? null;
}

function isClaudeRecordHumanConversationAdvancing(record: Record<string, unknown>): boolean {
  const type = asString(record.type);
  if (type === "assistant") {
    return record.isSidechain !== true;
  }
  if (type !== "user" || record.isMeta === true || record.isSidechain === true) {
    return false;
  }
  const originKind = isRecord(record.origin) ? asString(record.origin.kind) : null;
  if (originKind && originKind !== "human") {
    return false;
  }
  const text = extractUserTextFromClaudeRecord(record);
  if (text === null || !text.trim()) {
    // 纯 tool_result 或空内容不算推进人类对话
    return false;
  }
  const declared = parseProgrammaticPromptInjectionProvenanceBlock(text);
  if (declared) {
    return (
      declared.fields.intent_extraction_treatment === "user_authored_delivered_programmatically" &&
      isRealUserPrompt(declared.body)
    );
  }
  if (legacyProgrammaticInjectionMarkerIn(text)) {
    return false;
  }
  return isRealUserPrompt(text);
}

function parseClaudeAskToolResult(
  questions: StructuredDecisionQuestion[],
  toolUseResult: unknown,
  toolResultText: string,
): boolean {
  const resultRec = isRecord(toolUseResult) ? toolUseResult : null;
  const answersObj = resultRec && isRecord(resultRec.answers) ? resultRec.answers : null;
  const annotationsObj =
    resultRec && isRecord(resultRec.annotations) ? resultRec.annotations : null;

  // 若 toolUseResult 携带更完整 questions，补齐之
  if (questions.length === 0 && resultRec && Array.isArray(resultRec.questions)) {
    const recovered = extractQuestionsFromAskInput(resultRec);
    for (const q of recovered) {
      questions.push(q);
    }
  }

  let hasStructuredAnswer = false;
  for (const q of questions) {
    const ansVal = answersObj?.[q.questionText];
    if (typeof ansVal === "string" && ansVal.trim()) {
      hasStructuredAnswer = true;
      q.rawAnswerText = ansVal.trim();
      if (ansVal.trim().toLowerCase() !== "(notes only)") {
        if (q.multiSelect) {
          const matched = matchOptionLabelsFromAnswerText(ansVal, q.options, true);
          q.selectedOptionLabels = matched.selectedLabels;
          if (matched.freeTextRemainder && !q.freeTextNote) {
            q.freeTextNote = matched.freeTextRemainder;
          }
        } else {
          q.selectedOptionLabels = [ansVal.trim()];
        }
      }
    } else if (Array.isArray(ansVal)) {
      const list = ansVal.map((x) => String(x).trim()).filter(Boolean);
      if (list.length > 0) {
        hasStructuredAnswer = true;
      }
      q.selectedOptionLabels = list;
      q.rawAnswerText = list.join(", ");
    }

    const ann = annotationsObj?.[q.questionText];
    if (isRecord(ann) && typeof ann.notes === "string" && ann.notes.trim()) {
      hasStructuredAnswer = true;
      q.freeTextNote = q.freeTextNote ? `${q.freeTextNote}\n${ann.notes.trim()}` : ann.notes.trim();
    } else if (typeof ann === "string" && ann.trim()) {
      hasStructuredAnswer = true;
      q.freeTextNote = q.freeTextNote ? `${q.freeTextNote}\n${ann.trim()}` : ann.trim();
    }
  }

  // 兜底：若结构化 toolUseResult 缺失，从 toolResultText 提取自由说明
  if (
    !hasStructuredAnswer &&
    questions.every((q) => q.selectedOptionLabels.length === 0 && !q.freeTextNote) &&
    toolResultText.trim()
  ) {
    if (questions[0]) {
      questions[0].rawAnswerText = toolResultText.trim();
    }
  }
  return hasStructuredAnswer;
}

export function parseClaudeTranscript(
  jsonlText: string,
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  const lineIndex = buildParsedLineIndex(parsedLines);
  const lineNumberToParsedIdx = new Map<number, number>();
  for (let idx = 0; idx < parsedLines.length; idx += 1) {
    lineNumberToParsedIdx.set(parsedLines[idx]!.lineNumber, idx);
  }
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];
  const diagnostics: AdapterDiagnostic[] = [];
  let sawStreamJsonEnvelope = false;

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let modelId: string | null = null;

  // 预扫描：记录每行对应的 assistant tool_use 名字列表，用于跨行识别伴随工具的过渡/分析文本
  const lineAssistantToolNames = new Map<number, string[]>();
  const lineIsHumanTurnBoundary = new Set<number>();

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.timestamp);
    const rawRec = makeInitialRawLineRecord(line, type, ts);
    rawLines.push(rawRec);

    if (!sessionId) {
      sessionId = asString(val.sessionId) ?? asString(val.session_id);
    }
    if (!cwd) {
      cwd = asString(val.cwd);
    }
    if (!gitBranch) {
      gitBranch = asString(val.gitBranch);
    }
    if (!modelId && typeof val.model === "string") {
      modelId = asString(val.model);
    }

    if (type === "assistant" && val.isSidechain !== true) {
      const msg = isRecord(val.message) ? val.message : null;
      if (!modelId && msg) {
        modelId = asString(msg.model);
      }
      if (msg && Array.isArray(msg.content)) {
        const names: string[] = [];
        for (const block of msg.content) {
          if (isRecord(block) && block.type === "tool_use" && typeof block.name === "string") {
            names.push(block.name);
          }
        }
        if (names.length > 0) {
          lineAssistantToolNames.set(line.lineNumber, names);
        }
      }
    } else if (type === "user" && val.isSidechain !== true && val.isMeta !== true) {
      const msg = isRecord(val.message) ? val.message : null;
      const isToolResultOnly =
        msg !== null &&
        Array.isArray(msg.content) &&
        msg.content.length > 0 &&
        msg.content.every((b) => isRecord(b) && b.type === "tool_result");
      if (!isToolResultOnly) {
        lineIsHumanTurnBoundary.add(line.lineNumber);
      }
    }
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  // 辅助函数：从某个 assistant 行号向后查找到下一个 user 或新 assistant 消息之前是否伴随工具调用
  const findFollowingToolNamesForAssistantLine = (
    idxInParsed: number,
  ): { toolNames: string[]; precedesDecision: boolean } => {
    const selfLine = parsedLines[idxInParsed]!;
    const toolNames: string[] = [...(lineAssistantToolNames.get(selfLine.lineNumber) ?? [])];
    // 当前行自身已携带 tool_use 时无需跨行探测，避免穿透 tool_result 误吞后续轮次的决策工具
    if (toolNames.length > 0) {
      return {
        toolNames,
        precedesDecision: toolNames.some((name) => isDecisionToolName(name)),
      };
    }

    const selfMsgId = isRecord(selfLine.value?.message)
      ? asString(selfLine.value!.message.id)
      : null;

    for (let j = idxInParsed + 1; j < parsedLines.length; j += 1) {
      const next = parsedLines[j]!;
      const nv = next.value;
      if (!nv || nv.isSidechain === true) {
        continue;
      }
      const nType = asString(nv.type);
      if (nType === "user" || lineIsHumanTurnBoundary.has(next.lineNumber)) {
        break;
      }
      if (nType === "assistant") {
        const nextTools = lineAssistantToolNames.get(next.lineNumber);
        const nMsg = isRecord(nv.message) ? nv.message : null;
        const nMsgId = nMsg ? asString(nMsg.id) : null;
        const hasNextText =
          nMsg !== null &&
          Array.isArray(nMsg.content) &&
          nMsg.content.some(
            (b) => isRecord(b) && b.type === "text" && typeof b.text === "string" && b.text.trim(),
          );
        if (nextTools && nextTools.length > 0) {
          toolNames.push(...nextTools);
          break;
        }
        if (hasNextText && (!selfMsgId || nMsgId !== selfMsgId)) {
          break;
        }
      }
    }

    const precedesDecision = toolNames.some((name) => isDecisionToolName(name));
    return { toolNames, precedesDecision };
  };

  const pendingToolUses = new Map<string, PendingClaudeToolUse>();
  let pendingPlanRejectionForFollowup: {
    planCallId: string | null;
    active: boolean;
  } = { planCallId: null, active: false };

  // 回合中途被吸收的排队命令只落成 attachment 记录；同一条命令若也落成 user 记录，以 user 记录为准。
  const userRecordUuids = new Set<string>();
  for (const parsedLine of parsedLines) {
    const candidate = parsedLine.value;
    if (candidate && candidate.type === "user" && typeof candidate.uuid === "string") {
      userRecordUuids.add(candidate.uuid);
    }
  }

  for (let i = 0; i < parsedLines.length; i += 1) {
    const line = parsedLines[i]!;
    const val = line.value;
    if (!val) {
      continue;
    }
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.timestamp);
    const uuid = asString(val.uuid) ?? `line-${line.lineNumber}`;

    const isKnownClaudeType =
      type === "user" ||
      type === "assistant" ||
      type === "result" ||
      CLAUDE_KNOWN_METADATA_RECORD_TYPES.has(type);

    if (val.isSidechain === true) {
      if (!isKnownClaudeType) {
        markRawLineUnrecognized(
          rawRec,
          type,
          `带 sidechain 标记但未在 Claude 已知白名单中的记录类型 (${type})`,
        );
        continue;
      }
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_sidechain_subagent",
        detail: "Claude Code 子代理 sidechain 记录，非主会话直接交互",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "sidechain",
        summary: `子代理 sidechain (${type})`,
        text: rawRec.rawPreview,
        dispositionReason: "claude_sidechain_subagent",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (val.isMeta === true) {
      if (!isKnownClaudeType) {
        markRawLineUnrecognized(
          rawRec,
          type,
          `带 isMeta 标记但未在 Claude 已知白名单中的记录类型 (${type})`,
        );
        continue;
      }
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_meta_record",
        detail: "Claude Code isMeta=true 系统注入元消息",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "meta",
        summary: `Claude 元消息 (${type})`,
        text: rawRec.rawPreview,
        dispositionReason: "claude_meta_record",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (type === "system" && val.subtype === "init") {
      sawStreamJsonEnvelope = true;
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_stream_json_init",
        detail: "Claude Code stream-json 会话初始化元数据",
      });
      continue;
    }

    if (type === "result") {
      sawStreamJsonEnvelope = true;
      const isError = val.is_error === true;
      const terminalReason = asString(val.terminal_reason);
      const subtype = asString(val.subtype);
      const resultText = asString(val.result) ?? "";
      const authPattern =
        /not logged in|please run \/login|authentication[_ ]required|login required|unauthorized|invalid api key|oauth/i;

      if (isError) {
        const isAuthFailure =
          authPattern.test(resultText) || terminalReason === "authentication_required";
        const subcode = isAuthFailure
          ? "authentication_required"
          : (terminalReason ?? subtype ?? "result_error");
        diagnostics.push({
          code: "harness_unavailable",
          subcode,
          severity: "error",
          message: isAuthFailure
            ? `Claude Code 认证不可用：${resultText || "authentication required"}`
            : `Claude Code stream-json 返回终态错误 (${subcode})：${resultText || "unknown error"}`,
          lineNumbers: [line.lineNumber],
          details: {
            terminalReason,
            subtype,
            isError: true,
            resultExcerpt: resultText.slice(0, 300),
          },
        });
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_harness_unavailable",
          upstreamValue: subcode,
          detail: isAuthFailure
            ? "Claude Code 认证失败（harness_unavailable / authentication_required），不可作为正常会话评分"
            : `Claude Code stream-json 终态错误 (${subcode})`,
        });
        continue;
      }

      if (resultText.trim()) {
        const trimmed = resultText.trim();
        const duplicateOfLastAssistant = draftItems.some(
          (item) => item.kind === "assistant_message" && item.text.trim() === trimmed,
        );
        if (!duplicateOfLastAssistant) {
          draftItems.push({
            kind: "assistant_message",
            timestampIso: ts,
            text: trimmed,
            nativePhase: "final_answer",
            accompaniedToolNames: [],
            precedesDecisionTool: false,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }
      }

      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_stream_json_result_envelope",
        detail: "Claude Code stream-json 结果封装（正文已在前序消息记录）",
      });
      continue;
    }

    // 用户在 agent 回合进行中发出的消息：Claude Code 不写 user 记录，只写一条
    // attachment(queued_command)，并以 system-reminder 的形式并入当前回合。
    const queuedCommand =
      type === "attachment" &&
      isRecord(val.attachment) &&
      asString(val.attachment.type) === "queued_command"
        ? val.attachment
        : null;
    if (queuedCommand) {
      const queuedOriginKind = isRecord(queuedCommand.origin)
        ? asString(queuedCommand.origin.kind)
        : null;
      const queuedCommandMode = asString(queuedCommand.commandMode);
      const queuedBaseText = readClaudeTextContent(queuedCommand.prompt);
      // 排队记录的 isMeta 挂在 attachment 上，外层记录没有，上面的外层 isMeta 检查拦不到。
      const isQueuedMeta = queuedCommand.isMeta === true;
      const isHumanSentPromptMode =
        queuedCommandMode === "prompt" &&
        (queuedOriginKind === "human" ||
          (queuedOriginKind === null && queuedCommand.humanTurn === true));
      const isHumanPrompt = isHumanSentPromptMode && !isQueuedMeta;
      if (!isHumanPrompt || queuedBaseText === null || !queuedBaseText.trim()) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_queued_command_not_human_prompt",
          upstreamValue:
            isHumanSentPromptMode && isQueuedMeta
              ? "isMeta"
              : (queuedOriginKind ?? queuedCommandMode ?? "unknown"),
          detail: `排队命令不是人类发出的 prompt（commandMode=${queuedCommandMode ?? "?"}，origin.kind=${queuedOriginKind ?? "?"}${isQueuedMeta ? "，isMeta=true" : ""}）`,
        });
        continue;
      }
      const queuedSourceUuid = asString(queuedCommand.source_uuid);
      if (queuedSourceUuid && userRecordUuids.has(queuedSourceUuid)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_duplicate_envelope",
          reasonCode: "claude_queued_command_duplicate_of_user_record",
          detail: "同一条排队命令已另有 user 记录，以 user 记录为准",
        });
        continue;
      }
      const queuedInput = buildClaudeUserInput(queuedBaseText, null);
      const queuedDeclared = parseProgrammaticPromptInjectionProvenanceBlock(queuedInput.text);
      if (!queuedDeclared && !isRealUserPrompt(queuedInput.text)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_non_prompt_system_wrapper",
          detail: "本地命令包裹、系统提醒或非真实用户意图前缀",
        });
        draftItems.push({
          kind: "system_event",
          timestampIso: ts,
          systemKind: "system_wrapper",
          summary: queuedInput.text.replace(/\s+/g, " ").slice(0, 90),
          text: queuedInput.text,
          dispositionReason: "claude_non_prompt_system_wrapper",
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }
      draftItems.push({
        kind: "user_prompt",
        timestampIso: ts,
        text: queuedInput.text,
        inputSegments: queuedInput.segments ?? undefined,
        promptSource: CLAUDE_MID_TURN_QUEUED_COMMAND_PROMPT_SOURCE,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (type !== "user" && type !== "assistant") {
      if (CLAUDE_KNOWN_METADATA_RECORD_TYPES.has(type)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_lifecycle_metadata",
          upstreamValue: type,
          detail: `Claude Code 生命周期/状态记录 (${type})`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          type,
          `未在 Claude 已知白名单中的上游记录类型 (${type})`,
        );
      }
      continue;
    }

    const message = isRecord(val.message) ? val.message : null;
    if (!message) {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_missing_message_payload",
        detail: "Claude 记录缺少 message 负载",
      });
      continue;
    }

    if (type === "assistant") {
      // 只要主会话进入新的 assistant 输出，就清除待匹配的 plan 拒绝后续状态，防止跨轮误劫持
      pendingPlanRejectionForFollowup.active = false;

      const content = message.content;
      if (typeof content === "string" && content.trim()) {
        const follow = findFollowingToolNamesForAssistantLine(i);
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: content.trim(),
          nativePhase: null,
          accompaniedToolNames: follow.toolNames,
          precedesDecisionTool: follow.precedesDecision,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (!Array.isArray(content)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_empty_assistant_content",
          detail: "Claude assistant 记录内容为空",
        });
        continue;
      }

      const draftCountBeforeAssistant = draftItems.length;
      const pendingCountBeforeAssistant = pendingToolUses.size;
      const textParts: string[] = [];
      const deferredToolSteps: AdapterDraftToolStep[] = [];
      for (const block of content) {
        if (!isRecord(block)) {
          continue;
        }
        const bType = asString(block.type);
        if (bType === "thinking") {
          const thinkingText = asString(block.thinking) ?? asString(block.text) ?? "";
          if (thinkingText.trim()) {
            draftItems.push({
              kind: "reasoning_block",
              timestampIso: ts,
              summary: summarizeReasoningText(thinkingText),
              text: thinkingText,
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${uuid}#thinking`),
              rawLineNumbers: [line.lineNumber],
            });
          } else if (typeof block.signature === "string" || typeof block.data === "string") {
            draftItems.push({
              kind: "opaque_reasoning",
              timestampIso: ts,
              ciphertextDigest: sha256Digest(
                asString(block.data) ?? asString(block.signature) ?? line.rawLine,
              ),
              sourceRef: `claude:L${line.lineNumber}`,
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${uuid}#opaque-thinking`),
              rawLineNumbers: [line.lineNumber],
            });
          }
        } else if (bType === "redacted_thinking") {
          draftItems.push({
            kind: "opaque_reasoning",
            timestampIso: ts,
            ciphertextDigest: sha256Digest(asString(block.data) ?? line.rawLine),
            sourceRef: `claude:L${line.lineNumber}`,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${uuid}#redacted-thinking`),
            rawLineNumbers: [line.lineNumber],
          });
        } else if (bType === "text" && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (bType === "tool_use") {
          const toolUseId = asString(block.id) ?? `${uuid}#tool-${line.lineNumber}`;
          const toolName = asString(block.name) ?? "unknown_tool";
          const input = block.input;
          const pending: PendingClaudeToolUse = {
            toolUseId,
            toolName,
            input,
            lineNumber: line.lineNumber,
            timestampIso: ts,
            resolved: false,
          };

          if (toolName !== "AskUserQuestion" && toolName !== "ExitPlanMode") {
            const step: AdapterDraftToolStep = {
              kind: "tool_step",
              timestampIso: ts,
              toolCallId: toolUseId,
              toolName,
              toolKind: classifyToolKind(toolName),
              targetSummary: summarizeToolTarget(toolName, input),
              touchedFiles: extractTouchedFilesFromArgs(input),
              inputText: stringifyCompact(input),
              outputText: "",
              hasError: false,
              resultLineNumber: null,
              sourceSpan: spanFromLines(lineIndex, [line.lineNumber], toolUseId),
              rawLineNumbers: [line.lineNumber],
            };
            pending.toolStepDraft = step;
            deferredToolSteps.push(step);
          }

          pendingToolUses.set(toolUseId, pending);
        } else if (!bType || !CLAUDE_KNOWN_CONTENT_BLOCK_TYPES.has(bType)) {
          rawRec.unrecognizedContentBlocks += 1;
        }
      }

      // 先落分析/回复文本再落同条伴随工具，确保 Level 0 叙述排在工具过程组之前
      if (textParts.length > 0) {
        const follow = findFollowingToolNamesForAssistantLine(i);
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: textParts.join("\n\n"),
          nativePhase: null,
          accompaniedToolNames: follow.toolNames,
          precedesDecisionTool: follow.precedesDecision,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
          rawLineNumbers: [line.lineNumber],
        });
      }
      for (const step of deferredToolSteps) {
        draftItems.push(step);
      }
      if (
        draftItems.length === draftCountBeforeAssistant &&
        pendingToolUses.size === pendingCountBeforeAssistant &&
        rawRec.unrecognizedContentBlocks === 0
      ) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "claude_empty_assistant_content",
          detail: "Claude assistant 内容数组无文本/工具语义项（空数组或仅含已知非文本块）",
        });
      }
      continue;
    }

    // type === "user"
    const content = message.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        const bType = asString(block.type);
        if (!bType || !CLAUDE_KNOWN_CONTENT_BLOCK_TYPES.has(bType)) {
          rawRec.unrecognizedContentBlocks += 1;
        }
      }
    }
    const toolResultBlocks = Array.isArray(content)
      ? content.filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "tool_result")
      : [];

    if (toolResultBlocks.length > 0) {
      const toolDenialKind = asString(val.toolDenialKind);
      const toolUseResult = val.toolUseResult;

      for (const tr of toolResultBlocks) {
        const toolUseId = asString(tr.tool_use_id);
        const pending = toolUseId ? pendingToolUses.get(toolUseId) : undefined;
        const isError = tr.is_error === true;
        const resultText =
          typeof tr.content === "string"
            ? tr.content
            : Array.isArray(tr.content)
              ? tr.content
                  .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
                  .filter(Boolean)
                  .join("\n")
              : stringifyCompact(tr.content);

        const isPermissionRuleDenied = toolDenialKind === "permission-rule";
        const isUserRejected =
          !isPermissionRuleDenied &&
          (toolDenialKind === "user-rejected" ||
            toolUseResult === "User rejected tool use" ||
            (isError &&
              /^\s*(?:The user doesn't want to proceed with this tool use|User rejected tool use|Tool use rejected by user)/i.test(
                resultText,
              )));

        if (pending) {
          pending.resolved = true;
        }

        const toolName = pending?.toolName ?? "unknown_tool";
        const spanLines = pending ? [pending.lineNumber, line.lineNumber] : [line.lineNumber];

        if (toolName === "AskUserQuestion") {
          pendingPlanRejectionForFollowup.active = false;
          const questions = extractQuestionsFromAskInput(pending?.input);
          let resolutionState: StructuredDecisionResolutionState = "answered";
          let followupExcerpt: string | null = null;
          if (isUserRejected) {
            resolutionState = "user_rejected_without_answering";
            followupExcerpt = extractInlineUserInstructionAfterRejection(resultText);
          } else {
            const hasStructured = parseClaudeAskToolResult(questions, toolUseResult, resultText);
            if (isError && !hasStructured) {
              // 工具执行错误且无结构化回答，不能误标为已作答
              for (const q of questions) {
                q.rawAnswerText = null;
              }
              resolutionState = "abandoned_without_recorded_tool_result";
            }
          }
          draftItems.push({
            kind: "structured_user_decision",
            timestampIso: ts ?? pending?.timestampIso ?? null,
            decisionToolName: "AskUserQuestion",
            toolCallId: toolUseId,
            questions,
            resolutionState,
            followupPromptExcerpt: followupExcerpt,
            sourceSpan: spanFromLines(lineIndex, spanLines, toolUseId ?? uuid),
            rawLineNumbers: spanLines,
          });
          continue;
        }

        if (toolName === "ExitPlanMode") {
          const planFromInput = isRecord(pending?.input) ? asString(pending?.input.plan) : null;
          const resultRec = isRecord(toolUseResult) ? toolUseResult : null;
          const planFromResult = resultRec ? asString(resultRec.plan) : null;
          const filePath = resultRec ? asString(resultRec.filePath) : null;
          const planText = planFromResult ?? planFromInput;

          if (isUserRejected) {
            const inlineInstruction = extractInlineUserInstructionAfterRejection(resultText);
            draftItems.push({
              kind: "plan_lifecycle_event",
              timestampIso: ts ?? pending?.timestampIso ?? null,
              stage: "rejected",
              toolCallId: toolUseId,
              planText,
              planFilePath: filePath,
              approvalEvidence: resultText.slice(0, 300),
              followupInstructionText: null,
              sourceSpan: spanFromLines(lineIndex, spanLines, toolUseId ?? uuid),
              rawLineNumbers: spanLines,
            });
            if (inlineInstruction) {
              // 拒绝工具输出本身已携带用户内联修改意见，直接落档并关闭挂起状态
              pendingPlanRejectionForFollowup = { planCallId: null, active: false };
              draftItems.push({
                kind: "plan_lifecycle_event",
                timestampIso: ts ?? pending?.timestampIso ?? null,
                stage: "rejected_followup",
                toolCallId: toolUseId,
                planText: null,
                planFilePath: filePath,
                approvalEvidence: null,
                followupInstructionText: inlineInstruction,
                sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${toolUseId ?? uuid}#inline-followup`),
                rawLineNumbers: [line.lineNumber],
              });
            } else {
              pendingPlanRejectionForFollowup = { planCallId: toolUseId, active: true };
            }
          } else if (
            !isError &&
            (resultText.includes("User has approved your plan") ||
              planFromResult !== null ||
              filePath !== null)
          ) {
            pendingPlanRejectionForFollowup.active = false;
            draftItems.push({
              kind: "plan_lifecycle_event",
              timestampIso: ts ?? pending?.timestampIso ?? null,
              stage: "approved",
              toolCallId: toolUseId,
              planText,
              planFilePath: filePath,
              approvalEvidence: resultText.slice(0, 300),
              followupInstructionText: null,
              sourceSpan: spanFromLines(lineIndex, spanLines, toolUseId ?? uuid),
              rawLineNumbers: spanLines,
            });
          } else {
            pendingPlanRejectionForFollowup.active = false;
            draftItems.push({
              kind: "plan_lifecycle_event",
              timestampIso: ts ?? pending?.timestampIso ?? null,
              stage: "proposed",
              toolCallId: toolUseId,
              planText,
              planFilePath: filePath,
              approvalEvidence: resultText.slice(0, 300),
              followupInstructionText: null,
              sourceSpan: spanFromLines(lineIndex, spanLines, toolUseId ?? uuid),
              rawLineNumbers: spanLines,
            });
          }
          continue;
        }

        // 普通工具被用户主动拒绝（排除 permission-rule 自动拦截与非 error 正常返回）
        if (isUserRejected && !isPermissionRuleDenied) {
          pendingPlanRejectionForFollowup.active = false;
          draftItems.push({
            kind: "tool_rejection_event",
            timestampIso: ts,
            toolCallId: toolUseId,
            toolName,
            toolInputSummary: pending ? summarizeToolTarget(toolName, pending.input) : null,
            rejectionText: resultText.trim(),
            sourceSpan: spanFromLines(lineIndex, spanLines, toolUseId ?? uuid),
            rawLineNumbers: spanLines,
          });
        }

        // 回填普通 tool_step 输出
        if (pending?.toolStepDraft) {
          pending.toolStepDraft.outputText = resultText;
          pending.toolStepDraft.hasError = isError || isUserRejected;
          pending.toolStepDraft.resultLineNumber = line.lineNumber;
          pending.toolStepDraft.rawLineNumbers.push(line.lineNumber);
          pending.toolStepDraft.sourceSpan = spanFromLines(
            lineIndex,
            pending.toolStepDraft.rawLineNumbers,
            pending.toolUseId,
          );
        } else {
          draftItems.push({
            kind: "tool_step",
            timestampIso: ts,
            toolCallId: toolUseId,
            toolName,
            toolKind: classifyToolKind(toolName),
            targetSummary: toolName,
            touchedFiles: [],
            inputText: "",
            outputText: resultText,
            hasError: isError,
            resultLineNumber: line.lineNumber,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], toolUseId ?? uuid),
            rawLineNumbers: [line.lineNumber],
          });
        }
      }

      // 若同一 user 记录还伴随真实 text 块（如拒绝附注或混排消息），不丢弃继续处理
      const trailingUserText = extractUserTextFromClaudeRecord(val);
      if (!trailingUserText || !trailingUserText.trim()) {
        continue;
      }
    }

    // 普通用户消息
    const userInput = extractUserInputFromClaudeRecord(val);
    const userText = userInput?.text ?? null;
    if (!userInput || !userText || !userText.trim()) {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_empty_user_message",
        detail: "Claude user 记录无有效文本正文",
      });
      continue;
    }

    const originKind = isRecord(val.origin) ? asString(val.origin.kind) : null;
    const promptSource = asString(val.promptSource);
    const declared = parseProgrammaticPromptInjectionProvenanceBlock(userText);

    if (originKind && originKind !== "human") {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_non_human_origin",
        upstreamValue: originKind,
        detail: `origin.kind=${originKind}（非人类直接发送）`,
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: `origin_${originKind}`,
        summary: `非人类来源消息 (${originKind})`,
        text: userText,
        dispositionReason: `claude_non_human_origin:${originKind}`,
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (!declared && !isRealUserPrompt(userText)) {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "claude_non_prompt_system_wrapper",
        detail: "本地命令包裹、系统提醒或非真实用户意图前缀",
      });
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "system_wrapper",
        summary: userText.replace(/\s+/g, " ").slice(0, 90),
        text: userText,
        dispositionReason: "claude_non_prompt_system_wrapper",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    const unwrapped = splitKanbanWorkspacePreamble(userText);
    if (unwrapped.preamble) {
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "kanban_workspace_preamble",
        summary: "Kanban Task Workspace 工作区注入指引（已与真实 # Task 正文拆分）",
        text: unwrapped.preamble,
        dispositionReason: "kanban_workspace_preamble_unwrapped",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${uuid}#preamble`),
        rawLineNumbers: [line.lineNumber],
      });
    }

    const finalText = unwrapped.taskBody;
    const isMachineDeclared =
      (declared !== null &&
        declared.fields.intent_extraction_treatment !==
          "user_authored_delivered_programmatically") ||
      legacyProgrammaticInjectionMarkerIn(finalText) !== null;

    if (pendingPlanRejectionForFollowup.active && !isMachineDeclared) {
      pendingPlanRejectionForFollowup.active = false;
      draftItems.push({
        kind: "plan_lifecycle_event",
        timestampIso: ts,
        stage: "rejected_followup",
        toolCallId: pendingPlanRejectionForFollowup.planCallId,
        planText: null,
        planFilePath: null,
        approvalEvidence: null,
        followupInstructionText: finalText,
        ...(!unwrapped.preamble && userInput.segments
          ? { followupInstructionSegments: userInput.segments }
          : {}),
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
    } else {
      draftItems.push({
        kind: "user_prompt",
        timestampIso: ts,
        text: finalText,
        inputSegments: !unwrapped.preamble && userInput.segments ? userInput.segments : undefined,
        rawTextBeforeUnwrap: unwrapped.preamble ? userText : undefined,
        promptSource,
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
    }
  }

  // 补发无 tool_result 的 AskUserQuestion / ExitPlanMode
  for (const pending of pendingToolUses.values()) {
    if (pending.resolved) {
      continue;
    }
    if (pending.toolName !== "AskUserQuestion" && pending.toolName !== "ExitPlanMode") {
      continue;
    }
    const callIdx = lineNumberToParsedIdx.get(pending.lineNumber) ?? -1;
    let hasAdvancedAfter = false;
    let followupExcerpt: string | null = null;
    for (let k = callIdx + 1; k < parsedLines.length; k += 1) {
      const nextVal = parsedLines[k]!.value;
      if (!nextVal) {
        continue;
      }
      if (isClaudeRecordHumanConversationAdvancing(nextVal)) {
        hasAdvancedAfter = true;
        if (asString(nextVal.type) === "user" && !followupExcerpt) {
          const t = extractUserTextFromClaudeRecord(nextVal);
          if (t && isRealUserPrompt(t)) {
            followupExcerpt = t.trim().slice(0, 400);
          }
        }
        break;
      }
    }

    if (pending.toolName === "AskUserQuestion") {
      draftItems.push({
        kind: "structured_user_decision",
        timestampIso: pending.timestampIso,
        decisionToolName: "AskUserQuestion",
        toolCallId: pending.toolUseId,
        questions: extractQuestionsFromAskInput(pending.input),
        resolutionState: hasAdvancedAfter
          ? "abandoned_without_recorded_tool_result"
          : "pending_or_no_answer_recorded",
        followupPromptExcerpt: followupExcerpt,
        sourceSpan: spanFromLines(lineIndex, [pending.lineNumber], pending.toolUseId),
        rawLineNumbers: [pending.lineNumber],
      });
    } else {
      const planText = isRecord(pending.input) ? asString(pending.input.plan) : null;
      draftItems.push({
        kind: "plan_lifecycle_event",
        timestampIso: pending.timestampIso,
        stage: hasAdvancedAfter ? "proposed_without_recorded_verdict" : "proposed",
        toolCallId: pending.toolUseId,
        planText,
        planFilePath: null,
        approvalEvidence: followupExcerpt,
        followupInstructionText: null,
        sourceSpan: spanFromLines(lineIndex, [pending.lineNumber], pending.toolUseId),
        rawLineNumbers: [pending.lineNumber],
      });
    }
  }

  // 按原始起始行号排序，保证时间线与转录严格一致
  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  const dialect: TranscriptDialect = sawStreamJsonEnvelope
    ? "claude.stream-json.v1"
    : "claude.native.v1";

  return {
    harness: "claude",
    dialect,
    sessionId,
    cwd,
    gitBranch,
    modelId,
    sourceFile,
    knownStructuralGaps: [],
    diagnostics,
    rawLines,
    draftItems,
  };
}
