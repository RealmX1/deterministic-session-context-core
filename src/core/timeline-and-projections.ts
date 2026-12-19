/**
 * 规范化语义时间线组装、4 档 Assistant 确定性分级、二阶 ActivityGroup 分层
 * 与 3 套投影 + 现行 cline-kanban 对照（零 node:* 依赖，浏览器与 Node 通用）。
 */

import { basenameOfPath } from "../adapters/shared-utils.ts";
import type {
  AdapterDraftAssistantMessage,
  AdapterDraftItem,
  AdapterParseOutput,
} from "../adapters/types.ts";
import { sha256CanonicalJsonDigest, sha256Digest } from "./crypto-and-canonical-json.ts";
import { resolveDispositionReasonCode } from "./disposition-reason-codes.ts";
import { computeNullableRatio } from "./verification-guards.ts";
import {
  detectNoiseFlagsForChannelText,
  INJECTION_TREATMENT_USER_AUTHORED,
  intentExtractionTreatmentOfDeclaredInjection,
  isAcknowledgementOnlyPromptWithoutExtractableClaim,
  legacyProgrammaticInjectionMarkerIn,
  normalizePromptForDedup,
  parseProgrammaticPromptInjectionProvenanceBlock,
  redactSecrets,
  stableShortHashHex,
  utf8ByteLength,
} from "./redaction-and-noise.ts";
import {
  AGENT_AUTHORED_INTENT_CHANNELS,
  DEFAULT_PROJECTION_OPTIONS,
  DSCC_PARSER_VERSION,
  INTENT_CHANNEL_CONFIDENCE,
  type ActivityGroup,
  type ActivityGroupNarrativeEntry,
  type ActivityGroupSkeletonItem,
  type AssistantClassificationMetrics,
  type AssistantTier,
  type CanonicalAssistantMessageItem,
  type CanonicalOpaqueReasoningSpanItem,
  type CanonicalPlanLifecycleItem,
  type CanonicalReasoningBlockItem,
  type CanonicalStructuredDecisionItem,
  type CanonicalSystemEventItem,
  type CanonicalTimelineItem,
  type CanonicalToolRejectionItem,
  type CanonicalToolStepItem,
  type CanonicalUserPromptItem,
  type CondensedContextProjection,
  type Digest,
  type DocumentReaderProjection,
  type ExecutionRecord,
  type ExecutionStatsSummary,
  type HarnessKind,
  type IntentChannel,
  type LegacyKanbanComparisonProjection,
  type LegacyKanbanFourKindItem,
  type LegacyKanbanMissedItem,
  type Level0Entry,
  type Level2HeavyItem,
  type OpaqueReasoningSpan,
  type ProjectionOptions,
  type RawJsonlLineRecord,
  type RawRecordDisposition,
  type ResolvedProjectionOptions,
  type SessionExtractionTrace,
  type StrictIntentEvidenceProjection,
  type StrictIntentEvidenceSignal,
  type TranscriptDialect,
  type UserPromptInputSegment,
} from "./schema.ts";

function inferFallbackDialect(harness: HarnessKind): TranscriptDialect {
  switch (harness) {
    case "claude":
      return "claude.native.v1";
    case "codex":
      return "codex.rollout.v2";
    case "antigravity":
      return "antigravity.native.v1";
    case "kimi":
      return "kimi.wire.v1";
    case "omp":
      return "omp.session.v1";
  }
}

export function resolveProjectionOptions(
  options?: ProjectionOptions,
): ResolvedProjectionOptions {
  return {
    keepSubstantiveMidTurnInLevel0:
      options?.keepSubstantiveMidTurnInLevel0 ??
      DEFAULT_PROJECTION_OPTIONS.keepSubstantiveMidTurnInLevel0,
    dropPureAcknowledgementsInCondensed:
      options?.dropPureAcknowledgementsInCondensed ??
      DEFAULT_PROJECTION_OPTIONS.dropPureAcknowledgementsInCondensed,
    hideProgrammaticInjectionsInCondensed:
      options?.hideProgrammaticInjectionsInCondensed ??
      DEFAULT_PROJECTION_OPTIONS.hideProgrammaticInjectionsInCondensed,
    level1NarrativeMaxBytes:
      options?.level1NarrativeMaxBytes ?? DEFAULT_PROJECTION_OPTIONS.level1NarrativeMaxBytes,
    level2ItemMaxBytes:
      options?.level2ItemMaxBytes ?? DEFAULT_PROJECTION_OPTIONS.level2ItemMaxBytes,
    redactSecrets: options?.redactSecrets ?? DEFAULT_PROJECTION_OPTIONS.redactSecrets,
    canonicalSourceUri:
      options?.canonicalSourceUri ?? DEFAULT_PROJECTION_OPTIONS.canonicalSourceUri,
  };
}

function maybeRedact(
  text: string,
  enabled: boolean,
  hitSink: string[],
): string {
  if (!enabled || !text) {
    return text;
  }
  const res = redactSecrets(text);
  for (const h of res.hits) {
    hitSink.push(h);
  }
  return res.text;
}

/**
 * 分段各自脱敏后，拼接必须与整条脱敏后的正文逐字相同。
 * 密钥跨越分段边界时（例如粘贴 `password=`、再键入值），整条会被遮盖而单看每一段都不像密钥；
 * 这时照段输出会把明文留在分段里，所以改成只输出一段「分不清」，正文用整条脱敏后的结果。
 */
function redactInputSegmentsConsistently(
  segments: readonly UserPromptInputSegment[],
  redactedWholeText: string,
  enabled: boolean,
): UserPromptInputSegment[] {
  const redacted = segments.map((segment) => ({
    origin: segment.origin,
    text: maybeRedact(segment.text, enabled, []),
  }));
  if (redacted.map((segment) => segment.text).join("") === redactedWholeText) {
    return redacted;
  }
  return [{ origin: "unresolved_after_redaction", text: redactedWholeText }];
}

export function truncateUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  // 二分查找不截断 UTF-8 多字节字符的精确前缀
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // 避开切在 UTF-16 高代理（0xD800..0xDBFF）处导致孤立代理乱码
  if (lo > 0 && lo < text.length) {
    const lastCode = text.charCodeAt(lo - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      lo -= 1;
    }
  }
  return text.slice(0, lo);
}

