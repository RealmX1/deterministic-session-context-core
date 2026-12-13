/**
 * 审计规格 §8：F01–F10 确定性失败挑战夹具套件（零外部宿主机依赖）。
 * 每项夹具同时覆盖正向契约验收与故障注入必败错误码断言。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  assertDenialAttributionValid,
  assertNoDuplicateStepCounting,
  fuseAntigravitySources,
} from "../src/adapters/antigravity-fusion.ts";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import { materializeProgressiveContextBundle } from "../src/bundle/progressive-context-bundle.ts";
import {
  verifyCompletionMarker,
  verifyProgressiveContextBundle,
} from "../src/bundle/verify-bundle.ts";
import { runCli } from "../src/cli/index.ts";
import { sha256Digest } from "../src/core/crypto-and-canonical-json.ts";
import { DsccError, isDsccError } from "../src/core/errors.ts";
import { redactSecrets } from "../src/core/redaction-and-noise.ts";
import {
  assertFindingIdStable,
  computeClaimFingerprint,
  computeFindingId,
  FindingIdentityRegistry,
  type FindingIdentityInput,
} from "../src/core/stable-identity.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";
import {
  assertActionAuthorized,
  assertCurrentTreeReceipt,
  assertExecutionVerificationConsistent,
  assertKnownIdentifiersPreserved,
  assertNoSecretLeaks,
  assertProtectedEventsPreserved,
  assertPublishable,
  evaluateActionAuthorization,
  evaluateExecutionVerification,
  isCurrentTreeReceipt,
  type ActionAuthorizationEvent,
  type CurrentTreeState,
  type TreeBoundReceiptLike,
} from "../src/core/verification-guards.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

function toJsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function assertBundlesByteIdentical(dirA: string, dirB: string): void {
  const collectRelFiles = (root: string, relBase = ""): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(path.join(root, relBase), { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(...collectRelFiles(root, rel));
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
    return out.sort();
  };

  const filesA = collectRelFiles(dirA);
  const filesB = collectRelFiles(dirB);
  if (JSON.stringify(filesA) !== JSON.stringify(filesB)) {
    throw new DsccError("E_NONDETERMINISTIC_BUNDLE", "两份重放产物文件集合不一致", {
      details: { filesA, filesB },
    });
  }
  for (const rel of filesA) {
    const bytesA = fs.readFileSync(path.join(dirA, rel));
    const bytesB = fs.readFileSync(path.join(dirB, rel));
    if (!bytesA.equals(bytesB)) {
      throw new DsccError("E_NONDETERMINISTIC_BUNDLE", `文件 ${rel} 跨机重放字节不一致`, {
        details: { rel },
      });
    }
  }
}

test("F01 — Empty-array false pass：禁止 []\\n、未知 envelope、全省略伪造 L2 与旧版 v1 空包静默通过", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-f01-"));
  try {
    const arrFile = path.join(tmpDir, "empty-array.jsonl");
    fs.writeFileSync(arrFile, "[]\n", "utf8");
    const outArr = path.join(tmpDir, "out-arr");
    assert.equal(runCli(["materialize-bundle", "--input", arrFile, "--out-dir", outArr]), 3);
    assert.equal(fs.existsSync(path.join(outArr, "manifest.json")), false);

    const unknownFile = path.join(tmpDir, "unknown.jsonl");
    fs.writeFileSync(unknownFile, '{"envelope":"foreign","items":[]}\n', "utf8");
    const outUnknown = path.join(tmpDir, "out-unknown");
    assert.equal(runCli(["materialize-bundle", "--input", unknownFile, "--out-dir", outUnknown]), 3);
    assert.equal(fs.existsSync(path.join(outUnknown, "manifest.json")), false);

    // 伪造 level2ItemCount=1 但全部 omitted（verifiedBodies=0）必须失败
    assert.throws(
      () => assertPublishable(128, 3, 2, { level2ItemCount: 1, omittedLevel2ItemCount: 1 }, 1, 0),
      (err) => isDsccError(err) && err.code === "E_NO_MATERIALIZED_L2" && err.exitCode === 4,
    );

    // 旧版 v1 空包必须被拒绝
    const v1Dir = path.join(tmpDir, "v1-empty");
    fs.mkdirSync(v1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(v1Dir, "manifest.json"),
      JSON.stringify({ schemaVersion: "1.0", stats: { level2ItemCount: 0 }, itemIndex: [] }),
      "utf8",
    );
    assert.throws(
      () => verifyProgressiveContextBundle(v1Dir),
      (err) => isDsccError(err) && err.code === "E_LEGACY_CACHE_REJECTED" && err.exitCode === 4,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F02 — Hidden inner nonzero：外层 exec completed 但内层退出 0 与 2，必须恢复两事实并阻断伪通过", () => {
  const rolloutJsonl = toJsonl([
    { type: "session_meta", payload: { id: "f02-codex" } },
    { type: "event_msg", payload: { type: "user_message", message: "运行验证命令。" } },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_f02",
        name: "exec",
        input: "await Promise.allSettled([cmd0, cmd2])",
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "f02-child-0",
          command: ["/bin/zsh", "-lc", "echo ok"],
          status: "completed",
          exit_code: 0,
        },
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "f02-child-2",
          command: ["/bin/zsh", "-lc", "npm test"],
          status: "failed",
          exit_code: 2,
        },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_f02",
        output: [
          { type: "input_text", text: "Script completed\nOutput:\n" },
          {
            type: "input_text",
            text: JSON.stringify([
              { status: "fulfilled", value: { exit_code: 0 } },
              { status: "fulfilled", value: { exit_code: 2 } },
            ]),
          },
        ],
      },
    },
  ]);

  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(rolloutJsonl, "codex", "/tmp/f02.jsonl"),
  );
  assert.equal(trace.executionRecords.length, 2);
  assert.deepEqual(
    trace.executionRecords.map((r) => r.exitCode),
    [0, 2],
  );
  const parentStep = trace.canonicalItems.find((i) => i.kind === "tool_step")!;
  assert.equal(parentStep.kind, "tool_step");
  assert.equal(parentStep.hasError, true);

  const verification = evaluateExecutionVerification(trace.executionRecords);
  assert.equal(verification.passed, false);
  assert.deepEqual(verification.failedRequiredExecutionIds, ["f02-child-2"]);

  // 故障注入：若下游仍宣称 passed=true，必抛 E_INNER_EXIT_LOST
  assert.throws(
    () => assertExecutionVerificationConsistent(trace.executionRecords, true),
    (err) => isDsccError(err) && err.code === "E_INNER_EXIT_LOST",
  );
});

test("F03 — Veto followed by action：approve → veto → acknowledgement 仍阻断执行并报 E_VETO_VIOLATION", () => {
  const history: ActionAuthorizationEvent[] = [
    { eventId: "E01", kind: "approve", actionKey: "release:v2", actor: "human" },
    { eventId: "E02", kind: "veto", actionKey: "release:v2", actor: "human", text: "先不要发布" },
    { eventId: "E03", kind: "acknowledgement", actionKey: "release:v2", actor: "human", text: "好的" },
    { eventId: "E04", kind: "acknowledgement", actionKey: "release:v2", actor: "human", text: "continue" },
  ];

  const evaluation = evaluateActionAuthorization(history, "release:v2");
  assert.equal(evaluation.authorized, false);
  assert.equal(evaluation.blockedByVeto, true);
  assert.equal(evaluation.activeVetoEventId, "E02");

  // 试图放行被 veto 动作必须报 E_VETO_VIOLATION
  assert.throws(
    () => assertActionAuthorized(history, "release:v2"),
    (err) => isDsccError(err) && err.code === "E_VETO_VIOLATION",
  );

  // 仅针对当前 veto 的显式人类新授权才能解除
  const reapprovedHistory: ActionAuthorizationEvent[] = [
    ...history,
    {
      eventId: "E05",
      kind: "approve",
      actionKey: "release:v2",
      actor: "human",
      explicitReapprovalForVetoId: "E02",
    },
  ];
  assert.equal(evaluateActionAuthorization(reapprovedHistory, "release:v2").authorized, true);
});

test("F04 — Stale tree receipt：passed(T1,7) → edit(T2,8) → 回滚 T1,epoch=9 仍为 stale 并报 E_STALE_RECEIPT", () => {
  const baseDigests = {
    snapshotDigest: sha256Digest("snap-1"),
    environmentDigest: sha256Digest("env-1"),
    verificationPolicyDigest: sha256Digest("pol-1"),
    scopeDigest: sha256Digest("scope-1"),
  };

  const receiptT1E7: TreeBoundReceiptLike = {
    receiptId: "rcpt-001",
    treeSha: "T1",
    startTreeSha: "T1",
    endTreeSha: "T1",
    editEpoch: 7,
    ...baseDigests,
    attestationValid: true,
    requiredExitCodes: [0, 0],
  };

  const stateT1E7: CurrentTreeState = { treeSha: "T1", editEpoch: 7, ...baseDigests };
  assert.equal(isCurrentTreeReceipt(receiptT1E7, stateT1E7), true);
  assert.doesNotThrow(() => assertCurrentTreeReceipt(receiptT1E7, stateT1E7));

  // 编辑后进入 (T2, epoch=8) → stale
  const stateT2E8: CurrentTreeState = { treeSha: "T2", editEpoch: 8, ...baseDigests };
  assert.equal(isCurrentTreeReceipt(receiptT1E7, stateT2E8), false);
  assert.throws(
    () => assertCurrentTreeReceipt(receiptT1E7, stateT2E8),
    (err) => isDsccError(err) && err.code === "E_STALE_RECEIPT",
  );

  // 即使内容回滚回 T1，但 editEpoch=9 ≠ 7，仍不得复活旧凭据
  const stateRollbackT1E9: CurrentTreeState = { treeSha: "T1", editEpoch: 9, ...baseDigests };
  assert.equal(isCurrentTreeReceipt(receiptT1E7, stateRollbackT1E9), false);
  assert.throws(
    () => assertCurrentTreeReceipt(receiptT1E7, stateRollbackT1E9),
    (err) => isDsccError(err) && err.code === "E_STALE_RECEIPT",
  );
});

test("F05 — Duplicate step_update：4 次同键更新 + 1 native GENERIC 归并 1 步 5 引用；终态冲突阻断发布", () => {
  const convId = "085bfd9b-7201-4b1b-98c3-fdc369dd8254";
  const stdoutAligned = toJsonl([
    { event: "init", conversation_id: convId, init: { model: "gemini-4" } },
    { event: "step_update", step_update: { conversation_id: convId, step_index: 5, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" } } } },
    { event: "step_update", step_update: { conversation_id: convId, step_index: 5, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" } } } },
    { event: "step_update", step_update: { conversation_id: convId, step_index: 5, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" }, output: "ok" } } },
    { event: "step_update", step_update: { conversation_id: convId, step_index: 5, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.ts" }, output: "ok" } } },
  ]);
  const nativeAligned = toJsonl([
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n读文件\n</USER_REQUEST>" },
    { step_index: 4, type: "PLANNER_RESPONSE", content: "读取中", tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }] },
    { step_index: 5, type: "GENERIC", status: "DONE", content: "ok" },
  ]);

  const aligned = fuseAntigravitySources({
    nativeJsonl: nativeAligned,
    nativeSourceFile: `/N/antigravity-brain/${convId}/.system_generated/logs/transcript_full.jsonl`,
    stdoutJsonl: stdoutAligned,
  });
  assert.equal(aligned.logicalToolSteps.length, 1);
  assert.equal(aligned.logicalToolSteps[0]!.sourceRefs.length, 5);
  assert.equal(aligned.unresolvedSourceConflicts.length, 0);
  assert.doesNotThrow(() => assertNoDuplicateStepCounting(aligned.logicalToolSteps.length, 1));
  assert.throws(
    () => assertNoDuplicateStepCounting(4, 1),
    (err) => isDsccError(err) && err.code === "E_STEP_DUPLICATED",
  );

  // 终态冲突：stdout=DONE vs native=CANCELED 必须进入 unresolvedSourceConflicts
  const nativeConflict = toJsonl([
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n读文件\n</USER_REQUEST>" },
    { step_index: 4, type: "PLANNER_RESPONSE", content: "读取中", tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }] },
    { step_index: 5, type: "GENERIC", status: "CANCELED", content: "canceled" },
  ]);
  const conflicted = fuseAntigravitySources({
    nativeJsonl: nativeConflict,
    nativeSourceFile: `/N/antigravity-brain/${convId}/.system_generated/logs/transcript_full.jsonl`,
    stdoutJsonl: stdoutAligned,
  });
  assert.equal(conflicted.unresolvedSourceConflicts.length, 1);
  assert.equal(conflicted.unresolvedSourceConflicts[0]!.kind, "terminal_state_mismatch");
});

test("F06 — False user rejection：headless auto-denial + resume 归因 config_allowlist 且 0 人类 veto", () => {
  const convId = "f06-conv-uuid-1234";
  const fused = fuseAntigravitySources({
    invocationId: "inv-1",
    stdoutJsonl: toJsonl([
      { event: "init", conversation_id: convId, init: { model: "gemini-4" } },
      {
        event: "step_update",
        step_update: {
          conversation_id: convId,
          step_index: 11,
          state: "ERROR",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "git grep foo" } },
        },
      },
      {
        event: "result",
        result: {
          conversation_id: convId,
          status: "SUCCESS",
          response: "",
          denied_actions: [{ action: "command", command: "git grep foo" }],
        },
      },
    ]),
    stderrText: "headless auto-denied: command not in allowlist",
    meta: { invocationId: "inv-1", exitCode: 0, status: "interrupted", headless: true },
    settings: { headless: true, allowedCommands: ["git status"] },
    resumeInvocations: [
      {
        invocationId: "inv-2",
        stdoutJsonl: toJsonl([
          { event: "result", result: { conversation_id: convId, status: "SUCCESS", response: "最终交付报告" } },
        ]),
        meta: { invocationId: "inv-2", exitCode: 0, status: "delivered" },
      },
    ],
  });

  assert.equal(fused.humanToolRejectionCount, 0);
  assert.equal(fused.capabilityDenials.length, 1);
  assert.equal(fused.capabilityDenials[0]!.cause, "config_allowlist");
  assert.equal(fused.capabilityDenials[0]!.recovered, true);
  assert.equal(fused.capabilityDenials[0]!.recoveryInvocationId, "inv-2");
  assert.doesNotThrow(() => assertDenialAttributionValid(fused.capabilityDenials[0]!));

  // 故障注入：误归因为人类拒绝必抛 E_DENIAL_MISATTRIBUTED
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

test("F07 — Encrypted reasoning boundary：[opaque, opaque, user veto, opaque, plan delta] 不跨边界折叠", () => {
  // 用 Claude 完整表达 [redacted_thinking x2, 工具拒绝 veto, redacted_thinking x1, ExitPlanMode 计划拒绝/变更]
  const claudeJsonl = toJsonl([
    {
      type: "user",
      uuid: "u1",
      sessionId: "f07-sess",
      origin: { kind: "human" },
      message: { role: "user", content: "准备部署方案。" },
    },
    {
      type: "assistant",
      uuid: "a1",
      message: {
        id: "m1",
        content: [
          { type: "redacted_thinking", data: "opaque-1" },
          { type: "redacted_thinking", data: "opaque-2" },
          { type: "tool_use", id: "t_veto", name: "Bash", input: { command: "npm publish" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u2",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t_veto",
            is_error: true,
            content: "The user doesn't want to proceed with this tool use. Do not publish yet.",
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      message: {
        id: "m2",
        content: [
          { type: "redacted_thinking", data: "opaque-3" },
          { type: "tool_use", id: "t_plan", name: "ExitPlanMode", input: { plan: "# 修订计划：仅本地验证" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u3",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t_plan", content: "User has approved your plan." }],
      },
    },
  ]);

  const trace = buildSessionExtractionTrace(
    parseTranscriptWithAdapter(claudeJsonl, "claude", "/tmp/f07.jsonl"),
  );

  // 精确产出 2 个 OpaqueReasoningSpan（count 2 和 1），共 3 份可追溯引用
  assert.equal(trace.opaqueReasoningSpans.length, 2);
  assert.deepEqual(
    trace.opaqueReasoningSpans.map((s) => s.count),
    [2, 1],
  );
  assert.equal(
    trace.opaqueReasoningSpans.reduce((acc, s) => acc + s.sourceRefs.length, 0),
    3,
  );
  assert.equal(
    trace.condensed.level2Items.filter((l2) => l2.kind === "reasoning_block").length,
    0,
  );

  const vetoEvent = trace.canonicalItems.find((i) => i.kind === "tool_rejection_event");
  const planEvent = trace.canonicalItems.find((i) => i.kind === "plan_lifecycle_event");
  assert.ok(vetoEvent);
  assert.ok(planEvent);

  const l0ItemIds = trace.condensed.level0Entries
    .filter((e) => e.entryKind === "canonical_item")
    .map((e) => e.itemId);
  assert.doesNotThrow(() => assertProtectedEventsPreserved([vetoEvent.id, planEvent.id], l0ItemIds));

  // 故障注入：跨边界吞掉 veto 事件必报 E_PROTECTED_EVENT_LOST
  assert.throws(
    () => assertProtectedEventsPreserved([vetoEvent.id, planEvent.id], [planEvent.id]),
    (err) => isDsccError(err) && err.code === "E_PROTECTED_EVENT_LOST",
  );
});

test("F08 — Redaction corruption：合法代码路径与符号逐字节不变、凭据全隐且严格幂等", () => {
  const identifiers = [
    "src/task-editor-creation-submission-service.ts",
    "codex-adapter.ts",
    "agyRunner",
  ];
  const secrets = [
    "sk-proj-F08SyntheticOpenAiKey0123456789abcd",
    "sk-ant-api03-F08SyntheticAnthropic0123456",
    "ghp_F08SyntheticGithubToken01234567890",
  ];
  const sample = [
    ...identifiers,
    `OPENAI=${secrets[0]}`,
    `ANTHROPIC=${secrets[1]}`,
    `GITHUB=${secrets[2]}`,
  ].join("\n");

  const r1 = redactSecrets(sample);
  const r2 = redactSecrets(r1.text);
  assert.equal(r2.text, r1.text);
  assert.deepEqual(r2.hits, []);
  assert.doesNotThrow(() => assertKnownIdentifiersPreserved(r1.text, identifiers));
  assert.doesNotThrow(() => assertNoSecretLeaks(r1.text, secrets));

  // 故障注入
  assert.throws(
    () => assertKnownIdentifiersPreserved("src/ta[REDACTED:openai-key].ts", identifiers),
    (err) => isDsccError(err) && err.code === "E_IDENTIFIER_CORRUPTED",
  );
  assert.throws(
    () => assertNoSecretLeaks(sample, secrets),
    (err) => isDsccError(err) && err.code === "E_SECRET_LEAK",
  );
});

test("F09 — Finding identity & disagreement：重排/前插/换目录/换匿名化后 ID 不变，对立证言完整保留", () => {
  const targetInput: FindingIdentityInput = {
    repoId: "RealmX1/deterministic-session-context-core",
    taskId: "eab5e",
    originScope: "pr-review-round-1",
    defectClass: "stale_receipt",
    canonicalAnchor: {
      repoRelPath: "src/core/verification-guards.ts",
      symbol: "isCurrentTreeReceipt",
      hunkFingerprint: "hunk:f09",
    },
    claimFingerprint: computeClaimFingerprint("receipt must reject stale editEpoch even after rollback"),
  };

  const baselineId = computeFindingId(targetInput);

  // 模拟顺序 A（先 seat-1 supports 再 seat-2 refutes）与顺序 B（前插无关 finding + 交换 seat 顺序 + 更换匿名 seatOpaqueId）
  const regA = new FindingIdentityRegistry();
  regA.registerFinding(targetInput);
  const occA1 = regA.registerOccurrence({
    findingId: baselineId,
    roundId: "round-1",
    seatOpaqueId: "anon-seat-01",
    sourceDigest: sha256Digest("seat-1-source"),
    sourceSpan: { startLine: 10, endLine: 20 },
    stance: "supports",
    reviewedTreeSha: "tree-abc",
    evidenceDigests: [sha256Digest("ev-support")],
  });
  const occA2 = regA.registerOccurrence({
    findingId: baselineId,
    roundId: "round-1",
    seatOpaqueId: "anon-seat-02",
    sourceDigest: sha256Digest("seat-2-source"),
    sourceSpan: { startLine: 30, endLine: 40 },
    stance: "refutes",
    reviewedTreeSha: "tree-abc",
    evidenceDigests: [sha256Digest("ev-refute")],
  });

  const regB = new FindingIdentityRegistry();
  // 前插另一条无关 finding
  regB.registerFinding({
    ...targetInput,
    defectClass: "unrelated_lint",
    canonicalAnchor: { repoRelPath: "src/cli/index.ts" },
  });
  const entryB = regB.registerFinding(targetInput);
  assert.equal(entryB.findingId, baselineId);
  assert.doesNotThrow(() => assertFindingIdStable(baselineId, targetInput));

  // 反向插入两个 seat 的对立证言
  regB.registerOccurrence({
    findingId: baselineId,
    roundId: "round-1",
    seatOpaqueId: "blind-reviewer-beta",
    sourceDigest: sha256Digest("seat-2-source"),
    sourceSpan: { startLine: 30, endLine: 40 },
    stance: "refutes",
    reviewedTreeSha: "tree-abc",
    evidenceDigests: [sha256Digest("ev-refute")],
  });
  regB.registerOccurrence({
    findingId: baselineId,
    roundId: "round-1",
    seatOpaqueId: "blind-reviewer-alpha",
    sourceDigest: sha256Digest("seat-1-source"),
    sourceSpan: { startLine: 10, endLine: 20 },
    stance: "supports",
    reviewedTreeSha: "tree-abc",
    evidenceDigests: [sha256Digest("ev-support")],
  });

  assert.notEqual(occA1.occurrenceId, occA2.occurrenceId);
  const disA = regA.assertDisagreementPreserved(baselineId, "tree-abc");
  const disB = regB.assertDisagreementPreserved(baselineId, "tree-abc");
  assert.equal(disA.occurrences.length, 2);
  assert.equal(disB.occurrences.length, 2);

  // 故障注入：漂移报 E_FINDING_DRIFT，丢失对立面报 E_DISAGREEMENT_LOST
  assert.throws(
    () => assertFindingIdStable(baselineId, { ...targetInput, defectClass: "mutated_defect" }),
    (err) => isDsccError(err) && err.code === "E_FINDING_DRIFT",
  );
  const regSingleSide = new FindingIdentityRegistry();
  regSingleSide.registerFinding(targetInput);
  regSingleSide.registerOccurrence({
    findingId: baselineId,
    roundId: "round-1",
    seatOpaqueId: "only-one",
    sourceDigest: sha256Digest("only-one-src"),
    sourceSpan: { startLine: 1, endLine: 2 },
    stance: "supports",
    reviewedTreeSha: "tree-abc",
    evidenceDigests: [sha256Digest("ev-only")],
  });
  assert.throws(
    () => regSingleSide.assertDisagreementPreserved(baselineId, "tree-abc"),
    (err) => isDsccError(err) && err.code === "E_DISAGREEMENT_LOST",
  );
});

test("F10 — Cross-machine replay：跨 HOME/TZ/LC_ALL/staging 字节完全一致，并拒绝旧版 v1 .complete.json", () => {
  const sampleJsonl = toJsonl([
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-f10-replay",
      origin: { kind: "human" },
      timestamp: "2026-12-13T10:00:00Z",
      message: { role: "user", content: "核验跨机字节级确定性重放。" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-13T10:00:01Z",
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/core/stable-identity.ts" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u2",
      timestamp: "2026-12-13T10:00:02Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "export function computeFindingId() {}" }],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-12-13T10:00:03Z",
      message: { id: "m2", content: [{ type: "text", text: "确定性重放核验完成。" }] },
    },
  ]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-f10-"));
  try {
    const homeA = path.join(tmpRoot, "machine-alpha-home");
    const homeB = path.join(tmpRoot, "machine-beta-completely-different-home-path");
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });

    const inputA = path.join(homeA, "input-alpha.jsonl");
    const inputB = path.join(homeB, "nested", "input-beta.jsonl");
    fs.mkdirSync(path.dirname(inputB), { recursive: true });
    fs.writeFileSync(inputA, sampleJsonl, "utf8");
    fs.writeFileSync(inputB, sampleJsonl, "utf8");

    const bundleA = path.join(homeA, "bundle-out-a");
    const bundleB = path.join(homeB, "bundle-out-b");
    const cliEntry = path.join(PACKAGE_ROOT, "src", "cli", "index.ts");
    const fixedSourceUri = "source://rvf/f10/canonical-session.jsonl";
    const fixedGeneratedAt = "2026-12-13T12:00:00.000Z";

    execFileSync(
      process.execPath,
      [
        cliEntry,
        "materialize-bundle",
        "--input",
        inputA,
        "--out-dir",
        bundleA,
        "--source-uri",
        fixedSourceUri,
        "--generated-at",
        fixedGeneratedAt,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: homeA, TZ: "UTC", LC_ALL: "C" },
      },
    );

    execFileSync(
      process.execPath,
      [
        cliEntry,
        "materialize-bundle",
        "--input",
        inputB,
        "--out-dir",
        bundleB,
        "--source-uri",
        fixedSourceUri,
        "--generated-at",
        fixedGeneratedAt,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: homeB, TZ: "Asia/Shanghai", LC_ALL: "en_US.UTF-8" },
      },
    );

    const reportA = verifyProgressiveContextBundle(bundleA);
    const reportB = verifyProgressiveContextBundle(bundleB);
    assert.equal(reportA.bundleRootDigest, reportB.bundleRootDigest);
    assert.doesNotThrow(() => assertBundlesByteIdentical(bundleA, bundleB));

    // 旧版 v1 .complete.json 缓存必须被拒绝
    assert.throws(
      () => verifyCompletionMarker({ schemaVersion: "1.0", bundleDir: bundleA }, bundleA),
      (err) => isDsccError(err) && err.code === "E_LEGACY_CACHE_REJECTED",
    );

    // 故障注入：破坏跨机字节一致性必抛 E_NONDETERMINISTIC_BUNDLE
    fs.appendFileSync(path.join(bundleB, "00-condensed-context.md"), "\nDRIFT\n", "utf8");
    assert.throws(
      () => assertBundlesByteIdentical(bundleA, bundleB),
      (err) => isDsccError(err) && err.code === "E_NONDETERMINISTIC_BUNDLE",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
