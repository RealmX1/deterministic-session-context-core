/**
 * PR-2 Antigravity 五源融合（native / stdout / stderr / meta / settings）、
 * 双源终态冲突保留与能力拒绝归因（零 node:* 依赖，浏览器与 Node 通用）。
 */

import { sha256CanonicalJsonDigest, sha256Digest } from "../core/crypto-and-canonical-json.ts";
import { DsccError } from "../core/errors.ts";
import type {
  AdapterDiagnostic,
  Digest,
  SourceConflictRecord,
} from "../core/schema.ts";
import {
  parseAntigravityStreamJsonTranscript,
  parseAntigravityTranscript,
  type AntigravityDeniedAction,
  type AntigravityNativeStepRecord,
  type AntigravityParseOutput,
  type AntigravityStepState,
  type AntigravityStreamResultTelemetry,
  type AntigravityStreamStepRecord,
} from "./antigravity-adapter.ts";

export type CapabilityDenialCause =
  | "config_allowlist"
  | "sandbox"
  | "network"
  | "user_reject"
  | "unresolved_denial";

export interface AntigravityFusedToolStep {
  conversationId: string | null;
  stepIndex: number;
  incarnation: number;
  toolName: string | null;
  stdoutState: AntigravityStepState | null;
  nativeState: AntigravityStepState | null;
  lifecycleState: "aligned_complete" | "incomplete" | "conflict";
  hasConflict: boolean;
  conflictId: string | null;
  sourceRefs: string[];
}

export interface CapabilityDenialRecord {
  denialId: string;
  conversationId: string | null;
  invocationId: string;
  stepIndex: number | null;
  action: string;
  commandText: string | null;
  cause: CapabilityDenialCause;
  headless: boolean;
  hasRealHumanInteraction: boolean;
  configDigest: Digest | null;
  policyEvidence: string | null;
  stderrExcerpt: string | null;
  recovered: boolean;
  recoveryInvocationId: string | null;
  sourceRefs: string[];
}

export interface CapabilityManifestSummary {
  configDigest: Digest | null;
  verificationMode: "static_only" | "executable" | "unknown";
  testExecutionAvailable: boolean;
  testExecutionReason: string;
  allowlistedCommands: string[];
  interactiveApprovalAllowed: boolean;
}

export interface AntigravityInvocationMeta {
  invocationId?: string;
  exitCode?: number | null;
  status?: string | null;
  conversationId?: string | null;
  sessionId?: string | null;
  headless?: boolean;
  interactive?: boolean;
  invocations?: Array<{
    invocationId?: string;
    exitCode?: number | null;
    status?: string | null;
  }>;
}

export interface AntigravityResumeInvocationInput {
  invocationId: string;
  stdoutJsonl?: string;
  stdoutSourceFile?: string;
  stderrText?: string;
  meta?: AntigravityInvocationMeta;
}

export interface AntigravityFusionInput {
  explicitSessionId?: string | null;
  invocationId?: string;
  nativeJsonl?: string;
  nativeSourceFile?: string;
  stdoutJsonl?: string;
  stdoutSourceFile?: string;
  stderrText?: string;
  meta?: AntigravityInvocationMeta;
  settings?: Record<string, unknown> | null;
  resumeInvocations?: readonly AntigravityResumeInvocationInput[];
}

export interface AntigravityFusionResult {
  sessionId: string | null;
  conversationId: string | null;
  logicalToolSteps: AntigravityFusedToolStep[];
  stepCountByStatePair: Record<string, number>;
  unresolvedSourceConflicts: SourceConflictRecord[];
  capabilityDenials: CapabilityDenialRecord[];
  capabilityManifest: CapabilityManifestSummary;
  /** 真实人类工具拒绝事件计数（headless auto-denial 绝不计入）。 */
  humanToolRejectionCount: number;
  parsedOutput: AntigravityParseOutput;
  /** 融合中未作为主输出的其他已解析 JSONL 来源（stdout / resume stdout），供质量观测对齐全来源分子分母与流式漂移。 */
  secondaryParsedOutputs?: readonly AntigravityParseOutput[];
  diagnostics: AdapterDiagnostic[];
}

