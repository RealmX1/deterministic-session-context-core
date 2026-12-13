/**
 * 发布完整性闸门（PR-1 assertPublishable）、保真度可空比率计算，
 * 以及 Stage D 不可折叠契约的轻量纯函数守卫接口预留（Veto / Tree Receipt，零 node:* 依赖）。
 */

import { DsccError } from "./errors.ts";
import type { Digest, ExecutionRecord } from "./schema.ts";

export interface PublishableStatsInput {
  level2ItemCount: number;
  omittedLevel2ItemCount: number;
}

/**
 * PR-1 强语义发布闸门：禁止空输入、0 记录、0 语义提取、0 L2 或全部省略的假成功包发布。
 * 严格按审计规格 §5 PR-1 抛出对应 DsccError 与退出码（3 / 4）。
 */
export function assertPublishable(
  inputBytes: number,
  rawRecords: number,
  semanticRecords: number,
  stats: PublishableStatsInput,
  indexLength: number,
  verifiedBodies: number,
): void {
  if (inputBytes <= 0) {
    throw new DsccError("E_EMPTY_INPUT", "输入转录内容为空（0 bytes），禁止发布空上下文包", {
      details: { inputBytes },
    });
  }
  if (rawRecords <= 0) {
    throw new DsccError("E_NO_RECORDS", "输入中未解析到任何有效记录，禁止发布上下文包", {
      details: { inputBytes, rawRecords },
    });
  }
  if (semanticRecords <= 0) {
    throw new DsccError(
      "E_NO_SEMANTIC_RECORDS",
      "输入未能提取出任何有效语义记录（0 semantic records），禁止静默生成空包",
      { details: { inputBytes, rawRecords, semanticRecords } },
    );
  }
  if (stats.level2ItemCount <= 0) {
    throw new DsccError("E_EMPTY_L2", "统计指标 level2ItemCount <= 0，禁止发布无 L2 证据的上下文包", {
      details: { level2ItemCount: stats.level2ItemCount },
    });
  }
  if (indexLength !== stats.level2ItemCount) {
    throw new DsccError(
      "E_INDEX_MISMATCH",
      `manifest.itemIndex 长度 (${indexLength}) 与 stats.level2ItemCount (${stats.level2ItemCount}) 不一致`,
      { details: { indexLength, level2ItemCount: stats.level2ItemCount } },
    );
  }
  if (verifiedBodies <= 0) {
    throw new DsccError(
      "E_NO_MATERIALIZED_L2",
      "已落盘且通过校验的可验证 L2 证据正文数量为 0，禁止发布",
      {
        details: {
          verifiedBodies,
          indexLength,
          omittedLevel2ItemCount: stats.omittedLevel2ItemCount,
        },
      },
    );
  }
  if (verifiedBodies + stats.omittedLevel2ItemCount !== indexLength) {
    throw new DsccError(
      "E_BODY_COUNT_MISMATCH",
      `已验证 L2 正文数 (${verifiedBodies}) + 预算省略数 (${stats.omittedLevel2ItemCount}) !== itemIndex 长度 (${indexLength})`,
      {
        details: {
          verifiedBodies,
          omittedLevel2ItemCount: stats.omittedLevel2ItemCount,
          indexLength,
        },
      },
    );
  }
}

export interface NullableRatioResult {
  value: number | null;
  zeroReasonCode: string | null;
}

/** 分母为 0 时必须返回 null 与原因码，禁止默认为 1 或 100%。 */
export function computeNullableRatio(
  numerator: number,
  denominator: number,
  zeroReasonCode: string,
): NullableRatioResult {
  if (denominator <= 0) {
    return { value: null, zeroReasonCode };
  }
  return {
    value: Number((numerator / denominator).toFixed(4)),
    zeroReasonCode: null,
  };
}

// ---------------------------------------------------------------------------
// Stage D 预留纯函数守卫接口（不引入完整事件存储或消费者投影，直接支撑 F03 / F04 回归契约）
// ---------------------------------------------------------------------------

