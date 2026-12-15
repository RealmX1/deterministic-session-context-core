/**
 * 物化观测与受保护信号可达性的纯类型契约（零 node:* 依赖，供 core / quality / bundle 共享）。
 * 保持与 src/bundle 的解耦，防止浏览器类型检查引入 node:fs。
 */

import type { DsccErrorCode } from "./errors.ts";
import type { Digest, Level2HeavyItem } from "./schema.ts";

export type SparseKindCounts = Partial<Record<Level2HeavyItem["kind"], number>>;

export interface Level2VerificationProgress {
  candidates: number;
  verified: number;
  omittedByBudget: number;
  failed: number;
  unchecked: number;
}

export interface BudgetTrimmingCounts {
  level0EntriesTrimmed: number;
  level0BytesTrimmed: number;
  intentSignalsTruncated: number;
  intentSignalsDropped: number;
  level1GroupsTrimmed: number;
  level2BodiesTrimmed: number;
}

export interface ProtectedSignalReachability {
  expected: number;
  intact: number;
  truncated: number;
  lost: number;
  latestInLevel0: boolean;
}

export interface ManifestProtectedSignals {
  expectedSignalIds: string[];
  truncatedSignalIds: string[];
  latestProtectedSignalId: string | null;
}

export type MaterializationStage =
  | "precondition"
  | "budget_plan"
  | "protected_reachability"
  | "staging_write"
  | "verify"
  | "publish"
  | "published";

export type Level2ProgressByKind = Partial<
  Record<Level2HeavyItem["kind"], Level2VerificationProgress>
>;

export interface MaterializationObservation {
  stage: MaterializationStage;
  errorCode: DsccErrorCode | "unexpected_error" | null;
  maxTotalBytes: number;
  allowUnresolvedConflicts: boolean;
  level2: Level2VerificationProgress | null;
  level2ByKind: Level2ProgressByKind | null;
  level2OmittedByKind: SparseKindCounts;
  bytesByPart: {
    level0: number;
    intent: number;
    level1: number;
    level2: number;
    manifest: number;
  } | null;
  trimming: BudgetTrimmingCounts | null;
  protectedSignals: ProtectedSignalReachability | null;
  bundleSemanticDigest: Digest | null;
}
