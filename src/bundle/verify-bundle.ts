/**
 * PR-1 v2 分层上下文包完整性校验器与缓存完成标记（.complete.json）验证器（Node 侧模块）。
 * 严拒旧版 v1 空包、假成功包、悬空 Read 引用、摘要漂移与未解决来源冲突。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  canonicalizeJson,
  compareCodeUnitStrings,
  computeChainedRootDigest,
  sha256Digest,
} from "../core/crypto-and-canonical-json.ts";
import { DsccError } from "../core/errors.ts";
import type {
  Level2ProgressByKind,
  Level2VerificationProgress,
} from "../core/materialization-observation.ts";
import { isProtectedSignalReachableInLevel0 } from "../core/protected-intent-signals.ts";
import { utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  Digest,
  HarnessKind,
  StrictIntentEvidenceSignal,
  TranscriptDialect,
} from "../core/schema.ts";
import { assertPublishable } from "../core/verification-guards.ts";
import type { ProgressiveContextBundleManifest } from "./progressive-context-bundle.ts";

export interface VerifyBundleOptions {
  expectedSourceDigest?: Digest;
  expectedParserVersion?: string;
  allowUnresolvedConflicts?: boolean;
}

export interface BundleVerificationReport {
  ok: true;
  schemaVersion: "2.0";
  bundleDir: string;
  harness: HarnessKind;
  dialect: TranscriptDialect;
  parserVersion: string;
  sourceDigest: Digest;
  bundleRootDigest: Digest;
  verifiedLevel2BodyCount: number;
  omittedLevel2ItemCount: number;
  groupCount: number;
  unresolvedConflictCount: number;
}

export type BundleVerificationOutcome =
  | {
      ok: true;
      report: BundleVerificationReport;
      level2: Level2VerificationProgress;
      level2ByKind: Level2ProgressByKind;
    }
  | {
      ok: false;
      error: unknown;
      level2: Level2VerificationProgress | null;
      level2ByKind: Level2ProgressByKind | null;
    };

export interface CompletionMarkerV2 {
  schemaVersion: string;
  parserVersion?: string;
  sourceDigest?: string;
  bundleRootDigest?: string;
  bundleDir?: string;
  verifiedLevel2BodyCount?: number;
}

const PLACEHOLDER_ONLY_RE = /^\s*(?:#[^\n]*\n|\s*-\s*[^\n]*\n|\s*\[encrypted reasoning block\]\s*)*$/i;

function resolveSafeInsideRoot(rootRealPath: string, relativePath: string): string | null {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return null;
  }
  const candidate = path.resolve(rootRealPath, relativePath);
  const rootPrefix = rootRealPath.endsWith(path.sep) ? rootRealPath : rootRealPath + path.sep;
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  if (!fs.existsSync(candidate)) {
    return null;
  }
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(rootPrefix)) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * 计算与宿主机路径、枚举顺序及 staging 名称无关的确定性 bundleRootDigest。
 * 覆盖所有正文文件（按规范码元键序）+ 剥离自身摘要与总字节抖动的规范 manifest 核心元数据。
 */
export function computeBundleRootDigest(input: {
  manifestCore: Omit<
    ProgressiveContextBundleManifest,
    "bundleRootDigest" | "stats"
  > & {
    stats: Omit<ProgressiveContextBundleManifest["stats"], "totalBundleWrittenBytes">;
  };
  condensedContent: string;
  intentJson: string;
  groupFiles: ReadonlyMap<string, string>;
  itemFiles: ReadonlyMap<string, string>;
}): Digest {
  const entries: Array<{ key: string; bytes: string }> = [
    { key: "00-condensed-context.md", bytes: input.condensedContent },
    { key: "01-intent-evidence.json", bytes: input.intentJson },
  ];

  const sortedGroupKeys = [...input.groupFiles.keys()].sort(compareCodeUnitStrings);
  for (const rel of sortedGroupKeys) {
    entries.push({ key: rel, bytes: input.groupFiles.get(rel)! });
  }

  const sortedItemKeys = [...input.itemFiles.keys()].sort(compareCodeUnitStrings);
  for (const rel of sortedItemKeys) {
    entries.push({ key: rel, bytes: input.itemFiles.get(rel)! });
  }

  entries.push({
    key: "manifest-core.canonical.json",
    bytes: canonicalizeJson(input.manifestCore),
  });

  return computeChainedRootDigest(entries);
}