const HEADLESS_AUTO_DENY_RE =
  /headless\s+auto[- ]?den(?:ied|ial)|auto[- ]?denied\s+in\s+headless|non[- ]?interactive.*den(?:ied|ial)|denied\s+by\s+(?:headless\s+)?(?:policy|allowlist)|command\s+not\s+in\s+allowlist/i;
const SANDBOX_DENY_RE =
  /\bsandbox\b|operation\s+not\s+permitted|read-only\s+file\s+system|blocked\s+by\s+sandbox/i;
const NETWORK_INTERRUPT_RE =
  /econnreset|etimedout|enotfound|socket\s+hang\s+up|network\s+request|fetch\s+failed|unexpected\s+eof|stream\s+interrupted/i;

function extractAllowlistedCommandsFromSettings(
  settings: Record<string, unknown> | null | undefined,
): string[] {
  if (!settings) {
    return [];
  }
  const collected: string[] = [];
  const visit = (val: unknown): void => {
    if (typeof val === "string" && val.trim()) {
      collected.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        visit(item);
      }
    }
  };
  const candidateKeys = [
    "allowlist",
    "allowedCommands",
    "allowed_commands",
    "commandAllowlist",
    "autoApproveCommands",
    "permissions",
  ];
  for (const key of candidateKeys) {
    const v = settings[key];
    if (Array.isArray(v)) {
      visit(v);
    } else if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      if (Array.isArray(obj.allow)) visit(obj.allow);
      if (Array.isArray(obj.commands)) visit(obj.commands);
    }
  }
  return [...new Set(collected)];
}

export function buildAntigravityCapabilityManifest(
  settings: Record<string, unknown> | null | undefined,
  meta?: AntigravityInvocationMeta,
): CapabilityManifestSummary {
  const configDigest = settings ? sha256CanonicalJsonDigest(settings) : null;
  const allowlistedCommands = extractAllowlistedCommandsFromSettings(settings);
  const headless =
    meta?.headless === true ||
    settings?.headless === true ||
    settings?.nonInteractive === true ||
    settings?.interactive === false;
  const interactiveApprovalAllowed = meta?.interactive === true || (!headless && settings?.interactive === true);

  const testCmdRe = /\b(?:npm\s+test|pnpm\s+test|yarn\s+test|pytest|vitest|jest|cargo\s+test|go\s+test|node\s+--test)\b/i;
  const explicitlyAllowsTests =
    settings?.testExecution === true ||
    settings?.allowTestExecution === true ||
    allowlistedCommands.some((cmd) => testCmdRe.test(cmd));
  const explicitlyReadOnly =
    settings?.readOnly === true ||
    settings?.verificationMode === "static_only" ||
    settings?.test_execution === "unavailable_by_policy";

  if (explicitlyReadOnly || (settings && allowlistedCommands.length > 0 && !explicitlyAllowsTests)) {
    return {
      configDigest,
      verificationMode: "static_only",
      testExecutionAvailable: false,
      testExecutionReason: "unavailable_by_policy",
      allowlistedCommands,
      interactiveApprovalAllowed,
    };
  }
  if (explicitlyAllowsTests || settings?.verificationMode === "executable") {
    return {
      configDigest,
      verificationMode: "executable",
      testExecutionAvailable: true,
      testExecutionReason: "allowed_by_policy",
      allowlistedCommands,
      interactiveApprovalAllowed,
    };
  }
  return {
    configDigest,
    verificationMode: "unknown",
    testExecutionAvailable: false,
    testExecutionReason: "policy_not_declared",
    allowlistedCommands,
    interactiveApprovalAllowed,
  };
}

