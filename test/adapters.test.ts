import assert from "node:assert/strict";
import test from "node:test";
import {
  detectHarnessFromJsonl,
  parseTranscriptWithAdapter,
} from "../src/adapters/detect-harness.ts";

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("Claude Code 适配器：AskUserQuestion(含自由备注) / ExitPlanMode(拒绝+追改) / 工具拒绝 / sidechain 隔离", () => {
  const jsonl = toJsonl([
    {
      type: "user",
      uuid: "u-side",
      isSidechain: true,
      timestamp: "2026-12-01T10:00:00Z",
      message: { role: "user", content: "subagent prompt" },
    },
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-claude-1",
      cwd: "/repo/demo",
      gitBranch: "main",
      isSidechain: false,
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T10:00:01Z",
      message: { role: "user", content: "帮我设计数据库迁移方案。" },
    },
    {
      type: "assistant",
      uuid: "a1-text",
      timestamp: "2026-12-01T10:00:02Z",
      message: {
        id: "msg_1",
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "我先给出两个迁移路线的对比分析，再向你确认选型。" }],
      },
    },
    {
      type: "assistant",
      uuid: "a1-ask",
      timestamp: "2026-12-01T10:00:03Z",
      message: {
        id: "msg_1",
        content: [
          {
            type: "tool_use",
            id: "tu_ask_1",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  header: "迁移策略",
                  question: "是否允许短暂停机？",
                  multiSelect: false,
                  options: [
                    { label: "允许 5 分钟停机", description: "直接执行单步 ALTER" },
                    { label: "必须零停机", description: "采用双写 + 影子表切换" },
                  ],
                },
              ],
            },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "u1-ask-res",
      timestamp: "2026-12-01T10:01:00Z",
      toolUseResult: {
        answers: { "是否允许短暂停机？": "必须零停机" },
        annotations: { "是否允许短暂停机？": { notes: "同时保留 7 天回滚窗口" } },
      },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_ask_1", content: "The user answered..." }],
      },
    },
    {
      type: "assistant",
      uuid: "a2-plan",
      timestamp: "2026-12-01T10:01:10Z",
      message: {
        id: "msg_2",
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
      uuid: "u2-plan-rej",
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
      uuid: "u3-followup",
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-01T10:01:30Z",
      message: { role: "user", content: "不要删旧列，改成双写后延迟清理。" },
    },
    {
      type: "assistant",
      uuid: "a3-bash",
      timestamp: "2026-12-01T10:01:35Z",
      message: {
        id: "msg_3",
        content: [{ type: "tool_use", id: "tu_bash_1", name: "Bash", input: { command: "rm -rf /tmp/x" } }],
      },
    },
    {
      type: "user",
      uuid: "u3-bash-rej",
      timestamp: "2026-12-01T10:01:40Z",
      toolDenialKind: "user-rejected",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_bash_1",
            content: "The user doesn't want to proceed with this tool use.",
          },
        ],
      },
    },
  ]);

  assert.equal(detectHarnessFromJsonl(jsonl), "claude");
  const parsed = parseTranscriptWithAdapter(jsonl, "auto", "/Users/u/.claude/projects/p/s.jsonl");
  assert.equal(parsed.harness, "claude");
  assert.equal(parsed.sessionId, "sess-claude-1");

  const decision = parsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(decision && decision.kind === "structured_user_decision");
  assert.equal(decision.resolutionState, "answered");
  assert.deepEqual(decision.questions[0]?.selectedOptionLabels, ["必须零停机"]);
  assert.equal(decision.questions[0]?.freeTextNote, "同时保留 7 天回滚窗口");

  // 跨行识别 AskUserQuestion 前的文本属于 pre_decision_context
  const preDecisionAsst = parsed.draftItems.find((d) => d.kind === "assistant_message");
  assert.ok(preDecisionAsst && preDecisionAsst.kind === "assistant_message");
  assert.equal(preDecisionAsst.precedesDecisionTool, true);

  const planRejected = parsed.draftItems.find(
    (d) => d.kind === "plan_lifecycle_event" && d.stage === "rejected",
  );
  const planFollowup = parsed.draftItems.find(
    (d) => d.kind === "plan_lifecycle_event" && d.stage === "rejected_followup",
  );
  assert.ok(planRejected);
  assert.ok(planFollowup && planFollowup.kind === "plan_lifecycle_event");
  assert.equal(planFollowup.followupInstructionText, "不要删旧列，改成双写后延迟清理。");

  const toolRejection = parsed.draftItems.find((d) => d.kind === "tool_rejection_event");
  assert.ok(toolRejection && toolRejection.kind === "tool_rejection_event");
  assert.equal(toolRejection.toolName, "Bash");
});

