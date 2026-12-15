/**
 * 人机同构 3 级分层上下文包落盘与只读下探（Node 侧模块）。
 *
 * 目录布局：
 *   <bundleRoot>/
 *   ├── manifest.json
 *   ├── 00-condensed-context.md        (Level 0：主干一等公民 + 过程组指针行)
 *   ├── 01-intent-evidence.json        (Projection 3：严格用户意图证据流)
 *   ├── groups/ag-NNN.md               (Level 1：完整过渡句/折叠分析段落 + 工具/推理骨架)
 *   └── items/item-NNN.txt             (Level 2：工具调用入参/输出、推理原文、超 4 KiB 溢出)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  fitStrictIntentWithinBudget,
  renderCondensedMarkdownWithinBudget,
} from "../core/budgeted-projections.ts";
import {
  sha256CanonicalJsonDigest,
  sha256Digest,
} from "../core/crypto-and-canonical-json.ts";
import { DsccError, isDsccError } from "../core/errors.ts";
import type {
  BudgetTrimmingCounts,
  Level2ProgressByKind,
  Level2VerificationProgress,
  ManifestProtectedSignals,
  MaterializationObservation,
  MaterializationStage,
  ProtectedSignalReachability,
  SparseKindCounts,
} from "../core/materialization-observation.ts";
import {
  isProtectedSignalReachableInLevel0,
  selectProtectedIntentSignals,
} from "../core/protected-intent-signals.ts";
import { redactSecrets, utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  AdapterDiagnostic,
  Digest,
  HarnessKind,
  Level2HeavyItem,
  SessionExtractionTrace,
  SourceConflictRecord,
  StrictIntentEvidenceSignal,
  TranscriptDialect,
} from "../core/schema.ts";
import {
  computeTraceSemanticDigest,
  renderActivityGroupLevel1Markdown,
  truncateUtf8ByBytes,
  type OmittedLevel2ItemRange,
} from "../core/timeline-and-projections.ts";
import {
  computeBundleRootDigest,
  extractManifestCoreForRootDigest,
  tryVerifyProgressiveContextBundle,
} from "./verify-bundle.ts";

export const DEFAULT_BUNDLE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const ZERO_DIGEST: Digest = `sha256:${"0".repeat(64)}`;

export interface BundleGroupManifestEntry {
  groupId: string;
  filePath: string;
  turnNumber: number;
  startLine: number;
  endLine: number;
  narrativeCount: number;
  substantiveFoldedCount: number;
  skeletonCount: number;
  rawBytes: number;
  summaryLine: string;
}

export interface BundleItemManifestEntry {
  itemId: string;
  groupId: string;
  filePath: string | null;
  kind: Level2HeavyItem["kind"];
  title: string;
  startLine: number;
  endLine: number;
  startByteOffset: number;
  endByteOffset: number;
  byteLength: number;
  truncated: boolean;
  evidenceBearing: boolean;
  contentDigest: Digest;
  omittedDueToBundleBudget: boolean;
}

export interface ProgressiveContextBundleManifest {
  schemaVersion: "2.0";
  parserVersion: string;
  generatedAtIso: string;
  harness: HarnessKind;
  dialect: TranscriptDialect;
  sourceDigest: Digest;
  bundleRootDigest: Digest;
  verifiedLevel2BodyCount: number;
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  modelId: string | null;
  sourceFile: string;
  asOfTimestampIso: string | null;
  completeness: "complete" | "partial_with_known_structural_gaps";
  knownStructuralGaps: string[];
  diagnostics: AdapterDiagnostic[];
  unresolvedSourceConflicts: SourceConflictRecord[];
  options: SessionExtractionTrace["options"];
  files: {
    condensedContextPath: string;
    intentEvidencePath: string;
    groupsDirectory: string;
    itemsDirectory: string;
  };
  stats: SessionExtractionTrace["condensed"]["stats"] & {
    totalBundleWrittenBytes: number;
    omittedLevel2ItemCount: number;
  };
  budgetTrimming?: BudgetTrimmingCounts;
  protectedSignals?: ManifestProtectedSignals;
  groupIndex: BundleGroupManifestEntry[];
  itemIndex: BundleItemManifestEntry[];
}

export interface MaterializeBundleOptions {
  maxTotalBytes?: number;
  generatedAtIso?: string;
  allowUnresolvedConflicts?: boolean;
}

export type MaterializationOutcome =
  | {
      ok: true;
      manifest: ProgressiveContextBundleManifest;
      observation: MaterializationObservation;
    }
  | {
      ok: false;
      error: unknown;
      observation: MaterializationObservation;
    };

function isExistingControlledBundleRoot(resolvedOut: string): boolean {
  const manifestPath = path.join(resolvedOut, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const files = parsed.files as Record<string, unknown> | undefined;
    return (
      (parsed.schemaVersion === "1.0" || parsed.schemaVersion === "2.0") &&
      typeof files === "object" &&
      files !== null &&
      files.condensedContextPath === "00-condensed-context.md" &&
      files.groupsDirectory === "groups" &&
      files.itemsDirectory === "items"
    );
  } catch {
    return false;
  }
}

function directoryHasAnyEntries(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) {
    return false;
  }
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function clampBodyPrefixToBytes(body: string, maxBytes: number, label: string): string {
  if (utf8ByteLength(body) <= maxBytes) {
    return body;
  }
  const notice = `\n\n...[TRUNCATED: ${label} 超出整包预算上限，已按 ${maxBytes} bytes 截断保留前缀]...\n`;
  const noticeBytes = utf8ByteLength(notice);
  if (maxBytes <= noticeBytes + 8) {
    return truncateUtf8ByBytes(body, maxBytes);
  }
  return truncateUtf8ByBytes(body, maxBytes - noticeBytes) + notice;
}

function renderTrimmedGroupSummary(
  group: SessionExtractionTrace["condensed"]["activityGroups"][number],
  maxBytes: number,
): string {
  const full = redactSecrets(
    `# 过程组 \`${group.groupId}\`（预算精简）\n\n- Turn ${group.turnNumber} · L${group.startLine}–L${group.endLine}\n- ${group.summaryLine}\n\n> ...(因整包字节预算已裁剪本过程组明细)...\n`,
  ).text;
  if (utf8ByteLength(full) <= maxBytes) {
    return full;
  }
  return clampBodyPrefixToBytes(full, Math.max(32, maxBytes), `groups/${group.groupId}.md`);
}

function computeBundleSemanticDigest(input: {
  traceSemanticDigest: Digest;
  harness: HarnessKind;
  dialect: TranscriptDialect;
  parserVersion: string;
  omittedItemIds: readonly string[];
  keptItemDigests: ReadonlyArray<{ itemId: string; kind: Level2HeavyItem["kind"]; contentDigest: Digest }>;
  trimming: BudgetTrimmingCounts;
  protectedSignals: ProtectedSignalReachability;
  completeness: "complete" | "partial_with_known_structural_gaps";
}): Digest {
  return sha256CanonicalJsonDigest([
    "bundle-semantic/v1",
    input.traceSemanticDigest,
    input.harness,
    input.dialect,
    input.parserVersion,
    input.completeness,
    [...input.omittedItemIds].sort(),
    input.keptItemDigests,
    [
      input.trimming.level0EntriesTrimmed,
      input.trimming.intentSignalsTruncated,
      input.trimming.intentSignalsDropped,
      input.trimming.level1GroupsTrimmed,
      input.trimming.level2BodiesTrimmed,
    ],
    input.protectedSignals,
  ]);
}

function evaluateProtectedReachability(
  expectedSignals: readonly StrictIntentEvidenceSignal[],
  truncatedSignalIds: readonly string[],
  intentJson: string,
  condensedMarkdown: string,
): ProtectedSignalReachability {
  const expected = expectedSignals.length;
  if (expected === 0) {
    return {
      expected: 0,
      intact: 0,
      truncated: 0,
      lost: 0,
      latestInLevel0: true,
    };
  }

  let presentIds = new Set<string>();
  try {
    const parsed = JSON.parse(intentJson) as { signals?: Array<{ signalId?: unknown }> };
    if (Array.isArray(parsed.signals)) {
      presentIds = new Set(
        parsed.signals
          .map((s) => (typeof s?.signalId === "string" ? s.signalId : null))
          .filter((id): id is string => id !== null),
      );
    }
  } catch {
    presentIds = new Set<string>();
  }

  const truncatedSet = new Set(truncatedSignalIds);
  let intact = 0;
  let truncated = 0;
  let lost = 0;
  for (const sig of expectedSignals) {
    if (!presentIds.has(sig.signalId)) {
      lost += 1;
    } else if (truncatedSet.has(sig.signalId)) {
      truncated += 1;
    } else {
      intact += 1;
    }
  }

  const latestSignal = expectedSignals[expectedSignals.length - 1]!;
  const latestInLevel0 = isProtectedSignalReachableInLevel0(latestSignal, condensedMarkdown);

  return {
    expected,
    intact,
    truncated,
    lost,
    latestInLevel0,
  };
}

/**
 * 不抛错的分层上下文包物化入口：按阶段记录 MaterializationObservation，
 * 在预算裁剪时优先保护人类意图信号并强制校验落盘可达性。
 */
