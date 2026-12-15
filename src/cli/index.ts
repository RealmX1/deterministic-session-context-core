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

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractAntigravitySessionIdFromPath } from "../adapters/antigravity-adapter.ts";
import {
  VALID_HARNESS_KINDS,
  isValidHarnessKind,
} from "../adapters/detect-harness.ts";
import {
  DEFAULT_BUNDLE_MAX_TOTAL_BYTES,
  inspectProgressiveContextBundle,
  tryMaterializeProgressiveContextBundle,
} from "../bundle/progressive-context-bundle.ts";
import { verifyProgressiveContextBundle } from "../bundle/verify-bundle.ts";
import { isDsccError } from "../core/errors.ts";
import type { Digest, HarnessKind, ProjectionOptions } from "../core/schema.ts";
import {
  assertQualityFacts,
  createAcquisitionFailureFacts,
  normalizeReplayOptions,
  observeExtraction,
  withMaterialization,
  type AcquisitionFailureCode,
  type QualityFacts,
  type ReplayOptions,
  type SourceInputIdentity,
} from "../quality/index.ts";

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

const SAFE_ANTIGRAVITY_SESSION_ID_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{8,128})$/i;

/**
 * PR-2 精准定位 Antigravity native transcript：
 * 校验 sessionId 防路径穿越，依次在 searchRoots（如 ~/.gemini/antigravity-cli/brain 与
 * antigravity-brain/）下查找 <root>/<sessionId>/.system_generated/logs/transcript_full.jsonl，
 * 缺失时退回 transcript.jsonl，杜绝 path.includes(id) 误匹配。
 */
export function resolveAntigravityNativeTranscriptPath(
  sessionId: string,
  searchRoots: readonly string[],
): string | null {
  const trimmed = sessionId.trim();
  if (!trimmed || !SAFE_ANTIGRAVITY_SESSION_ID_RE.test(trimmed)) {
    return null;
  }
  for (const rawRoot of searchRoots) {
    if (!rawRoot) continue;
    const rootAbs = path.resolve(rawRoot);
    const logsDir = path.join(rootAbs, trimmed, ".system_generated", "logs");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
    const compactPath = path.join(logsDir, "transcript.jsonl");
    if (fs.existsSync(compactPath)) {
      return compactPath;
    }
  }
  return null;
}

export function discoverLocalHarnessSessions(options?: {
  homeDir?: string;
  limitPerHarness?: number;
  extraAntigravityBrainDirs?: readonly string[];
}): DiscoveredLocalSession[] {
  const home = options?.homeDir ?? os.homedir();
  const limit = options?.limitPerHarness ?? 10;
  const lookup = buildKanbanSessionLookupIndex(home);

  const antigravitySearchRoots = [
    path.join(home, ".gemini", "antigravity-cli", "brain"),
    path.join(home, ".gemini", "antigravity-cli", "antigravity-brain"),
    ...(options?.extraAntigravityBrainDirs ?? []),
  ];
  const antigravityFullFiles = antigravitySearchRoots.flatMap((rootDir) =>
    collectFilesRecursively(
      rootDir,
      (p) => p.endsWith(`${path.sep}.system_generated${path.sep}logs${path.sep}transcript_full.jsonl`),
      4,
    ),
  );
  const antigravityFullDirs = new Set(antigravityFullFiles.map((p) => path.dirname(p)));
  const antigravityFallbackFiles = antigravitySearchRoots.flatMap((rootDir) =>
    collectFilesRecursively(
      rootDir,
      (p) =>
        p.endsWith(`${path.sep}.system_generated${path.sep}logs${path.sep}transcript.jsonl`) &&
        !antigravityFullDirs.has(path.dirname(p)),
      4,
    ),
  );
  const antigravityCandidates = [...new Set([...antigravityFullFiles, ...antigravityFallbackFiles])];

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
    antigravity: antigravityCandidates,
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
        const extracted = extractAntigravitySessionIdFromPath(item.filePath);
        if (extracted) sessionIdHint = extracted;
      } else if (harness === "kimi") {
        const m = /session_([^/]+)\//.exec(item.filePath);
        if (m) sessionIdHint = m[1]!;
      } else if (harness === "codex") {
        const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
          sessionIdHint,
        );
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

