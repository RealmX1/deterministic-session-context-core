/**
 * 不抛错的提取观测包装入口（纯函数，零 node:* 依赖）。
 * 无论成功或任一阶段失败，都返回经白名单校验的 QualityFacts，不丢弃已完成阶段事实，
 * 严禁将调用方对象上的多余字段透传进事实，也绝不因非法数字/选项而向外抛错。
 */

import {
  fuseAntigravitySources,
  type AntigravityFusionInput,
} from "../adapters/antigravity-fusion.ts";
import { parseTranscriptWithAdapter } from "../adapters/detect-harness.ts";
import { DsccError, isDsccError } from "../core/errors.ts";
import { REDACTION_POLICY_VERSION } from "../core/redaction-and-noise.ts";
import {
  DSCC_PARSER_VERSION,
  type HarnessKind,
  type ProjectionOptions,
  type RawJsonlLineRecord,
  type SessionExtractionTrace,
  type TranscriptDialect,
} from "../core/schema.ts";
import { buildSessionExtractionTrace } from "../core/timeline-and-projections.ts";
import {
  QUALITY_FACTS_SCHEMA_VERSION,
  type FactBlock,
  type FailedStage,
  type FusionFacts,
  type LineIntakeFacts,
  type OutcomeFacts,
  type QualityFacts,
  type SourceQualityIdentity,
  type TraceFacts,
} from "./quality-facts.ts";
import {
  computeOptionsDigest,
  normalizeReplayOptions,
  SOURCE_ROLE_SET,
  type ReplayOptions,
  type SourceInputIdentity,
  type SourceRole,
} from "./replay-identity.ts";
import {
  analyzeJsonlLineIntakeFromText,
  summarizeFusion,
  summarizeLineIntakeFromRawLines,
  summarizeTrace,
} from "./summarize.ts";
import { assertQualityFacts } from "./validate-quality-facts.ts";

export type ExtractionInput =
  | {
      kind: "single";
      text: string;
      sourceFile: string;
      source: SourceInputIdentity;
    }
  | {
      kind: "antigravity_fusion";
      fusion: AntigravityFusionInput;
      sources: readonly SourceInputIdentity[];
    };

export type ObservedExtraction =
  | { ok: true; trace: SessionExtractionTrace; facts: QualityFacts }
  | { ok: false; error: unknown; facts: QualityFacts };

type FailedOutcome = Extract<OutcomeFacts, { status: "failed" }>;

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** 严格按白名单字段拷贝 SourceInputIdentity，防止宿主对象附加的 path 等字段污染事实或触发校验抛错。 */
function sanitizeSourceIdentity(src: SourceInputIdentity): SourceInputIdentity {
  if (
    !SOURCE_ROLE_SET.has(src.role) ||
    !Number.isInteger(src.ordinal) ||
    src.ordinal < 0 ||
    !Number.isInteger(src.byteLength) ||
    src.byteLength < 0 ||
    typeof src.byteDigest !== "string" ||
    !DIGEST_RE.test(src.byteDigest)
  ) {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      `非法的 SourceInputIdentity（role=${String(src.role)}, ordinal=${String(src.ordinal)}）`,
    );
  }
  return {
    role: src.role,
    ordinal: src.ordinal,
    byteLength: src.byteLength,
    byteDigest: src.byteDigest,
  };
}

function mapErrorCodeToStage(
  err: unknown,
  defaultStage: FailedStage,
): { stage: FailedStage; errorCode: FailedOutcome["errorCode"] } {
  if (isDsccError(err)) {
    if (
      err.code === "E_EMPTY_INPUT" ||
      err.code === "E_NO_RECORDS" ||
      err.code === "E_INVALID_CLI_ARGS" ||
      err.code === "E_NON_FINITE_NUMBER" ||
      err.code === "E_MISSING_REQUIRED_SOURCE"
    ) {
      return { stage: "preflight", errorCode: err.code };
    }
    if (err.code === "E_UNKNOWN_DIALECT") {
      return { stage: "dialect", errorCode: err.code };
    }
    return { stage: defaultStage, errorCode: err.code };
  }
  return { stage: defaultStage, errorCode: "unexpected_error" };
}

