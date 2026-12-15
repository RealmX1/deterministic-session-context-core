/**
 * 适配器共享纯函数工具（零 node:* 依赖）。
 */

import { utf8ByteLength } from "../core/redaction-and-noise.ts";
import type {
  DispositionReasonCode,
  RawJsonlLineRecord,
  SourceSpan,
  ToolKind,
} from "../core/schema.ts";
import type { ParsedJsonlLine } from "./types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asTimestampIso(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // 兼容毫秒与秒级 epoch
    const ms = value > 1e12 ? value : value * 1000;
    try {
      return new Date(ms).toISOString();
    } catch {
      return null;
    }
  }
  return null;
}

/** 将 JSONL 全文按物理行切片，空行也保持物理 1-based 行号对齐，并记录 UTF-8 字节偏移。 */
export function parseRawJsonlLines(jsonlText: string): ParsedJsonlLine[] {
  const lines: ParsedJsonlLine[] = [];
  let offsetBytes = 0;
  let physicalLineNumber = 0;
  let pos = 0;
  const totalLen = jsonlText.length;

  while (pos <= totalLen) {
    const nlIndex = jsonlText.indexOf("\n", pos);
    const hasNewline = nlIndex !== -1;
    const rawSegment = hasNewline ? jsonlText.slice(pos, nlIndex) : jsonlText.slice(pos);
    const segmentWithNewline = hasNewline ? jsonlText.slice(pos, nlIndex + 1) : rawSegment;
    const byteLength = utf8ByteLength(rawSegment);
    const advanceBytes = utf8ByteLength(segmentWithNewline);

    physicalLineNumber += 1;
    const trimmed = rawSegment.trim();
    if (trimmed.length > 0) {
      let parsed: Record<string, unknown> | null = null;
      let parseError = false;
      let nonObjectJson = false;
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (isRecord(obj)) {
          parsed = obj;
        } else {
          parseError = true;
          nonObjectJson = true;
        }
      } catch {
        parseError = true;
      }
      lines.push({
        lineNumber: physicalLineNumber,
        byteOffset: offsetBytes,
        byteLength,
        rawLine: rawSegment,
        parseError,
        nonObjectJson,
        value: parsed,
      });
    }

    offsetBytes += advanceBytes;
    if (!hasNewline) {
      break;
    }
    pos = nlIndex + 1;
    if (pos === totalLen) {
      break;
    }
  }

  return lines;
}

export function buildParsedLineIndex(
  parsedLines: readonly ParsedJsonlLine[],
): Map<number, ParsedJsonlLine> {
  const map = new Map<number, ParsedJsonlLine>();
  for (const line of parsedLines) {
    map.set(line.lineNumber, line);
  }
  return map;
}

export function makeInitialRawLineRecord(
  line: ParsedJsonlLine,
  recordType: string,
  timestampIso: string | null,
): RawJsonlLineRecord {
  const preview = line.rawLine.replace(/\s+/g, " ").slice(0, 260);
  const parseReason: DispositionReasonCode = line.nonObjectJson
    ? "non_object_json_line"
    : "malformed_json_line";
  const initialReason: DispositionReasonCode = line.parseError ? parseReason : "unmapped_record";
  return {
    lineNumber: line.lineNumber,
    byteOffset: line.byteOffset,
    byteLength: line.byteLength,
    rawPreview: preview,
    parseError: line.parseError,
    recordType,
    timestampIso,
    classification: line.parseError ? "unparseable" : "unclassified",
    reasonCode: initialReason,
    unrecognizedContentBlocks: 0,
    disposition: "removed_noise_or_meta",
    dispositionReason: initialReason,
    dispositionDetail: line.parseError
      ? line.nonObjectJson
        ? "合法 JSON 但顶层非对象（数组或标量）"
        : "JSON 解析失败（常见于 transcript 末尾半截行）"
      : "未认领的原始记录（尚未映射到语义项或已知元数据白名单）",
    canonicalItemIds: [],
    groupId: null,
    level2ItemIds: [],
  };
}

