import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import {
  inspectProgressiveContextBundle,
  materializeProgressiveContextBundle,
} from "../src/bundle/progressive-context-bundle.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

test("静态架构红线：src/core 与 src/adapters 零 node:* 模块导入（确保浏览器与 Vite 前端安全）", () => {
  const dirs = [
    path.join(PACKAGE_ROOT, "src", "core"),
    path.join(PACKAGE_ROOT, "src", "adapters"),
  ];
  const forbiddenImportRe = /(?:from\s+["']node:|require\(\s*["']node:|from\s+["'](?:fs|path|os|crypto|child_process)["'])/;

  for (const dir of dirs) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
    assert.ok(files.length > 0, `${dir} 应包含 TypeScript 源文件`);
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const src = fs.readFileSync(fullPath, "utf8");
      assert.equal(
        forbiddenImportRe.test(src),
        false,
        `浏览器安全模块 ${fullPath} 禁止导入 node:* 或内置 Node 模块`,
      );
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

    // 验证极小整包预算会优雅省略 Level 2 大文件
    const tightDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-tight-"));
    try {
      const tightManifest = materializeProgressiveContextBundle(trace, tightDir, {
        maxTotalBytes: 100,
      });
      assert.equal(tightManifest.stats.omittedLevel2ItemCount, 2);
      assert.equal(tightManifest.itemIndex[0]?.omittedDueToBundleBudget, true);
    } finally {
      fs.rmSync(tightDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
