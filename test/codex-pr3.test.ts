import assert from "node:assert/strict";
import test from "node:test";
import {
  detectDialectFromJsonl,
  parseTranscriptWithAdapter,
} from "../src/adapters/detect-harness.ts";
import { isDsccError } from "../src/core/errors.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";
import {
  assertExecutionVerificationConsistent,
  evaluateExecutionVerification,
} from "../src/core/verification-guards.ts";

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("PR-3.A：codex.exec-json.v1 完整解析 thread/turn/item 配对、非零退出与未闭合命令", () => {
  const execJsonl = toJsonl([
    { type: "thread.started", thread_id: "01a25ca1-522f-7860-8636-1930443c0786" },
    { type: "turn.started" },
    {
      type: "item.completed",
      item: { id: "item_0", type: "agent_message", text: "开始执行只读审查与测试验证。" },
    },
    {
      type: "item.started",
      item: { id: "item_1", type: "command_execution", command: "npm run typecheck", status: "in_progress" },
    },
    {
      type: "item.completed",
      item: {
        id: "item_1",
        type: "command_execution",
        command: "npm run typecheck",
        aggregated_output: "ok\n",
        exit_code: 0,
        status: "completed",
      },
    },
    {
      type: "item.started",
      item: { id: "item_2", type: "command_execution", command: "npm test", status: "in_progress" },
    },
    {
      type: "item.completed",
      item: {
        id: "item_2",
        type: "command_execution",
        command: "npm test",
        aggregated_output: "1 failing test\n",
        exit_code: 2,
        status: "failed",
      },
    },
    // 未闭合的 item.started 必须标记为 running / hasError=true
    {
      type: "item.started",
      item: { id: "item_3", type: "command_execution", command: "npm run build", status: "in_progress" },
    },
    { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 50 } },
  ]);

  assert.equal(detectDialectFromJsonl(execJsonl), "codex.exec-json.v1");
  const parsed = parseTranscriptWithAdapter(execJsonl, "auto", "/tmp/codex-exec.stdout");
  assert.equal(parsed.harness, "codex");
  assert.equal(parsed.dialect, "codex.exec-json.v1");
  assert.equal(parsed.sessionId, "01a25ca1-522f-7860-8636-1930443c0786");

  const trace = buildSessionExtractionTrace(parsed);
  assert.equal(trace.executionRecords.length, 3);
  assert.equal(trace.executionStats.passedCount, 1);
  assert.equal(trace.executionStats.nonzeroExitCount, 1);
  assert.equal(trace.executionStats.failedCount, 1);
  assert.equal(trace.executionStats.unknownCount, 1); // item_3 running

  const toolSteps = trace.canonicalItems.filter((i) => i.kind === "tool_step");
  assert.equal(toolSteps.length, 3);
  assert.equal(toolSteps[0]!.hasError, false);
  assert.equal(toolSteps[0]!.exitCode, 0);
  assert.equal(toolSteps[1]!.hasError, true);
  assert.equal(toolSteps[1]!.exitCode, 2);
  assert.equal(toolSteps[2]!.hasError, true);
  assert.equal(toolSteps[2]!.executionStatus, "running");

  assert.throws(
    () => assertExecutionVerificationConsistent(trace.executionRecords, true),
    (err) => isDsccError(err) && err.code === "E_INNER_EXIT_LOST",
  );
});