const STRICT_VALUE_FLAGS = new Set<string>([
  "input",
  "harness",
  "projection",
  "out",
  "out-dir",
  "bundle-dir",
  "level",
  "group",
  "item",
  "offset",
  "limit",
  "search",
  "limit-per-harness",
  "max-total-bytes",
  "source-uri",
  "generated-at",
  "expected-source-digest",
  "expected-parser-version",
  "quality-facts-out",
]);

// 布尔开关支持裸写法（--redact）、空格赋值（--redact false）与等号赋值（--redact=false）
const BOOL_FLAGS = new Set<string>([
  "keep-substantive-in-level0",
  "hide-programmatic",
  "drop-pure-ack",
  "redact",
  "allow-unresolved-conflicts",
  "help",
]);

const VALID_PROJECTIONS = new Set<string>(["condensed", "intent", "trace", "markdown"]);
const VALID_INSPECT_LEVELS = new Set<string>(["condensed", "intent"]);

function parseStrictBoolFlag(
  value: string | undefined,
  flagName: string,
  fallback: boolean,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: fallback };
  }
  const v = value.toLowerCase();
  if (v === "true" || v === "1" || v === "yes") {
    return { ok: true, value: true };
  }
  if (v === "false" || v === "0" || v === "no") {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    error: `错误：--${flagName} 仅接受 true|false（收到 "${value}"）`,
  };
}

function parseStrictNonNegativeInt(
  raw: string,
  flagName: string,
  allowZero: boolean,
): { ok: true; value: number } | { ok: false; error: string } {
  if (!/^\d+$/.test(raw.trim())) {
    return {
      ok: false,
      error: `错误：--${flagName} 必须为${allowZero ? "非负整数" : "正整数"}（收到 "${raw}"）`,
    };
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || (!allowZero && parsed <= 0)) {
    return {
      ok: false,
      error: `错误：--${flagName} 必须为${allowZero ? "非负整数" : "正整数"}（收到 "${raw}"）`,
    };
  }
  return { ok: true, value: parsed };
}

function parseArgs(argv: readonly string[]): {
  command: string | null;
  flags: Record<string, string>;
  error: string | null;
} {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : null;
  const flags: Record<string, string> = {};
  for (let i = command ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf("=");
    if (eqIdx >= 0) {
      const key = body.slice(0, eqIdx);
      const val = body.slice(eqIdx + 1);
      flags[key] = val;
      continue;
    }
    const key = body;
    if (STRICT_VALUE_FLAGS.has(key)) {
      const next = argv[i + 1];
      if (next === undefined) {
        return { command, flags, error: `错误：参数 --${key} 缺少取值` };
      }
      flags[key] = next;
      i += 1;
      continue;
    }
    if (BOOL_FLAGS.has(key)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = "true";
      }
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { command, flags, error: null };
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
    "          [--redact true|false] [--out <file>] [--quality-facts-out <file>]",
    "",
    "  materialize-bundle --input <jsonl> --out-dir <dir> [--harness auto|...]",
    "                     [--keep-substantive-in-level0 true|false] [--max-total-bytes N]",
    "                     [--source-uri <uri>] [--generated-at <iso>]",
    "                     [--allow-unresolved-conflicts true|false] [--quality-facts-out <file>]（强制启用 secrets 脱敏）",
    "",
    "  verify-bundle --bundle-dir <dir> [--expected-source-digest sha256:...]",
    "                [--expected-parser-version <ver>] [--allow-unresolved-conflicts true|false]",
    "",
    "  inspect-bundle --bundle-dir <dir>",
    "                 (--level condensed|intent | --group <ag-id> | --item <item-id> [--offset N --limit M] | --search <query>)",
    "",
    "  discover-local-sessions [--limit-per-harness 10]",
  ].join("\n");
  process.stdout.write(text + "\n");
}