function classifyDenialCause(input: {
  deniedActions: readonly AntigravityDeniedAction[];
  stderrText: string;
  meta?: AntigravityInvocationMeta;
  settings?: Record<string, unknown> | null;
  hasRealHumanInteraction: boolean;
}): {
  cause: CapabilityDenialCause;
  headless: boolean;
  policyEvidence: string | null;
} {
  const stderr = input.stderrText;
  const reasonsText = input.deniedActions
    .map((d) => [d.action, d.command, d.reason].filter(Boolean).join(" "))
    .join("\n");
  const combined = `${stderr}\n${reasonsText}`;

  const isHeadless =
    HEADLESS_AUTO_DENY_RE.test(combined) ||
    input.meta?.headless === true ||
    input.settings?.headless === true ||
    input.settings?.nonInteractive === true;

  if (HEADLESS_AUTO_DENY_RE.test(combined) || (isHeadless && input.deniedActions.length > 0)) {
    return {
      cause: "config_allowlist",
      headless: true,
      policyEvidence: HEADLESS_AUTO_DENY_RE.exec(combined)?.[0] ?? "headless_denied_action",
    };
  }
  if (SANDBOX_DENY_RE.test(combined)) {
    return {
      cause: "sandbox",
      headless: isHeadless,
      policyEvidence: SANDBOX_DENY_RE.exec(combined)?.[0] ?? "sandbox_restriction",
    };
  }
  if (NETWORK_INTERRUPT_RE.test(combined)) {
    return {
      cause: "network",
      headless: isHeadless,
      policyEvidence: NETWORK_INTERRUPT_RE.exec(combined)?.[0] ?? "network_interruption",
    };
  }
  if (input.hasRealHumanInteraction && !isHeadless) {
    return {
      cause: "user_reject",
      headless: false,
      policyEvidence: "interactive_human_rejection",
    };
  }
  return {
    cause: "unresolved_denial",
    headless: isHeadless,
    policyEvidence: null,
  };
}

/**
 * 融合 Antigravity native transcript 与 invocation telemetry（stdout/stderr/meta/settings），
 * 保留双源独立状态与未解决冲突，并准确归因能力拒绝与 resume 恢复关系。
 */
