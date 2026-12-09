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
import { utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  HarnessKind,
  SessionExtractionTrace,
} from "../core/schema.ts";
import { renderActivityGroupLevel1Markdown } from "../core/timeline-and-projections.ts";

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

export function materializeProgressiveContextBundle(
  trace: SessionExtractionTrace,
  outputDir: string,
  options?: MaterializeBundleOptions,
): ProgressiveContextBundleManifest {
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
  const resolvedOut = path.resolve(outputDir);
  const groupsDir = path.join(resolvedOut, "groups");
  const itemsDir = path.join(resolvedOut, "items");

  fs.mkdirSync(groupsDir, { recursive: true });
  fs.mkdirSync(itemsDir, { recursive: true });

  let writtenBytes = 0;

  // Level 0 主干 Markdown
  const condensedRel = "00-condensed-context.md";
  const condensedContent = trace.condensed.renderedMarkdown;
  fs.writeFileSync(path.join(resolvedOut, condensedRel), condensedContent, "utf8");
  writtenBytes += utf8ByteLength(condensedContent);

  // Projection 3 严格用户意图证据 JSON
  const intentRel = "01-intent-evidence.json";
  const intentJson = JSON.stringify(trace.strictIntent, null, 2) + "\n";
  fs.writeFileSync(path.join(resolvedOut, intentRel), intentJson, "utf8");
  writtenBytes += utf8ByteLength(intentJson);

  // Level 1 过程组 Markdown（直接内联过渡句与被折叠分析段落正文 + 工具/推理骨架）
  const groupIndex: BundleGroupManifestEntry[] = [];
  for (const group of trace.condensed.activityGroups) {
    const rel = `groups/${group.groupId}.md`;
    const md = renderActivityGroupLevel1Markdown(group);
    fs.writeFileSync(path.join(resolvedOut, rel), md, "utf8");
    writtenBytes += utf8ByteLength(md);
    groupIndex.push({
      groupId: group.groupId,
      filePath: rel,
      turnNumber: group.turnNumber,
      startLine: group.startLine,
      endLine: group.endLine,
      narrativeCount: group.counts.narrativeCount,
      substantiveFoldedCount: group.counts.substantiveFoldedCount,
      skeletonCount: group.level1SkeletonItems.length,
      rawBytes: group.rawBytes,
      summaryLine: group.summaryLine,
    });
  }

  // Level 2 重负载原文（严格遵守整包 16 MiB 预算）
  const itemIndex: BundleItemManifestEntry[] = [];
  let omittedCount = 0;
  for (const item of trace.condensed.level2Items) {
    const itemBytes = utf8ByteLength(item.content);
    if (writtenBytes + itemBytes > maxTotalBytes) {
      omittedCount += 1;
      itemIndex.push({
        itemId: item.itemId,
        groupId: item.groupId,
        filePath: null,
        kind: item.kind,
        title: item.title,
        startLine: item.startLine,
        endLine: item.endLine,
        startByteOffset: item.startByteOffset,
        endByteOffset: item.endByteOffset,
        byteLength: item.byteLength,
        truncated: item.truncated,
        omittedDueToBundleBudget: true,
      });
      continue;
    }

    const rel = `items/${item.itemId}.txt`;
    fs.writeFileSync(path.join(resolvedOut, rel), item.content, "utf8");
    writtenBytes += itemBytes;
    itemIndex.push({
      itemId: item.itemId,
      groupId: item.groupId,
      filePath: rel,
      kind: item.kind,
      title: item.title,
      startLine: item.startLine,
      endLine: item.endLine,
      startByteOffset: item.startByteOffset,
      endByteOffset: item.endByteOffset,
      byteLength: item.byteLength,
      truncated: item.truncated,
      omittedDueToBundleBudget: false,
    });
  }

  const manifest: ProgressiveContextBundleManifest = {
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
      totalBundleWrittenBytes: writtenBytes,
      omittedLevel2ItemCount: omittedCount,
    },
    groupIndex,
    itemIndex,
  };

  fs.writeFileSync(
    path.join(resolvedOut, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );

  return manifest;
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
  const manifestPath = path.join(root, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, mode: query.mode, error: `找不到 manifest.json：${manifestPath}` };
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as ProgressiveContextBundleManifest;

  if (query.mode === "condensed") {
    const filePath = path.join(root, manifest.files.condensedContextPath);
    return {
      ok: true,
      mode: "condensed",
      filePath,
      content: fs.readFileSync(filePath, "utf8"),
    };
  }

  if (query.mode === "intent") {
    const filePath = path.join(root, manifest.files.intentEvidencePath);
    return {
      ok: true,
      mode: "intent",
      filePath,
      content: fs.readFileSync(filePath, "utf8"),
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
    const filePath = path.join(root, entry.filePath);
    return {
      ok: true,
      mode: "group",
      filePath,
      content: fs.readFileSync(filePath, "utf8"),
    };
  }

  if (query.mode === "item") {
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
    const filePath = path.join(root, entry.filePath);
    const full = fs.readFileSync(filePath, "utf8");
    const lines = full.split(/\r?\n/);
    const offset = Math.max(0, query.offsetLines ?? 0);
    const limit = query.limitLines ?? lines.length;
    const sliced = lines.slice(offset, offset + limit).join("\n");
    return {
      ok: true,
      mode: "item",
      filePath,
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
    const fullPath = path.join(root, rel);
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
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