test("PR-3.B：codex.rollout.v2 一等 CommandExecution、数组 custom_tool_call_output 与非零退出向上传播（防重复计数与免误报）", () => {
  const rolloutJsonl = toJsonl([
    { type: "session_meta", payload: { id: "codex-pr3-rollout", cwd: "/repo/dscc" } },
    { type: "event_msg", payload: { type: "user_message", message: "核查嵌套命令退出码传播。" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: [{ type: "output_text", text: "我将运行多条子命令检查。" }],
      },
    },
    // 与 response_item 重复的 item_completed(AgentMessage) 应按配额抵消，不双重计数
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "AgentMessage",
          id: "msg-dup",
          content: [{ type: "Text", text: "我将运行多条子命令检查。" }],
        },
      },
    },
    // 场景 1：真实 L80..L86 形态 —— 外层 exec completed + 2 条原生 CommandExecution (exit 0 & exit 1) + 数组 output
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_exec_1",
        name: "exec",
        input: "await Promise.allSettled([cmd1, cmd2])",
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "exec-child-0",
          process_id: "1001",
          command: ["/bin/zsh", "-lc", "echo ok"],
          status: "completed",
          exit_code: 0,
          aggregated_output: "ok\n",
        },
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "exec-child-1",
          process_id: "1002",
          command: ["/bin/zsh", "-lc", "npm test"],
          status: "failed",
          exit_code: 1,
          aggregated_output: "FAIL test/core.test.ts\n",
        },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_exec_1",
        output: [
          { type: "input_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
          {
            type: "input_text",
            text: JSON.stringify([
              { status: "fulfilled", value: { chunk_id: "a1", exit_code: 0, output: "ok" } },
              { status: "fulfilled", value: { chunk_id: "a2", exit_code: 1, output: "FAIL" } },
            ]),
          },
        ],
      },
    },
    // 场景 2：无原生 CommandExecution，仅通过 Promise.allSettled 数组暴露内层 exit_code=2
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_exec_2",
        name: "exec",
        input: "await Promise.allSettled([cmd3])",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_exec_2",
        output: [
          { type: "input_text", text: "Script completed\nOutput:\n" },
          {
            type: "input_text",
            text: JSON.stringify([
              { status: "fulfilled", value: { chunk_id: "b1", exit_code: 2, output: "syntax err" } },
            ]),
          },
        ],
      },
    },
    // 场景 3：无任何退出码的 Script completed → executionStatus 必须为 unknown，不得猜成 passed
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_exec_unknown",
        name: "exec",
        input: "console.log('hi')",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_exec_unknown",
        output: [{ type: "input_text", text: "Script completed\nOutput:\nhi" }],
      },
    },
    // 场景 4：read_file 返回源码内含 "exit code: 1" / "exit_code: 2"，绝不误报 error
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "call_read_1",
        name: "read_file",
        arguments: JSON.stringify({ file_path: "src/demo.ts" }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_read_1",
        output: "const msg = 'Command exited with code 1'; // exit_code: 2",
      },
    },
    // 场景 5：未配对 custom_tool_call_output 含 exit_code=127 不再硬编码 hasError=false
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_orphan_err",
        output: [{ type: "input_text", text: JSON.stringify({ exit_code: 127, output: "not found" }) }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "已记录全部命令结果。" }],
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(rolloutJsonl, "codex", "/tmp/rollout-pr3.jsonl");
  const trace = buildSessionExtractionTrace(parsed);

  // item_completed(AgentMessage) 精确抵消：应仅有 2 条 assistant_message（commentary + final_answer）
  const assistants = trace.canonicalItems.filter((i) => i.kind === "assistant_message");
  assert.equal(assistants.length, 2);

  // 唯一执行记录数：call_exec_1(2条原生,不重复计数组) + call_exec_2(1条数组) + call_orphan_err(1条) = 4
  assert.equal(trace.executionRecords.length, 4);
  assert.equal(trace.executionStats.nonzeroExitCount, 3);

  const stepsById = new Map(
    trace.canonicalItems
      .filter((i) => i.kind === "tool_step")
      .map((s) => [s.toolCallId, s]),
  );

  // 场景 1：外层 exec 强制传播 hasError=true，L2 展示 ERROR 与 2 条 Child Executions
  const step1 = stepsById.get("call_exec_1")!;
  assert.equal(step1.hasError, true);
  assert.equal(step1.exitCode, 1);
  assert.equal(step1.childExecutions?.length, 2);
  const step1L2 = trace.condensed.level2Items.find((l2) => l2.sourceItemId === step1.id)!;
  assert.ok(step1L2.content.includes("- Status: ERROR"));
  assert.ok(step1L2.content.includes("## Child Executions (2)"));
  assert.ok(step1L2.content.includes("exit_code=1"));

  // 场景 2：Promise.allSettled fulfilled 但内层 exit_code=2 → hasError=true
  const step2 = stepsById.get("call_exec_2")!;
  assert.equal(step2.hasError, true);
  assert.equal(step2.exitCode, 2);

  // 场景 3：无退出码 → executionStatus="unknown"
  const stepUnknown = stepsById.get("call_exec_unknown")!;
  assert.equal(stepUnknown.executionStatus, "unknown");

  // 场景 4：read_file 文本包含 exit code 字样绝不误报
  const stepRead = stepsById.get("call_read_1")!;
  assert.equal(stepRead.hasError, false);

  // 场景 5：未配对输出含非零退出码正确标记 hasError=true
  const stepOrphan = stepsById.get("call_orphan_err")!;
  assert.equal(stepOrphan.hasError, true);
  assert.equal(stepOrphan.exitCode, 127);

  // 显式声明预期非零退出码（如 grep 无匹配 expectedExitCodes:[0,1]）保留原始 exitCode=1 且允许通过验证
  const grepAllowedEval = evaluateExecutionVerification([
    {
      ...trace.executionRecords[1]!,
      exitCode: 1,
      expectedExitCodes: [0, 1],
    },
  ]);
  assert.equal(grepAllowedEval.passed, true);
  assert.deepEqual(grepAllowedEval.expectedNonzeroExecutionIds, ["exec-child-1"]);
});
