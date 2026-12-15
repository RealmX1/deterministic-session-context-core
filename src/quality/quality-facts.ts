/**
 * QualityFacts v1 无内容质量事实契约（纯类型，零 node:* 依赖，不依赖 src/bundle）。
 */

import type { CapabilityDenialCause } from "../adapters/antigravity-fusion.ts";
import type { DsccErrorCode } from "../core/errors.ts";
import type { MaterializationObservation } from "../core/materialization-observation.ts";
import type {
  CanonicalTimelineItem,
  Digest,
  DispositionReasonCode,
  ExecutionStatus,
  HarnessKind,
  IntentChannel,
  Level2HeavyItem,
  RawLineClassification,
  RawRecordDisposition,
  SourceConflictRecord,
  TranscriptDialect,
} from "../core/schema.ts";
import type { SourceInputIdentity } from "./replay-identity.ts";

export const QUALITY_FACTS_SCHEMA_VERSION = 1 as const;

export type FactBlock<T> =
  | { state: "collected"; value: T }
  | { state: "not_applicable" }
  | { state: "not_reached" }
  | { state: "not_collected" };

/** 稀疏计数：仅在 collected 块内，缺键才等于 0。 */
export type SparseCounts<K extends string> = Partial<Record<K, number>>;

export type AcquisitionFailureCode = "file_missing" | "permission_denied" | "read_error";

export type FailedStage =
  | "acquire"
  | "preflight"
  | "dialect"
  | "adapter_parse"
  | "fusion"
  | "projection"
  | "materialize"
  | "verify"
  | "publish";

export type OutcomeFacts =
  | { status: "completed"; reached: "projection" | "publish" }
  | {
      status: "failed";
      stage: FailedStage;
      errorCode: DsccErrorCode | AcquisitionFailureCode | "unexpected_error";
    };

export interface LineIntakeFacts {
  nonBlank: number;
  jsonObject: number;
  nonObjectJson: number;
  malformed: number;
  trailingPartialLine: boolean;
}

export interface TraceFacts {
  linesByClassification: SparseCounts<RawLineClassification>;
  linesByDisposition: SparseCounts<RawRecordDisposition>;
  linesByReasonCode: SparseCounts<DispositionReasonCode>;
  unrecognizedContentBlocks: number;
  itemsByKind: SparseCounts<CanonicalTimelineItem["kind"]>;
  toolStepsWithoutResult: number;
  executionsByStatus: SparseCounts<ExecutionStatus>;
  unresolvedConflictsByKind: SparseCounts<SourceConflictRecord["kind"]>;
  intentSignalsByChannel: SparseCounts<IntentChannel>;
  userPromptsHidden: {
    declaredProgrammatic: number;
    detectorRecommended: number;
    pureAcknowledgement: number;
  };
  level2ByKind: SparseCounts<Level2HeavyItem["kind"]>;
  traceSemanticDigest: Digest;
}

export interface FusionFacts {
  logicalToolSteps: number;
  capabilityDenialsByCause: SparseCounts<CapabilityDenialCause>;
  humanToolRejections: number;
}

export type BundleFacts = Omit<MaterializationObservation, "errorCode">;

export interface EnvelopeShapeFacts {
  shapeDigests: readonly Digest[];
  overflowCount: number;
}

export interface SourceQualityIdentity extends SourceInputIdentity {
  lines: FactBlock<LineIntakeFacts>;
}

export interface QualityFacts {
  factsSchemaVersion: 1;
  parserVersion: string;
  redactionPolicyVersion: string;
  optionsDigest: Digest;
  outcome: OutcomeFacts;
  sources: readonly SourceQualityIdentity[];
  dialect: FactBlock<{ harness: HarnessKind; dialect: TranscriptDialect }>;
  fusion: FactBlock<FusionFacts>;
  trace: FactBlock<TraceFacts>;
  bundle: FactBlock<BundleFacts>;
  envelopeShape: FactBlock<EnvelopeShapeFacts>;
}
