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
import { sha256Digest } from "../core/crypto-and-canonical-json.ts";
import { DsccError } from "../core/errors.ts";
import { redactSecrets, utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  AdapterDiagnostic,
  Digest,
  HarnessKind,
  Level2HeavyItem,
  SessionExtractionTrace,
  SourceConflictRecord,
  StrictIntentEvidenceProjection,
  TranscriptDialect,
} from "../core/schema.ts";
import {
  renderActivityGroupLevel1Markdown,
  truncateUtf8ByBytes,
  type OmittedLevel2ItemRange,
} from "../core/timeline-and-projections.ts";
import {
  computeBundleRootDigest,
  extractManifestCoreForRootDigest,
  verifyProgressiveContextBundle,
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
  groupIndex: BundleGroupManifestEntry[];
  itemIndex: BundleItemManifestEntry[];
}

export interface MaterializeBundleOptions {
  maxTotalBytes?: number;
  generatedAtIso?: string;
  allowUnresolvedConflicts?: boolean;
}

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

function clampMarkdownToBytes(markdown: string, maxBytes: number, label: string): string {
  if (utf8ByteLength(markdown) <= maxBytes) {
    return markdown;
  }
  const notice = `\n\n...[TRUNCATED: ${label} 超出整包预算上限，已按 ${maxBytes} bytes 截断保留前缀]...\n`;
  const noticeBytes = utf8ByteLength(notice);
  if (maxBytes <= noticeBytes + 8) {
    return truncateUtf8ByBytes(markdown, maxBytes);
  }
  return truncateUtf8ByBytes(markdown, maxBytes - noticeBytes) + notice;
}

