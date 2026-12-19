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

function userEventMessage(text: string, timestamp: string | null = "2026-12-02T09:00:05Z"): unknown {
  return {
    ...(timestamp === null ? {} : { timestamp }),
    type: "event_msg",
    payload: { type: "user_message", message: text },
  };
}

function userResponseItem(
  id: string | undefined,
  text: string,
  timestamp: string | null = "2026-12-02T09:00:05Z",
): unknown {
  return {
    ...(timestamp === null ? {} : { timestamp }),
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
function dualWritten(
  id: string | undefined,
  text: string,
  eventFirst: boolean,
  timestamp: string | null = "2026-12-02T09:00:05Z",
): unknown[] {
  const pair = [userEventMessage(text, timestamp), userResponseItem(id, text, timestamp)];
  return eventFirst ? pair : pair.reverse();
}

function assistantMessage(text: string, timestamp: string): unknown {
  return {
    timestamp,
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  };
}

function bookkeepingEvent(timestamp: string | null): unknown {
  return {
    ...(timestamp === null ? {} : { timestamp }),
    type: "event_msg",
    payload: { type: "token_count", info: {} },
  };
}

/** 每条用户消息的 [时间戳, 原生消息 ID, 来源标记]。 */
function promptRows(records: unknown[]): [string | null, string | undefined, string | null][] {
  return userPromptsOf(traceOf(records)).map((prompt) => [
    prompt.timestampIso,
    prompt.nativeMessageId,
    prompt.promptSource,
  ]);
}

function echoLineNumbers(records: unknown[]): number[] {
  return traceOf(records)
    .rawLines.filter((line) => line.reasonCode === "codex_duplicate_user_response_item_echo")
    .map((line) => line.lineNumber);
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
        askedQuestionFound: true,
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

  test(`Codex 先有一条只写 response_item 的同文消息，后面才是双写的那条（${order}）：各留一条，各用自己的 ID`, () => {
    const records = [
      SESSION_META,
      userResponseItem("msg_a", "可", "2026-12-02T09:01:00Z"),
      assistantMessage("那导出格式用哪种？", "2026-12-02T09:02:00Z"),
      ...dualWritten("msg_b", "可", eventFirst, "2026-12-02T09:03:00Z"),
    ];
    assert.deepEqual(promptRows(records), [
      ["2026-12-02T09:01:00Z", "msg_a", "codex_response_item_user"],
      ["2026-12-02T09:03:00Z", "msg_b", "codex_event_user_message"],
    ]);
    // 丢掉的是与 event_msg 配对的那条 response_item，不是 09:01 那条。
    assert.deepEqual(echoLineNumbers(records), [eventFirst ? 5 : 4]);
  });

  test(`Codex 单写与双写的同文消息紧挨着、中间没有别的记录（${order}）：靠时间戳分开，不串 ID`, () => {
    const records = [
      SESSION_META,
      userResponseItem("msg_a", "可", "2026-12-02T09:01:00Z"),
      ...dualWritten("msg_b", "可", eventFirst, "2026-12-02T09:03:00Z"),
      userResponseItem("msg_c", "可", "2026-12-02T09:05:00Z"),
    ];
    assert.deepEqual(promptRows(records), [
      ["2026-12-02T09:01:00Z", "msg_a", "codex_response_item_user"],
      ["2026-12-02T09:03:00Z", "msg_b", "codex_event_user_message"],
      ["2026-12-02T09:05:00Z", "msg_c", "codex_response_item_user"],
    ]);
    assert.deepEqual(echoLineNumbers(records), [eventFirst ? 4 : 3]);
  });

  test(`Codex 双写的两条之间夹着簿记记录（${order}）：时间戳相差 1 秒以内仍算同一条`, () => {
    const [first, second] = dualWritten("msg_plain", "先看失败的那条测试。", eventFirst, "2026-12-02T09:00:05.000Z");
    const shifted = { ...(second as Record<string, unknown>), timestamp: "2026-12-02T09:00:05.900Z" };
    const records = [SESSION_META, first, bookkeepingEvent("2026-12-02T09:00:05.400Z"), shifted];
    const prompts = userPromptsOf(traceOf(records));
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.nativeMessageId, "msg_plain");
    assert.equal(prompts[0]?.promptSource, "codex_event_user_message");
    assert.deepEqual(echoLineNumbers(records), [eventFirst ? 4 : 2]);
  });

  test(`Codex 同文的 event_msg 与 response_item 配不上对（${order}）：两条都留，event_msg 不借 ID`, () => {
    const eventRecord = (timestamp: string | null) => userEventMessage("继续", timestamp);
    const responseRecord = (timestamp: string | null) => userResponseItem("msg_r", "继续", timestamp);
    const inOrder = (a: unknown, b: unknown) => (eventFirst ? [a, b] : [b, a]);
    const cases: [string, unknown[]][] = [
      [
        "相邻但时间戳差了两分钟",
        inOrder(eventRecord("2026-12-02T09:01:00Z"), responseRecord("2026-12-02T09:03:00Z")),
      ],
      [
        "时间戳相同但中间隔着 agent 的话",
        (() => {
          const [first, second] = inOrder(eventRecord("2026-12-02T09:01:00Z"), responseRecord("2026-12-02T09:01:00Z"));
          return [first, assistantMessage("收到。", "2026-12-02T09:01:00Z"), second];
        })(),
      ],
      [
        "都没有时间戳又不相邻",
        (() => {
          const [first, second] = inOrder(eventRecord(null), responseRecord(null));
          return [first, bookkeepingEvent(null), second];
        })(),
      ],
    ];
    for (const [label, pair] of cases) {
      const records = [SESSION_META, ...pair];
      const rows = promptRows(records).map(([, id, source]) => [id, source]);
      const expected = inOrder([undefined, "codex_event_user_message"], ["msg_r", "codex_response_item_user"]);
      assert.deepEqual(rows, expected, label);
      assert.deepEqual(echoLineNumbers(records), [], label);
    }
  });
}

test("Codex 没有时间戳的旧记录：相邻的双写照常合并", () => {
  const records = [
    { type: "session_meta", payload: { id: "codex-session-1" } },
    userResponseItem("msg_first", "可", null),
    userEventMessage("可", null),
    userResponseItem("msg_second", "可", null),
    userEventMessage("可", null),
  ];
  assert.deepEqual(
    promptRows(records).map(([, id, source]) => [id, source]),
    [
      ["msg_first", "codex_event_user_message"],
      ["msg_second", "codex_event_user_message"],
    ],
  );
  assert.deepEqual(echoLineNumbers(records), [2, 4]);
});

test("Codex 一条 event_msg 前后各有一条同文 response_item 都配得上：取时间戳更贴近的那条", () => {
  const records = [
    SESSION_META,
    userResponseItem("msg_a", "可", "2026-12-02T09:01:00.000Z"),
    userEventMessage("可", "2026-12-02T09:01:00.600Z"),
    userResponseItem("msg_b", "可", "2026-12-02T09:01:00.600Z"),
  ];
  assert.deepEqual(promptRows(records), [
    ["2026-12-02T09:01:00.000Z", "msg_a", "codex_response_item_user"],
    ["2026-12-02T09:01:00.600Z", "msg_b", "codex_event_user_message"],
  ]);
  assert.deepEqual(echoLineNumbers(records), [4]);
});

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

test("Codex 同文消息之间夹着推理、回答或命令执行时不能去重", () => {
  for (const payload of [
    { type: "agent_reasoning", text: "检查。" },
    { type: "item_completed", item: { type: "AgentMessage", text: "继续吗？" } },
    { type: "item_completed", item: { type: "CommandExecution", command: "pwd", exit_code: 0 } },
  ]) {
    const rows = promptRows([
      SESSION_META,
      userEventMessage("继续"),
      { type: "event_msg", payload },
      userResponseItem("msg_new", "继续"),
    ]);
    assert.deepEqual(rows.map(([, id]) => id), [undefined, "msg_new"]);
  }
});

test("Codex 连续两条同文双写，中间两行更近也不会串号", () => {
  const rows = promptRows([
    SESSION_META,
    userEventMessage("可", "2026-12-02T09:01:00.000Z"),
    userResponseItem("msg_a", "可", "2026-12-02T09:01:00.005Z"),
    userEventMessage("可", "2026-12-02T09:01:00.007Z"),
    userResponseItem("msg_b", "可", "2026-12-02T09:01:00.012Z"),
  ]);
  assert.deepEqual(rows.map(([, id]) => id), ["msg_a", "msg_b"]);
});
