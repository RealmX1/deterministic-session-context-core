/**
 * Kimi Code wire.jsonl 纯函数适配器（零 node:* 依赖）。
 * 过滤 agentId === "main"，去重 turn.prompt 与紧随 context.append_message，
 * 聚合 context.append_loop_event（content.part think/text 与 tool.call / tool.result）。
 */

import {
  isRealUserPrompt,
  normalizePromptExactCaseForEnvelopeDedup,
  parseProgrammaticPromptInjectionProvenanceBlock,
} from "../core/redaction-and-noise.ts";
import type { RawJsonlLineRecord } from "../core/schema.ts";
import {
  KIMI_KNOWN_APPEND_MESSAGE_META_ROLES,
  KIMI_KNOWN_CONTENT_PART_TYPES,
  KIMI_KNOWN_LOOP_LIFECYCLE_EVENTS,
  KIMI_KNOWN_TOP_LEVEL_META_TYPES,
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

function extractKimiPartsText(parts: unknown, rawRec?: RawJsonlLineRecord): string {
  if (typeof parts === "string") {
    return parts;
  }
  if (!Array.isArray(parts)) {
    return "";
  }
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    const pType = asString(part.type);
    if (pType === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (rawRec && (!pType || !KIMI_KNOWN_CONTENT_PART_TYPES.has(pType))) {
      rawRec.unrecognizedContentBlocks += 1;
    }
  }
  return texts.join("\n").trim();
}

interface KimiStepBuffer {
  stepKey: string;
  timestampIso: string | null;
  thinkChunks: string[];
  thinkLines: number[];
  textChunks: string[];
  textLines: number[];
  toolNames: string[];
}

export function parseKimiTranscript(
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

  const sessionMatch = /session_([0-9a-f-]{8,})/i.exec(sourceFile);
  if (sessionMatch) {
    sessionId = sessionMatch[1]!;
  }

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const type = asString(val.type) ?? "unknown";
    const ev = isRecord(val.event) ? val.event : null;
    const evType = ev ? asString(ev.type) : null;
    const recordType = evType ? `${type}:${evType}` : type;
    const ts = asTimestampIso(val.time) ?? asTimestampIso(val.created_at);
    rawLines.push(makeInitialRawLineRecord(line, recordType, ts));
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  // 记录 turn.prompt 出现次数，抵消紧随的同文 context.append_message (role=user)
  const seenTurnPrompts = new Map<string, number>();
  const toolStepByCallId = new Map<string, AdapterDraftToolStep>();
  const stepBuffers = new Map<string, KimiStepBuffer>();
  const stepOrder: string[] = [];

  const getOrCreateStep = (stepKey: string, ts: string | null): KimiStepBuffer => {
    let buf = stepBuffers.get(stepKey);
    if (!buf) {
      buf = {
        stepKey,
        timestampIso: ts,
        thinkChunks: [],
        thinkLines: [],
        textChunks: [],
        textLines: [],
        toolNames: [],
      };
      stepBuffers.set(stepKey, buf);
      stepOrder.push(stepKey);
    }
    return buf;
  };

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      continue;
    }
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const type = asString(val.type) ?? "unknown";
    const agentId = asString(val.agentId);
    const ts = asTimestampIso(val.time) ?? asTimestampIso(val.created_at);
    const locator = `line-${line.lineNumber}`;

    if (agentId && agentId !== "main") {
      const isKnownKimiType =
        type === "turn.prompt" ||
        type === "context.append_message" ||
        type === "context.append_loop_event" ||
        type === "profile.bind" ||
        KIMI_KNOWN_TOP_LEVEL_META_TYPES.has(type);
      if (isKnownKimiType) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_non_main_agent",
          upstreamValue: agentId,
          detail: `Kimi 子代理 (${agentId}) 事件，过滤仅保留 main`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          type,
          `Kimi 非 main 代理中未在白名单的顶层记录类型 (${type})`,
        );
      }
      continue;
    }

    if (type === "profile.bind") {
      modelId = modelId ?? asString(val.modelAlias);
      const env = isRecord(val.environmentDisclosure) ? val.environmentDisclosure : null;
      cwd = cwd ?? asString(env?.cwd);
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "kimi_profile_bind",
        detail: "Kimi 会话模型与工作目录绑定元数据",
      });
      continue;
    }

    if (type === "turn.prompt") {
      const promptText = extractKimiPartsText(val.input, rawRec);
      if (!promptText) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_empty_turn_prompt",
          detail: "Kimi turn.prompt 无有效文本内容",
        });
        continue;
      }
      const key = normalizePromptExactCaseForEnvelopeDedup(promptText);
      seenTurnPrompts.set(key, (seenTurnPrompts.get(key) ?? 0) + 1);

      const unwrapped = splitKanbanWorkspacePreamble(promptText);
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

      draftItems.push({
        kind: "user_prompt",
        timestampIso: ts,
        text: unwrapped.taskBody,
        rawTextBeforeUnwrap: unwrapped.preamble ? promptText : undefined,
        promptSource: "kimi_turn_prompt",
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (type === "context.append_message") {
      const msg = isRecord(val.message) ? val.message : null;
      const role = asString(msg?.role);
      const text = extractKimiPartsText(msg?.content, rawRec);
      const origin = isRecord(msg?.origin) ? msg.origin : null;
      const originKind = asString(origin?.kind);

      if (role === "user") {
        const key = normalizePromptExactCaseForEnvelopeDedup(text);
        const quota = seenTurnPrompts.get(key) ?? 0;
        if (quota > 0) {
          seenTurnPrompts.set(key, quota - 1);
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_duplicate_envelope",
            reasonCode: "kimi_duplicate_user_append_message",
            detail: "与 turn.prompt 重复的 context.append_message 用户回显",
          });
          draftItems.push({
            kind: "system_event",
            timestampIso: ts,
            systemKind: "duplicate_envelope",
            summary: "与 turn.prompt 重复的 context.append_message",
            text: text.slice(0, 300),
            dispositionReason: "kimi_duplicate_user_append_message",
            isDuplicateEnvelope: true,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }

        const declared = parseProgrammaticPromptInjectionProvenanceBlock(text);
        if (
          (originKind && originKind !== "human" && originKind !== "user") ||
          (!declared && !isRealUserPrompt(text))
        ) {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "kimi_system_reminder_append_message",
            detail: `Kimi 注入的提醒或非人类消息 (origin=${originKind ?? "system"})`,
          });
          draftItems.push({
            kind: "system_event",
            timestampIso: ts,
            systemKind: originKind ?? "system_reminder",
            summary: text.replace(/\s+/g, " ").slice(0, 96),
            text,
            dispositionReason: "kimi_system_reminder_append_message",
            isDuplicateEnvelope: false,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
            rawLineNumbers: [line.lineNumber],
          });
          continue;
        }

        const unwrapped = splitKanbanWorkspacePreamble(text);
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

        draftItems.push({
          kind: "user_prompt",
          timestampIso: ts,
          text: unwrapped.taskBody,
          rawTextBeforeUnwrap: unwrapped.preamble ? text : undefined,
          promptSource: "kimi_context_append_message",
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (role === "assistant" && text) {
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text,
          nativePhase: null,
          accompaniedToolNames: [],
          precedesDecisionTool: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], locator),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (role && KIMI_KNOWN_APPEND_MESSAGE_META_ROLES.has(role)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_append_message_metadata",
          upstreamValue: role,
          detail: `Kimi context.append_message 元数据角色 (${role})`,
        });
      } else if (role === "assistant" && !text) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_append_message_metadata",
          upstreamValue: "assistant_empty",
          detail: "Kimi assistant context.append_message 无文本正文",
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          role ?? "unknown",
          `未在 Kimi 已知白名单中的 append_message 角色 (${role ?? "unknown"})`,
        );
      }
      continue;
    }

    if (type === "context.append_loop_event") {
      const ev = isRecord(val.event) ? val.event : null;
      if (!ev) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_loop_lifecycle",
          upstreamValue: "missing_event",
          detail: "Kimi context.append_loop_event 缺少 event 负载",
        });
        continue;
      }
      const evType = asString(ev.type);
      const explicitTurnId = asString(ev.turnId);
      const explicitStep = typeof ev.step === "number" ? ev.step : null;
      const stepKey =
        asString(ev.stepUuid) ??
        (explicitTurnId !== null || explicitStep !== null
          ? `${explicitTurnId ?? "0"}:${explicitStep ?? 0}`
          : locator);

      if (evType === "content.part") {
        const part = isRecord(ev.part) ? ev.part : null;
        const partType = asString(part?.type);
        const buf = getOrCreateStep(stepKey, ts);
        if (partType === "think") {
          const thinkText = asString(part?.think) ?? asString(part?.text) ?? "";
          if (thinkText.trim()) {
            buf.thinkChunks.push(thinkText);
            buf.thinkLines.push(line.lineNumber);
          } else {
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_noise_or_meta",
              reasonCode: "kimi_loop_lifecycle",
              upstreamValue: "content.part:empty_think",
              detail: "Kimi 空或纯空白思考增量分块",
            });
          }
        } else if (partType === "text") {
          const txt = asString(part?.text) ?? "";
          if (txt.trim()) {
            buf.textChunks.push(txt);
            buf.textLines.push(line.lineNumber);
          } else {
            claimRawLineAsMetadata(rawRec, {
              disposition: "removed_noise_or_meta",
              reasonCode: "kimi_loop_lifecycle",
              upstreamValue: "content.part:empty_text",
              detail: "Kimi 空或纯空白文本增量分块",
            });
          }
        } else if (partType && KIMI_KNOWN_CONTENT_PART_TYPES.has(partType)) {
          claimRawLineAsMetadata(rawRec, {
            disposition: "removed_noise_or_meta",
            reasonCode: "kimi_loop_lifecycle",
            upstreamValue: `content.part:${partType}`,
            detail: `Kimi 已知非文本分块 (${partType})`,
          });
        } else if (part) {
          rawRec.unrecognizedContentBlocks += 1;
        }
        continue;
      }

      if (evType === "tool.call") {
        const callId = asString(ev.toolCallId) ?? locator;
        const toolName = asString(ev.name) ?? "unknown_tool";
        const args = ev.args ?? ev.arguments ?? {};
        const buf = getOrCreateStep(stepKey, ts);
        buf.toolNames.push(toolName);

        const step: AdapterDraftToolStep = {
          kind: "tool_step",
          timestampIso: ts,
          toolCallId: callId,
          toolName,
          toolKind: classifyToolKind(toolName),
          targetSummary: summarizeToolTarget(toolName, args),
          touchedFiles: extractTouchedFilesFromArgs(args),
          inputText: stringifyCompact(args),
          outputText: "",
          hasError: false,
          resultLineNumber: null,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], callId),
          rawLineNumbers: [line.lineNumber],
        };
        toolStepByCallId.set(callId, step);
        draftItems.push(step);
        continue;
      }

      if (evType === "tool.result") {
        const callId = asString(ev.toolCallId) ?? locator;
        const resultObj = isRecord(ev.result) ? ev.result : null;
        const outputText = resultObj
          ? (asString(resultObj.output) ?? stringifyCompact(resultObj))
          : stringifyCompact(ev.result);
        const isError =
          resultObj?.isError === true ||
          resultObj?.is_error === true ||
          (typeof resultObj?.exitCode === "number" && resultObj.exitCode !== 0);

        const existing = toolStepByCallId.get(callId);
        if (existing) {
          existing.outputText = outputText;
          existing.hasError = isError;
          existing.resultLineNumber = line.lineNumber;
          existing.rawLineNumbers.push(line.lineNumber);
          existing.sourceSpan = spanFromLines(lineIndex, existing.rawLineNumbers, callId);
        } else {
          draftItems.push({
            kind: "tool_step",
            timestampIso: ts,
            toolCallId: callId,
            toolName: "kimi_tool",
            toolKind: "other",
            targetSummary: callId,
            touchedFiles: [],
            inputText: "",
            outputText,
            hasError: isError,
            resultLineNumber: line.lineNumber,
            sourceSpan: spanFromLines(lineIndex, [line.lineNumber], callId),
            rawLineNumbers: [line.lineNumber],
          });
        }
        continue;
      }

      if (evType && KIMI_KNOWN_LOOP_LIFECYCLE_EVENTS.has(evType)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "kimi_loop_lifecycle",
          upstreamValue: evType,
          detail: `Kimi 循环边界元数据 (${evType})`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          evType ?? "unknown",
          `未在 Kimi 已知白名单中的循环事件 (${evType ?? "unknown"})`,
        );
      }
      continue;
    }

    if (KIMI_KNOWN_TOP_LEVEL_META_TYPES.has(type)) {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "kimi_metadata",
        upstreamValue: type,
        detail: `Kimi 会话/用量元数据 (${type})`,
      });
    } else {
      markRawLineUnrecognized(
        rawRec,
        type,
        `未在 Kimi 已知白名单中的顶层记录类型 (${type})`,
      );
    }
  }

  // 将每个 step 聚合的 think / text 吐出为规范化草稿
  for (const key of stepOrder) {
    const buf = stepBuffers.get(key)!;
    if (buf.thinkChunks.length > 0) {
      const thinkText = buf.thinkChunks.join("").trim();
      if (thinkText) {
        draftItems.push({
          kind: "reasoning_block",
          timestampIso: buf.timestampIso,
          summary: summarizeReasoningText(thinkText),
          text: thinkText,
          sourceSpan: spanFromLines(lineIndex, buf.thinkLines, `${key}#think`),
          rawLineNumbers: [...buf.thinkLines],
        });
      }
    }
    if (buf.textChunks.length > 0) {
      const text = buf.textChunks.join("").trim();
      if (text) {
        draftItems.push({
          kind: "assistant_message",
          timestampIso: buf.timestampIso,
          text,
          nativePhase: null,
          accompaniedToolNames: [...buf.toolNames],
          precedesDecisionTool: buf.toolNames.some((n) => isDecisionToolName(n)),
          sourceSpan: spanFromLines(lineIndex, buf.textLines, `${key}#text`),
          rawLineNumbers: [...buf.textLines],
        });
      }
    }
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "kimi",
    sessionId,
    cwd,
    gitBranch: null,
    modelId,
    sourceFile,
    knownStructuralGaps: [
      "Kimi Code wire.jsonl 当前样本以只读评审/执行循环为主，未观察到结构化问答或计划审批专用事件",
    ],
    rawLines,
    draftItems,
  };
}