export function extractManifestCoreForRootDigest(
  manifest: ProgressiveContextBundleManifest,
): Omit<ProgressiveContextBundleManifest, "bundleRootDigest" | "stats"> & {
  stats: Omit<ProgressiveContextBundleManifest["stats"], "totalBundleWrittenBytes">;
} {
  const { bundleRootDigest: _ignoredDigest, stats, ...rest } = manifest;
  const { totalBundleWrittenBytes: _ignoredTotalBytes, ...stableStats } = stats;
  return {
    ...rest,
    stats: stableStats,
  };
}

/**
 * 不抛错的分层包强校验入口：保留中断前的 L2 四态验证进度（verified / omittedByBudget / failed / unchecked）。
 */
export function tryVerifyProgressiveContextBundle(
  bundleDir: string,
  options?: VerifyBundleOptions,
): BundleVerificationOutcome {
  let level2: Level2VerificationProgress | null = null;
  let level2ByKind: Level2ProgressByKind | null = null;
  try {
    const resolvedRoot = path.resolve(bundleDir);
    if (!fs.existsSync(resolvedRoot)) {
      throw new DsccError("E_INVALID_MANIFEST", `分层包目录不存在：${resolvedRoot}`, {
        details: { bundleDir: resolvedRoot },
      });
    }
    const rootRealPath = fs.realpathSync(resolvedRoot);
    const manifestPath = path.join(rootRealPath, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new DsccError("E_INVALID_MANIFEST", `找不到 manifest.json：${manifestPath}`, {
        details: { bundleDir: rootRealPath },
      });
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
      throw new DsccError(
        "E_INVALID_MANIFEST",
        `manifest.json JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (typeof parsedRaw !== "object" || parsedRaw === null || Array.isArray(parsedRaw)) {
      throw new DsccError("E_INVALID_MANIFEST", "manifest.json 顶层必须为 JSON 对象");
    }
    const rawObj = parsedRaw as Record<string, unknown>;

    if (rawObj.schemaVersion !== "2.0") {
      throw new DsccError(
        "E_LEGACY_CACHE_REJECTED",
        `拒绝非 v2.0 分层包（观测到 schemaVersion=${String(rawObj.schemaVersion)}），旧版 v1 缓存不可复用`,
        { details: { schemaVersion: rawObj.schemaVersion, bundleDir: rootRealPath } },
      );
    }

    const manifest = rawObj as unknown as ProgressiveContextBundleManifest;

    // 只要 manifest.itemIndex 结构合法，立刻初始化总计与按 kind 的 L2 四态进度，避免后续文件缺失丢失候选全集
    const VALID_L2_KINDS = new Set(["tool_step", "reasoning_block", "narrative_overflow", "source_evidence"]);
    if (
      Array.isArray(manifest.itemIndex) &&
      manifest.itemIndex.every(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          !Array.isArray(e) &&
          typeof e.kind === "string" &&
          VALID_L2_KINDS.has(e.kind),
      )
    ) {
      const candidates = manifest.itemIndex.length;
      const initialOmitted = manifest.itemIndex.filter((e) => e.omittedDueToBundleBudget).length;
      level2 = {
        candidates,
        verified: 0,
        omittedByBudget: initialOmitted,
        failed: 0,
        unchecked: candidates - initialOmitted,
      };
      level2ByKind = {};
      for (const entry of manifest.itemIndex) {
        const k = entry.kind;
        const cur = level2ByKind[k] ?? {
          candidates: 0,
          verified: 0,
          omittedByBudget: 0,
          failed: 0,
          unchecked: 0,
        };
        cur.candidates += 1;
        if (entry.omittedDueToBundleBudget) {
          cur.omittedByBudget += 1;
        } else {
          cur.unchecked += 1;
        }
        level2ByKind[k] = cur;
      }
    }

    if (!manifest.dialect || manifest.dialect === "unknown_dialect") {
      throw new DsccError(
        "E_UNKNOWN_DIALECT",
        `manifest.dialect 为非法或未知方言：${String(manifest.dialect)}`,
        { details: { dialect: manifest.dialect } },
      );
    }

    if (
      options?.expectedParserVersion &&
      manifest.parserVersion !== options.expectedParserVersion
    ) {
      throw new DsccError(
        "E_LEGACY_CACHE_REJECTED",
        `parserVersion 不匹配：期望 ${options.expectedParserVersion}，实际 ${manifest.parserVersion}`,
        {
          details: {
            expectedParserVersion: options.expectedParserVersion,
            actualParserVersion: manifest.parserVersion,
          },
        },
      );
    }

    if (
      options?.expectedSourceDigest &&
      manifest.sourceDigest !== options.expectedSourceDigest
    ) {
      throw new DsccError(
        "E_DIGEST_MISMATCH",
        `sourceDigest 不匹配：期望 ${options.expectedSourceDigest}，实际 ${manifest.sourceDigest}`,
        {
          details: {
            expectedSourceDigest: options.expectedSourceDigest,
            actualSourceDigest: manifest.sourceDigest,
          },
        },
      );
    }

    const unresolvedConflicts = Array.isArray(manifest.unresolvedSourceConflicts)
      ? manifest.unresolvedSourceConflicts.filter((c) => !c.resolved)
      : [];
    if (!options?.allowUnresolvedConflicts && unresolvedConflicts.length > 0) {
      throw new DsccError(
        "E_UNRESOLVED_SOURCE_CONFLICT",
        `存在 ${unresolvedConflicts.length} 项未解决的来源冲突，拒绝通过发布校验`,
        {
          details: {
            unresolvedConflictCount: unresolvedConflicts.length,
            conflictIds: unresolvedConflicts.map((c) => c.conflictId),
          },
        },
      );
    }

    if (
      !manifest.files ||
      typeof manifest.files.condensedContextPath !== "string" ||
      typeof manifest.files.intentEvidencePath !== "string"
    ) {
      throw new DsccError("E_INVALID_MANIFEST", "manifest.files 缺少必需路径字段");
    }

    const condensedPath = resolveSafeInsideRoot(rootRealPath, manifest.files.condensedContextPath);
    if (!condensedPath) {
      throw new DsccError(
        "E_DANGLING_REFERENCE",
        `无法安全定位或读取 condensedContextPath：${manifest.files.condensedContextPath}`,
      );
    }
    const condensedContent = fs.readFileSync(condensedPath, "utf8");
    if (utf8ByteLength(condensedContent) <= 0) {
      throw new DsccError("E_INVALID_MANIFEST", "00-condensed-context.md 内容为空");
    }

    const intentPath = resolveSafeInsideRoot(rootRealPath, manifest.files.intentEvidencePath);
    if (!intentPath) {
      throw new DsccError(
        "E_DANGLING_REFERENCE",
        `无法安全定位或读取 intentEvidencePath：${manifest.files.intentEvidencePath}`,
      );
    }
    const intentJson = fs.readFileSync(intentPath, "utf8");
    let parsedIntent: unknown;
    try {
      parsedIntent = JSON.parse(intentJson);
    } catch (err) {
      throw new DsccError(
        "E_INVALID_MANIFEST",
        `01-intent-evidence.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (!Array.isArray(manifest.groupIndex) || !Array.isArray(manifest.itemIndex) || !level2 || !level2ByKind) {
      throw new DsccError("E_INVALID_MANIFEST", "manifest 缺少 groupIndex 或 itemIndex 数组");
    }

    const markItemFailed = (kind: ProgressiveContextBundleManifest["itemIndex"][number]["kind"], wasOmitted: boolean): void => {
      if (wasOmitted) {
        level2!.omittedByBudget -= 1;
      } else {
        level2!.unchecked -= 1;
      }
      level2!.failed += 1;
      const kb = level2ByKind![kind];
      if (kb) {
        if (wasOmitted) kb.omittedByBudget -= 1;
        else kb.unchecked -= 1;
        kb.failed += 1;
      }
    };

    const markItemVerified = (kind: ProgressiveContextBundleManifest["itemIndex"][number]["kind"]): void => {
      level2!.unchecked -= 1;
      level2!.verified += 1;
      const kb = level2ByKind![kind];
      if (kb) {
        kb.unchecked -= 1;
        kb.verified += 1;
      }
    };

    const itemFiles = new Map<string, string>();
    const verifiedItemRelPaths = new Set<string>();
    let verifiedBodies = 0;

    for (const entry of manifest.itemIndex) {
      if (entry.omittedDueToBundleBudget) {
        if (entry.filePath !== null) {
          markItemFailed(entry.kind, true);
          throw new DsccError(
            "E_INVALID_MANIFEST",
            `已省略 L2 条目 ${entry.itemId} 的 filePath 必须为 null，实际为 ${String(entry.filePath)}`,
          );
        }
        continue;
      }

      if (!entry.filePath || !entry.filePath.startsWith("items/")) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_DANGLING_REFERENCE",
          `L2 条目 ${entry.itemId} 的 filePath 非法或缺失：${String(entry.filePath)}`,
        );
      }
      const itemAbsPath = resolveSafeInsideRoot(rootRealPath, entry.filePath);
      if (!itemAbsPath) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_DANGLING_REFERENCE",
          `L2 条目 ${entry.itemId} 指向的文件不存在或越界：${entry.filePath}`,
        );
      }
      let bodyText: string;
      try {
        bodyText = fs.readFileSync(itemAbsPath, "utf8");
      } catch (readErr) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_DANGLING_REFERENCE",
          `L2 条目 ${entry.itemId} 读取失败（${entry.filePath}）：${readErr instanceof Error ? readErr.message : String(readErr)}`,
          { cause: readErr },
        );
      }
      const bodyBytes = utf8ByteLength(bodyText);
      if (bodyBytes <= 0) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_NO_MATERIALIZED_L2",
          `L2 条目 ${entry.itemId} 文件字节数为 0：${entry.filePath}`,
        );
      }
      if (!entry.evidenceBearing || PLACEHOLDER_ONLY_RE.test(bodyText)) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_NO_MATERIALIZED_L2",
          `L2 条目 ${entry.itemId} 不具备真实证据正文（禁止以加密占位符或空模板充数）`,
          { details: { itemId: entry.itemId, evidenceBearing: entry.evidenceBearing } },
        );
      }
      const actualDigest = sha256Digest(bodyText);
      if (actualDigest !== entry.contentDigest) {
        markItemFailed(entry.kind, false);
        throw new DsccError(
          "E_DIGEST_MISMATCH",
          `L2 条目 ${entry.itemId} 内容摘要不一致：manifest=${entry.contentDigest}，磁盘=${actualDigest}`,
          { details: { itemId: entry.itemId, expected: entry.contentDigest, actual: actualDigest } },
        );
      }

      itemFiles.set(entry.filePath, bodyText);
      verifiedItemRelPaths.add(entry.filePath);
      verifiedBodies += 1;
      markItemVerified(entry.kind);
    }

    const groupFiles = new Map<string, string>();
    const readItemRefRe = /Read\("(items\/[^"]+)"\)/g;
    for (const grp of manifest.groupIndex) {
      if (!grp.filePath || !grp.filePath.startsWith("groups/")) {
        throw new DsccError(
          "E_DANGLING_REFERENCE",
          `过程组 ${grp.groupId} 的 filePath 非法：${String(grp.filePath)}`,
        );
      }
      const grpAbsPath = resolveSafeInsideRoot(rootRealPath, grp.filePath);
      if (!grpAbsPath) {
        throw new DsccError(
          "E_DANGLING_REFERENCE",
          `过程组 ${grp.groupId} 文件缺失或越界：${grp.filePath}`,
        );
      }
      const grpMd = fs.readFileSync(grpAbsPath, "utf8");
      groupFiles.set(grp.filePath, grpMd);

      readItemRefRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = readItemRefRe.exec(grpMd)) !== null) {
        const refRel = match[1]!;
        if (!verifiedItemRelPaths.has(refRel)) {
          throw new DsccError(
            "E_DANGLING_REFERENCE",
            `过程组 ${grp.filePath} 包含悬空 L2 引用 Read("${refRel}")`,
            { details: { groupFile: grp.filePath, referencedItem: refRel } },
          );
        }
      }
    }

    // 复核受保护信号落盘可达性（旧版无 protectedSignals 字段的 v2.0 包兼容跳过）
    if (manifest.protectedSignals) {
      const intentObj =
        typeof parsedIntent === "object" && parsedIntent !== null && !Array.isArray(parsedIntent)
          ? (parsedIntent as { signals?: unknown })
          : null;
      const rawSignals = Array.isArray(intentObj?.signals)
        ? (intentObj.signals as StrictIntentEvidenceSignal[])
        : [];
      const signalById = new Map<string, StrictIntentEvidenceSignal>();
      for (const sig of rawSignals) {
        if (sig && typeof sig.signalId === "string") {
          signalById.set(sig.signalId, sig);
        }
      }

      const missingIds = manifest.protectedSignals.expectedSignalIds.filter(
        (id) => !signalById.has(id),
      );
      if (missingIds.length > 0) {
        throw new DsccError(
          "E_PROTECTED_EVENT_LOST",
          `落盘 01-intent-evidence.json 丢失 ${missingIds.length} 条受保护人类信号`,
          { details: { missingSignalIds: missingIds } },
        );
      }

      const latestId = manifest.protectedSignals.latestProtectedSignalId;
      if (latestId !== null) {
        const latestSig = signalById.get(latestId);
        if (!latestSig || !isProtectedSignalReachableInLevel0(latestSig, condensedContent)) {
          throw new DsccError(
            "E_PROTECTED_EVENT_LOST",
            `落盘 00-condensed-context.md 未能保留最新受保护人类信号 (${latestId})`,
            { details: { latestProtectedSignalId: latestId } },
          );
        }
      }
    }

    assertPublishable(
      manifest.stats?.rawTotalBytes ?? 0,
      manifest.stats?.rawLineCount ?? 0,
      manifest.stats?.semanticRecordCount ?? 0,
      {
        level2ItemCount: manifest.stats?.level2ItemCount ?? 0,
        omittedLevel2ItemCount: manifest.stats?.omittedLevel2ItemCount ?? 0,
      },
      manifest.itemIndex.length,
      verifiedBodies,
    );

    if (manifest.verifiedLevel2BodyCount !== verifiedBodies) {
      throw new DsccError(
        "E_BODY_COUNT_MISMATCH",
        `manifest.verifiedLevel2BodyCount (${manifest.verifiedLevel2BodyCount}) 与实测已验证 L2 数量 (${verifiedBodies}) 不一致`,
      );
    }

    const recomputedRoot = computeBundleRootDigest({
      manifestCore: extractManifestCoreForRootDigest(manifest),
      condensedContent,
      intentJson,
      groupFiles,
      itemFiles,
    });
    if (recomputedRoot !== manifest.bundleRootDigest) {
      throw new DsccError(
        "E_DIGEST_MISMATCH",
        `bundleRootDigest 校验失败：manifest=${manifest.bundleRootDigest}，重算=${recomputedRoot}`,
        { details: { expected: manifest.bundleRootDigest, actual: recomputedRoot } },
      );
    }

    return {
      ok: true,
      report: {
        ok: true,
        schemaVersion: "2.0",
        bundleDir: rootRealPath,
        harness: manifest.harness,
        dialect: manifest.dialect,
        parserVersion: manifest.parserVersion,
        sourceDigest: manifest.sourceDigest,
        bundleRootDigest: manifest.bundleRootDigest,
        verifiedLevel2BodyCount: verifiedBodies,
        omittedLevel2ItemCount: manifest.stats.omittedLevel2ItemCount,
        groupCount: manifest.groupIndex.length,
        unresolvedConflictCount: unresolvedConflicts.length,
      },
      level2,
      level2ByKind,
    };
  } catch (err) {
    return {
      ok: false,
      error: err,
      level2,
      level2ByKind,
    };
  }
}

