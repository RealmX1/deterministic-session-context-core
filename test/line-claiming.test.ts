import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import { isDispositionReasonCode } from "../src/core/disposition-reason-codes.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

test("PR-3 显式行认领：五家全新未知记录类型必须保持 unclassified，已知白名单为 known_metadata", () => {
  // 1. Claude
  const claudeJsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-c",
      origin: { kind: "human" },
      timestamp: "2026-12-14T10:00:00Z",
      message: { role: "user", content: "检查未知类型处理" },
    },
    { type: "progress", uuid: "p1", timestamp: "2026-12-14T10:00:01Z" },
    { type: "brand_new_upstream_record", uuid: "x1", timestamp: "2026-12-14T10:00:02Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const claudeTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(claudeJsonl, "claude", "/tmp/c.jsonl"),
  );
  assert.equal(claudeTrace.rawLines[0]!.classification, "mapped");
  assert.equal(claudeTrace.rawLines[1]!.classification, "known_metadata");
  assert.equal(claudeTrace.rawLines[1]!.reasonCode, "claude_lifecycle_metadata");
  assert.equal(claudeTrace.rawLines[2]!.classification, "unclassified");
  assert.equal(claudeTrace.rawLines[2]!.reasonCode, "unmapped_record");

  // 2. Codex (rollout.v2: event_msg unknown + response_item unknown + outer unknown)
  const codexJsonl = [
    { type: "session_meta", payload: { id: "s-x" }, timestamp: "2026-12-14T10:00:00Z" },
    {
      type: "event_msg",
      payload: { type: "user_message", message: "检查 Codex 漂移" },
      timestamp: "2026-12-14T10:00:01Z",
    },
    {
      type: "event_msg",
      payload: { type: "token_count", info: {} },
      timestamp: "2026-12-14T10:00:02Z",
    },
    {
      type: "event_msg",
      payload: { type: "brand_new_codex_event", data: 1 },
      timestamp: "2026-12-14T10:00:03Z",
    },
    {
      type: "response_item",
      payload: { type: "brand_new_response_item", data: 2 },
      timestamp: "2026-12-14T10:00:04Z",
    },
    { type: "brand_new_outer_envelope", payload: {}, timestamp: "2026-12-14T10:00:05Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const codexTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(codexJsonl, "codex", "/tmp/x.jsonl"),
  );
  assert.equal(codexTrace.rawLines[0]!.classification, "known_metadata");
  assert.equal(codexTrace.rawLines[1]!.classification, "mapped");
  assert.equal(codexTrace.rawLines[2]!.classification, "known_metadata");
  assert.equal(codexTrace.rawLines[3]!.classification, "unclassified");
  assert.equal(codexTrace.rawLines[3]!.reasonCode, "unmapped_record");
  assert.equal(codexTrace.rawLines[4]!.classification, "unclassified");
  assert.equal(codexTrace.rawLines[4]!.reasonCode, "unmapped_record");
  assert.equal(codexTrace.rawLines[5]!.classification, "unclassified");
  assert.equal(codexTrace.rawLines[5]!.reasonCode, "unmapped_record");

  // 3. Antigravity
  const agyJsonl = [
    {
      step_index: 0,
      type: "USER_INPUT",
      timestamp: "2026-12-14T10:00:00Z",
      content: "<USER_REQUEST>\n检查 AGY 漂移\n</USER_REQUEST>",
    },
    { step_index: 1, type: "BRAND_NEW_AGY_STEP", timestamp: "2026-12-14T10:00:01Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const agyTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(agyJsonl, "antigravity", "/tmp/agy.jsonl"),
  );
  assert.equal(agyTrace.rawLines[0]!.classification, "mapped");
  assert.equal(agyTrace.rawLines[1]!.classification, "unclassified");
  assert.equal(agyTrace.rawLines[1]!.reasonCode, "unmapped_record");

  // 4. Kimi
  const kimiJsonl = [
    { type: "profile.bind", agentId: "main", modelAlias: "k2", time: "2026-12-14T10:00:00Z" },
    { type: "turn.prompt", agentId: "main", input: "检查 Kimi 漂移", time: "2026-12-14T10:00:01Z" },
    {
      type: "context.append_loop_event",
      agentId: "main",
      event: { type: "brand_new_loop_event" },
      time: "2026-12-14T10:00:02Z",
    },
    { type: "brand_new_kimi_top_level", agentId: "main", time: "2026-12-14T10:00:03Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const kimiTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(kimiJsonl, "kimi", "/tmp/k.jsonl"),
  );
  assert.equal(kimiTrace.rawLines[0]!.classification, "known_metadata");
  assert.equal(kimiTrace.rawLines[1]!.classification, "mapped");
  assert.equal(kimiTrace.rawLines[2]!.classification, "unclassified");
  assert.equal(kimiTrace.rawLines[3]!.classification, "unclassified");

  // 5. OMP
  const ompJsonl = [
    { type: "session", version: 3, id: "omp-1", cwd: "/tmp", timestamp: "2026-12-14T10:00:00Z" },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-12-14T10:00:01Z",
      message: { role: "user", content: [{ type: "text", text: "检查 OMP 漂移" }] },
    },
    { type: "brand_new_omp_type", id: "m2", timestamp: "2026-12-14T10:00:02Z" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const ompTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(ompJsonl, "omp", "/tmp/o.jsonl"),
  );
  assert.equal(ompTrace.rawLines[0]!.classification, "known_metadata");
  assert.equal(ompTrace.rawLines[1]!.classification, "mapped");
  assert.equal(ompTrace.rawLines[2]!.classification, "unclassified");
  assert.equal(ompTrace.rawLines[2]!.reasonCode, "unmapped_record");

  // 所有行的 reasonCode 必须严格落在封闭联合内
  for (const trace of [claudeTrace, codexTrace, agyTrace, kimiTrace, ompTrace]) {
    for (const line of trace.rawLines) {
      assert.equal(
        isDispositionReasonCode(line.reasonCode),
        true,
        `非法 reasonCode: ${String(line.reasonCode)}`,
      );
    }
  }
});

test("PR-3 未知内容块计数：Claude 与 Kimi 同行含正常文本与未知块时，正常映射且 unrecognizedContentBlocks = 1", () => {
  const claudeJsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-blk",
      origin: { kind: "human" },
      timestamp: "2026-12-14T10:00:00Z",
      message: { role: "user", content: "测试未知块" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-14T10:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "正常回答正文。" },
          { type: "brand_new_content_block", payload: { foo: 1 } },
        ],
      },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const claudeTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(claudeJsonl, "claude", "/tmp/c-blk.jsonl"),
  );
  assert.equal(claudeTrace.rawLines[1]!.classification, "mapped");
  assert.equal(claudeTrace.rawLines[1]!.unrecognizedContentBlocks, 1);

  const kimiJsonl = [
    { type: "turn.prompt", agentId: "main", input: "测试 Kimi 未知块", time: "2026-12-14T10:00:00Z" },
    {
      type: "context.append_message",
      agentId: "main",
      time: "2026-12-14T10:00:01Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Kimi 正常回答" },
          { type: "future_audio_part", bytes: 128 },
        ],
      },
    },
    {
      type: "context.append_loop_event",
      agentId: "main",
      time: "2026-12-14T10:00:02Z",
      event: {
        type: "content.part",
        stepUuid: "st-1",
        part: { type: "future_canvas_part", data: {} },
      },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const kimiTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(kimiJsonl, "kimi", "/tmp/k-blk.jsonl"),
  );
  assert.equal(kimiTrace.rawLines[1]!.classification, "mapped");
  assert.equal(kimiTrace.rawLines[1]!.unrecognizedContentBlocks, 1);
  assert.equal(kimiTrace.rawLines[2]!.unrecognizedContentBlocks, 1);
});

