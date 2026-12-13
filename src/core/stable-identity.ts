/**
 * PR-0 三层内容寻址稳定身份（FindingId / OccurrenceId / RevisionId）与冲突登记表。
 * 脱离报告序号、宿主机绝对路径、匿名化规则与输入枚举顺序（零 node:* 依赖）。
 */

import {
  canonicalizeJson,
  compareCodeUnitStrings,
  sha256CanonicalJsonDigest,
  sha256CanonicalJsonHex,
} from "./crypto-and-canonical-json.ts";
import { DsccError } from "./errors.ts";
import type { Digest } from "./schema.ts";

export type FindingId = `finding:${string}`;
export type OccurrenceId = `occurrence:${string}`;
export type RevisionId = `revision:${string}`;

export type FindingStance = "supports" | "refutes" | "inconclusive";

export interface CanonicalAnchor {
  /** 必须为仓库相对路径（POSIX 斜杠，禁止绝对路径或父目录越界）。 */
  repoRelPath: string;
  symbol?: string | null;
  hunkFingerprint?: string | null;
}

export interface NormalizedCanonicalAnchor {
  repoRelPath: string;
  symbol: string | null;
  hunkFingerprint: string | null;
}

export interface FindingIdentityInput {
  repoId: string;
  taskId: string;
  originScope: string;
  defectClass: string;
  canonicalAnchor: CanonicalAnchor;
  claimFingerprint: string;
}

export interface OccurrenceSourceSpan {
  startLine: number;
  endLine: number;
  startByteOffset?: number;
  endByteOffset?: number;
}

export interface OccurrenceIdentityInput {
  findingId: FindingId;
  roundId: string;
  seatOpaqueId: string;
  sourceDigest: Digest;
  sourceSpan: OccurrenceSourceSpan | string;
}

export interface RevisionIdentityInput {
  findingId: FindingId;
  canonicalClaim: string;
  evidenceDigests: readonly Digest[];
  reviewedTreeSha: string;
}

export interface FindingOccurrenceRecord extends OccurrenceIdentityInput {
  occurrenceId: OccurrenceId;
  stance: FindingStance;
  reviewedTreeSha: string;
  evidenceDigests: readonly Digest[];
  rationale?: string | null;
}

export interface FindingCandidateLink {
  findingIdA: FindingId;
  findingIdB: FindingId;
  reason: string;
  recordedAtIso: string | null;
}

export interface FindingRegistryEntry {
  findingId: FindingId;
  input: {
    repoId: string;
    taskId: string;
    originScope: string;
    defectClass: string;
    canonicalAnchor: NormalizedCanonicalAnchor;
    claimFingerprint: string;
  };
  canonicalPreimage: string;
  supersedes: FindingId[];
  aliases: FindingId[];
  occurrences: FindingOccurrenceRecord[];
  revisions: Array<{
    revisionId: RevisionId;
    canonicalClaim: string;
    evidenceDigests: Digest[];
    reviewedTreeSha: string;
  }>;
}

export interface FindingDisagreementSummary {
  findingId: FindingId;
  reviewedTreeSha: string;
  supportingOccurrenceIds: OccurrenceId[];
  refutingOccurrenceIds: OccurrenceId[];
  inconclusiveOccurrenceIds: OccurrenceId[];
  stances: FindingStance[];
  occurrences: FindingOccurrenceRecord[];
}

function requireNonEmptyField(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      `稳定身份字段 ${fieldName} 不能为空`,
      { details: { fieldName } },
    );
  }
  return trimmed;
}

/** 校验并规范化仓库相对路径，防止绝对路径或路径分隔符差异引发身份漂移。 */
export function normalizeCanonicalAnchor(anchor: CanonicalAnchor): NormalizedCanonicalAnchor {
  const raw = requireNonEmptyField(anchor.repoRelPath, "canonicalAnchor.repoRelPath");
  if (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(raw) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
  ) {
    throw new DsccError(
      "E_FINDING_DRIFT",
      `canonicalAnchor.repoRelPath 必须为仓库相对路径，禁止宿主机绝对路径：${raw}`,
      { details: { repoRelPath: raw } },
    );
  }
  const normalized = raw
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/{2,}/g, "/");
  const segments = normalized.split("/");
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new DsccError(
      "E_FINDING_DRIFT",
      `canonicalAnchor.repoRelPath 包含非法或越界路径段：${raw}`,
      { details: { repoRelPath: raw } },
    );
  }
  return {
    repoRelPath: normalized,
    symbol: anchor.symbol?.trim() ? anchor.symbol.trim() : null,
    hunkFingerprint: anchor.hunkFingerprint?.trim() ? anchor.hunkFingerprint.trim() : null,
  };
}