function clampStrictIntentJsonToBytes(
  intent: StrictIntentEvidenceProjection,
  maxBytes: number,
): string {
  const full = redactSecrets(JSON.stringify(intent, null, 2) + "\n").text;
  if (utf8ByteLength(full) <= maxBytes) {
    return full;
  }

  const gapNote = `因整包字节预算上限（${maxBytes} bytes 配额），部分超长严格意图信号正文已截断或裁剪`;
  const baseGaps = intent.knownStructuralGaps.includes(gapNote)
    ? [...intent.knownStructuralGaps]
    : [...intent.knownStructuralGaps, gapNote];

  // 逐级收紧单条 signal.text 长度，保持 01-intent-evidence.json 为严格合法 JSON
  for (const textCap of [8192, 2048, 512, 160]) {
    const shrunk: StrictIntentEvidenceProjection = {
      ...intent,
      completeness: "partial_with_known_structural_gaps",
      knownStructuralGaps: baseGaps,
      signals: intent.signals.map((sig) => ({
        ...sig,
        text:
          utf8ByteLength(sig.text) > textCap
            ? `${truncateUtf8ByBytes(sig.text, textCap)}...(budget truncated)`
            : sig.text,
      })),
      handoverIntentSummary: {
        ...intent.handoverIntentSummary,
        topHumanDirectives: intent.handoverIntentSummary.topHumanDirectives.map((d) =>
          truncateUtf8ByBytes(d, Math.min(textCap, 160)),
        ),
      },
    };
    const serialized = redactSecrets(JSON.stringify(shrunk, null, 2) + "\n").text;
    if (utf8ByteLength(serialized) <= maxBytes) {
      return serialized;
    }
  }

  // 若信号条数本身仍然超配额，二分保留尽可能多的前缀信号
  let lo = 0;
  let hi = intent.signals.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate: StrictIntentEvidenceProjection = {
      ...intent,
      completeness: "partial_with_known_structural_gaps",
      knownStructuralGaps: baseGaps,
      signals: intent.signals.slice(0, mid).map((sig) => ({
        ...sig,
        text: truncateUtf8ByBytes(sig.text, 120),
      })),
      handoverIntentSummary: {
        ...intent.handoverIntentSummary,
        topHumanDirectives: intent.handoverIntentSummary.topHumanDirectives
          .slice(0, 4)
          .map((d) => truncateUtf8ByBytes(d, 100)),
      },
    };
    const serialized = redactSecrets(JSON.stringify(candidate, null, 2) + "\n").text;
    if (utf8ByteLength(serialized) <= maxBytes) {
      best = serialized;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || redactSecrets(JSON.stringify({ schemaVersion: "1.0", completeness: "partial_with_known_structural_gaps", signals: [] }) + "\n").text;
}

export function materializeProgressiveContextBundle(
  trace: SessionExtractionTrace,
  outputDir: string,
  options?: MaterializeBundleOptions,
): ProgressiveContextBundleManifest {
  if (!trace.options.redactSecrets) {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      "安全约束：materializeProgressiveContextBundle 强制要求 redactSecrets=true，禁止将未脱敏上下文包落盘。",
    );
  }

  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
  if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      `非法的 maxTotalBytes 预算值: ${String(maxTotalBytes)}`,
    );
  }

  const allowUnresolvedConflicts = options?.allowUnresolvedConflicts === true;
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

  const generatedAtIso = options?.generatedAtIso ?? new Date().toISOString();

  // 防御性脱敏兜底（幂等）
  const condensedRel = "00-condensed-context.md";
  let condensedContent = redactSecrets(trace.condensed.renderedMarkdown).text;
  let condensedBytes = utf8ByteLength(condensedContent);

  const intentRel = "01-intent-evidence.json";
  let intentJson = redactSecrets(JSON.stringify(trace.strictIntent, null, 2) + "\n").text;
  let intentBytes = utf8ByteLength(intentJson);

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

  const buildManifestObject = (
    itemIndex: BundleItemManifestEntry[],
    totalBundleWrittenBytes: number,
    omittedCount: number,
    verifiedLevel2BodyCount: number,
    bundleRootDigest: Digest,
  ): ProgressiveContextBundleManifest => ({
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
    completeness: trace.strictIntent.completeness,
    knownStructuralGaps: trace.metadata.knownStructuralGaps.map((g) => redactSecrets(g).text),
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
    groupIndex,
    itemIndex,
  });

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

  const finalizeManifestAndRootDigest = (
    itemIndex: BundleItemManifestEntry[],
    omittedCount: number,
    renderedGroupMarkdowns: ReadonlyMap<string, string>,
    omittedSet: ReadonlySet<string>,
  ): { manifestJson: string; totalWrittenBytes: number; verifiedCount: number } => {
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

    let manifestJson =
      JSON.stringify(
        buildManifestObject(itemIndex, bodyBytesWithoutManifest, omittedCount, verifiedCount, rootDigest),
        null,
        2,
      ) + "\n";
    let totalWrittenBytes = bodyBytesWithoutManifest + utf8ByteLength(manifestJson);
    manifestJson =
      JSON.stringify(
        buildManifestObject(itemIndex, totalWrittenBytes, omittedCount, verifiedCount, rootDigest),
        null,
        2,
      ) + "\n";
    totalWrittenBytes = bodyBytesWithoutManifest + utf8ByteLength(manifestJson);
    manifestJson =
      JSON.stringify(
        buildManifestObject(itemIndex, totalWrittenBytes, omittedCount, verifiedCount, rootDigest),
        null,
        2,
      ) + "\n";
    return { manifestJson, totalWrittenBytes, verifiedCount };
  };

  // 两阶段规划整包预算（含 L0 + intent + L1 groups + manifest + L2 items），先定省略清单再渲染 L1，杜绝死链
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
    const estManifestBytes = utf8ByteLength(
      JSON.stringify(
        buildManifestObject(
          draftItemIndex,
          maxTotalBytes,
          omittedSet.size,
          redactedL2Contents.length - omittedSet.size,
          ZERO_DIGEST,
        ),
        null,
        2,
      ) + "\n",
    );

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

    // 紧预算单/全 L2 合法截断保护：若预算迫使所有 L2 都被省略，但仍足以容纳至少 1 条经合法截断的
    // 真实证据正文（>= 256 bytes）+ 最小合法固定文件，优先截断保留首条可验证 L2，绝不静默产出 0 L2。
    if (
      nextOmittedSet.size === redactedL2Contents.length &&
      redactedL2Contents.length > 0
    ) {
      const firstEvidence = redactedL2Contents.find((e) => e.item.evidenceBearing);
      if (firstEvidence) {
        const minL2Quota = Math.min(
          firstEvidence.byteLength,
          Math.max(256, Math.floor((maxTotalBytes - estManifestBytes) * 0.2)),
        );
        if (minL2Quota >= 128 && maxTotalBytes - estManifestBytes - minL2Quota >= 512) {
          const clampedBody = clampMarkdownToBytes(
            firstEvidence.content,
            minL2Quota,
            `items/${firstEvidence.item.itemId}.txt`,
          );
          firstEvidence.content = clampedBody;
          firstEvidence.byteLength = utf8ByteLength(clampedBody);
          firstEvidence.truncated = true;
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
      for (const { item } of redactedL2Contents) {
        if (omittedSet.has(item.itemId)) {
          finalOmittedMap.set(item.itemId, {
            startByteOffset: item.startByteOffset,
            endByteOffset: item.endByteOffset,
          });
        }
      }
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

      const preliminaryManifestBytes = utf8ByteLength(
        JSON.stringify(
          buildManifestObject(itemIndex, maxTotalBytes, omittedSet.size, keptCountNow, ZERO_DIGEST),
          null,
          2,
        ) + "\n",
      );

      // 硬执行整包 maxTotalBytes 上限：若固定内容（超大单条消息等）本身已超预算，按比例合法压缩 L0/intent/L1
      if (condensedBytes + intentBytes + finalGroupsBytes + keptBytesNow + preliminaryManifestBytes > maxTotalBytes) {
        const availForBodies = maxTotalBytes - preliminaryManifestBytes - keptBytesNow - 64;
        if (availForBodies < 256) {
          throw new DsccError(
            "E_NO_MATERIALIZED_L2",
            `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 过小，不足以容纳合法 manifest.json（约 ${preliminaryManifestBytes} bytes）、基础索引与至少 1 条可验证 L2 正文`,
          );
        }
        const groupQuotaTotal =
          trace.condensed.activityGroups.length > 0 ? Math.floor(availForBodies * 0.2) : 0;
        const intentQuota = Math.floor(availForBodies * 0.35);
        const condensedQuota = Math.max(
          128,
          availForBodies - intentQuota - groupQuotaTotal,
        );

        condensedContent = clampMarkdownToBytes(condensedContent, condensedQuota, condensedRel);
        condensedBytes = utf8ByteLength(condensedContent);

        intentJson = clampStrictIntentJsonToBytes(trace.strictIntent, intentQuota);
        intentBytes = utf8ByteLength(intentJson);

        if (trace.condensed.activityGroups.length > 0 && finalGroupsBytes > groupQuotaTotal) {
          const perGroupQuota = Math.max(
            64,
            Math.floor(groupQuotaTotal / trace.condensed.activityGroups.length),
          );
          finalGroupsBytes = 0;
          for (const group of trace.condensed.activityGroups) {
            const clampedMd = clampMarkdownToBytes(
              renderedGroupMarkdowns.get(group.groupId)!,
              perGroupQuota,
              `groups/${group.groupId}.md`,
            );
            renderedGroupMarkdowns.set(group.groupId, clampedMd);
            finalGroupsBytes += utf8ByteLength(clampedMd);
          }
        }
      }

      let finalized = finalizeManifestAndRootDigest(
        itemIndex,
        omittedSet.size,
        renderedGroupMarkdowns,
        omittedSet,
      );
      manifestJson = finalized.manifestJson;
      totalWrittenBytes = finalized.totalWrittenBytes;

      // 终检：若仍因数字宽度微超预算，对 condensedContent 再精确裁去差额并重算 bundleRootDigest
      if (totalWrittenBytes > maxTotalBytes) {
        const overflow = totalWrittenBytes - maxTotalBytes + 32;
        if (condensedBytes > overflow + 32) {
          condensedContent = clampMarkdownToBytes(
            condensedContent,
            condensedBytes - overflow,
            condensedRel,
          );
          condensedBytes = utf8ByteLength(condensedContent);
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
            "E_NO_MATERIALIZED_L2",
            `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 不足以容纳最小合法分层包（需要 ${totalWrittenBytes} bytes）`,
          );
        }
      }
      break;
    }
  }

  // PR-1 Staging 原子发布 + 写后校验：先写同级临时 staging 目录（不把 staging 名写入任何 canonical 文件），
  // 通过 verifyProgressiveContextBundle 后再原子发布，确保失败时不损坏目标目录已有有效 bundle。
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

    // 写后完整复核（含 assertPublishable、每文件 SHA-256、无悬空 Read、bundleRootDigest）
    verifyProgressiveContextBundle(stagingDir, {
      expectedSourceDigest: trace.metadata.sourceDigest,
      expectedParserVersion: trace.metadata.parserVersion,
      allowUnresolvedConflicts,
    });

    if (!fs.existsSync(resolvedOut)) {
      fs.renameSync(stagingDir, resolvedOut);
    } else {
      fs.mkdirSync(groupsDir, { recursive: true });
      fs.mkdirSync(itemsDir, { recursive: true });

      if (existingControlled) {
        // 仅清理本工具管理的 ag-*.md 与 item-*.txt 旧产物，保留用户自建非托管文件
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
      // manifest.json 最后落盘，作为完整包提交点
      fs.renameSync(path.join(stagingDir, "manifest.json"), path.join(resolvedOut, "manifest.json"));
    }
  } finally {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  return JSON.parse(manifestJson) as ProgressiveContextBundleManifest;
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
