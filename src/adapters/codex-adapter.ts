/**
 * Codex rollout transcript (.jsonl) 纯函数适配器（零 node:* 依赖）。
 * 兼容新旧 rollout 格式，优先使用 event_msg:user_message 与原生 phase 标记，
 * 按出现次数抵消 response_item 重复 envelope，并如实记录结构性缺口。
 */

import {
  isRealUserPrompt,
  normalizePromptForDedup,
  parseProgrammaticPromptInjectionProvenanceBlock,
} from "../core/redaction-and-noise.ts";
import type {
  RawJsonlLineRecord,
  StructuredDecisionQuestion,
  StructuredDecisionResolutionState,
} from "../core/schema.ts";
import {
  asString,
  asTimestampIso,
  classifyToolKind,
  extractTouchedFilesFromArgs,
  isDecisionToolName,
  isRecord,
  makeInitialRawLineRecord,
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

function safeParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) {
    return raw;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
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
): void {
  const parsed = safeParseJsonObject(outputRaw);
  const answersMap = parsed && isRecord(parsed.answers) ? parsed.answers : null;
  if (!answersMap) {
    const text = stringifyCompact(outputRaw, 4000).trim();
    if (text && questions[0]) {
      questions[0].rawAnswerText = text;
    }
    return;
  }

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
        q.rawAnswerText = rawList.join(", ");
        if (inlineNotes.length > 0 && !q.freeTextNote) {
          q.freeTextNote = inlineNotes.join("\n");
        }
      } else if (typeof entry.answer === "string" && entry.answer.trim()) {
        q.selectedOptionLabels = [entry.answer.trim()];
        q.rawAnswerText = entry.answer.trim();
      }
      const note = asString(entry.user_note) ?? asString(entry.note);
      if (note && note.trim()) {
        q.freeTextNote = note.trim();
      }
    } else if (typeof entry === "string" && entry.trim()) {
      q.selectedOptionLabels = [entry.trim()];
      q.rawAnswerText = entry.trim();
    }
  }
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
}

