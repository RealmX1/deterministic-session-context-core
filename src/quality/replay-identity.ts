/**
 * 重放身份与多源输入清单（纯函数，零 node:* 依赖）。
 */

import {
  compareCodeUnitStrings,
  sha256CanonicalJsonDigest,
} from "../core/crypto-and-canonical-json.ts";
import {
  DEFAULT_PROJECTION_OPTIONS,
  type Digest,
  type HarnessKind,
  type ProjectionOptions,
  type ResolvedProjectionOptions,
} from "../core/schema.ts";

export type SourceRole =
  | "transcript"
  | "antigravity_native"
  | "antigravity_stdout"
  | "antigravity_stderr"
  | "antigravity_meta"
  | "antigravity_settings"
  | "antigravity_resume_stdout"
  | "antigravity_resume_stderr"
  | "antigravity_resume_meta";

export const SOURCE_ROLES: readonly SourceRole[] = [
  "transcript",
  "antigravity_native",
  "antigravity_stdout",
  "antigravity_stderr",
  "antigravity_meta",
  "antigravity_settings",
  "antigravity_resume_stdout",
  "antigravity_resume_stderr",
  "antigravity_resume_meta",
] as const;

export const SOURCE_ROLE_SET: ReadonlySet<string> = new Set<string>(SOURCE_ROLES);

export interface SourceInputIdentity {
  role: SourceRole;
  ordinal: number;
  byteLength: number;
  byteDigest: Digest;
}

export interface ReplayOptions {
  requestedHarness: HarnessKind | "auto";
  projection: Omit<ResolvedProjectionOptions, "canonicalSourceUri">;
  materialization: { maxTotalBytes: number; allowUnresolvedConflicts: boolean } | null;
}

export function normalizeReplayOptions(
  requestedHarness: HarnessKind | "auto",
  projection?: ProjectionOptions,
  materialization?: ReplayOptions["materialization"],
): ReplayOptions {
  return {
    requestedHarness,
    projection: {
      keepSubstantiveMidTurnInLevel0:
        projection?.keepSubstantiveMidTurnInLevel0 ??
        DEFAULT_PROJECTION_OPTIONS.keepSubstantiveMidTurnInLevel0,
      dropPureAcknowledgementsInCondensed:
        projection?.dropPureAcknowledgementsInCondensed ??
        DEFAULT_PROJECTION_OPTIONS.dropPureAcknowledgementsInCondensed,
      hideProgrammaticInjectionsInCondensed:
        projection?.hideProgrammaticInjectionsInCondensed ??
        DEFAULT_PROJECTION_OPTIONS.hideProgrammaticInjectionsInCondensed,
      level1NarrativeMaxBytes:
        projection?.level1NarrativeMaxBytes ?? DEFAULT_PROJECTION_OPTIONS.level1NarrativeMaxBytes,
      level2ItemMaxBytes:
        projection?.level2ItemMaxBytes ?? DEFAULT_PROJECTION_OPTIONS.level2ItemMaxBytes,
      redactSecrets: projection?.redactSecrets ?? DEFAULT_PROJECTION_OPTIONS.redactSecrets,
    },
    materialization: materialization
      ? {
          maxTotalBytes: materialization.maxTotalBytes,
          allowUnresolvedConflicts: materialization.allowUnresolvedConflicts,
        }
      : null,
  };
}

export function computeOptionsDigest(options: ReplayOptions): Digest {
  return sha256CanonicalJsonDigest(["dscc-replay-options/v1", options]);
}

export function computeSourceSetDigest(sources: readonly SourceInputIdentity[]): Digest {
  const ordered = [...sources].sort((a, b) => {
    const roleCmp = compareCodeUnitStrings(a.role, b.role);
    if (roleCmp !== 0) return roleCmp;
    return a.ordinal - b.ordinal;
  });
  return sha256CanonicalJsonDigest([
    "dscc-source-set/v1",
    ordered.map((s) => [s.role, s.ordinal, s.byteLength, s.byteDigest]),
  ]);
}