function resolveFusionSourceLineIntake(
  src: SourceInputIdentity,
  fusion: AntigravityFusionInput,
): FactBlock<LineIntakeFacts> {
  if (src.role === "antigravity_native" && src.ordinal === 0 && typeof fusion.nativeJsonl === "string") {
    return { state: "collected", value: analyzeJsonlLineIntakeFromText(fusion.nativeJsonl) };
  }
  if (src.role === "antigravity_stdout" && src.ordinal === 0 && typeof fusion.stdoutJsonl === "string") {
    return { state: "collected", value: analyzeJsonlLineIntakeFromText(fusion.stdoutJsonl) };
  }
  if (src.role === "antigravity_resume_stdout" && fusion.resumeInvocations) {
    const resume = fusion.resumeInvocations[src.ordinal];
    if (resume && typeof resume.stdoutJsonl === "string") {
      return { state: "collected", value: analyzeJsonlLineIntakeFromText(resume.stdoutJsonl) };
    }
  }
  return { state: "not_applicable" };
}

function validateFusionSourcesCompleteness(
  fusion: AntigravityFusionInput,
  sources: readonly SourceInputIdentity[],
): void {
  const seenKeys = new Set<string>();
  for (const s of sources) {
    const key = `${s.role}#${s.ordinal}`;
    if (seenKeys.has(key)) {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        `多源融合 sources 清单存在重复条目：${key}`,
      );
    }
    seenKeys.add(key);
  }

  const requiredSet = new Set<string>();
  const addReq = (role: SourceRole, ordinal: number): void => {
    requiredSet.add(`${role}#${ordinal}`);
  };
  if (typeof fusion.nativeJsonl === "string" && fusion.nativeJsonl.trim().length > 0) {
    addReq("antigravity_native", 0);
  }
  if (typeof fusion.stdoutJsonl === "string" && fusion.stdoutJsonl.trim().length > 0) {
    addReq("antigravity_stdout", 0);
  }
  if (typeof fusion.stderrText === "string" && fusion.stderrText.length > 0) {
    addReq("antigravity_stderr", 0);
  }
  if (fusion.meta !== undefined) {
    addReq("antigravity_meta", 0);
  }
  if (fusion.settings !== undefined && fusion.settings !== null) {
    addReq("antigravity_settings", 0);
  }
  for (let i = 0; i < (fusion.resumeInvocations ?? []).length; i += 1) {
    const r = fusion.resumeInvocations![i]!;
    if (typeof r.stdoutJsonl === "string" && r.stdoutJsonl.trim().length > 0) {
      addReq("antigravity_resume_stdout", i);
    }
    if (typeof r.stderrText === "string" && r.stderrText.length > 0) {
      addReq("antigravity_resume_stderr", i);
    }
    if (r.meta !== undefined) {
      addReq("antigravity_resume_meta", i);
    }
  }

  for (const reqKey of requiredSet) {
    if (!seenKeys.has(reqKey)) {
      throw new DsccError(
        "E_MISSING_REQUIRED_SOURCE",
        `多源融合 sources 清单缺少已提供输入对应的身份记录：${reqKey}`,
      );
    }
  }
  for (const extraKey of seenKeys) {
    if (!requiredSet.has(extraKey)) {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        `多源融合 sources 清单包含未在 fusion 输入中提供或序号非法的来源：${extraKey}`,
      );
    }
  }
}

/** 轻量计算副来源已解析输出的行分类（仅按非 system_event draftItems 标记 mapped，避免全量投影/脱敏开销）。 */
function classifySecondaryParsedRawLines(
  parsed: { rawLines: readonly RawJsonlLineRecord[]; draftItems: readonly { kind: string; rawLineNumbers: readonly number[] }[] },
): RawJsonlLineRecord[] {
  const mappedLineSet = new Set<number>();
  for (const draft of parsed.draftItems) {
    if (draft.kind !== "system_event") {
      for (const ln of draft.rawLineNumbers) {
        mappedLineSet.add(ln);
      }
    }
  }
  return parsed.rawLines.map((line) =>
    mappedLineSet.has(line.lineNumber)
      ? { ...line, classification: "mapped" as const }
      : line,
  );
}

