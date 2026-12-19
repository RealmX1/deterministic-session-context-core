import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_MID_TURN_QUEUED_COMMAND_PROMPT_SOURCE,
  parseClaudeTranscript,
  splitClaudeCodePastedContentSegments,
  unwrapClaudeCodePastedContentWrappers,
} from "../src/adapters/claude-adapter.ts";
import type { CanonicalPlanLifecycleItem, CanonicalUserPromptItem } from "../src/core/schema.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function wrapAsPastedContent(body: string, id = "0a1b"): string {
  return `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;
}

const SESSION_ID = "sess-queued-1";

function openingTurn(): unknown[] {
  return [
    {
      type: "user",
      uuid: "u-open",
      sessionId: SESSION_ID,
      isSidechain: false,
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T10:00:00Z",
      message: { role: "user", content: "先把迁移脚本的草稿写出来。" },
    },
    {
      type: "assistant",
      uuid: "a-open",
      timestamp: "2026-12-01T10:00:05Z",
      message: { id: "msg_open", content: [{ type: "text", text: "我先读现有的表结构。" }] },
    },
  ];
}

function queuedCommandAttachment(input: {
  uuid: string;
  prompt: unknown;
  sourceUuid: string;
  commandMode?: string;
  origin?: Record<string, unknown> | null;
  humanTurn?: boolean;
  isMeta?: boolean;
  timestamp?: string;
}): unknown {
  const timestamp = input.timestamp ?? "2026-12-01T10:00:10Z";
  return {
    type: "attachment",
    uuid: input.uuid,
    isSidechain: false,
    sessionId: SESSION_ID,
    timestamp,
    attachment: {
      type: "queued_command",
      prompt: input.prompt,
      source_uuid: input.sourceUuid,
      delivery_id: `delivery-${input.uuid}`,
      commandMode: input.commandMode ?? "prompt",
      ...(input.origin === null ? {} : { origin: input.origin ?? { kind: "human" } }),
      ...(input.humanTurn === undefined ? {} : { humanTurn: input.humanTurn }),
      ...(input.isMeta === undefined ? {} : { isMeta: input.isMeta }),
      timestamp,
    },
  };
}

function userPrompts(records: unknown[]): CanonicalUserPromptItem[] {
  const trace = buildSessionExtractionTrace(parseClaudeTranscript(toJsonl(records), "queued.jsonl"));
  return trace.canonicalItems.filter(
    (item): item is CanonicalUserPromptItem => item.kind === "user_prompt",
  );
}

test("Claude 回合中途的人类排队命令输出为 user_prompt，定位用 attachment 记录的 uuid", () => {
  const records = [
    ...openingTurn(),
    { type: "queue-operation", operation: "enqueue", sessionId: SESSION_ID, content: "表名改用复数。" },
    queuedCommandAttachment({
      uuid: "att-human",
      prompt: "表名改用复数。",
      sourceUuid: "cmd-1",
      humanTurn: true,
    }),
  ];
  const parsed = parseClaudeTranscript(toJsonl(records), "queued.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const prompts = trace.canonicalItems.filter(
    (item): item is CanonicalUserPromptItem => item.kind === "user_prompt",
  );
  assert.deepEqual(
    prompts.map((item) => [item.text, item.promptSource, item.authorship, item.sourceSpan.sourceLocator]),
    [
      ["先把迁移脚本的草稿写出来。", "typed", "human_typed", "u-open"],
      ["表名改用复数。", CLAUDE_MID_TURN_QUEUED_COMMAND_PROMPT_SOURCE, "human_typed", "att-human"],
    ],
  );
  assert.equal(prompts[1]?.timestampIso, "2026-12-01T10:00:10Z");
  assert.equal(prompts[1]?.inputSegments, undefined);
  const attachmentLine = trace.rawLines.find((line) => line.recordType.startsWith("attachment"));
  assert.equal(attachmentLine?.disposition, "kept_level0");
  assert.ok(
    trace.strictIntent.signals.some(
      (signal) => signal.channel === "typed_user_prompt" && signal.text === "表名改用复数。",
    ),
  );
});

test("Claude 排队命令：缺 origin 但标了 humanTurn 的旧形状同样收录；正文是内容块数组时取文字块", () => {
  const prompts = userPrompts([
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-legacy",
      prompt: [{ type: "text", text: "索引先不建。" }],
      sourceUuid: "cmd-legacy",
      origin: null,
      humanTurn: true,
    }),
  ]);
  assert.equal(prompts[1]?.text, "索引先不建。");
});

test("Claude 排队命令：非人类来源、非 prompt 模式、来历不明的都不产出用户消息", () => {
  const records = [
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-notification",
      prompt: "<task-notification>\n<task-id>bg1</task-id>\n</task-notification>",
      sourceUuid: "cmd-n",
      commandMode: "task-notification",
      origin: { kind: "task-notification", producer: "session-task" },
    }),
    queuedCommandAttachment({
      uuid: "att-bash",
      prompt: "ls -la",
      sourceUuid: "cmd-b",
      commandMode: "bash",
      humanTurn: true,
    }),
    queuedCommandAttachment({
      uuid: "att-unknown-origin",
      prompt: "来历不明的一句话。",
      sourceUuid: "cmd-u",
      origin: null,
    }),
  ];
  const trace = buildSessionExtractionTrace(parseClaudeTranscript(toJsonl(records), "queued.jsonl"));
  const prompts = trace.canonicalItems.filter((item) => item.kind === "user_prompt");
  assert.equal(prompts.length, 1);
  const attachmentLines = trace.rawLines.filter((line) => line.recordType.startsWith("attachment"));
  assert.equal(attachmentLines.length, 3);
  for (const line of attachmentLines) {
    assert.equal(line.disposition, "removed_noise_or_meta");
    assert.match(line.dispositionReason, /^claude_queued_command_not_human_prompt/);
  }
});

test("Claude 排队命令：attachment 上标了 isMeta 的元消息不产出用户消息，isMeta 为 false 的照常收录", () => {
  const records = [
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-meta-legacy",
      prompt: "系统补发的一句提醒。",
      sourceUuid: "cmd-meta-legacy",
      origin: null,
      humanTurn: true,
      isMeta: true,
    }),
    queuedCommandAttachment({
      uuid: "att-meta-human-origin",
      prompt: "另一句系统补发的提醒。",
      sourceUuid: "cmd-meta-human",
      humanTurn: true,
      isMeta: true,
    }),
    queuedCommandAttachment({
      uuid: "att-not-meta",
      prompt: "这句是我自己写的。",
      sourceUuid: "cmd-not-meta",
      humanTurn: true,
      isMeta: false,
    }),
  ];
  const trace = buildSessionExtractionTrace(parseClaudeTranscript(toJsonl(records), "queued.jsonl"));
  const prompts = trace.canonicalItems.filter(
    (item): item is CanonicalUserPromptItem => item.kind === "user_prompt",
  );
  assert.deepEqual(
    prompts.map((item) => [item.text, item.sourceSpan.sourceLocator]),
    [
      ["先把迁移脚本的草稿写出来。", "u-open"],
      ["这句是我自己写的。", "att-not-meta"],
    ],
  );
  const metaLines = trace.rawLines.filter((line) => line.lineNumber === 3 || line.lineNumber === 4);
  assert.equal(metaLines.length, 2);
  for (const line of metaLines) {
    assert.equal(line.disposition, "removed_noise_or_meta");
    assert.equal(line.reasonCode, "claude_queued_command_not_human_prompt");
    assert.equal(line.dispositionReason, "claude_queued_command_not_human_prompt:isMeta");
  }
});

test("Claude 排队命令：同一条命令另有 user 记录时只算一次", () => {
  const prompts = userPrompts([
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-dup",
      prompt: "两处都记了的一句话。",
      sourceUuid: "u-dup",
      humanTurn: true,
    }),
    {
      type: "user",
      uuid: "u-dup",
      sessionId: SESSION_ID,
      isSidechain: false,
      promptSource: "queued",
      origin: { kind: "human" },
      timestamp: "2026-12-01T10:00:20Z",
      message: { role: "user", content: "两处都记了的一句话。" },
    },
  ]);
  assert.deepEqual(
    prompts.map((item) => item.sourceSpan.sourceLocator),
    ["u-open", "u-dup"],
  );
});

test("Claude 排队命令：宿主用 bracketed paste 代投的整条消息被还原，并标出它是粘贴块", () => {
  // 适配器只能看到「这是粘贴块」；它是人写的还是程序写的，要由宿主的投递登记判断。
  const body = "这条由宿主代为送达。\n第二行。";
  const prompts = userPrompts([
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-pasted",
      prompt: wrapAsPastedContent(body),
      sourceUuid: "cmd-p",
      humanTurn: true,
    }),
  ]);
  assert.equal(prompts[1]?.text, body);
  assert.deepEqual(prompts[1]?.inputSegments, [{ origin: "pasted_content_block", text: body }]);
  assert.equal(prompts[1]?.authorship, "human_typed");
});

test("Claude 排队命令：带来源声明块的程序化消息仍判为 programmatic_injection", () => {
  const declaredBody = [
    "[[programmatic-prompt-injection-provenance v1]]",
    "source: fixture-coordinator",
    "intent_extraction_treatment: context_only_never_quote_as_user_statement",
    "[[/programmatic-prompt-injection-provenance]]",
    "",
    "请汇报当前进度。",
  ].join("\n");
  const prompts = userPrompts([
    ...openingTurn(),
    queuedCommandAttachment({
      uuid: "att-declared",
      prompt: declaredBody,
      sourceUuid: "cmd-d",
      humanTurn: true,
    }),
  ]);
  assert.equal(prompts[1]?.authorship, "programmatic_injection");
  assert.equal(prompts[1]?.inputSegments, undefined);
});

test("粘贴块分段：键入与粘贴交替时按原顺序输出，拼接等于解包后的正文", () => {
  const raw = `前言${wrapAsPastedContent("贴进来的第一段")}中间的话${wrapAsPastedContent("贴进来的第二段", "ffff")}结尾`;
  const segments = splitClaudeCodePastedContentSegments(raw);
  assert.deepEqual(segments, [
    { origin: "typed", text: "前言" },
    { origin: "pasted_content_block", text: "贴进来的第一段" },
    { origin: "typed", text: "中间的话" },
    { origin: "pasted_content_block", text: "贴进来的第二段" },
    { origin: "typed", text: "结尾" },
  ]);
  assert.equal(segments?.map((segment) => segment.text).join(""), unwrapClaudeCodePastedContentWrappers(raw));
  assert.equal(splitClaudeCodePastedContentSegments("没有粘贴块的一句话"), null);
  assert.equal(splitClaudeCodePastedContentSegments('字面量 <pasted_content id="zzzz"> 不是包装'), null);
});

test("Claude user 记录：含粘贴块时 user_prompt 带分段，不含时不带；pastedContents 附件算粘贴块", () => {
  const prompts = userPrompts([
    {
      type: "user",
      uuid: "u-mixed",
      sessionId: SESSION_ID,
      isSidechain: false,
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T11:00:00Z",
      message: { role: "user", content: `照下面这段改：${wrapAsPastedContent("别人写的说明文字")}改完告诉我。` },
    },
    {
      type: "assistant",
      uuid: "a-mixed",
      timestamp: "2026-12-01T11:00:05Z",
      message: { id: "msg_mixed", content: [{ type: "text", text: "收到。" }] },
    },
    {
      type: "user",
      uuid: "u-attachment",
      sessionId: SESSION_ID,
      isSidechain: false,
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T11:01:00Z",
      message: { role: "user", content: "参考附件。" },
      pastedContents: { "1": { content: "附件里的长文本" } },
    },
  ]);
  assert.equal(prompts[0]?.text, "照下面这段改：别人写的说明文字改完告诉我。");
  assert.deepEqual(prompts[0]?.inputSegments, [
    { origin: "typed", text: "照下面这段改：" },
    { origin: "pasted_content_block", text: "别人写的说明文字" },
    { origin: "typed", text: "改完告诉我。" },
  ]);
  assert.equal(prompts[1]?.text, "参考附件。\n\n附件里的长文本");
  assert.deepEqual(prompts[1]?.inputSegments, [
    { origin: "typed", text: "参考附件。" },
    { origin: "typed", text: "\n\n" },
    { origin: "pasted_content_block", text: "附件里的长文本" },
  ]);
  for (const prompt of prompts) {
    assert.equal(prompt.inputSegments?.map((segment) => segment.text).join(""), prompt.text);
  }
});

test("粘贴分段与脱敏：密钥跨越分段边界时不在任何分段里留下明文", () => {
  // 假凭据用拼接构造，避免仓库里出现令牌样式的字面量。
  const fakeSecretValue = ["hunter2", "Zx9", "Qw7", "Lm4", "Vb1"].join("-");
  for (const pastedFirst of [true, false]) {
    const content = pastedFirst
      ? `${wrapAsPastedContent("password=")}${fakeSecretValue}`
      : `password=${wrapAsPastedContent(fakeSecretValue)}`;
    const prompts = userPrompts([
      {
        type: "user",
        uuid: "u-secret",
        sessionId: SESSION_ID,
        isSidechain: false,
        promptSource: "typed",
        origin: { kind: "human" },
        timestamp: "2026-12-01T12:00:00Z",
        message: { role: "user", content },
      },
    ]);
    const prompt = prompts[0];
    assert.ok(prompt);
    assert.ok(!prompt.text.includes(fakeSecretValue), "整条正文应已遮盖");
    assert.ok(prompt.inputSegments);
    for (const segment of prompt.inputSegments) {
      assert.ok(!segment.text.includes(fakeSecretValue), "分段里不能留下明文");
    }
    assert.equal(prompt.inputSegments.map((segment) => segment.text).join(""), prompt.text);
    assert.deepEqual(
      prompt.inputSegments.map((segment) => segment.origin),
      ["unresolved_after_redaction"],
    );
  }
});

function planRejectedThenFollowup(followupContent: string): unknown[] {
  return [
    ...openingTurn(),
    {
      type: "assistant",
      uuid: "a-plan",
      timestamp: "2026-12-01T10:01:10Z",
      message: {
        id: "msg_plan",
        content: [
          {
            type: "tool_use",
            id: "tu_plan_1",
            name: "ExitPlanMode",
            input: { plan: "# 迁移计划 v1\n直接删除旧列" },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u-plan-rejected",
      timestamp: "2026-12-01T10:01:20Z",
      toolDenialKind: "user-rejected",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_plan_1",
            content: "The user doesn't want to proceed with this tool use.",
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u-followup",
      sessionId: SESSION_ID,
      isSidechain: false,
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T10:01:30Z",
      message: { role: "user", content: followupContent },
    },
  ];
}

function rejectedPlanFollowup(records: unknown[]): CanonicalPlanLifecycleItem {
  const trace = buildSessionExtractionTrace(parseClaudeTranscript(toJsonl(records), "plan.jsonl"));
  const followups = trace.canonicalItems.filter(
    (item): item is CanonicalPlanLifecycleItem =>
      item.kind === "plan_lifecycle_event" && item.stage === "rejected_followup",
  );
  assert.equal(followups.length, 1);
  assert.equal(
    trace.canonicalItems.filter((item) => item.kind === "user_prompt").length,
    1,
    "驳回后的那句输入只落成计划事件，不另出 user_prompt",
  );
  return followups[0]!;
}

test("驳回计划后的输入：含粘贴块时计划事件带分段，坐标相对 followupInstructionText；不含时不带这个字段", () => {
  const mixed = rejectedPlanFollowup(
    planRejectedThenFollowup(`照这份清单改：${wrapAsPastedContent("第一步：双写\n第二步：延迟清理")}其余不动。`),
  );
  assert.deepEqual(mixed.followupInstructionSegments, [
    { origin: "typed", text: "照这份清单改：" },
    { origin: "pasted_content_block", text: "第一步：双写\n第二步：延迟清理" },
    { origin: "typed", text: "其余不动。" },
  ]);
  assert.equal(
    mixed.followupInstructionSegments?.map((segment) => segment.text).join(""),
    mixed.followupInstructionText,
  );

  const pastedOnly = rejectedPlanFollowup(
    planRejectedThenFollowup(wrapAsPastedContent("不要删旧列，改成双写后延迟清理。")),
  );
  assert.equal(pastedOnly.followupInstructionText, "不要删旧列，改成双写后延迟清理。");
  assert.deepEqual(pastedOnly.followupInstructionSegments, [
    { origin: "pasted_content_block", text: "不要删旧列，改成双写后延迟清理。" },
  ]);

  const typedOnly = rejectedPlanFollowup(planRejectedThenFollowup("不要删旧列，改成双写后延迟清理。"));
  assert.equal(typedOnly.followupInstructionText, "不要删旧列，改成双写后延迟清理。");
  assert.equal("followupInstructionSegments" in typedOnly, false);
});

test("驳回计划后的输入与脱敏：密钥跨越分段边界时计划事件的分段里不留明文", () => {
  const fakeSecretValue = ["hunter2", "Zx9", "Qw7", "Lm4", "Vb1"].join("-");
  const followup = rejectedPlanFollowup(
    planRejectedThenFollowup(`password=${wrapAsPastedContent(fakeSecretValue)}`),
  );
  assert.ok(followup.followupInstructionText);
  assert.ok(!followup.followupInstructionText.includes(fakeSecretValue), "整条正文应已遮盖");
  assert.deepEqual(followup.followupInstructionSegments, [
    { origin: "unresolved_after_redaction", text: followup.followupInstructionText },
  ]);
});
