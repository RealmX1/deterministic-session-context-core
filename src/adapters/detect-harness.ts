/**
 * 自动嗅探多 Harness 与协议方言（native / stream-json / exec-json）并分派解析（零 node:* 依赖）。
 * PR-1 强制内容优先：内容全 0 分时返回 unknown_dialect，绝不回落默认 claude。
 */

import { sha256Digest } from "../core/crypto-and-canonical-json.ts";
import { DsccError } from "../core/errors.ts";
import { utf8ByteLength } from "../core/redaction-and-noise.ts";
import type { HarnessKind, TranscriptDialect } from "../core/schema.ts";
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

export function dialectToHarness(dialect: TranscriptDialect): HarnessKind | "unknown_dialect" {
  switch (dialect) {
    case "claude.native.v1":
    case "claude.stream-json.v1":
      return "claude";
    case "codex.rollout.v2":
    case "codex.exec-json.v1":
      return "codex";
    case "antigravity.native.v1":
    case "antigravity.stream-json.v1":
      return "antigravity";
    case "kimi.wire.v1":
      return "kimi";
    case "omp.session.v1":
      return "omp";
    case "unknown_dialect":
      return "unknown_dialect";
  }
}

type ConcreteDialect = Exclude<TranscriptDialect, "unknown_dialect">;

const ALL_CONCRETE_DIALECTS: readonly ConcreteDialect[] = [
  "claude.native.v1",
  "claude.stream-json.v1",
  "codex.rollout.v2",
  "codex.exec-json.v1",
  "antigravity.native.v1",
  "antigravity.stream-json.v1",
  "kimi.wire.v1",
  "omp.session.v1",
];

function pathHintMatchesDialect(hintLower: string, dialect: ConcreteDialect): boolean {
  if (!hintLower) {
    return false;
  }
  switch (dialect) {
    case "claude.native.v1":
    case "claude.stream-json.v1":
      return hintLower.includes(".claude/") || hintLower.includes("/claude/");
    case "codex.rollout.v2":
    case "codex.exec-json.v1":
      return (
        hintLower.includes(".codex/") ||
        hintLower.includes("codex-conversation-storage") ||
        hintLower.includes("/codex/")
      );
    case "antigravity.native.v1":
    case "antigravity.stream-json.v1":
      return (
        hintLower.includes("antigravity") ||
        hintLower.includes("transcript_full.jsonl") ||
        hintLower.includes("/agy/")
      );
    case "kimi.wire.v1":
      return hintLower.includes(".kimi-code/") || hintLower.endsWith("wire.jsonl");
    case "omp.session.v1":
      return hintLower.includes("/.pi/");
  }
}

/**
 * 纯内容优先的协议方言嗅探：
 * - 仅基于 JSONL 前 80 条记录的协议结构打分；
 * - 全部方言内容得分为 0 时必须返回 "unknown_dialect"，禁止依据路径提示或默认顺序伪造命中；
 * - 路径提示仅在内容最高分 > 0 且存在平分时作 tie-breaker。
 */
export function detectDialectFromJsonl(
  jsonlText: string,
  sourceFileHint?: string,
): TranscriptDialect {
  const parsed = parseRawJsonlLines(jsonlText).slice(0, 80);

  const scores: Record<ConcreteDialect, number> = {
    "claude.native.v1": 0,
    "claude.stream-json.v1": 0,
    "codex.rollout.v2": 0,
    "codex.exec-json.v1": 0,
    "antigravity.native.v1": 0,
    "antigravity.stream-json.v1": 0,
    "kimi.wire.v1": 0,
    "omp.session.v1": 0,
  };

  let codexExecErrorSeen = false;

  for (const line of parsed) {
    const val = line.value;
    if (!val) {
      continue;
    }
    const type = asString(val.type) ?? "";
    const event = asString(val.event) ?? "";

    // Antigravity native 强特征
    if (
      (type === "USER_INPUT" ||
        type === "PLANNER_RESPONSE" ||
        type === "GENERIC" ||
        type === "CHECKPOINT" ||
        type === "SYSTEM_MESSAGE" ||
        type === "ERROR_MESSAGE") &&
      typeof val.step_index === "number"
    ) {
      scores["antigravity.native.v1"] += 5;
    }

    // Antigravity stream-json 强特征
    if (
      (event === "init" && (isRecord(val.init) || typeof val.conversation_id === "string")) ||
      (event === "step_update" && isRecord(val.step_update)) ||
      (event === "result" && isRecord(val.result))
    ) {
      scores["antigravity.stream-json.v1"] += 5;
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
      scores["kimi.wire.v1"] += 5;
    }

    // Codex rollout v2 强特征
    if (
      type === "session_meta" ||
      type === "turn_context" ||
      type === "response_item" ||
      type === "event_msg" ||
      type === "compacted"
    ) {
      scores["codex.rollout.v2"] += 5;
    }

    // Codex exec --json v1 强特征
    if (
      type === "thread.started" ||
      type === "turn.started" ||
      type === "turn.completed" ||
      type === "turn.failed" ||
      (type === "item.started" && isRecord(val.item)) ||
      (type === "item.completed" && isRecord(val.item))
    ) {
      scores["codex.exec-json.v1"] += 5;
    } else if (type === "error" && typeof val.message === "string") {
      codexExecErrorSeen = true;
    }

    // OMP / Pi 强特征
    if (
      (type === "session" && typeof val.version === "number") ||
      type === "thinking_level_change" ||
      type === "model_change" ||
      type === "custom_message" ||
      (type === "message" && isRecord(val.message) && typeof val.parentId !== "undefined")
    ) {
      scores["omp.session.v1"] += 5;
    }

    // Claude Code native 强特征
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
      scores["claude.native.v1"] += 5;
    } else if (
      (type === "user" || type === "assistant") &&
      isRecord(val.message) &&
      (typeof val.message.content === "string" || Array.isArray(val.message.content))
    ) {
      scores["claude.native.v1"] += 3;
    }

    // Claude Code stream-json 强特征
    if (
      (type === "result" &&
        (typeof val.is_error === "boolean" ||
          typeof val.session_id === "string" ||
          typeof val.terminal_reason === "string" ||
          typeof val.subtype === "string")) ||
      (type === "system" &&
        val.subtype === "init" &&
        typeof val.session_id === "string")
    ) {
      scores["claude.stream-json.v1"] += 5;
    }
  }

  if (codexExecErrorSeen && scores["codex.exec-json.v1"] > 0) {
    scores["codex.exec-json.v1"] += 2;
  }

  // Claude stream-json 混合流同时带 assistant/user + result 时，若 result/system:init 出现则优先判定 stream-json
  if (scores["claude.stream-json.v1"] > 0 && scores["claude.native.v1"] > 0) {
    scores["claude.stream-json.v1"] += scores["claude.native.v1"];
  }

  let maxContentScore = 0;
  for (const dialect of ALL_CONCRETE_DIALECTS) {
    if (scores[dialect] > maxContentScore) {
      maxContentScore = scores[dialect];
    }
  }
  if (maxContentScore <= 0) {
    return "unknown_dialect";
  }

  const hintLower = (sourceFileHint ?? "").toLowerCase();
  const candidates = ALL_CONCRETE_DIALECTS.filter((d) => scores[d] === maxContentScore);
  if (candidates.length === 1) {
    return candidates[0]!;
  }

  // 仅在内容得分并列时使用路径提示作为 tie-breaker
  const hinted = candidates.find((d) => pathHintMatchesDialect(hintLower, d));
  return hinted ?? candidates[0]!;
}

