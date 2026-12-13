import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import { materializeProgressiveContextBundle } from "../src/bundle/progressive-context-bundle.ts";
import { isDsccError } from "../src/core/errors.ts";
import {
  buildSessionExtractionTrace,
  renderActivityGroupLevel1Markdown,
} from "../src/core/timeline-and-projections.ts";
import { assertProtectedEventsPreserved } from "../src/core/verification-guards.ts";

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("PR-4：连续加密推理合并为 OpaqueReasoningSpan、遇决策/工具边界断开且 0 占位符进入 L2", () => {
  const codexJsonl = toJsonl([
    { type: "session_meta", payload: { id: "codex-pr4-boundary" } },
    { type: "event_msg", payload: { type: "user_message", message: "审核发布策略。" } },
    // 连续 2 条空 summary 加密推理 → 合并为 span #1 (count=2)
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r1", summary: [], encrypted_content: "cipher-aaa-1" },
    },
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r2", summary: [], encrypted_content: "cipher-bbb-2" },
    },
    // 中间插入用户决策（request_user_input 拒绝/否决）→ 强制断开边界
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "call_veto",
        name: "request_user_input",
        arguments: JSON.stringify({
          questions: [{ id: "q1", question: "是否立即发布？", options: [{ label: "是" }, { label: "否" }] }],
        }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_veto",
        output: JSON.stringify({ status: "rejected", reason: "user rejected release" }),
      },
    },
    // 决策之后的第 3 条加密推理 → 必须成为独立的 span #2 (count=1)，严禁与 span #1 跨决策合并
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r3", summary: [], encrypted_content: "cipher-ccc-3" },
    },
    // 一条真实可读工具步骤 + 一条有公开 summary 的可读推理
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "call_read",
        name: "read_file",
        arguments: JSON.stringify({ file_path: "src/core/schema.ts" }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_read",
        output: "export type Digest = string;",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "reasoning",
        id: "r_readable",
        summary: [{ type: "summary_text", text: "公开可读的架构权衡摘要" }],
        encrypted_content: "cipher-with-public-summary",
      },
    },
    // 工具与可读推理之后的加密推理（在同一 openGroup 内）→ 独立 span #3 (count=1)
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r4", summary: [], encrypted_content: "cipher-ddd-4" },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "已停止发布并保留否决记录。" }],
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(codexJsonl, "codex", "/tmp/codex-pr4.jsonl");
  const trace = buildSessionExtractionTrace(parsed);

  // 3 个独立 OpaqueReasoningSpan（count 依次为 2, 1, 1），共 4 条原始加密记录
  assert.equal(trace.opaqueReasoningSpans.length, 3);
  assert.deepEqual(
    trace.opaqueReasoningSpans.map((s) => s.count),
    [2, 1, 1],
  );
  assert.equal(trace.condensed.stats.opaqueReasoningSpanCount, 3);
  assert.equal(trace.condensed.stats.opaqueReasoningRecordCount, 4);
  assert.equal(trace.opaqueReasoningSpans[0]!.readable, false);
  assert.equal(trace.opaqueReasoningSpans[0]!.sourceRefs.length, 2);
  assert.equal(trace.opaqueReasoningSpans[0]!.ciphertextDigests.length, 2);

  // L2 严禁包含任何 [encrypted reasoning block] 占位符；仅包含真实工具步骤与公开可读推理（共 2 项）
  assert.equal(trace.condensed.level2Items.length, 2);
  for (const l2 of trace.condensed.level2Items) {
    assert.equal(l2.content.includes("[encrypted reasoning block]"), false);
  }
  assert.ok(trace.condensed.level2Items.some((l2) => l2.kind === "tool_step"));
  assert.ok(
    trace.condensed.level2Items.some(
      (l2) => l2.kind === "reasoning_block" && l2.content.includes("公开可读的架构权衡摘要"),
    ),
  );

  // 受保护的决策事件必须 100% 完整保留在 Level 0
  const decision = trace.canonicalItems.find((i) => i.kind === "structured_user_decision");
  assert.ok(decision);
  assert.equal(decision.resolutionState, "user_rejected_without_answering");
  assert.doesNotThrow(() =>
    assertProtectedEventsPreserved(
      [decision.id],
      trace.condensed.level0Entries
        .filter((e) => e.entryKind === "canonical_item")
        .map((e) => e.itemId),
    ),
  );

  // 原始行必须标注 folded_opaque_reasoning 并保留 canonicalItemIds 溯源
  const foldedRawLines = trace.rawLines.filter((r) => r.disposition === "folded_opaque_reasoning");
  assert.equal(foldedRawLines.length, 4);
  for (const rl of foldedRawLines) {
    assert.ok(rl.canonicalItemIds.length >= 1);
    assert.equal(rl.level2ItemIds.length, 0);
  }

  // Level 1 渲染中包含不可读元数据注释且绝不标为 OK 或生成 Read("items/...")
  const grpWithOpaque = trace.condensed.activityGroups.find((g) => g.opaqueReasoningSpans.length > 0);
  assert.ok(grpWithOpaque);
  const grpMd = renderActivityGroupLevel1Markdown(grpWithOpaque);
  assert.ok(grpMd.includes("不可读加密推理元数据"));
  assert.equal(grpMd.includes("[encrypted reasoning block]"), false);
});

test("PR-4：纯加密推理会话（0 可读语义）无法通过物化闸门；Claude redacted_thinking 同样隔离", () => {
  const onlyOpaqueCodex = toJsonl([
    { type: "session_meta", payload: { id: "codex-only-opaque" } },
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r1", summary: [], encrypted_content: "cipher-only-1" },
    },
    {
      type: "response_item",
      payload: { type: "reasoning", id: "r2", summary: [], encrypted_content: "cipher-only-2" },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(onlyOpaqueCodex, "codex", "/tmp/only-opaque.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  assert.equal(trace.opaqueReasoningSpans.length, 1);
  assert.equal(trace.opaqueReasoningSpans[0]!.count, 2);
  assert.equal(trace.condensed.stats.semanticRecordCount, 0);
  assert.equal(trace.condensed.level2Items.length, 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr4-opaque-"));
  try {
    assert.throws(
      () => materializeProgressiveContextBundle(trace, path.join(tmpDir, "out")),
      (err) => isDsccError(err) && err.code === "E_NO_SEMANTIC_RECORDS" && err.exitCode === 3,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Claude redacted_thinking 隔离验证
  const claudeRedacted = toJsonl([
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-claude-redacted",
      origin: { kind: "human" },
      message: { role: "user", content: "核查 Claude redacted_thinking。" },
    },
    {
      type: "assistant",
      uuid: "a1",
      message: {
        id: "m1",
        content: [
          { type: "redacted_thinking", data: "encrypted-anthropic-blob-1" },
          { type: "redacted_thinking", data: "encrypted-anthropic-blob-2" },
          { type: "text", text: "已核查完成。" },
        ],
      },
    },
  ]);
  const claudeTrace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(claudeRedacted, "claude", "/tmp/claude-redacted.jsonl"),
  );
  assert.equal(claudeTrace.opaqueReasoningSpans.length, 1);
  assert.equal(claudeTrace.opaqueReasoningSpans[0]!.count, 2);
  assert.equal(
    claudeTrace.condensed.level2Items.filter((l2) => l2.kind === "reasoning_block").length,
    0,
  );
});
