import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { tryMaterializeProgressiveContextBundle } from "../src/bundle/progressive-context-bundle.ts";
import { sha256Digest } from "../src/core/crypto-and-canonical-json.ts";
import { utf8ByteLength } from "../src/core/redaction-and-noise.ts";
import {
  aggregateMetricsByHarness,
  assertQualityFacts,
  computeQualityFactsDigest,
  computeSourceSetDigest,
  createAcquisitionFailureFacts,
  normalizeReplayOptions,
  observeExtraction,
  withMaterialization,
  type SourceInputIdentity,
} from "../src/quality/index.ts";
import { computeSingleSessionLineRates } from "../src/quality/metrics.ts";

function makeSingleSource(text: string): SourceInputIdentity {
  return {
    role: "transcript",
    ordinal: 0,
    byteLength: utf8ByteLength(text),
    byteDigest: sha256Digest(text),
  };
}

test("PR-4 三种边界输入口径：空输入、10 行全坏、10 行合法但均未映射逐项相符", () => {
  // 1. 空输入
  const emptyObs = observeExtraction({
    input: { kind: "single", text: "", sourceFile: "/tmp/empty.jsonl", source: makeSingleSource("") },
    requestedHarness: "auto",
  });
  assert.equal(emptyObs.ok, false);
  assert.deepEqual(emptyObs.facts.outcome, {
    status: "failed",
    stage: "preflight",
    errorCode: "E_EMPTY_INPUT",
  });
  const emptyRates = computeSingleSessionLineRates(emptyObs.facts);
  assert.equal(emptyRates.parseFailureRate.rate, null);
  assert.equal(emptyRates.overallMappingRate.rate, null);
  assert.equal(emptyRates.conditionalMappingRate.rate, null);

  // 2. 10 行全坏
  const tenBad = Array.from({ length: 10 }, (_, i) => `{broken-${i}`).join("\n") + "\n";
  const badObs = observeExtraction({
    input: {
      kind: "single",
      text: tenBad,
      sourceFile: "/tmp/bad.jsonl",
      source: makeSingleSource(tenBad),
    },
    requestedHarness: "auto",
  });
  assert.equal(badObs.ok, false);
  assert.equal(badObs.facts.outcome.status, "failed");
  if (badObs.facts.outcome.status === "failed") {
    assert.equal(badObs.facts.outcome.errorCode, "E_NO_RECORDS");
  }
  const badRates = computeSingleSessionLineRates(badObs.facts);
  assert.equal(badRates.parseFailureRate.numerator, 10);
  assert.equal(badRates.parseFailureRate.denominator, 10);
  assert.equal(badRates.parseFailureRate.rate, 1);
  assert.equal(badRates.overallMappingRate.numerator, 0);
  assert.equal(badRates.overallMappingRate.denominator, 10);
  assert.equal(badRates.overallMappingRate.rate, 0);
  assert.equal(badRates.conditionalMappingRate.denominator, 0);
  assert.equal(badRates.conditionalMappingRate.rate, null);

  // 3. 10 行合法 JSON 对象但均未映射（未知方言）
  const tenUnknown =
    Array.from({ length: 10 }, (_, i) => JSON.stringify({ weird: i, data: "ok" })).join("\n") +
    "\n";
  const unknownObs = observeExtraction({
    input: {
      kind: "single",
      text: tenUnknown,
      sourceFile: "/tmp/unknown.jsonl",
      source: makeSingleSource(tenUnknown),
    },
    requestedHarness: "auto",
  });
  assert.equal(unknownObs.ok, false);
  assert.deepEqual(unknownObs.facts.outcome, {
    status: "failed",
    stage: "dialect",
    errorCode: "E_UNKNOWN_DIALECT",
  });
  assert.equal(unknownObs.facts.sources[0]!.lines.state, "collected");
  if (unknownObs.facts.sources[0]!.lines.state === "collected") {
    assert.equal(unknownObs.facts.sources[0]!.lines.value.nonBlank, 10);
    assert.equal(unknownObs.facts.sources[0]!.lines.value.jsonObject, 10);
  }
  const unknownRates = computeSingleSessionLineRates(unknownObs.facts);
  assert.equal(unknownRates.parseFailureRate.numerator, 0);
  assert.equal(unknownRates.parseFailureRate.denominator, 10);
  assert.equal(unknownRates.overallMappingRate.numerator, 0);
  assert.equal(unknownRates.overallMappingRate.denominator, 10);
  assert.equal(unknownRates.conditionalMappingRate.numerator, 0);
  assert.equal(unknownRates.conditionalMappingRate.denominator, 10);
});