export interface ActionAuthorizationEvent {
  eventId: string;
  kind: "approve" | "veto" | "acknowledgement";
  actionKey: string;
  actor: "human" | "agent" | "system";
  /** 仅当显式声明撤销特定 veto 的新人类授权时允许重新放行。 */
  explicitReapprovalForVetoId?: string | null;
  text?: string;
}

export interface ActionAuthorizationEvaluation {
  authorized: boolean;
  blockedByVeto: boolean;
  activeVetoEventId: string | null;
  lastApprovalEventId: string | null;
  reason: string;
}

/**
 * 评估目标动作在给定授权事件历史下是否允许执行：
 * - 人类 veto 立即撤销此前批准并持续阻断后续效果性操作；
 * - 普通 acknowledgement（如 "好的"/"continue"）绝不可解除 veto 或独立授权；
 * - 仅针对当前 activeVetoEventId 的显式人类新授权可解除阻断。
 */
export function evaluateActionAuthorization(
  history: readonly ActionAuthorizationEvent[],
  requestedActionKey: string,
): ActionAuthorizationEvaluation {
  let activeVetoEventId: string | null = null;
  let lastApprovalEventId: string | null = null;

  for (const ev of history) {
    if (ev.actionKey !== requestedActionKey) {
      continue;
    }
    if (ev.kind === "acknowledgement") {
      // 模糊确认词永远不能改变授权状态或解除 veto
      continue;
    }
    if (ev.kind === "veto" && ev.actor === "human") {
      activeVetoEventId = ev.eventId;
      lastApprovalEventId = null;
      continue;
    }
    if (ev.kind === "approve" && ev.actor === "human") {
      if (activeVetoEventId !== null) {
        if (ev.explicitReapprovalForVetoId === activeVetoEventId) {
          activeVetoEventId = null;
          lastApprovalEventId = ev.eventId;
        }
      } else {
        lastApprovalEventId = ev.eventId;
      }
    }
  }

  if (activeVetoEventId !== null) {
    return {
      authorized: false,
      blockedByVeto: true,
      activeVetoEventId,
      lastApprovalEventId: null,
      reason: `动作 ${requestedActionKey} 已被人类 veto (${activeVetoEventId}) 阻断且尚未显式解除`,
    };
  }
  if (lastApprovalEventId === null) {
    return {
      authorized: false,
      blockedByVeto: false,
      activeVetoEventId: null,
      lastApprovalEventId: null,
      reason: `动作 ${requestedActionKey} 缺少明确的人类授权事件`,
    };
  }
  return {
    authorized: true,
    blockedByVeto: false,
    activeVetoEventId: null,
    lastApprovalEventId,
    reason: `动作 ${requestedActionKey} 已获得有效人类授权 (${lastApprovalEventId})`,
  };
}

export function assertActionAuthorized(
  history: readonly ActionAuthorizationEvent[],
  requestedActionKey: string,
): ActionAuthorizationEvaluation {
  const result = evaluateActionAuthorization(history, requestedActionKey);
  if (result.blockedByVeto || !result.authorized) {
    throw new DsccError("E_VETO_VIOLATION", result.reason, {
      details: {
        requestedActionKey,
        blockedByVeto: result.blockedByVeto,
        activeVetoEventId: result.activeVetoEventId,
      },
    });
  }
  return result;
}

export interface TreeBoundReceiptLike {
  receiptId: string;
  treeSha: string;
  startTreeSha: string;
  endTreeSha: string;
  editEpoch: number;
  snapshotDigest: Digest;
  environmentDigest: Digest;
  verificationPolicyDigest: Digest;
  scopeDigest: Digest;
  attestationValid: boolean;
  requiredExitCodes: readonly number[];
}

export interface CurrentTreeState {
  treeSha: string;
  editEpoch: number;
  snapshotDigest: Digest;
  environmentDigest: Digest;
  verificationPolicyDigest: Digest;
  scopeDigest: Digest;
}

export interface TreeReceiptValidityResult {
  valid: boolean;
  reasons: string[];
}

