import assert from "node:assert/strict";
import test from "node:test";
import { parseCodexTranscript } from "../src/adapters/codex-adapter.ts";
import type { CanonicalUserPromptItem } from "../src/core/schema.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function userResponseItem(input: { id?: string; text: string; timestamp: string }): unknown {
  return {
    timestamp: input.timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      ...(input.id === undefined ? {} : { id: input.id }),
      content: [{ type: "input_text", text: input.text }],
    },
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

test("Codex 用户消息带上原生消息 ID；两次内容相同的短答各有各的 ID，行号定位不变", () => {
  const prompts = userPrompts([
    SESSION_META,
    userResponseItem({ id: "msg_first", text: "可", timestamp: "2026-12-02T09:00:05Z" }),
    userResponseItem({ id: "msg_second", text: "可", timestamp: "2026-12-02T09:05:00Z" }),
  ]);
  assert.deepEqual(
    prompts.map((item) => [item.text, item.nativeMessageId, item.sourceSpan.sourceLocator]),
    [
      ["可", "msg_first", "line-2"],
      ["可", "msg_second", "line-3"],
    ],
  );
});

test("Codex 用户消息：分叉出的转录里行号变了，原生消息 ID 不变；记录没有 ID 时不填", () => {
  const forked = userPrompts([
    SESSION_META,
    { timestamp: "2026-12-02T09:00:01Z", type: "turn_context", payload: {} },
    userResponseItem({ id: "msg_first", text: "先看失败的那条测试。", timestamp: "2026-12-02T09:00:05Z" }),
    userResponseItem({ text: "没有 ID 的旧记录。", timestamp: "2026-12-02T09:06:00Z" }),
  ]);
  assert.equal(forked[0]?.nativeMessageId, "msg_first");
  assert.equal(forked[0]?.sourceSpan.sourceLocator, "line-3");
  assert.equal(forked[1]?.nativeMessageId, undefined);
});