/**
 * 强校验已落盘的分层上下文包（v2.0）：
 * - 拒绝旧版 v1（含历史 235 个空包）→ E_LEGACY_CACHE_REJECTED (exit 4)；
 * - 拒绝未知协议 → E_UNKNOWN_DIALECT (exit 3)；
 * - 拒绝未解决双源冲突 → E_UNRESOLVED_SOURCE_CONFLICT (exit 5)；
 * - 逐文件验证磁盘存在、非空、SHA-256 摘要、evidenceBearing、无悬空 Read 指针、受保护信号可达性；
 * - 执行 assertPublishable 与 bundleRootDigest 完整性校验。
 */
export function verifyProgressiveContextBundle(
  bundleDir: string,
  options?: VerifyBundleOptions,
): BundleVerificationReport {
  const outcome = tryVerifyProgressiveContextBundle(bundleDir, options);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.report;
}

/**
 * 校验外部调用方缓存标记（如 .complete.json）：
 * 拒绝任何旧版 v1 marker，并重新校验 schemaVersion、sourceDigest、parserVersion 与 bundleRootDigest。
 */
export function verifyCompletionMarker(
  marker: unknown,
  bundleDir: string,
  options?: VerifyBundleOptions,
): BundleVerificationReport {
  if (typeof marker !== "object" || marker === null || Array.isArray(marker)) {
    throw new DsccError("E_LEGACY_CACHE_REJECTED", "缓存完成标记格式非法（非 JSON 对象）");
  }
  const m = marker as CompletionMarkerV2;
  if (m.schemaVersion !== "2.0") {
    throw new DsccError(
      "E_LEGACY_CACHE_REJECTED",
      `拒绝旧版缓存完成标记（schemaVersion=${String(m.schemaVersion)}），必须重建 v2.0 bundle`,
      { details: { markerSchemaVersion: m.schemaVersion } },
    );
  }
  if (!m.sourceDigest || !m.bundleRootDigest || !m.parserVersion) {
    throw new DsccError(
      "E_LEGACY_CACHE_REJECTED",
      "缓存完成标记缺少必需字段（sourceDigest / bundleRootDigest / parserVersion）",
    );
  }

  const report = verifyProgressiveContextBundle(bundleDir, {
    expectedSourceDigest: options?.expectedSourceDigest ?? (m.sourceDigest as Digest),
    expectedParserVersion: options?.expectedParserVersion ?? m.parserVersion,
    allowUnresolvedConflicts: options?.allowUnresolvedConflicts,
  });

  if (report.sourceDigest !== m.sourceDigest) {
    throw new DsccError(
      "E_DIGEST_MISMATCH",
      `缓存标记 sourceDigest (${m.sourceDigest}) 与 bundle (${report.sourceDigest}) 不一致`,
    );
  }
  if (report.parserVersion !== m.parserVersion) {
    throw new DsccError(
      "E_LEGACY_CACHE_REJECTED",
      `缓存标记 parserVersion (${m.parserVersion}) 与 bundle (${report.parserVersion}) 不一致`,
    );
  }
  if (report.bundleRootDigest !== m.bundleRootDigest) {
    throw new DsccError(
      "E_DIGEST_MISMATCH",
      `缓存标记 bundleRootDigest (${m.bundleRootDigest}) 与实测 (${report.bundleRootDigest}) 不一致`,
    );
  }
  return report;
}
