/**
 * 从 Trace、融合结果与物化观察派生无内容 QualityFacts（纯函数，零 node:* 依赖）。
 */

import type { AntigravityFusionResult, CapabilityDenialCause } from "../adapters/antigravity-fusion.ts";
import { parseRawJsonlLines } from "../adapters/shared-utils.ts";
import { sha256CanonicalJsonDigest } from "../core/crypto-and-canonical-json.ts";
import type {
  Level2ProgressByKind,
  MaterializationObservation,
} from "../core/materialization-observation.ts";
import { REDACTION_POLICY_VERSION } from "../core/redaction-and-noise.ts";
import {
  DSCC_PARSER_VERSION,
  type CanonicalTimelineItem,
  type Digest,
  type DispositionReasonCode,
  type ExecutionStatus,
  type IntentChannel,
  type Level2HeavyItem,
  type RawJsonlLineRecord,
  type RawLineClassification,
  type RawRecordDisposition,
  type SessionExtractionTrace,
  type SourceConflictRecord,
} from "../core/schema.ts";
import { computeTraceSemanticDigest } from "../core/timeline-and-projections.ts";
import {
  QUALITY_FACTS_SCHEMA_VERSION,
  type AcquisitionFailureCode,
  type BundleFacts,
  type FailedStage,
  type FusionFacts,
  type LineIntakeFacts,
  type QualityFacts,
  type SparseCounts,
  type TraceFacts,
} from "./quality-facts.ts";
import { computeOptionsDigest, type ReplayOptions } from "./replay-identity.ts";
import { assertQualityFacts } from "./validate-quality-facts.ts";

export { computeTraceSemanticDigest };

