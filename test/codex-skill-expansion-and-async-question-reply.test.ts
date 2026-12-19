import assert from "node:assert/strict";
import test from "node:test";
import { parseCodexTranscript } from "../src/adapters/codex-adapter.ts";
import type { CanonicalUserPromptItem } from "../src/core/schema.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function userResponseItem(id: string, text: string, timestamp: string): unknown {
  return {
    timestamp,
    type: "response_item",
    payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] },
  };
}

function userPrompts(records: unknown[]): CanonicalUserPromptItem[] {
  const trace = buildSessionExtractionTrace(parseCodexTranscript(toJsonl(records), "rollout.jsonl"));
  return trace.canonicalItems.filter(
    (item): item is CanonicalUserPromptItem => item.kind === "user_prompt",
  );
}

const SESSION_META = {
  timestamp: "2026-12-02T09:00:00Z",
  type: "session_meta",
  payload: { id: "codex-session-1", cwd: "/workspace/example" },
};

function asyncQuestionCall(callId: string, questions: unknown[]): unknown {
  return {
    timestamp: "2026-12-02T09:01:00Z",
    type: "response_item",
    payload: {
      type: "function_call",
      name: "request_user_input_async",
      call_id: callId,
      arguments: JSON.stringify({ questions }),
    },
  };
}

function replyText(entries: { answer: string; question: string; itemId?: unknown }[]): string {
  const body = entries.map((entry) => ({
    answer: entry.answer,
    question: entry.question,
    ...(entry.itemId === undefined ? {} : { questionItemId: JSON.stringify(entry.itemId) }),
  }));
  return `<send_user_message_question_reply>\n${JSON.stringify(body)}\n</send_user_message_question_reply>`;
}

test("Codex 展开的技能正文标成 codex_skill_expansion；用户自己写的那句照常", () => {
  const prompts = userPrompts([
    SESSION_META,
    userResponseItem("msg_a", "提交后 $example-skill", "2026-12-02T09:00:10Z"),
    userResponseItem(
      "msg_b",
      "<skill>\n<name>example-skill</name>\n<path>/workspace/skills/example/SKILL.md</path>\n步骤一。\n</skill>",
      "2026-12-02T09:00:10Z",
    ),
    userResponseItem("msg_c", "我说的 <skill> 是指技能块，不是别的", "2026-12-02T09:00:20Z"),
  ]);
  assert.deepEqual(
    prompts.map((prompt) => [prompt.nativeMessageId, prompt.promptSource]),
    [
      ["msg_a", "codex_response_item_user"],
      ["msg_b", "codex_skill_expansion"],
      ["msg_c", "codex_response_item_user"],
    ],
  );
  assert.equal(prompts[1]?.asyncQuestionReplies, undefined);
});

test("Codex 异步提问的作答拆成逐题的回答，并带上提问时的选项", () => {
  const prompts = userPrompts([
    SESSION_META,
    asyncQuestionCall("call_1", [
      { title: "导出用哪种方式？", options: ["流式", "分页"] },
      { title: "默认每页多少条？", options: [{ label: "五十" }, { label: "一百" }] },
    ]),
    userResponseItem(
      "msg_a",
      replyText([{ answer: "分页", question: "导出用哪种方式？", itemId: ["request_user_input_async", "call_1", 0] }]),
      "2026-12-02T09:02:00Z",
    ),
    userResponseItem(
      "msg_b",
      replyText([
        { answer: "两百，页面上能改", question: "默认每页多少条？", itemId: ["request_user_input_async", "call_1", 1] },
      ]),
      "2026-12-02T09:02:05Z",
    ),
  ]);
  assert.deepEqual(
    prompts.map((prompt) => [prompt.promptSource, prompt.asyncQuestionReplies]),
    [
      [
        "codex_async_question_reply",
        [
          {
            toolCallId: "call_1",
            questionIndex: 0,
            questionText: "导出用哪种方式？",
            answerText: "分页",
            offeredOptionLabels: ["流式", "分页"],
            askedQuestionFound: true,
          },
        ],
      ],
      [
        "codex_async_question_reply",
        [
          {
            toolCallId: "call_1",
            questionIndex: 1,
            questionText: "默认每页多少条？",
            answerText: "两百，页面上能改",
            offeredOptionLabels: ["五十", "一百"],
            askedQuestionFound: true,
          },
        ],
      ],
    ],
  );
  // 原样的包装仍在 text 里，别的使用方看到的不变。
  assert.ok(prompts[0]?.text.startsWith("<send_user_message_question_reply>"));
});

