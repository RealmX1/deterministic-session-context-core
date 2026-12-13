import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  extractAntigravitySessionIdFromPath,
  parseAntigravityTranscript,
} from "../src/adapters/antigravity-adapter.ts";
import {
  assertDenialAttributionValid,
  assertNoDuplicateStepCounting,
  fuseAntigravitySources,
} from "../src/adapters/antigravity-fusion.ts";
import {
  detectDialectFromJsonl,
  parseTranscriptWithAdapter,
} from "../src/adapters/detect-harness.ts";
import { materializeProgressiveContextBundle } from "../src/bundle/progressive-context-bundle.ts";
import {
  discoverLocalHarnessSessions,
  resolveAntigravityNativeTranscriptPath,
} from "../src/cli/index.ts";
import { isDsccError } from "../src/core/errors.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("PR-2.A：AGY native 路径正则兼容 antigravity-brain/<uuid> 与精准 resolver 防路径穿越", () => {
  const uuid = "085bfd9b-7201-4b1b-98c3-fdc369dd8254";
  assert.equal(
    extractAntigravitySessionIdFromPath(
      `/Users/alice/.gemini/antigravity-cli/brain/${uuid}/.system_generated/logs/transcript_full.jsonl`,
    ),
    uuid,
  );
  assert.equal(
    extractAntigravitySessionIdFromPath(
      `/archive/N/antigravity-brain/${uuid}/.system_generated/logs/transcript_full.jsonl`,
    ),
    uuid,
  );
  assert.equal(
    extractAntigravitySessionIdFromPath(
      `C:\\archive\\antigravity-brain\\${uuid}\\.system_generated\\logs\\transcript.jsonl`,
    ),
    uuid,
  );

  // 路径携带 /antigravity-brain/<uuid>/ 时原生适配器直接恢复 sessionId
  const nativeJsonl = toJsonl([
    {
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-10T01:00:00Z",
      content: "<USER_REQUEST>\n检查路径恢复。\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-10T01:00:01Z",
      content: "已完成检查。",
      tool_calls: [],
    },
  ]);
  const parsed = parseAntigravityTranscript(
    nativeJsonl,
    `/archive/N/antigravity-brain/${uuid}/.system_generated/logs/transcript_full.jsonl`,
  );
  assert.equal(parsed.sessionId, uuid);
  assert.equal(parsed.dialect, "antigravity.native.v1");

  // Node 侧精准定位 resolver + extraAntigravityBrainDirs 发现
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-agy-"));
  try {
    const brainRoot = path.join(tmpDir, "antigravity-brain");
    const logsDir = path.join(brainRoot, uuid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    fs.writeFileSync(fullPath, nativeJsonl, "utf8");

    const uuidFallback = "11112222-3333-4444-5555-666677778888";
    const fbLogsDir = path.join(brainRoot, uuidFallback, ".system_generated", "logs");
    fs.mkdirSync(fbLogsDir, { recursive: true });
    const compactPath = path.join(fbLogsDir, "transcript.jsonl");
    fs.writeFileSync(compactPath, nativeJsonl, "utf8");

    assert.equal(resolveAntigravityNativeTranscriptPath(uuid, [brainRoot]), fullPath);
    assert.equal(resolveAntigravityNativeTranscriptPath(uuidFallback, [brainRoot]), compactPath);
    // 防路径穿越
    assert.equal(resolveAntigravityNativeTranscriptPath("../etc/passwd", [brainRoot]), null);
    assert.equal(resolveAntigravityNativeTranscriptPath(`${uuid}/../../x`, [brainRoot]), null);

    const discovered = discoverLocalHarnessSessions({
      homeDir: path.join(tmpDir, "empty-home"),
      extraAntigravityBrainDirs: [brainRoot],
      limitPerHarness: 10,
    });
    const agyIds = discovered.filter((d) => d.harness === "antigravity").map((d) => d.sessionIdHint);
    assert.ok(agyIds.includes(uuid));
    assert.ok(agyIds.includes(uuidFallback));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-2.B：antigravity.stream-json.v1 step_update 状态机去重、乱序终态优先、增量 delta 与冲突隔离", () => {
  const convId = "8c9e06c6-8a17-4b83-ac55-7c773c16428d";
  const stdoutJsonl = toJsonl([
    {
      event: "init",
      conversation_id: convId,
      init: { model: "gemini-4-neon-xhigh", cwd: "/repo/dscc", tools: ["read_file", "run_command"] },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 0,
        state: "DONE",
        step_type: "user_input",
        text: "请核查模块状态。",
      },
    },
    // Step 2: 重复 ACTIVE + 重复 DONE + 迟到 ACTIVE → 必须去重为 1 步、终态仍 DONE、保留全部 5 条行号
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/core/schema.ts" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/core/schema.ts" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/core/schema.ts" }, output: "20 lines" },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/core/schema.ts" }, output: "20 lines" },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/core/schema.ts" } },
      },
    },
    // Step 3: text_delta 增量拼接
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "核查",
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "完成。",
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: "DONE",
        step_type: "agent_response",
      },
    },
    // Step 4: 未闭合 ACTIVE 工具调用 → incomplete 且 hasError=true
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 4,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
      },
    },
    {
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: "核查完成。",
      },
    },
  ]);

  assert.equal(detectDialectFromJsonl(stdoutJsonl), "antigravity.stream-json.v1");
  const parsed = parseTranscriptWithAdapter(
    stdoutJsonl,
    "auto",
    "/Users/alice/.gemini/antigravity-cli/brain/433142c6-2ea8-4ce3-bbe2-a8d32e8c0e59/scratch/rvf-round-1/seats/agy/invocation-1.stdout",
  );
  assert.equal(parsed.harness, "antigravity");
  assert.equal(parsed.dialect, "antigravity.stream-json.v1");
  assert.equal(parsed.sessionId, convId);
  assert.equal(parsed.unresolvedSourceConflicts?.length ?? 0, 0);
  assert.equal(parsed.cwd, "/repo/dscc");

  const toolSteps = parsed.draftItems.filter((i) => i.kind === "tool_step");
  assert.equal(toolSteps.length, 2);
  // Step 2 去重且保留全部 5 条行号、终态 DONE 不被迟到 ACTIVE 覆写
  assert.equal(toolSteps[0]!.toolName, "read_file");
  assert.equal(toolSteps[0]!.hasError, false);
  assert.equal(toolSteps[0]!.rawLineNumbers.length, 5);
  // Step 4 未闭合 ACTIVE 不默认为成功
  assert.equal(toolSteps[1]!.toolName, "run_command");
  assert.equal(toolSteps[1]!.hasError, true);
  assert.ok(parsed.diagnostics?.some((d) => d.code === "incomplete_step"));

  const assistants = parsed.draftItems.filter((i) => i.kind === "assistant_message");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0]!.text, "核查完成。");

  // 不兼容终态 (DONE + ERROR) 与不兼容工具重用必须产出显式冲突
  const conflictStdout = toJsonl([
    { event: "init", conversation_id: convId, init: { model: "m" } },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 9,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "a.ts" }, output: "ok" },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 9,
        state: "ERROR",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "a.ts" }, error: "boom" },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 9,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" }, output: "hi" },
      },
    },
  ]);
  const parsedConflict = parseAntigravityTranscript(conflictStdout, "/tmp/conflict.stdout");
  assert.ok(
    parsedConflict.unresolvedSourceConflicts?.some((c) => c.kind === "incompatible_step_terminals"),
  );
  assert.ok(parsedConflict.unresolvedSourceConflicts?.some((c) => c.kind === "step_key_reuse"));
});