function truncateUtf8SuffixByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (utf8ByteLength(text.slice(mid)) <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let start = lo;
  // 避开从 UTF-16 低代理（0xDC00..0xDFFF）开始切分
  if (start > 0 && start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

function clampLevel2Content(
  content: string,
  maxBytes: number,
  startByteOffset: number,
  endByteOffset: number,
): { content: string; truncated: boolean; byteLength: number } {
  const fullBytes = utf8ByteLength(content);
  if (fullBytes <= maxBytes) {
    return { content, truncated: false, byteLength: fullBytes };
  }
  const notice = `\n\n...[TRUNCATED: 原始 ${fullBytes} bytes 超出单文件上限 ${maxBytes} bytes；原 transcript 字节区间 ${startByteOffset}..${endByteOffset}]...\n\n`;
  const noticeBytes = utf8ByteLength(notice);
  if (maxBytes <= noticeBytes + 16) {
    const strictPrefix = truncateUtf8ByBytes(content, maxBytes);
    return { content: strictPrefix, truncated: true, byteLength: fullBytes };
  }
  const remaining = maxBytes - noticeBytes;
  const headBudget = Math.floor(remaining / 2);
  const tailBudget = remaining - headBudget;
  const head = truncateUtf8ByBytes(content, headBudget);
  const tail = truncateUtf8SuffixByBytes(content, tailBudget);
  const combined = `${head}${notice}${tail}`;
  return { content: combined, truncated: true, byteLength: fullBytes };
}

export function computeAssistantMetrics(text: string): AssistantClassificationMetrics {
  const nonWhitespaceChars = text.replace(/\s+/g, "").length;
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const hasMarkdownHeading = /^#{1,6}\s+\S/m.test(text);
  const hasMarkdownTable = /\|[^\n]+\|\r?\n\s*\|?\s*:?-{3,}:?/m.test(text);
  const hasCodeFence = /```/.test(text);
  const listMatches = text.match(/^\s*(?:[-*+]|\d+[.)])\s+\S/gm);
  return {
    nonWhitespaceChars,
    paragraphCount: paragraphs.length,
    hasMarkdownHeading,
    hasMarkdownTable,
    hasCodeFence,
    listItemCount: listMatches?.length ?? 0,
  };
}

export function classifyAssistantTier(
  draft: AdapterDraftAssistantMessage,
  isLastNonCommentaryInTurn: boolean,
  hasFollowingToolInTurn: boolean,
): { tier: AssistantTier; reason: string; metrics: AssistantClassificationMetrics } {
  const metrics = computeAssistantMetrics(draft.text);
  const phase = (draft.nativePhase ?? "").toLowerCase();

  if (phase === "final_answer") {
    return {
      tier: "turn_final_response",
      reason: "宿主原生 phase=final_answer（每轮最终回复）",
      metrics,
    };
  }

  if (draft.precedesDecisionTool) {
    return {
      tier: "pre_decision_context",
      reason: `紧邻结构化决策工具（${draft.accompaniedToolNames.join(", ")}）之前产出的分析/上下文，恒留 Level 0`,
      metrics,
    };
  }

  if (phase === "commentary") {
    return {
      tier: "mid_turn_narration",
      reason: "宿主原生 phase=commentary（回合中途过渡句，收进过程组 Level 1 直接完整展示）",
      metrics,
    };
  }

  if (
    isLastNonCommentaryInTurn &&
    !hasFollowingToolInTurn &&
    draft.accompaniedToolNames.length === 0
  ) {
    return {
      tier: "turn_final_response",
      reason: "本轮最后一条无伴随工具调用的实质回复",
      metrics,
    };
  }

  // 回合中途伴随普通工具或后有后续工具步骤的文本：区分实质性分析段落 vs 过渡句
  const isSubstantive =
    metrics.hasMarkdownHeading ||
    metrics.hasMarkdownTable ||
    metrics.hasCodeFence ||
    metrics.listItemCount >= 3 ||
    (metrics.nonWhitespaceChars >= 280 && metrics.paragraphCount >= 2);

  if (isSubstantive) {
    const reasons: string[] = [];
    if (metrics.hasMarkdownHeading) reasons.push("含标题");
    if (metrics.hasMarkdownTable) reasons.push("含表格");
    if (metrics.hasCodeFence) reasons.push("含代码块");
    if (metrics.listItemCount >= 3) reasons.push(`含 ${metrics.listItemCount} 项列表`);
    if (metrics.nonWhitespaceChars >= 280 && metrics.paragraphCount >= 2) {
      reasons.push(`${metrics.nonWhitespaceChars} 字/${metrics.paragraphCount} 段`);
    }
    return {
      tier: "mid_turn_substantive_analysis",
      reason: `回合中途实质性分析段落（${reasons.join("、")}）；默认留 Level 0，可一键切至 Level 1 对比`,
      metrics,
    };
  }

  return {
    tier: "mid_turn_narration",
    reason: `回合中途短过程播报/过渡句（${metrics.nonWhitespaceChars} 字，伴随工具：${draft.accompaniedToolNames.slice(0, 3).join(", ") || "后续工具"}），收进过程组 Level 1 完整展示`,
    metrics,
  };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildActivityGroupSummaryLine(group: ActivityGroup): string {
  const parts: string[] = [];
  parts.push(`${group.counts.totalSteps} 步过程`);
  if (group.counts.narrativeCount > 0) {
    parts.push(`${group.counts.narrativeCount} 段过渡句`);
  }
  if (group.counts.substantiveFoldedCount > 0) {
    parts.push(`${group.counts.substantiveFoldedCount} 段折叠分析`);
  }
  const kindCounts = new Map<string, number>();
  for (const sk of group.level1SkeletonItems) {
    if (sk.kind === "reasoning_block") {
      kindCounts.set("推理", (kindCounts.get("推理") ?? 0) + 1);
    } else {
      const label =
        sk.toolKind === "read"
          ? "读取"
          : sk.toolKind === "search"
            ? "检索"
            : sk.toolKind === "edit"
              ? "编辑"
              : sk.toolKind === "command"
                ? "命令"
                : sk.toolKind === "web"
                  ? "联网"
                  : sk.toolKind === "agent"
                    ? "子代理"
                    : "工具";
      kindCounts.set(label, (kindCounts.get(label) ?? 0) + 1);
    }
  }
  for (const [label, count] of kindCounts.entries()) {
    parts.push(`${count} 次${label}`);
  }
  if (group.touchedFiles.length > 0) {
    const sampleFiles = group.touchedFiles.slice(0, 3).map(basenameOfPath).join(", ");
    const suffix = group.touchedFiles.length > 3 ? ` 等 ${group.touchedFiles.length} 文件` : "";
    parts.push(`涉及 ${sampleFiles}${suffix}`);
  }
  if (group.counts.errorCount > 0) {
    parts.push(`${group.counts.errorCount} 处错误`);
  }
  parts.push(`原始 ${formatByteSize(group.rawBytes)}`);
  return parts.join(" · ");
}

function truncatePlanTextHeadTail(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  const marker = "\n...[TRUNCATED]...\n";
  const avail = Math.max(40, maxChars - marker.length);
  const headChars = Math.floor(avail * 0.4);
  const tailChars = avail - headChars;
  return `${chars.slice(0, headChars).join("")}${marker}${chars.slice(chars.length - tailChars).join("")}`;
}

export function renderCondensedHeaderMarkdown(
  harness: HarnessKind,
  sessionId: string | null,
  sourceFile: string,
  options: ResolvedProjectionOptions,
): string {
  const lines: string[] = [];
  lines.push(`# 会话缩略主干上下文（Level 0 · Condensed Context）`);
  lines.push("");
  lines.push(`- **Harness**: \`${harness}\``);
  if (sessionId) {
    lines.push(`- **Session ID**: \`${sessionId}\``);
  }
  lines.push(`- **Source**: \`${sourceFile}\``);
  lines.push(
    `- **实质性分析段落落位**: ${options.keepSubstantiveMidTurnInLevel0 ? "默认保留在 Level 0" : "已折叠进过程组 Level 1（直接完整可读）"}`,
  );
  lines.push(
    `- **逐级下探方式（零 Bash 兼容）**: 展开过程叙事（完整过渡句/分析段落）与工具骨架请 \`Read("groups/ag-NNN.md")\`；精读工具入参/输出或完整推理请 \`Read("items/item-NNN.txt")\`；跨折叠检索请 \`Grep("<关键词>", path="items/")\`。`,
  );
  lines.push("");
  lines.push("> **背景权威边界说明**：本文件是从上游会话确定性提取的历史上下文快照，用于快速对齐目标、已做决策与约束，不自动代表新一轮真人批准或覆盖当前任务规则。");
  lines.push("");
  lines.push("---");
  return lines.join("\n");
}

export function renderLevel0EntryMarkdown(entry: Level0Entry): string {
  const lines: string[] = [];
  if (entry.entryKind === "activity_group") {
    const g = entry.group;
    lines.push(`> ▸ **[过程组 \`${g.groupId}\`]** ${g.summaryLine}`);
    lines.push(
      `> 下探过程叙事与骨架：\`Read("groups/${g.groupId}.md")\` ｜ 跨折叠全文检索：\`Grep("<关键词>", path="items/")\``,
    );
    return lines.join("\n");
  }

  const item = entry.item;
  if (item.kind === "user_prompt") {
    const badges: string[] = [`Turn ${item.turnNumber}`, `L${item.sourceSpan.startLine}`];
    if (item.authorship === "programmatic_injection") {
      badges.push("程序化注入 · 仅情境");
    } else {
      badges.push("人类输入");
    }
    if (item.isPureAcknowledgement) {
      badges.push("纯确认词");
    }
    lines.push(`## 👤 用户 [${badges.join(" · ")}]`);
    lines.push("");
    lines.push(item.text);
    return lines.join("\n");
  }

  if (item.kind === "structured_user_decision") {
    lines.push(
      `## 🗳️ 结构化用户决策 [${item.decisionToolName} · ${item.resolutionState} · L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}]`,
    );
    lines.push("");
    for (let qIdx = 0; qIdx < item.questions.length; qIdx += 1) {
      const q = item.questions[qIdx]!;
      lines.push(`### Q${qIdx + 1}${q.header ? `（${q.header}）` : ""}：${q.questionText}`);
      if (q.options.length > 0) {
        for (const opt of q.options) {
          const chosen = q.selectedOptionLabels.includes(opt.label);
          const mark = chosen ? "✅" : "○";
          lines.push(
            `- ${mark} **${opt.label}**${opt.description ? ` — ${opt.description}` : ""}`,
          );
        }
      }
      if (q.selectedOptionLabels.length > 0) {
        lines.push(`- **用户选择**：${q.selectedOptionLabels.join("；")}`);
      }
      if (q.freeTextNote) {
        lines.push(`- **用户自由备注 / 补充说明**：${q.freeTextNote}`);
      } else if (q.selectedOptionLabels.length === 0 && q.rawAnswerText) {
        lines.push(`- **用户回答**：${q.rawAnswerText}`);
      }
      lines.push("");
    }
    if (item.followupPromptExcerpt) {
      lines.push(`> 紧随手打摘录：${item.followupPromptExcerpt}`);
    }
    return lines.join("\n").trimEnd();
  }

  if (item.kind === "plan_lifecycle_event") {
    const stageLabel =
      item.stage === "approved"
        ? "计划已批准"
        : item.stage === "rejected"
          ? "计划被拒绝"
          : item.stage === "rejected_followup"
            ? "计划拒绝后的修改指令"
            : item.stage === "proposed_without_recorded_verdict"
              ? "计划已提出（无结构化表态记录）"
              : "计划提议";
    lines.push(
      `## 📋 ${stageLabel} [Turn ${item.turnNumber} · L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}]`,
    );
    lines.push("");
    if (item.planFilePath) {
      lines.push(`- 计划文件：\`${item.planFilePath}\``);
    }
    if (item.followupInstructionText) {
      lines.push(item.followupInstructionText);
    } else if (item.planText) {
      const excerpt =
        item.stage === "rejected"
          ? truncatePlanTextHeadTail(item.planText, 2400)
          : item.planText.length > 2400
            ? `${item.planText.slice(0, 2400)}\n...(已截断)`
            : item.planText;
      lines.push(excerpt);
    } else if (item.approvalEvidence) {
      lines.push(item.approvalEvidence);
    } else if (item.stage === "rejected") {
      lines.push("User rejected plan");
    }
    return lines.join("\n");
  }

  if (item.kind === "tool_rejection_event") {
    lines.push(
      `## ⛔ 用户拒绝工具调用 [${item.toolName} · L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}]`,
    );
    lines.push("");
    if (item.toolInputSummary) {
      lines.push(`- 被拒目标：\`${item.toolInputSummary}\``);
    }
    lines.push(`- 拒绝记录：${item.rejectionText}`);
    return lines.join("\n");
  }

  const tierLabel =
    item.tier === "turn_final_response"
      ? "本轮最终回复"
      : item.tier === "pre_decision_context"
        ? "决策前关键分析"
        : "中途实质性分析";
  lines.push(
    `## 🤖 Assistant [${tierLabel} · Turn ${item.turnNumber} · L${item.sourceSpan.startLine}]`,
  );
  lines.push("");
  lines.push(item.text);
  return lines.join("\n");
}

function renderCondensedMarkdown(
  harness: HarnessKind,
  sessionId: string | null,
  sourceFile: string,
  level0Entries: readonly Level0Entry[],
  options: ResolvedProjectionOptions,
): string {
  const blocks: string[] = [
    renderCondensedHeaderMarkdown(harness, sessionId, sourceFile, options),
    ...level0Entries.map((entry) => renderLevel0EntryMarkdown(entry)),
  ];
  return blocks.join("\n\n").trim() + "\n";
}

function makeStrictSignal(
  harness: HarnessKind,
  sourceFile: string,
  channel: IntentChannel,
  text: string,
  timestampIso: string | null,
  sourceLocator: string,
  startLine: number,
  endLine: number,
  decisionContext: Record<string, unknown>,
  redactionHits: string[],
  noiseFlagsOverride?: CanonicalUserPromptItem["noiseFlags"],
): StrictIntentEvidenceSignal {
  const signalId = stableShortHashHex(
    `${harness} ${sourceFile} ${sourceLocator} ${channel} ${normalizePromptForDedup(text)}`,
  );
  const noiseFlags = noiseFlagsOverride ?? detectNoiseFlagsForChannelText(channel, text);
  const isPureAck = isAcknowledgementOnlyPromptWithoutExtractableClaim(channel, text);
  return {
    signalId,
    harness,
    channel,
    channelConfidence: INTENT_CHANNEL_CONFIDENCE[channel],
    isAgentAuthoredChannel: AGENT_AUTHORED_INTENT_CHANNELS.has(channel),
    text,
    timestampIso,
    sourceFile,
    sourceLocator,
    startLine,
    endLine,
    decisionContext,
    noiseFlags,
    isPureAcknowledgement: isPureAck,
    isRecommendedForRemovalByDefault: noiseFlags.some((f) => f.recommendedForRemovalByDefault),
    redactionHits: [...redactionHits],
  };
}

export function projectStrictIntentEvidence(
  canonicalItems: readonly CanonicalTimelineItem[],
  metadata: {
    harness: HarnessKind;
    sessionId: string | null;
    sourceFile: string;
    knownStructuralGaps: readonly string[];
  },
): StrictIntentEvidenceProjection {
  const signals: StrictIntentEvidenceSignal[] = [];

  for (const item of canonicalItems) {
    if (item.kind === "user_prompt") {
      const channel: IntentChannel =
        item.authorship === "programmatic_injection"
          ? "programmatic_prompt_injection_declared_by_delivery_layer"
          : "typed_user_prompt";
      const decisionContext: Record<string, unknown> =
        channel === "programmatic_prompt_injection_declared_by_delivery_layer"
          ? {
              kind: "programmatic_prompt_injection_declared_by_delivery_layer",
              declarationSource: item.programmaticDeclarationSource,
              ...(item.programmaticProvenanceFields ?? {}),
            }
          : {};
      signals.push(
        makeStrictSignal(
          metadata.harness,
          metadata.sourceFile,
          channel,
          item.text,
          item.timestampIso,
          item.sourceSpan.sourceLocator,
          item.sourceSpan.startLine,
          item.sourceSpan.endLine,
          decisionContext,
          item.redactionHits,
          item.noiseFlags,
        ),
      );
      continue;
    }

    if (item.kind === "structured_user_decision") {
      for (let idx = 0; idx < item.questions.length; idx += 1) {
        const q = item.questions[idx]!;
        const optLines = q.options.map(
          (o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`,
        );
        const posedText = [
          `[Agent 提出决策问题] ${q.questionText}`,
          ...optLines,
        ].join("\n");
        const baseLocator = `${item.sourceSpan.sourceLocator}#q${idx}`;

        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "agent_posed_decision_question_with_options",
            posedText,
            item.timestampIso,
            `${baseLocator}#posed`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            {
              decisionToolName: item.decisionToolName,
              questionHeader: q.header,
              questionText: q.questionText,
              options: q.options,
              userAnswerState: item.resolutionState,
              selectedOptionLabels: q.selectedOptionLabels,
              freeTextNote: q.freeTextNote,
              rawAnswerText: q.rawAnswerText,
              followupPromptExcerpt: item.followupPromptExcerpt,
            },
            item.redactionHits,
          ),
        );

        if (q.selectedOptionLabels.length > 0) {
          signals.push(
            makeStrictSignal(
              metadata.harness,
              metadata.sourceFile,
              "structured_question_selected_option",
              q.selectedOptionLabels.join(" | "),
              item.timestampIso,
              `${baseLocator}#selected`,
              item.sourceSpan.startLine,
              item.sourceSpan.endLine,
              {
                decisionToolName: item.decisionToolName,
                questionText: q.questionText,
                options: q.options,
              },
              item.redactionHits,
            ),
          );
        }

        if (q.freeTextNote) {
          signals.push(
            makeStrictSignal(
              metadata.harness,
              metadata.sourceFile,
              "structured_question_free_text_note",
              q.freeTextNote,
              item.timestampIso,
              `${baseLocator}#note`,
              item.sourceSpan.startLine,
              item.sourceSpan.endLine,
              {
                decisionToolName: item.decisionToolName,
                questionText: q.questionText,
                selectedOptionLabels: q.selectedOptionLabels,
              },
              item.redactionHits,
            ),
          );
        } else if (
          item.resolutionState === "answered" &&
          q.selectedOptionLabels.length === 0 &&
          q.rawAnswerText &&
          q.rawAnswerText.trim()
        ) {
          // 缺失结构化 toolUseResult 但记录了已作答原始文本时，不丢弃用户回答信号
          signals.push(
            makeStrictSignal(
              metadata.harness,
              metadata.sourceFile,
              "structured_question_free_text_note",
              q.rawAnswerText.trim(),
              item.timestampIso,
              `${baseLocator}#raw-answer`,
              item.sourceSpan.startLine,
              item.sourceSpan.endLine,
              {
                decisionToolName: item.decisionToolName,
                questionText: q.questionText,
                selectedOptionLabels: [],
                fromRawAnswerFallback: true,
              },
              item.redactionHits,
            ),
          );
        }
      }

      // 用户拒绝结构化问答且附带内联修改意见时，产出独立高置信真人意图信号
      if (
        item.resolutionState === "user_rejected_without_answering" &&
        item.followupPromptExcerpt &&
        item.followupPromptExcerpt.trim()
      ) {
        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "structured_question_free_text_note",
            item.followupPromptExcerpt.trim(),
            item.timestampIso,
            `${item.sourceSpan.sourceLocator}#rejection-followup`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            {
              decisionToolName: item.decisionToolName,
              resolutionState: item.resolutionState,
              isInlineRejectionInstruction: true,
            },
            item.redactionHits,
          ),
        );
      }
      continue;
    }

    if (item.kind === "plan_lifecycle_event") {
      if (item.stage === "approved") {
        const text = (item.planText ?? item.approvalEvidence ?? "User approved plan").slice(0, 4000);
        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "plan_acceptance_sidelong_endorsement",
            text,
            item.timestampIso,
            `${item.sourceSpan.sourceLocator}#plan-approved`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            { planFilePath: item.planFilePath, approvalEvidence: item.approvalEvidence },
            item.redactionHits,
          ),
        );
      } else if (item.stage === "rejected") {
        const text = truncatePlanTextHeadTail(
          item.planText ?? item.approvalEvidence ?? "User rejected plan",
          4000,
        );
        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "plan_rejection_repudiated_plan_body",
            text,
            item.timestampIso,
            `${item.sourceSpan.sourceLocator}#plan-rejected`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            { planFilePath: item.planFilePath },
            item.redactionHits,
          ),
        );
      } else if (item.stage === "rejected_followup" && item.followupInstructionText) {
        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "plan_rejection_followup_instruction",
            item.followupInstructionText,
            item.timestampIso,
            `${item.sourceSpan.sourceLocator}#plan-rejected-followup`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            { relatedPlanToolCallId: item.toolCallId },
            item.redactionHits,
          ),
        );
      } else if (item.stage === "proposed_without_recorded_verdict") {
        const text = (item.planText ?? "Plan proposed without recorded verdict").slice(0, 4000);
        signals.push(
          makeStrictSignal(
            metadata.harness,
            metadata.sourceFile,
            "agent_proposed_plan_body_without_recorded_user_verdict",
            text,
            item.timestampIso,
            `${item.sourceSpan.sourceLocator}#plan-no-verdict`,
            item.sourceSpan.startLine,
            item.sourceSpan.endLine,
            { followupPromptExcerpt: item.approvalEvidence },
            item.redactionHits,
          ),
        );
      }
      continue;
    }

    if (item.kind === "tool_rejection_event") {
      signals.push(
        makeStrictSignal(
          metadata.harness,
          metadata.sourceFile,
          "tool_use_rejection",
          `[拒绝调用 ${item.toolName}${item.toolInputSummary ? `: ${item.toolInputSummary}` : ""}] ${item.rejectionText}`,
          item.timestampIso,
          `${item.sourceSpan.sourceLocator}#tool-rejection`,
          item.sourceSpan.startLine,
          item.sourceSpan.endLine,
          { toolName: item.toolName, toolInputSummary: item.toolInputSummary },
          item.redactionHits,
        ),
      );
    }
  }

  const channelCounts: Partial<Record<IntentChannel, number>> = {};
  for (const s of signals) {
    channelCounts[s.channel] = (channelCounts[s.channel] ?? 0) + 1;
  }

  const highConfHuman = signals.filter(
    (s) =>
      !s.isAgentAuthoredChannel &&
      s.channelConfidence === "high" &&
      !s.isPureAcknowledgement &&
      !s.isRecommendedForRemovalByDefault,
  );

  return {
    schemaVersion: "1.0",
    harness: metadata.harness,
    sessionId: metadata.sessionId,
    sourceFile: metadata.sourceFile,
    completeness:
      metadata.knownStructuralGaps.length > 0
        ? "partial_with_known_structural_gaps"
        : "complete",
    knownStructuralGaps: [...metadata.knownStructuralGaps],
    signals,
    channelCounts,
    handoverIntentSummary: {
      highConfidenceHumanSignalsCount: highConfHuman.length,
      structuredDecisionCount:
        (channelCounts.structured_question_selected_option ?? 0) +
        (channelCounts.structured_question_free_text_note ?? 0),
      planVerdictCount:
        (channelCounts.plan_acceptance_sidelong_endorsement ?? 0) +
        (channelCounts.plan_rejection_repudiated_plan_body ?? 0) +
        (channelCounts.plan_rejection_followup_instruction ?? 0),
      toolRejectionCount: channelCounts.tool_use_rejection ?? 0,
      topHumanDirectives: highConfHuman.slice(0, 8).map((s) => s.text.slice(0, 220)),
    },
  };
}

