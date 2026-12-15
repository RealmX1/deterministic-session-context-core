import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { builtinModules } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  detectDialectFromJsonl,
  detectHarnessFromJsonl,
  parseTranscriptWithAdapter,
} from "../src/adapters/detect-harness.ts";
import {
  inspectProgressiveContextBundle,
  materializeProgressiveContextBundle,
} from "../src/bundle/progressive-context-bundle.ts";
import {
  verifyCompletionMarker,
  verifyProgressiveContextBundle,
} from "../src/bundle/verify-bundle.ts";
import { discoverLocalHarnessSessions, runCli } from "../src/cli/index.ts";
import { isDsccError } from "../src/core/errors.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";
import { assertPublishable } from "../src/core/verification-guards.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

function collectTsFilesRecursively(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFilesRecursively(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractModuleSpecifiers(source: string): string[] {
  // 先剥离块注释与整行注释，防止 `/* note */ import ...` 或注释内伪语句干扰
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, "");
  const specs: string[] = [];
  const patterns = [
    // 副作用导入：import "node:fs";
    /(?:^|[;\n])\s*import\s+["']([^"']+)["']/g,
    // 常规、多行花括号、以及默认 + 具名/命名空间混合导入（如 import fs, { readFileSync } from "node:fs"）
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[A-Za-z0-9_$]+\s*,\s*)?(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^}]*\}|[A-Za-z0-9_$]+)\s+from\s+["']([^"']+)["']/g,
    // 动态 import(...)（含反引号模板字面量）
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    // require(...)
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of stripped.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

