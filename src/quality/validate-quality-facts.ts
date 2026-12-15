/**
 * QualityFacts 运行时白名单校验器（纯函数，零 node:* 依赖）。
 * 严拒未知键、非法枚举值、非法摘要格式与负/非整数计数，确保零原文内容泄漏进事实。
 */

import {
  DISPOSITION_REASON_CODE_SET,
  RAW_LINE_CLASSIFICATIONS,
} from "../core/disposition-reason-codes.ts";
import { DEFAULT_EXIT_CODE_BY_ERROR_CODE } from "../core/errors.ts";
import type { QualityFacts } from "./quality-facts.ts";
import { SOURCE_ROLE_SET } from "./replay-identity.ts";

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[A-Za-z0-9.-]+)?$/;

const HARNESS_SET = new Set(["claude", "codex", "antigravity", "kimi", "omp"]);
const DIALECT_SET = new Set([
  "claude.native.v1",
  "claude.stream-json.v1",
  "codex.rollout.v2",
  "codex.exec-json.v1",
  "antigravity.native.v1",
  "antigravity.stream-json.v1",
  "kimi.wire.v1",
  "omp.session.v1",
  "unknown_dialect",
]);
const CLASSIFICATION_SET = new Set<string>(RAW_LINE_CLASSIFICATIONS);
const DISPOSITION_SET = new Set([
  "kept_level0",
  "folded_level1_narrative",
  "folded_level1_skeleton_level2_body",
  "folded_opaque_reasoning",
  "removed_noise_or_meta",
  "removed_duplicate_envelope",
]);
const ITEM_KIND_SET = new Set([
  "user_prompt",
  "structured_user_decision",
  "plan_lifecycle_event",
  "tool_rejection_event",
  "assistant_message",
  "tool_step",
  "reasoning_block",
  "opaque_reasoning_span",
  "system_event",
]);
const EXEC_STATUS_SET = new Set(["running", "passed", "failed", "cancelled", "unknown"]);
const CONFLICT_KIND_SET = new Set([
  "terminal_state_mismatch",
  "session_id_mismatch",
  "step_key_reuse",
  "incompatible_step_terminals",
  "missing_required_source",
]);
const INTENT_CHANNEL_SET = new Set([
  "typed_user_prompt",
  "structured_question_selected_option",
  "structured_question_free_text_note",
  "plan_rejection_followup_instruction",
  "plan_acceptance_sidelong_endorsement",
  "tool_use_rejection",
  "agent_posed_decision_question_with_options",
  "plan_rejection_repudiated_plan_body",
  "user_maintained_agent_instruction_file_section",
  "agent_proposed_plan_body_without_recorded_user_verdict",
  "programmatic_prompt_injection_declared_by_delivery_layer",
]);
const L2_KIND_SET = new Set([
  "tool_step",
  "reasoning_block",
  "narrative_overflow",
  "source_evidence",
]);
const DENIAL_CAUSE_SET = new Set([
  "config_allowlist",
  "sandbox",
  "network",
  "user_reject",
  "unresolved_denial",
]);
const FAILED_STAGE_SET = new Set([
  "acquire",
  "preflight",
  "dialect",
  "adapter_parse",
  "fusion",
  "projection",
  "materialize",
  "verify",
  "publish",
]);
const MAT_STAGE_SET = new Set([
  "precondition",
  "budget_plan",
  "protected_reachability",
  "staging_write",
  "verify",
  "publish",
  "published",
]);
const ERROR_CODE_SET = new Set([
  ...Object.keys(DEFAULT_EXIT_CODE_BY_ERROR_CODE),
  "file_missing",
  "permission_denied",
  "read_error",
  "unexpected_error",
]);

function fail(path: string, reason: string): never {
  throw new Error(`Invalid QualityFacts at ${path}: ${reason}`);
}

function assertPlainObject(
  value: unknown,
  path: string,
  allowedKeys: ReadonlySet<string>,
  requiredKeys?: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "expected plain object");
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      fail(`${path}.${key}`, "unknown key rejected by whitelist");
    }
  }
  if (requiredKeys) {
    for (const req of requiredKeys) {
      if (!(req in obj)) {
        fail(`${path}.${req}`, "missing required key");
      }
    }
  }
  return obj;
}

function assertNonNegInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    fail(path, `expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

function assertBool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    fail(path, `expected boolean, got ${typeof value}`);
  }
  return value;
}

function assertDigest(value: unknown, path: string): string {
  if (typeof value !== "string" || !DIGEST_RE.test(value)) {
    fail(path, `invalid sha256 digest format`);
  }
  return value;
}

function assertEnum(value: unknown, set: ReadonlySet<string>, path: string): string {
  if (typeof value !== "string" || !set.has(value)) {
    fail(path, `invalid enum value "${String(value)}"`);
  }
  return value;
}

function assertSparseCounts(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  path: string,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "expected sparse counts object");
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!allowedKeys.has(k)) {
      fail(`${path}.${k}`, `key not in closed enum whitelist`);
    }
    assertNonNegInt(v, `${path}.${k}`);
  }
}

function assertFactBlock(
  value: unknown,
  path: string,
  validateValue: (v: unknown, p: string) => void,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "expected FactBlock object");
  }
  const obj = value as Record<string, unknown>;
  const state = obj.state;
  if (state === "not_applicable" || state === "not_reached" || state === "not_collected") {
    assertPlainObject(obj, path, new Set(["state"]), ["state"]);
    return;
  }
  if (state === "collected") {
    assertPlainObject(obj, path, new Set(["state", "value"]), ["state", "value"]);
    validateValue(obj.value, `${path}.value`);
    return;
  }
  fail(`${path}.state`, `invalid FactBlock state "${String(state)}"`);
}

function validateLineIntake(value: unknown, path: string): void {
  const obj = assertPlainObject(
    value,
    path,
    new Set(["nonBlank", "jsonObject", "nonObjectJson", "malformed", "trailingPartialLine"]),
    ["nonBlank", "jsonObject", "nonObjectJson", "malformed", "trailingPartialLine"],
  );
  assertNonNegInt(obj.nonBlank, `${path}.nonBlank`);
  assertNonNegInt(obj.jsonObject, `${path}.jsonObject`);
  assertNonNegInt(obj.nonObjectJson, `${path}.nonObjectJson`);
  assertNonNegInt(obj.malformed, `${path}.malformed`);
  assertBool(obj.trailingPartialLine, `${path}.trailingPartialLine`);
}

function validateTraceFacts(value: unknown, path: string): void {
  const obj = assertPlainObject(
    value,
    path,
    new Set([
      "linesByClassification",
      "linesByDisposition",
      "linesByReasonCode",
      "unrecognizedContentBlocks",
      "itemsByKind",
      "toolStepsWithoutResult",
      "executionsByStatus",
      "unresolvedConflictsByKind",
      "intentSignalsByChannel",
      "userPromptsHidden",
      "level2ByKind",
      "traceSemanticDigest",
    ]),
    [
      "linesByClassification",
      "linesByDisposition",
      "linesByReasonCode",
      "unrecognizedContentBlocks",
      "itemsByKind",
      "toolStepsWithoutResult",
      "executionsByStatus",
      "unresolvedConflictsByKind",
      "intentSignalsByChannel",
      "userPromptsHidden",
      "level2ByKind",
      "traceSemanticDigest",
    ],
  );
  assertSparseCounts(obj.linesByClassification, CLASSIFICATION_SET, `${path}.linesByClassification`);
  assertSparseCounts(obj.linesByDisposition, DISPOSITION_SET, `${path}.linesByDisposition`);
  assertSparseCounts(obj.linesByReasonCode, DISPOSITION_REASON_CODE_SET, `${path}.linesByReasonCode`);
  assertNonNegInt(obj.unrecognizedContentBlocks, `${path}.unrecognizedContentBlocks`);
  assertSparseCounts(obj.itemsByKind, ITEM_KIND_SET, `${path}.itemsByKind`);
  assertNonNegInt(obj.toolStepsWithoutResult, `${path}.toolStepsWithoutResult`);
  assertSparseCounts(obj.executionsByStatus, EXEC_STATUS_SET, `${path}.executionsByStatus`);
  assertSparseCounts(obj.unresolvedConflictsByKind, CONFLICT_KIND_SET, `${path}.unresolvedConflictsByKind`);
  assertSparseCounts(obj.intentSignalsByChannel, INTENT_CHANNEL_SET, `${path}.intentSignalsByChannel`);
  const hidden = assertPlainObject(
    obj.userPromptsHidden,
    `${path}.userPromptsHidden`,
    new Set(["declaredProgrammatic", "detectorRecommended", "pureAcknowledgement"]),
    ["declaredProgrammatic", "detectorRecommended", "pureAcknowledgement"],
  );
  assertNonNegInt(hidden.declaredProgrammatic, `${path}.userPromptsHidden.declaredProgrammatic`);
  assertNonNegInt(hidden.detectorRecommended, `${path}.userPromptsHidden.detectorRecommended`);
  assertNonNegInt(hidden.pureAcknowledgement, `${path}.userPromptsHidden.pureAcknowledgement`);
  assertSparseCounts(obj.level2ByKind, L2_KIND_SET, `${path}.level2ByKind`);
  assertDigest(obj.traceSemanticDigest, `${path}.traceSemanticDigest`);
}

function validateFusionFacts(value: unknown, path: string): void {
  const obj = assertPlainObject(
    value,
    path,
    new Set(["logicalToolSteps", "capabilityDenialsByCause", "humanToolRejections"]),
    ["logicalToolSteps", "capabilityDenialsByCause", "humanToolRejections"],
  );
  assertNonNegInt(obj.logicalToolSteps, `${path}.logicalToolSteps`);
  assertSparseCounts(obj.capabilityDenialsByCause, DENIAL_CAUSE_SET, `${path}.capabilityDenialsByCause`);
  assertNonNegInt(obj.humanToolRejections, `${path}.humanToolRejections`);
}

function validateLevel2Progress(value: unknown, path: string): void {
  const l2 = assertPlainObject(
    value,
    path,
    new Set(["candidates", "verified", "omittedByBudget", "failed", "unchecked"]),
    ["candidates", "verified", "omittedByBudget", "failed", "unchecked"],
  );
  const c = assertNonNegInt(l2.candidates, `${path}.candidates`);
  const v = assertNonNegInt(l2.verified, `${path}.verified`);
  const o = assertNonNegInt(l2.omittedByBudget, `${path}.omittedByBudget`);
  const f = assertNonNegInt(l2.failed, `${path}.failed`);
  const u = assertNonNegInt(l2.unchecked, `${path}.unchecked`);
  if (v + o + f + u !== c) {
    fail(path, `four-state sum (${v + o + f + u}) != candidates (${c})`);
  }
}

function validateBundleFacts(value: unknown, path: string): void {
  const obj = assertPlainObject(
    value,
    path,
    new Set([
      "stage",
      "maxTotalBytes",
      "allowUnresolvedConflicts",
      "level2",
      "level2ByKind",
      "level2OmittedByKind",
      "bytesByPart",
      "trimming",
      "protectedSignals",
      "bundleSemanticDigest",
    ]),
    [
      "stage",
      "maxTotalBytes",
      "allowUnresolvedConflicts",
      "level2",
      "level2ByKind",
      "level2OmittedByKind",
      "bytesByPart",
      "trimming",
      "protectedSignals",
      "bundleSemanticDigest",
    ],
  );
  assertEnum(obj.stage, MAT_STAGE_SET, `${path}.stage`);
  assertNonNegInt(obj.maxTotalBytes, `${path}.maxTotalBytes`);
  assertBool(obj.allowUnresolvedConflicts, `${path}.allowUnresolvedConflicts`);
  if ((obj.level2 === null) !== (obj.level2ByKind === null)) {
    fail(path, "level2 and level2ByKind must be either both null or both populated");
  }
  if (obj.level2 !== null) {
    validateLevel2Progress(obj.level2, `${path}.level2`);
  }
  if (obj.level2ByKind !== null) {
    if (
      typeof obj.level2ByKind !== "object" ||
      obj.level2ByKind === null ||
      Array.isArray(obj.level2ByKind)
    ) {
      fail(`${path}.level2ByKind`, "expected object or null");
    }
    const sums = { candidates: 0, verified: 0, omittedByBudget: 0, failed: 0, unchecked: 0 };
    for (const [k, v] of Object.entries(obj.level2ByKind as Record<string, unknown>)) {
      if (!L2_KIND_SET.has(k)) {
        fail(`${path}.level2ByKind.${k}`, "key not in L2 kind whitelist");
      }
      validateLevel2Progress(v, `${path}.level2ByKind.${k}`);
      const kv = v as Record<string, number>;
      sums.candidates += kv.candidates!;
      sums.verified += kv.verified!;
      sums.omittedByBudget += kv.omittedByBudget!;
      sums.failed += kv.failed!;
      sums.unchecked += kv.unchecked!;
    }
    const total = obj.level2 as Record<string, number>;
    if (
      sums.candidates !== total.candidates ||
      sums.verified !== total.verified ||
      sums.omittedByBudget !== total.omittedByBudget ||
      sums.failed !== total.failed ||
      sums.unchecked !== total.unchecked
    ) {
      fail(`${path}.level2ByKind`, "sum across kinds does not equal total level2 progress");
    }
  }
  assertSparseCounts(obj.level2OmittedByKind, L2_KIND_SET, `${path}.level2OmittedByKind`);
  if (obj.bytesByPart !== null) {
    const bp = assertPlainObject(
      obj.bytesByPart,
      `${path}.bytesByPart`,
      new Set(["level0", "intent", "level1", "level2", "manifest"]),
      ["level0", "intent", "level1", "level2", "manifest"],
    );
    assertNonNegInt(bp.level0, `${path}.bytesByPart.level0`);
    assertNonNegInt(bp.intent, `${path}.bytesByPart.intent`);
    assertNonNegInt(bp.level1, `${path}.bytesByPart.level1`);
    assertNonNegInt(bp.level2, `${path}.bytesByPart.level2`);
    assertNonNegInt(bp.manifest, `${path}.bytesByPart.manifest`);
  }
  if (obj.trimming !== null) {
    const tr = assertPlainObject(
      obj.trimming,
      `${path}.trimming`,
      new Set([
        "level0EntriesTrimmed",
        "level0BytesTrimmed",
        "intentSignalsTruncated",
        "intentSignalsDropped",
        "level1GroupsTrimmed",
        "level2BodiesTrimmed",
      ]),
      [
        "level0EntriesTrimmed",
        "level0BytesTrimmed",
        "intentSignalsTruncated",
        "intentSignalsDropped",
        "level1GroupsTrimmed",
        "level2BodiesTrimmed",
      ],
    );
    assertNonNegInt(tr.level0EntriesTrimmed, `${path}.trimming.level0EntriesTrimmed`);
    assertNonNegInt(tr.level0BytesTrimmed, `${path}.trimming.level0BytesTrimmed`);
    assertNonNegInt(tr.intentSignalsTruncated, `${path}.trimming.intentSignalsTruncated`);
    assertNonNegInt(tr.intentSignalsDropped, `${path}.trimming.intentSignalsDropped`);
    assertNonNegInt(tr.level1GroupsTrimmed, `${path}.trimming.level1GroupsTrimmed`);
    assertNonNegInt(tr.level2BodiesTrimmed, `${path}.trimming.level2BodiesTrimmed`);
  }
  if (obj.protectedSignals !== null) {
    const ps = assertPlainObject(
      obj.protectedSignals,
      `${path}.protectedSignals`,
      new Set(["expected", "intact", "truncated", "lost", "latestInLevel0"]),
      ["expected", "intact", "truncated", "lost", "latestInLevel0"],
    );
    const e = assertNonNegInt(ps.expected, `${path}.protectedSignals.expected`);
    const i = assertNonNegInt(ps.intact, `${path}.protectedSignals.intact`);
    const t = assertNonNegInt(ps.truncated, `${path}.protectedSignals.truncated`);
    const l = assertNonNegInt(ps.lost, `${path}.protectedSignals.lost`);
    if (i + t + l !== e) {
      fail(`${path}.protectedSignals`, `sum (${i + t + l}) != expected (${e})`);
    }
    assertBool(ps.latestInLevel0, `${path}.protectedSignals.latestInLevel0`);
  }
  if (obj.bundleSemanticDigest !== null) {
    assertDigest(obj.bundleSemanticDigest, `${path}.bundleSemanticDigest`);
  }
}

function validateEnvelopeShapeFacts(value: unknown, path: string): void {
  const obj = assertPlainObject(
    value,
    path,
    new Set(["shapeDigests", "overflowCount"]),
    ["shapeDigests", "overflowCount"],
  );
  if (!Array.isArray(obj.shapeDigests)) {
    fail(`${path}.shapeDigests`, "expected array of sha256 digests");
  }
  for (let i = 0; i < obj.shapeDigests.length; i += 1) {
    assertDigest(obj.shapeDigests[i], `${path}.shapeDigests[${i}]`);
  }
  assertNonNegInt(obj.overflowCount, `${path}.overflowCount`);
}

export function assertQualityFacts(value: unknown): asserts value is QualityFacts {
  const root = assertPlainObject(
    value,
    "$",
    new Set([
      "factsSchemaVersion",
      "parserVersion",
      "redactionPolicyVersion",
      "optionsDigest",
      "outcome",
      "sources",
      "dialect",
      "fusion",
      "trace",
      "bundle",
      "envelopeShape",
    ]),
    [
      "factsSchemaVersion",
      "parserVersion",
      "redactionPolicyVersion",
      "optionsDigest",
      "outcome",
      "sources",
      "dialect",
      "fusion",
      "trace",
      "bundle",
      "envelopeShape",
    ],
  );

  if (root.factsSchemaVersion !== 1) {
    fail("$.factsSchemaVersion", `expected 1, got ${String(root.factsSchemaVersion)}`);
  }
  if (typeof root.parserVersion !== "string" || !VERSION_RE.test(root.parserVersion)) {
    fail("$.parserVersion", "invalid semver version");
  }
  if (
    typeof root.redactionPolicyVersion !== "string" ||
    !VERSION_RE.test(root.redactionPolicyVersion)
  ) {
    fail("$.redactionPolicyVersion", "invalid version");
  }
  assertDigest(root.optionsDigest, "$.optionsDigest");

  // outcome
  if (typeof root.outcome !== "object" || root.outcome === null || Array.isArray(root.outcome)) {
    fail("$.outcome", "expected object");
  }
  const outcomeObj = root.outcome as Record<string, unknown>;
  if (outcomeObj.status === "completed") {
    assertPlainObject(outcomeObj, "$.outcome", new Set(["status", "reached"]), ["status", "reached"]);
    assertEnum(outcomeObj.reached, new Set(["projection", "publish"]), "$.outcome.reached");
  } else if (outcomeObj.status === "failed") {
    assertPlainObject(
      outcomeObj,
      "$.outcome",
      new Set(["status", "stage", "errorCode"]),
      ["status", "stage", "errorCode"],
    );
    assertEnum(outcomeObj.stage, FAILED_STAGE_SET, "$.outcome.stage");
    assertEnum(outcomeObj.errorCode, ERROR_CODE_SET, "$.outcome.errorCode");
  } else {
    fail("$.outcome.status", `invalid outcome status "${String(outcomeObj.status)}"`);
  }

  // sources
  if (!Array.isArray(root.sources)) {
    fail("$.sources", "expected array");
  }
  for (let i = 0; i < root.sources.length; i += 1) {
    const src = assertPlainObject(
      root.sources[i],
      `$.sources[${i}]`,
      new Set(["role", "ordinal", "byteLength", "byteDigest", "lines"]),
      ["role", "ordinal", "byteLength", "byteDigest", "lines"],
    );
    assertEnum(src.role, SOURCE_ROLE_SET, `$.sources[${i}].role`);
    assertNonNegInt(src.ordinal, `$.sources[${i}].ordinal`);
    assertNonNegInt(src.byteLength, `$.sources[${i}].byteLength`);
    assertDigest(src.byteDigest, `$.sources[${i}].byteDigest`);
    assertFactBlock(src.lines, `$.sources[${i}].lines`, validateLineIntake);
  }

  // dialect
  assertFactBlock(root.dialect, "$.dialect", (v, p) => {
    const d = assertPlainObject(v, p, new Set(["harness", "dialect"]), ["harness", "dialect"]);
    assertEnum(d.harness, HARNESS_SET, `${p}.harness`);
    assertEnum(d.dialect, DIALECT_SET, `${p}.dialect`);
  });

  // fusion, trace, bundle, envelopeShape
  assertFactBlock(root.fusion, "$.fusion", validateFusionFacts);
  assertFactBlock(root.trace, "$.trace", validateTraceFacts);
  assertFactBlock(root.bundle, "$.bundle", validateBundleFacts);
  assertFactBlock(root.envelopeShape, "$.envelopeShape", validateEnvelopeShapeFacts);
}