function validateHarnessFlag(raw: string | undefined): {
  ok: true;
  value: HarnessKind | "auto";
} | { ok: false; error: string } {
  const val = raw ?? "auto";
  if (val === "auto" || isValidHarnessKind(val)) {
    return { ok: true, value: val };
  }
  return {
    ok: false,
    error: `错误：不支持的 --harness "${val}"（允许值：auto, ${VALID_HARNESS_KINDS.join(", ")}）`,
  };
}

function resolveCanonicalPathForCollisionCheck(targetPath: string, depth = 0): string {
  const abs = path.resolve(targetPath);
  if (depth > 16) {
    return abs;
  }

  // 先检查是否为已存在的路径或悬空符号链接（existsSync 对悬空软链返回 false）
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(abs);
      const nextTarget = path.resolve(path.dirname(abs), linkTarget);
      return resolveCanonicalPathForCollisionCheck(nextTarget, depth + 1);
    }
    return fs.realpathSync(abs);
  } catch {
    // 路径本身尚不存在：沿祖先目录向上找到最近已存在的祖先展开软链（例如 macOS /tmp -> /private/tmp）
  }

  const trailingSegments: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    trailingSegments.push(path.basename(cursor));
    if (parent === cursor) {
      return abs;
    }
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync(cursor);
      trailingSegments.reverse();
      return path.join(realAncestor, ...trailingSegments);
    } catch {
      // 继续向上寻找已存在的祖先目录
    }
  }
}

function checkQualityFactsOutCollision(
  qualityFactsOut: string | undefined,
  guard: { inputPath: string; outPath?: string; bundleOutDir?: string },
): string | null {
  if (!qualityFactsOut) {
    return null;
  }
  const factsCanon = resolveCanonicalPathForCollisionCheck(qualityFactsOut);
  const inputCanon = resolveCanonicalPathForCollisionCheck(guard.inputPath);
  if (factsCanon === inputCanon) {
    return "错误：--quality-facts-out 不得指向与 --input 相同的文件（防止覆盖原始转录）";
  }
  if (guard.outPath) {
    const outCanon = resolveCanonicalPathForCollisionCheck(guard.outPath);
    if (factsCanon === outCanon) {
      return "错误：--quality-facts-out 不得与 --out 指向同一文件（防止事实与正文相互覆盖）";
    }
  }
  if (guard.bundleOutDir) {
    const dirCanon = resolveCanonicalPathForCollisionCheck(guard.bundleOutDir);
    const dirPrefix = dirCanon.endsWith(path.sep) ? dirCanon : dirCanon + path.sep;
    if (factsCanon === dirCanon || factsCanon.startsWith(dirPrefix)) {
      return "错误：--quality-facts-out 不得位于 --out-dir 分层包目录之内（防止覆盖已验证的包产物）";
    }
  }
  return null;
}