function normalizeSourceSpan(span: OccurrenceSourceSpan | string): OccurrenceSourceSpan | string {
  if (typeof span === "string") {
    return requireNonEmptyField(span, "sourceSpan");
  }
  const out: OccurrenceSourceSpan = {
    startLine: span.startLine,
    endLine: span.endLine,
  };
  if (span.startByteOffset !== undefined) {
    out.startByteOffset = span.startByteOffset;
  }
  if (span.endByteOffset !== undefined) {
    out.endByteOffset = span.endByteOffset;
  }
  return out;
}

function sortUniqueDigests(digests: readonly Digest[]): Digest[] {
  return [...new Set(digests)].sort(compareCodeUnitStrings);
}

/** 从初次登记的结构化缺陷陈述计算确定性 claimFingerprint（不依赖序号或匿名化文本）。 */
export function computeClaimFingerprint(
  structuredClaim: string | Record<string, unknown>,
): Digest {
  if (typeof structuredClaim === "string") {
    const normalized = structuredClaim.replace(/\r\n/g, "\n").trim();
    return sha256CanonicalJsonDigest(["claim/v2", normalized]);
  }
  return sha256CanonicalJsonDigest(["claim/v2", structuredClaim]);
}

function buildFindingPreimageTuple(input: FindingIdentityInput): [
  "finding/v2",
  string,
  string,
  string,
  string,
  NormalizedCanonicalAnchor,
  string,
] {
  return [
    "finding/v2",
    requireNonEmptyField(input.repoId, "repoId"),
    requireNonEmptyField(input.taskId, "taskId"),
    requireNonEmptyField(input.originScope, "originScope"),
    requireNonEmptyField(input.defectClass, "defectClass"),
    normalizeCanonicalAnchor(input.canonicalAnchor),
    requireNonEmptyField(input.claimFingerprint, "claimFingerprint"),
  ];
}

export function computeFindingId(input: FindingIdentityInput): FindingId {
  const tuple = buildFindingPreimageTuple(input);
  return `finding:${sha256CanonicalJsonHex(tuple)}`;
}

export function computeOccurrenceId(input: OccurrenceIdentityInput): OccurrenceId {
  const tuple = [
    "occurrence/v2",
    requireNonEmptyField(input.findingId, "findingId"),
    requireNonEmptyField(input.roundId, "roundId"),
    requireNonEmptyField(input.seatOpaqueId, "seatOpaqueId"),
    requireNonEmptyField(input.sourceDigest, "sourceDigest"),
    normalizeSourceSpan(input.sourceSpan),
  ] as const;
  return `occurrence:${sha256CanonicalJsonHex(tuple)}`;
}

export function computeRevisionId(input: RevisionIdentityInput): RevisionId {
  const tuple = [
    "revision/v2",
    requireNonEmptyField(input.findingId, "findingId"),
    requireNonEmptyField(input.canonicalClaim, "canonicalClaim"),
    sortUniqueDigests(input.evidenceDigests),
    requireNonEmptyField(input.reviewedTreeSha, "reviewedTreeSha"),
  ] as const;
  return `revision:${sha256CanonicalJsonHex(tuple)}`;
}

export function assertFindingIdStable(
  expectedFindingId: FindingId,
  actualInput: FindingIdentityInput,
): void {
  const actual = computeFindingId(actualInput);
  if (actual !== expectedFindingId) {
    throw new DsccError(
      "E_FINDING_DRIFT",
      `Finding 身份发生漂移：期望 ${expectedFindingId}，实算 ${actual}`,
      { details: { expectedFindingId, actualFindingId: actual } },
    );
  }
}

/**
 * 确定性 Finding / Occurrence / Revision 登记表：
 * - 校验原像一致性，防止 ID 碰撞与跨语义非法复用（抛 E_FINDING_ID_COLLISION）；
 * - 保留多 seat 独立 occurrence 与对立立场，严禁静默合并或吞掉分歧；
 * - 对不确定的语义等价仅记录 candidateLinks，不合并 findingId。
 */
export class FindingIdentityRegistry {
  readonly #entriesById = new Map<FindingId, FindingRegistryEntry>();
  readonly #aliasToCanonicalId = new Map<FindingId, FindingId>();
  readonly #candidateLinks: FindingCandidateLink[] = [];