test("静态架构红线：纯模块零 node:* 与内置导入、零 runtime 依赖、quality 不依赖 bundle/cli", () => {
  // 反向自检：确保副作用导入、默认+具名混合导入、前置块注释与模板字面量动态导入均无法绕过扫描正则
  const sideEffectProbe = [
    `import "node:fs";`,
    `import fsMod, { readFileSync } from "node:fs";`,
    `/* comment */ import { x } from "../bundle/index.ts";`,
    `import { ok } from "./schema.ts";`,
    `const p = import(\`../cli/index.ts\`);`,
  ].join("\n");
  const probeSpecs = extractModuleSpecifiers(sideEffectProbe);
  assert.equal(probeSpecs.filter((s) => s === "node:fs").length, 2, "必须检出副作用与混合导入 node:fs");
  assert.ok(probeSpecs.includes("../bundle/index.ts"), "必须检出前置块注释后的 bundle 导入");
  assert.ok(probeSpecs.includes("../cli/index.ts"), "必须检出反引号动态 import");
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.deepEqual(pkg.dependencies ?? {}, {}, "package.json 必须保持零第三方 runtime 依赖");

  const builtinSet = new Set<string>();
  for (const mod of builtinModules) {
    builtinSet.add(mod);
    if (mod.startsWith("node:")) {
      builtinSet.add(mod.slice(5));
    } else {
      builtinSet.add(`node:${mod}`);
    }
  }

  const requiredDirs = [
    path.join(PACKAGE_ROOT, "src", "core"),
    path.join(PACKAGE_ROOT, "src", "adapters"),
  ];
  const qualityDir = path.join(PACKAGE_ROOT, "src", "quality");
  const allBrowserDirs = [...requiredDirs, ...(fs.existsSync(qualityDir) ? [qualityDir] : [])];

  for (const dir of allBrowserDirs) {
    const files = collectTsFilesRecursively(dir);
    assert.ok(files.length > 0, `${dir} 应包含 TypeScript 源文件`);
    for (const fullPath of files) {
      const src = fs.readFileSync(fullPath, "utf8");
      const specifiers = extractModuleSpecifiers(src);
      for (const spec of specifiers) {
        const bareTop = spec.startsWith("node:") ? spec : spec.split("/")[0] ?? spec;
        assert.equal(
          spec.startsWith("node:") || builtinSet.has(spec) || builtinSet.has(bareTop),
          false,
          `浏览器安全模块 ${fullPath} 禁止导入 Node 内置模块: ${spec}`,
        );
      }
      assert.equal(
        /\bimport\s*\(\s*["']node:/.test(src),
        false,
        `浏览器安全模块 ${fullPath} 禁止动态导入 node:* 模块`,
      );
    }
  }

  if (fs.existsSync(qualityDir)) {
    const qualityFiles = collectTsFilesRecursively(qualityDir);
    for (const fullPath of qualityFiles) {
      const src = fs.readFileSync(fullPath, "utf8");
      const specifiers = extractModuleSpecifiers(src);
      for (const spec of specifiers) {
        assert.equal(
          /(?:^|\/)(?:bundle|cli)(?:\/|$)/.test(spec),
          false,
          `src/quality 模块 ${fullPath} 严禁导入 bundle 或 cli（含类型导入）: ${spec}`,
        );
      }
    }
  }
});

test("3 级分层上下文包落盘、脱敏、inspect 往返与整包预算上限校验", () => {
  const secretToken = "sk-ant-oat01-SECRETTOKEN1234567890abcd";
  const jsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-bundle-1",
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-09T10:00:00Z",
      message: { role: "user", content: `请检查凭据 ${secretToken} 不要入库。` },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-09T10:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "thinking", thinking: "准备扫描代码中的密钥引用。" },
          { type: "text", text: "我先搜一下仓库里是否还有明文 key。" },
          { type: "tool_use", id: "t1", name: "Grep", input: { pattern: "sk-ant" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-tr",
      timestamp: "2026-12-09T10:00:02Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: `hit: ${secretToken}` }],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-12-09T10:00:03Z",
      message: {
        id: "m2",
        content: [{ type: "text", text: "已完成核查并确认需要强制脱敏。" }],
      },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/bundle-src.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-bundle-test-"));

  try {
    const manifest = materializeProgressiveContextBundle(trace, tmpDir);
    assert.equal(manifest.harness, "claude");
    assert.equal(manifest.groupIndex.length, 1);
    assert.equal(manifest.itemIndex.length, 2); // thinking + Grep tool

    // 全包任何文件中都不能残留明文 secretToken
    const allFiles = [
      path.join(tmpDir, "manifest.json"),
      path.join(tmpDir, "00-condensed-context.md"),
      path.join(tmpDir, "01-intent-evidence.json"),
      ...manifest.groupIndex.map((g) => path.join(tmpDir, g.filePath)),
      ...manifest.itemIndex.map((it) => path.join(tmpDir, it.filePath!)),
    ];
    for (const f of allFiles) {
      const content = fs.readFileSync(f, "utf8");
      assert.equal(content.includes(secretToken), false, `文件 ${f} 泄露了未脱敏凭据`);
    }

    // Level 0 → Level 1 → Level 2 往返下探验证
    const l0 = inspectProgressiveContextBundle(tmpDir, { mode: "condensed" });
    assert.equal(l0.ok, true);
    assert.ok(l0.content?.includes('Read("groups/ag-001.md")'));
    assert.ok(l0.content?.includes("[REDACTED:anthropic-key]"));

    const l1 = inspectProgressiveContextBundle(tmpDir, { mode: "group", groupId: "ag-001" });
    assert.equal(l1.ok, true);
    // 过渡句直接完整呈现在 Level 1
    assert.ok(l1.content?.includes("我先搜一下仓库里是否还有明文 key。"));
    assert.ok(l1.content?.includes('Read("items/item-001.txt")'));

    const l2 = inspectProgressiveContextBundle(tmpDir, {
      mode: "item",
      itemId: "item-002",
      offsetLines: 0,
      limitLines: 20,
    });
    assert.equal(l2.ok, true);
    assert.ok(l2.content?.includes("Tool Call: Grep"));
    assert.ok(l2.content?.includes("[REDACTED:anthropic-key]"));

    const searchRes = inspectProgressiveContextBundle(tmpDir, {
      mode: "search",
      query: "sk-ant",
    });
    assert.equal(searchRes.ok, true);
    assert.ok((searchRes.matches?.length ?? 0) >= 1);

    // 验证紧预算会优雅省略 Level 2 大文件且不留悬空 Read 指针，并严守磁盘真实总字节上限
    const tightDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-tight-"));
    try {
      const tightBudget = Math.max(4096, manifest.stats.totalBundleWrittenBytes - 150);
      const tightManifest = materializeProgressiveContextBundle(trace, tightDir, {
        maxTotalBytes: tightBudget,
      });
      assert.ok(tightManifest.stats.omittedLevel2ItemCount >= 1);
      assert.ok(tightManifest.stats.totalBundleWrittenBytes <= tightBudget);
      const tightGroupMd = fs.readFileSync(path.join(tightDir, "groups", "ag-001.md"), "utf8");
      assert.ok(tightGroupMd.includes("超预算省略"));
    } finally {
      fs.rmSync(tightDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RVF 回归：落盘安全边界（拒绝未脱敏、清旧残留、路径穿越拦截、参数校验）、CLI 软链与 Codex UUID", () => {
  const jsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-sec",
      origin: { kind: "human" },
      timestamp: "2026-12-10T05:00:00Z",
      message: { role: "user", content: "检查 --redact 与安全边界" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-10T05:00:01Z",
      message: { id: "m1", content: [{ type: "text", text: "已确认安全边界。" }] },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/s-sec.jsonl");
  const unredactedTrace = buildSessionExtractionTrace(parsed, { redactSecrets: false });
  const redactedTrace = buildSessionExtractionTrace(parsed, { redactSecrets: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-rvf-sec-"));

  try {
    // F01: 落盘层禁止 redactSecrets=false
    assert.throws(
      () => materializeProgressiveContextBundle(unredactedTrace, path.join(tmpDir, "bad")),
      /强制要求 redactSecrets=true/,
    );

    // F10 + FR03: 普通非包目录已有 groups/items 时拒绝误删；既有分层包目录覆写时仅清理 ag-*.md / item-*.txt
    const foreignDir = path.join(tmpDir, "foreign-notes");
    fs.mkdirSync(path.join(foreignDir, "items"), { recursive: true });
    const foreignNote = path.join(foreignDir, "items", "my-note.txt");
    fs.writeFileSync(foreignNote, "用户个人笔记，绝不能被误删", "utf8");
    assert.throws(
      () => materializeProgressiveContextBundle(redactedTrace, foreignDir),
      /安全拒绝/,
    );
    assert.equal(fs.readFileSync(foreignNote, "utf8"), "用户个人笔记，绝不能被误删");

    const bundleDir = path.join(tmpDir, "bundle");
    materializeProgressiveContextBundle(redactedTrace, bundleDir);
    fs.writeFileSync(path.join(bundleDir, "items", "item-999.txt"), "stale snapshot item", "utf8");
    fs.writeFileSync(path.join(bundleDir, "items", "user-keep.txt"), "custom non-bundle file", "utf8");
    materializeProgressiveContextBundle(redactedTrace, bundleDir);
    assert.equal(fs.existsSync(path.join(bundleDir, "items", "item-999.txt")), false);
    assert.equal(fs.existsSync(path.join(bundleDir, "items", "user-keep.txt")), true);

    // FR06: 单条超大消息触发整包预算硬强制，实际磁盘写出总字节严格 <= maxTotalBytes 且 JSON 均合法
    const megaBudget = 16 * 1024;
    const megaJsonl = JSON.stringify({
      type: "user",
      uuid: "u-mega",
      sessionId: "s-mega",
      origin: { kind: "human" },
      timestamp: "2026-12-10T05:00:00Z",
      message: { role: "user", content: "超大上下文内容：".repeat(5000) },
    });
    const megaTrace = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(megaJsonl, "claude", "/tmp/mega.jsonl"),
    );
    const megaDir = path.join(tmpDir, "mega-bundle");
    const megaManifest = materializeProgressiveContextBundle(megaTrace, megaDir, {
      maxTotalBytes: megaBudget,
    });
    const walkSize = (dir: string): number => {
      let sum = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        sum += entry.isDirectory() ? walkSize(full) : fs.statSync(full).size;
      }
      return sum;
    };
    const actualDiskBytes = walkSize(megaDir);
    assert.ok(actualDiskBytes <= megaBudget, `磁盘实际总字节 ${actualDiskBytes} 超出预算 ${megaBudget}`);
    assert.ok(megaManifest.stats.totalBundleWrittenBytes <= megaBudget);
    assert.doesNotThrow(() =>
      JSON.parse(fs.readFileSync(path.join(megaDir, "01-intent-evidence.json"), "utf8")),
    );

    // F10: inspectProgressiveContextBundle 拦截 manifest 路径穿越与非法分页参数
    const evilBundleDir = path.join(tmpDir, "evil-bundle");
    materializeProgressiveContextBundle(redactedTrace, evilBundleDir);
    const evilManifestPath = path.join(evilBundleDir, "manifest.json");
    const evilManifest = JSON.parse(fs.readFileSync(evilManifestPath, "utf8"));
    evilManifest.files.condensedContextPath = "../../etc/passwd";
    fs.writeFileSync(evilManifestPath, JSON.stringify(evilManifest), "utf8");
    const traversalRes = inspectProgressiveContextBundle(evilBundleDir, { mode: "condensed" });
    assert.equal(traversalRes.ok, false);
    assert.ok(traversalRes.error?.includes("越界路径"));

    const badOffset = inspectProgressiveContextBundle(bundleDir, {
      mode: "item",
      itemId: "item-001",
      offsetLines: -1,
    });
    assert.equal(badOffset.ok, false);

    // F19 & F01 & FR13: CLI 参数校验、裸 --redact 开关、--flag=value、--search 放行 -- 前缀
    const srcFile = path.join(tmpDir, "in.jsonl");
    fs.writeFileSync(srcFile, jsonl, "utf8");
    assert.equal(runCli(["materialize-bundle", "--input", srcFile, "--out-dir", path.join(tmpDir, "b2"), "--redact", "false"]), 2);
    assert.equal(runCli(["extract", `--input=${srcFile}`, "--projection=markdown", "--redact"]), 0);
    assert.equal(runCli(["extract", `--input=${srcFile}`, "--harness=invalid"]), 2);
    assert.equal(runCli(["extract", `--input=${srcFile}`, "--projection=invalid"]), 2);
    assert.equal(runCli(["extract", "--input", path.join(tmpDir, "not-exist.jsonl")]), 1);
    assert.equal(runCli(["inspect-bundle", `--bundle-dir=${bundleDir}`, "--level=invalid"]), 2);
    assert.equal(runCli(["inspect-bundle", `--bundle-dir=${bundleDir}`, "--search", "--redact"]), 0);

    // F02 & FR12: 无需预先构建即可通过源码符号链接验证 CLI 入口；若 dist 产物已最新编译也一并验证
    const srcCliPath = path.join(PACKAGE_ROOT, "src", "cli", "index.ts");
    const srcSymlinkBin = path.join(tmpDir, "dscc-src-bin");
    fs.symlinkSync(srcCliPath, srcSymlinkBin);
    const srcCliStdout = execFileSync(
      process.execPath,
      [srcSymlinkBin, "extract", `--input=${srcFile}`, "--projection=intent", "--redact"],
      { encoding: "utf8" },
    );
    const parsedSrcOut = JSON.parse(srcCliStdout);
    assert.equal(parsedSrcOut.harness, "claude");
    assert.equal(parsedSrcOut.signals.length, 1);

    const distCliPath = path.join(PACKAGE_ROOT, "dist", "cli", "index.js");
    if (
      fs.existsSync(distCliPath) &&
      fs.statSync(distCliPath).mtimeMs >= fs.statSync(srcCliPath).mtimeMs - 50
    ) {
      const distSymlinkBin = path.join(tmpDir, "deterministic-session-context");
      fs.symlinkSync(distCliPath, distSymlinkBin);
      const cliStdout = execFileSync(
        process.execPath,
        [distSymlinkBin, "extract", `--input=${srcFile}`, "--projection=intent"],
        { encoding: "utf8" },
      );
      const parsedOut = JSON.parse(cliStdout);
      assert.equal(parsedOut.harness, "claude");
      assert.equal(parsedOut.signals.length, 1);
    }

    // F21: Codex discoverLocalHarnessSessions 提取末尾 UUID
    const fakeHome = path.join(tmpDir, "fake-home");
    const codexDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "10");
    fs.mkdirSync(codexDir, { recursive: true });
    const fakeUuid = "019a1234-5678-7abc-8def-1234567890ab";
    fs.writeFileSync(
      path.join(codexDir, `rollout-2026-12-10T10-00-00-${fakeUuid}.jsonl`),
      '{"type":"session_meta","payload":{"id":"x"}}\n',
      "utf8",
    );
    const discovered = discoverLocalHarnessSessions({ homeDir: fakeHome, limitPerHarness: 5 });
    const codexHit = discovered.find((d) => d.harness === "codex");
    assert.ok(codexHit);
    assert.equal(codexHit.sessionIdHint, fakeUuid);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-1 Fail-Fast 闸门：unknown_dialect、退出码 0/2/3/4/5、Claude 认证故障诊断、Staging 保护与旧版 v1 空包拒绝", () => {
  // 1. 内容优先嗅探：未知 envelope 即使携带 .claude/.codex/antigravity 路径提示也必须返回 unknown_dialect
  const unknownEnvelope = JSON.stringify({ event: "custom_unmapped", payload: { x: 1 } }) + "\n";
  assert.equal(detectDialectFromJsonl(unknownEnvelope, "/Users/a/.claude/projects/x.jsonl"), "unknown_dialect");
  assert.equal(detectHarnessFromJsonl(unknownEnvelope, "/Users/a/.codex/sessions/x.jsonl"), "unknown_dialect");
  assert.equal(detectHarnessFromJsonl(unknownEnvelope, "/Users/a/antigravity/transcript_full.jsonl"), "unknown_dialect");

  assert.throws(
    () => parseTranscriptWithAdapter("", "auto", "/tmp/empty.jsonl"),
    (err) => isDsccError(err) && err.code === "E_EMPTY_INPUT" && err.exitCode === 3,
  );
  assert.throws(
    () => parseTranscriptWithAdapter("[]\n", "auto", "/tmp/arr.jsonl"),
    (err) => isDsccError(err) && err.code === "E_NO_RECORDS" && err.exitCode === 3,
  );
  assert.throws(
    () => parseTranscriptWithAdapter(unknownEnvelope, "codex", "/tmp/unknown.jsonl"),
    (err) => isDsccError(err) && err.code === "E_UNKNOWN_DIALECT" && err.exitCode === 3,
  );

  // 2. assertPublishable 7 项分支完整验证
  assert.throws(
    () => assertPublishable(0, 0, 0, { level2ItemCount: 0, omittedLevel2ItemCount: 0 }, 0, 0),
    (err) => isDsccError(err) && err.code === "E_EMPTY_INPUT" && err.exitCode === 3,
  );
  assert.throws(
    () => assertPublishable(10, 0, 0, { level2ItemCount: 0, omittedLevel2ItemCount: 0 }, 0, 0),
    (err) => isDsccError(err) && err.code === "E_NO_RECORDS" && err.exitCode === 3,
  );
  assert.throws(
    () => assertPublishable(10, 1, 0, { level2ItemCount: 0, omittedLevel2ItemCount: 0 }, 0, 0),
    (err) => isDsccError(err) && err.code === "E_NO_SEMANTIC_RECORDS" && err.exitCode === 3,
  );
  assert.throws(
    () => assertPublishable(10, 1, 1, { level2ItemCount: 0, omittedLevel2ItemCount: 0 }, 0, 0),
    (err) => isDsccError(err) && err.code === "E_EMPTY_L2" && err.exitCode === 4,
  );
  assert.throws(
    () => assertPublishable(10, 1, 1, { level2ItemCount: 2, omittedLevel2ItemCount: 0 }, 1, 1),
    (err) => isDsccError(err) && err.code === "E_INDEX_MISMATCH" && err.exitCode === 4,
  );
  assert.throws(
    () => assertPublishable(10, 1, 1, { level2ItemCount: 1, omittedLevel2ItemCount: 1 }, 1, 0),
    (err) => isDsccError(err) && err.code === "E_NO_MATERIALIZED_L2" && err.exitCode === 4,
  );
  assert.throws(
    () => assertPublishable(10, 1, 1, { level2ItemCount: 2, omittedLevel2ItemCount: 0 }, 2, 1),
    (err) => isDsccError(err) && err.code === "E_BODY_COUNT_MISMATCH" && err.exitCode === 4,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr1-"));
  try {
    // 3. Claude stream-json 认证失败样本：识别诊断、CLI 返回 exit 3 且不写 manifest.json
    const claudeAuthErrFile = path.join(tmpDir, "claude-auth-err.stdout");
    const claudeAuthOutDir = path.join(tmpDir, "claude-auth-bundle");
    fs.writeFileSync(
      claudeAuthErrFile,
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Not logged in · Please run /login",
        session_id: "sess-claude-auth-err",
        terminal_reason: "api_error",
      }) + "\n",
      "utf8",
    );
    const parsedAuthErr = parseTranscriptWithAdapter(
      fs.readFileSync(claudeAuthErrFile, "utf8"),
      "auto",
      claudeAuthErrFile,
    );
    assert.equal(parsedAuthErr.dialect, "claude.stream-json.v1");
    assert.equal(parsedAuthErr.diagnostics?.[0]?.code, "harness_unavailable");
    assert.equal(parsedAuthErr.diagnostics?.[0]?.subcode, "authentication_required");

    assert.equal(
      runCli(["materialize-bundle", "--input", claudeAuthErrFile, "--out-dir", claudeAuthOutDir]),
      3,
    );
    assert.equal(fs.existsSync(path.join(claudeAuthOutDir, "manifest.json")), false);

    // 4. 空输入、[]\n、未知协议 CLI 均返回 exit 3 且不写 manifest
    const arrFile = path.join(tmpDir, "arr.jsonl");
    fs.writeFileSync(arrFile, "[]\n", "utf8");
    assert.equal(
      runCli(["materialize-bundle", "--input", arrFile, "--out-dir", path.join(tmpDir, "arr-out")]),
      3,
    );

    const unknownFile = path.join(tmpDir, "unknown.jsonl");
    fs.writeFileSync(unknownFile, unknownEnvelope, "utf8");
    assert.equal(
      runCli([
        "materialize-bundle",
        "--input",
        unknownFile,
        "--harness",
        "codex",
        "--out-dir",
        path.join(tmpDir, "unknown-out"),
      ]),
      3,
    );

    // 5. 合法 v2.0 bundle 落盘 + verify-bundle 通过 + staging 失败不破坏既有有效 bundle
    const validFile = path.join(tmpDir, "valid.jsonl");
    const validJsonl = [
      {
        type: "user",
        uuid: "u1",
        sessionId: "sess-pr1-valid",
        origin: { kind: "human" },
        timestamp: "2026-12-12T01:00:00Z",
        message: { role: "user", content: "核验 v2 bundle 发布与校验流程。" },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-12T01:00:01Z",
        message: {
          id: "m1",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/core/errors.ts" } },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-12T01:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "export class DsccError {}" }],
        },
      },
      {
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-12-12T01:00:03Z",
        message: { id: "m2", content: [{ type: "text", text: "校验完成。" }] },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    fs.writeFileSync(validFile, validJsonl, "utf8");

    const validBundleDir = path.join(tmpDir, "valid-bundle");
    const parsedValid = parseTranscriptWithAdapter(validJsonl, "claude", validFile);
    const traceValid = buildSessionExtractionTrace(parsedValid);
    const manifest = materializeProgressiveContextBundle(traceValid, validBundleDir);
    assert.equal(manifest.schemaVersion, "2.0");
    assert.equal(manifest.verifiedLevel2BodyCount, 1);

    // CLI verify-bundle 通过（exit 0）
    assert.equal(
      runCli([
        "verify-bundle",
        "--bundle-dir",
        validBundleDir,
        "--expected-source-digest",
        manifest.sourceDigest,
      ]),
      0,
    );

    // 用极端过小预算覆盖已有有效目录 → 抛 E_NO_MATERIALIZED_L2 (exit 4)，但原目录完好无损且无 staging 残留
    assert.equal(
      runCli([
        "materialize-bundle",
        "--input",
        validFile,
        "--out-dir",
        validBundleDir,
        "--max-total-bytes",
        "128",
      ]),
      4,
    );
    const postFailVerify = verifyProgressiveContextBundle(validBundleDir);
    assert.equal(postFailVerify.bundleRootDigest, manifest.bundleRootDigest);
    assert.equal(
      fs.readdirSync(tmpDir).some((n) => n.startsWith(".dscc-staging-")),
      false,
    );

    // 未解决来源冲突默认返回 exit 5
    const conflictTrace = {
      ...traceValid,
      metadata: {
        ...traceValid.metadata,
        unresolvedSourceConflicts: [
          {
            conflictId: "conflict-1",
            kind: "terminal_state_mismatch" as const,
            severity: "error" as const,
            resolved: false,
            summary: "stdout=DONE vs native=CANCELED",
            conversationId: "conv-1",
            stepIndex: 36,
            sources: [
              { sourceKind: "stdout", state: "DONE", sourceRefs: ["stdout:L68"] },
              { sourceKind: "native", state: "CANCELED", sourceRefs: ["native:L37"] },
            ],
          },
        ],
      },
    };
    assert.throws(
      () => materializeProgressiveContextBundle(conflictTrace, path.join(tmpDir, "conflict-out")),
      (err) => isDsccError(err) && err.code === "E_UNRESOLVED_SOURCE_CONFLICT" && err.exitCode === 5,
    );

    // 6. 旧版 v1 空包与旧版 v1 .complete.json 必须 100% 拒绝（E_LEGACY_CACHE_REJECTED, exit 4）
    const legacyV1Dir = path.join(tmpDir, "legacy-v1-empty");
    fs.mkdirSync(path.join(legacyV1Dir, "groups"), { recursive: true });
    fs.mkdirSync(path.join(legacyV1Dir, "items"), { recursive: true });
    fs.writeFileSync(path.join(legacyV1Dir, "00-condensed-context.md"), "# empty\n", "utf8");
    fs.writeFileSync(path.join(legacyV1Dir, "01-intent-evidence.json"), '{"signals":[]}\n', "utf8");
    fs.writeFileSync(
      path.join(legacyV1Dir, "manifest.json"),
      JSON.stringify({
        schemaVersion: "1.0",
        harness: "claude",
        stats: { rawLineCount: 10, rawTotalBytes: 1000, level2ItemCount: 0, omittedLevel2ItemCount: 0 },
        groupIndex: [],
        itemIndex: [],
      }),
      "utf8",
    );
    assert.throws(
      () => verifyProgressiveContextBundle(legacyV1Dir),
      (err) => isDsccError(err) && err.code === "E_LEGACY_CACHE_REJECTED" && err.exitCode === 4,
    );
    assert.equal(runCli(["verify-bundle", "--bundle-dir", legacyV1Dir]), 4);
    assert.throws(
      () => verifyCompletionMarker({ schemaVersion: "1.0", status: "complete" }, validBundleDir),
      (err) => isDsccError(err) && err.code === "E_LEGACY_CACHE_REJECTED" && err.exitCode === 4,
    );

    // v2 合法 .complete.json 应校验通过
    const markerReport = verifyCompletionMarker(
      {
        schemaVersion: "2.0",
        parserVersion: manifest.parserVersion,
        sourceDigest: manifest.sourceDigest,
        bundleRootDigest: manifest.bundleRootDigest,
      },
      validBundleDir,
    );
    assert.equal(markerReport.ok, true);

    // 7. 篡改 L2 正文必须触发 E_DIGEST_MISMATCH (exit 4)
    const tamperedDir = path.join(tmpDir, "tampered-bundle");
    fs.cpSync(validBundleDir, tamperedDir, { recursive: true });
    fs.appendFileSync(path.join(tamperedDir, "items", "item-001.txt"), "\nTAMPERED\n", "utf8");
    assert.throws(
      () => verifyProgressiveContextBundle(tamperedDir),
      (err) => isDsccError(err) && err.code === "E_DIGEST_MISMATCH" && err.exitCode === 4,
    );

    // 8. 注入悬空 Read 指针必须触发 E_DANGLING_REFERENCE (exit 4)
    const danglingDir = path.join(tmpDir, "dangling-bundle");
    fs.cpSync(validBundleDir, danglingDir, { recursive: true });
    fs.appendFileSync(
      path.join(danglingDir, "groups", "ag-001.md"),
      '\n- broken: Read("items/item-999.txt")\n',
      "utf8",
    );
    assert.throws(
      () => verifyProgressiveContextBundle(danglingDir),
      (err) => isDsccError(err) && err.code === "E_DANGLING_REFERENCE" && err.exitCode === 4,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
