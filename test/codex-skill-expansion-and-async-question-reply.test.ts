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
  assert.ok(!JSON.stringify(prompts[0]).includes(fakeCredential));
  assert.ok(reply?.answerText.startsWith("用这个 "));
});