function writeQualityFactsBestEffort(outPath: string | undefined, facts: QualityFacts): void {
  if (!outPath) {
    return;
  }
  try {
    assertQualityFacts(facts);
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(facts, null, 2) + "\n", "utf8");
  } catch (err) {
    process.stderr.write(
      `警告：写入 --quality-facts-out (${outPath}) 失败（不影响业务退出码）：${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

function classifyFsReadError(err: unknown): AcquisitionFailureCode {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return "file_missing";
  }
  if (code === "EACCES" || code === "EPERM") {
    return "permission_denied";
  }
  return "read_error";
}

function readSingleTranscriptInput(
  inputPath: string,
  replayOptions: ReplayOptions,
  qualityFactsOut: string | undefined,
): { text: string; source: SourceInputIdentity } {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(inputPath);
  } catch (err) {
    if (qualityFactsOut) {
      const acqFacts = createAcquisitionFailureFacts(
        classifyFsReadError(err),
        replayOptions,
        "single",
      );
      writeQualityFactsBestEffort(qualityFactsOut, acqFacts);
    }
    throw err;
  }
  const byteDigest = `sha256:${createHash("sha256").update(buf).digest("hex")}` as Digest;
  return {
    text: buf.toString("utf8"),
    source: {
      role: "transcript",
      ordinal: 0,
      byteLength: buf.byteLength,
      byteDigest,
    },
  };
}

export function runCli(argv: readonly string[]): number {
  const { command, flags, error: parseErr } = parseArgs(argv);
  if (parseErr) {
    process.stderr.write(`${parseErr}\n`);
    return 2;
  }
  if (!command || command === "help" || flags.help === "true") {
    printUsage();
    return 0;
  }

  try {
    if (command === "discover-local-sessions") {
      let limit = 10;
      if (flags["limit-per-harness"] !== undefined) {
        const parsedLimit = parseStrictNonNegativeInt(
          flags["limit-per-harness"],
          "limit-per-harness",
          false,
        );
        if (!parsedLimit.ok) {
          process.stderr.write(`${parsedLimit.error}\n`);
          return 2;
        }
        limit = parsedLimit.value;
      }
      const sessions = discoverLocalHarnessSessions({ limitPerHarness: limit });
      process.stdout.write(JSON.stringify({ count: sessions.length, sessions }, null, 2) + "\n");
      return 0;
    }

    if (command === "extract") {
      const inputPath = flags.input;
      if (!inputPath) {
        process.stderr.write("错误：extract 必须提供 --input <jsonl>\n");
        return 2;
      }
      const harnessRes = validateHarnessFlag(flags.harness);
      if (!harnessRes.ok) {
        process.stderr.write(`${harnessRes.error}\n`);
        return 2;
      }
      const projection = flags.projection ?? "condensed";
      if (!VALID_PROJECTIONS.has(projection)) {
        process.stderr.write(
          `错误：不支持的 --projection "${projection}"（允许值：condensed, intent, trace, markdown）\n`,
        );
        return 2;
      }
      const keepSub = parseStrictBoolFlag(
        flags["keep-substantive-in-level0"],
        "keep-substantive-in-level0",
        true,
      );
      if (!keepSub.ok) {
        process.stderr.write(`${keepSub.error}\n`);
        return 2;
      }
      const hideProg = parseStrictBoolFlag(flags["hide-programmatic"], "hide-programmatic", true);
      if (!hideProg.ok) {
        process.stderr.write(`${hideProg.error}\n`);
        return 2;
      }
      const dropAck = parseStrictBoolFlag(flags["drop-pure-ack"], "drop-pure-ack", false);
      if (!dropAck.ok) {
        process.stderr.write(`${dropAck.error}\n`);
        return 2;
      }
      const redact = parseStrictBoolFlag(flags.redact, "redact", true);
      if (!redact.ok) {
        process.stderr.write(`${redact.error}\n`);
        return 2;
      }

      const qualityFactsOut = flags["quality-facts-out"];
      const collisionErr = checkQualityFactsOutCollision(qualityFactsOut, {
        inputPath,
        outPath: flags.out,
      });
      if (collisionErr) {
        process.stderr.write(`${collisionErr}\n`);
        return 2;
      }
      const options: ProjectionOptions = {
        keepSubstantiveMidTurnInLevel0: keepSub.value,
        hideProgrammaticInjectionsInCondensed: hideProg.value,
        dropPureAcknowledgementsInCondensed: dropAck.value,
        redactSecrets: redact.value,
        canonicalSourceUri: flags["source-uri"] ?? null,
      };
      const replayOptions = normalizeReplayOptions(harnessRes.value, options, null);
      const { text: raw, source } = readSingleTranscriptInput(
        inputPath,
        replayOptions,
        qualityFactsOut,
      );

      const observed = observeExtraction({
        input: { kind: "single", text: raw, sourceFile: inputPath, source },
        requestedHarness: harnessRes.value,
        projection: options,
        materialization: null,
      });
      writeQualityFactsBestEffort(qualityFactsOut, observed.facts);
      if (!observed.ok) {
        throw observed.error;
      }
      const trace = observed.trace;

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
      const harnessRes = validateHarnessFlag(flags.harness);
      if (!harnessRes.ok) {
        process.stderr.write(`${harnessRes.error}\n`);
        return 2;
      }
      const keepSub = parseStrictBoolFlag(
        flags["keep-substantive-in-level0"],
        "keep-substantive-in-level0",
        true,
      );
      if (!keepSub.ok) {
        process.stderr.write(`${keepSub.error}\n`);
        return 2;
      }
      const hideProg = parseStrictBoolFlag(flags["hide-programmatic"], "hide-programmatic", true);
      if (!hideProg.ok) {
        process.stderr.write(`${hideProg.error}\n`);
        return 2;
      }
      const dropAck = parseStrictBoolFlag(flags["drop-pure-ack"], "drop-pure-ack", false);
      if (!dropAck.ok) {
        process.stderr.write(`${dropAck.error}\n`);
        return 2;
      }
      const redact = parseStrictBoolFlag(flags.redact, "redact", true);
      if (!redact.ok) {
        process.stderr.write(`${redact.error}\n`);
        return 2;
      }
      if (!redact.value) {
        process.stderr.write("错误：materialize-bundle 强制要求 secrets 脱敏（禁止 --redact false）\n");
        return 2;
      }
      let maxTotalBytes: number | undefined;
      if (flags["max-total-bytes"] !== undefined) {
        const parsedMax = parseStrictNonNegativeInt(
          flags["max-total-bytes"],
          "max-total-bytes",
          false,
        );
        if (!parsedMax.ok) {
          process.stderr.write(`${parsedMax.error}\n`);
          return 2;
        }
        maxTotalBytes = parsedMax.value;
      }

      const allowUnresolved = parseStrictBoolFlag(
        flags["allow-unresolved-conflicts"],
        "allow-unresolved-conflicts",
        false,
      );
      if (!allowUnresolved.ok) {
        process.stderr.write(`${allowUnresolved.error}\n`);
        return 2;
      }

      const qualityFactsOut = flags["quality-facts-out"];
      const collisionErr = checkQualityFactsOutCollision(qualityFactsOut, {
        inputPath,
        bundleOutDir: outDir,
      });
      if (collisionErr) {
        process.stderr.write(`${collisionErr}\n`);
        return 2;
      }
      const effectiveMaxTotalBytes = maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
      const options: ProjectionOptions = {
        keepSubstantiveMidTurnInLevel0: keepSub.value,
        hideProgrammaticInjectionsInCondensed: hideProg.value,
        dropPureAcknowledgementsInCondensed: dropAck.value,
        redactSecrets: true,
        canonicalSourceUri: flags["source-uri"] ?? null,
      };
      const matReplay = {
        maxTotalBytes: effectiveMaxTotalBytes,
        allowUnresolvedConflicts: allowUnresolved.value,
      };
      const replayOptions = normalizeReplayOptions(harnessRes.value, options, matReplay);
      const { text: raw, source } = readSingleTranscriptInput(
        inputPath,
        replayOptions,
        qualityFactsOut,
      );

      const observed = observeExtraction({
        input: { kind: "single", text: raw, sourceFile: inputPath, source },
        requestedHarness: harnessRes.value,
        projection: options,
        materialization: matReplay,
      });
      if (!observed.ok) {
        writeQualityFactsBestEffort(qualityFactsOut, observed.facts);
        throw observed.error;
      }
      const matOutcome = tryMaterializeProgressiveContextBundle(observed.trace, outDir, {
        maxTotalBytes: effectiveMaxTotalBytes,
        generatedAtIso: flags["generated-at"],
        allowUnresolvedConflicts: allowUnresolved.value,
      });
      const finalFacts = withMaterialization(observed.facts, matOutcome.observation);
      writeQualityFactsBestEffort(qualityFactsOut, finalFacts);
      if (!matOutcome.ok) {
        throw matOutcome.error;
      }
      process.stdout.write(JSON.stringify(matOutcome.manifest, null, 2) + "\n");
      return 0;
    }

    if (command === "verify-bundle") {
      const bundleDir = flags["bundle-dir"];
      if (!bundleDir) {
        process.stderr.write("错误：verify-bundle 必须提供 --bundle-dir <dir>\n");
        return 2;
      }
      const allowUnresolved = parseStrictBoolFlag(
        flags["allow-unresolved-conflicts"],
        "allow-unresolved-conflicts",
        false,
      );
      if (!allowUnresolved.ok) {
        process.stderr.write(`${allowUnresolved.error}\n`);
        return 2;
      }
      const expectedSourceDigest = flags["expected-source-digest"];
      if (expectedSourceDigest && !/^sha256:[0-9a-f]{64}$/.test(expectedSourceDigest)) {
        process.stderr.write(
          `错误：--expected-source-digest 格式必须为 sha256:<64位小写hex>（收到 "${expectedSourceDigest}"）\n`,
        );
        return 2;
      }
      const report = verifyProgressiveContextBundle(bundleDir, {
        expectedSourceDigest: expectedSourceDigest as Digest | undefined,
        expectedParserVersion: flags["expected-parser-version"],
        allowUnresolvedConflicts: allowUnresolved.value,
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return 0;
    }

    if (command === "inspect-bundle") {
      const bundleDir = flags["bundle-dir"];
      if (!bundleDir) {
        process.stderr.write("错误：inspect-bundle 必须提供 --bundle-dir <dir>\n");
        return 2;
      }
      let result;
      if (flags.group !== undefined) {
        result = inspectProgressiveContextBundle(bundleDir, {
          mode: "group",
          groupId: flags.group,
        });
      } else if (flags.item !== undefined) {
        let offsetLines: number | undefined;
        let limitLines: number | undefined;
        if (flags.offset !== undefined) {
          const parsedOff = parseStrictNonNegativeInt(flags.offset, "offset", true);
          if (!parsedOff.ok) {
            process.stderr.write(`${parsedOff.error}\n`);
            return 2;
          }
          offsetLines = parsedOff.value;
        }
        if (flags.limit !== undefined) {
          const parsedLim = parseStrictNonNegativeInt(flags.limit, "limit", false);
          if (!parsedLim.ok) {
            process.stderr.write(`${parsedLim.error}\n`);
            return 2;
          }
          limitLines = parsedLim.value;
        }
        result = inspectProgressiveContextBundle(bundleDir, {
          mode: "item",
          itemId: flags.item,
          offsetLines,
          limitLines,
        });
      } else if (flags.search !== undefined) {
        result = inspectProgressiveContextBundle(bundleDir, {
          mode: "search",
          query: flags.search,
        });
      } else {
        const lvl = flags.level ?? "condensed";
        if (!VALID_INSPECT_LEVELS.has(lvl)) {
          process.stderr.write(
            `错误：不支持的 --level "${lvl}"（允许值：condensed, intent）\n`,
          );
          return 2;
        }
        result = inspectProgressiveContextBundle(bundleDir, {
          mode: lvl as "condensed" | "intent",
        });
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
  } catch (err) {
    process.stderr.write(`执行失败：${err instanceof Error ? err.message : String(err)}\n`);
    if (isDsccError(err)) {
      return err.exitCode;
    }
    return 1;
  }
}

function isInvokedAsMainModule(): boolean {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) {
    return false;
  }
  try {
    const invokedRealPath = fs.realpathSync(process.argv[1]);
    const selfRealPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return invokedRealPath === selfRealPath;
  } catch {
    return false;
  }
}

if (isInvokedAsMainModule()) {
  process.exitCode = runCli(process.argv.slice(2));
}