export function tryMaterializeProgressiveContextBundle(
  trace: SessionExtractionTrace,
  outputDir: string,
  options?: MaterializeBundleOptions,
): MaterializationOutcome {
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
  const allowUnresolvedConflicts = options?.allowUnresolvedConflicts === true;

  let stage: MaterializationStage = "precondition";
  let level2Progress: Level2VerificationProgress | null = null;
  let level2ByKind: Level2ProgressByKind | null = null;
  let level2OmittedByKind: SparseKindCounts = {};
  let bytesByPart: MaterializationObservation["bytesByPart"] = null;
  const trimming: BudgetTrimmingCounts = {
    level0EntriesTrimmed: 0,
    level0BytesTrimmed: 0,
    intentSignalsTruncated: 0,
    intentSignalsDropped: 0,
    level1GroupsTrimmed: 0,
    level2BodiesTrimmed: 0,
  };
  let protectedReachability: ProtectedSignalReachability | null = null;
  let bundleSemanticDigest: Digest | null = null;

  const cloneLevel2ByKind = (src: Level2ProgressByKind | null): Level2ProgressByKind | null => {
    if (!src) return null;
    const out: Level2ProgressByKind = {};
    for (const [k, v] of Object.entries(src)) {
      if (v) out[k as Level2HeavyItem["kind"]] = { ...v };
    }
    return out;
  };

  const makeObservation = (errorCode: MaterializationObservation["errorCode"]): MaterializationObservation => ({
    stage,
    errorCode,
    maxTotalBytes,
    allowUnresolvedConflicts,
    level2: level2Progress ? { ...level2Progress } : null,
    level2ByKind: cloneLevel2ByKind(level2ByKind),
    level2OmittedByKind: { ...level2OmittedByKind },
    bytesByPart: bytesByPart ? { ...bytesByPart } : null,
    trimming: stage === "precondition" ? null : { ...trimming },
    protectedSignals: protectedReachability ? { ...protectedReachability } : null,
    bundleSemanticDigest,
  });

  try {
    if (!trace.options.redactSecrets) {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        "安全约束：materializeProgressiveContextBundle 强制要求 redactSecrets=true，禁止将未脱敏上下文包落盘。",
      );
    }

    if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        `非法的 maxTotalBytes 预算值: ${String(maxTotalBytes)}`,
      );
    }

    const unresolvedConflicts = trace.metadata.unresolvedSourceConflicts.filter((c) => !c.resolved);
    if (!allowUnresolvedConflicts && unresolvedConflicts.length > 0) {
      throw new DsccError(
        "E_UNRESOLVED_SOURCE_CONFLICT",
        `存在 ${unresolvedConflicts.length} 项未解决的来源冲突，拒绝发布分层包`,
        { details: { conflictIds: unresolvedConflicts.map((c) => c.conflictId) } },
      );
    }

    if (trace.metadata.dialect === "unknown_dialect") {
      throw new DsccError("E_UNKNOWN_DIALECT", "无法发布未知协议方言的上下文包");
    }

    if (trace.condensed.stats.rawTotalBytes <= 0) {
      throw new DsccError("E_EMPTY_INPUT", "原始输入为空（0 bytes），禁止发布空上下文包");
    }
    if (trace.condensed.stats.rawLineCount <= 0) {
      throw new DsccError("E_NO_RECORDS", "原始输入无有效记录，禁止发布上下文包");
    }

    const hasUnavailableDiag = trace.metadata.diagnostics.some(
      (d) => d.code === "harness_unavailable",
    );
    if (trace.condensed.stats.semanticRecordCount <= 0) {
      if (hasUnavailableDiag) {
        const first = trace.metadata.diagnostics.find((d) => d.code === "harness_unavailable")!;
        throw new DsccError(
          "E_HARNESS_UNAVAILABLE",
          `Harness 不可用（${first.subcode ?? "unavailable"}）：${first.message}`,
          { details: { diagnostics: trace.metadata.diagnostics } },
        );
      }
      throw new DsccError(
        "E_NO_SEMANTIC_RECORDS",
        "未提取出任何有效语义记录（semanticRecordCount=0），禁止静默落盘空上下文包",
      );
    }

    if (trace.condensed.level2Items.length <= 0) {
      throw new DsccError(
        "E_EMPTY_L2",
        "level2Items 为空，禁止发布无 L2 证据的上下文包",
      );
    }

    const resolvedOut = path.resolve(outputDir);
    const groupsDir = path.join(resolvedOut, "groups");
    const itemsDir = path.join(resolvedOut, "items");

    // 安全防误删：仅在目标目录确认为本工具既有分层包时，才精准清理旧快照 ag-*.md / item-*.txt；
    // 绝不递归删除未知普通目录中的 groups/ 或 items/ 无关文件。
    const existingControlled = isExistingControlledBundleRoot(resolvedOut);
    if (!existingControlled && (directoryHasAnyEntries(groupsDir) || directoryHasAnyEntries(itemsDir))) {
      throw new Error(
        `安全拒绝：输出目录 ${resolvedOut} 已存在非本分层包的 groups/ 或 items/ 内容，为避免误删无关文件已终止写入。`,
      );
    }

    stage = "budget_plan";
    const generatedAtIso = options?.generatedAtIso ?? new Date().toISOString();

    const expectedProtectedSignals = selectProtectedIntentSignals(trace.strictIntent);
    const expectedProtectedIds = expectedProtectedSignals.map((s) => s.signalId);
    const latestProtectedSignalId =
      expectedProtectedSignals.length > 0
        ? expectedProtectedSignals[expectedProtectedSignals.length - 1]!.signalId
        : null;
    let truncatedProtectedSignalIds: string[] = [];

    const condensedRel = "00-condensed-context.md";
    let condensedContent = redactSecrets(trace.condensed.renderedMarkdown).text;
    let condensedBytes = utf8ByteLength(condensedContent);

    const intentRel = "01-intent-evidence.json";
    const initialIntentJson = redactSecrets(JSON.stringify(trace.strictIntent, null, 2) + "\n").text;
    let intentJson = initialIntentJson;
    let intentBytes = utf8ByteLength(intentJson);
    let intentWasTrimmed = false;

    interface PreparedL2Entry {
      item: Level2HeavyItem;
      content: string;
      byteLength: number;
      truncated: boolean;
      contentDigest: Digest;
    }

    const redactedL2Contents: PreparedL2Entry[] = trace.condensed.level2Items.map((item) => {
      const content = redactSecrets(item.content).text;
      return {
        item,
        content,
        byteLength: utf8ByteLength(content),
        truncated: item.truncated,
        contentDigest: sha256Digest(content),
      };
    });

    const buildInitialLevel2ByKind = (omitted: ReadonlySet<string>): Level2ProgressByKind => {
      const map: Level2ProgressByKind = {};
      for (const entry of redactedL2Contents) {
        const k = entry.item.kind;
        const cur = map[k] ?? {
          candidates: 0,
          verified: 0,
          omittedByBudget: 0,
          failed: 0,
          unchecked: 0,
        };
        cur.candidates += 1;
        if (omitted.has(entry.item.itemId)) {
          cur.omittedByBudget += 1;
        } else {
          cur.unchecked += 1;
        }
        map[k] = cur;
      }
      return map;
    };

    level2Progress = {
      candidates: redactedL2Contents.length,
      verified: 0,
      omittedByBudget: 0,
      failed: 0,
      unchecked: redactedL2Contents.length,
    };
    level2ByKind = buildInitialLevel2ByKind(new Set());

    const groupIndex: BundleGroupManifestEntry[] = trace.condensed.activityGroups.map((group) => ({
      groupId: group.groupId,
      filePath: `groups/${group.groupId}.md`,
      turnNumber: group.turnNumber,
      startLine: group.startLine,
      endLine: group.endLine,
      narrativeCount: group.counts.narrativeCount,
      substantiveFoldedCount: group.counts.substantiveFoldedCount,
      skeletonCount: group.level1SkeletonItems.length,
      rawBytes: group.rawBytes,
      summaryLine: redactSecrets(group.summaryLine).text,
    }));

    const hasAnyBudgetTrimming = (omittedCount: number): boolean =>
      omittedCount > 0 ||
      intentWasTrimmed ||
      redactedL2Contents.some((e) => e.truncated) ||
      trimming.level0EntriesTrimmed > 0 ||
      trimming.level0BytesTrimmed > 0 ||
      trimming.intentSignalsTruncated > 0 ||
      trimming.intentSignalsDropped > 0 ||
      trimming.level1GroupsTrimmed > 0 ||
      trimming.level2BodiesTrimmed > 0;

    const buildManifestObject = (
      itemIndex: BundleItemManifestEntry[],
      totalBundleWrittenBytes: number,
      omittedCount: number,
      verifiedLevel2BodyCount: number,
      bundleRootDigest: Digest,
    ): ProgressiveContextBundleManifest => {
      const anyTrimmed = hasAnyBudgetTrimming(omittedCount);
      const baseGaps = trace.metadata.knownStructuralGaps.map((g) => redactSecrets(g).text);
      const budgetGapNote = `因整包字节预算上限（${maxTotalBytes} bytes）发生裁剪，完整性降级为 partial_with_known_structural_gaps`;
      const effectiveGaps =
        anyTrimmed && !baseGaps.includes(budgetGapNote)
          ? [...baseGaps, budgetGapNote]
          : baseGaps;

      return {
        schemaVersion: "2.0",
        parserVersion: trace.metadata.parserVersion,
        generatedAtIso,
        harness: trace.metadata.harness,
        dialect: trace.metadata.dialect,
        sourceDigest: trace.metadata.sourceDigest,
        bundleRootDigest,
        verifiedLevel2BodyCount,
        sessionId: trace.metadata.sessionId,
        cwd: trace.metadata.cwd ? redactSecrets(trace.metadata.cwd).text : null,
        gitBranch: trace.metadata.gitBranch ? redactSecrets(trace.metadata.gitBranch).text : null,
        modelId: trace.metadata.modelId,
        sourceFile: redactSecrets(trace.metadata.sourceFile).text,
        asOfTimestampIso: trace.metadata.endedAtIso,
        completeness: anyTrimmed
          ? "partial_with_known_structural_gaps"
          : trace.strictIntent.completeness,
        knownStructuralGaps: effectiveGaps,
        diagnostics: trace.metadata.diagnostics.map((d) => ({
          ...d,
          message: redactSecrets(d.message).text,
        })),
        unresolvedSourceConflicts: trace.metadata.unresolvedSourceConflicts.map((c) => ({
          ...c,
          summary: redactSecrets(c.summary).text,
        })),
        options: trace.options,
        files: {
          condensedContextPath: condensedRel,
          intentEvidencePath: intentRel,
          groupsDirectory: "groups",
          itemsDirectory: "items",
        },
        stats: {
          ...trace.condensed.stats,
          totalBundleWrittenBytes,
          omittedLevel2ItemCount: omittedCount,
        },
        budgetTrimming: { ...trimming },
        protectedSignals: {
          expectedSignalIds: [...expectedProtectedIds],
          truncatedSignalIds: [...truncatedProtectedSignalIds],
          latestProtectedSignalId,
        },
        groupIndex,
        itemIndex,
      };
    };

    const buildItemIndexEntries = (omittedSet: ReadonlySet<string>): BundleItemManifestEntry[] =>
      redactedL2Contents.map((entry) => {
        const isOmitted = omittedSet.has(entry.item.itemId);
        return {
          itemId: entry.item.itemId,
          groupId: entry.item.groupId,
          filePath: isOmitted ? null : `items/${entry.item.itemId}.txt`,
          kind: entry.item.kind,
          title: redactSecrets(entry.item.title).text,
          startLine: entry.item.startLine,
          endLine: entry.item.endLine,
          startByteOffset: entry.item.startByteOffset,
          endByteOffset: entry.item.endByteOffset,
          byteLength: entry.byteLength,
          truncated: entry.truncated,
          evidenceBearing: entry.item.evidenceBearing,
          contentDigest: entry.contentDigest,
          omittedDueToBundleBudget: isOmitted,
        };
      });

    const serializeManifest = (
      m: ProgressiveContextBundleManifest,
      compact: boolean,
    ): string => (compact ? JSON.stringify(m) : JSON.stringify(m, null, 2)) + "\n";

    let useCompactManifest = false;

    const finalizeManifestAndRootDigest = (
      itemIndex: BundleItemManifestEntry[],
      omittedCount: number,
      renderedGroupMarkdowns: ReadonlyMap<string, string>,
      omittedSet: ReadonlySet<string>,
    ): {
      manifestJson: string;
      totalWrittenBytes: number;
      verifiedCount: number;
      groupsBytes: number;
      keptL2Bytes: number;
      manifestBytes: number;
    } => {
      const groupFiles = new Map<string, string>();
      for (const [groupId, md] of renderedGroupMarkdowns.entries()) {
        groupFiles.set(`groups/${groupId}.md`, md);
      }
      const itemFiles = new Map<string, string>();
      let keptL2Bytes = 0;
      for (const entry of redactedL2Contents) {
        if (omittedSet.has(entry.item.itemId)) {
          continue;
        }
        itemFiles.set(`items/${entry.item.itemId}.txt`, entry.content);
        keptL2Bytes += entry.byteLength;
      }
      const verifiedCount = itemFiles.size;
      const draftManifest = buildManifestObject(
        itemIndex,
        0,
        omittedCount,
        verifiedCount,
        ZERO_DIGEST,
      );
      const rootDigest = computeBundleRootDigest({
        manifestCore: extractManifestCoreForRootDigest(draftManifest),
        condensedContent,
        intentJson,
        groupFiles,
        itemFiles,
      });

      let groupsBytes = 0;
      for (const md of groupFiles.values()) {
        groupsBytes += utf8ByteLength(md);
      }
      const bodyBytesWithoutManifest = condensedBytes + intentBytes + groupsBytes + keptL2Bytes;

      const buildFinalWithMode = (compact: boolean): {
        manifestJson: string;
        totalWrittenBytes: number;
        manifestBytes: number;
      } => {
        let mJson = serializeManifest(
          buildManifestObject(itemIndex, bodyBytesWithoutManifest, omittedCount, verifiedCount, rootDigest),
          compact,
        );
        let totalBytes = bodyBytesWithoutManifest + utf8ByteLength(mJson);
        mJson = serializeManifest(
          buildManifestObject(itemIndex, totalBytes, omittedCount, verifiedCount, rootDigest),
          compact,
        );
        totalBytes = bodyBytesWithoutManifest + utf8ByteLength(mJson);
        mJson = serializeManifest(
          buildManifestObject(itemIndex, totalBytes, omittedCount, verifiedCount, rootDigest),
          compact,
        );
        const mBytes = utf8ByteLength(mJson);
        totalBytes = bodyBytesWithoutManifest + mBytes;
        return { manifestJson: mJson, totalWrittenBytes: totalBytes, manifestBytes: mBytes };
      };

      let result = buildFinalWithMode(useCompactManifest);
      if (!useCompactManifest && result.totalWrittenBytes > maxTotalBytes) {
        const compactResult = buildFinalWithMode(true);
        if (compactResult.totalWrittenBytes < result.totalWrittenBytes) {
          useCompactManifest = true;
          result = compactResult;
        }
      }

      return {
        manifestJson: result.manifestJson,
        totalWrittenBytes: result.totalWrittenBytes,
        verifiedCount,
        groupsBytes,
        keptL2Bytes,
        manifestBytes: result.manifestBytes,
      };
    };

    const omittedSet = new Set<string>();
    let renderedGroupMarkdowns: Map<string, string> = new Map();
    let itemIndex: BundleItemManifestEntry[] = [];
    let manifestJson = "";
    let totalWrittenBytes = 0;

    for (let pass = 0; pass < 3; pass += 1) {
      const omittedMap = new Map<string, OmittedLevel2ItemRange>();
      for (const { item } of redactedL2Contents) {
        if (omittedSet.has(item.itemId)) {
          omittedMap.set(item.itemId, {
            startByteOffset: item.startByteOffset,
            endByteOffset: item.endByteOffset,
          });
        }
      }

      renderedGroupMarkdowns = new Map();
      let groupsBytes = 0;
      for (const group of trace.condensed.activityGroups) {
        const md = redactSecrets(renderActivityGroupLevel1Markdown(group, omittedMap)).text;
        renderedGroupMarkdowns.set(group.groupId, md);
        groupsBytes += utf8ByteLength(md);
      }

      const draftItemIndex = buildItemIndexEntries(omittedSet);
      const draftManifestObj = buildManifestObject(
        draftItemIndex,
        maxTotalBytes,
        omittedSet.size,
        redactedL2Contents.length - omittedSet.size,
        ZERO_DIGEST,
      );
      const estManifestBytes = utf8ByteLength(serializeManifest(draftManifestObj, useCompactManifest));

      const fixedBytes = condensedBytes + intentBytes + groupsBytes + estManifestBytes;
      const nextOmittedSet = new Set<string>();
      let keptL2Bytes = 0;

      for (const entry of redactedL2Contents) {
        if (fixedBytes + keptL2Bytes + entry.byteLength > maxTotalBytes) {
          nextOmittedSet.add(entry.item.itemId);
        } else {
          keptL2Bytes += entry.byteLength;
        }
      }

      // 紧预算下优先保留（或合法截断保留）首条可验证 L2，绝不静默产出 0 L2
      if (
        nextOmittedSet.size === redactedL2Contents.length &&
        redactedL2Contents.length > 0
      ) {
        const firstEvidence = redactedL2Contents.find((e) => e.item.evidenceBearing);
        if (firstEvidence) {
          const compactEst = utf8ByteLength(serializeManifest(draftManifestObj, true));
          const effectiveEstManifest = Math.min(estManifestBytes, compactEst);
          if (compactEst < estManifestBytes && maxTotalBytes - estManifestBytes < firstEvidence.byteLength + 256) {
            useCompactManifest = true;
          }
          const minL2Quota = Math.min(
            firstEvidence.byteLength,
            Math.max(256, Math.floor((maxTotalBytes - effectiveEstManifest) * 0.2)),
          );
          const minAllowedQuota = Math.min(firstEvidence.byteLength, 128);
          if (
            minL2Quota >= minAllowedQuota &&
            minL2Quota > 0 &&
            maxTotalBytes - effectiveEstManifest - minL2Quota >= 256
          ) {
            const clampedBody = clampBodyPrefixToBytes(
              firstEvidence.content,
              minL2Quota,
              `items/${firstEvidence.item.itemId}.txt`,
            );
            if (clampedBody !== firstEvidence.content) {
              trimming.level2BodiesTrimmed += 1;
              firstEvidence.truncated = true;
            }
            firstEvidence.content = clampedBody;
            firstEvidence.byteLength = utf8ByteLength(clampedBody);
            firstEvidence.contentDigest = sha256Digest(clampedBody);
            nextOmittedSet.delete(firstEvidence.item.itemId);
            keptL2Bytes = firstEvidence.byteLength;
          }
        }
      }

      const changed =
        nextOmittedSet.size !== omittedSet.size ||
        [...nextOmittedSet].some((id) => !omittedSet.has(id));

      omittedSet.clear();
      for (const id of nextOmittedSet) {
        omittedSet.add(id);
      }

      if (!changed || pass === 2) {
        const finalOmittedMap = new Map<string, OmittedLevel2ItemRange>();
        level2OmittedByKind = {};
        for (const { item } of redactedL2Contents) {
          if (omittedSet.has(item.itemId)) {
            finalOmittedMap.set(item.itemId, {
              startByteOffset: item.startByteOffset,
              endByteOffset: item.endByteOffset,
            });
            level2OmittedByKind[item.kind] = (level2OmittedByKind[item.kind] ?? 0) + 1;
          }
        }
        level2Progress = {
          candidates: redactedL2Contents.length,
          verified: 0,
          omittedByBudget: omittedSet.size,
          failed: 0,
          unchecked: redactedL2Contents.length - omittedSet.size,
        };
        level2ByKind = buildInitialLevel2ByKind(omittedSet);

        renderedGroupMarkdowns = new Map();
        let finalGroupsBytes = 0;
        for (const group of trace.condensed.activityGroups) {
          const md = redactSecrets(renderActivityGroupLevel1Markdown(group, finalOmittedMap)).text;
          renderedGroupMarkdowns.set(group.groupId, md);
          finalGroupsBytes += utf8ByteLength(md);
        }

        itemIndex = buildItemIndexEntries(omittedSet);

        let keptBytesNow = 0;
        let keptCountNow = 0;
        for (const entry of redactedL2Contents) {
          if (!omittedSet.has(entry.item.itemId)) {
            keptBytesNow += entry.byteLength;
            keptCountNow += 1;
          }
        }

        if (keptCountNow <= 0) {
          throw new DsccError(
            "E_NO_MATERIALIZED_L2",
            `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 过小，导致所有 L2 条目均被省略（0 条可验证正文），禁止发布空包`,
            { details: { maxTotalBytes, totalL2Items: redactedL2Contents.length } },
          );
        }

        const estimateManifestOverhead = (compact: boolean): number =>
          utf8ByteLength(
            serializeManifest(
              buildManifestObject(itemIndex, maxTotalBytes, omittedSet.size, keptCountNow, ZERO_DIGEST),
              compact,
            ),
          );

        let preliminaryManifestBytes = estimateManifestOverhead(useCompactManifest);
        if (
          !useCompactManifest &&
          condensedBytes + intentBytes + finalGroupsBytes + keptBytesNow + preliminaryManifestBytes >
            maxTotalBytes
        ) {
          const compactManifestBytes = estimateManifestOverhead(true);
          if (compactManifestBytes < preliminaryManifestBytes) {
            useCompactManifest = true;
            preliminaryManifestBytes = compactManifestBytes;
          }
        }
        // 预留 manifest 因 truncatedSignalIds 与 budgetGapNote 增长的保守余量
        const maxPossibleManifestExtra =
          expectedProtectedIds.length * 22 + 256;

        if (
          condensedBytes + intentBytes + finalGroupsBytes + keptBytesNow + preliminaryManifestBytes >
          maxTotalBytes
        ) {
          // 裁剪顺序 1（L2 已省略）→ 裁 L1 过程组（不含悬空 Read 引用）
          if (trace.condensed.activityGroups.length > 0) {
            const targetGroupsBudget = Math.max(
              trace.condensed.activityGroups.length * 96,
              Math.floor(
                Math.max(0, maxTotalBytes - preliminaryManifestBytes - keptBytesNow) * 0.12,
              ),
            );
            if (finalGroupsBytes > targetGroupsBudget) {
              const perGroupCap = Math.max(
                96,
                Math.floor(targetGroupsBudget / trace.condensed.activityGroups.length),
              );
              finalGroupsBytes = 0;
              for (const group of trace.condensed.activityGroups) {
                const origMd = renderedGroupMarkdowns.get(group.groupId)!;
                if (utf8ByteLength(origMd) > perGroupCap) {
                  const trimmedMd = renderTrimmedGroupSummary(group, perGroupCap);
                  renderedGroupMarkdowns.set(group.groupId, trimmedMd);
                  trimming.level1GroupsTrimmed += 1;
                  finalGroupsBytes += utf8ByteLength(trimmedMd);
                } else {
                  finalGroupsBytes += utf8ByteLength(origMd);
                }
              }
            }
          }

          const availForL0AndIntent =
            maxTotalBytes -
            preliminaryManifestBytes -
            maxPossibleManifestExtra -
            keptBytesNow -
            finalGroupsBytes;

          if (availForL0AndIntent < 256) {
            if (expectedProtectedSignals.length > 0) {
              throw new DsccError(
                "E_PROTECTED_EVENT_LOST",
                `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 扣除 manifest、L1 与最小 L2 后仅余 ${availForL0AndIntent} bytes，无法保留全部受保护人类信号`,
                { details: { maxTotalBytes, availForL0AndIntent, protectedCount: expectedProtectedSignals.length } },
              );
            }
            throw new DsccError(
              "E_NO_MATERIALIZED_L2",
              `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 过小，不足以容纳合法 manifest.json、基础索引与至少 1 条可验证 L2 正文`,
            );
          }

          // 裁剪顺序 2 & 3：先在意图文件中丢非受保护信号、保留受保护信号，再按优先级裁 L0，
          // 仍超预算时在两者间动态协调并做首尾截短，确保全部受保护信号与 L0 最新受保护信号均可达。
          let fittedIntentJson = intentJson;
          let fittedTruncatedIds: readonly string[] = [];
          let fittedDroppedIds: readonly string[] = [];
          let fittedL0 = {
            markdown: condensedContent,
            entriesTrimmed: 0,
            bytesTrimmed: 0,
            latestProtectedRetained: true,
          };

          const tryPlan = (l0Quota: number, intentQuota: number): boolean => {
            if (l0Quota < 128 || intentQuota < 128) {
              return false;
            }
            try {
              const intentRes = fitStrictIntentWithinBudget(trace.strictIntent, intentQuota);
              const actualIntentBytes = utf8ByteLength(intentRes.json);
              const l0Res = renderCondensedMarkdownWithinBudget(
                trace,
                Math.max(l0Quota, availForL0AndIntent - actualIntentBytes),
              );
              const actualL0Bytes = utf8ByteLength(l0Res.markdown);
              if (
                actualIntentBytes + actualL0Bytes <= availForL0AndIntent &&
                l0Res.latestProtectedRetained
              ) {
                fittedIntentJson = intentRes.json;
                fittedTruncatedIds = intentRes.truncatedSignalIds;
                fittedDroppedIds = intentRes.droppedSignalIds;
                fittedL0 = l0Res;
                return true;
              }
              return false;
            } catch (err) {
              if (isDsccError(err) && err.code === "E_PROTECTED_EVENT_LOST") {
                return false;
              }
              throw err;
            }
          };

          const l0FractionCandidates = [0.45, 0.3, 0.18, 0.1];
          let planned = false;
          for (const frac of l0FractionCandidates) {
            const l0Q = Math.min(condensedBytes, Math.max(256, Math.floor(availForL0AndIntent * frac)));
            const intentQ = availForL0AndIntent - l0Q;
            if (tryPlan(l0Q, intentQ)) {
              planned = true;
              break;
            }
          }
          if (!planned) {
            // 极端紧预算：先压到最小可保留最新受保护信号的 L0，再把剩余全部配额交给意图文件
            const minL0 = renderCondensedMarkdownWithinBudget(
              trace,
              Math.min(condensedBytes, Math.max(256, Math.floor(availForL0AndIntent * 0.25))),
            );
            const minL0Bytes = utf8ByteLength(minL0.markdown);
            const restForIntent = availForL0AndIntent - minL0Bytes;
            if (minL0.latestProtectedRetained && restForIntent >= 128) {
              const intentRes = fitStrictIntentWithinBudget(trace.strictIntent, restForIntent);
              if (utf8ByteLength(intentRes.json) + minL0Bytes <= availForL0AndIntent) {
                fittedIntentJson = intentRes.json;
                fittedTruncatedIds = intentRes.truncatedSignalIds;
                fittedDroppedIds = intentRes.droppedSignalIds;
                fittedL0 = minL0;
                planned = true;
              }
            }
          }

          if (!planned) {
            throw new DsccError(
              "E_PROTECTED_EVENT_LOST",
              `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 无法在保留全部 ${expectedProtectedSignals.length} 条受保护人类信号与 L0 最新受保护信号的前提下完成落盘（请提高 maxTotalBytes）`,
              {
                details: {
                  maxTotalBytes,
                  availForL0AndIntent,
                  protectedSignalCount: expectedProtectedSignals.length,
                },
              },
            );
          }

          condensedContent = fittedL0.markdown;
          condensedBytes = utf8ByteLength(condensedContent);
          trimming.level0EntriesTrimmed = fittedL0.entriesTrimmed;
          trimming.level0BytesTrimmed = fittedL0.bytesTrimmed;

          intentJson = fittedIntentJson;
          intentBytes = utf8ByteLength(intentJson);
          intentWasTrimmed = intentJson !== initialIntentJson;
          truncatedProtectedSignalIds = [...fittedTruncatedIds];
          trimming.intentSignalsTruncated = fittedTruncatedIds.length;
          trimming.intentSignalsDropped = fittedDroppedIds.length;
        }

        // 受保护信号可达性硬校验
        stage = "protected_reachability";
        protectedReachability = evaluateProtectedReachability(
          expectedProtectedSignals,
          truncatedProtectedSignalIds,
          intentJson,
          condensedContent,
        );
        if (
          protectedReachability.lost > 0 ||
          (protectedReachability.expected > 0 && !protectedReachability.latestInLevel0)
        ) {
          throw new DsccError(
            "E_PROTECTED_EVENT_LOST",
            `受保护人类信号落盘可达性校验失败（lost=${protectedReachability.lost}, latestInLevel0=${String(protectedReachability.latestInLevel0)}）`,
            { details: { protectedSignals: protectedReachability } },
          );
        }

        let finalized = finalizeManifestAndRootDigest(
          itemIndex,
          omittedSet.size,
          renderedGroupMarkdowns,
          omittedSet,
        );
        manifestJson = finalized.manifestJson;
        totalWrittenBytes = finalized.totalWrittenBytes;

        // 终检：若仍因数字宽度微超预算，使用受保护感知的 L0 预算渲染收回差额（禁止盲目截尾）
        if (totalWrittenBytes > maxTotalBytes) {
          const overflow = totalWrittenBytes - maxTotalBytes + 32;
          if (condensedBytes > overflow + 128) {
            const retriedL0 = renderCondensedMarkdownWithinBudget(trace, condensedBytes - overflow);
            if (!retriedL0.latestProtectedRetained) {
              throw new DsccError(
                "E_PROTECTED_EVENT_LOST",
                `整包预算终检裁剪后无法保留 L0 最新受保护信号（maxTotalBytes=${maxTotalBytes}）`,
              );
            }
            condensedContent = retriedL0.markdown;
            condensedBytes = utf8ByteLength(condensedContent);
            trimming.level0EntriesTrimmed = retriedL0.entriesTrimmed;
            trimming.level0BytesTrimmed = retriedL0.bytesTrimmed;
            protectedReachability = evaluateProtectedReachability(
              expectedProtectedSignals,
              truncatedProtectedSignalIds,
              intentJson,
              condensedContent,
            );
            finalized = finalizeManifestAndRootDigest(
              itemIndex,
              omittedSet.size,
              renderedGroupMarkdowns,
              omittedSet,
            );
            manifestJson = finalized.manifestJson;
            totalWrittenBytes = finalized.totalWrittenBytes;
          }
          if (totalWrittenBytes > maxTotalBytes) {
            throw new DsccError(
              expectedProtectedSignals.length > 0 ? "E_PROTECTED_EVENT_LOST" : "E_NO_MATERIALIZED_L2",
              `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 不足以容纳最小合法分层包（需要 ${totalWrittenBytes} bytes）`,
            );
          }
        }

        bytesByPart = {
          level0: condensedBytes,
          intent: intentBytes,
          level1: finalized.groupsBytes,
          level2: finalized.keptL2Bytes,
          manifest: finalized.manifestBytes,
        };

        bundleSemanticDigest = computeBundleSemanticDigest({
          traceSemanticDigest: computeTraceSemanticDigest(trace),
          harness: trace.metadata.harness,
          dialect: trace.metadata.dialect,
          parserVersion: trace.metadata.parserVersion,
          omittedItemIds: [...omittedSet],
          keptItemDigests: redactedL2Contents
            .filter((e) => !omittedSet.has(e.item.itemId))
            .map((e) => ({
              itemId: e.item.itemId,
              kind: e.item.kind,
              contentDigest: e.contentDigest,
            })),
          trimming,
          protectedSignals: protectedReachability,
          completeness: hasAnyBudgetTrimming(omittedSet.size)
            ? "partial_with_known_structural_gaps"
            : trace.strictIntent.completeness,
        });
        break;
      }
    }

    // Staging 原子发布 + 写后校验：失败绝不损坏目标目录已有有效 bundle
    stage = "staging_write";
    const parentDir = path.dirname(resolvedOut);
    fs.mkdirSync(parentDir, { recursive: true });
    const stagingDir = path.join(
      parentDir,
      `.dscc-staging-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    );

    try {
      const stagingGroupsDir = path.join(stagingDir, "groups");
      const stagingItemsDir = path.join(stagingDir, "items");
      fs.mkdirSync(stagingGroupsDir, { recursive: true });
      fs.mkdirSync(stagingItemsDir, { recursive: true });

      fs.writeFileSync(path.join(stagingDir, condensedRel), condensedContent, "utf8");
      fs.writeFileSync(path.join(stagingDir, intentRel), intentJson, "utf8");

      for (const group of trace.condensed.activityGroups) {
        const rel = `groups/${group.groupId}.md`;
        fs.writeFileSync(path.join(stagingDir, rel), renderedGroupMarkdowns.get(group.groupId)!, "utf8");
      }

      for (const entry of redactedL2Contents) {
        if (omittedSet.has(entry.item.itemId)) {
          continue;
        }
        const rel = `items/${entry.item.itemId}.txt`;
        fs.writeFileSync(path.join(stagingDir, rel), entry.content, "utf8");
      }

      fs.writeFileSync(path.join(stagingDir, "manifest.json"), manifestJson, "utf8");

      stage = "verify";
      const verifyOutcome = tryVerifyProgressiveContextBundle(stagingDir, {
        expectedSourceDigest: trace.metadata.sourceDigest,
        expectedParserVersion: trace.metadata.parserVersion,
        allowUnresolvedConflicts,
      });
      if (verifyOutcome.level2) {
        level2Progress = verifyOutcome.level2;
      }
      if (verifyOutcome.level2ByKind) {
        level2ByKind = verifyOutcome.level2ByKind;
      }
      if (!verifyOutcome.ok) {
        throw verifyOutcome.error;
      }

      stage = "publish";
      if (!fs.existsSync(resolvedOut)) {
        fs.renameSync(stagingDir, resolvedOut);
      } else {
        fs.mkdirSync(groupsDir, { recursive: true });
        fs.mkdirSync(itemsDir, { recursive: true });

        if (existingControlled) {
          for (const name of fs.readdirSync(groupsDir)) {
            if (/^ag-\d+\.md$/.test(name)) {
              fs.rmSync(path.join(groupsDir, name), { force: true });
            }
          }
          for (const name of fs.readdirSync(itemsDir)) {
            if (/^item-\d+\.txt$/.test(name)) {
              fs.rmSync(path.join(itemsDir, name), { force: true });
            }
          }
        }

        fs.renameSync(path.join(stagingDir, condensedRel), path.join(resolvedOut, condensedRel));
        fs.renameSync(path.join(stagingDir, intentRel), path.join(resolvedOut, intentRel));
        for (const name of fs.readdirSync(stagingGroupsDir)) {
          fs.renameSync(path.join(stagingGroupsDir, name), path.join(groupsDir, name));
        }
        for (const name of fs.readdirSync(stagingItemsDir)) {
          fs.renameSync(path.join(stagingItemsDir, name), path.join(itemsDir, name));
        }
        fs.renameSync(path.join(stagingDir, "manifest.json"), path.join(resolvedOut, "manifest.json"));
      }
    } finally {
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    }

    stage = "published";
    return {
      ok: true,
      manifest: JSON.parse(manifestJson) as ProgressiveContextBundleManifest,
      observation: makeObservation(null),
    };
  } catch (err) {
    const errorCode = isDsccError(err) ? err.code : "unexpected_error";
    return {
      ok: false,
      error: err,
      observation: makeObservation(errorCode),
    };
  }
}

export function materializeProgressiveContextBundle(
  trace: SessionExtractionTrace,
  outputDir: string,
  options?: MaterializeBundleOptions,
): ProgressiveContextBundleManifest {
  const outcome = tryMaterializeProgressiveContextBundle(trace, outputDir, options);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.manifest;
}

function resolveSafePathInsideBundle(rootRealPath: string, relativePath: string): string | null {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return null;
  }
  const candidate = path.resolve(rootRealPath, relativePath);
  const rootPrefix = rootRealPath.endsWith(path.sep) ? rootRealPath : rootRealPath + path.sep;
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  if (fs.existsSync(candidate)) {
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
  return candidate;
}

export type BundleInspectQuery =
  | { mode: "condensed" }
  | { mode: "intent" }
  | { mode: "group"; groupId: string }
  | { mode: "item"; itemId: string; offsetLines?: number; limitLines?: number }
  | { mode: "search"; query: string; maxMatches?: number };

export interface BundleInspectResult {
  ok: boolean;
  mode: BundleInspectQuery["mode"];
  filePath?: string;
  content?: string;
  totalLines?: number;
  matches?: Array<{
    filePath: string;
    lineNumber: number;
    lineText: string;
  }>;
  error?: string;
}

export function inspectProgressiveContextBundle(
  bundleDir: string,
  query: BundleInspectQuery,
): BundleInspectResult {
  const root = path.resolve(bundleDir);
  if (!fs.existsSync(root)) {
    return { ok: false, mode: query.mode, error: `分层包目录不存在：${root}` };
  }
  const rootRealPath = fs.realpathSync(root);
  const manifestPath = path.join(rootRealPath, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, mode: query.mode, error: `找不到 manifest.json：${manifestPath}` };
  }
  let manifest: ProgressiveContextBundleManifest;
  try {
    manifest = JSON.parse(
      fs.readFileSync(manifestPath, "utf8"),
    ) as ProgressiveContextBundleManifest;
  } catch (err) {
    return {
      ok: false,
      mode: query.mode,
      error: `manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const readBundleRelFile = (relPath: string): { ok: true; filePath: string; content: string } | { ok: false; error: string } => {
    const safePath = resolveSafePathInsideBundle(rootRealPath, relPath);
    if (!safePath) {
      return { ok: false, error: `安全校验失败：拒绝读取越界路径 "${relPath}"` };
    }
    if (!fs.existsSync(safePath)) {
      return { ok: false, error: `目标文件不存在：${relPath}` };
    }
    return { ok: true, filePath: safePath, content: fs.readFileSync(safePath, "utf8") };
  };

  if (query.mode === "condensed") {
    const read = readBundleRelFile(manifest.files.condensedContextPath);
    if (!read.ok) {
      return { ok: false, mode: "condensed", error: read.error };
    }
    return {
      ok: true,
      mode: "condensed",
      filePath: read.filePath,
      content: read.content,
    };
  }

  if (query.mode === "intent") {
    const read = readBundleRelFile(manifest.files.intentEvidencePath);
    if (!read.ok) {
      return { ok: false, mode: "intent", error: read.error };
    }
    return {
      ok: true,
      mode: "intent",
      filePath: read.filePath,
      content: read.content,
    };
  }

  if (query.mode === "group") {
    const entry = manifest.groupIndex.find((g) => g.groupId === query.groupId);
    if (!entry) {
      return {
        ok: false,
        mode: "group",
        error: `过程组 ${query.groupId} 不存在（可用：${manifest.groupIndex.map((g) => g.groupId).join(", ") || "无"}）`,
      };
    }
    const read = readBundleRelFile(entry.filePath);
    if (!read.ok) {
      return { ok: false, mode: "group", error: read.error };
    }
    return {
      ok: true,
      mode: "group",
      filePath: read.filePath,
      content: read.content,
    };
  }

  if (query.mode === "item") {
    if (
      query.offsetLines !== undefined &&
      (!Number.isInteger(query.offsetLines) || query.offsetLines < 0)
    ) {
      return {
        ok: false,
        mode: "item",
        error: `非法的 offsetLines 参数：必须为非负整数（收到 ${String(query.offsetLines)}）`,
      };
    }
    if (
      query.limitLines !== undefined &&
      (!Number.isInteger(query.limitLines) || query.limitLines <= 0)
    ) {
      return {
        ok: false,
        mode: "item",
        error: `非法的 limitLines 参数：必须为正整数（收到 ${String(query.limitLines)}）`,
      };
    }

    const entry = manifest.itemIndex.find((it) => it.itemId === query.itemId);
    if (!entry) {
      return {
        ok: false,
        mode: "item",
        error: `Level 2 条目 ${query.itemId} 不存在`,
      };
    }
    if (!entry.filePath || entry.omittedDueToBundleBudget) {
      return {
        ok: false,
        mode: "item",
        error: `条目 ${query.itemId} 因整包字节预算省略，请按原始字节区间 ${entry.startByteOffset}..${entry.endByteOffset} 回溯源 transcript`,
      };
    }
    const read = readBundleRelFile(entry.filePath);
    if (!read.ok) {
      return { ok: false, mode: "item", error: read.error };
    }
    const lines = read.content.split(/\r?\n/);
    const offset = query.offsetLines ?? 0;
    const limit = query.limitLines ?? lines.length;
    const sliced = lines.slice(offset, offset + limit).join("\n");
    return {
      ok: true,
      mode: "item",
      filePath: read.filePath,
      totalLines: lines.length,
      content: sliced,
    };
  }

  // mode === "search"：跨 Level 0 / Level 1 / Level 2 全文不区分大小写检索
  const needle = query.query.trim().toLowerCase();
  if (!needle) {
    return { ok: false, mode: "search", error: "搜索关键词不能为空" };
  }
  const maxMatches = query.maxMatches ?? 50;
  const searchFiles: string[] = [
    manifest.files.condensedContextPath,
    ...manifest.groupIndex.map((g) => g.filePath),
    ...manifest.itemIndex
      .map((it) => it.filePath)
      .filter((p): p is string => Boolean(p)),
  ];
  const matches: Array<{ filePath: string; lineNumber: number; lineText: string }> = [];

  for (const rel of searchFiles) {
    const safePath = resolveSafePathInsideBundle(rootRealPath, rel);
    if (!safePath || !fs.existsSync(safePath)) {
      continue;
    }
    const lines = fs.readFileSync(safePath, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.toLowerCase().includes(needle)) {
        matches.push({
          filePath: rel,
          lineNumber: i + 1,
          lineText: line.slice(0, 240),
        });
        if (matches.length >= maxMatches) {
          return { ok: true, mode: "search", matches };
        }
      }
    }
  }

  return { ok: true, mode: "search", matches };
}
