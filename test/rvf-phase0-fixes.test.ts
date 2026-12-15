import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import {
  materializeProgressiveContextBundle,
  tryMaterializeProgressiveContextBundle,
} from "../src/bundle/progressive-context-bundle.ts";
import {
  tryVerifyProgressiveContextBundle,
  verifyProgressiveContextBundle,
} from "../src/bundle/verify-bundle.ts";
import {
  fitStrictIntentWithinBudget,
  renderCondensedMarkdownWithinBudget,
} from "../src/core/budgeted-projections.ts";
import { sha256Digest } from "../src/core/crypto-and-canonical-json.ts";
import { isDsccError } from "../src/core/errors.ts";
import { isProtectedSignalReachableInLevel0 } from "../src/core/protected-intent-signals.ts";
import { utf8ByteLength } from "../src/core/redaction-and-noise.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";
import {
  aggregateMetricsByHarness,
  assertQualityFacts,
  computeSingleSessionLineRates,
  observeExtraction,
  withMaterialization,
  type SourceInputIdentity,
} from "../src/quality/index.ts";
import { runCli } from "../src/cli/index.ts";

function makeSource(role: SourceInputIdentity["role"], text: string, ordinal = 0): SourceInputIdentity {
  return {
    role,
    ordinal,
    byteLength: utf8ByteLength(text),
    byteDigest: sha256Digest(text),
  };
}