export function claimRawLineAsMetadata(
  line: RawJsonlLineRecord,
  claim: {
    disposition: "removed_noise_or_meta" | "removed_duplicate_envelope";
    reasonCode: DispositionReasonCode;
    upstreamValue?: string;
    detail: string;
  },
): void {
  line.classification = "known_metadata";
  line.disposition = claim.disposition;
  line.reasonCode = claim.reasonCode;
  line.dispositionReason = claim.upstreamValue
    ? `${claim.reasonCode}:${claim.upstreamValue}`
    : claim.reasonCode;
  line.dispositionDetail = claim.detail;
}

export function markRawLineUnrecognized(
  line: RawJsonlLineRecord,
  upstreamValue: string | null,
  detail?: string,
): void {
  line.classification = "unclassified";
  line.disposition = "removed_noise_or_meta";
  line.reasonCode = "unmapped_record";
  line.dispositionReason = upstreamValue ? `unmapped_record:${upstreamValue}` : "unmapped_record";
  line.dispositionDetail =
    detail ?? `未识别的上游记录类型${upstreamValue ? ` (${upstreamValue})` : ""}`;
}

export function spanFromLines(
  parsedLinesOrIndex: readonly ParsedJsonlLine[] | ReadonlyMap<number, ParsedJsonlLine>,
  lineNumbers: readonly number[],
  locator: string,
): SourceSpan {
  if (lineNumbers.length === 0) {
    return {
      startLine: 0,
      endLine: 0,
      startByteOffset: 0,
      endByteOffset: 0,
      sourceLocator: locator,
    };
  }
  const byNo =
    parsedLinesOrIndex instanceof Map
      ? parsedLinesOrIndex
      : buildParsedLineIndex(parsedLinesOrIndex as readonly ParsedJsonlLine[]);
  let minLine = lineNumbers[0]!;
  let maxLine = lineNumbers[0]!;
  for (let i = 1; i < lineNumbers.length; i += 1) {
    const n = lineNumbers[i]!;
    if (n < minLine) minLine = n;
    if (n > maxLine) maxLine = n;
  }
  const first = byNo.get(minLine);
  const last = byNo.get(maxLine);
  return {
    startLine: minLine,
    endLine: maxLine,
    startByteOffset: first?.byteOffset ?? 0,
    endByteOffset: last ? last.byteOffset + last.byteLength : 0,
    sourceLocator: locator,
  };
}

export function classifyToolKind(toolName: string): ToolKind {
  const lower = (toolName || "").toLowerCase();
  if (
    lower === "askuserquestion" ||
    lower === "ask_question" ||
    lower === "request_user_input"
  ) {
    return "decision";
  }
  if (lower === "exitplanmode" || lower === "enterplanmode" || lower === "update_plan") {
    return "plan";
  }
  if (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "view_file_outline" ||
    lower === "read_notebook" ||
    lower === "cat"
  ) {
    return "read";
  }
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "grep_search" ||
    lower === "find_by_name" ||
    lower === "ripgrep" ||
    lower === "search" ||
    lower === "list_dir" ||
    lower === "ls"
  ) {
    return "search";
  }
  if (
    lower === "edit" ||
    lower === "edit_file" ||
    lower === "write" ||
    lower === "write_file" ||
    lower === "write_to_file" ||
    lower === "apply_patch" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "notebookedit"
  ) {
    return "edit";
  }
  if (
    lower === "bash" ||
    lower === "run_command" ||
    lower === "exec_command" ||
    lower === "shell" ||
    lower === "shell_command" ||
    lower === "terminal" ||
    lower === "exec" ||
    lower === "write_stdin"
  ) {
    return "command";
  }
  if (
    lower.includes("web") ||
    lower.includes("fetch") ||
    lower.includes("browser") ||
    lower.includes("search_web")
  ) {
    return "web";
  }
  if (
    lower === "agent" ||
    lower === "task" ||
    lower === "invoke_subagent" ||
    lower === "subagent" ||
    lower === "spawn_agent" ||
    lower === "send_message"
  ) {
    return "agent";
  }
  return "other";
}