export function parseCodexTranscript(
  jsonlText: string,
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  const parsedLines = parseRawJsonlLines(jsonlText);
  const rawLines: RawJsonlLineRecord[] = [];
  const draftItems: AdapterDraftItem[] = [];

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let modelId: string | null = null;

  // 第一遍：统计 event_msg:user_message 与 response_item:assistant 出现次数，用于精确抵消重复 envelope
  const eventUserMsgQuota = new Map<string, number>();
  const responseAssistantQuota = new Map<string, number>();

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const outerType = asString(val.type) ?? "unknown";
    const payload = isRecord(val.payload) ? val.payload : null;
    const payloadType = payload ? asString(payload.type) : null;
    const recordType = payloadType ? `${outerType}:${payloadType}` : outerType;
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
        const key = normalizePromptForDedup(msg);
        eventUserMsgQuota.set(key, (eventUserMsgQuota.get(key) ?? 0) + 1);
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
        const key = normalizePromptForDedup(text);
        responseAssistantQuota.set(key, (responseAssistantQuota.get(key) ?? 0) + 1);
      }
    }
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  const pendingCalls = new Map<string, PendingCodexCall>();

  // 辅助：查看一条 assistant 消息之后到下一条用户输入前是否有紧随工具调用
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
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `codex_${outerType}`;
      rawRec.dispositionDetail = `Codex 会话/轮次元数据 (${outerType})`;
      continue;
    }

    if (outerType === "compacted") {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = "codex_compaction_boundary";
      rawRec.dispositionDetail = "Codex 上下文压缩边界记录";
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "compacted",
        summary: "Codex 上下文压缩边界",
        text: rawRec.rawPreview,
        dispositionReason: "codex_compaction_boundary",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (outerType === "event_msg" && payload) {
      if (payloadType === "user_message") {
        const msg = asString(payload.message) ?? "";
        if (!isRealCodexUserText(msg)) {
          rawRec.disposition = "removed_noise_or_meta";
          rawRec.dispositionReason = "codex_non_real_user_event";
          rawRec.dispositionDetail = "Codex 环境/系统注入型 user_message";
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
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], `${locator}#preamble`),
            rawLineNumbers: [line.lineNumber],
          });
        }
        draftItems.push({
          kind: "user_prompt",
          timestampIso: ts,
          text: unwrapped.taskBody,
          rawTextBeforeUnwrap: unwrapped.preamble ? msg : undefined,
          promptSource: "codex_event_user_message",
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (payloadType === "agent_message") {
        const msg = (asString(payload.message) ?? "").trim();
        if (!msg) {
          rawRec.dispositionReason = "codex_empty_agent_message";
          continue;
        }
        const key = normalizePromptForDedup(msg);
        const quota = responseAssistantQuota.get(key) ?? 0;
        if (quota > 0) {
          responseAssistantQuota.set(key, quota - 1);
          rawRec.disposition = "removed_duplicate_envelope";
          rawRec.dispositionReason = "codex_duplicate_agent_message_envelope";
          rawRec.dispositionDetail = "与带原生 phase 的 response_item:assistant 正文重复，保留后者";
          draftItems.push({
            kind: "system_event",
            timestampIso: ts,
            systemKind: "duplicate_envelope",
            summary: "重复的 event_msg:agent_message（已保留 response_item）",
            text: msg.slice(0, 300),
            dispositionReason: "codex_duplicate_agent_message_envelope",
            isDuplicateEnvelope: true,
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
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
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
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
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
        }
        continue;
      }

      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `codex_event_metadata:${payloadType ?? "unknown"}`;
      rawRec.dispositionDetail = `Codex 事件流元记录 (${payloadType ?? "unknown"})`;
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
          rawRec.disposition = "removed_noise_or_meta";
          rawRec.dispositionReason = `codex_${role}_instruction_envelope`;
          rawRec.dispositionDetail = `Codex ${role} 系统/开发者指令上下文`;
          continue;
        }

        if (role === "user") {
          const realBlocks = textParts.filter((t) => isRealCodexUserText(t)).map((t) => t.trim());
          if (realBlocks.length === 0) {
            rawRec.disposition = "removed_noise_or_meta";
            rawRec.dispositionReason = "codex_environment_context_injection";
            rawRec.dispositionDetail = "Codex 环境注入（AGENTS.md / environment_context / user_instructions）";
            continue;
          }
          const combined = realBlocks.join("\n\n");
          const key = normalizePromptForDedup(combined);
          const quota = eventUserMsgQuota.get(key) ?? 0;
          if (quota > 0) {
            eventUserMsgQuota.set(key, quota - 1);
            rawRec.disposition = "removed_duplicate_envelope";
            rawRec.dispositionReason = "codex_duplicate_user_response_item_echo";
            rawRec.dispositionDetail = "与 event_msg:user_message 重复的回显 envelope，按次抵消";
            draftItems.push({
              kind: "system_event",
              timestampIso: ts,
              systemKind: "duplicate_envelope",
              summary: "与 event_msg:user_message 重复的回显记录",
              text: combined.slice(0, 300),
              dispositionReason: "codex_duplicate_user_response_item_echo",
              isDuplicateEnvelope: true,
              sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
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
              sourceSpan: spanFromLines(parsedLines, [line.lineNumber], `${locator}#preamble`),
              rawLineNumbers: [line.lineNumber],
            });
          }
          draftItems.push({
            kind: "user_prompt",
            timestampIso: ts,
            text: unwrapped.taskBody,
            rawTextBeforeUnwrap: unwrapped.preamble ? combined : undefined,
            promptSource: "codex_response_item_user",
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }

        if (role === "assistant") {
          const text = textParts.join("\n\n").trim();
          if (!text) {
            rawRec.dispositionReason = "codex_empty_assistant_response";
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
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], asString(payload.id) ?? locator),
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
        const text = summaries.join("\n\n").trim() || "[encrypted reasoning block]";
        draftItems.push({
          kind: "reasoning_block",
          timestampIso: ts,
          summary: summarizeReasoningText(text),
          text,
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], asString(payload.id) ?? locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (payloadType === "function_call" || payloadType === "custom_tool_call") {
        const callId = asString(payload.call_id) ?? asString(payload.id) ?? locator;
        const toolName = asString(payload.name) ?? "unknown_tool";
        const rawArgs = payload.arguments ?? payload.input ?? "";
        const argsObj = safeParseJsonObject(rawArgs);
        const rawArgsText = stringifyCompact(argsObj ?? rawArgs, 24000);

        const pending: PendingCodexCall = {
          callId,
          toolName,
          argsObj,
          rawArgsText,
          lineNumber: line.lineNumber,
          timestampIso: ts,
          resolved: false,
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
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], callId),
            rawLineNumbers: [line.lineNumber],
          };
          pending.toolStepDraft = step;
          draftItems.push(step);
        }

        pendingCalls.set(callId, pending);
        continue;
      }

      if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
        const callId = asString(payload.call_id) ?? locator;
        const pending = pendingCalls.get(callId);
        const outputRaw = payload.output;
        const outputText = stringifyCompact(outputRaw, 24000);

        if (pending) {
          pending.resolved = true;
          const spanLines = [pending.lineNumber, line.lineNumber];
          if (pending.toolName === "request_user_input") {
            const questions = parseCodexQuestions(pending.argsObj);
            applyCodexRequestUserInputOutput(questions, outputRaw);
            draftItems.push({
              kind: "structured_user_decision",
              timestampIso: ts ?? pending.timestampIso,
              decisionToolName: "request_user_input",
              toolCallId: callId,
              questions,
              resolutionState: "answered",
              followupPromptExcerpt: null,
              sourceSpan: spanFromLines(parsedLines, spanLines, callId),
              rawLineNumbers: spanLines,
            });
            continue;
          }
          if (pending.toolStepDraft) {
            pending.toolStepDraft.outputText = outputText;
            pending.toolStepDraft.resultLineNumber = line.lineNumber;
            pending.toolStepDraft.hasError =
              /exit code:\s*[1-9]|"status"\s*:\s*"error"|command failed/i.test(outputText);
            pending.toolStepDraft.rawLineNumbers.push(line.lineNumber);
            pending.toolStepDraft.sourceSpan = spanFromLines(
              parsedLines,
              pending.toolStepDraft.rawLineNumbers,
              callId,
            );
            continue;
          }
        }

        draftItems.push({
          kind: "tool_step",
          timestampIso: ts,
          toolCallId: callId,
          toolName: pending?.toolName ?? "codex_tool_output",
          toolKind: classifyToolKind(pending?.toolName ?? "other"),
          targetSummary: pending?.toolName ?? "unpaired output",
          touchedFiles: [],
          inputText: "",
          outputText,
          hasError: false,
          resultLineNumber: line.lineNumber,
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], callId),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `codex_response_item_meta:${payloadType ?? "unknown"}`;
      rawRec.dispositionDetail = `Codex response_item 元信息 (${payloadType ?? "unknown"})`;
      continue;
    }

    rawRec.disposition = "removed_noise_or_meta";
    rawRec.dispositionReason = `codex_unmapped_record:${outerType}`;
  }

  // 补发无输出的 request_user_input
  for (const pending of pendingCalls.values()) {
    if (pending.resolved || pending.toolName !== "request_user_input") {
      continue;
    }
    const questions = parseCodexQuestions(pending.argsObj);
    const hasLaterLine = parsedLines.some((l) => l.lineNumber > pending.lineNumber);
    const resolutionState: StructuredDecisionResolutionState = hasLaterLine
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
      sourceSpan: spanFromLines(parsedLines, [pending.lineNumber], pending.callId),
      rawLineNumbers: [pending.lineNumber],
    });
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "codex",
    sessionId,
    cwd,
    gitBranch,
    modelId,
    sourceFile,
    knownStructuralGaps: [...CODEX_KNOWN_STRUCTURAL_GAPS],
    rawLines,
    draftItems,
  };
}
