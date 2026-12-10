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

test("RVF 回归：q.header 脱敏、rawAnswerText 信号、JSON 损坏降级、4 类精准对齐、emoji 截断与 reader/condensed 解耦", () => {
  const secretInHeader = "ghp_ABCdefGHIjklMNOpqrsTUVwxyz0123";
  const bigToolOutput = "X".repeat(35000);
  const emojiHeavy = "测试🚀🔥".repeat(120);
  const progDeclared = [
    "[[programmatic-prompt-injection-provenance v1]]",
    "delivery_layer: rvf_hook",
    "intent_extraction_treatment: context_only_never_quote_as_user_statement",
    "[[/programmatic-prompt-injection-provenance]]",
    "机器自提示内容",
  ].join("\n");

  const lines = [
    JSON.stringify({
      type: "user",
      uuid: "u-prog",
      sessionId: "s-rvf-proj",
      origin: { kind: "human" },
      timestamp: "2026-12-10T04:00:00Z",
      message: { role: "user", content: progDeclared },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u-real",
      origin: { kind: "human" },
      timestamp: "2026-12-10T04:00:01Z",
      message: { role: "user", content: "请开始执行核心检查。" },
    }),
    JSON.stringify({
      // F17: 本轮最后一条文本后面仍有 tool_step，不得误判为 turn_final_response
      type: "assistant",
      uuid: "a-mid-narr",
      timestamp: "2026-12-10T04:00:02Z",
      message: { id: "m1", content: [{ type: "text", text: "我先运行检查脚本。" }] },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-tool",
      timestamp: "2026-12-10T04:00:03Z",
      message: {
        id: "m1b",
        content: [{ type: "tool_use", id: "t_big", name: "Bash", input: { command: "cat log" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u-tool-res",
      timestamp: "2026-12-10T04:00:04Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_big", content: bigToolOutput }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-ask",
      timestamp: "2026-12-10T04:00:05Z",
      message: {
        id: "m2",
        content: [
          {
            type: "tool_use",
            id: "t_ask_raw",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  header: `Token ${secretInHeader}`,
                  question: "是否继续？",
                  options: [{ label: "继续" }],
                },
              ],
            },
          },
        ],
      },
    }),
    JSON.stringify({
      // F07: 无结构化 toolUseResult，仅有 raw tool_result 文本
      type: "user",
      uuid: "u-ask-raw",
      timestamp: "2026-12-10T04:00:06Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_ask_raw", content: "用户手打补充：先只改核心层" }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-plan",
      timestamp: "2026-12-10T04:00:07Z",
      message: {
        id: "m3",
        content: [{ type: "tool_use", id: "t_plan", name: "ExitPlanMode", input: { plan: "方案 A" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u-plan-ok",
      timestamp: "2026-12-10T04:00:08Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_plan", content: "User has approved your plan" }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-emoji-tool",
      timestamp: "2026-12-10T04:00:09Z",
      message: {
        id: "m4",
        content: [{ type: "tool_use", id: "t_emoji", name: "Bash", input: { command: "echo emoji" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u-emoji-res",
      timestamp: "2026-12-10T04:00:10Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_emoji", content: emojiHeavy }],
      },
    }),
    // F15: 末尾损坏 JSON 行
    '{"type":"user","broken_json":',
  ];

  const parsed = parseTranscriptWithAdapter(lines.join("\n"), "claude", "/tmp/rvf-proj.jsonl");
  const trace = buildSessionExtractionTrace(parsed, {
    level2ItemMaxBytes: 40000,
    hideProgrammaticInjectionsInCondensed: true,
  });

  // F01: q.header 必须被脱敏
  const decision = trace.canonicalItems.find((i) => i.kind === "structured_user_decision");
  assert.ok(decision && decision.kind === "structured_user_decision");
  assert.equal(decision.questions[0]?.header?.includes(secretInHeader), false);
  assert.ok(decision.questions[0]?.header?.includes("[REDACTED:github-token]"));

  // F07: rawAnswerText 产出 strictIntent 信号
  assert.ok(
    trace.strictIntent.signals.some(
      (s) =>
        s.channel === "structured_question_free_text_note" &&
        s.text.includes("先只改核心层"),
    ),
  );

  // F11: 35,000 字符工具输出不再在 24,000 被适配器提前截断
  const bigStep = trace.canonicalItems.find((i) => i.kind === "tool_step" && i.toolCallId === "t_big");
  assert.ok(bigStep && bigStep.kind === "tool_step");
  assert.equal(bigStep.outputText.length, 35000);

  // F12: 现行 cline-kanban 4 类精确枚举（含 user_question / user_question_answer，且 plan 全部进 missedItems）
  const legacyKinds = new Set(trace.legacyComparison.capturedItems.map((c) => c.legacyKind));
  assert.ok(legacyKinds.has("user_question"));
  assert.ok(legacyKinds.has("user_question_answer"));
  assert.ok(trace.legacyComparison.missedItems.some((m) => m.kind === "plan_lifecycle_event"));

  // F15: parseError 行降级 completeness
  assert.equal(trace.strictIntent.completeness, "partial_with_known_structural_gaps");
  assert.ok(trace.metadata.knownStructuralGaps.some((g) => g.includes("JSON 解析失败")));

  // F17: 后续还有工具调用的过渡句不得误判为 turn_final_response
  const midNarr = trace.canonicalItems.find((i) => i.kind === "assistant_message");
  assert.ok(midNarr && midNarr.kind === "assistant_message");
  assert.equal(midNarr.tier, "mid_turn_narration");

  // F21: documentReader 保留程序化注入供人审阅，condensed 隐藏
  assert.ok(
    trace.documentReader.level0Entries.some(
      (e) => e.entryKind === "canonical_item" && e.item.kind === "user_prompt" && e.item.authorship === "programmatic_injection",
    ),
  );
  assert.equal(
    trace.condensed.level0Entries.some(
      (e) => e.entryKind === "canonical_item" && e.item.kind === "user_prompt" && e.item.authorship === "programmatic_injection",
    ),
    false,
  );

  // F20: 极小 level2ItemMaxBytes 不超预算且不产生孤立 UTF-16 代理对
  const tinyTrace = buildSessionExtractionTrace(parsed, { level2ItemMaxBytes: 120 });
  const emojiL2 = tinyTrace.condensed.level2Items.find((it) => it.title.includes("echo emoji"));
  assert.ok(emojiL2);
  assert.equal(emojiL2.truncated, true);
  assert.ok(Buffer.byteLength(emojiL2.content, "utf8") <= 120);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiL2.content), false);
});

test("RVF 复审回归（FR07/FR08/FR10）：600k 输出在 Level 2 保留尾部与真实字节数、问答拒绝内联指令进高置信摘要与旧四类误收对照", () => {
  const tailToken = "__END_MARKER_999__";
  const big600k = "Z".repeat(600_000) + tailToken;
  const jsonl = toJsonl([
    {
      type: "user",
      uuid: "u1",
      sessionId: "s-fr-proj",
      origin: { kind: "human" },
      timestamp: "2026-12-10T06:00:00Z",
      message: { role: "user", content: "检查发布窗口" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-10T06:00:01Z",
      message: {
        id: "m1",
        content: [{ type: "tool_use", id: "t_600k", name: "Bash", input: { command: "dump" } }],
      },
    },
    {
      type: "user",
      uuid: "u2",
      timestamp: "2026-12-10T06:00:02Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_600k", content: big600k }],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-12-10T06:00:03Z",
      message: {
        id: "m2",
        content: [
          {
            type: "tool_use",
            id: "t_ask_rej",
            name: "AskUserQuestion",
            input: { questions: [{ question: "现在执行迁移？", options: [{ label: "是" }, { label: "否" }] }] },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u3",
      toolDenialKind: "user-rejected",
      timestamp: "2026-12-10T06:00:04Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t_ask_rej",
            is_error: true,
            content:
              "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\n等到迁移窗口再做",
          },
        ],
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/fr-proj.jsonl");
  const trace = buildSessionExtractionTrace(parsed);

  // FR07: Level 2 截断文件必须保留真实尾部标记，且 byteLength > 600,000
  const l2Big = trace.condensed.level2Items.find((it) => it.title.includes("dump"));
  assert.ok(l2Big);
  assert.equal(l2Big.truncated, true);
  assert.ok(l2Big.byteLength > 600_000);
  assert.ok(l2Big.content.includes(tailToken));

  // FR08: 拒绝问答时的内联修改意见进入独立高置信真人信号与交接摘要
  assert.ok(
    trace.strictIntent.signals.some(
      (s) =>
        s.channel === "structured_question_free_text_note" &&
        s.channelConfidence === "high" &&
        !s.isAgentAuthoredChannel &&
        s.text === "等到迁移窗口再做",
    ),
  );
  assert.ok(
    trace.strictIntent.handoverIntentSummary.topHumanDirectives.some((d) =>
      d.includes("等到迁移窗口再做"),
    ),
  );

  // FR10: 现行 4 类对照如实反映旧流程按 toolCallId 误收取消回执为 user_question_answer，并在 missedItems 注明
  assert.ok(
    trace.legacyComparison.capturedItems.some((c) => c.legacyKind === "user_question_answer"),
  );
  assert.ok(
    trace.legacyComparison.missedItems.some(
      (m) => m.kind === "false_positive_legacy_question_answer",
    ),
  );
});