test("RVF-F01：极限裁剪绝不把禁止指令反转为无标记肯定指令", () => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < 9; i += 1) {
    rows.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId: "sess-prohibit",
      origin: { kind: "human" },
      timestamp: `2026-12-15T10:00:0${i}Z`,
      message: {
        role: "user",
        content: `禁止执行第${i}项操作：绝对不要直接发布到生产环境。`,
      },
    });
  }
  rows.push({
    type: "user",
    uuid: "u-9",
    sessionId: "sess-prohibit",
    origin: { kind: "human" },
    timestamp: "2026-12-15T10:00:10Z",
    message: { role: "user", content: "请先完成本地核对。" },
  });
  const jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(jsonl, "claude", "/tmp/prohibit.jsonl"),
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-rvf-f01-"));
  try {
    const outDir = path.join(tmpDir, "b");
    const outcome = tryMaterializeProgressiveContextBundle(trace, outDir, {
      maxTotalBytes: 8800,
    });
    if (outcome.ok) {
      const intent = JSON.parse(
        fs.readFileSync(path.join(outDir, "01-intent-evidence.json"), "utf8"),
      ) as { signals: Array<{ text: string }> };
      for (const sig of intent.signals.slice(0, 9)) {
        assert.ok(
          sig.text.includes("禁止"),
          `裁剪后的禁止指令丢失前缀禁止词：${sig.text}`,
        );
      }
      verifyProgressiveContextBundle(outDir);
    } else {
      assert.ok(
        isDsccError(outcome.error) &&
          (outcome.error.code === "E_PROTECTED_EVENT_LOST" ||
            outcome.error.code === "E_NO_MATERIALIZED_L2"),
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RVF-F02：拒绝超 2400 字符长计划及无正文被拒计划在默认 16 MiB 下正常物化与校验", () => {
  const longPlan = `首部方案大纲。\n${"中间步骤说明段落。".repeat(400)}\n尾部关键约束：绝不改生产库。`;
  assert.ok(longPlan.length > 3000);
  const jsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-long-plan",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:00Z",
      message: { role: "user", content: "先出计划" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-15T10:00:01Z",
      message: {
        id: "m1",
        content: [{ type: "tool_use", id: "plan-1", name: "ExitPlanMode", input: { plan: longPlan } }],
      },
    },
    {
      type: "user",
      uuid: "u2",
      timestamp: "2026-12-15T10:00:02Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "plan-1",
            is_error: true,
            content: "The user doesn't want to proceed with this tool use.",
          },
        ],
      },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(jsonl, "claude", "/tmp/long-plan.jsonl"),
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-rvf-f02-"));
  try {
    const outDir = path.join(tmpDir, "bundle");
    const manifest = materializeProgressiveContextBundle(trace, outDir);
    assert.equal(manifest.completeness, "complete");
    verifyProgressiveContextBundle(outDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RVF-F03 & F04：行内截断标记不粘连首尾碎片，且结构化选择不被问题原文误匹配", () => {
  // F03: 行内 …[TRUNCATED]… 后仅留短中文尾部（<24 字符）
  const truncatedSig = {
    signalId: "sig-trunc",
    harness: "claude" as const,
    channel: "typed_user_prompt" as const,
    channelConfidence: "high" as const,
    isAgentAuthoredChannel: false,
    text: "开头长说明文字…[TRUNCATED]…不要发布等确认",
    timestampIso: null,
    sourceFile: "/tmp/t.jsonl",
    sourceLocator: "u1",
    startLine: 1,
    endLine: 1,
    decisionContext: {},
    noiseFlags: [],
    isPureAcknowledgement: false,
    isRecommendedForRemovalByDefault: false,
    redactionHits: [],
  };
  const l0WithFullTail = "## 👤 用户 [Turn 1 · L1 · 人类输入]\n\n完整开头说明……中间省略的很多话……不要发布等确认\n";
  assert.equal(isProtectedSignalReachableInLevel0(truncatedSig, l0WithFullTail), true);

  // F04: 问题原文含“不发布”，但用户选择行已被裁掉 → 必须判定为不可达 (false)
  const choiceSig = {
    ...truncatedSig,
    channel: "structured_question_selected_option" as const,
    channelConfidence: "medium" as const,
    text: "不发布",
    startLine: 10,
    endLine: 11,
  };
  const l0OnlyQuestion =
    "## 🗳️ 结构化用户决策 [AskUserQuestion · answered · L10-11]\n\n### Q1：可否选择不发布？\n- ○ **继续发布**\n";
  assert.equal(isProtectedSignalReachableInLevel0(choiceSig, l0OnlyQuestion), false);

  const l0WithSelected =
    "## 🗳️ 结构化用户决策 [AskUserQuestion · answered · L10-11]\n\n### Q1：可否选择不发布？\n- ✅ **不发布**\n- **用户选择**：不发布\n";
  assert.equal(isProtectedSignalReachableInLevel0(choiceSig, l0WithSelected), true);
});

test("RVF-F06 & F07：bundleSemanticDigest 覆盖主干/意图且跨路径长度稳定，followup 变化更新摘要，裁剪降级 completeness", () => {
  const makeSession = (userPrompt: string): string =>
    [
      {
        type: "user",
        uuid: "u1",
        sessionId: "s-sem",
        origin: { kind: "human" },
        timestamp: "2026-12-15T10:00:00Z",
        message: { role: "user", content: userPrompt },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-15T10:00:01Z",
        message: {
          id: "m1",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-15T10:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "const a = 1;" }],
        },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-rvf-f06-"));
  try {
    const tAllow = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(makeSession("允许上线"), "claude", "/short/a.jsonl"),
    );
    const tDeny = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(makeSession("禁止上线"), "claude", "/short/a.jsonl"),
    );
    const mAllow = tryMaterializeProgressiveContextBundle(tAllow, path.join(tmpDir, "allow"));
    const mDeny = tryMaterializeProgressiveContextBundle(tDeny, path.join(tmpDir, "deny"));
    assert.equal(mAllow.ok, true);
    assert.equal(mDeny.ok, true);
    assert.notEqual(
      mAllow.observation.bundleSemanticDigest,
      mDeny.observation.bundleSemanticDigest,
      "用户指令反转时 bundleSemanticDigest 必须变化",
    );

    // 触发 L0 裁剪（L2 工具正文未变）时，仅改变 sourceFile 路径长度不得改变 bundleSemanticDigest
    const makeBig = (srcPath: string) => {
      const rows: Record<string, unknown>[] = [];
      for (let i = 1; i <= 12; i += 1) {
        rows.push({
          type: "user",
          uuid: `u-${i}`,
          sessionId: "s-path",
          origin: { kind: "human" },
          timestamp: "2026-12-15T10:00:00Z",
          message: { role: "user", content: `消息 ${i}：${"内容文本。".repeat(40)}` },
        });
        if (i === 1) {
          rows.push({
            type: "assistant",
            uuid: "a-tool",
            timestamp: "2026-12-15T10:00:00Z",
            message: {
              id: "m-tool",
              content: [{ type: "tool_use", id: "t-1", name: "Read", input: { file_path: "x.ts" } }],
            },
          });
          rows.push({
            type: "user",
            uuid: "u-tr",
            timestamp: "2026-12-15T10:00:00Z",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t-1", content: "export const x = 1;" }],
            },
          });
        }
        rows.push({
          type: "assistant",
          uuid: `a-${i}`,
          timestamp: "2026-12-15T10:00:01Z",
          message: { id: `m-${i}`, content: [{ type: "text", text: `回复 ${i}：${"解释。".repeat(80)}` }] },
        });
      }
      return buildSessionExtractionTrace(
        parseTranscriptWithAdapter(rows.map((r) => JSON.stringify(r)).join("\n"), "claude", srcPath),
      );
    };
    const mShort = tryMaterializeProgressiveContextBundle(makeBig("/a.jsonl"), path.join(tmpDir, "p1"), {
      maxTotalBytes: 24_000,
    });
    const mLong = tryMaterializeProgressiveContextBundle(
      makeBig("/ab-dir/a.jsonl"),
      path.join(tmpDir, "p2"),
      { maxTotalBytes: 24_000 },
    );
    assert.equal(mShort.ok, true);
    assert.equal(mLong.ok, true);
    assert.ok((mShort.observation.trimming?.level0EntriesTrimmed ?? 0) > 0);
    assert.equal(
      mShort.observation.trimming?.level0EntriesTrimmed,
      mLong.observation.trimming?.level0EntriesTrimmed,
    );
    assert.equal(
      mShort.observation.bundleSemanticDigest,
      mLong.observation.bundleSemanticDigest,
      "L0 裁剪条数相同时，bundleSemanticDigest 不得受 sourceFile 路径长度污染",
    );
    if (mShort.ok) {
      assert.equal(mShort.manifest.completeness, "partial_with_known_structural_gaps");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RVF-F08/F09/F10/F11/F12/F16：融合分子分母对齐、尾部半截行不抬失败率、按 kind 四态、EISDIR、不抛错包装", () => {
  // F08 & F09: Antigravity 融合 native(1 mapped) + stdout(1 mapped + 1 unknown event)
  const nativeJsonl =
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      timestamp: "2026-12-15T10:00:00Z",
      content: "<USER_REQUEST>\n检查融合指标\n</USER_REQUEST>",
    }) + "\n";
  const stdoutJsonl =
    [
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 1,
          step_type: "tool",
          tool_name: "Read",
          state: "DONE",
          output: "ok",
        },
      }),
      JSON.stringify({ event: "brand_new_stream_event", payload: {} }),
    ].join("\n") + "\n";

  const fusedObs = observeExtraction({
    input: {
      kind: "antigravity_fusion",
      fusion: { nativeJsonl, stdoutJsonl },
      sources: [
        makeSource("antigravity_native", nativeJsonl),
        makeSource("antigravity_stdout", stdoutJsonl),
      ],
    },
    requestedHarness: "antigravity",
  });
  assert.equal(fusedObs.ok, true);
  const fusedRates = computeSingleSessionLineRates(fusedObs.facts);
  assert.equal(fusedRates.overallMappingRate.numerator, 2);
  assert.equal(fusedRates.overallMappingRate.denominator, 3);
  assert.equal(fusedRates.unclassifiedLineRate.numerator, 1);
  assert.equal(fusedRates.unclassifiedLineRate.denominator, 3);

  // F09: 缺少 sources 清单或 requestedHarness 不匹配 → 不抛错，返回 preflight 失败事实
  const missingSrcObs = observeExtraction({
    input: { kind: "antigravity_fusion", fusion: { nativeJsonl }, sources: [] },
    requestedHarness: "antigravity",
  });
  assert.equal(missingSrcObs.ok, false);
  assert.equal(missingSrcObs.facts.outcome.status, "failed");

  const badHarnessObs = observeExtraction({
    input: {
      kind: "antigravity_fusion",
      fusion: { nativeJsonl },
      sources: [makeSource("antigravity_native", nativeJsonl)],
    },
    requestedHarness: "claude",
  });
  assert.equal(badHarnessObs.ok, false);

  // F10: 尾部半截行（无尾换行）不抬高解析失败率；有尾换行的损坏末行不算半截行
  const validLine = JSON.stringify({
    type: "user",
    uuid: "u1",
    sessionId: "s-part",
    origin: { kind: "human" },
    timestamp: "2026-12-15T10:00:00Z",
    message: { role: "user", content: "正常行" },
  });
  const partialText = `${validLine}\n{"type":"assistant","partial":`;
  const partialObs = observeExtraction({
    input: {
      kind: "single",
      text: partialText,
      sourceFile: "/tmp/p.jsonl",
      source: makeSource("transcript", partialText),
    },
    requestedHarness: "claude",
  });
  assert.equal(partialObs.ok, true);
  assert.equal(partialObs.facts.sources[0]!.lines.state, "collected");
  if (partialObs.facts.sources[0]!.lines.state === "collected") {
    assert.equal(partialObs.facts.sources[0]!.lines.value.trailingPartialLine, true);
    assert.equal(partialObs.facts.sources[0]!.lines.value.malformed, 0);
  }
  const partialRates = computeSingleSessionLineRates(partialObs.facts);
  assert.equal(partialRates.parseFailureRate.numerator, 0);
  assert.equal(partialRates.parseFailureRate.denominator, 1);

  const terminatedBadText = `${validLine}\n{broken_completed_line\n`;
  const badTermObs = observeExtraction({
    input: {
      kind: "single",
      text: terminatedBadText,
      sourceFile: "/tmp/b.jsonl",
      source: makeSource("transcript", terminatedBadText),
    },
    requestedHarness: "claude",
  });
  if (badTermObs.facts.sources[0]!.lines.state === "collected") {
    assert.equal(badTermObs.facts.sources[0]!.lines.value.trailingPartialLine, false);
    assert.equal(badTermObs.facts.sources[0]!.lines.value.malformed, 1);
  }

  // F16: 来源对象附带未知字段（如 path）及非有限投影数字绝不导致 observeExtraction 抛错；纯提取失败 bundle=not_applicable
  const extraFieldSource = { ...makeSource("transcript", validLine), path: "/secret/host/path" } as SourceInputIdentity;
  const sanitizedObs = observeExtraction({
    input: { kind: "single", text: validLine, sourceFile: "/tmp/s.jsonl", source: extraFieldSource },
    requestedHarness: "claude",
    materialization: null,
  });
  assert.equal(sanitizedObs.ok, true);
  assert.equal(JSON.stringify(sanitizedObs.facts).includes("/secret/host/path"), false);

  const nanObs = observeExtraction({
    input: { kind: "single", text: validLine, sourceFile: "/tmp/s.jsonl", source: makeSource("transcript", validLine) },
    requestedHarness: "claude",
    projection: { level1NarrativeMaxBytes: Number.NaN },
    materialization: null,
  });
  assert.equal(nanObs.ok, false);
  assert.deepEqual(nanObs.facts.bundle, { state: "not_applicable" });

  // F11 & F12: 纯提取不进入 level2RealizationByKind；L2 正文被替换为目录(EISDIR)计入 failed=1；缺失意图文件仍保留候选全集
  const aggExtractOnly = aggregateMetricsByHarness([sanitizedObs.facts]);
  assert.deepEqual(aggExtractOnly.claude!.level2RealizationByKind, {});

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-rvf-f12-"));
  try {
    const bDir = path.join(tmpDir, "bundle");
    assert.equal(sanitizedObs.ok, true);
    if (!sanitizedObs.ok) return;
    const mat = tryMaterializeProgressiveContextBundle(sanitizedObs.trace, bDir);
    assert.equal(mat.ok, true);
    const withBundle = withMaterialization(sanitizedObs.facts, mat.observation);
    const aggMat = aggregateMetricsByHarness([withBundle]);
    assert.equal(aggMat.claude!.level2RealizationByKind.source_evidence?.verified, 1);
    assert.equal(aggMat.claude!.level2RealizationByKind.source_evidence?.candidates, 1);

    // 替换 L2 文件为目录触发 EISDIR
    const dirReplace = path.join(tmpDir, "eisdir");
    fs.cpSync(bDir, dirReplace, { recursive: true });
    fs.rmSync(path.join(dirReplace, "items", "item-001.txt"));
    fs.mkdirSync(path.join(dirReplace, "items", "item-001.txt"));
    const eisdirOut = tryVerifyProgressiveContextBundle(dirReplace);
    assert.equal(eisdirOut.ok, false);
    assert.equal(eisdirOut.level2?.failed, 1);
    assert.equal(eisdirOut.level2?.unchecked, 0);
    assert.equal(eisdirOut.level2ByKind?.source_evidence?.failed, 1);

    // 删掉意图文件仍保留候选全集
    const noIntent = path.join(tmpDir, "no-intent");
    fs.cpSync(bDir, noIntent, { recursive: true });
    fs.rmSync(path.join(noIntent, "01-intent-evidence.json"));
    const noIntentOut = tryVerifyProgressiveContextBundle(noIntent);
    assert.equal(noIntentOut.ok, false);
    assert.equal(noIntentOut.level2?.candidates, 1);
    assert.equal(noIntentOut.level2?.unchecked, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RVF-F13/F14/F15：中途叙述原因码正确、Kimi 协议头已认领、未知带 isMeta 不误认领、Core 不越权补认领", () => {
  // F14: Assistant 中途叙述 → folded_mid_turn_narration（绝非 machine_authored_user_channel_noise）
  const narrJsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-narr",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:00Z",
      message: { role: "user", content: "检查文件" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-15T10:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "我先检查一下。" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u2",
      timestamp: "2026-12-15T10:00:02Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-12-15T10:00:03Z",
      message: { id: "m2", content: [{ type: "text", text: "检查完毕。" }] },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const narrTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(narrJsonl, "claude", "/tmp/narr.jsonl"),
  );
  assert.equal(narrTrace.rawLines[1]!.reasonCode, "folded_mid_turn_narration");

  // F15: Kimi metadata (protocol_version) 必须为 known_metadata（0 unclassified）
  const kimiJsonl = [
    { type: "metadata", protocol_version: "1.5" },
    { type: "profile.bind", agentId: "main", modelAlias: "k2" },
    { type: "turn.prompt", agentId: "main", input: "检查 Kimi 协议头" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const kimiTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(kimiJsonl, "kimi", "/tmp/kimi-meta.jsonl"),
  );
  assert.equal(kimiTrace.rawLines[0]!.classification, "known_metadata");
  assert.equal(
    kimiTrace.rawLines.filter((l) => l.classification === "unclassified").length,
    0,
  );

  // F15: 未知新类型即使带 isMeta=true 也必须保持 unclassified
  const metaUnknownJsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-mu",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:00Z",
      message: { role: "user", content: "测试" },
    },
    { type: "future_unknown_meta_event", isMeta: true, uuid: "x1", timestamp: "2026-12-15T10:00:01Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const muTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(metaUnknownJsonl, "claude", "/tmp/mu.jsonl"),
  );
  assert.equal(muTrace.rawLines[1]!.classification, "unclassified");

  // F13: Core 投影层不得将未认领的 system_event 自动洗成 known_metadata
  const parsedForF13 = parseTranscriptWithAdapter(metaUnknownJsonl, "claude", "/tmp/f13.jsonl");
  assert.equal(parsedForF13.rawLines[1]!.classification, "unclassified");
  const traceForF13 = buildSessionExtractionTrace(parsedForF13);
  assert.equal(traceForF13.rawLines[1]!.classification, "unclassified");
});