test("PR-4 零内容泄漏、未实现块 not_collected 与运行时白名单校验", () => {
  const markers = {
    body: "CANARY_BODY_SECRET_9911",
    key: "CANARY_KEY_NAME_9922",
    recordType: "CANARY_RECORD_TYPE_9933",
    path: "/Users/CANARY_PATH_9944/secret-project/session.jsonl",
    error: "CANARY_ERROR_DETAIL_9955",
  };

  const jsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-canary",
      origin: { kind: "human" },
      timestamp: "2026-12-14T10:00:00Z",
      [markers.key]: "val",
      message: { role: "user", content: `请核对 ${markers.body}` },
    },
    {
      type: markers.recordType,
      uuid: "x1",
      timestamp: "2026-12-14T10:00:01Z",
    },
    {
      type: "result",
      subtype: "error",
      is_error: true,
      result: markers.error,
      terminal_reason: "api_error",
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const obs = observeExtraction({
    input: {
      kind: "single",
      text: jsonl,
      sourceFile: markers.path,
      source: makeSingleSource(jsonl),
    },
    requestedHarness: "claude",
    materialization: { maxTotalBytes: 16 * 1024 * 1024, allowUnresolvedConflicts: false },
  });
  assert.equal(obs.ok, true);
  if (!obs.ok) return;

  assert.deepEqual(obs.facts.envelopeShape, { state: "not_collected" });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr4-leak-"));
  try {
    const mat = tryMaterializeProgressiveContextBundle(obs.trace, path.join(tmpDir, "bundle"));
    assert.equal(mat.ok, true);
    const combinedFacts = withMaterialization(obs.facts, mat.observation);
    assertQualityFacts(combinedFacts);

    const serialized = JSON.stringify(combinedFacts);
    for (const [label, marker] of Object.entries(markers)) {
      assert.equal(
        serialized.includes(marker),
        false,
        `QualityFacts 泄漏了 ${label} 标记串: ${marker}`,
      );
    }

    // 破坏白名单（注入未知键）必须被 assertQualityFacts 拒绝
    assert.throws(
      () => assertQualityFacts({ ...combinedFacts, leakedField: "nope" }),
      /unknown key rejected/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-4 确定性、多源来源集合摘要变化、语义摘要跨路径/墙钟稳定与 ≤4 KiB 体积上限", () => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= 30; i += 1) {
    rows.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId: "sess-big-facts",
      origin: { kind: "human" },
      timestamp: `2026-12-14T10:00:${String(i).padStart(2, "0")}Z`,
      message: { role: "user", content: `步骤 ${i} 指令` },
    });
    rows.push({
      type: "assistant",
      uuid: `a-${i}`,
      timestamp: `2026-12-14T10:01:${String(i).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}`,
        content: [
          { type: "thinking", thinking: `分析步骤 ${i}` },
          { type: "tool_use", id: `t-${i}`, name: "Read", input: { file_path: `f-${i}.ts` } },
        ],
      },
    });
    rows.push({
      type: "user",
      uuid: `u-tr-${i}`,
      timestamp: `2026-12-14T10:02:${String(i).padStart(2, "0")}Z`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t-${i}`, content: `ok-${i}` }],
      },
    });
    rows.push({
      type: "assistant",
      uuid: `a-end-${i}`,
      timestamp: `2026-12-14T10:03:${String(i).padStart(2, "0")}Z`,
      message: { id: `m-end-${i}`, content: [{ type: "text", text: `完成 ${i}` }] },
    });
  }
  const bigJsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const srcIdentity = makeSingleSource(bigJsonl);

  const obsA = observeExtraction({
    input: { kind: "single", text: bigJsonl, sourceFile: "/host-a/dir/sess.jsonl", source: srcIdentity },
    requestedHarness: "claude",
    materialization: { maxTotalBytes: 16 * 1024 * 1024, allowUnresolvedConflicts: false },
  });
  const obsB = observeExtraction({
    input: { kind: "single", text: bigJsonl, sourceFile: "/host-b/other/sess.jsonl", source: srcIdentity },
    requestedHarness: "claude",
    materialization: { maxTotalBytes: 16 * 1024 * 1024, allowUnresolvedConflicts: false },
  });
  assert.equal(obsA.ok, true);
  assert.equal(obsB.ok, true);
  if (!obsA.ok || !obsB.ok) return;

  // 同输入同选项重复计算事实摘要一致
  assert.equal(computeQualityFactsDigest(obsA.facts), computeQualityFactsDigest(obsB.facts));
  assert.equal(obsA.facts.trace.state, "collected");
  assert.equal(obsB.facts.trace.state, "collected");
  if (obsA.facts.trace.state === "collected" && obsB.facts.trace.state === "collected") {
    // 改变 sourceFile 不影响 traceSemanticDigest
    assert.equal(obsA.facts.trace.value.traceSemanticDigest, obsB.facts.trace.value.traceSemanticDigest);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr4-size-"));
  try {
    const matA = tryMaterializeProgressiveContextBundle(obsA.trace, path.join(tmpDir, "b-a"), {
      generatedAtIso: "2026-12-14T00:00:00.000Z",
    });
    const matB = tryMaterializeProgressiveContextBundle(obsB.trace, path.join(tmpDir, "b-b"), {
      generatedAtIso: "2026-12-15T23:59:59.000Z",
    });
    assert.equal(matA.ok, true);
    assert.equal(matB.ok, true);

    // 改变 sourceFile 与 generatedAtIso，bundleSemanticDigest 不变
    assert.equal(matA.observation.bundleSemanticDigest, matB.observation.bundleSemanticDigest);

    const factsWithBundle = withMaterialization(obsA.facts, matA.observation);
    const bytes = utf8ByteLength(JSON.stringify(factsWithBundle));
    assert.ok(bytes <= 4096, `含物化块的大会话事实序列化 ${bytes} bytes 超过 4 KiB 上限`);

    // 多源来源集合摘要：仅改 stdout 来源字节，sourceSetDigest 必须变化
    const baseSources: SourceInputIdentity[] = [
      { role: "antigravity_native", ordinal: 0, byteLength: 100, byteDigest: sha256Digest("native-v1") },
      { role: "antigravity_stdout", ordinal: 0, byteLength: 200, byteDigest: sha256Digest("stdout-v1") },
    ];
    const changedStdoutSources: SourceInputIdentity[] = [
      { role: "antigravity_native", ordinal: 0, byteLength: 100, byteDigest: sha256Digest("native-v1") },
      { role: "antigravity_stdout", ordinal: 0, byteLength: 201, byteDigest: sha256Digest("stdout-v2") },
    ];
    assert.notEqual(
      computeSourceSetDigest(baseSources),
      computeSourceSetDigest(changedStdoutSources),
    );

    // 采集失败事实与指标归约校验
    const acqFail = createAcquisitionFailureFacts(
      "file_missing",
      normalizeReplayOptions("auto"),
    );
    assert.equal(acqFail.outcome.status, "failed");
    const agg = aggregateMetricsByHarness([factsWithBundle, acqFail]);
    assert.equal(agg.claude!.sampleCount, 1);
    assert.equal(agg.claude!.smallSampleCountsOnly, true);
    assert.equal(agg.unknown!.failedCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
