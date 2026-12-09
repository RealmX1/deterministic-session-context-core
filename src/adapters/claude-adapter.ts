/**
 * Claude Code transcript (.jsonl) 纯函数适配器（零 node:* 依赖）。
 */

import {
  isRealUserPrompt,
  legacyProgrammaticInjectionMarkerIn,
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

function extractUserTextFromClaudeRecord(record: Record<string, unknown>): string | null {
  const message = isRecord(record.message) ? record.message : null;
  if (!message) {
    return null;
  }
  let baseText: string | null = null;
  if (typeof message.content === "string") {
    baseText = message.content;
  } else if (Array.isArray(message.content)) {
    const textBlocks: string[] = [];
    for (const block of message.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        textBlocks.push(block.text);
      }
    }
    if (textBlocks.length > 0) {
      baseText = textBlocks.join("\n\n");
    }
  }
  if (baseText === null) {
    return null;
  }

  // 解包 Claude Code 的 pastedContents 附件（若存在）
  if (isRecord(record.pastedContents)) {
    const extras: string[] = [];
    for (const val of Object.values(record.pastedContents)) {
      if (isRecord(val) && typeof val.content === "string" && val.content.trim()) {
        extras.push(val.content.trim());
      } else if (typeof val === "string" && val.trim()) {
        extras.push(val.trim());
      }
    }
    if (extras.length > 0) {
      return `${baseText}\n\n${extras.join("\n\n")}`;
    }
  }
  return baseText;
}

function isClaudeRecordHumanConversationAdvancing(record: Record<string, unknown>): boolean {
  const type = asString(record.type);
  if (type === "assistant") {
    return record.isSidechain !== true;
  }
  if (type !== "user" || record.isMeta === true || record.isSidechain === true) {
    return false;
  }
  const text = extractUserTextFromClaudeRecord(record);
  if (text === null) {
    return true;
  }
  const declared = parseProgrammaticPromptInjectionProvenanceBlock(text);
  if (declared) {
    return (
      declared.fields.intent_extraction_treatment === "user_authored_delivered_programmatically"
    );
  }
  if (legacyProgrammaticInjectionMarkerIn(text)) {
    return false;
  }
  return true;
}

function parseClaudeAskToolResult(
  questions: StructuredDecisionQuestion[],
  toolUseResult: unknown,
  toolResultText: string,
): void {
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

  for (const q of questions) {
    const ansVal = answersObj?.[q.questionText];
    if (typeof ansVal === "string" && ansVal.trim()) {
      q.rawAnswerText = ansVal.trim();
      if (ansVal.trim().toLowerCase() !== "(notes only)") {
        if (q.multiSelect) {
          q.selectedOptionLabels = ansVal
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          q.selectedOptionLabels = [ansVal.trim()];
        }
      }
    } else if (Array.isArray(ansVal)) {
      const list = ansVal.map((x) => String(x).trim()).filter(Boolean);
      q.selectedOptionLabels = list;
      q.rawAnswerText = list.join(", ");
    }

    const ann = annotationsObj?.[q.questionText];
    if (isRecord(ann) && typeof ann.notes === "string" && ann.notes.trim()) {
      q.freeTextNote = ann.notes.trim();
    } else if (typeof ann === "string" && ann.trim()) {
      q.freeTextNote = ann.trim();
    }
  }

  // 兜底：若结构化 toolUseResult 缺失，从 toolResultText 提取自由说明
  if (
    questions.every((q) => q.selectedOptionLabels.length === 0 && !q.freeTextNote) &&
    toolResultText.trim()
  ) {
    if (questions[0]) {
      questions[0].rawAnswerText = toolResultText.trim();
    }
  }
}