/**
 * 模拟现行 cline-kanban（read-task-session-intent-material + 文档阅读器现状）的 4 类提取口径，
 * 供可视化一键对照，直观显示旧口径的静默丢漏（如 Antigravity ask_question、Claude/Codex 问答折叠、程序化注入未剥离等）。
 */
function buildLegacyKanbanComparison(
  canonicalItems: readonly CanonicalTimelineItem[],
): LegacyKanbanComparisonProjection {
  const capturedItems: LegacyKanbanFourKindItem[] = [];
  const missedItems: LegacyKanbanMissedItem[] = [];

  for (const item of canonicalItems) {
    if (item.kind === "user_prompt") {
      capturedItems.push({
        legacyKind: "user_prompt",
        sourceItemId: item.id,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        textPreview: item.text.slice(0, 180),
      });
      if (item.authorship === "programmatic_injection" || item.isRecommendedForRemovalByDefault) {
        missedItems.push({
          sourceItemId: item.id,
          kind: "false_positive_machine_prompt",
          startLine: item.sourceSpan.startLine,
          reasonMissedInLegacy:
            "现行 cline-kanban 未识别程序化自提示/机器横幅，会将其误当作真人输入混入上下文",
          preview: item.text.slice(0, 140),
        });
      }
      continue;
    }

    if (item.kind === "structured_user_decision") {
      if (item.decisionToolName === "ask_question") {
        missedItems.push({
          sourceItemId: item.id,
          kind: "structured_user_decision",
          startLine: item.sourceSpan.startLine,
          reasonMissedInLegacy:
            "现行 read-task-session-intent-material.ts 白名单缺 ask_question 且强依赖 toolCallId，Antigravity 问答与用户回答被静默丢弃",
          preview: item.questions.map((q) => q.questionText).join(" / ").slice(0, 160),
        });
      } else {
        // 对齐现行 read-task-session-intent-material.ts：按 toolCallId 配对，
        // 只要存在配对工具结果行（即使被取消/报错）旧流程都会收录为 user_question_answer。
        capturedItems.push({
          legacyKind: "user_question",
          sourceItemId: item.id,
          startLine: item.sourceSpan.startLine,
          endLine: item.sourceSpan.endLine,
          textPreview: item.questions.map((q) => q.questionText).join(" | ").slice(0, 180),
        });
        const hasPairedToolResultLine =
          item.resolutionState === "answered" ||
          item.resolutionState === "user_rejected_without_answering" ||
          item.sourceSpan.endLine > item.sourceSpan.startLine;
        if (hasPairedToolResultLine) {
          capturedItems.push({
            legacyKind: "user_question_answer",
            sourceItemId: item.id,
            startLine: item.sourceSpan.startLine,
            endLine: item.sourceSpan.endLine,
            textPreview:
              item.resolutionState === "answered"
                ? item.questions
                    .map(
                      (q) =>
                        `${q.questionText} => ${q.selectedOptionLabels.join(", ") || q.freeTextNote || q.rawAnswerText || "(未答)"}`,
                    )
                    .join(" | ")
                    .slice(0, 180)
                : `[旧口径按 toolCallId 误收非回答工具结果 · ${item.resolutionState}] ${item.followupPromptExcerpt || "(工具错误/取消回执)"}`.slice(
                    0,
                    180,
                  ),
          });
          if (item.resolutionState !== "answered") {
            missedItems.push({
              sourceItemId: item.id,
              kind: "false_positive_legacy_question_answer",
              startLine: item.sourceSpan.startLine,
              reasonMissedInLegacy: `现行 read-task-session-intent-material.ts 仅按 toolCallId 配对结果，未校验状态，会将 ${item.resolutionState} 工具错误/取消回执混作 user_question_answer`,
              preview: (item.followupPromptExcerpt || item.questions.map((q) => q.questionText).join(" / ")).slice(
                0,
                160,
              ),
            });
          }
        }
        missedItems.push({
          sourceItemId: item.id,
          kind: "document_reader_collapsed_decision",
          startLine: item.sourceSpan.startLine,
          reasonMissedInLegacy:
            "现行文档阅读器未给历史转录设置 meta.userDecision，导致该问答被降级为普通 tool 折叠进 activity_group，且在「仅对话」模式下彻底消失",
          preview: item.questions.map((q) => q.questionText).join(" / ").slice(0, 160),
        });
      }
      continue;
    }

    if (item.kind === "plan_lifecycle_event") {
      missedItems.push({
        sourceItemId: item.id,
        kind: "plan_lifecycle_event",
        startLine: item.sourceSpan.startLine,
        reasonMissedInLegacy: `现行 read-task-session-intent-material.ts 仅含 4 类（user_prompt / agent_turn_final_response / user_question / user_question_answer），不提取计划生命周期事件 (${item.stage})`,
        preview: (item.followupInstructionText ?? item.planText ?? item.approvalEvidence ?? item.stage).slice(0, 160),
      });
      continue;
    }

    if (item.kind === "tool_rejection_event") {
      missedItems.push({
        sourceItemId: item.id,
        kind: "tool_rejection_event",
        startLine: item.sourceSpan.startLine,
        reasonMissedInLegacy: "现行 4 类口径未提取用户主动拒绝工具调用（tool_use_rejection）",
        preview: `${item.toolName}: ${item.rejectionText.slice(0, 120)}`,
      });
      continue;
    }

    if (item.kind === "assistant_message") {
      if (item.tier === "turn_final_response") {
        capturedItems.push({
          legacyKind: "agent_turn_final_response",
          sourceItemId: item.id,
          startLine: item.sourceSpan.startLine,
          endLine: item.sourceSpan.endLine,
          textPreview: item.text.slice(0, 180),
        });
      } else if (item.tier === "pre_decision_context" || item.tier === "mid_turn_substantive_analysis") {
        missedItems.push({
          sourceItemId: item.id,
          kind: item.tier,
          startLine: item.sourceSpan.startLine,
          reasonMissedInLegacy:
            item.tier === "pre_decision_context"
              ? "现行仅取最后一段回复时会丢失决策提问前的长篇关键分析上下文"
              : "现行无 4 档分级，易把中途实质性分析段落与短过渡句混为一谈或整段遗漏",
          preview: item.text.slice(0, 160),
        });
      }
    }
  }

  return { capturedItems, missedItems };
}