export function fuseAntigravitySources(input: AntigravityFusionInput): AntigravityFusionResult {
  const invocationId = input.invocationId ?? input.meta?.invocationId ?? "invocation-1";
  const nativeParsed: AntigravityParseOutput | null =
    input.nativeJsonl && input.nativeJsonl.trim().length > 0
      ? parseAntigravityTranscript(
          input.nativeJsonl,
          input.nativeSourceFile ?? "<antigravity-native.jsonl>",
          {
            explicitSessionId: input.explicitSessionId,
            invocationId,
          },
        )
      : null;

  const stdoutParsed: AntigravityParseOutput | null =
    input.stdoutJsonl && input.stdoutJsonl.trim().length > 0
      ? parseAntigravityStreamJsonTranscript(
          input.stdoutJsonl,
          input.stdoutSourceFile ?? "<antigravity-stdout.jsonl>",
          {
            explicitSessionId: input.explicitSessionId ?? nativeParsed?.sessionId,
            invocationId,
          },
        )
      : null;

  if (!nativeParsed && !stdoutParsed) {
    throw new DsccError(
      "E_MISSING_REQUIRED_SOURCE",
      "fuseAntigravitySources 至少需要提供 nativeJsonl 或 stdoutJsonl 之一",
    );
  }

  const conflicts: SourceConflictRecord[] = [
    ...(nativeParsed?.unresolvedSourceConflicts ?? []),
    ...(stdoutParsed?.unresolvedSourceConflicts ?? []),
  ];
  const diagnostics: AdapterDiagnostic[] = [
    ...(nativeParsed?.diagnostics ?? []),
    ...(stdoutParsed?.diagnostics ?? []),
  ];

  const conversationId =
    stdoutParsed?.antigravityResultTelemetry?.conversationId ??
    stdoutParsed?.sessionId ??
    input.meta?.conversationId ??
    nativeParsed?.sessionId ??
    input.explicitSessionId ??
    null;

  const sessionId =
    nativeParsed?.sessionId ??
    stdoutParsed?.sessionId ??
    input.explicitSessionId ??
    conversationId;

  if (nativeParsed?.sessionId && stdoutParsed?.sessionId && nativeParsed.sessionId !== stdoutParsed.sessionId) {
    const conflictId = `fusion-session-mismatch:${nativeParsed.sessionId}:${stdoutParsed.sessionId}`;
    if (!conflicts.some((c) => c.conflictId === conflictId)) {
      conflicts.push({
        conflictId,
        kind: "session_id_mismatch",
        severity: "error",
        resolved: false,
        summary: `native sessionId (${nativeParsed.sessionId}) 与 stdout conversation_id (${stdoutParsed.sessionId}) 不一致`,
        conversationId,
        stepIndex: null,
        sources: [
          { sourceKind: "native", state: nativeParsed.sessionId, sourceRefs: [nativeParsed.sourceFile] },
          { sourceKind: "stdout", state: stdoutParsed.sessionId, sourceRefs: [stdoutParsed.sourceFile] },
        ],
      });
    }
  }

  // 按 stepIndex 对齐 stdout 逻辑工具步骤与 native GENERIC 步骤，合并双方所有 sourceRefs 并保留双源状态
  const stdoutToolSteps: AntigravityStreamStepRecord[] = (
    stdoutParsed?.antigravityStreamSteps ?? []
  ).filter((s) => s.stepType === "tool");
  const nativeStepByIdx = new Map<number, AntigravityNativeStepRecord>();
  for (const ns of nativeParsed?.antigravityNativeSteps ?? []) {
    nativeStepByIdx.set(ns.stepIndex, ns);
  }

  const logicalToolSteps: AntigravityFusedToolStep[] = [];
  const stepCountByStatePair: Record<string, number> = {};
  const consumedNativeStepIndices = new Set<number>();

  for (const sStep of stdoutToolSteps) {
    const nStep = nativeStepByIdx.get(sStep.stepIndex) ?? null;
    if (nStep) {
      consumedNativeStepIndices.add(sStep.stepIndex);
    }

    const stdoutState = sStep.state;
    const nativeState = nStep?.status ?? null;
    const mergedRefs = [...sStep.sourceRefs, ...(nStep?.sourceRefs ?? [])];

    const pairKey = `${stdoutState}/${nativeState ?? "NONE"}`;
    stepCountByStatePair[pairKey] = (stepCountByStatePair[pairKey] ?? 0) + 1;

    let hasConflict = sStep.lifecycleState === "conflict";
    let conflictId: string | null = hasConflict
      ? `step-terminal-conflict:${sStep.logicalKey}`
      : null;

    if (nativeState !== null && stdoutState !== nativeState) {
      hasConflict = true;
      conflictId = `fusion-step-state-mismatch:${conversationId ?? "no-conv"}:${sStep.stepIndex}:${sStep.incarnation}`;
      conflicts.push({
        conflictId,
        kind: "terminal_state_mismatch",
        severity: "error",
        resolved: false,
        summary: `step_index=${sStep.stepIndex} (${sStep.toolName ?? nStep?.toolName ?? "tool"}) 双源终态不一致：stdout=${stdoutState} vs native=${nativeState}`,
        conversationId,
        stepIndex: sStep.stepIndex,
        sources: [
          { sourceKind: "stdout", state: stdoutState, sourceRefs: [...sStep.sourceRefs] },
          { sourceKind: "native", state: nativeState, sourceRefs: [...(nStep?.sourceRefs ?? [])] },
        ],
      });
    }

    const lifecycleState: AntigravityFusedToolStep["lifecycleState"] = hasConflict
      ? "conflict"
      : sStep.lifecycleState === "complete"
        ? "aligned_complete"
        : "incomplete";

    logicalToolSteps.push({
      conversationId: sStep.conversationId ?? conversationId,
      stepIndex: sStep.stepIndex,
      incarnation: sStep.incarnation,
      toolName: sStep.toolName ?? nStep?.toolName ?? null,
      stdoutState,
      nativeState,
      lifecycleState,
      hasConflict,
      conflictId,
      sourceRefs: mergedRefs,
    });
  }

  // 补充仅出现在 native 中的 GENERIC 工具步骤
  for (const nStep of nativeParsed?.antigravityNativeSteps ?? []) {
    if (consumedNativeStepIndices.has(nStep.stepIndex)) {
      continue;
    }
    const pairKey = `NONE/${nStep.status}`;
    stepCountByStatePair[pairKey] = (stepCountByStatePair[pairKey] ?? 0) + 1;
    logicalToolSteps.push({
      conversationId,
      stepIndex: nStep.stepIndex,
      incarnation: 0,
      toolName: nStep.toolName,
      stdoutState: null,
      nativeState: nStep.status,
      lifecycleState: nStep.status === "RUNNING" ? "incomplete" : "aligned_complete",
      hasConflict: false,
      conflictId: null,
      sourceRefs: [...nStep.sourceRefs],
    });
  }

  logicalToolSteps.sort((a, b) =>
    a.stepIndex !== b.stepIndex ? a.stepIndex - b.stepIndex : a.incarnation - b.incarnation,
  );

  // 能力清单与拒绝归因（F06 / §4.3 / §4.5）
  const capabilityManifest = buildAntigravityCapabilityManifest(input.settings, input.meta);
  const stderrText = input.stderrText ?? "";
  const resultTel: AntigravityStreamResultTelemetry | null =
    stdoutParsed?.antigravityResultTelemetry ?? null;
  const deniedActions = resultTel?.deniedActions ?? [];

  const errorToolStep = stdoutToolSteps.find(
    (s) => s.state === "ERROR" || s.state === "CANCELED",
  );
  const hasDenialSignal =
    deniedActions.length > 0 ||
    HEADLESS_AUTO_DENY_RE.test(stderrText) ||
    SANDBOX_DENY_RE.test(stderrText) ||
    (input.meta?.status === "interrupted" && NETWORK_INTERRUPT_RE.test(stderrText));

  const capabilityDenials: CapabilityDenialRecord[] = [];
  if (hasDenialSignal) {
    const hasRealHumanInteraction =
      input.meta?.interactive === true && !HEADLESS_AUTO_DENY_RE.test(stderrText);
    const classified = classifyDenialCause({
      deniedActions,
      stderrText,
      meta: input.meta,
      settings: input.settings,
      hasRealHumanInteraction,
    });

    // 查验是否存在同一 conversationId 的后续 resume 交付恢复
    let recoveryInvocationId: string | null = null;
    for (const resume of input.resumeInvocations ?? []) {
      const resumeParsed =
        resume.stdoutJsonl && resume.stdoutJsonl.trim().length > 0
          ? parseAntigravityStreamJsonTranscript(
              resume.stdoutJsonl,
              resume.stdoutSourceFile ?? `<${resume.invocationId}.stdout>`,
              { invocationId: resume.invocationId },
            )
          : null;
      const resumeTel = resumeParsed?.antigravityResultTelemetry ?? null;
      const sameConv =
        !conversationId ||
        !resumeTel?.conversationId ||
        resumeTel.conversationId === conversationId;
      const exitOk = (resume.meta?.exitCode ?? 0) === 0;
      const deliveredOk =
        resume.meta?.status === undefined ||
        resume.meta?.status === null ||
        resume.meta.status === "delivered" ||
        resume.meta.status === "completed";
      const resultOk =
        !resumeTel ||
        ((resumeTel.status ?? "").toUpperCase() === "SUCCESS" &&
          resumeTel.response.trim().length > 0);
      if (sameConv && exitOk && deliveredOk && resultOk && (resumeTel?.response.trim() || resume.meta?.status === "delivered")) {
        recoveryInvocationId = resume.invocationId;
        break;
      }
    }

    const actionsToRecord: AntigravityDeniedAction[] =
      deniedActions.length > 0
        ? deniedActions
        : [
            {
              action: errorToolStep?.toolName ?? "command",
              command: null,
              reason: stderrText.trim().slice(0, 200) || null,
              raw: {},
            },
          ];

    for (let idx = 0; idx < actionsToRecord.length; idx += 1) {
      const act = actionsToRecord[idx]!;
      const refs: string[] = [];
      if (errorToolStep) {
        refs.push(...errorToolStep.sourceRefs);
      }
      if (resultTel) {
        refs.push(`stdout:L${resultTel.lineNumber}`);
      }
      if (stderrText.trim()) {
        refs.push("stderr:L1");
      }
      if (recoveryInvocationId) {
        refs.push(`resume:${recoveryInvocationId}`);
      }

      const denialId = `denial:${sha256Digest(
        `${conversationId ?? "no-conv"}|${invocationId}|${errorToolStep?.stepIndex ?? "na"}|${act.action}|${idx}`,
      ).slice(7, 23)}`;

      capabilityDenials.push({
        denialId,
        conversationId,
        invocationId,
        stepIndex: errorToolStep?.stepIndex ?? null,
        action: act.action,
        commandText: act.command ?? null,
        cause: classified.cause,
        headless: classified.headless,
        hasRealHumanInteraction,
        configDigest: capabilityManifest.configDigest,
        policyEvidence: classified.policyEvidence,
        stderrExcerpt: stderrText.trim() ? stderrText.trim().slice(0, 400) : null,
        recovered: recoveryInvocationId !== null,
        recoveryInvocationId,
        sourceRefs: refs,
      });
    }
  }

  // 主输出优先以信息更丰富的 native transcript 为骨架（缺失时使用 stdout），并挂载融合冲突与诊断
  const primaryBase = nativeParsed ?? stdoutParsed!;
  const secondaryParsedOutputs: AntigravityParseOutput[] = [];
  if (nativeParsed && stdoutParsed) {
    secondaryParsedOutputs.push(stdoutParsed);
  }
  for (let rIdx = 0; rIdx < (input.resumeInvocations ?? []).length; rIdx += 1) {
    const resume = input.resumeInvocations![rIdx]!;
    if (resume.stdoutJsonl && resume.stdoutJsonl.trim().length > 0) {
      secondaryParsedOutputs.push(
        parseAntigravityStreamJsonTranscript(
          resume.stdoutJsonl,
          resume.stdoutSourceFile ?? `<antigravity-resume-stdout-${rIdx}.jsonl>`,
          {
            explicitSessionId: input.explicitSessionId ?? sessionId,
            invocationId: resume.invocationId,
          },
        ),
      );
    }
  }
  const mergedOutput: AntigravityParseOutput = {
    ...primaryBase,
    sessionId,
    diagnostics,
    unresolvedSourceConflicts: conflicts,
    antigravityNativeSteps: nativeParsed?.antigravityNativeSteps,
    antigravityStreamSteps: stdoutParsed?.antigravityStreamSteps,
    antigravityResultTelemetry: stdoutParsed?.antigravityResultTelemetry ?? null,
  };

  const humanToolRejectionCount = mergedOutput.draftItems.filter(
    (item) => item.kind === "tool_rejection_event",
  ).length;

  return {
    sessionId,
    conversationId,
    logicalToolSteps,
    stepCountByStatePair,
    unresolvedSourceConflicts: conflicts,
    capabilityDenials,
    capabilityManifest,
    humanToolRejectionCount,
    parsedOutput: mergedOutput,
    secondaryParsedOutputs,
    diagnostics,
  };
}