  registerFinding(
    input: FindingIdentityInput,
    options?: {
      explicitFindingId?: FindingId;
      supersedes?: readonly FindingId[];
      aliases?: readonly FindingId[];
    },
  ): FindingRegistryEntry {
    const tuple = buildFindingPreimageTuple(input);
    const canonicalPreimage = canonicalizeJson(tuple);
    const computedId = `finding:${sha256CanonicalJsonHex(tuple)}` as FindingId;

    if (options?.explicitFindingId && options.explicitFindingId !== computedId) {
      throw new DsccError(
        "E_FINDING_ID_COLLISION",
        `显式传入的 findingId (${options.explicitFindingId}) 与规范内容寻址结果 (${computedId}) 不一致，禁止非法复用原 ID`,
        {
          details: {
            explicitFindingId: options.explicitFindingId,
            computedFindingId: computedId,
          },
        },
      );
    }

    const existing = this.#entriesById.get(computedId);
    if (existing) {
      if (existing.canonicalPreimage !== canonicalPreimage) {
        throw new DsccError(
          "E_FINDING_ID_COLLISION",
          `检测到 findingId (${computedId}) 哈希冲突或语义原像不一致`,
          { details: { findingId: computedId } },
        );
      }
      for (const sup of options?.supersedes ?? []) {
        if (sup !== computedId && !existing.supersedes.includes(sup)) {
          existing.supersedes.push(sup);
          this.#aliasToCanonicalId.set(sup, computedId);
        }
      }
      for (const alias of options?.aliases ?? []) {
        if (alias !== computedId && !existing.aliases.includes(alias)) {
          existing.aliases.push(alias);
          this.#aliasToCanonicalId.set(alias, computedId);
        }
      }
      return existing;
    }

    const supersedes = [...new Set((options?.supersedes ?? []).filter((id) => id !== computedId))];
    const aliases = [...new Set((options?.aliases ?? []).filter((id) => id !== computedId))];
    const entry: FindingRegistryEntry = {
      findingId: computedId,
      input: {
        repoId: tuple[1],
        taskId: tuple[2],
        originScope: tuple[3],
        defectClass: tuple[4],
        canonicalAnchor: tuple[5],
        claimFingerprint: tuple[6],
      },
      canonicalPreimage,
      supersedes,
      aliases,
      occurrences: [],
      revisions: [],
    };
    this.#entriesById.set(computedId, entry);
    for (const id of [...supersedes, ...aliases]) {
      this.#aliasToCanonicalId.set(id, computedId);
    }
    return entry;
  }

  resolveFindingId(idOrAlias: FindingId): FindingId | null {
    if (this.#entriesById.has(idOrAlias)) {
      return idOrAlias;
    }
    const mapped = this.#aliasToCanonicalId.get(idOrAlias);
    return mapped ?? null;
  }

  getFinding(findingId: FindingId): FindingRegistryEntry | null {
    return this.#entriesById.get(findingId) ?? null;
  }

  listFindings(): FindingRegistryEntry[] {
    return [...this.#entriesById.values()].sort((a, b) =>
      compareCodeUnitStrings(a.findingId, b.findingId),
    );
  }

  registerOccurrence(input: {
    findingId: FindingId;
    roundId: string;
    seatOpaqueId: string;
    sourceDigest: Digest;
    sourceSpan: OccurrenceSourceSpan | string;
    stance: FindingStance;
    reviewedTreeSha: string;
    evidenceDigests: readonly Digest[];
    rationale?: string | null;
  }): FindingOccurrenceRecord {
    const entry = this.#entriesById.get(input.findingId);
    if (!entry) {
      throw new DsccError(
        "E_FINDING_ID_COLLISION",
        `登记 occurrence 前必须先登记对应的 findingId：${input.findingId}`,
        { details: { findingId: input.findingId } },
      );
    }
    const occurrenceId = computeOccurrenceId(input);
    const normalizedRecord: FindingOccurrenceRecord = {
      findingId: input.findingId,
      roundId: requireNonEmptyField(input.roundId, "roundId"),
      seatOpaqueId: requireNonEmptyField(input.seatOpaqueId, "seatOpaqueId"),
      sourceDigest: input.sourceDigest,
      sourceSpan: normalizeSourceSpan(input.sourceSpan),
      occurrenceId,
      stance: input.stance,
      reviewedTreeSha: requireNonEmptyField(input.reviewedTreeSha, "reviewedTreeSha"),
      evidenceDigests: sortUniqueDigests(input.evidenceDigests),
      rationale: input.rationale ?? null,
    };

    const existing = entry.occurrences.find((occ) => occ.occurrenceId === occurrenceId);
    if (existing) {
      if (canonicalizeJson(existing) !== canonicalizeJson(normalizedRecord)) {
        throw new DsccError(
          "E_FINDING_ID_COLLISION",
          `检测到 occurrenceId (${occurrenceId}) 被不同内容冲突复用`,
          { details: { findingId: input.findingId, occurrenceId } },
        );
      }
      return existing;
    }

    entry.occurrences.push(normalizedRecord);
    entry.occurrences.sort((a, b) => compareCodeUnitStrings(a.occurrenceId, b.occurrenceId));
    return normalizedRecord;
  }

