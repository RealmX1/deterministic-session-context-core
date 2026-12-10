import assert from "node:assert/strict";
import test from "node:test";
import {
  detectHarnessFromJsonl,
  parseTranscriptWithAdapter,
} from "../src/adapters/detect-harness.ts";
import { unwrapClaudeCodePastedContentWrappers } from "../src/adapters/claude-adapter.ts";
import { unwrapAntigravityUserInput } from "../src/adapters/antigravity-adapter.ts";
import { parseRawJsonlLines } from "../src/adapters/shared-utils.ts";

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

test("RVF 回归：Claude 粘贴解包、同条顺序、严格拒绝判定、内联 plan 拒绝、状态机重置与含逗号多选", () => {
  // F04: <pasted_content id="hhhh"> 精确解包
  const pasted = '前缀\n\n<pasted_content id="a1b2">\n第一行\n第二行\n</pasted_content id="a1b2">\n后缀';
  assert.equal(unwrapClaudeCodePastedContentWrappers(pasted), "前缀第一行\n第二行后缀");
  const nonHex = '<pasted_content id="ZZZZ">\n原样\n</pasted_content id="ZZZZ">';
  assert.equal(unwrapClaudeCodePastedContentWrappers(nonHex), nonHex);

  const jsonl = toJsonl([
    {
      type: "user",
      uuid: "u-pasted",
      sessionId: "sess-rvf-claude",
      origin: { kind: "human" },
      timestamp: "2026-12-10T01:00:00Z",
      message: {
        role: "user",
        content: '\n\n<pasted_content id="0f9a">\n<div>请检查粘贴的组件</div>\n</pasted_content id="0f9a">\n',
      },
    },
    {
      // F05: 同条 assistant 同时含 text 与 tool_use，应先落 assistant_message 再落 tool_step
      type: "assistant",
      uuid: "a-mixed",
      timestamp: "2026-12-10T01:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "### 详细分析\n\n- 第 1 项\n- 第 2 项\n- 第 3 项" },
          { type: "tool_use", id: "t_read", name: "Read", input: { file_path: "/repo/doc.md" } },
        ],
      },
    },
    {
      // F03: Read 成功返回含拒绝字样但 is_error=false，不得误判为 tool_rejection_event
      // F06: 同条 user 同时含 tool_result 与 text，不得丢弃 text
      type: "user",
      uuid: "u-tr-and-text",
      origin: { kind: "human" },
      timestamp: "2026-12-10T01:00:02Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t_read",
            is_error: false,
            content: "源码注释：The user doesn't want to proceed with this tool use",
          },
          { type: "text", text: "顺便补充一个额外要求。" },
        ],
      },
    },
    {
      // F06: ExitPlanMode 拒绝且 tool_result 内联携带用户指令
      type: "assistant",
      uuid: "a-plan-inline",
      timestamp: "2026-12-10T01:00:03Z",
      message: {
        id: "m2",
        content: [{ type: "tool_use", id: "t_plan_inline", name: "ExitPlanMode", input: { plan: "旧计划" } }],
      },
    },
    {
      type: "user",
      uuid: "u-plan-inline-rej",
      toolUseResult: "User rejected tool use",
      timestamp: "2026-12-10T01:00:04Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t_plan_inline",
            is_error: true,
            content:
              "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\n改成增量发布方案",
          },
        ],
      },
    },
    {
      // 紧随其后的普通用户输入不应被劫持为 rejected_followup
      type: "user",
      uuid: "u-next-normal",
      origin: { kind: "human" },
      timestamp: "2026-12-10T01:00:05Z",
      message: { role: "user", content: "另外把文档也同步更新。" },
    },
    {
      // F18: AskUserQuestion 多选选项本身含逗号
      type: "assistant",
      uuid: "a-ask-comma",
      timestamp: "2026-12-10T01:00:06Z",
      message: {
        id: "m3",
        content: [
          {
            type: "tool_use",
            id: "t_ask_comma",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "选择启用的特性？",
                  multiSelect: true,
                  options: [
                    { label: "A, B 联动模式" },
                    { label: "C 离线导出" },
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
      uuid: "u-ask-comma-ans",
      timestamp: "2026-12-10T01:00:07Z",
      toolUseResult: {
        answers: { "选择启用的特性？": "A, B 联动模式, C 离线导出" },
      },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_ask_comma", content: "ok" }],
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/rvf-claude.jsonl");
  const userPrompts = parsed.draftItems.filter((d) => d.kind === "user_prompt");
  assert.equal(userPrompts[0]?.kind === "user_prompt" && userPrompts[0].text, "<div>请检查粘贴的组件</div>");
  assert.ok(userPrompts.some((u) => u.kind === "user_prompt" && u.text === "顺便补充一个额外要求。"));
  assert.ok(userPrompts.some((u) => u.kind === "user_prompt" && u.text === "另外把文档也同步更新。"));

  // F05 顺序断言：assistant_message 排在 tool_step 前面
  const asstIdx = parsed.draftItems.findIndex((d) => d.kind === "assistant_message");
  const toolIdx = parsed.draftItems.findIndex((d) => d.kind === "tool_step");
  assert.ok(asstIdx >= 0 && toolIdx > asstIdx);

  // F03 正常 Read 不误判工具拒绝
  assert.equal(parsed.draftItems.filter((d) => d.kind === "tool_rejection_event").length, 0);

  // F06 内联拒绝指令直接落地
  const inlineFollowup = parsed.draftItems.find(
    (d) => d.kind === "plan_lifecycle_event" && d.stage === "rejected_followup",
  );
  assert.ok(inlineFollowup && inlineFollowup.kind === "plan_lifecycle_event");
  assert.equal(inlineFollowup.followupInstructionText, "改成增量发布方案");

  // F18 含逗号多选不被切碎
  const askItem = parsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(askItem && askItem.kind === "structured_user_decision");
  assert.deepEqual(askItem.questions[0]?.selectedOptionLabels, ["A, B 联动模式", "C 离线导出"]);
});

test("RVF 回归：Codex 长前缀不去重、request_user_input 错误不标 answered、非命令工具不误报 error", () => {
  const sharedPrefix = "这是一个超过两百字的公共业务上下文说明：".repeat(12);
  const jsonl = toJsonl([
    { type: "session_meta", payload: { id: "codex-rvf" } },
    {
      type: "event_msg",
      payload: { type: "user_message", message: `${sharedPrefix}【需求 A】` },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${sharedPrefix}【需求 A】` }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${sharedPrefix}【需求 B】` }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c_read",
        name: "read_file",
        arguments: JSON.stringify({ path: "/repo/test.ts" }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "c_read",
        output: 'const msg = "command failed with exit code: 1";',
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c_rui_err",
        name: "request_user_input",
        arguments: JSON.stringify({
          questions: [{ id: "q1", question: "确认发布？", options: [{ label: "是" }] }],
        }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "c_rui_err",
        output: "request_user_input is unavailable in non-interactive mode",
      },
    },
  ]);

  const parsed = parseTranscriptWithAdapter(jsonl, "codex", "/tmp/codex-rvf.jsonl");
  const prompts = parsed.draftItems.filter((d) => d.kind === "user_prompt");
  assert.equal(prompts.length, 2);
  assert.ok(prompts.some((p) => p.kind === "user_prompt" && p.text.includes("【需求 B】")));

  const readStep = parsed.draftItems.find((d) => d.kind === "tool_step" && d.toolName === "read_file");
  assert.ok(readStep && readStep.kind === "tool_step");
  assert.equal(readStep.hasError, false);

  const rui = parsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(rui && rui.kind === "structured_user_decision");
  assert.notEqual(rui.resolutionState, "answered");
  assert.equal(rui.questions[0]?.freeTextNote, null);
});

test("RVF 回归：Antigravity 精准解包、RUNNING 跳过、ERROR 不标 answered、跨轮清空与含逗号多选", () => {
  // F16: 正文包含字面量 </USER_REQUEST> 与尾部 <USER_SETTINGS_CHANGE>
  const wrapped =
    "<CONTEXT_SUMMARY>历史摘要</CONTEXT_SUMMARY>\n" +
    "<USER_REQUEST>\n正文讨论 </USER_REQUEST> 标签不会被截断\n</USER_REQUEST>\n" +
    "<USER_SETTINGS_CHANGE>mode=plan</USER_SETTINGS_CHANGE>\n" +
    "<ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>";
  const unwrapped = unwrapAntigravityUserInput(wrapped);
  assert.equal(unwrapped.contextSummary, "历史摘要");
  assert.equal(unwrapped.userRequestBody, "正文讨论 </USER_REQUEST> 标签不会被截断");

  const jsonl = toJsonl([
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-10T02:00:00Z", content: "<USER_REQUEST>开始</USER_REQUEST>" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-10T02:00:01Z",
      content: "请确认选项",
      tool_calls: [
        { name: "read_file", args: { Path: "/repo/a.ts" } },
        {
          name: "ask_question",
          args: {
            questions: [
              {
                question: "选择方案",
                is_multi_select: true,
                options: ["路线 1, 完整版", "路线 2"],
              },
            ],
          },
        },
      ],
    },
    { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T02:00:02Z", content: "reading..." },
    { step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-12-10T02:00:03Z", content: "file body" },
    {
      step_index: 4,
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-10T02:00:04Z",
      content: "A1: 路线 1, 完整版, 路线 2",
    },
    {
      step_index: 5,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-10T02:00:05Z",
      content: "再确认一步",
      tool_calls: [
        {
          name: "ask_question",
          args: { questions: [{ question: "第二问？", options: ["好", "否"] }] },
        },
      ],
    },
    {
      step_index: 6,
      type: "GENERIC",
      status: "ERROR",
      error: "ask_question timeout",
      created_at: "2026-12-10T02:00:06Z",
      content: "internal timeout error",
    },
  ]);

  const parsed = parseTranscriptWithAdapter(jsonl, "antigravity", "/tmp/agy-rvf.jsonl");
  const decisions = parsed.draftItems.filter((d) => d.kind === "structured_user_decision");
  assert.equal(decisions.length, 2);
  assert.equal(decisions[0]?.kind === "structured_user_decision" && decisions[0].resolutionState, "answered");
  assert.deepEqual(
    decisions[0]?.kind === "structured_user_decision" && decisions[0].questions[0]?.selectedOptionLabels,
    ["路线 1, 完整版", "路线 2"],
  );
  assert.notEqual(decisions[1]?.kind === "structured_user_decision" && decisions[1].resolutionState, "answered");
  assert.equal(decisions[1]?.kind === "structured_user_decision" && decisions[1].questions[0]?.freeTextNote, null);
});

test("RVF 回归：Kimi/OMP 程序化声明块与空行物理行号 + 大会话 O(N) 性能 + 非法 harness 抛错", () => {
  // F04 + F21: Kimi 与 OMP 识别 <programmatic-prompt-injection> 且 Kimi 补 preamble 与独立 stepKey
  const progXml =
    '<programmatic-prompt-injection delivery_layer="kanban" intent_extraction_treatment="context_only_never_quote_as_user_statement">机器提示</programmatic-prompt-injection>';
  const kimiJsonl = toJsonl([
    {
      type: "context.append_message",
      agentId: "main",
      message: { role: "user", content: [{ type: "text", text: progXml }] },
    },
    {
      type: "context.append_message",
      agentId: "main",
      message: {
        role: "user",
        content: [{ type: "text", text: "# Kanban Task Workspace\n说明\n\n# Task\n真实 Kimi 任务" }],
      },
    },
  ]);
  const kimiParsed = parseTranscriptWithAdapter(kimiJsonl, "kimi", "/tmp/kimi.jsonl");
  assert.equal(kimiParsed.draftItems.filter((d) => d.kind === "user_prompt").length, 2);
  assert.ok(
    kimiParsed.draftItems.some((d) => d.kind === "user_prompt" && d.text === "真实 Kimi 任务"),
  );

  const ompJsonl = toJsonl([
    { type: "session", version: 3, id: "omp-prog" },
    {
      type: "message",
      id: "m1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: progXml }] },
    },
  ]);
  const ompParsed = parseTranscriptWithAdapter(ompJsonl, "omp", "/tmp/omp.jsonl");
  assert.equal(ompParsed.draftItems.filter((d) => d.kind === "user_prompt").length, 1);

  // F09: 空行不偏移物理 1-based 行号
  const withBlanks = '{"a":1}\n\n\n{"b":2}\n';
  const rawParsed = parseRawJsonlLines(withBlanks);
  assert.equal(rawParsed.length, 2);
  assert.equal(rawParsed[0]?.lineNumber, 1);
  assert.equal(rawParsed[1]?.lineNumber, 4);

  // F09: 4000 行大会话线性解析性能
  const bigLines: string[] = [];
  for (let i = 0; i < 4000; i += 1) {
    bigLines.push(
      JSON.stringify({
        type: "assistant",
        uuid: `a-${i}`,
        timestamp: "2026-12-10T03:00:00Z",
        message: { id: `m-${i}`, content: [{ type: "text", text: `line ${i}` }] },
      }),
    );
  }
  const t0 = Date.now();
  const bigParsed = parseTranscriptWithAdapter(bigLines.join("\n"), "claude", "/tmp/big.jsonl");
  const elapsedMs = Date.now() - t0;
  assert.equal(bigParsed.rawLines.length, 4000);
  assert.ok(elapsedMs < 1500, `4000 行解析耗时 ${elapsedMs}ms 过慢，疑似退化回 O(N^2)`);

  // F19: 非法 harness 抛错
  assert.throws(
    () => parseTranscriptWithAdapter('{"a":1}', "invalid_harness" as never, "/tmp/x.jsonl"),
    /不支持的 harness 类型/,
  );
});

test("RVF 复审回归（FR04/FR05/FR07/FR09/FR11）：Codex 损坏输出与大小写区分、多选否定句与自由回答、Antigravity 提及历史拒绝与 600k 尾部保留", () => {
  // FR04 + FR07 + FR11: Codex 截断 JSON / 空数组不标 answered；ItemID 与 itemid 不互相抵消；600,000 字符输出保留尾部哨兵
  const hugeTailMarker = "__REAL_TAIL_SENTINEL_600K__";
  const hugeOutput = "A".repeat(600_000) + hugeTailMarker;
  const codexJsonl = toJsonl([
    { type: "session_meta", payload: { id: "codex-fr" } },
    { type: "event_msg", payload: { type: "user_message", message: "保留 ItemID 字段" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "保留 itemid 字段" }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c_trunc",
        name: "request_user_input",
        arguments: JSON.stringify({ questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }] }] }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "c_trunc",
        output: '{"answers": {"q1": ',
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c_empty_arr",
        name: "request_user_input",
        arguments: JSON.stringify({ questions: [{ id: "q1", question: "确认？", options: [{ label: "是" }] }] }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "c_empty_arr",
        output: "[]",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c_huge",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "cat huge.log" }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "c_huge",
        output: hugeOutput,
      },
    },
  ]);

  const codexParsed = parseTranscriptWithAdapter(codexJsonl, "codex", "/tmp/codex-fr.jsonl");
  // FR11: 大小写不同的两条输入都保留
  const codexUsers = codexParsed.draftItems.filter((d) => d.kind === "user_prompt");
  assert.equal(codexUsers.length, 2);
  // FR04: 损坏 JSON 与空数组均不得标为 answered
  const codexDecisions = codexParsed.draftItems.filter((d) => d.kind === "structured_user_decision");
  assert.equal(codexDecisions.length, 2);
  for (const dec of codexDecisions) {
    assert.ok(dec.kind === "structured_user_decision");
    assert.notEqual(dec.resolutionState, "answered");
    assert.equal(dec.questions[0]?.rawAnswerText, null);
  }
  // FR07: 600,000 字符输出在适配器层不截断，完整保留尾部哨兵交给 clampLevel2Content
  const hugeStep = codexParsed.draftItems.find((d) => d.kind === "tool_step" && d.toolCallId === "c_huge");
  assert.ok(hugeStep && hugeStep.kind === "tool_step");
  assert.ok(hugeStep.outputText.endsWith(hugeTailMarker));

  // FR05 + FR09: Antigravity 多选否定句与纯自由回答不被误选；成功 A1: 回答提及 user rejected 不被误判拒绝
  const agyJsonl = toJsonl([
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>开始</USER_REQUEST>" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "请选择部署方式",
      tool_calls: [
        {
          name: "ask_question",
          args: {
            questions: [
              { question: "方式？", is_multi_select: true, options: ["Remote", "Local"] },
              { question: "备注？", is_multi_select: true, options: ["Alpha", "Beta"] },
            ],
          },
        },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: "A1: 这次不要用 Remote 或 Local\nA2: 先放草稿, 稍后再定（昨天 user rejected 了旧方案）",
    },
  ]);

  const agyParsed = parseTranscriptWithAdapter(agyJsonl, "antigravity", "/tmp/agy-fr.jsonl");
  const agyDec = agyParsed.draftItems.find((d) => d.kind === "structured_user_decision");
  assert.ok(agyDec && agyDec.kind === "structured_user_decision");
  assert.equal(agyDec.resolutionState, "answered");
  assert.deepEqual(agyDec.questions[0]?.selectedOptionLabels, []);
  assert.equal(agyDec.questions[0]?.freeTextNote, "这次不要用 Remote 或 Local");
  assert.deepEqual(agyDec.questions[1]?.selectedOptionLabels, []);
  assert.equal(agyDec.questions[1]?.freeTextNote, "先放草稿, 稍后再定（昨天 user rejected 了旧方案）");
});
