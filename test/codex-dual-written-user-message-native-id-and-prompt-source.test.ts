import assert from "node:assert/strict";
import test from "node:test";
import { parseCodexTranscript } from "../src/adapters/codex-adapter.ts";
import type { CanonicalUserPromptItem, SessionExtractionTrace } from "../src/core/schema.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

const SESSION_META = {
  timestamp: "2026-12-02T09:00:00Z",
  type: "session_meta",
  payload: { id: "codex-session-1", cwd: "/workspace/example" },
};

function userEventMessage(text: string): unknown {
  return {
    timestamp: "2026-12-02T09:00:05Z",
    type: "event_msg",
    payload: { type: "user_message", message: text },
  };
}

function userResponseItem(id: string | undefined, text: string): unknown {
  return {
    timestamp: "2026-12-02T09:00:05Z",
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      ...(id === undefined ? {} : { id }),
      content: [{ type: "input_text", text }],
    },
  };
}

/** 同一条用户消息双写成两种记录；`eventFirst` 决定谁在前。 */
function dualWritten(id: string | undefined, text: string, eventFirst: boolean): unknown[] {
  const pair = [userEventMessage(text), userResponseItem(id, text)];
  return eventFirst ? pair : pair.reverse();
}

function traceOf(records: unknown[]): SessionExtractionTrace {
  return buildSessionExtractionTrace(parseCodexTranscript(toJsonl(records), "rollout.jsonl"));
}

function userPromptsOf(trace: SessionExtractionTrace): CanonicalUserPromptItem[] {
  return trace.canonicalItems.filter(
    (item): item is CanonicalUserPromptItem => item.kind === "user_prompt",
  );
}

const SKILL_BODY =
  "<skill>\n<name>example-skill</name>\n<path>/workspace/skills/example/SKILL.md</path>\n步骤一。\n</skill>";

const ASYNC_REPLY = `<send_user_message_question_reply>\n${JSON.stringify([
  {
    answer: "分页",
    question: "导出用哪种方式？",
    questionItemId: JSON.stringify(["request_user_input_async", "call_1", 0]),
  },
])}\n</send_user_message_question_reply>`;

const ASYNC_QUESTION_CALL = {
  timestamp: "2026-12-02T09:00:02Z",
  type: "response_item",
  payload: {
    type: "function_call",
    name: "request_user_input_async",
    call_id: "call_1",
    arguments: JSON.stringify({ questions: [{ title: "导出用哪种方式？", options: ["流式", "分页"] }] }),
  },
};

for (const eventFirst of [true, false]) {
  const order = eventFirst ? "event_msg 在前" : "response_item 在前";

  test(`Codex 双写的用户消息（${order}）：合并后只有一条，带上 response_item 的原生消息 ID`, () => {
    const trace = traceOf([SESSION_META, ...dualWritten("msg_plain", "先看失败的那条测试。", eventFirst)]);
    const prompts = userPromptsOf(trace);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.text, "先看失败的那条测试。");
    assert.equal(prompts[0]?.nativeMessageId, "msg_plain");
    // 保留的仍是 event_msg 那条：来源标记与行号定位不变。
    assert.equal(prompts[0]?.promptSource, "codex_event_user_message");
    assert.equal(prompts[0]?.sourceSpan.sourceLocator, eventFirst ? "line-2" : "line-3");
    assert.equal(prompts[0]?.asyncQuestionReplies, undefined);
    const echoLines = trace.rawLines.filter(
      (line) => line.reasonCode === "codex_duplicate_user_response_item_echo",
    );
    assert.deepEqual(
      echoLines.map((line) => line.lineNumber),
      [eventFirst ? 3 : 2],
    );
  });

  test(`Codex 双写的技能正文与异步作答（${order}）：来源分类不因去重丢失`, () => {
    const prompts = userPromptsOf(
      traceOf([
        SESSION_META,
        ASYNC_QUESTION_CALL,
        ...dualWritten("msg_typed", "提交后 $example-skill", eventFirst),
        ...dualWritten("msg_skill", SKILL_BODY, eventFirst),
        ...dualWritten("msg_reply", ASYNC_REPLY, eventFirst),
      ]),
    );
    assert.deepEqual(
      prompts.map((prompt) => [prompt.nativeMessageId, prompt.promptSource]),
      [
        ["msg_typed", "codex_event_user_message"],
        ["msg_skill", "codex_skill_expansion"],
        ["msg_reply", "codex_async_question_reply"],
      ],
    );
    assert.equal(prompts[1]?.text, SKILL_BODY);
    assert.deepEqual(prompts[2]?.asyncQuestionReplies, [
      {
        toolCallId: "call_1",
        questionIndex: 0,
        questionText: "导出用哪种方式？",
        answerText: "分页",
        offeredOptionLabels: ["流式", "分页"],
      },
    ]);
  });

  test(`Codex 双写的两条同文短答（${order}）：各自对上自己的原生消息 ID，多出来的单写记录照常保留`, () => {
    const prompts = userPromptsOf(
      traceOf([
        SESSION_META,
        ...dualWritten("msg_first", "可", eventFirst),
        ...dualWritten("msg_second", "可", eventFirst),
        userResponseItem("msg_third", "可"),
      ]),
    );
    assert.deepEqual(
      prompts.map((prompt) => [prompt.nativeMessageId, prompt.promptSource]),
      [
        ["msg_first", "codex_event_user_message"],
        ["msg_second", "codex_event_user_message"],
        ["msg_third", "codex_response_item_user"],
      ],
    );
  });

  test(`Codex 双写但 response_item 没有 ID（${order}）：不填原生消息 ID`, () => {
    const prompts = userPromptsOf(
      traceOf([SESSION_META, ...dualWritten(undefined, "没有 ID 的旧记录。", eventFirst)]),
    );
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.nativeMessageId, undefined);
  });
}

test("Codex 只有 event_msg 的用户消息：没有原生消息 ID，普通正文的来源标记不变", () => {
  const prompts = userPromptsOf(
    traceOf([
      SESSION_META,
      userEventMessage("只写了事件记录的一句话。"),
      userResponseItem("msg_other", "另一句只有 response_item 的话。"),
    ]),
  );
  assert.deepEqual(
    prompts.map((prompt) => [prompt.nativeMessageId, prompt.promptSource]),
    [
      [undefined, "codex_event_user_message"],
      ["msg_other", "codex_response_item_user"],
    ],
  );
});
