/**
 * 预算感知投影渲染器（纯函数，零 node:* 依赖）：
 * 替换按前缀硬截断的旧裁剪逻辑，确保受保护人类信号（含末尾否决与无文字拒绝）
 * 在整包字节预算下优先保留，截短时保留首尾，无法容纳时明确拒绝而非静默丢失。
 */

import { DsccError } from "./errors.ts";
import {
  findLevel0EntryIndexForSignal,
  isProtectedLevel0Entry,
  isProtectedSignalReachableInLevel0,
  isUserRejectedWithoutAnsweringSignal,
  selectProtectedIntentSignals,
} from "./protected-intent-signals.ts";
import { redactSecrets, utf8ByteLength } from "./redaction-and-noise.ts";
import type {
  IntentChannel,
  Level0Entry,
  SessionExtractionTrace,
  StrictIntentEvidenceProjection,
  StrictIntentEvidenceSignal,
} from "./schema.ts";
import {
  renderCondensedHeaderMarkdown,
  renderLevel0EntryMarkdown,
  truncateUtf8ByBytes,
} from "./timeline-and-projections.ts";

export function tailUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  const codePoints = Array.from(text);
  const kept: string[] = [];
  let used = 0;
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const ch = codePoints[i]!;
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > maxBytes) {
      break;
    }
    kept.push(ch);
    used += chBytes;
  }
  kept.reverse();
  return kept.join("");
}

/**
 * 保留首尾的 UTF-8 字节截断（默认 40% 首部 + 60% 尾部），防止长消息末尾的否决或约束被截丢。
 */
export function truncateHeadTailUtf8ByBytes(
  text: string,
  maxBytes: number,
  marker = "\n...[TRUNCATED]...\n",
): string {
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  if (maxBytes <= 0) {
    return "";
  }
  const markerBytes = utf8ByteLength(marker);
  if (maxBytes <= markerBytes + 16) {
    return tailUtf8ByBytes(text, maxBytes);
  }
  const avail = maxBytes - markerBytes;
  const headBytes = Math.max(8, Math.floor(avail * 0.4));
  const tailBytes = Math.max(8, avail - headBytes);
  const head = truncateUtf8ByBytes(text, headBytes);
  const tail = tailUtf8ByBytes(text, tailBytes);
  return `${head}${marker}${tail}`;
}

function compactDecisionContextForBudget(
  ctx: Record<string, unknown>,
  aggressive: boolean,
): Record<string, unknown> {
  if (!aggressive) {
    return ctx;
  }
  const kept: Record<string, unknown> = {};
  for (const key of [
    "userAnswerState",
    "resolutionState",
    "decisionToolName",
    "questionText",
    "selectedOptionLabels",
    "freeTextNote",
    "isInlineRejectionInstruction",
    "toolName",
  ]) {
    if (ctx[key] !== undefined) {
      kept[key] = ctx[key];
    }
  }
  return kept;
}

function recomputeIntentProjection(
  base: StrictIntentEvidenceProjection,
  signals: StrictIntentEvidenceSignal[],
  knownStructuralGaps: string[],
  directiveCap: number,
  maxDirectives: number,
): StrictIntentEvidenceProjection {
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
  // 预算收紧时优先保留最新的高置信指令，确保末尾否决不从摘要中消失
  const directiveSlice =
    highConfHuman.length > maxDirectives
      ? highConfHuman.slice(highConfHuman.length - maxDirectives)
      : highConfHuman;

  return {
    ...base,
    completeness: "partial_with_known_structural_gaps",
    knownStructuralGaps,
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
      topHumanDirectives: directiveSlice.map((s) =>
        truncateHeadTailUtf8ByBytes(s.text, directiveCap, "...[TRUNCATED]..."),
      ),
    },
  };
}

export interface FitStrictIntentResult {
  json: string;
  truncatedSignalIds: readonly string[];
  droppedSignalIds: readonly string[];
}

