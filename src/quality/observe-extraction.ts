/**
 * 不抛错的提取观测包装入口（纯函数，零 node:* 依赖）。
 * 无论成功或任一阶段失败，都返回经白名单校验的 QualityFacts，不丢弃已完成阶段事实。
 */

import {
  fuseAntigravitySources,
  type AntigravityFusionInput,
} from "../adapters/antigravity-fusion.ts";
import { parseTranscriptWithAdapter } from "../adapters/detect-harness.ts";
import { isDsccError } from "../core/errors.ts";
import { REDACTION_POLICY_VERSION } from "../core/redaction-and-noise.ts";
import {
  DSCC_PARSER_VERSION,
  type HarnessKind,
  type ProjectionOptions,
  type SessionExtractionTrace,
  type TranscriptDialect,
} from "../core/schema.ts";
import { buildSessionExtractionTrace } from "../core/timeline-and-projections.ts";
import {
  QUALITY_FACTS_SCHEMA_VERSION,
  type FactBlock,
  type FailedStage,
  type FusionFacts,
  type LineIntakeFacts,
  type OutcomeFacts,
  type QualityFacts,
  type SourceQualityIdentity,
  type TraceFacts,
} from "./quality-facts.ts";
import {
  computeOptionsDigest,
  normalizeReplayOptions,
  type ReplayOptions,
  type SourceInputIdentity,
} from "./replay-identity.ts";
import {
  analyzeJsonlLineIntakeFromText,
  summarizeFusion,
  summarizeLineIntakeFromRawLines,
  summarizeTrace,
} from "./summarize.ts";
import { assertQualityFacts } from "./validate-quality-facts.ts";

export type ExtractionInput =
  | {
      kind: "single";
      text: string;
      sourceFile: string;
      source: SourceInputIdentity;
    }
  | {
      kind: "antigravity_fusion";
      fusion: AntigravityFusionInput;
      sources: readonly SourceInputIdentity[];
    };

export type ObservedExtraction =
  | { ok: true; trace: SessionExtractionTrace; facts: QualityFacts }
  | { ok: false; error: unknown; facts: QualityFacts };

type FailedOutcome = Extract<OutcomeFacts, { status: "failed" }>;

function mapErrorCodeToStage(
  err: unknown,
  defaultStage: FailedStage,
): { stage: FailedStage; errorCode: FailedOutcome["errorCode"] } {
  if (isDsccError(err)) {
    if (err.code === "E_EMPTY_INPUT" || err.code === "E_NO_RECORDS") {
      return { stage: "preflight", errorCode: err.code };
    }
    if (err.code === "E_UNKNOWN_DIALECT") {
      return { stage: "dialect", errorCode: err.code };
    }
    return { stage: defaultStage, errorCode: err.code };
  }
  return { stage: defaultStage, errorCode: "unexpected_error" };
}

function resolveFusionSourceLineIntake(
  src: SourceInputIdentity,
  fusion: AntigravityFusionInput,
): FactBlock<LineIntakeFacts> {
  if (src.role === "antigravity_native" && typeof fusion.nativeJsonl === "string") {
    return { state: "collected", value: analyzeJsonlLineIntakeFromText(fusion.nativeJsonl) };
  }
  if (src.role === "antigravity_stdout" && typeof fusion.stdoutJsonl === "string") {
    return { state: "collected", value: analyzeJsonlLineIntakeFromText(fusion.stdoutJsonl) };
  }
  if (src.role === "antigravity_resume_stdout" && fusion.resumeInvocations) {
    const resume = fusion.resumeInvocations[src.ordinal];
    if (resume && typeof resume.stdoutJsonl === "string") {
      return { state: "collected", value: analyzeJsonlLineIntakeFromText(resume.stdoutJsonl) };
    }
  }
  return { state: "not_applicable" };
}