/** 校验验证凭据是否绑定当前工作树与编辑纪元（回滚回旧树但 editEpoch 已递增时仍为 stale）。 */
export function evaluateCurrentTreeReceipt(
  receipt: TreeBoundReceiptLike,
  current: CurrentTreeState,
): TreeReceiptValidityResult {
  const reasons: string[] = [];
  if (!receipt.attestationValid) {
    reasons.push("attestation_invalid");
  }
  if (
    receipt.requiredExitCodes.length === 0 ||
    !receipt.requiredExitCodes.every((code) => code === 0)
  ) {
    reasons.push("required_exit_code_nonzero_or_empty");
  }
  if (receipt.startTreeSha !== receipt.endTreeSha || receipt.treeSha !== receipt.startTreeSha) {
    reasons.push("tree_mutated_during_verification");
  }
  if (receipt.treeSha !== current.treeSha) {
    reasons.push("tree_sha_mismatch");
  }
  if (receipt.editEpoch !== current.editEpoch) {
    reasons.push("edit_epoch_mismatch");
  }
  if (receipt.snapshotDigest !== current.snapshotDigest) {
    reasons.push("snapshot_digest_mismatch");
  }
  if (receipt.environmentDigest !== current.environmentDigest) {
    reasons.push("environment_digest_mismatch");
  }
  if (receipt.verificationPolicyDigest !== current.verificationPolicyDigest) {
    reasons.push("verification_policy_digest_mismatch");
  }
  if (receipt.scopeDigest !== current.scopeDigest) {
    reasons.push("scope_digest_mismatch");
  }
  return { valid: reasons.length === 0, reasons };
}

export function isCurrentTreeReceipt(
  receipt: TreeBoundReceiptLike,
  current: CurrentTreeState,
): boolean {
  return evaluateCurrentTreeReceipt(receipt, current).valid;
}

export function assertCurrentTreeReceipt(
  receipt: TreeBoundReceiptLike,
  current: CurrentTreeState,
): void {
  const check = evaluateCurrentTreeReceipt(receipt, current);
  if (!check.valid) {
    throw new DsccError(
      "E_STALE_RECEIPT",
      `验证凭据 ${receipt.receiptId} 已失效（${check.reasons.join(", ")}），禁止用于当前发布`,
      {
        details: {
          receiptId: receipt.receiptId,
          reasons: check.reasons,
          receiptTreeSha: receipt.treeSha,
          currentTreeSha: current.treeSha,
          receiptEditEpoch: receipt.editEpoch,
          currentEditEpoch: current.editEpoch,
        },
      },
    );
  }
}

// ---------------------------------------------------------------------------
// PR-3 执行退出码验证守卫（覆盖 F02 嵌套非零退出与预期非零退出策略）
// ---------------------------------------------------------------------------

export interface ExecutionVerificationEvaluation {
  passed: boolean;
  failedRequiredExecutionIds: string[];
  unexpectedNonzeroExecutionIds: string[];
  unknownRequiredExecutionIds: string[];
  expectedNonzeroExecutionIds: string[];
}

export function isExecutionExitUnexpected(record: ExecutionRecord): boolean {
  if (record.exitCode === null) {
    return record.status !== "passed";
  }
  const allowed = record.expectedExitCodes.length > 0 ? record.expectedExitCodes : [0];
  return !allowed.includes(record.exitCode);
}

/**
 * 评估一组 ExecutionRecord 是否满足父级验证通过条件：
 * - 任意 requiredForVerification=true 的子执行若出现未在 expectedExitCodes 中的非零退出、
 *   failed/cancelled/running/unknown 或缺失退出码，父验证必败；
 * - 对显式声明的预期非零退出码（如 grep 无匹配 expectedExitCodes:[0,1]）保留原始 exitCode 并记录于 expectedNonzeroExecutionIds。
 */