export function fitStrictIntentWithinBudget(
  intent: StrictIntentEvidenceProjection,
  maxBytes: number,
): FitStrictIntentResult {
  const full = redactSecrets(JSON.stringify(intent, null, 2) + "\n").text;
  if (utf8ByteLength(full) <= maxBytes) {
    return {
      json: full,
      truncatedSignalIds: [],
      droppedSignalIds: [],
    };
  }

  const protectedSignals = selectProtectedIntentSignals(intent);
  const protectedIdSet = new Set(protectedSignals.map((s) => s.signalId));
  const droppedSignals = intent.signals.filter((s) => !protectedIdSet.has(s.signalId));
  const droppedSignalIds = droppedSignals.map((s) => s.signalId);

  const gapNote = `因整包字节预算上限（${maxBytes} bytes 配额），严格意图投影已按受保护优先策略裁剪`;
  const baseGaps = intent.knownStructuralGaps.includes(gapNote)
    ? [...intent.knownStructuralGaps]
    : [...intent.knownStructuralGaps, gapNote];

  const serialize = (proj: StrictIntentEvidenceProjection, compact: boolean): string =>
    redactSecrets((compact ? JSON.stringify(proj) : JSON.stringify(proj, null, 2)) + "\n").text;

  // 1. 先仅丢弃非受保护信号，完整保留全部受保护信号正文
  if (droppedSignalIds.length > 0) {
    const keptOnly = recomputeIntentProjection(
      intent,
      [...protectedSignals],
      baseGaps,
      220,
      8,
    );
    for (const compact of [false, true]) {
      const candidate = serialize(keptOnly, compact);
      if (utf8ByteLength(candidate) <= maxBytes) {
        return {
          json: candidate,
          truncatedSignalIds: [],
          droppedSignalIds,
        };
      }
    }
  }

  // 2. 若无受保护信号，直接输出合法的空信号裁剪投影
  if (protectedSignals.length === 0) {
    const emptyProj = recomputeIntentProjection(intent, [], baseGaps, 80, 0);
    for (const compact of [false, true]) {
      const candidate = serialize(emptyProj, compact);
      if (utf8ByteLength(candidate) <= maxBytes) {
        return {
          json: candidate,
          truncatedSignalIds: [],
          droppedSignalIds,
        };
      }
    }
    const minimalEmpty =
      redactSecrets(
        JSON.stringify({
          schemaVersion: "1.0",
          harness: intent.harness,
          sessionId: intent.sessionId,
          sourceFile: intent.sourceFile,
          completeness: "partial_with_known_structural_gaps",
          knownStructuralGaps: [gapNote],
          signals: [],
          channelCounts: {},
          handoverIntentSummary: {
            highConfidenceHumanSignalsCount: 0,
            structuredDecisionCount: 0,
            planVerdictCount: 0,
            toolRejectionCount: 0,
            topHumanDirectives: [],
          },
        }) + "\n",
      ).text;
    return {
      json: minimalEmpty,
      truncatedSignalIds: [],
      droppedSignalIds,
    };
  }

  // 3. 保留全部受保护信号，逐级用首尾截短压缩正文（先保留 pretty，再切换 compact JSON）
  const caps: Array<{ textCap: number; aggressiveCtx: boolean; maxDirectives: number; compact: boolean }> = [
    { textCap: 4096, aggressiveCtx: false, maxDirectives: 8, compact: false },
    { textCap: 2048, aggressiveCtx: false, maxDirectives: 8, compact: false },
    { textCap: 1024, aggressiveCtx: false, maxDirectives: 6, compact: false },
    { textCap: 512, aggressiveCtx: false, maxDirectives: 4, compact: false },
    { textCap: 1024, aggressiveCtx: false, maxDirectives: 6, compact: true },
    { textCap: 512, aggressiveCtx: true, maxDirectives: 4, compact: true },
    { textCap: 256, aggressiveCtx: true, maxDirectives: 3, compact: true },
    { textCap: 128, aggressiveCtx: true, maxDirectives: 2, compact: true },
    { textCap: 64, aggressiveCtx: true, maxDirectives: 1, compact: true },
    { textCap: 32, aggressiveCtx: true, maxDirectives: 0, compact: true },
  ];

  for (const step of caps) {
    const truncatedIds: string[] = [];
    const nextSignals: StrictIntentEvidenceSignal[] = protectedSignals.map((sig) => {
      const nextText =
        utf8ByteLength(sig.text) > step.textCap
          ? truncateHeadTailUtf8ByBytes(sig.text, step.textCap, "...[TRUNCATED]...")
          : sig.text;
      if (nextText !== sig.text) {
        truncatedIds.push(sig.signalId);
      }
      return {
        ...sig,
        text: nextText,
        decisionContext: compactDecisionContextForBudget(sig.decisionContext, step.aggressiveCtx),
        noiseFlags: step.aggressiveCtx ? [] : sig.noiseFlags,
        redactionHits: step.aggressiveCtx ? [] : sig.redactionHits,
      };
    });

    const gapsForStep = step.aggressiveCtx ? [gapNote] : baseGaps;
    const proj = recomputeIntentProjection(
      intent,
      nextSignals,
      gapsForStep,
      Math.min(step.textCap, 120),
      step.maxDirectives,
    );
    const serialized = serialize(proj, step.compact);
    if (utf8ByteLength(serialized) <= maxBytes) {
      return {
        json: serialized,
        truncatedSignalIds: truncatedIds,
        droppedSignalIds,
      };
    }
  }

  // 4. 全部受保护信号即使极限首尾截短仍放不下 → 拒绝静默丢失，抛出 E_PROTECTED_EVENT_LOST
  throw new DsccError(
    "E_PROTECTED_EVENT_LOST",
    `意图预算 ${maxBytes} bytes 无法容纳全部 ${protectedSignals.length} 条受保护人类信号，拒绝静默丢弃（请提高 maxTotalBytes）`,
    {
      details: {
        intentMaxBytes: maxBytes,
        protectedSignalCount: protectedSignals.length,
      },
    },
  );
}