test("Codex 异步作答：找不到那次提问时选项为 null；形状对不上的按普通用户消息；凭据同样遮盖", () => {
  const fakeCredential = ["sk", "ant", "api03", "A".repeat(40)].join("-");
  const prompts = userPrompts([
    SESSION_META,
    userResponseItem(
      "msg_a",
      replyText([{ answer: `用这个 ${fakeCredential}`, question: "凭据是哪个？" }]),
      "2026-12-02T09:02:00Z",
    ),
    userResponseItem(
      "msg_b",
      "<send_user_message_question_reply>\n不是 JSON\n</send_user_message_question_reply>",
      "2026-12-02T09:02:05Z",
    ),
    userResponseItem(
      "msg_c",
      `前面还有话\n${replyText([{ answer: "分页", question: "导出用哪种方式？" }])}`,
      "2026-12-02T09:02:10Z",
    ),
  ]);
  assert.deepEqual(
    prompts.map((prompt) => prompt.promptSource),
    ["codex_async_question_reply", "codex_response_item_user", "codex_response_item_user"],
  );
  const reply = prompts[0]?.asyncQuestionReplies?.[0];
  assert.equal(reply?.toolCallId, null);
  assert.equal(reply?.questionIndex, null);
  assert.equal(reply?.offeredOptionLabels, null);
  assert.equal(reply?.askedQuestionFound, false);
  assert.ok(!JSON.stringify(prompts[0]).includes(fakeCredential));
  assert.ok(reply?.answerText.startsWith("用这个 "));
});

function toolCall(name: string, callId: string, args: unknown): unknown {
  return {
    timestamp: "2026-12-02T09:01:00Z",
    type: "response_item",
    payload: { type: "function_call", name, call_id: callId, arguments: JSON.stringify(args) },
  };
}

function singleReply(records: unknown[]): NonNullable<CanonicalUserPromptItem["asyncQuestionReplies"]>[number] {
  const prompts = userPrompts(records);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.promptSource, "codex_async_question_reply");
  const replies = prompts[0]?.asyncQuestionReplies;
  assert.equal(replies?.length, 1);
  return replies![0]!;
}

test("Codex 异步作答：包装里的题面与原提问不一致时不算找到提问，也不带出原提问的选项", () => {
  const reply = singleReply([
    SESSION_META,
    asyncQuestionCall("call_1", [{ title: "更换标题？", options: ["换", "不换"] }]),
    userResponseItem(
      "msg_a",
      replyText([
        { answer: "换", question: "编号 D-0000@1 的决定确认？", itemId: ["request_user_input_async", "call_1", 0] },
      ]),
      "2026-12-02T09:02:00Z",
    ),
  ]);
  assert.deepEqual(reply, {
    toolCallId: "call_1",
    questionIndex: 0,
    // 包装里写了什么照样留着，但标明没有对上任何提问。
    questionText: "编号 D-0000@1 的决定确认？",
    answerText: "换",
    offeredOptionLabels: null,
    askedQuestionFound: false,
  });
});

test("Codex 异步作答：题面比较只统一换行、去首尾空白；大小写或中间空白不同就算对不上", () => {
  const replyTo = (askedTitle: string, repliedQuestion: string) =>
    singleReply([
      SESSION_META,
      asyncQuestionCall("call_1", [{ title: askedTitle, options: ["A", "B"] }]),
      userResponseItem(
        "msg_a",
        replyText([{ answer: "A", question: repliedQuestion, itemId: ["request_user_input_async", "call_1", 0] }]),
        "2026-12-02T09:02:00Z",
      ),
    ]);
  assert.equal(replyTo("选 Plan A 还是 B？\r\n第二行", "  选 Plan A 还是 B？\n第二行\n").askedQuestionFound, true);
  assert.equal(replyTo("选 Plan A 还是 B？", "选 plan A 还是 B？").askedQuestionFound, false);
  assert.equal(replyTo("选 Plan A 还是 B？", "选 Plan  A 还是 B？").askedQuestionFound, false);
});