export function observeExtraction(request: {
  input: ExtractionInput;
  requestedHarness: HarnessKind | "auto";
  projection?: ProjectionOptions;
  materialization?: ReplayOptions["materialization"];
}): ObservedExtraction {
  const replayOptions = normalizeReplayOptions(
    request.requestedHarness,
    request.projection,
    request.materialization ?? null,
  );
  const optionsDigest = computeOptionsDigest(replayOptions);

  let currentStage: FailedStage = "preflight";
  let sourceFacts: SourceQualityIdentity[] = [];
  let dialectBlock: FactBlock<{ harness: HarnessKind; dialect: TranscriptDialect }> = {
    state: "not_reached",
  };
  let fusionBlock: FactBlock<FusionFacts> =
    request.input.kind === "single" ? { state: "not_applicable" } : { state: "not_reached" };
  let traceBlock: FactBlock<TraceFacts> = { state: "not_reached" };

  try {
    if (request.input.kind === "single") {
      const { text, sourceFile, source } = request.input;
      currentStage = "adapter_parse";
      const parsed = parseTranscriptWithAdapter(text, request.requestedHarness, sourceFile);

      // 复用已解析的 rawLines 统计行摄入，避免 happy-path 二次 JSON.parse
      sourceFacts = [
        {
          ...source,
          lines: {
            state: "collected",
            value: summarizeLineIntakeFromRawLines(parsed.rawLines, text.endsWith("\n")),
          },
        },
      ];
      dialectBlock = {
        state: "collected",
        value: {
          harness: parsed.harness,
          dialect: parsed.dialect ?? "unknown_dialect",
        },
      };

      currentStage = "projection";
      const trace = buildSessionExtractionTrace(parsed, request.projection);
      traceBlock = { state: "collected", value: summarizeTrace(trace) };

      const facts: QualityFacts = {
        factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
        parserVersion: trace.metadata.parserVersion,
        redactionPolicyVersion: REDACTION_POLICY_VERSION,
        optionsDigest,
        outcome: { status: "completed", reached: "projection" },
        sources: sourceFacts,
        dialect: dialectBlock,
        fusion: fusionBlock,
        trace: traceBlock,
        bundle:
          replayOptions.materialization === null
            ? { state: "not_applicable" }
            : { state: "not_collected" },
        envelopeShape: { state: "not_collected" },
      };
      assertQualityFacts(facts);
      return { ok: true, trace, facts };
    }

    // antigravity_fusion 多源融合路径
    const { fusion, sources } = request.input;
    sourceFacts = sources.map((src) => ({
      ...src,
      lines: resolveFusionSourceLineIntake(src, fusion),
    }));

    currentStage = "fusion";
    const fused = fuseAntigravitySources(fusion);
    fusionBlock = { state: "collected", value: summarizeFusion(fused) };
    dialectBlock = {
      state: "collected",
      value: {
        harness: fused.parsedOutput.harness,
        dialect: fused.parsedOutput.dialect ?? "antigravity.native.v1",
      },
    };

    currentStage = "projection";
    const trace = buildSessionExtractionTrace(fused.parsedOutput, request.projection);
    traceBlock = { state: "collected", value: summarizeTrace(trace) };

    const facts: QualityFacts = {
      factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
      parserVersion: trace.metadata.parserVersion,
      redactionPolicyVersion: REDACTION_POLICY_VERSION,
      optionsDigest,
      outcome: { status: "completed", reached: "projection" },
      sources: sourceFacts,
      dialect: dialectBlock,
      fusion: fusionBlock,
      trace: traceBlock,
      bundle:
        replayOptions.materialization === null
          ? { state: "not_applicable" }
          : { state: "not_collected" },
      envelopeShape: { state: "not_collected" },
    };
    assertQualityFacts(facts);
    return { ok: true, trace, facts };
  } catch (err) {
    // 若单源输入在 parse 阶段提前失败，仍补齐行级摄入统计（满足「未知方言/全坏行仍有行计数与失败码」）
    if (request.input.kind === "single" && sourceFacts.length === 0) {
      sourceFacts = [
        {
          ...request.input.source,
          lines: {
            state: "collected",
            value: analyzeJsonlLineIntakeFromText(request.input.text),
          },
        },
      ];
    }

    const mapped = mapErrorCodeToStage(err, currentStage);
    const facts: QualityFacts = {
      factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
      parserVersion: DSCC_PARSER_VERSION,
      redactionPolicyVersion: REDACTION_POLICY_VERSION,
      optionsDigest,
      outcome: {
        status: "failed",
        stage: mapped.stage,
        errorCode: mapped.errorCode,
      },
      sources: sourceFacts,
      dialect: dialectBlock,
      fusion: fusionBlock,
      trace: traceBlock,
      bundle: { state: "not_reached" },
      envelopeShape: { state: "not_collected" },
    };
    assertQualityFacts(facts);
    return { ok: false, error: err, facts };
  }
}