function incrementSparse<K extends string>(counts: SparseCounts<K>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * 统计单份 JSONL 输入的行级摄入事实。
 * 尾部未以换行结束且解析失败的最后一行单列为 trailingPartialLine=true，不计入 malformed，不抬高失败率。
 */
export function analyzeJsonlLineIntakeFromText(text: string): LineIntakeFacts {
  const parsedLines = parseRawJsonlLines(text);
  let jsonObject = 0;
  let nonObjectJson = 0;
  let malformed = 0;
  let lastMalformed = false;

  for (const line of parsedLines) {
    if (!line.parseError) {
      jsonObject += 1;
      lastMalformed = false;
    } else if (line.nonObjectJson) {
      nonObjectJson += 1;
      lastMalformed = false;
    } else {
      malformed += 1;
      lastMalformed = true;
    }
  }

  const trailingPartialLine = lastMalformed && !text.endsWith("\n");
  if (trailingPartialLine && malformed > 0) {
    malformed -= 1;
  }

  return {
    nonBlank: parsedLines.length,
    jsonObject,
    nonObjectJson,
    malformed,
    trailingPartialLine,
  };
}

/** 复用适配器已解析的 rawLines（零二次 JSON.parse 开销）构造行摄入统计。 */
export function summarizeLineIntakeFromRawLines(
  rawLines: readonly RawJsonlLineRecord[],
  rawTextEndsWithNewline: boolean,
): LineIntakeFacts {
  let jsonObject = 0;
  let nonObjectJson = 0;
  let malformed = 0;
  let lastMalformed = false;

  for (const line of rawLines) {
    if (!line.parseError) {
      jsonObject += 1;
      lastMalformed = false;
    } else if (line.reasonCode === "non_object_json_line") {
      nonObjectJson += 1;
      lastMalformed = false;
    } else {
      malformed += 1;
      lastMalformed = true;
    }
  }

  const trailingPartialLine = lastMalformed && !rawTextEndsWithNewline;
  if (trailingPartialLine && malformed > 0) {
    malformed -= 1;
  }

  return {
    nonBlank: rawLines.length,
    jsonObject,
    nonObjectJson,
    malformed,
    trailingPartialLine,
  };
}

export function summarizeTrace(
  trace: SessionExtractionTrace,
  extraSourceRawLines?: readonly RawJsonlLineRecord[],
): TraceFacts {
  const linesByClassification: SparseCounts<RawLineClassification> = {};
  const linesByDisposition: SparseCounts<RawRecordDisposition> = {};
  const linesByReasonCode: SparseCounts<DispositionReasonCode> = {};
  let unrecognizedContentBlocks = 0;

  const consumeRawLines = (rows: readonly RawJsonlLineRecord[]): void => {
    for (const line of rows) {
      incrementSparse(linesByClassification, line.classification);
      incrementSparse(linesByDisposition, line.disposition);
      incrementSparse(linesByReasonCode, line.reasonCode);
      unrecognizedContentBlocks += line.unrecognizedContentBlocks;
    }
  };

  consumeRawLines(trace.rawLines);
  if (extraSourceRawLines && extraSourceRawLines.length > 0) {
    consumeRawLines(extraSourceRawLines);
  }

  const itemsByKind: SparseCounts<CanonicalTimelineItem["kind"]> = {};
  let toolStepsWithoutResult = 0;
  let declaredProgrammatic = 0;
  let detectorRecommended = 0;
  let pureAcknowledgement = 0;

  for (const item of trace.canonicalItems) {
    incrementSparse(itemsByKind, item.kind);
    if (item.kind === "tool_step" && item.resultLineNumber === null) {
      toolStepsWithoutResult += 1;
    }
    if (item.kind === "user_prompt") {
      const hideAsMachine =
        trace.options.hideProgrammaticInjectionsInCondensed &&
        (item.authorship === "programmatic_injection" || item.isRecommendedForRemovalByDefault);
      const hideAsPureAck =
        trace.options.dropPureAcknowledgementsInCondensed && item.isPureAcknowledgement;
      if (hideAsMachine) {
        if (item.authorship === "programmatic_injection") {
          declaredProgrammatic += 1;
        } else {
          detectorRecommended += 1;
        }
      } else if (hideAsPureAck) {
        pureAcknowledgement += 1;
      }
    }
  }

  const executionsByStatus: SparseCounts<ExecutionStatus> = {};
  for (const rec of trace.executionRecords) {
    incrementSparse(executionsByStatus, rec.status);
  }

  const unresolvedConflictsByKind: SparseCounts<SourceConflictRecord["kind"]> = {};
  for (const conflict of trace.metadata.unresolvedSourceConflicts) {
    if (!conflict.resolved) {
      incrementSparse(unresolvedConflictsByKind, conflict.kind);
    }
  }

  const intentSignalsByChannel: SparseCounts<IntentChannel> = {};
  for (const sig of trace.strictIntent.signals) {
    incrementSparse(intentSignalsByChannel, sig.channel);
  }

  const level2ByKind: SparseCounts<Level2HeavyItem["kind"]> = {};
  for (const l2 of trace.condensed.level2Items) {
    incrementSparse(level2ByKind, l2.kind);
  }

  return {
    linesByClassification,
    linesByDisposition,
    linesByReasonCode,
    unrecognizedContentBlocks,
    itemsByKind,
    toolStepsWithoutResult,
    executionsByStatus,
    unresolvedConflictsByKind,
    intentSignalsByChannel,
    userPromptsHidden: {
      declaredProgrammatic,
      detectorRecommended,
      pureAcknowledgement,
    },
    level2ByKind,
    traceSemanticDigest: computeTraceSemanticDigest(trace),
  };
}

export function summarizeFusion(result: AntigravityFusionResult): FusionFacts {
  const capabilityDenialsByCause: SparseCounts<CapabilityDenialCause> = {};
  for (const denial of result.capabilityDenials) {
    incrementSparse(capabilityDenialsByCause, denial.cause);
  }
  return {
    logicalToolSteps: result.logicalToolSteps.length,
    capabilityDenialsByCause,
    humanToolRejections: result.humanToolRejectionCount,
  };
}

function cloneLevel2ByKind(src: Level2ProgressByKind | null): Level2ProgressByKind | null {
  if (!src) return null;
  const out: Level2ProgressByKind = {};
  for (const [k, v] of Object.entries(src)) {
    if (v) out[k as Level2HeavyItem["kind"]] = { ...v };
  }
  return out;
}

export function withMaterialization(
  facts: QualityFacts,
  observation: MaterializationObservation,
): QualityFacts {
  const { errorCode, ...bundleFacts } = observation;
  const normalizedBundle: BundleFacts = {
    ...bundleFacts,
    level2: bundleFacts.level2 ? { ...bundleFacts.level2 } : null,
    level2ByKind: cloneLevel2ByKind(bundleFacts.level2ByKind),
    level2OmittedByKind: { ...bundleFacts.level2OmittedByKind },
    bytesByPart: bundleFacts.bytesByPart ? { ...bundleFacts.bytesByPart } : null,
    trimming: bundleFacts.trimming ? { ...bundleFacts.trimming } : null,
    protectedSignals: bundleFacts.protectedSignals ? { ...bundleFacts.protectedSignals } : null,
  };

  let nextOutcome: QualityFacts["outcome"];
  if (observation.stage === "published" && errorCode === null) {
    nextOutcome = { status: "completed", reached: "publish" };
  } else {
    const failedStage: FailedStage =
      observation.stage === "verify"
        ? "verify"
        : observation.stage === "publish"
          ? "publish"
          : "materialize";
    nextOutcome = {
      status: "failed",
      stage: failedStage,
      errorCode: errorCode ?? "unexpected_error",
    };
  }

  const nextFacts: QualityFacts = {
    ...facts,
    outcome: nextOutcome,
    bundle: { state: "collected", value: normalizedBundle },
  };
  assertQualityFacts(nextFacts);
  return nextFacts;
}

export function createAcquisitionFailureFacts(
  code: AcquisitionFailureCode,
  options: ReplayOptions,
  sourceMode: "single" | "antigravity_fusion" = "single",
): QualityFacts {
  const facts: QualityFacts = {
    factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
    parserVersion: DSCC_PARSER_VERSION,
    redactionPolicyVersion: REDACTION_POLICY_VERSION,
    optionsDigest: computeOptionsDigest(options),
    outcome: { status: "failed", stage: "acquire", errorCode: code },
    sources: [],
    dialect: { state: "not_reached" },
    fusion: sourceMode === "single" ? { state: "not_applicable" } : { state: "not_reached" },
    trace: { state: "not_reached" },
    bundle:
      options.materialization === null ? { state: "not_applicable" } : { state: "not_reached" },
    envelopeShape: { state: "not_collected" },
  };
  assertQualityFacts(facts);
  return facts;
}

export function computeQualityFactsDigest(facts: QualityFacts): Digest {
  return sha256CanonicalJsonDigest(["dscc-quality-facts/v1", facts]);
}