test("Codex 异步作答：调用 ID 指向的不是异步提问工具时不算找到提问", () => {
  const questions = [{ title: "导出用哪种方式？", options: ["流式", "分页"] }];
  for (const toolName of ["shell", "request_user_input"]) {
    const reply = singleReply([
      SESSION_META,
      toolCall(toolName, "call_1", { questions }),
      userResponseItem(
        "msg_a",
        replyText([{ answer: "分页", question: "导出用哪种方式？", itemId: ["request_user_input_async", "call_1", 0] }]),
        "2026-12-02T09:02:00Z",
      ),
    ]);
    assert.equal(reply.askedQuestionFound, false, toolName);
    assert.equal(reply.offeredOptionLabels, null, toolName);
  }
});

test("Codex 异步作答：调用 ID 不存在、题号越界、提问出现在作答之后，都不算找到提问", () => {
  const call = asyncQuestionCall("call_1", [{ title: "导出用哪种方式？", options: ["流式", "分页"] }]);
  const reply = (itemId: unknown) =>
    userResponseItem(
      "msg_a",
      replyText([{ answer: "分页", question: "导出用哪种方式？", itemId }]),
      "2026-12-02T09:02:00Z",
    );
  const cases: [string, unknown[]][] = [
    ["调用 ID 不存在", [SESSION_META, call, reply(["request_user_input_async", "call_other", 0])]],
    ["题号越界", [SESSION_META, call, reply(["request_user_input_async", "call_1", 1])]],
    ["提问在作答之后", [SESSION_META, reply(["request_user_input_async", "call_1", 0]), call]],
  ];
  for (const [label, records] of cases) {
    const parsed = singleReply(records);
    assert.equal(parsed.askedQuestionFound, false, label);
    assert.equal(parsed.offeredOptionLabels, null, label);
  }
});

test("Codex 异步作答：没给选项的自由输入题照样算找到提问，选项为 null；空选项列表保持空数组", () => {
  const prompts = userPrompts([
    SESSION_META,
    asyncQuestionCall("call_1", [{ title: "新标题叫什么？" }, { title: "还有别的要改吗？", options: [] }]),
    userResponseItem(
      "msg_a",
      replyText([{ answer: "导出任务总览", question: "新标题叫什么？", itemId: ["request_user_input_async", "call_1", 0] }]),
      "2026-12-02T09:02:00Z",
    ),
    userResponseItem(
      "msg_b",
      replyText([{ answer: "没有了", question: "还有别的要改吗？", itemId: ["request_user_input_async", "call_1", 1] }]),
      "2026-12-02T09:02:05Z",
    ),
  ]);
  assert.deepEqual(
    prompts.map((prompt) => prompt.asyncQuestionReplies),
    [
      [
        {
          toolCallId: "call_1",
          questionIndex: 0,
          questionText: "新标题叫什么？",
          answerText: "导出任务总览",
          offeredOptionLabels: null,
          askedQuestionFound: true,
        },
      ],
      [
        {
          toolCallId: "call_1",
          questionIndex: 1,
          questionText: "还有别的要改吗？",
          answerText: "没有了",
          offeredOptionLabels: [],
          askedQuestionFound: true,
        },
      ],
    ],
  );
});

test("Codex 异步作答：一条包装里多道题各自核对，互不影响", () => {
  const prompts = userPrompts([
    SESSION_META,
    asyncQuestionCall("call_1", [
      { title: "导出用哪种方式？", options: ["流式", "分页"] },
      { title: "默认每页多少条？" },
    ]),
    userResponseItem(
      "msg_a",
      replyText([
        { answer: "分页", question: "导出用哪种方式？", itemId: ["request_user_input_async", "call_1", 0] },
        { answer: "好", question: "同意全部删除？", itemId: ["request_user_input_async", "call_1", 1] },
      ]),
      "2026-12-02T09:02:00Z",
    ),
  ]);
  assert.deepEqual(
    prompts[0]?.asyncQuestionReplies?.map((reply) => [reply.askedQuestionFound, reply.offeredOptionLabels]),
    [
      [true, ["流式", "分页"]],
      [false, null],
    ],
  );
});