test("Codex 适配器：event_msg 优先去重 + 原生 phase + request_user_input(含 user_note) + 结构缺口", () => {
  const jsonl = toJsonl([
    {
      timestamp: "2026-12-01T11:00:00Z",
      type: "session_meta",
      payload: { id: "codex-1", cwd: "/repo/a", git: { branch: "feat/x" } },
    },
    {
      timestamp: "2026-12-01T11:00:01Z",
      type: "event_msg",
      payload: { type: "user_message", message: "请检查状态机死锁。" },
    },
    {
      timestamp: "2026-12-01T11:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "请检查状态机死锁。" }],
      },
    },
    {
      timestamp: "2026-12-01T11:00:02Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: [{ type: "output_text", text: "我先搜一下状态机转换表。" }],
      },
    },
    {
      timestamp: "2026-12-01T11:00:03Z",
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "call_rui_1",
        name: "request_user_input",
        arguments: JSON.stringify({
          questions: [
            {
              id: "q_timeout",
              question: "超时的默认处置方式？",
              options: [
                { label: "自动重试", description: "最多 3 次" },
                { label: "直接失败", description: "快速暴露" },
              ],
            },
          ],
        }),
      },
    },
    {
      timestamp: "2026-12-01T11:00:10Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_rui_1",
        output: JSON.stringify({
          answers: {
            q_timeout: { answers: ["直接失败", "user_note: 同时打印详细堆栈"] },
          },
        }),
      },
    },
    {
      timestamp: "2026-12-01T11:00:20Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "已定位死锁根因并按你的要求采用快速失败策略。" }],
      },
    },
  ]);

  assert.equal(detectHarnessFromJsonl(jsonl), "codex");
  const parsed = parseTranscriptWithAdapter(jsonl, "auto", "/Users/u/.codex/sessions/r.jsonl");
  assert.equal(parsed.harness, "codex");
  assert.equal(parsed.knownStructuralGaps.length, 2);

  const userPrompts = parsed.draftItems.filter((d) => d.kind === "user_prompt");
  assert.equal(userPrompts.length, 1);

  const dupLine = parsed.rawLines.find((r) => r.disposition === "removed_duplicate_envelope");
  assert.ok(dupLine);

  const decision = parsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(decision && decision.kind === "structured_user_decision");
  assert.deepEqual(decision.questions[0]?.selectedOptionLabels, ["直接失败"]);
  assert.equal(decision.questions[0]?.freeTextNote, "同时打印详细堆栈");

  const assts = parsed.draftItems.filter((d) => d.kind === "assistant_message");
  assert.equal(assts.length, 2);
  assert.equal(assts[0]?.kind === "assistant_message" && assts[0].nativePhase, "commentary");
  assert.equal(assts[1]?.kind === "assistant_message" && assts[1].nativePhase, "final_answer");
});

test("Antigravity 适配器：解包 <USER_REQUEST>、拆分 Kanban preamble、聚合 ask_question + GENERIC 回答", () => {
  const jsonl = toJsonl([
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-09T12:00:00Z",
      content:
        "<USER_REQUEST>\n# Kanban Task Workspace\n任务 ID：e0549；工作区：`/repo/e0549`\n\n# Task\n构建可视化工具\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-xhigh",
      created_at: "2026-12-09T12:00:05Z",
      thinking: "Need to ask the user two clarifying questions.",
      content: "## 方案分析\n\n这里有详细分析供你拍板。",
      tool_calls: [
        {
          name: "ask_question",
          args: {
            questions: [
              {
                question: "路线选择？",
                is_multi_select: false,
                options: ["(Recommended) 路线 1", "路线 2"],
              },
              {
                question: "封装形式？",
                is_multi_select: false,
                options: ["git npm 包", "单仓脚本"],
              },
            ],
          },
        },
      ],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-09T12:01:00Z",
      content:
        "Created At: 2026-12-09T20:00:05+08:00\nCompleted At: 2026-12-09T20:01:00+08:00\nA1: 路线 1\nA2: 用独立 git npm 包，先放 packages/ 下",
    },
  ]);

  assert.equal(detectHarnessFromJsonl(jsonl), "antigravity");
  const parsed = parseTranscriptWithAdapter(
    jsonl,
    "auto",
    "/Users/u/.gemini/antigravity-cli/brain/433142c6-2ea8-4ce3-bbe2-a8d32e8c0e59/.system_generated/logs/transcript_full.jsonl",
  );
  assert.equal(parsed.harness, "antigravity");
  assert.equal(parsed.cwd, "/repo/e0549");

  const up = parsed.draftItems.find((d) => d.kind === "user_prompt");
  assert.ok(up && up.kind === "user_prompt");
  assert.equal(up.text, "构建可视化工具");

  const decision = parsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(decision && decision.kind === "structured_user_decision");
  assert.equal(decision.decisionToolName, "ask_question");
  assert.deepEqual(decision.questions[0]?.selectedOptionLabels, ["(Recommended) 路线 1"]);
  assert.equal(decision.questions[1]?.freeTextNote, "用独立 git npm 包，先放 packages/ 下");
});

