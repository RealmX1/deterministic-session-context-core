/**
 * 自动嗅探 5 家 Agent Harness transcript 格式并分派解析（零 node:* 依赖）。
 */

import type { HarnessKind } from "../core/schema.ts";
import { parseAntigravityTranscript } from "./antigravity-adapter.ts";
import { parseClaudeTranscript } from "./claude-adapter.ts";
import { parseCodexTranscript } from "./codex-adapter.ts";
import { parseKimiTranscript } from "./kimi-adapter.ts";
import { parseOmpTranscript } from "./omp-adapter.ts";
import { asString, isRecord, parseRawJsonlLines } from "./shared-utils.ts";
import type { AdapterParseOutput } from "./types.ts";

export const VALID_HARNESS_KINDS: readonly HarnessKind[] = [
  "claude",
  "codex",
  "antigravity",
  "kimi",
  "omp",
];

export function isValidHarnessKind(value: string): value is HarnessKind {
  return (VALID_HARNESS_KINDS as readonly string[]).includes(value);
}

export function detectHarnessFromJsonl(
  jsonlText: string,
  sourceFileHint?: string,
): HarnessKind {
  const parsed = parseRawJsonlLines(jsonlText).slice(0, 60);

  let scoreClaude = 0;
  let scoreCodex = 0;
  let scoreAntigravity = 0;
  let scoreKimi = 0;
  let scoreOmp = 0;

  for (const line of parsed) {
    const val = line.value;
    if (!val) {
      continue;
    }
    const type = asString(val.type) ?? "";

    // Antigravity 强特征
    if (
      (type === "USER_INPUT" ||
        type === "PLANNER_RESPONSE" ||
        type === "GENERIC" ||
        type === "CHECKPOINT" ||
        type === "SYSTEM_MESSAGE") &&
      typeof val.step_index === "number"
    ) {
      scoreAntigravity += 5;
    }

    // Kimi Code 强特征
    if (
      type === "turn.prompt" ||
      type === "context.append_message" ||
      type === "context.append_loop_event" ||
      type === "profile.bind" ||
      type === "environment.set_binding" ||
      (type === "metadata" && typeof val.protocol_version === "string")
    ) {
      scoreKimi += 5;
    }

    // Codex 强特征
    if (
      type === "session_meta" ||
      type === "turn_context" ||
      type === "response_item" ||
      type === "event_msg" ||
      type === "compacted"
    ) {
      scoreCodex += 5;
    }

    // OMP / Pi 强特征
    if (
      (type === "session" && typeof val.version === "number") ||
      type === "thinking_level_change" ||
      type === "model_change" ||
      type === "custom_message" ||
      (type === "message" && isRecord(val.message) && typeof val.parentId !== "undefined")
    ) {
      scoreOmp += 5;
    }

    // Claude Code 强特征
    if (
      ((type === "user" || type === "assistant") &&
        (typeof val.isSidechain === "boolean" ||
          typeof val.sessionId === "string" ||
          typeof val.uuid === "string" ||
          typeof val.parentUuid !== "undefined")) ||
      type === "file-history-snapshot" ||
      type === "queue-operation" ||
      type === "last-prompt"
    ) {
      scoreClaude += 5;
    }
  }

  // 路径提示作为低权重 tie-breaker
  const hint = (sourceFileHint ?? "").toLowerCase();
  if (hint.includes(".claude/")) scoreClaude += 2;
  if (hint.includes(".codex/") || hint.includes("codex-conversation-storage")) scoreCodex += 2;
  if (hint.includes("antigravity") || hint.includes("transcript_full.jsonl")) scoreAntigravity += 2;
  if (hint.includes(".kimi-code/") || hint.endsWith("wire.jsonl")) scoreKimi += 2;
  if (hint.includes("/.pi/")) scoreOmp += 2;

  const ranked: Array<[HarnessKind, number]> = [
    ["claude", scoreClaude],
    ["codex", scoreCodex],
    ["antigravity", scoreAntigravity],
    ["kimi", scoreKimi],
    ["omp", scoreOmp],
  ];
  ranked.sort((a, b) => b[1] - a[1]);
  return ranked[0]![0];
}

export function parseTranscriptWithAdapter(
  jsonlText: string,
  harness: HarnessKind | "auto" = "auto",
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  const resolved = harness === "auto" ? detectHarnessFromJsonl(jsonlText, sourceFile) : harness;
  switch (resolved) {
    case "claude":
      return parseClaudeTranscript(jsonlText, sourceFile);
    case "codex":
      return parseCodexTranscript(jsonlText, sourceFile);
    case "antigravity":
      return parseAntigravityTranscript(jsonlText, sourceFile);
    case "kimi":
      return parseKimiTranscript(jsonlText, sourceFile);
    case "omp":
      return parseOmpTranscript(jsonlText, sourceFile);
    default:
      throw new Error(
        `不支持的 harness 类型: ${String(resolved)}（允许值: auto, ${VALID_HARNESS_KINDS.join(", ")}）`,
      );
  }
}