test("RVF-F19 & F21：L0 裁剪在 800 条目下保持 O(N) 快速，公开预算函数严守 maxBytes 上限", () => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= 400; i += 1) {
    rows.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId: "s-perf",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:00Z",
      message: { role: "user", content: `第 ${i} 条输入：${"测试文本。".repeat(30)}` },
    });
    rows.push({
      type: "assistant",
      uuid: `a-${i}`,
      timestamp: "2026-12-15T10:00:01Z",
      message: { id: `m-${i}`, content: [{ type: "text", text: `第 ${i} 条回复：${"分析。".repeat(40)}` }] },
    });
  }
  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(rows.map((r) => JSON.stringify(r)).join("\n"), "claude", "/tmp/perf.jsonl"),
  );
  const t0 = performance.now();
  const res = renderCondensedMarkdownWithinBudget(trace, 4000);
  const elapsedMs = performance.now() - t0;
  assert.ok(utf8ByteLength(res.markdown) <= 4000);
  assert.equal(res.latestProtectedRetained, true);
  assert.ok(elapsedMs < 200, `800 条目 L0 裁剪应保持 O(N) 快速，实测 ${elapsedMs.toFixed(1)}ms`);

  // F21: 极小 50 字节预算下，L0 渲染绝不超预算，空信号意图函数抛错而非超预算返回
  const tinyL0 = renderCondensedMarkdownWithinBudget(trace, 50);
  assert.ok(utf8ByteLength(tinyL0.markdown) <= 50);
  assert.equal(tinyL0.latestProtectedRetained, false);

  assert.throws(
    () =>
      fitStrictIntentWithinBudget(
        {
          ...trace.strictIntent,
          signals: [],
          channelCounts: {},
          handoverIntentSummary: {
            highConfidenceHumanSignalsCount: 0,
            structuredDecisionCount: 0,
            planVerdictCount: 0,
            toolRejectionCount: 0,
            topHumanDirectives: [],
          },
        },
        50,
      ),
    (err) => isDsccError(err),
  );
});