export function parseClaudeTranscript(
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
      sessionId = asString(val.sessionId);
    }
    if (!cwd) {
      cwd = asString(val.cwd);
    }
    if (!gitBranch) {
      gitBranch = asString(val.gitBranch);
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

    if (val.isSidechain === true) {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = "claude_sidechain_subagent";
      rawRec.dispositionDetail = "Claude Code 子代理 sidechain 记录，非主会话直接交互";
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "sidechain",
        summary: `子代理 sidechain (${type})`,
        text: rawRec.rawPreview,
        dispositionReason: "claude_sidechain_subagent",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (val.isMeta === true) {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = "claude_meta_record";
      rawRec.dispositionDetail = "Claude Code isMeta=true 系统注入元消息";
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "meta",
        summary: `Claude 元消息 (${type})`,
        text: rawRec.rawPreview,
        dispositionReason: "claude_meta_record",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (type !== "user" && type !== "assistant") {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `claude_lifecycle_metadata:${type}`;
      rawRec.dispositionDetail = `Claude Code 生命周期/状态记录 (${type})`;
      continue;
    }

    const message = isRecord(val.message) ? val.message : null;
    if (!message) {
      rawRec.dispositionReason = "claude_missing_message_payload";
      continue;
    }

    if (type === "assistant") {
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
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
          rawLineNumbers: [line.lineNumber],
        });
        continue;
      }

      if (!Array.isArray(content)) {
        rawRec.dispositionReason = "claude_empty_assistant_content";
        continue;
      }

      const textParts: string[] = [];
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
              sourceSpan: spanFromLines(parsedLines, [line.lineNumber], `${uuid}#thinking`),
              rawLineNumbers: [line.lineNumber],
            });
          }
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
              inputText: stringifyCompact(input, 24000),
              outputText: "",
              hasError: false,
              resultLineNumber: null,
              sourceSpan: spanFromLines(parsedLines, [line.lineNumber], toolUseId),
              rawLineNumbers: [line.lineNumber],
            };
            pending.toolStepDraft = step;
            draftItems.push(step);
          }

          pendingToolUses.set(toolUseId, pending);
        }
      }

      if (textParts.length > 0) {
        const follow = findFollowingToolNamesForAssistantLine(i);
        draftItems.push({
          kind: "assistant_message",
          timestampIso: ts,
          text: textParts.join("\n\n"),
          nativePhase: null,
          accompaniedToolNames: follow.toolNames,
          precedesDecisionTool: follow.precedesDecision,
          sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
          rawLineNumbers: [line.lineNumber],
        });
      }
      continue;
    }

    // type === "user"
    const content = message.content;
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
              : stringifyCompact(tr.content, 24000);

        const isUserRejected =
          toolDenialKind === "user-rejected" ||
          resultText.includes("The user doesn't want to proceed with this tool use");
        const isPermissionRuleDenied = toolDenialKind === "permission-rule";

        if (pending) {
          pending.resolved = true;
        }

        const toolName = pending?.toolName ?? "unknown_tool";
        const spanLines = pending ? [pending.lineNumber, line.lineNumber] : [line.lineNumber];

        if (toolName === "AskUserQuestion") {
          pendingPlanRejectionForFollowup.active = false;
          const questions = extractQuestionsFromAskInput(pending?.input);
          let resolutionState: StructuredDecisionResolutionState = "answered";
          if (isUserRejected) {
            resolutionState = "user_rejected_without_answering";
          } else {
            parseClaudeAskToolResult(questions, toolUseResult, resultText);
          }
          draftItems.push({
            kind: "structured_user_decision",
            timestampIso: ts ?? pending?.timestampIso ?? null,
            decisionToolName: "AskUserQuestion",
            toolCallId: toolUseId,
            questions,
            resolutionState,
            followupPromptExcerpt: null,
            sourceSpan: spanFromLines(parsedLines, spanLines, toolUseId ?? uuid),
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
            draftItems.push({
              kind: "plan_lifecycle_event",
              timestampIso: ts ?? pending?.timestampIso ?? null,
              stage: "rejected",
              toolCallId: toolUseId,
              planText,
              planFilePath: filePath,
              approvalEvidence: resultText.slice(0, 300),
              followupInstructionText: null,
              sourceSpan: spanFromLines(parsedLines, spanLines, toolUseId ?? uuid),
              rawLineNumbers: spanLines,
            });
            pendingPlanRejectionForFollowup = { planCallId: toolUseId, active: true };
          } else if (
            resultText.includes("User has approved your plan") ||
            planFromResult !== null ||
            filePath !== null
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
              sourceSpan: spanFromLines(parsedLines, spanLines, toolUseId ?? uuid),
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
              sourceSpan: spanFromLines(parsedLines, spanLines, toolUseId ?? uuid),
              rawLineNumbers: spanLines,
            });
          }
          continue;
        }

        // 普通工具被用户主动拒绝（排除 permission-rule 自动拦截）
        if (isUserRejected && !isPermissionRuleDenied) {
          pendingPlanRejectionForFollowup.active = false;
          draftItems.push({
            kind: "tool_rejection_event",
            timestampIso: ts,
            toolCallId: toolUseId,
            toolName,
            toolInputSummary: pending ? summarizeToolTarget(toolName, pending.input) : null,
            rejectionText: resultText.trim(),
            sourceSpan: spanFromLines(parsedLines, spanLines, toolUseId ?? uuid),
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
            parsedLines,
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
            sourceSpan: spanFromLines(parsedLines, [line.lineNumber], toolUseId ?? uuid),
            rawLineNumbers: [line.lineNumber],
          });
        }
      }
      continue;
    }

    // 普通用户消息
    const userText = extractUserTextFromClaudeRecord(val);
    if (!userText || !userText.trim()) {
      rawRec.dispositionReason = "claude_empty_user_message";
      continue;
    }

    const originKind = isRecord(val.origin) ? asString(val.origin.kind) : null;
    const promptSource = asString(val.promptSource);
    const declared = parseProgrammaticPromptInjectionProvenanceBlock(userText);
    const bodyForCheck = declared ? declared.body : userText;

    if (originKind && originKind !== "human") {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = `claude_non_human_origin:${originKind}`;
      rawRec.dispositionDetail = `origin.kind=${originKind}（非人类直接发送）`;
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: `origin_${originKind}`,
        summary: `非人类来源消息 (${originKind})`,
        text: userText,
        dispositionReason: `claude_non_human_origin:${originKind}`,
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
      continue;
    }

    if (!isRealUserPrompt(bodyForCheck)) {
      rawRec.disposition = "removed_noise_or_meta";
      rawRec.dispositionReason = "claude_non_prompt_system_wrapper";
      rawRec.dispositionDetail = "本地命令包裹、系统提醒或非真实用户意图前缀";
      draftItems.push({
        kind: "system_event",
        timestampIso: ts,
        systemKind: "system_wrapper",
        summary: bodyForCheck.replace(/\s+/g, " ").slice(0, 90),
        text: userText,
        dispositionReason: "claude_non_prompt_system_wrapper",
        isDuplicateEnvelope: false,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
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
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], `${uuid}#preamble`),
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
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
        rawLineNumbers: [line.lineNumber],
      });
    } else {
      draftItems.push({
        kind: "user_prompt",
        timestampIso: ts,
        text: finalText,
        rawTextBeforeUnwrap: unwrapped.preamble ? userText : undefined,
        promptSource,
        sourceSpan: spanFromLines(parsedLines, [line.lineNumber], uuid),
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
    const callIdx = parsedLines.findIndex((l) => l.lineNumber === pending.lineNumber);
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
        sourceSpan: spanFromLines(parsedLines, [pending.lineNumber], pending.toolUseId),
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
        sourceSpan: spanFromLines(parsedLines, [pending.lineNumber], pending.toolUseId),
        rawLineNumbers: [pending.lineNumber],
      });
    }
  }

  // 按原始起始行号排序，保证时间线与转录严格一致
  draftItems.sort((a, b) => a.sourceSpan.startLine - b.sourceSpan.startLine);

  return {
    harness: "claude",
    sessionId,
    cwd,
    gitBranch,
    modelId,
    sourceFile,
    knownStructuralGaps: [],
    rawLines,
    draftItems,
  };
}