export function observeExtraction(request: {
  input: ExtractionInput;
  requestedHarness: HarnessKind | "auto";
  projection?: ProjectionOptions;
  materialization?: ReplayOptions["materialization"];
}): ObservedExtraction {
  const defaultReplayOptions = normalizeReplayOptions("auto", undefined, null);
  let optionsDigest = computeOptionsDigest(defaultReplayOptions);
  const materializationRequested = request.materialization != null;

  let currentStage: FailedStage = "preflight";
  let sourceFacts: SourceQualityIdentity[] = [];
  let dialectBlock: FactBlock<{ harness: HarnessKind; dialect: TranscriptDialect }> = {
    state: "not_reached",
  };
  let fusionBlock: FactBlock<FusionFacts> =
    request.input.kind === "single" ? { state: "not_applicable" } : { state: "not_reached" };
  let traceBlock: FactBlock<TraceFacts> = { state: "not_reached" };

  try {
    const replayOptions = normalizeReplayOptions(
      request.requestedHarness,
      request.projection,
      request.materialization ?? null,
    );
    optionsDigest = computeOptionsDigest(replayOptions);

    if (request.input.kind === "single") {
      const cleanSource = sanitizeSourceIdentity(request.input.source);
      const { text, sourceFile } = request.input;
      currentStage = "adapter_parse";
      const parsed = parseTranscriptWithAdapter(text, request.requestedHarness, sourceFile);

      // 复用已解析的 rawLines 统计行摄入，避免 happy-path 二次 JSON.parse
      sourceFacts = [
        {
          ...cleanSource,
          lines: {
            state: "collected",
            value: summarizeLineIntakeFromRawLines(parsed.rawLines, text.endsWith("\n")),
          },
        },
      ];
      dialectBlock = {
        state: "collected",
        value: {
          harness: parsed.harness,
          dialect: parsed.dialect ?? "unknown_dialect",
        },
      };

      currentStage = "projection";
      const trace = buildSessionExtractionTrace(parsed, request.projection);
      traceBlock = { state: "collected", value: summarizeTrace(trace) };

      const facts: QualityFacts = {
        factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
        parserVersion: trace.metadata.parserVersion,
        redactionPolicyVersion: REDACTION_POLICY_VERSION,
        optionsDigest,
        outcome: { status: "completed", reached: "projection" },
        sources: sourceFacts,
        dialect: dialectBlock,
        fusion: fusionBlock,
        trace: traceBlock,
        bundle: materializationRequested ? { state: "not_collected" } : { state: "not_applicable" },
        envelopeShape: { state: "not_collected" },
      };
      assertQualityFacts(facts);
      return { ok: true, trace, facts };
    }

    // antigravity_fusion 多源融合路径
    const cleanSources = request.input.sources.map(sanitizeSourceIdentity);
    sourceFacts = cleanSources.map((src) => ({
      ...src,
      lines: { state: "not_reached" as const },
    }));
    if (request.requestedHarness !== "auto" && request.requestedHarness !== "antigravity") {
      throw new DsccError(
        "E_INVALID_CLI_ARGS",
        `antigravity_fusion 输入不兼容 requestedHarness="${request.requestedHarness}"`,
      );
    }
    validateFusionSourcesCompleteness(request.input.fusion, cleanSources);

    const { fusion } = request.input;
    currentStage = "fusion";
    const fused = fuseAntigravitySources(fusion);
    fusionBlock = { state: "collected", value: summarizeFusion(fused) };
    dialectBlock = {
      state: "collected",
      value: {
        harness: fused.parsedOutput.harness,
        dialect: fused.parsedOutput.dialect ?? "antigravity.native.v1",
      },
    };

    // 复用融合已解析的 rawLines 构造各 JSONL 来源行摄入，避免重复全文 JSON.parse
    const secondaryList = fused.secondaryParsedOutputs ?? [];
    const hasNative = typeof fusion.nativeJsonl === "string" && fusion.nativeJsonl.trim().length > 0;
    const hasStdout = typeof fusion.stdoutJsonl === "string" && fusion.stdoutJsonl.trim().length > 0;
    let secResumeIdx = hasNative && hasStdout ? 1 : 0;
    const resumeParsedByOrdinal = new Map<number, typeof fused.parsedOutput>();
    for (let i = 0; i < (fusion.resumeInvocations ?? []).length; i += 1) {
      const r = fusion.resumeInvocations![i]!;
      if (typeof r.stdoutJsonl === "string" && r.stdoutJsonl.trim().length > 0) {
        const secOut = secondaryList[secResumeIdx];
        if (secOut) resumeParsedByOrdinal.set(i, secOut);
        secResumeIdx += 1;
      }
    }

    sourceFacts = cleanSources.map((src) => {
      if (src.role === "antigravity_native" && src.ordinal === 0 && hasNative) {
        return {
          ...src,
          lines: {
            state: "collected",
            value: summarizeLineIntakeFromRawLines(
              fused.parsedOutput.rawLines,
              fusion.nativeJsonl!.endsWith("\n"),
            ),
          },
        };
      }
      if (src.role === "antigravity_stdout" && src.ordinal === 0 && hasStdout) {
        const stdoutParsed = hasNative ? secondaryList[0] : fused.parsedOutput;
        if (stdoutParsed) {
          return {
            ...src,
            lines: {
              state: "collected",
              value: summarizeLineIntakeFromRawLines(
                stdoutParsed.rawLines,
                fusion.stdoutJsonl!.endsWith("\n"),
              ),
            },
          };
        }
      }
      if (src.role === "antigravity_resume_stdout") {
        const rParsed = resumeParsedByOrdinal.get(src.ordinal);
        const rText = fusion.resumeInvocations?.[src.ordinal]?.stdoutJsonl;
        if (rParsed && typeof rText === "string") {
          return {
            ...src,
            lines: {
              state: "collected",
              value: summarizeLineIntakeFromRawLines(rParsed.rawLines, rText.endsWith("\n")),
            },
          };
        }
      }
      return { ...src, lines: resolveFusionSourceLineIntake(src, fusion) };
    });

    currentStage = "projection";
    const trace = buildSessionExtractionTrace(fused.parsedOutput, request.projection);
    const secondaryRawLines: RawJsonlLineRecord[] = [];
    for (const sec of secondaryList) {
      secondaryRawLines.push(...classifySecondaryParsedRawLines(sec));
    }
    traceBlock = { state: "collected", value: summarizeTrace(trace, secondaryRawLines) };

    const facts: QualityFacts = {
      factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
      parserVersion: trace.metadata.parserVersion,
      redactionPolicyVersion: REDACTION_POLICY_VERSION,
      optionsDigest,
      outcome: { status: "completed", reached: "projection" },
      sources: sourceFacts,
      dialect: dialectBlock,
      fusion: fusionBlock,
      trace: traceBlock,
      bundle: materializationRequested ? { state: "not_collected" } : { state: "not_applicable" },
      envelopeShape: { state: "not_collected" },
    };
    assertQualityFacts(facts);
    return { ok: true, trace, facts };
  } catch (err) {
    if (request.input.kind === "single" && sourceFacts.length === 0) {
      try {
        const cleanSource = sanitizeSourceIdentity(request.input.source);
        sourceFacts = [
          {
            ...cleanSource,
            lines: {
              state: "collected",
              value: analyzeJsonlLineIntakeFromText(request.input.text),
            },
          },
        ];
      } catch {
        sourceFacts = [];
      }
    }

    const mapped = mapErrorCodeToStage(err, currentStage);
    const facts: QualityFacts = {
      factsSchemaVersion: QUALITY_FACTS_SCHEMA_VERSION,
      parserVersion: DSCC_PARSER_VERSION,
      redactionPolicyVersion: REDACTION_POLICY_VERSION,
      optionsDigest,
      outcome: {
        status: "failed",
        stage: mapped.stage,
        errorCode: mapped.errorCode,
      },
      sources: sourceFacts,
      dialect: dialectBlock,
      fusion: fusionBlock,
      trace: traceBlock,
      bundle: materializationRequested ? { state: "not_reached" } : { state: "not_applicable" },
      envelopeShape: { state: "not_collected" },
    };
    assertQualityFacts(facts);
    return { ok: false, error: err, facts };
  }
}