/** F05 违约检测守卫：若观察到的步骤计数超出唯一逻辑步骤数，抛出 E_STEP_DUPLICATED。 */
export function assertNoDuplicateStepCounting(
  observedToolStepCount: number,
  expectedLogicalToolStepCount: number,
): void {
  if (observedToolStepCount !== expectedLogicalToolStepCount) {
    throw new DsccError(
      "E_STEP_DUPLICATED",
      `Antigravity 逻辑步骤计数异常：观测到 ${observedToolStepCount} 步，预期 ${expectedLogicalToolStepCount} 步（疑似未对 step_update 去重）`,
      {
        details: {
          observedToolStepCount,
          expectedLogicalToolStepCount,
        },
      },
    );
  }
}

/** F06 违约检测守卫：禁止将 headless auto-denial 或非交互策略拒绝误归因为人类 user_reject。 */
export function assertDenialAttributionValid(
  denial: Pick<CapabilityDenialRecord, "cause" | "headless" | "hasRealHumanInteraction">,
): void {
  if (denial.headless && denial.cause === "user_reject") {
    throw new DsccError(
      "E_DENIAL_MISATTRIBUTED",
      "检测到 headless 自动拒绝被错误归因为人类 user_reject",
      { details: { denial } },
    );
  }
  if (!denial.hasRealHumanInteraction && denial.cause === "user_reject") {
    throw new DsccError(
      "E_DENIAL_MISATTRIBUTED",
      "无真实人类交互证据时禁止将拒绝归因为 user_reject",
      { details: { denial } },
    );
  }
}
