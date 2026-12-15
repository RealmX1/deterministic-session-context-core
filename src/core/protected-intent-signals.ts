/**
 * 受保护人类意图信号筛选与落盘可达性校验（纯函数，零 node:* 依赖）。
 *
 * DSCC 不做不可靠的语义猜测，而是确定性保护全部非纯确认、非默认移除噪声的人类信号，
 * 以及没有独立文本信号但承载拒绝语义的 `user_rejected_without_answering` 结构化决策。
 */

import type {
  IntentChannel,
  Level0Entry,
  StrictIntentEvidenceProjection,
  StrictIntentEvidenceSignal,
} from "./schema.ts";

export const PROTECTED_HUMAN_INTENT_CHANNELS: ReadonlySet<IntentChannel> = new Set<IntentChannel>([
  "typed_user_prompt",
  "structured_question_selected_option",
  "structured_question_free_text_note",
  "plan_rejection_followup_instruction",
  "plan_rejection_repudiated_plan_body",
  "tool_use_rejection",
]);

export function isUserRejectedWithoutAnsweringSignal(
  signal: Pick<StrictIntentEvidenceSignal, "decisionContext">,
): boolean {
  return signal.decisionContext?.userAnswerState === "user_rejected_without_answering";
}

export function isProtectedIntentSignal(signal: StrictIntentEvidenceSignal): boolean {
  if (isUserRejectedWithoutAnsweringSignal(signal)) {
    return true;
  }
  return (
    PROTECTED_HUMAN_INTENT_CHANNELS.has(signal.channel) &&
    !signal.isPureAcknowledgement &&
    !signal.isRecommendedForRemovalByDefault
  );
}

export function selectProtectedIntentSignals(
  intent: StrictIntentEvidenceProjection,
): readonly StrictIntentEvidenceSignal[] {
  return intent.signals.filter((sig) => isProtectedIntentSignal(sig));
}

export function isProtectedLevel0Entry(entry: Level0Entry): boolean {
  if (entry.entryKind !== "canonical_item") {
    return false;
  }
  const item = entry.item;
  if (item.kind === "user_prompt") {
    return (
      item.authorship !== "programmatic_injection" &&
      !item.isPureAcknowledgement &&
      !item.isRecommendedForRemovalByDefault
    );
  }
  if (item.kind === "structured_user_decision") {
    return (
      item.resolutionState === "user_rejected_without_answering" ||
      item.questions.some(
        (q) =>
          q.selectedOptionLabels.length > 0 ||
          Boolean(q.freeTextNote) ||
          (item.resolutionState === "answered" && Boolean(q.rawAnswerText?.trim())),
      ) ||
      Boolean(item.followupPromptExcerpt?.trim())
    );
  }
  if (item.kind === "plan_lifecycle_event") {
    return item.stage === "rejected" || item.stage === "rejected_followup";
  }
  if (item.kind === "tool_rejection_event") {
    return true;
  }
  return false;
}

export function findLevel0EntryIndexForSignal(
  entries: readonly Level0Entry[],
  signal: StrictIntentEvidenceSignal,
): number {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.entryKind !== "canonical_item") {
      continue;
    }
    const item = entry.item;
    if (item.sourceSpan.startLine !== signal.startLine || item.sourceSpan.endLine !== signal.endLine) {
      continue;
    }
    if (signal.channel === "typed_user_prompt" && item.kind === "user_prompt") {
      return i;
    }
    if (
      (signal.channel === "structured_question_selected_option" ||
        signal.channel === "structured_question_free_text_note" ||
        isUserRejectedWithoutAnsweringSignal(signal)) &&
      item.kind === "structured_user_decision"
    ) {
      return i;
    }
    if (
      (signal.channel === "plan_rejection_followup_instruction" ||
        signal.channel === "plan_rejection_repudiated_plan_body") &&
      item.kind === "plan_lifecycle_event"
    ) {
      return i;
    }
    if (signal.channel === "tool_use_rejection" && item.kind === "tool_rejection_event") {
      return i;
    }
  }
  return -1;
}

function extractTailAnchor(text: string): string {
  const cleaned = text
    .replace(/\.\.\.\[TRUNCATED\]\.\.\./g, "")
    .replace(/\.\.\.\(budget truncated\)/g, "")
    .trim();
  if (!cleaned) {
    return "";
  }
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const lastLine = lines[lines.length - 1] ?? cleaned;
  const chars = Array.from(lastLine);
  return chars.slice(Math.max(0, chars.length - 24)).join("");
}

/**
 * 核验指定受保护信号在落盘的 Level 0 Markdown 中是否仍可达（供物化与 verify-bundle 共用）。
 */
export function isProtectedSignalReachableInLevel0(
  signal: StrictIntentEvidenceSignal,
  level0Markdown: string,
): boolean {
  const lineMarker = `L${signal.startLine}`;
  if (!level0Markdown.includes(lineMarker)) {
    return false;
  }

  if (isUserRejectedWithoutAnsweringSignal(signal)) {
    return level0Markdown.includes("user_rejected_without_answering");
  }

  if (signal.channel === "structured_question_selected_option") {
    const parts = signal.text
      .split(/\s*\|\s*/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length === 0) {
      return true;
    }
    return parts.some((p) => {
      const anchor = extractTailAnchor(p);
      return anchor.length > 0 && level0Markdown.includes(anchor);
    });
  }

  if (signal.channel === "tool_use_rejection") {
    const stripped = signal.text.replace(/^\[拒绝调用[^\]]*\]\s*/, "").trim();
    const anchor = extractTailAnchor(stripped || signal.text);
    return anchor.length === 0 || level0Markdown.includes(anchor);
  }

  const anchor = extractTailAnchor(signal.text);
  if (anchor.length === 0) {
    return true;
  }
  return level0Markdown.includes(anchor);
}