function renderBudgetedLevel0EntryBody(entry: Level0Entry, maxEntryBytes: number): string {
  const full = redactSecrets(renderLevel0EntryMarkdown(entry)).text;
  if (utf8ByteLength(full) <= maxEntryBytes) {
    return full;
  }
  const firstNewline = full.indexOf("\n");
  if (firstNewline < 0) {
    return truncateHeadTailUtf8ByBytes(full, maxEntryBytes, "...[TRUNCATED]...");
  }
  const heading = full.slice(0, firstNewline);
  const body = full.slice(firstNewline + 1).trim();
  const headingBytes = utf8ByteLength(heading) + 2;
  const bodyBudget = maxEntryBytes - headingBytes;
  if (bodyBudget <= 24) {
    return truncateHeadTailUtf8ByBytes(full, maxEntryBytes, "...[TRUNCATED]...");
  }
  const truncatedBody = truncateHeadTailUtf8ByBytes(body, bodyBudget);
  return `${heading}\n\n${truncatedBody}`;
}

export interface RenderCondensedBudgetResult {
  markdown: string;
  entriesTrimmed: number;
  bytesTrimmed: number;
  latestProtectedRetained: boolean;
}

export function renderCondensedMarkdownWithinBudget(
  trace: SessionExtractionTrace,
  maxBytes: number,
): RenderCondensedBudgetResult {
  const fullMarkdown = redactSecrets(trace.condensed.renderedMarkdown).text;
  const fullBytes = utf8ByteLength(fullMarkdown);
  const protectedSignals = selectProtectedIntentSignals(trace.strictIntent);
  const latestProtectedSignal =
    protectedSignals.length > 0 ? protectedSignals[protectedSignals.length - 1]! : null;

  if (fullBytes <= maxBytes) {
    return {
      markdown: fullMarkdown,
      entriesTrimmed: 0,
      bytesTrimmed: 0,
      latestProtectedRetained:
        latestProtectedSignal === null ||
        isProtectedSignalReachableInLevel0(latestProtectedSignal, fullMarkdown),
    };
  }

  const entries = trace.condensed.level0Entries;
  const fullHeader = redactSecrets(
    renderCondensedHeaderMarkdown(
      trace.metadata.harness,
      trace.metadata.sessionId,
      trace.metadata.sourceFile,
      trace.options,
    ),
  ).text;
  const compactHeader = redactSecrets(
    `# 会话缩略主干上下文（Level 0 · 预算裁剪视图）\n\n- **Harness**: \`${trace.metadata.harness}\`\n- **Source**: \`${trace.metadata.sourceFile}\`\n\n---`,
  ).text;

  let latestProtectedEntryIdx =
    latestProtectedSignal !== null
      ? findLevel0EntryIndexForSignal(entries, latestProtectedSignal)
      : -1;
  if (latestProtectedEntryIdx < 0 && latestProtectedSignal !== null) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (isProtectedLevel0Entry(entries[i]!)) {
        latestProtectedEntryIdx = i;
        break;
      }
    }
  }

  const renderedEntries = entries.map((e) => redactSecrets(renderLevel0EntryMarkdown(e)).text);
  const keptFlags = new Array<boolean>(entries.length).fill(true);

  // 裁剪优先级：1. 较旧 assistant_message → 2. 较旧 activity_group → 3. 较旧非受保护条目 → 4. 较旧受保护条目（最新受保护条目最后才动）
  const dropOrder: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.entryKind === "canonical_item" && e.item.kind === "assistant_message") {
      dropOrder.push(i);
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]!.entryKind === "activity_group") {
      dropOrder.push(i);
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (
      i !== latestProtectedEntryIdx &&
      e.entryKind === "canonical_item" &&
      e.item.kind !== "assistant_message" &&
      !isProtectedLevel0Entry(e)
    ) {
      dropOrder.push(i);
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (i !== latestProtectedEntryIdx && isProtectedLevel0Entry(e)) {
      dropOrder.push(i);
    }
  }

  const assemble = (headerText: string, entryBlocks: readonly string[]): string => {
    let omittedCount = 0;
    const out: string[] = [headerText];
    let emittedOmitNotice = false;
    for (let i = 0; i < entries.length; i += 1) {
      if (keptFlags[i]) {
        if (omittedCount > 0 && !emittedOmitNotice) {
          out.push(`> ...(因整包字节预算已省略 ${omittedCount} 条较早的 Level 0 记录)...`);
          emittedOmitNotice = true;
          omittedCount = 0;
        }
        out.push(entryBlocks[i]!);
      } else {
        omittedCount += 1;
        emittedOmitNotice = false;
      }
    }
    if (omittedCount > 0) {
      out.push(`> ...(因整包字节预算已省略 ${omittedCount} 条较早的 Level 0 记录)...`);
    }
    return out.join("\n\n").trim() + "\n";
  };

  let entriesTrimmed = 0;
  let candidate = assemble(fullHeader, renderedEntries);

  for (const idx of dropOrder) {
    if (utf8ByteLength(candidate) <= maxBytes) {
      break;
    }
    keptFlags[idx] = false;
    entriesTrimmed += 1;
    candidate = assemble(fullHeader, renderedEntries);
  }

  // 若删完其他条目仍超预算（典型场景：单条超长人类消息带末尾否决），对剩余条目做首尾截短并压缩头部
  let workingHeader = fullHeader;
  const workingBlocks = [...renderedEntries];
  if (utf8ByteLength(candidate) > maxBytes) {
    workingHeader = compactHeader;
    candidate = assemble(workingHeader, workingBlocks);
  }

  if (utf8ByteLength(candidate) > maxBytes && latestProtectedEntryIdx >= 0 && keptFlags[latestProtectedEntryIdx]) {
    const latestEntry = entries[latestProtectedEntryIdx]!;
    const overheadWithoutLatest = utf8ByteLength(
      assemble(
        workingHeader,
        workingBlocks.map((b, idx) => (idx === latestProtectedEntryIdx ? "" : b)),
      ),
    );
    const availForLatest = maxBytes - overheadWithoutLatest;
    if (availForLatest >= 48) {
      workingBlocks[latestProtectedEntryIdx] = renderBudgetedLevel0EntryBody(
        latestEntry,
        availForLatest,
      );
      candidate = assemble(workingHeader, workingBlocks);
    }
  }

  // 若仍略超（例如无受保护条目或头部本身超配额），按最后兜底截断（并诚实标记 latestProtectedRetained）
  if (utf8ByteLength(candidate) > maxBytes) {
    if (latestProtectedEntryIdx >= 0 && keptFlags[latestProtectedEntryIdx]) {
      const latestEntry = entries[latestProtectedEntryIdx]!;
      const minimalPrefix = `# Level 0 (Budget Clamped)\n\n`;
      const avail = maxBytes - utf8ByteLength(minimalPrefix) - 1;
      if (avail >= 32) {
        candidate = `${minimalPrefix}${renderBudgetedLevel0EntryBody(latestEntry, avail)}\n`;
      }
    } else {
      candidate = truncateUtf8ByBytes(candidate, Math.max(0, maxBytes - 1)) + "\n";
    }
  }

  const finalBytes = utf8ByteLength(candidate);
  const fits = finalBytes <= maxBytes;
  const latestProtectedRetained =
    latestProtectedSignal === null
      ? fits
      : fits &&
        (isProtectedSignalReachableInLevel0(latestProtectedSignal, candidate) ||
          (isUserRejectedWithoutAnsweringSignal(latestProtectedSignal) &&
            candidate.includes(`L${latestProtectedSignal.startLine}`) &&
            candidate.includes("user_rejected_without_answering")));

  return {
    markdown: candidate,
    entriesTrimmed,
    bytesTrimmed: Math.max(0, fullBytes - finalBytes),
    latestProtectedRetained,
  };
}
