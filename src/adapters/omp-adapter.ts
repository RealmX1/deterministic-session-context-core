/**
 * OMP / Pi (.pi/agent/sessions/*.jsonl) 纯函数适配器（零 node:* 依赖）。
 * 过滤 synthetic 与非 user attribution，分离 custom/hook 注入，
 * 配对 assistant content[] 中的 thinking / text / toolCall 与 toolResult。
 */

import {
  isRealUserPrompt,
  parseProgrammaticPromptInjectionProvenanceBlock,
} from "../core/redaction-and-noise.ts";
import type { RawJsonlLineRecord } from "../core/schema.ts";
import { OMP_KNOWN_TOP_LEVEL_META_TYPES } from "./known-record-types.ts";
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

function extractOmpContentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n\n").trim();
}

export function parseOmpTranscript(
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

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      rawLines.push(makeInitialRawLineRecord(line, "parse_error", null));
      continue;
    }
    const type = asString(val.type) ?? "unknown";
    const msg = isRecord(val.message) ? val.message : null;
    const role = msg ? asString(msg.role) : null;
    const recordType = role ? `${type}:${role}` : type;
    const ts = asTimestampIso(val.timestamp) ?? asTimestampIso(msg?.timestamp);
    rawLines.push(makeInitialRawLineRecord(line, recordType, ts));
  }

  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  const toolStepByCallId = new Map<string, AdapterDraftToolStep>();

  for (const line of parsedLines) {
    const val = line.value;
    if (!val) {
      continue;
    }
    const rawRec = rawLineByNo.get(line.lineNumber)!;
    const type = asString(val.type) ?? "unknown";
    const ts = asTimestampIso(val.timestamp);
    const id = asString(val.id) ?? `line-${line.lineNumber}`;

    if (type === "session") {
      sessionId = sessionId ?? asString(val.id);
      cwd = cwd ?? asString(val.cwd);
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "omp_session_header",
        detail: "OMP/Pi 会话头元数据",
      });
      continue;
    }

    if (type === "model_change") {
      modelId = asString(val.modelId) ?? modelId;
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "omp_model_change",
        detail: `切换模型为 ${asString(val.modelId) ?? "unknown"}`,
      });
      continue;
    }

    if (
      type === "thinking_level_change" ||
      type === "custom" ||
      type === "custom_message"
    ) {
      const customType = asString(val.customType);
      const reasonCode =
        type === "thinking_level_change"
          ? "omp_thinking_level_change"
          : type === "custom_message"
            ? "omp_custom_message"
            : "omp_custom";
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode,
        upstreamValue: customType ?? undefined,
        detail: customType
          ? `OMP/Pi 扩展钩子/自定义上下文 (${customType})`
          : `OMP/Pi 控制记录 (${type})`,
      });
      if (type === "custom_message") {
        const text = extractOmpContentText(val.content);
        draftItems.push({
          kind: "system_event",
          timestampIso: ts,
          systemKind: customType ?? "custom_message",
          summary: text.replace(/\s+/g, " ").slice(0, 96) || "custom_message",
          text,
          dispositionReason: rawRec.dispositionReason,
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], id),
          rawLineNumbers: [line.lineNumber],
        });
      }
      continue;
    }

    if (type !== "message") {
      if (OMP_KNOWN_TOP_LEVEL_META_TYPES.has(type)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "omp_metadata",
          upstreamValue: type,
          detail: `OMP/Pi 已知元数据记录 (${type})`,
        });
      } else {
        markRawLineUnrecognized(
          rawRec,
          type,
          `未在 OMP/Pi 已知白名单中的顶层记录类型 (${type})`,
        );
      }
      continue;
    }

    const msg = isRecord(val.message) ? val.message : null;
    if (!msg) {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "omp_empty_message_payload",
        detail: "OMP/Pi message 记录缺少负载",
      });
      continue;
    }
    const role = asString(msg.role) ?? "unknown";
    const msgTs = ts ?? asTimestampIso(msg.timestamp);

    if (role === "system") {
      claimRawLineAsMetadata(rawRec, {
        disposition: "removed_noise_or_meta",
        reasonCode: "omp_system_prompt",
        detail: "OMP/Pi 系统提示词段落",
      });
      continue;
    }

    if (role === "user") {
      const isSynthetic = msg.synthetic === true || val.synthetic === true;
      const attribution = asString(msg.attribution) ?? asString(val.attribution);
      const isNonUserAttr =
        attribution !== null && attribution !== "user" && attribution !== "human";
      const text = extractOmpContentText(msg.content);
      const declared = parseProgrammaticPromptInjectionProvenanceBlock(text);

      if (isSynthetic || isNonUserAttr || (!declared && !isRealUserPrompt(text))) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: isSynthetic
            ? "omp_synthetic_user_message"
            : isNonUserAttr
              ? "omp_non_user_attribution"
              : "omp_non_real_user_prompt",
          upstreamValue: !isSynthetic && isNonUserAttr ? (attribution ?? undefined) : undefined,
          detail: "合成或非人类归因的用户通道消息",
        });
        draftItems.push({
          kind: "system_event",
          timestampIso: msgTs,
          systemKind: rawRec.dispositionReason,
          summary: text.replace(/\s+/g, " ").slice(0, 96) || "synthetic user message",
          text,
          dispositionReason: rawRec.dispositionReason,
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], id),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      const unwrapped = splitKanbanWorkspacePreamble(text);
      if (unwrapped.preamble) {
        draftItems.push({
          kind: "system_event",
          timestampIso: msgTs,
          systemKind: "kanban_workspace_preamble",
          summary: "Kanban Task Workspace 工作区注入指引（已与真实 # Task 正文拆分）",
          text: unwrapped.preamble,
          dispositionReason: "kanban_workspace_preamble_unwrapped",
          isDuplicateEnvelope: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${id}#preamble`),
          rawLineNumbers: [line.lineNumber],
        });
      }

      draftItems.push({
        kind: "user_prompt",
        timestampIso: msgTs,
        text: unwrapped.taskBody,
        rawTextBeforeUnwrap: unwrapped.preamble ? text : undefined,
        promptSource: attribution ?? "omp_user",
        sourceSpan: spanFromLines(lineIndex, [line.lineNumber], id),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (role === "assistant") {
      const content = msg.content;
      if (typeof content === "string" && content.trim()) {
        draftItems.push({
          kind: "assistant_message",
          timestampIso: msgTs,
          text: content.trim(),
          nativePhase: null,
          accompaniedToolNames: [],
          precedesDecisionTool: false,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], id),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }
      if (!Array.isArray(content)) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "omp_empty_message_payload",
          detail: "OMP/Pi assistant 消息内容为空",
        });
        continue;
      }

      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const toolCallsInMsg: Array<{ callId: string; name: string; args: unknown }> = [];

      for (const block of content) {
        if (!isRecord(block)) {
          continue;
        }
        const bType = asString(block.type);
        if (bType === "thinking") {
          const t = asString(block.thinking) ?? asString(block.text) ?? "";
          if (t.trim()) {
            thinkingParts.push(t.trim());
          }
        } else if (bType === "text" && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (bType === "toolCall") {
          const callId = asString(block.id) ?? `${id}#tc-${toolCallsInMsg.length}`;
          const name = asString(block.name) ?? "unknown_tool";
          toolCallsInMsg.push({
            callId,
            name,
            args: block.arguments ?? block.args ?? {},
          });
        } else if (bType !== "text" && bType !== "image") {
          rawRec.unrecognizedContentBlocks += 1;
        }
      }

      if (thinkingParts.length > 0) {
        const combined = thinkingParts.join("\n\n");
        draftItems.push({
          kind: "reasoning_block",
          timestampIso: msgTs,
          summary: summarizeReasoningText(combined),
          text: combined,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], `${id}#thinking`),
          rawLineNumbers: [line.lineNumber],
        });
      }

      const toolNames = toolCallsInMsg.map((t) => t.name);
      if (textParts.length > 0) {
        draftItems.push({
          kind: "assistant_message",
          timestampIso: msgTs,
          text: textParts.join("\n\n"),
          nativePhase: null,
          accompaniedToolNames: toolNames,
          precedesDecisionTool: toolNames.some((n) => isDecisionToolName(n)),
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], id),
          rawLineNumbers: [line.lineNumber],
        });
      }

      for (const tc of toolCallsInMsg) {
        const step: AdapterDraftToolStep = {
          kind: "tool_step",
          timestampIso: msgTs,
          toolCallId: tc.callId,
          toolName: tc.name,
          toolKind: classifyToolKind(tc.name),
          targetSummary: summarizeToolTarget(tc.name, tc.args),
          touchedFiles: extractTouchedFilesFromArgs(tc.args),
          inputText: stringifyCompact(tc.args),
          outputText: "",
          hasError: false,
          resultLineNumber: null,
          sourceSpan: spanFromLines(lineIndex, [line.lineNumber], tc.callId),
          rawLineNumbers: [line.lineNumber],
        };
        toolStepByCallId.set(tc.callId, step);
        draftItems.push(step);
      }
      if (
        thinkingParts.length === 0 &&
        textParts.length === 0 &&
        toolCallsInMsg.length === 0 &&
        rawRec.unrecognizedContentBlocks === 0
      ) {
        claimRawLineAsMetadata(rawRec, {
          disposition: "removed_noise_or_meta",
          reasonCode: "omp_empty_message_payload",
          detail: "OMP/Pi assistant 内容数组无有效文本/思考/工具项",
        });
      }
      continue;
    }

    if (role === "toolResult") {
      const callId = asString(msg.toolCallId) ?? id;
      const toolName = asString(msg.toolName) ?? "omp_tool";
      const outputText = extractOmpContentText(msg.content) || stringifyCompact(msg.content);
      const isError = msg.isError === true;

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
          timestampIso: msgTs,
          toolCallId: callId,
          toolName,
          toolKind: classifyToolKind(toolName),
          targetSummary: toolName,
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

    markRawLineUnrecognized(rawRec, role, `未映射的 OMP/Pi 消息角色 (${role})`);
  }

  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "omp",
    sessionId,
    cwd,
    gitBranch: null,
    modelId,
    sourceFile,
    knownStructuralGaps: [
      "OMP/Pi 当前样本未包含专用结构化问答或计划审批事件类型",
    ],
    rawLines,
    draftItems,
  };
}