test("Kimi Code 与 OMP 适配器：自动识别、去重、非 main/synthetic 过滤与工具配对", () => {
  const kimiJsonl = toJsonl([
    { type: "metadata", protocol_version: "1.5", created_at: 1796445899083 },
    {
      type: "profile.bind",
      agentId: "main",
      modelAlias: "kimi-code/k3.1-pro",
      environmentDisclosure: { cwd: "/repo/kimi" },
    },
    { type: "turn.prompt", agentId: "main", input: [{ type: "text", text: "请审核这份补丁。" }] },
    {
      type: "context.append_message",
      agentId: "main",
      message: { role: "user", content: [{ type: "text", text: "请审核这份补丁。" }] },
    },
    {
      type: "context.append_message",
      agentId: "subagent-1",
      message: { role: "user", content: [{ type: "text", text: "subagent noise" }] },
    },
    {
      type: "context.append_loop_event",
      agentId: "main",
      event: {
        type: "content.part",
        stepUuid: "s1",
        part: { type: "think", think: "先读取补丁文件。" },
      },
    },
    {
      type: "context.append_loop_event",
      agentId: "main",
      event: {
        type: "tool.call",
        stepUuid: "s1",
        toolCallId: "tc_1",
        name: "Read",
        args: { path: "/repo/kimi/a.ts" },
      },
    },
    {
      type: "context.append_loop_event",
      agentId: "main",
      event: {
        type: "tool.result",
        toolCallId: "tc_1",
        result: { output: "export const a = 1;" },
      },
    },
    {
      type: "context.append_loop_event",
      agentId: "main",
      event: {
        type: "content.part",
        stepUuid: "s2",
        part: { type: "text", text: "审核完成，未发现阻断问题。" },
      },
    },
  ]);

  assert.equal(detectHarnessFromJsonl(kimiJsonl), "kimi");
  const kimiParsed = parseTranscriptWithAdapter(kimiJsonl, "auto", "/x/session_abc/agents/main/wire.jsonl");
  assert.equal(kimiParsed.draftItems.filter((d) => d.kind === "user_prompt").length, 1);
  assert.equal(kimiParsed.draftItems.filter((d) => d.kind === "tool_step").length, 1);
  const kimiStep = kimiParsed.draftItems.find((d) => d.kind === "tool_step");
  assert.ok(kimiStep && kimiStep.kind === "tool_step");
  assert.equal(kimiStep.outputText, "export const a = 1;");

  const ompJsonl = toJsonl([
    { type: "session", version: 3, id: "omp-1", cwd: "/repo/omp", timestamp: "2026-11-10T18:44:51Z" },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-11-10T18:45:00Z",
      message: { role: "user", synthetic: true, content: [{ type: "text", text: "synthetic ping" }] },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: "2026-11-10T18:45:01Z",
      message: { role: "user", content: [{ type: "text", text: "跑一下单元测试。" }] },
    },
    {
      type: "message",
      id: "m3",
      parentId: "m2",
      timestamp: "2026-11-10T18:45:02Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "准备运行测试" },
          { type: "text", text: "我先运行测试命令。" },
          { type: "toolCall", id: "omp_tc_1", name: "bash", arguments: { command: "npm test" } },
        ],
      },
    },
    {
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: "2026-11-10T18:45:05Z",
      message: {
        role: "toolResult",
        toolCallId: "omp_tc_1",
        toolName: "bash",
        content: [{ type: "text", text: "10 passed" }],
      },
    },
    {
      type: "message",
      id: "m5",
      parentId: "m4",
      timestamp: "2026-11-10T18:45:06Z",
      message: { role: "assistant", content: [{ type: "text", text: "全部 10 项测试通过。" }] },
    },
  ]);

  assert.equal(detectHarnessFromJsonl(ompJsonl), "omp");
  const ompParsed = parseTranscriptWithAdapter(ompJsonl, "auto", "/Users/u/.pi/agent/sessions/s.jsonl");
  assert.equal(ompParsed.draftItems.filter((d) => d.kind === "user_prompt").length, 1);
  const ompTool = ompParsed.draftItems.find((d) => d.kind === "tool_step");
  assert.ok(ompTool && ompTool.kind === "tool_step");
  assert.equal(ompTool.outputText, "10 passed");
});
