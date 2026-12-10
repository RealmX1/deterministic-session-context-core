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
import { redactSecrets, utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  HarnessKind,
  SessionExtractionTrace,
  StrictIntentEvidenceProjection,
} from "../core/schema.ts";
import {
  renderActivityGroupLevel1Markdown,
  truncateUtf8ByBytes,
  type OmittedLevel2ItemRange,
} from "../core/timeline-and-projections.ts";

export const DEFAULT_BUNDLE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB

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
  kind: "tool_step" | "reasoning_block" | "narrative_overflow";
  title: string;
  startLine: number;
  endLine: number;
  startByteOffset: number;
  endByteOffset: number;
  byteLength: number;
  truncated: boolean;
  omittedDueToBundleBudget: boolean;
}

export interface ProgressiveContextBundleManifest {
  schemaVersion: "1.0";
  generatedAtIso: string;
  harness: HarnessKind;
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  modelId: string | null;
  sourceFile: string;
  asOfTimestampIso: string | null;
  completeness: "complete" | "partial_with_known_structural_gaps";
  knownStructuralGaps: string[];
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
      parsed.schemaVersion === "1.0" &&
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
    throw new Error(
      "安全约束：materializeProgressiveContextBundle 强制要求 redactSecrets=true，禁止将未脱敏上下文包落盘。",
    );
  }

  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
  if (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new Error(`非法的 maxTotalBytes 预算值: ${String(maxTotalBytes)}`);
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

  // 防御性脱敏兜底（幂等）
  const condensedRel = "00-condensed-context.md";
  let condensedContent = redactSecrets(trace.condensed.renderedMarkdown).text;
  let condensedBytes = utf8ByteLength(condensedContent);

  const intentRel = "01-intent-evidence.json";
  let intentJson = redactSecrets(JSON.stringify(trace.strictIntent, null, 2) + "\n").text;
  let intentBytes = utf8ByteLength(intentJson);

  const redactedL2Contents = trace.condensed.level2Items.map((item) => ({
    item,
    content: redactSecrets(item.content).text,
  }));
  const l2BytesList = redactedL2Contents.map((entry) => utf8ByteLength(entry.content));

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
    summaryLine: group.summaryLine,
  }));

  const buildManifestObject = (
    itemIndex: BundleItemManifestEntry[],
    totalBundleWrittenBytes: number,
    omittedCount: number,
  ): ProgressiveContextBundleManifest => ({
    schemaVersion: "1.0",
    generatedAtIso: options?.generatedAtIso ?? new Date().toISOString(),
    harness: trace.metadata.harness,
    sessionId: trace.metadata.sessionId,
    cwd: trace.metadata.cwd,
    gitBranch: trace.metadata.gitBranch,
    modelId: trace.metadata.modelId,
    sourceFile: trace.metadata.sourceFile,
    asOfTimestampIso: trace.metadata.endedAtIso,
    completeness: trace.strictIntent.completeness,
    knownStructuralGaps: trace.metadata.knownStructuralGaps,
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

    const draftItemIndex: BundleItemManifestEntry[] = redactedL2Contents.map(({ item }) => {
      const isOmitted = omittedSet.has(item.itemId);
      return {
        itemId: item.itemId,
        groupId: item.groupId,
        filePath: isOmitted ? null : `items/${item.itemId}.txt`,
        kind: item.kind,
        title: item.title,
        startLine: item.startLine,
        endLine: item.endLine,
        startByteOffset: item.startByteOffset,
        endByteOffset: item.endByteOffset,
        byteLength: item.byteLength,
        truncated: item.truncated,
        omittedDueToBundleBudget: isOmitted,
      };
    });
    const estManifestBytes = utf8ByteLength(
      JSON.stringify(buildManifestObject(draftItemIndex, maxTotalBytes, omittedSet.size), null, 2) +
        "\n",
    );

    const fixedBytes = condensedBytes + intentBytes + groupsBytes + estManifestBytes;
    const nextOmittedSet = new Set<string>();
    let keptL2Bytes = 0;

    for (let i = 0; i < redactedL2Contents.length; i += 1) {
      const { item } = redactedL2Contents[i]!;
      const itemBytes = l2BytesList[i]!;
      if (fixedBytes + keptL2Bytes + itemBytes > maxTotalBytes) {
        nextOmittedSet.add(item.itemId);
      } else {
        keptL2Bytes += itemBytes;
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

      itemIndex = redactedL2Contents.map(({ item }) => {
        const isOmitted = omittedSet.has(item.itemId);
        return {
          itemId: item.itemId,
          groupId: item.groupId,
          filePath: isOmitted ? null : `items/${item.itemId}.txt`,
          kind: item.kind,
          title: item.title,
          startLine: item.startLine,
          endLine: item.endLine,
          startByteOffset: item.startByteOffset,
          endByteOffset: item.endByteOffset,
          byteLength: item.byteLength,
          truncated: item.truncated,
          omittedDueToBundleBudget: isOmitted,
        };
      });

      const preliminaryManifestBytes = utf8ByteLength(
        JSON.stringify(buildManifestObject(itemIndex, maxTotalBytes, omittedSet.size), null, 2) + "\n",
      );

      // 硬执行整包 maxTotalBytes 上限：若固定内容（超大单条消息等）本身已超预算，按比例合法压缩 L0/intent/L1
      if (condensedBytes + intentBytes + finalGroupsBytes + keptL2Bytes + preliminaryManifestBytes > maxTotalBytes) {
        const availForBodies = maxTotalBytes - preliminaryManifestBytes - keptL2Bytes - 32;
        if (availForBodies < 256) {
          throw new Error(
            `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 过小，不足以容纳合法 manifest.json（约 ${preliminaryManifestBytes} bytes）与基础索引文件。`,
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

      const bodyBytesWithoutManifest = condensedBytes + intentBytes + finalGroupsBytes + keptL2Bytes;
      const preliminaryManifest = buildManifestObject(
        itemIndex,
        bodyBytesWithoutManifest,
        omittedSet.size,
      );
      const manifestSize = utf8ByteLength(JSON.stringify(preliminaryManifest, null, 2) + "\n");
      totalWrittenBytes = bodyBytesWithoutManifest + manifestSize;
      manifestJson =
        JSON.stringify(buildManifestObject(itemIndex, totalWrittenBytes, omittedSet.size), null, 2) +
        "\n";
      const exactManifestBytes = utf8ByteLength(manifestJson);
      totalWrittenBytes = bodyBytesWithoutManifest + exactManifestBytes;
      manifestJson =
        JSON.stringify(buildManifestObject(itemIndex, totalWrittenBytes, omittedSet.size), null, 2) +
        "\n";

      // 终检：若仍因数字宽度微超预算，对 condensedContent 再精确裁去差额
      const finalTotal = bodyBytesWithoutManifest + utf8ByteLength(manifestJson);
      if (finalTotal > maxTotalBytes) {
        const overflow = finalTotal - maxTotalBytes + 16;
        if (condensedBytes > overflow + 32) {
          condensedContent = clampMarkdownToBytes(
            condensedContent,
            condensedBytes - overflow,
            condensedRel,
          );
          condensedBytes = utf8ByteLength(condensedContent);
          const adjustedBody = condensedBytes + intentBytes + finalGroupsBytes + keptL2Bytes;
          totalWrittenBytes = adjustedBody + utf8ByteLength(manifestJson);
          manifestJson =
            JSON.stringify(buildManifestObject(itemIndex, totalWrittenBytes, omittedSet.size), null, 2) +
            "\n";
        } else {
          throw new Error(
            `整包预算 maxTotalBytes (${maxTotalBytes} bytes) 不足以容纳最小合法分层包（需要 ${finalTotal} bytes）。`,
          );
        }
      }
      break;
    }
  }

  // 所有规划校验通过后再落盘，保证失败时不破坏现有目录
  fs.mkdirSync(groupsDir, { recursive: true });
  fs.mkdirSync(itemsDir, { recursive: true });

  if (existingControlled) {
    // 仅清理本工具管理的 ag-*.md 与 item-*.txt 旧产物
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

  fs.writeFileSync(path.join(resolvedOut, condensedRel), condensedContent, "utf8");
  fs.writeFileSync(path.join(resolvedOut, intentRel), intentJson, "utf8");

  for (const group of trace.condensed.activityGroups) {
    const rel = `groups/${group.groupId}.md`;
    fs.writeFileSync(path.join(resolvedOut, rel), renderedGroupMarkdowns.get(group.groupId)!, "utf8");
  }

  for (const { item, content } of redactedL2Contents) {
    if (omittedSet.has(item.itemId)) {
      continue;
    }
    const rel = `items/${item.itemId}.txt`;
    fs.writeFileSync(path.join(resolvedOut, rel), content, "utf8");
  }

  fs.writeFileSync(path.join(resolvedOut, "manifest.json"), manifestJson, "utf8");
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
