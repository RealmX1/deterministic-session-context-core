import assert from "node:assert/strict";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import {
  buildSessionExtractionTrace,
  renderActivityGroupLevel1Markdown,
} from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("4 档 Assistant 分级：过渡句直入 Level 1，实质性分析默认留 Level 0 且可切换收进 Level 1（含 4 KiB 安全阀）", () => {
  const substantiveTable = [
    "### 测试范围与对照表",
    "",
    "| 模块 | 覆盖场景 | 预期结果 |",
    "| --- | --- | --- |",
    "| core | 脱敏与噪声检测 | 100% 命中 |",
    "| adapters | 5 家 Harness 黄金样本 | 零丢失 |",
  ].join("\n");

  const longNarrationOver4KiB = `我先逐个检查日志：${"细节记录".repeat(600)}`;

  const jsonl = toJsonl([
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-tiers",
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-09T10:00:00Z",
      message: { role: "user", content: "检查测试覆盖并向我确认下一步。" },
    },
    {
      type: "assistant",
      uuid: "a1-narr",
      timestamp: "2026-12-09T10:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "我先看看现有测试目录结构，再汇总差异。" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a.ts" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-tr1",
      timestamp: "2026-12-09T10:00:02Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "const x = 1;" }],
      },
    },
    {
      type: "assistant",
      uuid: "a2-substantive",
      timestamp: "2026-12-09T10:00:03Z",
      message: {
        id: "m2",
        content: [
          { type: "text", text: substantiveTable },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-tr2",
      timestamp: "2026-12-09T10:00:04Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }],
      },
    },
    {
      type: "assistant",
      uuid: "a3-long-narr",
      timestamp: "2026-12-09T10:00:05Z",
      message: {
        id: "m3",
        content: [
          { type: "text", text: longNarrationOver4KiB },
          { type: "tool_use", id: "t3", name: "Read", input: { file_path: "/repo/b.ts" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-tr3",
      timestamp: "2026-12-09T10:00:06Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t3", content: "const y = 2;" }],
      },
    },
    {
      type: "assistant",
      uuid: "a4-pre-decision",
      timestamp: "2026-12-09T10:00:07Z",
      message: {
        id: "m4",
        content: [
          { type: "text", text: "以下是决策前必须阅读的完整对比。" },
          {
            type: "tool_use",
            id: "t_ask",
            name: "AskUserQuestion",
            input: {
              questions: [
                { question: "是否立即发布？", options: [{ label: "是" }, { label: "否" }] },
              ],
            },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-ask-ans",
      timestamp: "2026-12-09T10:00:20Z",
      toolUseResult: { answers: { "是否立即发布？": "是" } },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_ask", content: "answered" }],
      },
    },
    {
      type: "assistant",
      uuid: "a5-final",
      timestamp: "2026-12-09T10:00:25Z",
      message: {
        id: "m5",
        content: [{ type: "text", text: "收到，已按你的确认完成发布准备。" }],
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/tiers.jsonl");

  // 1) 默认模式：keepSubstantiveMidTurnInLevel0 = true
  const traceDefault = buildSessionExtractionTrace(parsed, {
    keepSubstantiveMidTurnInLevel0: true,
  });

  const assistantItems = traceDefault.canonicalItems.filter(
    (i) => i.kind === "assistant_message",
  );
  assert.equal(assistantItems.length, 5);
  assert.equal(assistantItems[0]?.kind === "assistant_message" && assistantItems[0].tier, "mid_turn_narration");
  assert.equal(assistantItems[1]?.kind === "assistant_message" && assistantItems[1].tier, "mid_turn_substantive_analysis");
  assert.equal(assistantItems[2]?.kind === "assistant_message" && assistantItems[2].tier, "mid_turn_narration");
  assert.equal(assistantItems[3]?.kind === "assistant_message" && assistantItems[3].tier, "pre_decision_context");
  assert.equal(assistantItems[4]?.kind === "assistant_message" && assistantItems[4].tier, "turn_final_response");

  // 默认下：实质性分析、决策前上下文、最终回复均在 Level 0；过渡句进入 Level 1
  const level0AssistantTexts = traceDefault.condensed.level0Entries
    .filter((e) => e.entryKind === "canonical_item" && e.item.kind === "assistant_message")
    .map((e) => (e.entryKind === "canonical_item" && e.item.kind === "assistant_message" ? e.item.text : ""));
  assert.ok(level0AssistantTexts.some((t) => t.includes("测试范围与对照表")));
  assert.ok(level0AssistantTexts.some((t) => t.includes("决策前必须阅读")));
  assert.ok(level0AssistantTexts.some((t) => t.includes("完成发布准备")));
  assert.equal(level0AssistantTexts.some((t) => t.includes("先看看现有测试目录")), false);

  // 第一个过程组的 Level 1 必须直接内联完整过渡句
  const firstGroup = traceDefault.condensed.activityGroups[0]!;
  assert.equal(firstGroup.level1NarrativeEntries.length, 1);
  assert.equal(
    firstGroup.level1NarrativeEntries[0]?.text,
    "我先看看现有测试目录结构，再汇总差异。",
  );
  assert.equal(firstGroup.level1NarrativeEntries[0]?.overflowTruncated, false);

  // 超 4 KiB 的长过渡句触发安全阀并溢出至 Level 2
  const overflowEntry = traceDefault.condensed.activityGroups
    .flatMap((g) => g.level1NarrativeEntries)
    .find((n) => n.overflowTruncated);
  assert.ok(overflowEntry);
  assert.ok(overflowEntry.overflowItemId);
  const overflowL2 = traceDefault.documentReader.level2ItemsById[overflowEntry.overflowItemId];
  assert.ok(overflowL2);
  assert.equal(overflowL2.kind, "narrative_overflow");
  assert.ok(overflowL2.content.includes(longNarrationOver4KiB));

  // 2) 切换开关：keepSubstantiveMidTurnInLevel0 = false，实质性分析段落正文直接进入 Level 1
  const traceFolded = buildSessionExtractionTrace(parsed, {
    keepSubstantiveMidTurnInLevel0: false,
  });
  const foldedSubstantiveEntry = traceFolded.condensed.activityGroups
    .flatMap((g) => g.level1NarrativeEntries)
    .find((n) => n.tier === "mid_turn_substantive_analysis");
  assert.ok(foldedSubstantiveEntry);
  assert.equal(foldedSubstantiveEntry.text, substantiveTable);
  const groupContainingSubstantive = traceFolded.condensed.activityGroups.find((g) =>
    g.level1NarrativeEntries.some((n) => n.tier === "mid_turn_substantive_analysis"),
  )!;
  const renderedL1Md = renderActivityGroupLevel1Markdown(groupContainingSubstantive);
  assert.ok(renderedL1Md.includes("被折叠的实质性分析段落"));
  assert.ok(renderedL1Md.includes("| core | 脱敏与噪声检测 | 100% 命中 |"));

  // 验证严格意图流中短选项 "是" 不被误标为纯确认词
  const selSignal = traceDefault.strictIntent.signals.find(
    (s) => s.channel === "structured_question_selected_option",
  );
  assert.ok(selSignal);
  assert.equal(selSignal.text, "是");
  assert.equal(selSignal.isPureAcknowledgement, false);
});

test("现行 cline-kanban 对照能准确揭露 Antigravity ask_question 丢失", () => {
  const agyJsonl = toJsonl([
    {
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-09T12:00:00Z",
      content: "<USER_REQUEST>测试问答</USER_REQUEST>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-09T12:00:01Z",
      content: "请确认以下问题。",
      tool_calls: [
        {
          name: "ask_question",
          args: { questions: [{ question: "要哪种路线？", options: ["路线 1", "路线 2"] }] },
        },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      created_at: "2026-12-09T12:00:10Z",
      content: "Created At: 2026-12-09T20:00:01+08:00\nA1: 路线 1",
    },
  ]);

  const parsed = parseTranscriptWithAdapter(agyJsonl, "antigravity", "/tmp/agy.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  assert.ok(
    trace.legacyComparison.missedItems.some(
      (m) => m.kind === "structured_user_decision" && m.reasonMissedInLegacy.includes("ask_question"),
    ),
  );
});