export function extractTouchedFilesFromArgs(args: unknown): string[] {
  const files = new Set<string>();
  const pathKeys = new Set([
    "file_path",
    "filepath",
    "path",
    "Path",
    "AbsolutePath",
    "TargetFile",
    "target_file",
    "SearchPath",
    "notebook_path",
  ]);

  const visit = (node: unknown, depth: number): void => {
    if (depth > 3 || !node) {
      return;
    }
    if (typeof node === "string") {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 12)) {
        visit(item, depth + 1);
      }
      return;
    }
    if (isRecord(node)) {
      for (const [k, v] of Object.entries(node)) {
        if (pathKeys.has(k) && typeof v === "string" && v.trim()) {
          files.add(v.trim());
        } else if (typeof v === "object" && v !== null) {
          visit(v, depth + 1);
        }
      }
    }
  };
  visit(args, 0);
  return [...files];
}

export function basenameOfPath(filePath: string): string {
  const cleaned = filePath.replace(/\/+$/, "");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function summarizeToolTarget(toolName: string, args: unknown): string {
  const files = extractTouchedFilesFromArgs(args);
  if (files.length > 0) {
    const names = files.slice(0, 2).map(basenameOfPath).join(", ");
    return files.length > 2 ? `${names} 等 ${files.length} 个路径` : names;
  }
  if (isRecord(args)) {
    const cmd =
      asString(args.command) ??
      asString(args.CommandLine) ??
      asString(args.cmd) ??
      asString(args.pattern) ??
      asString(args.query) ??
      asString(args.url) ??
      asString(args.description) ??
      asString(args.toolSummary);
    if (cmd) {
      const compact = cmd.replace(/\s+/g, " ").trim();
      return compact.length > 84 ? `${compact.slice(0, 81)}...` : compact;
    }
  }
  if (typeof args === "string" && args.trim()) {
    const compact = args.replace(/\s+/g, " ").trim();
    return compact.length > 84 ? `${compact.slice(0, 81)}...` : compact;
  }
  return toolName;
}

/**
 * 将工具入参或输出转为文本；对原始字符串不提前截断（由 Level 2 clampLevel2Content 统一头尾截断并记录真实字节数），
 * 仅对极端超大对象序列化做头尾保留防 OOM 保护。
 */
export function stringifyCompact(value: unknown, maxObjectChars = 4_000_000): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    const raw = JSON.stringify(value, null, 2);
    if (raw.length <= maxObjectChars) {
      return raw;
    }
    const half = Math.floor(maxObjectChars / 2);
    return `${raw.slice(0, half)}\n...[middle omitted, total ${raw.length} chars]...\n${raw.slice(raw.length - half)}`;
  } catch {
    return String(value);
  }
}

/**
 * 在不破坏含逗号选项标签、也不从自然语言否定句内部误抓选项的前提下解析多选/单选回答：
 * 采用按分隔符边界的前缀贪婪匹配；未匹配到已知选项的片段全部归入 freeTextRemainder。
 */