test("RVF 复审修复（FR-1..FR-7）：含 ## 二级标题正文、AGY agent_response、macOS /tmp 新建多级目录与悬空软链防撞、Claude isMeta 一致性与多源 ordinal 校验", () => {
  // FR-1: 最新用户指令和被拒计划正文均含 Markdown 二级标题 `## `，默认 16 MiB 预算必须物化并校验通过
  const mdPrompt = "## 背景\n请核对配置。\n\n## 约束\n不要发布，等我确认。";
  const mdPlan = "## Goal\n重构核心。\n\n## Proposed Changes\n1. 修改 A。\n\n## Verification\n跑单测并严禁推送。";
  const mdJsonl = [
    {
      type: "user",
      uuid: "u-md-1",
      sessionId: "s-md",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:00Z",
      message: { role: "user", content: "先出计划" },
    },
    {
      type: "assistant",
      uuid: "a-md-1",
      timestamp: "2026-12-15T10:00:01Z",
      message: {
        id: "m-md-1",
        content: [{ type: "tool_use", id: "p-md", name: "ExitPlanMode", input: { plan: mdPlan } }],
      },
    },
    {
      type: "user",
      uuid: "u-md-2",
      timestamp: "2026-12-15T10:00:02Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "p-md",
            is_error: true,
            content: "The user doesn't want to proceed with this tool use.",
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u-md-3",
      sessionId: "s-md",
      origin: { kind: "human" },
      timestamp: "2026-12-15T10:00:03Z",
      message: { role: "user", content: mdPrompt },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-fr-fixes-"));
  try {
    const mdTrace = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(mdJsonl, "claude", "/tmp/md-headings.jsonl"),
    );
    const mdBundleDir = path.join(tmpDir, "md-bundle");
    const mdManifest = materializeProgressiveContextBundle(mdTrace, mdBundleDir);
    assert.equal(mdManifest.completeness, "complete");
    verifyProgressiveContextBundle(mdBundleDir);

    // FR-2: Antigravity stream-json `agent_response`（含空增量）为已知白名单，未解析的 `assistant` 为 unclassified
    const agyStream = [
      { event: "init", init: { session_id: "s-agy-st" } },
      {
        event: "step_update",
        step_update: {
          conversation_id: "c1",
          step_index: 0,
          step_type: "agent_response",
          state: "ACTIVE",
          text_delta: "",
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "c1",
          step_index: 1,
          step_type: "assistant",
          state: "DONE",
          text: "unparsed speculative type",
        },
      },
      { event: "result", result: { status: "SUCCESS", response: "最终回复" } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    const agyStreamTrace = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(agyStream, "antigravity", "/tmp/agy-st.jsonl"),
    );
    assert.equal(agyStreamTrace.rawLines[1]!.classification, "known_metadata");
    assert.equal(agyStreamTrace.rawLines[2]!.classification, "unclassified");

    // FR-3: 首次创建多级子目录（经 /tmp 软链路径）及悬空软链指向目标的防撞检查均必须返回 exit 2
    const srcInput = path.join(tmpDir, "src.jsonl");
    fs.writeFileSync(srcInput, mdJsonl + "\n", "utf8");
    const symlinkBase = fs.existsSync("/tmp") ? "/tmp" : tmpDir;
    const brandNewBundleDir = path.join(symlinkBase, `dscc-fr3-new-${process.pid}-${Date.now()}`);
    try {
      const nestedFactsPath = path.join(brandNewBundleDir, "items", "item-001.txt");
      assert.equal(
        runCli([
          "materialize-bundle",
          "--input",
          srcInput,
          "--out-dir",
          brandNewBundleDir,
          "--quality-facts-out",
          nestedFactsPath,
        ]),
        2,
      );
      assert.equal(fs.existsSync(brandNewBundleDir), false);
    } finally {
      fs.rmSync(brandNewBundleDir, { recursive: true, force: true });
    }

    const nonexistentOut = path.join(tmpDir, "future-out.json");
    const danglingLink = path.join(tmpDir, "dangling-facts.json");
    fs.symlinkSync(nonexistentOut, danglingLink);
    assert.equal(
      runCli([
        "extract",
        "--input",
        srcInput,
        "--out",
        nonexistentOut,
        "--quality-facts-out",
        danglingLink,
      ]),
      2,
    );

    // FR-5: Claude 未知类型带 isMeta=true 时，classification=unclassified 且 reasonCode=unmapped_record 一致，不混入 system_event
    const claudeMetaUnknown = [
      {
        type: "user",
        uuid: "u1",
        sessionId: "s-fr5",
        origin: { kind: "human" },
        timestamp: "2026-12-15T10:00:00Z",
        message: { role: "user", content: "测试" },
      },
      { type: "future_meta_type", isMeta: true, uuid: "x1", timestamp: "2026-12-15T10:00:01Z" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    const fr5Trace = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(claudeMetaUnknown, "claude", "/tmp/fr5.jsonl"),
    );
    assert.equal(fr5Trace.rawLines[1]!.classification, "unclassified");
    assert.equal(fr5Trace.rawLines[1]!.reasonCode, "unmapped_record");
    assert.equal(
      fr5Trace.canonicalItems.some((c) => c.kind === "system_event"),
      false,
    );

    // FR-5: OMP assistant 仅含未知内容块时计入 unrecognizedContentBlocks 且不误洗为 omp_empty_message_payload
    const ompUnknownBlock = [
      { type: "session", version: 3, id: "omp-fr5", cwd: "/tmp", timestamp: "2026-12-15T10:00:00Z" },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-12-15T10:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "你好" }] },
      },
      {
        type: "message",
        id: "m2",
        timestamp: "2026-12-15T10:00:02Z",
        message: { role: "assistant", content: [{ type: "future_omp_widget", data: 1 }] },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    const ompTrace = buildSessionExtractionTrace(
      parseTranscriptWithAdapter(ompUnknownBlock, "omp", "/tmp/omp-fr5.jsonl"),
    );
    assert.equal(ompTrace.rawLines[2]!.unrecognizedContentBlocks, 1);
    assert.equal(ompTrace.rawLines[2]!.classification, "unclassified");

    // FR-6: 多源融合拒绝单实例角色 ordinal > 0，且失败事实保留已校验的 cleanSources
    const nativeOnly =
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        timestamp: "2026-12-15T10:00:00Z",
        content: "<USER_REQUEST>\n测试\n</USER_REQUEST>",
      }) + "\n";
    const badOrdinalObs = observeExtraction({
      input: {
        kind: "antigravity_fusion",
        fusion: { nativeJsonl: nativeOnly },
        sources: [
          makeSource("antigravity_native", nativeOnly, 0),
          makeSource("antigravity_native", nativeOnly, 1),
        ],
      },
      requestedHarness: "antigravity",
    });
    assert.equal(badOrdinalObs.ok, false);
    assert.equal(badOrdinalObs.facts.sources.length, 2);

    // FR-7: 篡改 manifest.itemIndex 中非法 kind 返回 level2=null/level2ByKind=null；assertQualityFacts 拒绝总计与按 kind 不一致
    const badKindDir = path.join(tmpDir, "bad-kind-bundle");
    fs.cpSync(mdBundleDir, badKindDir, { recursive: true });
    const badManifestPath = path.join(badKindDir, "manifest.json");
    const badManifest = JSON.parse(fs.readFileSync(badManifestPath, "utf8")) as {
      itemIndex: Array<{ kind: string }>;
    };
    badManifest.itemIndex[0]!.kind = "evil_kind";
    fs.writeFileSync(badManifestPath, JSON.stringify(badManifest), "utf8");
    const badKindOutcome = tryVerifyProgressiveContextBundle(badKindDir);
    assert.equal(badKindOutcome.ok, false);
    assert.equal(badKindOutcome.level2, null);
    assert.equal(badKindOutcome.level2ByKind, null);

    const obsValid = observeExtraction({
      input: { kind: "single", text: mdJsonl, sourceFile: "/tmp/v.jsonl", source: makeSource("transcript", mdJsonl) },
      requestedHarness: "claude",
      materialization: { maxTotalBytes: 16 * 1024 * 1024, allowUnresolvedConflicts: false },
    });
    assert.equal(obsValid.ok, true);
    if (obsValid.ok) {
      const mat = tryMaterializeProgressiveContextBundle(obsValid.trace, path.join(tmpDir, "b-val"));
      assert.equal(mat.ok, true);
      const validFacts = withMaterialization(obsValid.facts, mat.observation);
      const tamperedFacts = JSON.parse(JSON.stringify(validFacts));
      tamperedFacts.bundle.value.level2.candidates += 1;
      tamperedFacts.bundle.value.level2.unchecked += 1;
      assert.throws(() => assertQualityFacts(tamperedFacts), /does not equal total level2/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
