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

const TRUNCATION_MARKERS = [
  "...[TRUNCATED]...",
  "…[TRUNCATED]…",
  "...(budget truncated)",
  "...(已截断)",
];

/**
 * 提取信号尾部锚点：遇到截断标记时只取最后一个截断标记之后的真实尾部片段，
 * 绝不将截断标记替换为空串而粘连首尾碎片。
 */
function extractTailAnchor(text: string): string {
  let working = text;
  let lastMarkerEnd = -1;
  for (const marker of TRUNCATION_MARKERS) {
    const idx = working.lastIndexOf(marker);
    if (idx >= 0) {
      const end = idx + marker.length;
      if (end > lastMarkerEnd) {
        lastMarkerEnd = end;
      }
    }
  }
  if (lastMarkerEnd >= 0) {
    working = working.slice(lastMarkerEnd);
  }
  const cleaned = working.trim();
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

const LEVEL0_TOP_LEVEL_BOUNDARY_PATTERNS: readonly RegExp[] = [
  /^## 👤 用户 \[Turn \d+ · L\d+/,
  /^## 🗳️ 结构化用户决策 \[.+ · L\d+-\d+\]$/,
  /^## 📋 (?:计划已批准|计划被拒绝|计划拒绝后的修改指令|计划已提出（无结构化表态记录）|计划提议) \[Turn \d+ · L\d+-\d+\]$/,
  /^## ⛔ 用户拒绝工具调用 \[.+ · L\d+-\d+\]$/,
  /^## 🤖 Assistant \[(?:本轮最终回复|决策前关键分析|中途实质性分析) · Turn \d+ · L\d+\]$/,
  /^> ▸ \*\*\[过程组 `ag-\d+`\]\*\*/,
  /^> \.\.\.\(因整包字节预算已省略 \d+ 条较早的 Level 0 记录\)\.\.\.$/,
];

function isLevel0TopLevelBoundaryLine(line: string): boolean {
  return LEVEL0_TOP_LEVEL_BOUNDARY_PATTERNS.some((re) => re.test(line));
}

/**
 * 按 DSCC 顶层记录固定角标格式切出 Level 0 中对应单条记录的完整节区（标题 + 正文），
 * 绝不把用户输入或被拒计划正文内部自带的 Markdown 二级标题 `## ` 误判为记录边界。
 */
function extractLevel0EntrySection(
  level0Markdown: string,
  signal: StrictIntentEvidenceSignal,
): { heading: string; body: string } | null {
  const lines = level0Markdown.split(/\r?\n/);
  const lineTokenRe = new RegExp(`\\bL${signal.startLine}(?:\\b|-)`);

  const matchesChannelHeading = (heading: string): boolean => {
    if (!isLevel0TopLevelBoundaryLine(heading)) {
      return false;
    }
    if (signal.channel === "typed_user_prompt") {
      return heading.startsWith("## 👤 用户 ");
    }
    if (
      signal.channel === "structured_question_selected_option" ||
      signal.channel === "structured_question_free_text_note" ||
      isUserRejectedWithoutAnsweringSignal(signal)
    ) {
      return heading.startsWith("## 🗳️ 结构化用户决策 ");
    }
    if (
      signal.channel === "plan_rejection_repudiated_plan_body" ||
      signal.channel === "plan_rejection_followup_instruction"
    ) {
      return heading.startsWith("## 📋 ");
    }
    if (signal.channel === "tool_use_rejection") {
      return heading.startsWith("## ⛔ 用户拒绝工具调用 ");
    }
    return heading.startsWith("## ");
  };

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!lineTokenRe.test(line) || !matchesChannelHeading(line)) {
      continue;
    }
    const bodyLines: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!;
      if (isLevel0TopLevelBoundaryLine(next)) {
        break;
      }
      bodyLines.push(next);
    }
    return {
      heading: line,
      body: bodyLines.join("\n").trim(),
    };
  }
  return null;
}

/**
 * 核验指定受保护信号在落盘的 Level 0 Markdown 对应条目节区内是否仍可达（供物化与 verify-bundle 共用）。
 */
export function isProtectedSignalReachableInLevel0(
  signal: StrictIntentEvidenceSignal,
  level0Markdown: string,
): boolean {
  const section = extractLevel0EntrySection(level0Markdown, signal);
  if (!section) {
    return false;
  }

  if (isUserRejectedWithoutAnsweringSignal(signal)) {
    return section.heading.includes("user_rejected_without_answering");
  }

  if (signal.channel === "structured_question_selected_option") {
    const parts = signal.text
      .split(/\s*\|\s*/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length === 0) {
      return true;
    }
    // 只在用户实际选择行（- ✅ **...** / - **用户选择**：...）内校验，绝不把问题原文误当用户选择
    const selectionLines = section.body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("- **用户选择**：") || l.startsWith("- ✅ "));
    if (selectionLines.length === 0) {
      return false;
    }
    const selectionText = selectionLines.join("\n");
    return parts.every((p) => {
      const anchor = extractTailAnchor(p);
      return anchor.length > 0 && selectionText.includes(anchor);
    });
  }

  if (signal.channel === "structured_question_free_text_note") {
    const anchor = extractTailAnchor(signal.text);
    if (anchor.length === 0) {
      return true;
    }
    const answerLines = section.body
      .split(/\r?\n/)
      .filter(
        (l) =>
          l.startsWith("- **用户自由备注") ||
          l.startsWith("- **用户回答") ||
          l.startsWith("> 紧随手打摘录"),
      );
    if (answerLines.length > 0) {
      return answerLines.join("\n").includes(anchor);
    }
    return section.body.includes(anchor);
  }

  if (signal.channel === "tool_use_rejection") {
    const stripped = signal.text.replace(/^\[拒绝调用[^\]]*\]\s*/, "").trim();
    const anchor = extractTailAnchor(stripped || signal.text);
    if (anchor.length === 0) {
      return true;
    }
    const rejectionLines = section.body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("- 拒绝记录："));
    const targetText = rejectionLines.length > 0 ? rejectionLines.join("\n") : section.body;
    return targetText.includes(anchor);
  }

  const anchor = extractTailAnchor(signal.text);
  if (anchor.length === 0) {
    return true;
  }
  return section.body.includes(anchor);
}