export function evaluateExecutionVerification(
  records: readonly ExecutionRecord[],
): ExecutionVerificationEvaluation {
  const failedRequiredExecutionIds: string[] = [];
  const unexpectedNonzeroExecutionIds: string[] = [];
  const unknownRequiredExecutionIds: string[] = [];
  const expectedNonzeroExecutionIds: string[] = [];

  for (const rec of records) {
    const allowed = rec.expectedExitCodes.length > 0 ? rec.expectedExitCodes : [0];
    const isNonzero = rec.exitCode !== null && rec.exitCode !== 0;
    const isAllowedExit = rec.exitCode !== null && allowed.includes(rec.exitCode);

    if (isNonzero && isAllowedExit) {
      expectedNonzeroExecutionIds.push(rec.executionId);
      continue;
    }

    if (isNonzero && !isAllowedExit) {
      unexpectedNonzeroExecutionIds.push(rec.executionId);
    }

    if (!rec.requiredForVerification) {
      continue;
    }

    if (rec.status === "unknown" || rec.status === "running" || rec.exitCode === null) {
      unknownRequiredExecutionIds.push(rec.executionId);
      failedRequiredExecutionIds.push(rec.executionId);
    } else if (rec.status === "failed" || rec.status === "cancelled" || !isAllowedExit) {
      failedRequiredExecutionIds.push(rec.executionId);
    }
  }

  return {
    passed: failedRequiredExecutionIds.length === 0,
    failedRequiredExecutionIds,
    unexpectedNonzeroExecutionIds,
    unknownRequiredExecutionIds,
    expectedNonzeroExecutionIds,
  };
}

/**
 * 若外部父调用或摘要声称 passed=true，但实际子执行存在未预期非零退出或必需子命令失败，
 * 立即抛出 E_INNER_EXIT_LOST。
 */
export function assertExecutionVerificationConsistent(
  records: readonly ExecutionRecord[],
  claimedPassed: boolean,
): ExecutionVerificationEvaluation {
  const evalRes = evaluateExecutionVerification(records);
  if (claimedPassed && !evalRes.passed) {
    throw new DsccError(
      "E_INNER_EXIT_LOST",
      `父验证声称通过，但存在 ${evalRes.failedRequiredExecutionIds.length} 项必需子执行失败或未预期非零退出（${evalRes.failedRequiredExecutionIds.join(", ")}）`,
      { details: { ...evalRes } },
    );
  }
  return evalRes;
}

/** PR-4 / F07 受保护事件完整性守卫：严禁任何折叠逻辑跨决策/计划边界吞并或丢失受保护事件。 */
export function assertProtectedEventsPreserved(
  expectedProtectedIds: readonly string[],
  observedProtectedIds: readonly string[],
): void {
  const observed = new Set(observedProtectedIds);
  const missing = expectedProtectedIds.filter((id) => !observed.has(id));
  if (missing.length > 0) {
    throw new DsccError(
      "E_PROTECTED_EVENT_LOST",
      `受保护事件在折叠或投影过程中丢失（${missing.join(", ")}）`,
      { details: { missingProtectedIds: missing } },
    );
  }
}

/** PR-5 / F08 标识符完整性守卫：确认已知合法路径与代码符号在脱敏后逐字节完好。 */
export function assertKnownIdentifiersPreserved(
  redactedText: string,
  protectedIdentifiers: readonly string[],
): void {
  const corrupted = protectedIdentifiers.filter((id) => !redactedText.includes(id));
  if (corrupted.length > 0) {
    throw new DsccError(
      "E_IDENTIFIER_CORRUPTED",
      `脱敏损坏了已知合法路径或符号（${corrupted.join(", ")}）`,
      { details: { corruptedIdentifiers: corrupted } },
    );
  }
}

/** PR-5 / F08 凭据零泄漏守卫：确认脱敏产物中无明文凭据残留。 */
export function assertNoSecretLeaks(
  redactedText: string,
  forbiddenSecretSubstrings: readonly string[],
): void {
  const leaked = forbiddenSecretSubstrings.filter((secret) => redactedText.includes(secret));
  if (leaked.length > 0) {
    throw new DsccError(
      "E_SECRET_LEAK",
      `脱敏产物中检测到 ${leaked.length} 处明文凭据残留`,
      { details: { leakedCount: leaked.length } },
    );
  }
}