const DISPOSITION_PRIORITY: Readonly<Record<RawRecordDisposition, number>> = {
  kept_level0: 6,
  folded_level1_narrative: 5,
  folded_level1_skeleton_level2_body: 4,
  folded_opaque_reasoning: 3,
  removed_duplicate_envelope: 2,
  removed_noise_or_meta: 1,
};

function updateRawLineDisposition(
  rawRec: RawJsonlLineRecord,
  disposition: RawRecordDisposition,
  reason: string,
  detail: string,
  itemId?: string,
  groupId?: string | null,
  level2ItemId?: string | null,
  isSemanticItem = true,
): void {
  if (itemId && !rawRec.canonicalItemIds.includes(itemId)) {
    rawRec.canonicalItemIds.push(itemId);
  }
  if (groupId && !rawRec.groupId) {
    rawRec.groupId = groupId;
  }
  if (level2ItemId && !rawRec.level2ItemIds.includes(level2ItemId)) {
    rawRec.level2ItemIds.push(level2ItemId);
  }
  if (isSemanticItem) {
    rawRec.classification = "mapped";
  }
  if (DISPOSITION_PRIORITY[disposition] >= DISPOSITION_PRIORITY[rawRec.disposition]) {
    rawRec.disposition = disposition;
    rawRec.reasonCode = resolveDispositionReasonCode(
      reason,
      isSemanticItem ? "machine_authored_user_channel_noise" : rawRec.reasonCode,
    );
    rawRec.dispositionReason = reason;
    rawRec.dispositionDetail = detail;
  }
}

/** 计算与墙钟、cwd、sourceFile、signalId 无关的 Trace 语义摘要（供 core / bundle / quality 共享）。 */
export function computeTraceSemanticDigest(trace: SessionExtractionTrace): Digest {
  return sha256CanonicalJsonDigest([
    "trace-semantic/v1",
    trace.metadata.harness,
    trace.metadata.dialect,
    trace.metadata.parserVersion,
    trace.canonicalItems.map((item) => [
      item.kind,
      item.authorship,
      item.contentDigest,
      item.sourceSpan.startLine,
      item.sourceSpan.endLine,
    ]),
    trace.rawLines.map((line) => [
      line.lineNumber,
      line.classification,
      line.disposition,
      line.reasonCode,
      line.unrecognizedContentBlocks,
    ]),
    trace.condensed.level2Items.map((l2) => [l2.itemId, l2.kind, l2.contentDigest]),
  ]);
}