export function matchOptionLabelsFromAnswerText(
  rawAnswer: string,
  options: ReadonlyArray<{ label: string }>,
  multiSelect: boolean,
): { selectedLabels: string[]; freeTextRemainder: string | null } {
  const trimmed = (rawAnswer || "").trim();
  if (!trimmed) {
    return { selectedLabels: [], freeTextRemainder: null };
  }
  const normalizeOpt = (s: string): string => s.replace(/^\(Recommended\)\s*/i, "").trim();

  // 1. 整串精确匹配单个选项
  for (const opt of options) {
    if (trimmed === opt.label || normalizeOpt(trimmed) === normalizeOpt(opt.label)) {
      return { selectedLabels: [opt.label], freeTextRemainder: null };
    }
  }

  if (!multiSelect) {
    return { selectedLabels: [], freeTextRemainder: trimmed };
  }

  if (options.length === 0) {
    const fallback = trimmed
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { selectedLabels: fallback, freeTextRemainder: null };
  }

  // 2. 多选前缀贪婪分词：只在当前分段起始处对齐已知选项（由长到短），且结束处必须是分隔符或结尾
  const candidates: Array<{ canonicalLabel: string; variant: string }> = [];
  for (const opt of options) {
    candidates.push({ canonicalLabel: opt.label, variant: opt.label });
    const norm = normalizeOpt(opt.label);
    if (norm && norm !== opt.label) {
      candidates.push({ canonicalLabel: opt.label, variant: norm });
    }
  }
  candidates.sort((a, b) => b.variant.length - a.variant.length);

  const selected: string[] = [];
  const freeSegments: string[] = [];
  let cursor = 0;
  const len = trimmed.length;

  const isSeparator = (ch: string): boolean =>
    ch === "," || ch === "，" || ch === ";" || ch === "；" || ch === "\n" || ch === "|";

  while (cursor < len) {
    while (cursor < len && (/\s/.test(trimmed[cursor]!) || isSeparator(trimmed[cursor]!))) {
      cursor += 1;
    }
    if (cursor >= len) {
      break;
    }

    let matchedCand: { canonicalLabel: string; variant: string } | null = null;
    for (const cand of candidates) {
      if (!trimmed.startsWith(cand.variant, cursor)) {
        continue;
      }
      const afterPos = cursor + cand.variant.length;
      if (afterPos === len) {
        matchedCand = cand;
        break;
      }
      // 跳过选项后的水平空白，检查是否紧跟明确分隔符或换行结束
      let probe = afterPos;
      while (probe < len && (trimmed[probe] === " " || trimmed[probe] === "\t" || trimmed[probe] === "\r")) {
        probe += 1;
      }
      if (probe === len || isSeparator(trimmed[probe]!)) {
        matchedCand = cand;
        break;
      }
    }

    if (matchedCand) {
      if (!selected.includes(matchedCand.canonicalLabel)) {
        selected.push(matchedCand.canonicalLabel);
      }
      cursor += matchedCand.variant.length;
      continue;
    }

    // 当前分段不是已知选项：消费至下一个强分隔符（逗号/分号/换行/竖线）并记为自由文本
    let nextSep = cursor;
    while (nextSep < len && !isSeparator(trimmed[nextSep]!)) {
      nextSep += 1;
    }
    const seg = trimmed.slice(cursor, nextSep).trim();
    if (seg) {
      freeSegments.push(seg);
    }
    cursor = nextSep + 1;
  }

  if (selected.length === 0) {
    // 有预设选项但一个都没对齐，整段视为自由回答而非拆分成选项
    return { selectedLabels: [], freeTextRemainder: trimmed };
  }

  return {
    selectedLabels: selected,
    freeTextRemainder: freeSegments.length > 0 ? freeSegments.join(", ") : null,
  };
}

export interface UnwrappedKanbanPrompt {
  preamble: string | null;
  taskBody: string;
}

/**
 * Kanban 启动任务时会在首条用户输入前注入 `# Kanban Task Workspace\n...\n# Task\n<真实任务>`。
 * 拆分出系统工作区引导（作为 system_event 留档），保留 `# Task` 后的真实用户请求。
 */
export function splitKanbanWorkspacePreamble(text: string): UnwrappedKanbanPrompt {
  const trimmed = text.trim();
  if (!trimmed.startsWith("# Kanban Task Workspace")) {
    return { preamble: null, taskBody: text };
  }
  const taskMarker = /\n#\s*Task\s*\n/;
  const match = taskMarker.exec(trimmed);
  if (!match) {
    return { preamble: null, taskBody: text };
  }
  const preamble = trimmed.slice(0, match.index).trim();
  const taskBody = trimmed.slice(match.index + match[0].length).trim();
  if (!taskBody) {
    return { preamble: null, taskBody: text };
  }
  return { preamble, taskBody };
}

export function summarizeReasoningText(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, ""))
      .find((l) => l.length > 0) ?? "推理过程";
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
}

export function isDecisionToolName(toolName: string): boolean {
  const lower = (toolName || "").toLowerCase();
  return (
    lower === "askuserquestion" ||
    lower === "ask_question" ||
    lower === "request_user_input" ||
    lower === "exitplanmode"
  );
}