export function detectHarnessFromJsonl(
  jsonlText: string,
  sourceFileHint?: string,
): HarnessKind | "unknown_dialect" {
  return dialectToHarness(detectDialectFromJsonl(jsonlText, sourceFileHint));
}

export function parseTranscriptWithAdapter(
  jsonlText: string,
  harness: HarnessKind | "auto" = "auto",
  sourceFile = "<memory.jsonl>",
): AdapterParseOutput {
  if (harness !== "auto" && !isValidHarnessKind(harness)) {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      `不支持的 harness 类型: ${String(harness)}（允许值: auto, ${VALID_HARNESS_KINDS.join(", ")}）`,
      { details: { harness: String(harness) } },
    );
  }

  const rawInputBytes = utf8ByteLength(jsonlText);
  if (rawInputBytes === 0 || jsonlText.trim().length === 0) {
    throw new DsccError("E_EMPTY_INPUT", `输入转录为空：${sourceFile}`, {
      details: { sourceFile, rawInputBytes },
    });
  }

  const preParsedLines = parseRawJsonlLines(jsonlText);
  const validObjectLineCount = preParsedLines.filter((l) => l.value !== null).length;
  if (validObjectLineCount === 0) {
    throw new DsccError(
      "E_NO_RECORDS",
      `输入未包含任何合法 JSON 对象记录（总行数 ${preParsedLines.length}）：${sourceFile}`,
      { details: { sourceFile, rawInputBytes, totalLines: preParsedLines.length } },
    );
  }

  const detectedDialect = detectDialectFromJsonl(jsonlText, sourceFile);
  const detectedHarness = dialectToHarness(detectedDialect);

  if (detectedDialect === "unknown_dialect" || detectedHarness === "unknown_dialect") {
    throw new DsccError(
      "E_UNKNOWN_DIALECT",
      `无法识别输入转录协议方言（内容特征全为 0，拒绝静默回落默认 harness）：${sourceFile}`,
      { details: { sourceFile, requestedHarness: harness, detectedDialect } },
    );
  }

  if (harness !== "auto" && detectedHarness !== harness) {
    throw new DsccError(
      "E_UNKNOWN_DIALECT",
      `显式指定 --harness "${harness}"，但内容实际匹配方言 "${detectedDialect}"（归属 "${detectedHarness}"）：${sourceFile}`,
      {
        details: {
          sourceFile,
          requestedHarness: harness,
          detectedDialect,
          detectedHarness,
        },
      },
    );
  }

  const resolvedHarness = harness === "auto" ? detectedHarness : harness;
  let output: AdapterParseOutput;
  switch (resolvedHarness) {
    case "claude":
      output = parseClaudeTranscript(jsonlText, sourceFile);
      break;
    case "codex":
      output = parseCodexTranscript(jsonlText, sourceFile);
      break;
    case "antigravity":
      output = parseAntigravityTranscript(jsonlText, sourceFile);
      break;
    case "kimi":
      output = parseKimiTranscript(jsonlText, sourceFile);
      break;
    case "omp":
      output = parseOmpTranscript(jsonlText, sourceFile);
      break;
  }

  return {
    ...output,
    dialect: output.dialect ?? detectedDialect,
    sourceDigest: output.sourceDigest ?? sha256Digest(jsonlText),
    rawInputBytes: output.rawInputBytes ?? rawInputBytes,
    diagnostics: output.diagnostics ?? [],
    unresolvedSourceConflicts: output.unresolvedSourceConflicts ?? [],
  };
}