  registerRevision(input: RevisionIdentityInput): RevisionId {
    const entry = this.#entriesById.get(input.findingId);
    if (!entry) {
      throw new DsccError(
        "E_FINDING_ID_COLLISION",
        `登记 revision 前必须先登记对应的 findingId：${input.findingId}`,
        { details: { findingId: input.findingId } },
      );
    }
    const revisionId = computeRevisionId(input);
    if (!entry.revisions.some((r) => r.revisionId === revisionId)) {
      entry.revisions.push({
        revisionId,
        canonicalClaim: requireNonEmptyField(input.canonicalClaim, "canonicalClaim"),
        evidenceDigests: sortUniqueDigests(input.evidenceDigests),
        reviewedTreeSha: requireNonEmptyField(input.reviewedTreeSha, "reviewedTreeSha"),
      });
      entry.revisions.sort((a, b) => compareCodeUnitStrings(a.revisionId, b.revisionId));
    }
    return revisionId;
  }

  /** 当两项缺陷是否语义等价存疑时，仅记录候选关联而禁止自动合并 Finding ID。 */
  recordCandidateLink(
    findingIdA: FindingId,
    findingIdB: FindingId,
    reason: string,
    recordedAtIso: string | null = null,
  ): FindingCandidateLink {
    if (findingIdA === findingIdB) {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        "recordCandidateLink 要求两个不同的 findingId",
      );
    }
    const [first, second] =
      compareCodeUnitStrings(findingIdA, findingIdB) <= 0
        ? [findingIdA, findingIdB]
        : [findingIdB, findingIdA];
    const existing = this.#candidateLinks.find(
      (link) => link.findingIdA === first && link.findingIdB === second,
    );
    if (existing) {
      return existing;
    }
    const link: FindingCandidateLink = {
      findingIdA: first,
      findingIdB: second,
      reason: requireNonEmptyField(reason, "reason"),
      recordedAtIso,
    };
    this.#candidateLinks.push(link);
    return link;
  }

  listCandidateLinks(): readonly FindingCandidateLink[] {
    return this.#candidateLinks;
  }

  /** 按 (findingId, reviewedTreeSha) 列出所有存在对立立场（supports vs refutes）的开放分歧。 */
  listOpenDisagreements(reviewedTreeSha?: string): FindingDisagreementSummary[] {
    const summaries: FindingDisagreementSummary[] = [];
    for (const entry of this.listFindings()) {
      const byTree = new Map<string, FindingOccurrenceRecord[]>();
      for (const occ of entry.occurrences) {
        if (reviewedTreeSha && occ.reviewedTreeSha !== reviewedTreeSha) {
          continue;
        }
        const bucket = byTree.get(occ.reviewedTreeSha);
        if (bucket) {
          bucket.push(occ);
        } else {
          byTree.set(occ.reviewedTreeSha, [occ]);
        }
      }
      const treeKeys = [...byTree.keys()].sort(compareCodeUnitStrings);
      for (const treeSha of treeKeys) {
        const occs = byTree.get(treeSha)!;
        const supporting = occs.filter((o) => o.stance === "supports").map((o) => o.occurrenceId);
        const refuting = occs.filter((o) => o.stance === "refutes").map((o) => o.occurrenceId);
        const inconclusive = occs
          .filter((o) => o.stance === "inconclusive")
          .map((o) => o.occurrenceId);
        if (supporting.length > 0 && refuting.length > 0) {
          const stances: FindingStance[] = ["supports", "refutes"];
          if (inconclusive.length > 0) {
            stances.push("inconclusive");
          }
          summaries.push({
            findingId: entry.findingId,
            reviewedTreeSha: treeSha,
            supportingOccurrenceIds: supporting,
            refutingOccurrenceIds: refuting,
            inconclusiveOccurrenceIds: inconclusive,
            stances,
            occurrences: occs,
          });
        }
      }
    }
    return summaries;
  }

  /** 断言某个 finding 在指定树上完整保留了多方对立证言；若被合并或删减则抛 E_DISAGREEMENT_LOST。 */
  assertDisagreementPreserved(
    findingId: FindingId,
    reviewedTreeSha: string,
    requiredMinOccurrences = 2,
  ): FindingDisagreementSummary {
    const match = this.listOpenDisagreements(reviewedTreeSha).find(
      (d) => d.findingId === findingId,
    );
    if (!match || match.occurrences.length < requiredMinOccurrences) {
      throw new DsccError(
        "E_DISAGREEMENT_LOST",
        `Finding ${findingId} 在树 ${reviewedTreeSha} 上丢失了对立证言或未保留足够独立 occurrence`,
        {
          details: {
            findingId,
            reviewedTreeSha,
            requiredMinOccurrences,
            observedOccurrences: match?.occurrences.length ?? 0,
          },
        },
      );
    }
    return match;
  }
}
