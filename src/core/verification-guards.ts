/**
 * 发布完整性闸门（PR-1 assertPublishable）、保真度可空比率计算，
 * 以及 Stage D 不可折叠契约的轻量纯函数守卫接口预留（Veto / Tree Receipt，零 node:* 依赖）。
 */

import { DsccError } from "./errors.ts";
import type { Digest } from "./schema.ts";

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
