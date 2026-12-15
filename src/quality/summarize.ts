/**
 * 从 Trace、融合结果与物化观察派生无内容 QualityFacts（纯函数，零 node:* 依赖）。
 */

import type { AntigravityFusionResult, CapabilityDenialCause } from "../adapters/antigravity-fusion.ts";
import { parseRawJsonlLines } from "../adapters/shared-utils.ts";
import { sha256CanonicalJsonDigest } from "../core/crypto-and-canonical-json.ts";
import type { MaterializationObservation } from "../core/materialization-observation.ts";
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

function incrementSparse<K extends string>(counts: SparseCounts<K>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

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

  const trailingPartialLine =
    lastMalformed && (!text.endsWith("\n") || (jsonObject > 0 && malformed === 1));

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

  const trailingPartialLine =
    lastMalformed && (!rawTextEndsWithNewline || (jsonObject > 0 && malformed === 1));

  return {
    nonBlank: rawLines.length,
    jsonObject,
    nonObjectJson,
    malformed,
    trailingPartialLine,
  };
}

/**
 * 计算与墙钟、cwd、sourceFile、signalId 无关的 Trace 语义摘要。
 */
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
    trace.condensed.level2Items.map((l2) => [
      l2.itemId,
      l2.kind,
      l2.contentDigest,
    ]),
  ]);
}

export function summarizeTrace(trace: SessionExtractionTrace): TraceFacts {
  const linesByClassification: SparseCounts<RawLineClassification> = {};
  const linesByDisposition: SparseCounts<RawRecordDisposition> = {};
  const linesByReasonCode: SparseCounts<DispositionReasonCode> = {};
  let unrecognizedContentBlocks = 0;

  for (const line of trace.rawLines) {
    incrementSparse(linesByClassification, line.classification);
    incrementSparse(linesByDisposition, line.disposition);
    incrementSparse(linesByReasonCode, line.reasonCode);
    unrecognizedContentBlocks += line.unrecognizedContentBlocks;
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

export function withMaterialization(
  facts: QualityFacts,
  observation: MaterializationObservation,
): QualityFacts {
  const { errorCode, ...bundleFacts } = observation;
  const normalizedBundle: BundleFacts = {
    ...bundleFacts,
    level2: bundleFacts.level2 ? { ...bundleFacts.level2 } : null,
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
): QualityFacts {
  const facts: QualityFacts = {
    factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
    parserVersion: DSCC_PARSER_VERSION,
    redactionPolicyVersion: REDACTION_POLICY_VERSION,
    optionsDigest: computeOptionsDigest(options),
    outcome: { status: "failed", stage: "acquire", errorCode: code },
    sources: [],
    dialect: { state: "not_reached" },
    fusion: { state: "not_reached" },
    trace: { state: "not_reached" },
    bundle: { state: "not_reached" },
    envelopeShape: { state: "not_collected" },
  };
  assertQualityFacts(facts);
  return facts;
}

export function computeQualityFactsDigest(facts: QualityFacts): Digest {
  return sha256CanonicalJsonDigest(["dscc-quality-facts/v1", facts]);
}
