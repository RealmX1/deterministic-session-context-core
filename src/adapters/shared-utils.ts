/**
 * 适配器共享纯函数工具（零 node:* 依赖）。
 */

import { utf8ByteLength } from "../core/redaction-and-noise.ts";
import type { RawJsonlLineRecord, SourceSpan, ToolKind } from "../core/schema.ts";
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

/** 将 JSONL 全文按行切片，记录精确 1-based 行号与 UTF-8 字节偏移。 */
export function parseRawJsonlLines(jsonlText: string): ParsedJsonlLine[] {
  const lines: ParsedJsonlLine[] = [];
  let offsetBytes = 0;
  let lineNumber = 0;
  let pos = 0;
  const totalLen = jsonlText.length;

  while (pos <= totalLen) {
    const nlIndex = jsonlText.indexOf("\n", pos);
    const hasNewline = nlIndex !== -1;
    const rawSegment = hasNewline ? jsonlText.slice(pos, nlIndex) : jsonlText.slice(pos);
    const segmentWithNewline = hasNewline ? jsonlText.slice(pos, nlIndex + 1) : rawSegment;
    const byteLength = utf8ByteLength(rawSegment);
    const advanceBytes = utf8ByteLength(segmentWithNewline);

    const trimmed = rawSegment.trim();
    if (trimmed.length > 0) {
      lineNumber += 1;
      let parsed: Record<string, unknown> | null = null;
      let parseError = false;
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (isRecord(obj)) {
          parsed = obj;
        } else {
          parseError = true;
        }
      } catch {
        parseError = true;
      }
      lines.push({
        lineNumber,
        byteOffset: offsetBytes,
        byteLength,
        rawLine: rawSegment,
        parseError,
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

export function makeInitialRawLineRecord(
  line: ParsedJsonlLine,
  recordType: string,
  timestampIso: string | null,
): RawJsonlLineRecord {
  const preview = line.rawLine.replace(/\s+/g, " ").slice(0, 260);
  return {
    lineNumber: line.lineNumber,
    byteOffset: line.byteOffset,
    byteLength: line.byteLength,
    rawPreview: preview,
    parseError: line.parseError,
    recordType,
    timestampIso,
    disposition: line.parseError ? "removed_noise_or_meta" : "removed_noise_or_meta",
    dispositionReason: line.parseError ? "malformed_json_line" : "unmapped_metadata_record",
    dispositionDetail: line.parseError
      ? "JSON 解析失败（常见于 transcript 末尾半截行）"
      : "未映射的宿主元数据或生命周期记录",
    canonicalItemIds: [],
    groupId: null,
    level2ItemIds: [],
  };
}

export function spanFromLines(
  parsedLines: readonly ParsedJsonlLine[],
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
  const byNo = new Map<number, ParsedJsonlLine>();
  for (const l of parsedLines) {
    byNo.set(l.lineNumber, l);
  }
  const sorted = [...lineNumbers].sort((a, b) => a - b);
  const first = byNo.get(sorted[0]!);
  const last = byNo.get(sorted[sorted.length - 1]!);
  return {
    startLine: sorted[0]!,
    endLine: sorted[sorted.length - 1]!,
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

export function stringifyCompact(value: unknown, maxChars = 64000): string {
  if (typeof value === "string") {
    return value.length > maxChars ? `${value.slice(0, maxChars)}\n...[truncated]` : value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    const raw = JSON.stringify(value, null, 2);
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...[truncated]` : raw;
  } catch {
    return String(value);
  }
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