test("PR-3 坏行与非对象行分类：区分 malformed_json_line 与 non_object_json_line，均为 unparseable", () => {
  const jsonl = [
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "s-bad",
      origin: { kind: "human" },
      timestamp: "2026-12-14T10:00:00Z",
      message: { role: "user", content: "正常行" },
    }),
    "[1, 2, 3]",
    "{broken json",
  ].join("\n");
  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(jsonl, "claude", "/tmp/bad.jsonl"),
  );
  assert.equal(trace.rawLines[0]!.classification, "mapped");
  assert.equal(trace.rawLines[1]!.classification, "unparseable");
  assert.equal(trace.rawLines[1]!.reasonCode, "non_object_json_line");
  assert.equal(trace.rawLines[2]!.classification, "unparseable");
  assert.equal(trace.rawLines[2]!.reasonCode, "malformed_json_line");
});

test("PR-3 静态约束：适配器严禁直接给 dispositionReason 赋值（必须走 claimRawLineAsMetadata / markRawLineUnrecognized）", () => {
  const adaptersDir = path.join(PACKAGE_ROOT, "src", "adapters");
  const adapterFiles = fs
    .readdirSync(adaptersDir)
    .filter((f) => f.endsWith("-adapter.ts"));
  assert.equal(adapterFiles.length, 5, "应检查全部 5 个适配器文件");

  for (const file of adapterFiles) {
    const src = fs.readFileSync(path.join(adaptersDir, file), "utf8");
    assert.equal(
      /\.dispositionReason\s*=/.test(src),
      false,
      `适配器 ${file} 禁止直接赋值 .dispositionReason =`,
    );
  }
});
