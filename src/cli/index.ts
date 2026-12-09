#!/usr/bin/env node
/**
 * deterministic-session-context Headless CLI（Node 侧入口）。
 *
 * 子命令：
 *   extract                提取单个 transcript（condensed / intent / trace / markdown）
 *   materialize-bundle     物化人机同构 3 级分层上下文包
 *   inspect-bundle         只读逐级下探已落盘的分层包（level / group / item / search）
 *   discover-local-sessions 只读扫描本机 5 家 Harness 会话并反查本地 Kanban 任务名
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseTranscriptWithAdapter } from "../adapters/detect-harness.ts";
import {
  inspectProgressiveContextBundle,
  materializeProgressiveContextBundle,
} from "../bundle/progressive-context-bundle.ts";
import type { HarnessKind, ProjectionOptions } from "../core/schema.ts";
import { buildSessionExtractionTrace } from "../core/timeline-and-projections.ts";

export interface DiscoveredLocalSession {
  harness: HarnessKind;
  filePath: string;
  fileSizeBytes: number;
  modifiedAtIso: string;
  sessionIdHint: string;
  kanbanWorkspaceId: string | null;
  kanbanTaskId: string | null;
  kanbanTaskTitle: string | null;
}

interface KanbanTaskLookupInfo {
  workspaceId: string;
  taskId: string;
  taskTitle: string;
}

function buildKanbanSessionLookupIndex(homeDir: string): {
  byTranscriptPath: Map<string, KanbanTaskLookupInfo>;
  byNativeSessionId: Map<string, KanbanTaskLookupInfo>;
} {
  const byTranscriptPath = new Map<string, KanbanTaskLookupInfo>();
  const byNativeSessionId = new Map<string, KanbanTaskLookupInfo>();
  const workspacesRoot = path.join(homeDir, ".cline", "kanban", "workspaces");
  if (!fs.existsSync(workspacesRoot)) {
    return { byTranscriptPath, byNativeSessionId };
  }

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(workspacesRoot, { withFileTypes: true });
  } catch {
    return { byTranscriptPath, byNativeSessionId };
  }

  for (const wsEntry of entries) {
    if (!wsEntry.isDirectory()) {
      continue;
    }
    const workspaceId = wsEntry.name;
    const wsDir = path.join(workspacesRoot, workspaceId);
    const boardPath = path.join(wsDir, "board.json");
    const sessionsPath = path.join(wsDir, "sessions.json");
    if (!fs.existsSync(boardPath) || !fs.existsSync(sessionsPath)) {
      continue;
    }

    try {
      const board = JSON.parse(fs.readFileSync(boardPath, "utf8")) as {
        columns?: Array<{ cards?: Array<{ id?: string; title?: string; prompt?: string }> }>;
      };
      const titleByTaskId = new Map<string, string>();
      for (const col of board.columns ?? []) {
        for (const card of col.cards ?? []) {
          if (typeof card.id === "string") {
            const title =
              (typeof card.title === "string" && card.title.trim()) ||
              (typeof card.prompt === "string" ? card.prompt.trim().slice(0, 72) : card.id);
            titleByTaskId.set(card.id, title);
          }
        }
      }

      const sessions = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<
        string,
        {
          taskId?: string;
          agentNativeConversationSessionIdentity?: {
            nativeSessionId?: string;
            transcriptPath?: string;
          } | null;
        }
      >;
      for (const sess of Object.values(sessions)) {
        const taskId = typeof sess?.taskId === "string" ? sess.taskId : null;
        if (!taskId) {
          continue;
        }
        const info: KanbanTaskLookupInfo = {
          workspaceId,
          taskId,
          taskTitle: titleByTaskId.get(taskId) ?? `Task ${taskId}`,
        };
        const ident = sess.agentNativeConversationSessionIdentity;
        if (ident && typeof ident.transcriptPath === "string" && ident.transcriptPath) {
          byTranscriptPath.set(ident.transcriptPath, info);
        }
        if (ident && typeof ident.nativeSessionId === "string" && ident.nativeSessionId) {
          byNativeSessionId.set(ident.nativeSessionId, info);
        }
      }
    } catch {
      // 只读索引容错，忽略损坏或并发写入中的本地 board
    }
  }

  return { byTranscriptPath, byNativeSessionId };
}

function collectFilesRecursively(
  dir: string,
  predicate: (fullPath: string) => boolean,
  maxDepth: number,
  out: string[] = [],
): string[] {
  if (maxDepth < 0 || !fs.existsSync(dir)) {
    return out;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(full, predicate, maxDepth - 1, out);
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

export function discoverLocalHarnessSessions(options?: {
  homeDir?: string;
  limitPerHarness?: number;
}): DiscoveredLocalSession[] {
  const home = options?.homeDir ?? os.homedir();
  const limit = options?.limitPerHarness ?? 10;
  const lookup = buildKanbanSessionLookupIndex(home);

  const candidatesByHarness: Record<HarnessKind, string[]> = {
    claude: collectFilesRecursively(
      path.join(home, ".claude", "projects"),
      (p) => p.endsWith(".jsonl") && !p.includes(`${path.sep}subagents${path.sep}`),
      3,
    ),
    codex: [
      ...collectFilesRecursively(
        path.join(home, ".codex", "sessions"),
        (p) => path.basename(p).startsWith("rollout-") && p.endsWith(".jsonl"),
        5,
      ),
      ...collectFilesRecursively(
        path.join(home, ".codex", "archived_sessions"),
        (p) => path.basename(p).startsWith("rollout-") && p.endsWith(".jsonl"),
        2,
      ),
      ...collectFilesRecursively(
        path.join(home, ".cline", "kanban", "codex-conversation-storage-home"),
        (p) => path.basename(p).startsWith("rollout-") && p.endsWith(".jsonl"),
        6,
      ),
    ],
    antigravity: collectFilesRecursively(
      path.join(home, ".gemini", "antigravity-cli", "brain"),
      (p) => p.endsWith(`${path.sep}.system_generated${path.sep}logs${path.sep}transcript_full.jsonl`),
      4,
    ),
    kimi: collectFilesRecursively(
      path.join(home, ".kimi-code", "sessions"),
      (p) => p.endsWith(`${path.sep}agents${path.sep}main${path.sep}wire.jsonl`),
      5,
    ),
    omp: collectFilesRecursively(
      path.join(home, ".pi", "agent", "sessions"),
      (p) => p.endsWith(".jsonl"),
      3,
    ),
  };

  const results: DiscoveredLocalSession[] = [];
  const harnesses: HarnessKind[] = ["claude", "antigravity", "codex", "kimi", "omp"];

  for (const harness of harnesses) {
    const withStat = candidatesByHarness[harness]
      .map((filePath) => {
        try {
          const st = fs.statSync(filePath);
          return { filePath, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { filePath: string; size: number; mtimeMs: number } => x !== null && x.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit);

    for (const item of withStat) {
      let sessionIdHint = path.basename(item.filePath, ".jsonl");
      if (harness === "antigravity") {
        const m = /\/brain\/([^/]+)\//.exec(item.filePath);
        if (m) sessionIdHint = m[1]!;
      } else if (harness === "kimi") {
        const m = /session_([^/]+)\//.exec(item.filePath);
        if (m) sessionIdHint = m[1]!;
      }

      const kanbanInfo =
        lookup.byTranscriptPath.get(item.filePath) ??
        lookup.byNativeSessionId.get(sessionIdHint) ??
        null;

      results.push({
        harness,
        filePath: item.filePath,
        fileSizeBytes: item.size,
        modifiedAtIso: new Date(item.mtimeMs).toISOString(),
        sessionIdHint,
        kanbanWorkspaceId: kanbanInfo?.workspaceId ?? null,
        kanbanTaskId: kanbanInfo?.taskId ?? null,
        kanbanTaskTitle: kanbanInfo?.taskTitle ?? null,
      });
    }
  }

  return results;
}

function parseBoolFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const v = value.toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}

function parseArgs(argv: readonly string[]): {
  command: string | null;
  flags: Record<string, string>;
} {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : null;
  const flags: Record<string, string> = {};
  for (let i = command ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { command, flags };
}

function printUsage(): void {
  const text = [
    "deterministic-session-context CLI",
    "",
    "子命令：",
    "  extract --input <jsonl> [--harness auto|claude|codex|antigravity|kimi|omp]",
    "          [--projection condensed|intent|trace|markdown]",
    "          [--keep-substantive-in-level0 true|false]",
    "          [--hide-programmatic true|false] [--drop-pure-ack true|false]",
    "          [--redact true|false] [--out <file>]",
    "",
    "  materialize-bundle --input <jsonl> --out-dir <dir> [--harness auto|...]",
    "                     [--keep-substantive-in-level0 true|false]",
    "",
    "  inspect-bundle --bundle-dir <dir>",
    "                 (--level condensed|intent | --group <ag-id> | --item <item-id> [--offset N --limit M] | --search <query>)",
    "",
    "  discover-local-sessions [--limit-per-harness 10]",
  ].join("\n");
  process.stdout.write(text + "\n");
}

export function runCli(argv: readonly string[]): number {
  const { command, flags } = parseArgs(argv);
  if (!command || command === "help" || flags.help === "true") {
    printUsage();
    return 0;
  }

  if (command === "discover-local-sessions") {
    const limit = flags["limit-per-harness"]
      ? Number.parseInt(flags["limit-per-harness"], 10)
      : 10;
    const sessions = discoverLocalHarnessSessions({
      limitPerHarness: Number.isFinite(limit) && limit > 0 ? limit : 10,
    });
    process.stdout.write(JSON.stringify({ count: sessions.length, sessions }, null, 2) + "\n");
    return 0;
  }

  if (command === "extract") {
    const inputPath = flags.input;
    if (!inputPath) {
      process.stderr.write("错误：extract 必须提供 --input <jsonl>\n");
      return 2;
    }
    const raw = fs.readFileSync(inputPath, "utf8");
    const harness = (flags.harness ?? "auto") as HarnessKind | "auto";
    const projection = flags.projection ?? "condensed";
    const options: ProjectionOptions = {
      keepSubstantiveMidTurnInLevel0: parseBoolFlag(flags["keep-substantive-in-level0"], true),
      hideProgrammaticInjectionsInCondensed: parseBoolFlag(flags["hide-programmatic"], true),
      dropPureAcknowledgementsInCondensed: parseBoolFlag(flags["drop-pure-ack"], false),
      redactSecrets: parseBoolFlag(flags.redact, true),
    };

    const parsed = parseTranscriptWithAdapter(raw, harness, inputPath);
    const trace = buildSessionExtractionTrace(parsed, options);

    let outputText: string;
    if (projection === "markdown") {
      outputText = trace.condensed.renderedMarkdown;
    } else if (projection === "intent") {
      outputText = JSON.stringify(trace.strictIntent, null, 2) + "\n";
    } else if (projection === "trace") {
      outputText = JSON.stringify(trace, null, 2) + "\n";
    } else {
      outputText =
        JSON.stringify(
          {
            metadata: trace.metadata,
            stats: trace.condensed.stats,
            condensedMarkdown: trace.condensed.renderedMarkdown,
            activityGroups: trace.condensed.activityGroups,
            strictIntentSummary: trace.strictIntent.handoverIntentSummary,
          },
          null,
          2,
        ) + "\n";
    }

    if (flags.out) {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, outputText, "utf8");
    } else {
      process.stdout.write(outputText);
    }
    return 0;
  }

  if (command === "materialize-bundle") {
    const inputPath = flags.input;
    const outDir = flags["out-dir"];
    if (!inputPath || !outDir) {
      process.stderr.write("错误：materialize-bundle 必须提供 --input <jsonl> 与 --out-dir <dir>\n");
      return 2;
    }
    const raw = fs.readFileSync(inputPath, "utf8");
    const harness = (flags.harness ?? "auto") as HarnessKind | "auto";
    const options: ProjectionOptions = {
      keepSubstantiveMidTurnInLevel0: parseBoolFlag(flags["keep-substantive-in-level0"], true),
      hideProgrammaticInjectionsInCondensed: parseBoolFlag(flags["hide-programmatic"], true),
      dropPureAcknowledgementsInCondensed: parseBoolFlag(flags["drop-pure-ack"], false),
      redactSecrets: parseBoolFlag(flags.redact, true),
    };
    const parsed = parseTranscriptWithAdapter(raw, harness, inputPath);
    const trace = buildSessionExtractionTrace(parsed, options);
    const manifest = materializeProgressiveContextBundle(trace, outDir);
    process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
    return 0;
  }

  if (command === "inspect-bundle") {
    const bundleDir = flags["bundle-dir"];
    if (!bundleDir) {
      process.stderr.write("错误：inspect-bundle 必须提供 --bundle-dir <dir>\n");
      return 2;
    }
    let result;
    if (flags.group) {
      result = inspectProgressiveContextBundle(bundleDir, {
        mode: "group",
        groupId: flags.group,
      });
    } else if (flags.item) {
      const offsetLines = flags.offset ? Number.parseInt(flags.offset, 10) : undefined;
      const limitLines = flags.limit ? Number.parseInt(flags.limit, 10) : undefined;
      result = inspectProgressiveContextBundle(bundleDir, {
        mode: "item",
        itemId: flags.item,
        offsetLines,
        limitLines,
      });
    } else if (flags.search) {
      result = inspectProgressiveContextBundle(bundleDir, {
        mode: "search",
        query: flags.search,
      });
    } else {
      const lvl = flags.level === "intent" ? "intent" : "condensed";
      result = inspectProgressiveContextBundle(bundleDir, { mode: lvl });
    }

    if (!result.ok) {
      process.stderr.write(`错误：${result.error ?? "inspect failed"}\n`);
      return 1;
    }
    if (result.matches) {
      process.stdout.write(JSON.stringify(result.matches, null, 2) + "\n");
    } else {
      process.stdout.write((result.content ?? "") + "\n");
    }
    return 0;
  }

  process.stderr.write(`未知子命令：${command}\n`);
  printUsage();
  return 2;
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/cli/index.ts") || process.argv[1].endsWith("/cli/index.js"));

if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