test("PR-2.C：双源融合覆盖四类状态矩阵（DONE/DONE, ERROR/ERROR, DONE/RUNNING, DONE/CANCELED）并阻断未解决冲突发布", () => {
  const uuid = "085bfd9b-7201-4b1b-98c3-fdc369dd8254";
  const stdoutJsonl = toJsonl([
    { event: "init", conversation_id: uuid, init: { model: "gemini-4", cwd: "/repo" } },
    // step 10: ACTIVE, ACTIVE, DONE, DONE (4 refs)
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 10, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" } } },
    },
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 10, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" } } },
    },
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 10, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" }, output: "ok" } },
    },
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 10, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" }, output: "ok" } },
    },
    // step 11: ERROR/ERROR
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 11, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "false" }, error: "exit 1" } },
    },
    // step 12: stdout DONE vs native RUNNING
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 12, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "git status" }, output: "clean" } },
    },
    // step 13: stdout DONE vs native CANCELED (D3 实证案例)
    {
      event: "step_update",
      step_update: { conversation_id: uuid, step_index: 13, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "git diff" }, output: "" } },
    },
    { event: "result", result: { conversation_id: uuid, status: "SUCCESS", response: "done" } },
  ]);

  const nativeJsonl = toJsonl([
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n检查双源对齐\n</USER_REQUEST>" },
    {
      step_index: 9,
      type: "PLANNER_RESPONSE",
      content: "开始检查。",
      tool_calls: [
        { name: "read_file", args: { Path: "a.ts" } },
        { name: "run_command", args: { CommandLine: "false" } },
        { name: "run_command", args: { CommandLine: "git status" } },
        { name: "run_command", args: { CommandLine: "git diff" } },
      ],
    },
    { step_index: 10, type: "GENERIC", status: "DONE", content: "ok" },
    { step_index: 11, type: "GENERIC", status: "ERROR", error: "exit 1" },
    { step_index: 12, type: "GENERIC", status: "RUNNING", content: "still running" },
    { step_index: 13, type: "GENERIC", status: "CANCELED", content: "canceled" },
  ]);

  const fused = fuseAntigravitySources({
    nativeJsonl,
    nativeSourceFile: `/archive/antigravity-brain/${uuid}/.system_generated/logs/transcript_full.jsonl`,
    stdoutJsonl,
    stdoutSourceFile: "/archive/seats/agy/invocation-1.stdout",
  });

  assert.equal(fused.logicalToolSteps.length, 4);
  assert.doesNotThrow(() => assertNoDuplicateStepCounting(fused.logicalToolSteps.length, 4));
  assert.throws(
    () => assertNoDuplicateStepCounting(7, 4),
    (err) => isDsccError(err) && err.code === "E_STEP_DUPLICATED",
  );

  // step 10：4 条 stdout + 1 条 native = 5 条 sourceRefs，无冲突
  const step10 = fused.logicalToolSteps.find((s) => s.stepIndex === 10)!;
  assert.equal(step10.sourceRefs.length, 5);
  assert.equal(step10.stdoutState, "DONE");
  assert.equal(step10.nativeState, "DONE");
  assert.equal(step10.hasConflict, false);

  // 4 类状态矩阵计数精确
  assert.equal(fused.stepCountByStatePair["DONE/DONE"], 1);
  assert.equal(fused.stepCountByStatePair["ERROR/ERROR"], 1);
  assert.equal(fused.stepCountByStatePair["DONE/RUNNING"], 1);
  assert.equal(fused.stepCountByStatePair["DONE/CANCELED"], 1);

  // 必须保留 2 项未解决双源终态冲突，且阻止默认发布（exit 5）
  assert.equal(fused.unresolvedSourceConflicts.length, 2);
  const trace = buildSessionExtractionTrace(fused.parsedOutput);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-conflict-"));
  try {
    assert.throws(
      () => materializeProgressiveContextBundle(trace, path.join(tmpDir, "out")),
      (err) => isDsccError(err) && err.code === "E_UNRESOLVED_SOURCE_CONFLICT" && err.exitCode === 5,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-2.C：D1-D5 样式 headless auto-denial + resume 恢复归因（0 人类 veto，精准 config_allowlist）", () => {
  const convId = "085bfd9b-7201-4b1b-98c3-fdc369dd8254";
  const inv1Stdout = toJsonl([
    { event: "init", conversation_id: convId, init: { model: "gemini-4", cwd: "/repo" } },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 36,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "git grep -n ingressBaseUrl src/" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 36,
        state: "ERROR",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "git grep -n ingressBaseUrl src/" }, error: "auto-denied" },
      },
    },
    {
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", command: "git grep -n ingressBaseUrl src/" }],
      },
    },
  ]);

  const inv2ResumeStdout = toJsonl([
    { event: "init", conversation_id: convId, init: { model: "gemini-4", cwd: "/repo" } },
    {
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: "## 审查结论\n\n已绕开受限命令完成静态代码核查并交付报告。",
      },
    },
  ]);

  const fused = fuseAntigravitySources({
    invocationId: "invocation-1",
    stdoutJsonl: inv1Stdout,
    stderrText: "Permission check failed: headless auto-denied command `git grep`",
    meta: { invocationId: "invocation-1", exitCode: 0, status: "interrupted", headless: true },
    settings: {
      headless: true,
      allowedCommands: ["git status", "git diff", "git log"],
      verificationMode: "static_only",
    },
    resumeInvocations: [
      {
        invocationId: "invocation-2",
        stdoutJsonl: inv2ResumeStdout,
        meta: { invocationId: "invocation-2", exitCode: 0, status: "delivered" },
      },
    ],
  });

  assert.equal(fused.capabilityManifest.verificationMode, "static_only");
  assert.equal(fused.capabilityManifest.testExecutionAvailable, false);
  assert.ok(fused.capabilityManifest.configDigest?.startsWith("sha256:"));
  assert.equal(fused.humanToolRejectionCount, 0);
  assert.equal(fused.capabilityDenials.length, 1);

  const denial = fused.capabilityDenials[0]!;
  assert.equal(denial.cause, "config_allowlist");
  assert.equal(denial.headless, true);
  assert.equal(denial.recovered, true);
  assert.equal(denial.recoveryInvocationId, "invocation-2");
  assert.doesNotThrow(() => assertDenialAttributionValid(denial));

  // 故障注入：将 headless 拒绝错标为 user_reject 必抛 E_DENIAL_MISATTRIBUTED
  assert.throws(
    () =>
      assertDenialAttributionValid({
        cause: "user_reject",
        headless: true,
        hasRealHumanInteraction: false,
      }),
    (err) => isDsccError(err) && err.code === "E_DENIAL_MISATTRIBUTED",
  );
});
