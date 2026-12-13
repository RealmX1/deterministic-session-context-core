/**
 * DSCC 结构化错误类型与规范退出码（零 node:* 依赖，浏览器与 Node 通用）。
 * 严格遵循 TypeScript erasableSyntaxOnly。
 */

export type DsccExitCode = 1 | 2 | 3 | 4 | 5;

export type DsccErrorCode =
  // CLI / 参数错误 (exit 2)
  | "E_INVALID_CLI_ARGS"
  // 输入、协议、语义与可用性错误 (exit 3)
  | "E_EMPTY_INPUT"
  | "E_NO_RECORDS"
  | "E_UNKNOWN_DIALECT"
  | "E_NO_SEMANTIC_RECORDS"
  | "E_HARNESS_UNAVAILABLE"
  // 物化、完整性、缓存、身份、验证与保真度失败 (exit 4)
  | "E_EMPTY_L2"
  | "E_INDEX_MISMATCH"
  | "E_NO_MATERIALIZED_L2"
  | "E_BODY_COUNT_MISMATCH"
  | "E_INVALID_MANIFEST"
  | "E_LEGACY_CACHE_REJECTED"
  | "E_DIGEST_MISMATCH"
  | "E_DANGLING_REFERENCE"
  | "E_FINDING_ID_COLLISION"
  | "E_FINDING_DRIFT"
  | "E_DISAGREEMENT_LOST"
  | "E_INNER_EXIT_LOST"
  | "E_STEP_DUPLICATED"
  | "E_DENIAL_MISATTRIBUTED"
  | "E_PROTECTED_EVENT_LOST"
  | "E_IDENTIFIER_CORRUPTED"
  | "E_SECRET_LEAK"
  | "E_VETO_VIOLATION"
  | "E_STALE_RECEIPT"
  | "E_NONDETERMINISTIC_BUNDLE"
  | "E_NON_FINITE_NUMBER"
  // 必需来源缺失或未解决双源冲突 (exit 5)
  | "E_MISSING_REQUIRED_SOURCE"
  | "E_UNRESOLVED_SOURCE_CONFLICT";

export const DEFAULT_EXIT_CODE_BY_ERROR_CODE: Readonly<Record<DsccErrorCode, DsccExitCode>> = {
  E_INVALID_CLI_ARGS: 2,
  E_EMPTY_INPUT: 3,
  E_NO_RECORDS: 3,
  E_UNKNOWN_DIALECT: 3,
  E_NO_SEMANTIC_RECORDS: 3,
  E_HARNESS_UNAVAILABLE: 3,
  E_EMPTY_L2: 4,
  E_INDEX_MISMATCH: 4,
  E_NO_MATERIALIZED_L2: 4,
  E_BODY_COUNT_MISMATCH: 4,
  E_INVALID_MANIFEST: 4,
  E_LEGACY_CACHE_REJECTED: 4,
  E_DIGEST_MISMATCH: 4,
  E_DANGLING_REFERENCE: 4,
  E_FINDING_ID_COLLISION: 4,
  E_FINDING_DRIFT: 4,
  E_DISAGREEMENT_LOST: 4,
  E_INNER_EXIT_LOST: 4,
  E_STEP_DUPLICATED: 4,
  E_DENIAL_MISATTRIBUTED: 4,
  E_PROTECTED_EVENT_LOST: 4,
  E_IDENTIFIER_CORRUPTED: 4,
  E_SECRET_LEAK: 4,
  E_VETO_VIOLATION: 4,
  E_STALE_RECEIPT: 4,
  E_NONDETERMINISTIC_BUNDLE: 4,
  E_NON_FINITE_NUMBER: 4,
  E_MISSING_REQUIRED_SOURCE: 5,
  E_UNRESOLVED_SOURCE_CONFLICT: 5,
};

export class DsccError extends Error {
  readonly code: DsccErrorCode;
  readonly exitCode: DsccExitCode;
  readonly details: Record<string, unknown> | null;

  constructor(
    code: DsccErrorCode,
    message: string,
    options?: {
      exitCode?: DsccExitCode;
      details?: Record<string, unknown> | null;
      cause?: unknown;
    },
  ) {
    super(`${code}: ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DsccError";
    this.code = code;
    this.exitCode = options?.exitCode ?? DEFAULT_EXIT_CODE_BY_ERROR_CODE[code];
    this.details = options?.details ?? null;
  }
}

export function isDsccError(err: unknown): err is DsccError {
  return (
    err instanceof DsccError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "DsccError" &&
      typeof (err as { code?: unknown }).code === "string" &&
      typeof (err as { exitCode?: unknown }).exitCode === "number")
  );
}
