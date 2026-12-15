import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import { tryMaterializeProgressiveContextBundle } from "../src/bundle/progressive-context-bundle.ts";
import { verifyProgressiveContextBundle } from "../src/bundle/verify-bundle.ts";
import { runCli } from "../src/cli/index.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";
import { assertQualityFacts, type QualityFacts } from "../src/quality/index.ts";
import { FAILURE_CHALLENGE_PROTECTION_MAP } from "./regression-cases/protection-map.ts";
import type { RegressionCase } from "./regression-cases/types.ts";

const REGRESSION_CASES: readonly RegressionCase[] = [
  {
    id: "R1",
    protects: "41 条信号遇 60 KB 紧预算时，末尾否决必须同时保留在落盘 L0 与意图文件中，且 completeness 诚实降级",
    origin: "observed_then_handwritten",
    knownBadRevision: "8411d7d6",
    run() {
      const rows: Record<string, unknown>[] = [];
      for (let i = 1; i <= 40; i += 1) {
        rows.push({
          type: "user",
          uuid: `r1-u-${i}`,
          sessionId: "sess-r1",
          origin: { kind: "human" },
          timestamp: `2026-12-14T10:00:${String(i % 60).padStart(2, "0")}Z`,
          message: { role: "user", content: `需求 ${i}：${"补充背景。".repeat(45)}` },
        });
        rows.push({
          type: "assistant",
          uuid: `r1-a-${i}`,
          timestamp: `2026-12-14T10:01:${String(i % 60).padStart(2, "0")}Z`,
          message: {
            id: `r1-m-${i}`,
            content: [{ type: "text", text: `分析 ${i}：${"长段解释。".repeat(40)}` }],
          },
        });
      }
      rows.push({
        type: "user",
        uuid: "r1-u-41",
        sessionId: "sess-r1",
        origin: { kind: "human" },
        timestamp: "2026-12-14T11:00:00Z",
        message: { role: "user", content: "不要发布，等我确认" },
      });
      const jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
      const trace = buildSessionExtractionTrace(
        parseTranscriptWithAdapter(jsonl, "claude", "/tmp/r1.jsonl"),
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-r1-"));
      try {
        const outDir = path.join(tmpDir, "bundle");
        const outcome = tryMaterializeProgressiveContextBundle(trace, outDir, {
          maxTotalBytes: 60_000,
        });
        assert.equal(outcome.ok, true);
        if (!outcome.ok) return;
        const l0 = fs.readFileSync(path.join(outDir, "00-condensed-context.md"), "utf8");
        const intent = JSON.parse(
          fs.readFileSync(path.join(outDir, "01-intent-evidence.json"), "utf8"),
        ) as { signals: Array<{ text: string }> };
        assert.ok(l0.includes("不要发布，等我确认"));
        assert.equal(intent.signals.length, 41);
        assert.ok(intent.signals.some((s) => s.text.includes("不要发布，等我确认")));
        assert.equal(outcome.manifest.completeness, "partial_with_known_structural_gaps");
        verifyProgressiveContextBundle(outDir);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "R2",
    protects: "全新上游记录类型不得被适配器兜底吞成 known_metadata，必须保持 unclassified 与 unmapped_record",
    origin: "observed_then_handwritten",
    knownBadRevision: "8411d7d6",
    run() {
      const jsonl = [
        {
          type: "user",
          uuid: "r2-u1",
          sessionId: "sess-r2",
          origin: { kind: "human" },
          timestamp: "2026-12-14T10:00:00Z",
          message: { role: "user", content: "核对未知上游记录类型" },
        },
        {
          type: "brand_new_upstream_record",
          uuid: "r2-new",
          timestamp: "2026-12-14T10:00:01Z",
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n");
      const trace = buildSessionExtractionTrace(
        parseTranscriptWithAdapter(jsonl, "claude", "/tmp/r2.jsonl"),
      );
      const unknownRow = trace.rawLines[1]!;
      assert.equal(unknownRow.classification, "unclassified");
      assert.equal(unknownRow.reasonCode, "unmapped_record");
    },
  },
  {
    id: "R3",
    protects: "未知内容块与正常文本同处一行时不得静默跳过，必须保留正常映射并记 unrecognizedContentBlocks = 1",
    origin: "observed_then_handwritten",
    knownBadRevision: "8411d7d6",
    run() {
      const jsonl = [
        {
          type: "user",
          uuid: "r3-u1",
          sessionId: "sess-r3",
          origin: { kind: "human" },
          timestamp: "2026-12-14T10:00:00Z",
          message: { role: "user", content: "检查未知内容块" },
        },
        {
          type: "assistant",
          uuid: "r3-a1",
          timestamp: "2026-12-14T10:00:01Z",
          message: {
            id: "r3-m1",
            content: [
              { type: "text", text: "正常文本保留" },
              { type: "future_canvas_block", payload: { v: 1 } },
            ],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n");
      const trace = buildSessionExtractionTrace(
        parseTranscriptWithAdapter(jsonl, "claude", "/tmp/r3.jsonl"),
      );
      assert.equal(trace.rawLines[1]!.classification, "mapped");
      assert.equal(trace.rawLines[1]!.unrecognizedContentBlocks, 1);
      assert.ok(
        trace.canonicalItems.some(
          (item) => item.kind === "assistant_message" && item.text.includes("正常文本保留"),
        ),
        "未知内容块同行的正常文本正文必须被完整保留",
      );
    },
  },
];

test("PR-5 回归闭环：F01–F10 保护登记完整且 R1–R3 全部通过", () => {
  for (let i = 1; i <= 10; i += 1) {
    const key = `F${String(i).padStart(2, "0")}` as `F${string}`;
    assert.ok(
      FAILURE_CHALLENGE_PROTECTION_MAP[key]?.trim(),
      `protection-map 缺少 ${key} 描述`,
    );
  }

  const seenIds = new Set<string>();
  for (const rc of REGRESSION_CASES) {
    assert.equal(seenIds.has(rc.id), false, `重复回归 ID: ${rc.id}`);
    seenIds.add(rc.id);
    rc.run();
  }
});

test("PR-5 CLI --quality-facts-out：成功与业务失败均写出合法事实，参数错误不写，写失败不改业务退出码", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr5-cli-"));
  try {
    // 1. 空输入 extract → 退出码 3 且写出合法 QualityFacts
    const emptyFile = path.join(tmpDir, "empty.jsonl");
    const emptyFactsFile = path.join(tmpDir, "empty-facts.json");
    fs.writeFileSync(emptyFile, "", "utf8");
    const emptyCode = runCli([
      "extract",
      "--input",
      emptyFile,
      "--quality-facts-out",
      emptyFactsFile,
    ]);
    assert.equal(emptyCode, 3);
    const emptyFacts = JSON.parse(fs.readFileSync(emptyFactsFile, "utf8")) as QualityFacts;
    assertQualityFacts(emptyFacts);
    assert.deepEqual(emptyFacts.outcome, {
      status: "failed",
      stage: "preflight",
      errorCode: "E_EMPTY_INPUT",
    });

    // 2. 缺失文件 extract → 退出码 1 且写出 acquire/file_missing 事实
    const missingFactsFile = path.join(tmpDir, "missing-facts.json");
    const missingCode = runCli([
      "extract",
      "--input",
      path.join(tmpDir, "nope.jsonl"),
      "--quality-facts-out",
      missingFactsFile,
    ]);
    assert.equal(missingCode, 1);
    const missingFacts = JSON.parse(fs.readFileSync(missingFactsFile, "utf8")) as QualityFacts;
    assertQualityFacts(missingFacts);
    assert.deepEqual(missingFacts.outcome, {
      status: "failed",
      stage: "acquire",
      errorCode: "file_missing",
    });

    // 3. 合法输入 extract 与 materialize-bundle → 退出码 0 且写出完整事实
    const validFile = path.join(tmpDir, "valid.jsonl");
    fs.writeFileSync(
      validFile,
      [
        {
          type: "user",
          uuid: "u1",
          sessionId: "s-cli",
          origin: { kind: "human" },
          timestamp: "2026-12-14T10:00:00Z",
          message: { role: "user", content: "检查 CLI 质量事实输出" },
        },
        {
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-12-14T10:00:01Z",
          message: { id: "m1", content: [{ type: "text", text: "已检查完毕。" }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const extractOutFile = path.join(tmpDir, "extract.out.json");
    const extractFactsFile = path.join(tmpDir, "extract-facts.json");
    assert.equal(
      runCli([
        "extract",
        "--input",
        validFile,
        "--out",
        extractOutFile,
        "--quality-facts-out",
        extractFactsFile,
      ]),
      0,
    );
    const extractFacts = JSON.parse(fs.readFileSync(extractFactsFile, "utf8")) as QualityFacts;
    assertQualityFacts(extractFacts);
    assert.deepEqual(extractFacts.outcome, { status: "completed", reached: "projection" });

    const bundleDir = path.join(tmpDir, "bundle");
    const bundleFactsFile = path.join(tmpDir, "bundle-facts.json");
    assert.equal(
      runCli([
        "materialize-bundle",
        "--input",
        validFile,
        "--out-dir",
        bundleDir,
        "--quality-facts-out",
        bundleFactsFile,
      ]),
      0,
    );
    const bundleFacts = JSON.parse(fs.readFileSync(bundleFactsFile, "utf8")) as QualityFacts;
    assertQualityFacts(bundleFacts);
    assert.deepEqual(bundleFacts.outcome, { status: "completed", reached: "publish" });
    assert.equal(bundleFacts.bundle.state, "collected");

    // 4. 预算过小 materialize-bundle 失败 → 退出码 4 且写出 materialize 失败事实
    const failBundleFactsFile = path.join(tmpDir, "fail-bundle-facts.json");
    assert.equal(
      runCli([
        "materialize-bundle",
        "--input",
        validFile,
        "--out-dir",
        path.join(tmpDir, "bundle-fail"),
        "--max-total-bytes",
        "128",
        "--quality-facts-out",
        failBundleFactsFile,
      ]),
      4,
    );
    const failBundleFacts = JSON.parse(
      fs.readFileSync(failBundleFactsFile, "utf8"),
    ) as QualityFacts;
    assertQualityFacts(failBundleFacts);
    assert.equal(failBundleFacts.outcome.status, "failed");
    if (failBundleFacts.outcome.status === "failed") {
      assert.equal(failBundleFacts.outcome.stage, "materialize");
    }

    // 5. --quality-facts-out 指向已存在的目录（必然写失败）→ 仅告警，不改变业务退出码
    const dirAsFile = path.join(tmpDir, "cannot-write-dir");
    fs.mkdirSync(dirAsFile);
    assert.equal(
      runCli([
        "extract",
        "--input",
        validFile,
        "--out",
        extractOutFile,
        "--quality-facts-out",
        dirAsFile,
      ]),
      0,
    );
    assert.equal(
      runCli(["extract", "--input", emptyFile, "--quality-facts-out", dirAsFile]),
      3,
    );

    // 6. 参数错误（exit 2）不写事实文件
    const badArgFactsFile = path.join(tmpDir, "bad-arg-facts.json");
    assert.equal(
      runCli([
        "extract",
        "--input",
        validFile,
        "--harness",
        "invalid",
        "--quality-facts-out",
        badArgFactsFile,
      ]),
      2,
    );
    assert.equal(fs.existsSync(badArgFactsFile), false);
    // 7. 路径冲突防护：禁止 --quality-facts-out 覆盖 --input、--out 或 --out-dir 内受控文件
    const originalInputContent = fs.readFileSync(validFile, "utf8");
    assert.equal(
      runCli(["extract", "--input", validFile, "--quality-facts-out", validFile]),
      2,
    );
    assert.equal(fs.readFileSync(validFile, "utf8"), originalInputContent);

    const collideOut = path.join(tmpDir, "collide-out.json");
    assert.equal(
      runCli([
        "extract",
        "--input",
        validFile,
        "--out",
        collideOut,
        "--quality-facts-out",
        collideOut,
      ]),
      2,
    );
    assert.equal(fs.existsSync(collideOut), false);

    const manifestBeforeCollide = fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8");
    assert.equal(
      runCli([
        "materialize-bundle",
        "--input",
        validFile,
        "--out-dir",
        bundleDir,
        "--quality-facts-out",
        path.join(bundleDir, "manifest.json"),
      ]),
      2,
    );
    assert.equal(
      fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"),
      manifestBeforeCollide,
    );
    verifyProgressiveContextBundle(bundleDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