export function buildSessionExtractionTrace(
  parsed: AdapterParseOutput,
  optionsInput?: ProjectionOptions,
): SessionExtractionTrace {
  const options = resolveProjectionOptions(optionsInput);
  const rawLines: RawJsonlLineRecord[] = parsed.rawLines.map((line) => {
    const hits: string[] = [];
    const preview = maybeRedact(line.rawPreview, options.redactSecrets, hits);
    return {
      ...line,
      rawPreview: preview,
      canonicalItemIds: [],
      groupId: null,
      level2ItemIds: [],
    };
  });
  const rawLineByNo = new Map<number, RawJsonlLineRecord>();
  for (const r of rawLines) {
    rawLineByNo.set(r.lineNumber, r);
  }

  // 第一步：为每条 draft 分配 turnNumber（按人类用户输入边界递增，前置 system_event 不消耗 Turn 1）
  const turnNumbers: number[] = [];
  let currentTurn = 0;
  for (const draft of parsed.draftItems) {
    if (draft.kind === "system_event") {
      turnNumbers.push(currentTurn === 0 ? 1 : currentTurn);
      continue;
    }
    if (draft.kind === "user_prompt") {
      const declared = parseProgrammaticPromptInjectionProvenanceBlock(draft.text);
      const isMachineOnly =
        draft.forceProgrammatic === true ||
        (declared !== null &&
          intentExtractionTreatmentOfDeclaredInjection(declared.fields) !==
            INJECTION_TREATMENT_USER_AUTHORED) ||
        legacyProgrammaticInjectionMarkerIn(draft.text) !== null;
      if (!isMachineOnly) {
        currentTurn += 1;
      } else if (currentTurn === 0) {
        currentTurn = 1;
      }
    } else if (draft.kind === "plan_lifecycle_event" && draft.stage === "rejected_followup") {
      currentTurn += 1;
    } else if (currentTurn === 0) {
      currentTurn = 1;
    }
    turnNumbers.push(currentTurn);
  }

  // 计算每轮最后一条非 commentary assistant_message 的索引，用于精确区分 turn_final_response
  const lastNonCommentaryAssistantIdxByTurn = new Map<number, number>();
  for (let i = 0; i < parsed.draftItems.length; i += 1) {
    const d = parsed.draftItems[i]!;
    if (d.kind === "assistant_message" && (d.nativePhase ?? "").toLowerCase() !== "commentary") {
      lastNonCommentaryAssistantIdxByTurn.set(turnNumbers[i]!, i);
    }
  }

  // 第二步：构建脱敏后的规范化 CanonicalTimelineItem[]（同轮次同角色连续 opaque_reasoning 按边界安全合并）
  const canonicalItems: CanonicalTimelineItem[] = [];
  const draftRawLineNumbersByCanonicalId = new Map<string, number[]>();
  let totalRedactionHits = 0;
  let canonicalSeq = 0;

  interface PendingOpaqueAccumulator {
    turnNumber: number;
    timestampIso: string | null;
    sourceRefs: string[];
    ciphertextDigests: Digest[];
    rawLineNumbers: number[];
    startLine: number;
    endLine: number;
    startByteOffset: number;
    endByteOffset: number;
    sourceLocator: string;
  }

  let pendingOpaque: PendingOpaqueAccumulator | null = null;

  const flushPendingOpaque = (): void => {
    if (!pendingOpaque) {
      return;
    }
    canonicalSeq += 1;
    const id = `ci-${String(canonicalSeq).padStart(4, "0")}`;
    const uniqueLines = [...new Set(pendingOpaque.rawLineNumbers)].sort((a, b) => a - b);
    draftRawLineNumbersByCanonicalId.set(id, uniqueLines);
    let rawBytes = 0;
    for (const ln of uniqueLines) {
      rawBytes += rawLineByNo.get(ln)?.byteLength ?? 0;
    }
    const span: OpaqueReasoningSpan = {
      kind: "opaque_reasoning_span",
      count: pendingOpaque.sourceRefs.length,
      sourceRefs: [...pendingOpaque.sourceRefs],
      ciphertextDigests: [...pendingOpaque.ciphertextDigests],
      readable: false,
      startLine: pendingOpaque.startLine,
      endLine: pendingOpaque.endLine,
      rawLineNumbers: uniqueLines,
    };
    const item: CanonicalOpaqueReasoningSpanItem = {
      id,
      contentDigest: sha256CanonicalJsonDigest([
        "canonical/v2",
        "opaque_reasoning_span",
        span.count,
        span.sourceRefs,
        span.ciphertextDigests,
        span.startLine,
        span.endLine,
      ]),
      kind: "opaque_reasoning_span",
      turnNumber: pendingOpaque.turnNumber,
      timestampIso: pendingOpaque.timestampIso,
      authorship: "agent_authored",
      sourceSpan: {
        startLine: pendingOpaque.startLine,
        endLine: pendingOpaque.endLine,
        startByteOffset: pendingOpaque.startByteOffset,
        endByteOffset: pendingOpaque.endByteOffset,
        sourceLocator: pendingOpaque.sourceLocator,
      },
      rawBytes,
      redactionHits: [],
      span,
    };
    canonicalItems.push(item);
    pendingOpaque = null;
  };

  for (let i = 0; i < parsed.draftItems.length; i += 1) {
    const draft = parsed.draftItems[i]!;
    const turnNumber = turnNumbers[i]!;

    if (draft.kind === "opaque_reasoning") {
      if (pendingOpaque && pendingOpaque.turnNumber === turnNumber) {
        pendingOpaque.sourceRefs.push(draft.sourceRef);
        pendingOpaque.ciphertextDigests.push(draft.ciphertextDigest);
        pendingOpaque.rawLineNumbers.push(...draft.rawLineNumbers);
        pendingOpaque.startLine = Math.min(pendingOpaque.startLine, draft.sourceSpan.startLine);
        pendingOpaque.endLine = Math.max(pendingOpaque.endLine, draft.sourceSpan.endLine);
        pendingOpaque.startByteOffset = Math.min(
          pendingOpaque.startByteOffset,
          draft.sourceSpan.startByteOffset,
        );
        pendingOpaque.endByteOffset = Math.max(
          pendingOpaque.endByteOffset,
          draft.sourceSpan.endByteOffset,
        );
      } else {
        flushPendingOpaque();
        pendingOpaque = {
          turnNumber,
          timestampIso: draft.timestampIso,
          sourceRefs: [draft.sourceRef],
          ciphertextDigests: [draft.ciphertextDigest],
          rawLineNumbers: [...draft.rawLineNumbers],
          startLine: draft.sourceSpan.startLine,
          endLine: draft.sourceSpan.endLine,
          startByteOffset: draft.sourceSpan.startByteOffset,
          endByteOffset: draft.sourceSpan.endByteOffset,
          sourceLocator: draft.sourceSpan.sourceLocator,
        };
      }
      continue;
    }

    // 遇任何非 opaque 项（用户决策、工具、计划、消息、可读推理等）立即断开，绝不跨边界折叠
    flushPendingOpaque();

    canonicalSeq += 1;
    const id = `ci-${String(canonicalSeq).padStart(4, "0")}`;
    const hits: string[] = [];
    draftRawLineNumbersByCanonicalId.set(id, draft.rawLineNumbers);

    const calcRawBytes = (): number => {
      let sum = 0;
      for (const ln of new Set(draft.rawLineNumbers)) {
        sum += rawLineByNo.get(ln)?.byteLength ?? 0;
      }
      return sum;
    };

    if (draft.kind === "user_prompt") {
      const declared = parseProgrammaticPromptInjectionProvenanceBlock(draft.text);
      const legacyMarker = declared ? null : legacyProgrammaticInjectionMarkerIn(draft.text);

      let authorship: CanonicalUserPromptItem["authorship"] = "human_typed";
      let programmaticDeclarationSource: string | null = null;
      let programmaticProvenanceFields: Record<string, string> | null = null;
      let textBody = draft.text;

      if (draft.forceProgrammatic) {
        authorship = "programmatic_injection";
        programmaticDeclarationSource = draft.forceProgrammaticReason ?? "adapter_marked";
      } else if (declared) {
        programmaticProvenanceFields = declared.fields;
        const treatment = intentExtractionTreatmentOfDeclaredInjection(declared.fields);
        textBody = declared.body;
        if (treatment !== INJECTION_TREATMENT_USER_AUTHORED) {
          authorship = "programmatic_injection";
          programmaticDeclarationSource = declared.declarationSource;
        }
      } else if (legacyMarker) {
        authorship = "programmatic_injection";
        programmaticDeclarationSource = `legacy_marker:${legacyMarker}`;
      }

      const redactedText = maybeRedact(textBody, options.redactSecrets, hits);
      const channel: IntentChannel =
        authorship === "programmatic_injection"
          ? "programmatic_prompt_injection_declared_by_delivery_layer"
          : "typed_user_prompt";
      const noiseFlags = detectNoiseFlagsForChannelText(channel, redactedText);
      const isPureAck = isAcknowledgementOnlyPromptWithoutExtractableClaim(channel, redactedText);

      const item: CanonicalUserPromptItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "user_prompt",
          authorship,
          redactedText,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "user_prompt",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship,
        sourceSpan: draft.sourceSpan,
        rawBytes: Math.max(calcRawBytes(), utf8ByteLength(redactedText)),
        redactionHits: hits,
        text: redactedText,
        // 来源声明块会把 text 裁成声明内的正文，分段不再对应，故不输出。
        inputSegments:
          draft.inputSegments && textBody === draft.text
            ? redactInputSegmentsConsistently(draft.inputSegments, redactedText, options.redactSecrets)
            : undefined,
        nativeMessageId: draft.nativeMessageId,
        asyncQuestionReplies: draft.asyncQuestionReplies?.map((reply) => ({
          // 定位与 `askedQuestionFound` 原样带过，只有下面三处文字要遮盖。
          ...reply,
          questionText: maybeRedact(reply.questionText, options.redactSecrets, []),
          answerText: maybeRedact(reply.answerText, options.redactSecrets, []),
          offeredOptionLabels:
            reply.offeredOptionLabels?.map((label) => maybeRedact(label, options.redactSecrets, [])) ?? null,
        })),
        rawTextBeforeUnwrap: draft.rawTextBeforeUnwrap
          ? maybeRedact(draft.rawTextBeforeUnwrap, options.redactSecrets, [])
          : undefined,
        promptSource: draft.promptSource,
        programmaticDeclarationSource,
        programmaticProvenanceFields,
        noiseFlags,
        isPureAcknowledgement: isPureAck,
        isRecommendedForRemovalByDefault: noiseFlags.some(
          (f) => f.recommendedForRemovalByDefault,
        ),
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "structured_user_decision") {
      const questions = draft.questions.map((q) => ({
        ...q,
        header: q.header ? maybeRedact(q.header, options.redactSecrets, hits) : null,
        questionText: maybeRedact(q.questionText, options.redactSecrets, hits),
        options: q.options.map((o) => ({
          label: maybeRedact(o.label, options.redactSecrets, hits),
          description: o.description
            ? maybeRedact(o.description, options.redactSecrets, hits)
            : null,
        })),
        selectedOptionLabels: q.selectedOptionLabels.map((s) =>
          maybeRedact(s, options.redactSecrets, hits),
        ),
        freeTextNote: q.freeTextNote
          ? maybeRedact(q.freeTextNote, options.redactSecrets, hits)
          : null,
        rawAnswerText: q.rawAnswerText
          ? maybeRedact(q.rawAnswerText, options.redactSecrets, hits)
          : null,
      }));
      const hasNote = questions.some((q) => Boolean(q.freeTextNote));
      const hasSel = questions.some((q) => q.selectedOptionLabels.length > 0);
      const followupExcerpt = draft.followupPromptExcerpt
        ? maybeRedact(draft.followupPromptExcerpt, options.redactSecrets, hits)
        : null;
      const item: CanonicalStructuredDecisionItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "structured_user_decision",
          draft.decisionToolName,
          draft.resolutionState,
          questions,
          followupExcerpt,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "structured_user_decision",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship: hasNote
          ? "human_decision_note"
          : hasSel
            ? "human_decision_selection"
            : "agent_authored",
        sourceSpan: draft.sourceSpan,
        rawBytes: calcRawBytes(),
        redactionHits: hits,
        decisionToolName: draft.decisionToolName,
        toolCallId: draft.toolCallId,
        questions,
        resolutionState: draft.resolutionState,
        followupPromptExcerpt: followupExcerpt,
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "plan_lifecycle_event") {
      const planText = draft.planText ? maybeRedact(draft.planText, options.redactSecrets, hits) : null;
      const planFilePath = draft.planFilePath
        ? maybeRedact(draft.planFilePath, options.redactSecrets, hits)
        : null;
      const approvalEvidence = draft.approvalEvidence
        ? maybeRedact(draft.approvalEvidence, options.redactSecrets, hits)
        : null;
      const followupInstructionText = draft.followupInstructionText
        ? maybeRedact(draft.followupInstructionText, options.redactSecrets, hits)
        : null;
      const item: CanonicalPlanLifecycleItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "plan_lifecycle_event",
          draft.stage,
          planText,
          planFilePath,
          approvalEvidence,
          followupInstructionText,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "plan_lifecycle_event",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship:
          draft.stage === "rejected_followup"
            ? "human_typed"
            : draft.stage === "approved" || draft.stage === "rejected"
              ? "human_plan_verdict"
              : "agent_authored",
        sourceSpan: draft.sourceSpan,
        rawBytes: calcRawBytes(),
        redactionHits: hits,
        stage: draft.stage,
        toolCallId: draft.toolCallId,
        planText,
        planFilePath,
        approvalEvidence,
        followupInstructionText,
        ...(draft.followupInstructionSegments && followupInstructionText !== null
          ? {
              followupInstructionSegments: redactInputSegmentsConsistently(
                draft.followupInstructionSegments,
                followupInstructionText,
                options.redactSecrets,
              ),
            }
          : {}),
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "tool_rejection_event") {
      const toolInputSummary = draft.toolInputSummary
        ? maybeRedact(draft.toolInputSummary, options.redactSecrets, hits)
        : null;
      const rejectionText = maybeRedact(draft.rejectionText, options.redactSecrets, hits);
      const item: CanonicalToolRejectionItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "tool_rejection_event",
          draft.toolName,
          toolInputSummary,
          rejectionText,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "tool_rejection_event",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship: "human_tool_rejection",
        sourceSpan: draft.sourceSpan,
        rawBytes: calcRawBytes(),
        redactionHits: hits,
        toolCallId: draft.toolCallId,
        toolName: draft.toolName,
        toolInputSummary,
        rejectionText,
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "assistant_message") {
      const redactedText = maybeRedact(draft.text, options.redactSecrets, hits);
      const isLastInTurn = lastNonCommentaryAssistantIdxByTurn.get(turnNumber) === i;
      let hasFollowingToolInTurn = false;
      for (let j = i + 1; j < parsed.draftItems.length; j += 1) {
        if (turnNumbers[j]! !== turnNumber) {
          break;
        }
        const nextDraft = parsed.draftItems[j]!;
        if (nextDraft.kind === "tool_step") {
          hasFollowingToolInTurn = true;
          break;
        }
        if (
          nextDraft.kind === "structured_user_decision" ||
          nextDraft.kind === "plan_lifecycle_event"
        ) {
          break;
        }
      }

      const classified = classifyAssistantTier(
        { ...draft, text: redactedText },
        isLastInTurn,
        hasFollowingToolInTurn,
      );

      const item: CanonicalAssistantMessageItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "assistant_message",
          classified.tier,
          redactedText,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "assistant_message",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship: "agent_authored",
        sourceSpan: draft.sourceSpan,
        rawBytes: Math.max(calcRawBytes(), utf8ByteLength(redactedText)),
        redactionHits: hits,
        text: redactedText,
        tier: classified.tier,
        classificationReason: classified.reason,
        hasNativePhase: draft.nativePhase !== null,
        nativePhase: draft.nativePhase,
        accompaniedToolNames: [...draft.accompaniedToolNames],
        metrics: classified.metrics,
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "tool_step") {
      const inputText = maybeRedact(draft.inputText, options.redactSecrets, hits);
      const outputText = maybeRedact(draft.outputText, options.redactSecrets, hits);
      const targetSummary = maybeRedact(draft.targetSummary, options.redactSecrets, hits);
      const touchedFiles = draft.touchedFiles.map((f) => maybeRedact(f, options.redactSecrets, hits));
      const childExecutions: ExecutionRecord[] | undefined = draft.childExecutions
        ? draft.childExecutions.map((rec) => ({
            ...rec,
            commandText: maybeRedact(rec.commandText, options.redactSecrets, hits),
          }))
        : undefined;
      const item: CanonicalToolStepItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "tool_step",
          draft.toolName,
          draft.toolKind,
          targetSummary,
          inputText,
          outputText,
          draft.hasError,
          draft.exitCode ?? null,
          draft.executionStatus ?? null,
          childExecutions?.map((c) => [c.executionId, c.exitCode, c.status]) ?? null,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "tool_step",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship: "agent_authored",
        sourceSpan: draft.sourceSpan,
        rawBytes: Math.max(calcRawBytes(), utf8ByteLength(inputText) + utf8ByteLength(outputText)),
        redactionHits: hits,
        toolCallId: draft.toolCallId,
        toolName: draft.toolName,
        toolKind: draft.toolKind,
        targetSummary,
        touchedFiles,
        inputText,
        outputText,
        hasError: draft.hasError,
        resultLineNumber: draft.resultLineNumber,
        ...(draft.exitCode !== undefined ? { exitCode: draft.exitCode } : {}),
        ...(draft.executionStatus !== undefined ? { executionStatus: draft.executionStatus } : {}),
        ...(childExecutions
          ? {
              childExecutionIds: childExecutions.map((c) => c.executionId),
              childExecutions,
            }
          : {}),
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    if (draft.kind === "reasoning_block") {
      const text = maybeRedact(draft.text, options.redactSecrets, hits);
      const summary = maybeRedact(draft.summary, options.redactSecrets, hits);
      const item: CanonicalReasoningBlockItem = {
        id,
        contentDigest: sha256CanonicalJsonDigest([
          "canonical/v2",
          "reasoning_block",
          summary,
          text,
          draft.sourceSpan.startLine,
          draft.sourceSpan.endLine,
        ]),
        kind: "reasoning_block",
        turnNumber,
        timestampIso: draft.timestampIso,
        authorship: "agent_authored",
        sourceSpan: draft.sourceSpan,
        rawBytes: Math.max(calcRawBytes(), utf8ByteLength(text)),
        redactionHits: hits,
        summary,
        text,
      };
      canonicalItems.push(item);
      totalRedactionHits += hits.length;
      continue;
    }

    const sysText = maybeRedact(draft.text, options.redactSecrets, hits);
    const sysSummary = maybeRedact(draft.summary, options.redactSecrets, hits);
    const item: CanonicalSystemEventItem = {
      id,
      contentDigest: sha256CanonicalJsonDigest([
        "canonical/v2",
        "system_event",
        draft.systemKind,
        sysSummary,
        sysText,
        draft.sourceSpan.startLine,
        draft.sourceSpan.endLine,
      ]),
      kind: "system_event",
      turnNumber,
      timestampIso: draft.timestampIso,
      authorship: "system_generated",
      sourceSpan: draft.sourceSpan,
      rawBytes: Math.max(calcRawBytes(), utf8ByteLength(sysText)),
      redactionHits: hits,
      systemKind: draft.systemKind,
      summary: sysSummary,
      text: sysText,
      dispositionReason: draft.dispositionReason,
      isDuplicateEnvelope: draft.isDuplicateEnvelope,
    };
    canonicalItems.push(item);
    totalRedactionHits += hits.length;
  }
  flushPendingOpaque();

  // 第三步：组装 Level 0 / Level 1（含完整过渡句与折叠分析段落）/ Level 2（重负载原文）
  // documentReader 保留程序化注入与纯确认词供人审阅；condensed 按开关过滤，二者共享同构 activityGroup ID。
  const level0Entries: Level0Entry[] = [];
  const readerLevel0Entries: Level0Entry[] = [];
  const activityGroups: ActivityGroup[] = [];
  const level2Items: Level2HeavyItem[] = [];
  const opaqueReasoningSpans: OpaqueReasoningSpan[] = [];
  let groupSeq = 0;
  let level2Seq = 0;

  interface OpenGroup {
    groupId: string;
    turnNumber: number;
    startLine: number;
    endLine: number;
    timestampIso: string | null;
    level1NarrativeEntries: ActivityGroupNarrativeEntry[];
    level1SkeletonItems: ActivityGroupSkeletonItem[];
    opaqueReasoningSpans: OpaqueReasoningSpan[];
    touchedFilesSet: Set<string>;
    rawBytes: number;
    sourceItemIds: string[];
    substantiveFoldedCount: number;
    narrativeCount: number;
    toolCount: number;
    reasoningCount: number;
    errorCount: number;
  }

  let openGroup: OpenGroup | null = null;
  const getOpenGroup = (): OpenGroup | null => openGroup;

  const ensureOpenGroup = (item: CanonicalTimelineItem): OpenGroup => {
    if (openGroup && openGroup.turnNumber === item.turnNumber) {
      openGroup.endLine = Math.max(openGroup.endLine, item.sourceSpan.endLine);
      return openGroup;
    }
    if (openGroup) {
      flushOpenGroup();
    }
    groupSeq += 1;
    const groupId = `ag-${String(groupSeq).padStart(3, "0")}`;
    openGroup = {
      groupId,
      turnNumber: item.turnNumber,
      startLine: item.sourceSpan.startLine,
      endLine: item.sourceSpan.endLine,
      timestampIso: item.timestampIso,
      level1NarrativeEntries: [],
      level1SkeletonItems: [],
      opaqueReasoningSpans: [],
      touchedFilesSet: new Set<string>(),
      rawBytes: 0,
      sourceItemIds: [],
      substantiveFoldedCount: 0,
      narrativeCount: 0,
      toolCount: 0,
      reasoningCount: 0,
      errorCount: 0,
    };
    return openGroup;
  };

  const flushOpenGroup = (): void => {
    if (!openGroup) {
      return;
    }
    const g: ActivityGroup = {
      groupId: openGroup.groupId,
      turnNumber: openGroup.turnNumber,
      startLine: openGroup.startLine,
      endLine: openGroup.endLine,
      timestampIso: openGroup.timestampIso,
      level1NarrativeEntries: openGroup.level1NarrativeEntries,
      level1SkeletonItems: openGroup.level1SkeletonItems,
      opaqueReasoningSpans: openGroup.opaqueReasoningSpans,
      counts: {
        totalSteps:
          openGroup.level1NarrativeEntries.length + openGroup.level1SkeletonItems.length,
        narrativeCount: openGroup.narrativeCount,
        substantiveFoldedCount: openGroup.substantiveFoldedCount,
        toolCount: openGroup.toolCount,
        reasoningCount: openGroup.reasoningCount,
        errorCount: openGroup.errorCount,
      },
      touchedFiles: [...openGroup.touchedFilesSet],
      rawBytes: openGroup.rawBytes,
      summaryLine: "",
      sourceItemIds: openGroup.sourceItemIds,
    };
    g.summaryLine = buildActivityGroupSummaryLine(g);
    activityGroups.push(g);
    const grpEntry: Level0Entry = {
      entryKind: "activity_group",
      groupId: g.groupId,
      group: g,
    };
    level0Entries.push(grpEntry);
    readerLevel0Entries.push(grpEntry);
    openGroup = null;
  };

  const markLines = (
    itemId: string,
    disposition: RawRecordDisposition,
    reason: string,
    detail: string,
    groupId: string | null = null,
    level2ItemId: string | null = null,
    isSemanticItem = true,
  ): void => {
    const lineNos = draftRawLineNumbersByCanonicalId.get(itemId) ?? [];
    for (const ln of lineNos) {
      const r = rawLineByNo.get(ln);
      if (r) {
        updateRawLineDisposition(
          r,
          disposition,
          reason,
          detail,
          itemId,
          groupId,
          level2ItemId,
          isSemanticItem,
        );
      }
    }
  };

  for (const item of canonicalItems) {
    if (item.kind === "opaque_reasoning_span") {
      // PR-4：加密推理占位符严禁产出 L2、不计入可读推理/工具步骤、不标 OK，仅保留可追溯元数据
      opaqueReasoningSpans.push(item.span);
      const currentOpen = getOpenGroup();
      const attachedGroupId =
        currentOpen && currentOpen.turnNumber === item.turnNumber ? currentOpen.groupId : null;
      if (currentOpen && currentOpen.turnNumber === item.turnNumber) {
        currentOpen.opaqueReasoningSpans.push(item.span);
        currentOpen.endLine = Math.max(currentOpen.endLine, item.sourceSpan.endLine);
        currentOpen.rawBytes += item.rawBytes;
        currentOpen.sourceItemIds.push(item.id);
      }
      markLines(
        item.id,
        "folded_opaque_reasoning",
        "folded_opaque_reasoning_span",
        `不可读加密推理占位符（合并 ${item.span.count} 条，不计入有效 L2）`,
        attachedGroupId,
        null,
      );
      continue;
    }

    if (item.kind === "system_event") {
      markLines(
        item.id,
        item.isDuplicateEnvelope ? "removed_duplicate_envelope" : "removed_noise_or_meta",
        item.dispositionReason,
        item.summary,
        null,
        null,
        false,
      );
      continue;
    }

    if (item.kind === "user_prompt") {
      const hideAsMachine =
        options.hideProgrammaticInjectionsInCondensed &&
        (item.authorship === "programmatic_injection" || item.isRecommendedForRemovalByDefault);
      const hideAsPureAck =
        options.dropPureAcknowledgementsInCondensed && item.isPureAcknowledgement;

      if (hideAsMachine || hideAsPureAck) {
        // documentReader 保留供人审阅（带程序化/纯确认角标），condensed 隐藏以保主干纯净
        flushOpenGroup();
        readerLevel0Entries.push({ entryKind: "canonical_item", itemId: item.id, item });
        markLines(
          item.id,
          "removed_noise_or_meta",
          hideAsMachine
            ? (item.programmaticDeclarationSource ?? "machine_authored_user_channel_noise")
            : "pure_acknowledgement_filtered",
          hideAsMachine
            ? "程序化自提示或默认移除类机器噪声（可在顶部切换显示/复核）"
            : "纯确认/续跑词（可在顶部切换保留）",
        );
        continue;
      }

      flushOpenGroup();
      const userEntry: Level0Entry = { entryKind: "canonical_item", itemId: item.id, item };
      level0Entries.push(userEntry);
      readerLevel0Entries.push(userEntry);
      markLines(item.id, "kept_level0", "human_user_prompt", "保留在 Level 0：真实用户输入");
      continue;
    }

    if (item.kind === "structured_user_decision") {
      flushOpenGroup();
      const decEntry: Level0Entry = { entryKind: "canonical_item", itemId: item.id, item };
      level0Entries.push(decEntry);
      readerLevel0Entries.push(decEntry);
      markLines(
        item.id,
        "kept_level0",
        "first_class_structured_decision",
        `保留在 Level 0：一等公民结构化问答（${item.decisionToolName} · ${item.resolutionState}）`,
      );
      continue;
    }

    if (item.kind === "plan_lifecycle_event") {
      flushOpenGroup();
      const planEntry: Level0Entry = { entryKind: "canonical_item", itemId: item.id, item };
      level0Entries.push(planEntry);
      readerLevel0Entries.push(planEntry);
      markLines(
        item.id,
        "kept_level0",
        `first_class_plan_${item.stage}`,
        `保留在 Level 0：一等公民计划生命周期事件（${item.stage}）`,
      );
      continue;
    }

    if (item.kind === "tool_rejection_event") {
      flushOpenGroup();
      const rejEntry: Level0Entry = { entryKind: "canonical_item", itemId: item.id, item };
      level0Entries.push(rejEntry);
      readerLevel0Entries.push(rejEntry);
      markLines(
        item.id,
        "kept_level0",
        "first_class_tool_rejection",
        `保留在 Level 0：用户拒绝工具调用（${item.toolName}）`,
      );
      continue;
    }

    if (item.kind === "assistant_message") {
      const keepInLevel0 =
        item.tier === "turn_final_response" ||
        item.tier === "pre_decision_context" ||
        (item.tier === "mid_turn_substantive_analysis" &&
          options.keepSubstantiveMidTurnInLevel0);

      if (keepInLevel0) {
        flushOpenGroup();
        const asstEntry: Level0Entry = { entryKind: "canonical_item", itemId: item.id, item };
        level0Entries.push(asstEntry);
        readerLevel0Entries.push(asstEntry);
        markLines(item.id, "kept_level0", `assistant_${item.tier}`, item.classificationReason);
        continue;
      }

      // 过渡句与（被折叠的）实质性分析段落：正文直接完整呈现在 Level 1（受 4 KiB 安全阀保护）
      const grp = ensureOpenGroup(item);
      const byteLen = utf8ByteLength(item.text);
      let entryText = item.text;
      let overflowTruncated = false;
      let overflowItemId: string | null = null;

      if (byteLen > options.level1NarrativeMaxBytes) {
        overflowTruncated = true;
        const previewBudget = Math.min(2048, Math.floor(options.level1NarrativeMaxBytes / 2));
        entryText = `${truncateUtf8ByBytes(item.text, previewBudget)}\n\n...(正文 ${formatByteSize(byteLen)} 超出 Level 1 单条 ${formatByteSize(options.level1NarrativeMaxBytes)} 安全阀，完整原文见 Level 2)`;
        level2Seq += 1;
        overflowItemId = `item-${String(level2Seq).padStart(3, "0")}`;
        const clamped = clampLevel2Content(
          item.text,
          options.level2ItemMaxBytes,
          item.sourceSpan.startByteOffset,
          item.sourceSpan.endByteOffset,
        );
        level2Items.push({
          itemId: overflowItemId,
          groupId: grp.groupId,
          sourceItemId: item.id,
          kind: "narrative_overflow",
          title:
            item.tier === "mid_turn_substantive_analysis"
              ? `折叠的实质性分析段落原文 (L${item.sourceSpan.startLine})`
              : `超长过程过渡句原文 (L${item.sourceSpan.startLine})`,
          timestampIso: item.timestampIso,
          startLine: item.sourceSpan.startLine,
          endLine: item.sourceSpan.endLine,
          startByteOffset: item.sourceSpan.startByteOffset,
          endByteOffset: item.sourceSpan.endByteOffset,
          byteLength: clamped.byteLength,
          truncated: clamped.truncated,
          evidenceBearing: true,
          contentDigest: sha256Digest(clamped.content),
          content: clamped.content,
        });
      }

      grp.level1NarrativeEntries.push({
        sourceItemId: item.id,
        tier:
          item.tier === "mid_turn_substantive_analysis"
            ? "mid_turn_substantive_analysis"
            : "mid_turn_narration",
        timestampIso: item.timestampIso,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        byteLength: byteLen,
        text: entryText,
        overflowTruncated,
        overflowItemId,
        classificationReason: item.classificationReason,
      });
      if (item.tier === "mid_turn_substantive_analysis") {
        grp.substantiveFoldedCount += 1;
      } else {
        grp.narrativeCount += 1;
      }
      grp.rawBytes += item.rawBytes;
      grp.sourceItemIds.push(item.id);

      markLines(
        item.id,
        "folded_level1_narrative",
        `folded_${item.tier}`,
        `已收入过程组 ${grp.groupId}，正文直接呈现在 Level 1`,
        grp.groupId,
        overflowItemId,
      );
      continue;
    }

    if (item.kind === "tool_step") {
      const grp = ensureOpenGroup(item);
      level2Seq += 1;
      const itemId = `item-${String(level2Seq).padStart(3, "0")}`;
      const executionSummaryLines: string[] = [];
      if (item.exitCode !== undefined && item.exitCode !== null) {
        executionSummaryLines.push(`- Exit Code: ${item.exitCode}`);
      }
      if (item.executionStatus) {
        executionSummaryLines.push(`- Execution Status: ${item.executionStatus}`);
      }
      const childExecSection: string[] = [];
      if (item.childExecutions && item.childExecutions.length > 0) {
        childExecSection.push("", `## Child Executions (${item.childExecutions.length})`);
        for (const child of item.childExecutions) {
          const exitLabel = child.exitCode === null ? "null" : String(child.exitCode);
          childExecSection.push(
            `- ${child.executionId} | status=${child.status} | exit_code=${exitLabel} | cmd=${child.commandText.replace(/\s+/g, " ").slice(0, 180)}`,
          );
        }
      }
      const combinedBody = [
        `# Tool Call: ${item.toolName}`,
        `- Tool Kind: ${item.toolKind}`,
        `- Target: ${item.targetSummary}`,
        `- Lines: L${item.sourceSpan.startLine}-L${item.sourceSpan.endLine}`,
        `- Status: ${item.hasError ? "ERROR" : "OK"}`,
        ...executionSummaryLines,
        ...childExecSection,
        "",
        "## Input",
        item.inputText || "(empty)",
        "",
        "## Output",
        item.outputText || "(empty)",
      ].join("\n");
      const clamped = clampLevel2Content(
        combinedBody,
        options.level2ItemMaxBytes,
        item.sourceSpan.startByteOffset,
        item.sourceSpan.endByteOffset,
      );
      level2Items.push({
        itemId,
        groupId: grp.groupId,
        sourceItemId: item.id,
        kind: "tool_step",
        title: `${item.toolName}: ${item.targetSummary}`,
        timestampIso: item.timestampIso,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        startByteOffset: item.sourceSpan.startByteOffset,
        endByteOffset: item.sourceSpan.endByteOffset,
        byteLength: clamped.byteLength,
        truncated: clamped.truncated,
        evidenceBearing: true,
        contentDigest: sha256Digest(clamped.content),
        content: clamped.content,
      });

      const outPreview = (item.outputText || item.inputText).replace(/\s+/g, " ").trim().slice(0, 140);
      grp.level1SkeletonItems.push({
        itemId,
        sourceItemId: item.id,
        kind: "tool_step",
        timestampIso: item.timestampIso,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        toolName: item.toolName,
        toolKind: item.toolKind,
        targetSummary: item.targetSummary,
        hasError: item.hasError,
        byteLength: clamped.byteLength,
        preview: outPreview,
      });
      for (const f of item.touchedFiles) {
        grp.touchedFilesSet.add(f);
      }
      grp.toolCount += 1;
      if (item.hasError) {
        grp.errorCount += 1;
      }
      grp.rawBytes += item.rawBytes;
      grp.sourceItemIds.push(item.id);

      markLines(
        item.id,
        "folded_level1_skeleton_level2_body",
        `folded_tool_${item.toolKind}`,
        `工具调用 ${item.toolName}（${item.targetSummary}）→ Level 1 骨架 (${grp.groupId}) / Level 2 原文 (${itemId})`,
        grp.groupId,
        itemId,
      );
      continue;
    }

    if (item.kind === "reasoning_block") {
      const grp = ensureOpenGroup(item);
      level2Seq += 1;
      const itemId = `item-${String(level2Seq).padStart(3, "0")}`;
      const body = [
        `# Reasoning / Thinking Block`,
        `- Lines: L${item.sourceSpan.startLine}-L${item.sourceSpan.endLine}`,
        "",
        item.text,
      ].join("\n");
      const clamped = clampLevel2Content(
        body,
        options.level2ItemMaxBytes,
        item.sourceSpan.startByteOffset,
        item.sourceSpan.endByteOffset,
      );
      level2Items.push({
        itemId,
        groupId: grp.groupId,
        sourceItemId: item.id,
        kind: "reasoning_block",
        title: `Reasoning: ${item.summary}`,
        timestampIso: item.timestampIso,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        startByteOffset: item.sourceSpan.startByteOffset,
        endByteOffset: item.sourceSpan.endByteOffset,
        byteLength: clamped.byteLength,
        truncated: clamped.truncated,
        evidenceBearing: true,
        contentDigest: sha256Digest(clamped.content),
        content: clamped.content,
      });

      grp.level1SkeletonItems.push({
        itemId,
        sourceItemId: item.id,
        kind: "reasoning_block",
        timestampIso: item.timestampIso,
        startLine: item.sourceSpan.startLine,
        endLine: item.sourceSpan.endLine,
        toolName: null,
        toolKind: null,
        targetSummary: item.summary,
        hasError: false,
        byteLength: clamped.byteLength,
        preview: item.text.replace(/\s+/g, " ").trim().slice(0, 140),
      });
      grp.reasoningCount += 1;
      grp.rawBytes += item.rawBytes;
      grp.sourceItemIds.push(item.id);

      markLines(
        item.id,
        "folded_level1_skeleton_level2_body",
        "folded_reasoning_block",
        `推理/思考块 → Level 1 骨架 (${grp.groupId}) / Level 2 原文 (${itemId})`,
        grp.groupId,
        itemId,
      );
    }
  }
  flushOpenGroup();

  // 统计有效语义条目数（排除纯系统元数据与不可读加密推理占位符）
  const semanticItems = canonicalItems.filter(
    (item) => item.kind !== "system_event" && item.kind !== "opaque_reasoning_span",
  );
  const semanticRecordCount = semanticItems.length;

  // PR-1 兼容性边界：合法的纯对话/短决策会话（semanticRecordCount > 0）天然无 tool/reasoning 时，
  // 物化一条真实、经脱敏、带原始行号/字节坐标的 source_evidence L2 条目；
  // 绝不为空包、未知协议或纯元数据会话伪造 L2。
  if (semanticRecordCount > 0 && level2Items.length === 0) {
    const sections: string[] = [
      `# Source Evidence Transcript Excerpt`,
      `- Harness: ${parsed.harness}`,
      `- Dialect: ${parsed.dialect ?? inferFallbackDialect(parsed.harness)}`,
      `- Semantic Records: ${semanticRecordCount}`,
      "",
    ];
    let minLine = Number.POSITIVE_INFINITY;
    let maxLine = 0;
    let minByte = Number.POSITIVE_INFINITY;
    let maxByte = 0;
    const firstSemantic = semanticItems[0]!;
    for (const item of semanticItems) {
      minLine = Math.min(minLine, item.sourceSpan.startLine);
      maxLine = Math.max(maxLine, item.sourceSpan.endLine);
      minByte = Math.min(minByte, item.sourceSpan.startByteOffset);
      maxByte = Math.max(maxByte, item.sourceSpan.endByteOffset);

      if (item.kind === "user_prompt") {
        sections.push(`## [L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}] user_prompt (${item.authorship})`);
        sections.push(item.text);
        sections.push("");
      } else if (item.kind === "assistant_message") {
        sections.push(`## [L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}] assistant_message (${item.tier})`);
        sections.push(item.text);
        sections.push("");
      } else if (item.kind === "structured_user_decision") {
        sections.push(`## [L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}] structured_user_decision (${item.decisionToolName} · ${item.resolutionState})`);
        for (const q of item.questions) {
          sections.push(`- Q: ${q.questionText}`);
          if (q.selectedOptionLabels.length > 0) {
            sections.push(`  - Selected: ${q.selectedOptionLabels.join("; ")}`);
          }
          if (q.freeTextNote) {
            sections.push(`  - Note: ${q.freeTextNote}`);
          } else if (q.rawAnswerText) {
            sections.push(`  - RawAnswer: ${q.rawAnswerText}`);
          }
        }
        sections.push("");
      } else if (item.kind === "plan_lifecycle_event") {
        sections.push(`## [L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}] plan_lifecycle_event (${item.stage})`);
        sections.push(item.followupInstructionText ?? item.planText ?? item.approvalEvidence ?? "(plan event)");
        sections.push("");
      } else if (item.kind === "tool_rejection_event") {
        sections.push(`## [L${item.sourceSpan.startLine}-${item.sourceSpan.endLine}] tool_rejection_event (${item.toolName})`);
        sections.push(item.rejectionText);
        sections.push("");
      }
    }
    const rawEvidenceBody = maybeRedact(sections.join("\n").trim() + "\n", options.redactSecrets, []);
    const startByte = Number.isFinite(minByte) ? minByte : 0;
    const endByte = Math.max(startByte, maxByte);
    const clamped = clampLevel2Content(
      rawEvidenceBody,
      options.level2ItemMaxBytes,
      startByte,
      endByte,
    );
    level2Seq += 1;
    const evidenceItemId = `item-${String(level2Seq).padStart(3, "0")}`;
    level2Items.push({
      itemId: evidenceItemId,
      groupId: "source-evidence",
      sourceItemId: firstSemantic.id,
      kind: "source_evidence",
      title: `Source Evidence (${semanticRecordCount} semantic records, L${minLine}-L${maxLine})`,
      timestampIso: firstSemantic.timestampIso,
      startLine: Number.isFinite(minLine) ? minLine : 1,
      endLine: Math.max(1, maxLine),
      startByteOffset: startByte,
      endByteOffset: endByte,
      byteLength: clamped.byteLength,
      truncated: clamped.truncated,
      evidenceBearing: true,
      contentDigest: sha256Digest(clamped.content),
      content: clamped.content,
    });
  }

  const activityGroupsById: Record<string, ActivityGroup> = {};
  for (const g of activityGroups) {
    activityGroupsById[g.groupId] = g;
  }
  const level2ItemsById: Record<string, Level2HeavyItem> = {};
  for (const l2 of level2Items) {
    level2ItemsById[l2.itemId] = l2;
  }

  const documentReader: DocumentReaderProjection = {
    level0Entries: readerLevel0Entries,
    activityGroupsById,
    level2ItemsById,
  };

  const effectiveSourceFile = maybeRedact(
    options.canonicalSourceUri ?? parsed.sourceFile,
    options.redactSecrets,
    [],
  );
  const redactedCwd = parsed.cwd ? maybeRedact(parsed.cwd, options.redactSecrets, []) : null;
  const redactedGitBranch = parsed.gitBranch
    ? maybeRedact(parsed.gitBranch, options.redactSecrets, [])
    : null;

  const renderedMarkdown = renderCondensedMarkdown(
    parsed.harness,
    parsed.sessionId,
    effectiveSourceFile,
    level0Entries,
    options,
  );

  const rawTotalBytes =
    parsed.rawInputBytes ?? rawLines.reduce((acc, l) => acc + l.byteLength, 0);
  const condensedMarkdownBytes = utf8ByteLength(renderedMarkdown);
  const removedRecordCount = rawLines.filter(
    (l) =>
      l.disposition === "removed_noise_or_meta" ||
      l.disposition === "removed_duplicate_envelope",
  ).length;
  const level1NarrativeCount = activityGroups.reduce(
    (acc, g) => acc + g.level1NarrativeEntries.length,
    0,
  );
  const level1SkeletonCount = activityGroups.reduce(
    (acc, g) => acc + g.level1SkeletonItems.length,
    0,
  );
  const level0PrimaryItemCount = level0Entries.filter(
    (e) => e.entryKind === "canonical_item",
  ).length;
  const usableL2ItemCount = level2Items.filter((it) => it.evidenceBearing).length;
  const eligibleRawLineCount = rawLines.filter((l) => !l.parseError).length;
  const mappedSemanticLineCount = rawLines.filter(
    (l) =>
      !l.parseError &&
      l.canonicalItemIds.length > 0 &&
      l.disposition !== "removed_noise_or_meta" &&
      l.disposition !== "removed_duplicate_envelope" &&
      l.disposition !== "folded_opaque_reasoning",
  ).length;
  const opaqueReasoningRecordCount = opaqueReasoningSpans.reduce((acc, sp) => acc + sp.count, 0);
  const semanticCoverageRatio = computeNullableRatio(
    mappedSemanticLineCount,
    eligibleRawLineCount,
    "no_eligible_records",
  ).value;
  const usableL2Ratio = computeNullableRatio(
    usableL2ItemCount,
    level2Items.length,
    "no_materialized_l2_items",
  ).value;

  const condensed: CondensedContextProjection = {
    options,
    level0Entries,
    activityGroups,
    level2Items,
    renderedMarkdown,
    stats: {
      rawLineCount: rawLines.length,
      rawTotalBytes,
      semanticRecordCount,
      level0EntryCount: level0Entries.length,
      level0PrimaryItemCount,
      activityGroupCount: activityGroups.length,
      level1NarrativeCount,
      level1SkeletonCount,
      level2ItemCount: level2Items.length,
      usableL2ItemCount,
      semanticCoverage: semanticCoverageRatio,
      usableL2Ratio,
      opaqueReasoningSpanCount: opaqueReasoningSpans.length,
      opaqueReasoningRecordCount,
      removedRecordCount,
      condensedMarkdownBytes,
      compressionRatio:
        rawTotalBytes > 0
          ? Number((1 - condensedMarkdownBytes / rawTotalBytes).toFixed(4))
          : 0,
      redactionHitCount: totalRedactionHits,
    },
  };

  const parseErrorLineCount = rawLines.filter((l) => l.parseError).length;
  const effectiveKnownStructuralGaps = [
    ...parsed.knownStructuralGaps,
    ...(parseErrorLineCount > 0
      ? [
          `原始转录包含 ${parseErrorLineCount} 行 JSON 解析失败记录（常见于截断或损坏行），提取结果按 partial_with_known_structural_gaps 标定`,
        ]
      : []),
  ].map((g) => maybeRedact(g, options.redactSecrets, []));

  const redactedDiagnostics = (parsed.diagnostics ?? []).map((d) => ({
    ...d,
    message: maybeRedact(d.message, options.redactSecrets, []),
  }));
  const redactedConflicts = (parsed.unresolvedSourceConflicts ?? []).map((c) => ({
    ...c,
    summary: maybeRedact(c.summary, options.redactSecrets, []),
  }));

  const strictIntent = projectStrictIntentEvidence(canonicalItems, {
    harness: parsed.harness,
    sessionId: parsed.sessionId,
    sourceFile: effectiveSourceFile,
    knownStructuralGaps: effectiveKnownStructuralGaps,
  });

  const legacyComparison = buildLegacyKanbanComparison(canonicalItems);

  const timestamps = rawLines
    .map((l) => l.timestampIso)
    .filter((t): t is string => Boolean(t));

  const resolvedDialect = parsed.dialect ?? inferFallbackDialect(parsed.harness);
  const resolvedSourceDigest =
    parsed.sourceDigest ??
    sha256CanonicalJsonDigest([
      "fallback-source-digest/v2",
      parsed.harness,
      resolvedDialect,
      rawLines.map((l) => [l.lineNumber, l.byteLength, l.rawPreview]),
    ]);

  const executionRecords: ExecutionRecord[] = (parsed.executionRecords ?? []).map((rec) => ({
    ...rec,
    commandText: maybeRedact(rec.commandText, options.redactSecrets, []),
  }));
  const executionStats: ExecutionStatsSummary = {
    totalCount: executionRecords.length,
    passedCount: executionRecords.filter((r) => r.status === "passed").length,
    nonzeroExitCount: executionRecords.filter((r) => r.exitCode !== null && r.exitCode !== 0).length,
    failedCount: executionRecords.filter((r) => r.status === "failed").length,
    cancelledCount: executionRecords.filter((r) => r.status === "cancelled").length,
    unknownCount: executionRecords.filter((r) => r.status === "unknown" || r.status === "running")
      .length,
  };

  return {
    schemaVersion: "1.0",
    metadata: {
      harness: parsed.harness,
      dialect: resolvedDialect,
      parserVersion: DSCC_PARSER_VERSION,
      sourceDigest: resolvedSourceDigest,
      sessionId: parsed.sessionId,
      cwd: redactedCwd,
      gitBranch: redactedGitBranch,
      modelId: parsed.modelId,
      sourceFile: effectiveSourceFile,
      startedAtIso: timestamps[0] ?? null,
      endedAtIso: timestamps[timestamps.length - 1] ?? null,
      knownStructuralGaps: effectiveKnownStructuralGaps,
      diagnostics: redactedDiagnostics,
      unresolvedSourceConflicts: redactedConflicts,
    },
    options,
    rawLines,
    canonicalItems,
    opaqueReasoningSpans,
    executionRecords,
    executionStats,
    documentReader,
    condensed,
    strictIntent,
    legacyComparison,
  };
}

export interface OmittedLevel2ItemRange {
  startByteOffset: number;
  endByteOffset: number;
}

/** 渲染单个过程组 ag-NNN 的 Level 1 Markdown（供文件系统包与可视化复用，零 node:* 依赖）。 */
export function renderActivityGroupLevel1Markdown(
  group: ActivityGroup,
  omittedLevel2Items?: ReadonlyMap<string, OmittedLevel2ItemRange>,
): string {
  const lines: string[] = [];
  lines.push(`# 过程组 \`${group.groupId}\`（Level 1 · 过程叙事与工具/推理骨架）`);
  lines.push("");
  lines.push(`- **轮次**: Turn ${group.turnNumber}`);
  lines.push(`- **原始行范围**: L${group.startLine}–L${group.endLine}`);
  lines.push(`- **摘要**: ${group.summaryLine}`);
  if (group.touchedFiles.length > 0) {
    lines.push(`- **涉及文件**: ${group.touchedFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  lines.push("");

  if (group.level1NarrativeEntries.length > 0) {
    lines.push("## 过程叙事（Level 1 完整正文）");
    lines.push("");
    for (let i = 0; i < group.level1NarrativeEntries.length; i += 1) {
      const entry = group.level1NarrativeEntries[i]!;
      const label =
        entry.tier === "mid_turn_substantive_analysis"
          ? "被折叠的实质性分析段落"
          : "过程过渡句";
      lines.push(
        `### ${i + 1}. ${label} [L${entry.startLine}–L${entry.endLine} · ${formatByteSize(entry.byteLength)}]`,
      );
      lines.push("");
      lines.push(entry.text);
      if (entry.overflowTruncated && entry.overflowItemId) {
        const omitted = omittedLevel2Items?.get(entry.overflowItemId);
        lines.push("");
        if (omitted) {
          lines.push(
            `> 完整原文因整包字节预算省略（未落盘 \`items/${entry.overflowItemId}.txt\`；原 transcript 字节区间 ${omitted.startByteOffset}..${omitted.endByteOffset}）`,
          );
        } else {
          lines.push(`> 完整原文已溢出至 Level 2：\`Read("items/${entry.overflowItemId}.txt")\``);
        }
      }
      lines.push("");
    }
  } else {
    lines.push("## 过程叙事（Level 1）");
    lines.push("");
    lines.push("_本过程组内无过渡句或折叠分析段落。_");
    lines.push("");
  }

  lines.push("## 工具与推理骨架清单（下探至 Level 2 原文）");
  lines.push("");
  if (group.level1SkeletonItems.length === 0) {
    lines.push("_无工具调用或推理块。_");
  } else {
    lines.push("| Level 2 ID | 类型 | 工具 / 摘要 | 状态 | 大小 | 下探方式 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const sk of group.level1SkeletonItems) {
      const kindLabel = sk.kind === "reasoning_block" ? "推理" : `工具(${sk.toolKind ?? "other"})`;
      const target = (sk.toolName ? `${sk.toolName}: ${sk.targetSummary}` : sk.targetSummary)
        .replace(/\|/g, "\\|")
        .replace(/\r?\n/g, " ");
      const status = sk.hasError ? "⚠ ERROR" : "OK";
      const omitted = omittedLevel2Items?.get(sk.itemId);
      const drilldownCell = omitted
        ? `超预算省略（原字节区间 ${omitted.startByteOffset}..${omitted.endByteOffset}）`
        : `\`Read("items/${sk.itemId}.txt")\``;
      lines.push(
        `| \`${sk.itemId}\` | ${kindLabel} | ${target} | ${status} | ${formatByteSize(sk.byteLength)} | ${drilldownCell} |`,
      );
    }
  }
  if (group.opaqueReasoningSpans.length > 0) {
    lines.push("");
    lines.push("## 不可读加密推理元数据（Opaque Reasoning · 不计入有效 L2）");
    lines.push("");
    for (const sp of group.opaqueReasoningSpans) {
      lines.push(
        `- 不可读加密推理区间（\`readable=false\`）：合并 ${sp.count} 条（L${sp.startLine}–L${sp.endLine}；来源 ${sp.sourceRefs.join(", ")}）`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}
