/**
 * 质量指标口径与归约器（纯函数，零 node:* 依赖）。
 * 严格遵循：零分母为 null（显示 N/A）、尾部半截行不抬高失败率、
 * 五家 harness 不合并平均、样本 < 20 标记仅计计数、按 kind 的 L2 兑现率只从已物化事实计算。
 */

import type { HarnessKind, Level2HeavyItem } from "../core/schema.ts";
import type { QualityFacts } from "./quality-facts.ts";

export interface RatioMetric {
  numerator: number;
  denominator: number;
  /** denominator === 0 时恒为 null（展示为 N/A），永不伪装为 0 或 1。 */
  rate: number | null;
}

export function makeRatioMetric(numerator: number, denominator: number): RatioMetric {
  return {
    numerator,
    denominator,
    rate: denominator > 0 ? numerator / denominator : null,
  };
}

export interface SingleSessionLineRates {
  /** 解析失败率：(malformed + nonObjectJson) / (nonBlank - trailingPartialLines) */
  parseFailureRate: RatioMetric;
  /** 全输入映射率：mapped / nonBlank */
  overallMappingRate: RatioMetric;
  /** 条件映射率：mapped / jsonObject */
  conditionalMappingRate: RatioMetric;
  /** 未认领行率（漂移主指标）：unclassified / nonBlank */
  unclassifiedLineRate: RatioMetric;
}

export function computeSingleSessionLineRates(facts: QualityFacts): SingleSessionLineRates {
  let nonBlank = 0;
  let completedNonBlank = 0;
  let jsonObject = 0;
  let nonObjectJson = 0;
  let malformed = 0;

  for (const src of facts.sources) {
    if (src.lines.state === "collected") {
      const partialCount = src.lines.value.trailingPartialLine ? 1 : 0;
      nonBlank += src.lines.value.nonBlank;
      completedNonBlank += Math.max(0, src.lines.value.nonBlank - partialCount);
      jsonObject += src.lines.value.jsonObject;
      nonObjectJson += src.lines.value.nonObjectJson;
      malformed += src.lines.value.malformed;
    }
  }

  const mapped =
    facts.trace.state === "collected" ? (facts.trace.value.linesByClassification.mapped ?? 0) : 0;
  const unclassified =
    facts.trace.state === "collected"
      ? (facts.trace.value.linesByClassification.unclassified ?? 0)
      : 0;

  return {
    parseFailureRate: makeRatioMetric(malformed + nonObjectJson, completedNonBlank),
    overallMappingRate: makeRatioMetric(mapped, nonBlank),
    conditionalMappingRate: makeRatioMetric(mapped, jsonObject),
    unclassifiedLineRate: makeRatioMetric(unclassified, nonBlank),
  };
}

export interface Level2KindRealizationSummary {
  candidates: number;
  verified: number;
  omittedByBudget: number;
  failed: number;
  unchecked: number;
  realizationRate: RatioMetric;
}

export interface HarnessQualityMetricsSummary {
  harness: HarnessKind | "unknown";
  sampleCount: number;
  /** 样本量 < 20 时按口径仅宜展示计数而不宜解读比率。 */
  smallSampleCountsOnly: boolean;
  completedCount: number;
  failedCount: number;
  parseFailureRate: RatioMetric;
  trailingPartialLineSessions: number;
  unclassifiedLineRate: RatioMetric;
  unrecognizedContentBlocks: number;
  overallMappingRate: RatioMetric;
  conditionalMappingRate: RatioMetric;
  toolStepsWithoutResultRate: RatioMetric;
  unresolvedConflictSessions: number;
  fallbackSourceEvidenceOnlySessions: number;
  protectedSignalTruncationRate: RatioMetric;
  protectedSignalLostCount: number;
  /** 仅从执行过物化（bundle.state === "collected" 且含 level2ByKind）的事实归约，绝不混入纯提取样本。 */
  level2RealizationByKind: Partial<Record<Level2HeavyItem["kind"], Level2KindRealizationSummary>>;
  level2VerificationTotals: {
    candidates: number;
    verified: number;
    omittedByBudget: number;
    failed: number;
    unchecked: number;
  };
}

export function aggregateMetricsByHarness(
  factsList: readonly QualityFacts[],
): Record<string, HarnessQualityMetricsSummary> {
  const buckets = new Map<HarnessKind | "unknown", QualityFacts[]>();
  for (const f of factsList) {
    const key: HarnessKind | "unknown" =
      f.dialect.state === "collected" ? f.dialect.value.harness : "unknown";
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(f);
  }

  const out: Record<string, HarnessQualityMetricsSummary> = {};
  for (const [harness, list] of buckets.entries()) {
    let completedCount = 0;
    let failedCount = 0;
    let nonBlank = 0;
    let completedNonBlank = 0;
    let jsonObject = 0;
    let parseFailures = 0;
    let trailingPartialLineSessions = 0;
    let mapped = 0;
    let unclassified = 0;
    let unrecognizedContentBlocks = 0;
    let toolSteps = 0;
    let toolStepsWithoutResult = 0;
    let unresolvedConflictSessions = 0;
    let fallbackSourceEvidenceOnlySessions = 0;
    let protectedExpected = 0;
    let protectedTruncated = 0;
    let protectedLost = 0;

    const l2ByKindAcc: Partial<
      Record<
        Level2HeavyItem["kind"],
        { candidates: number; verified: number; omittedByBudget: number; failed: number; unchecked: number }
      >
    > = {};
    const l2Totals = { candidates: 0, verified: 0, omittedByBudget: 0, failed: 0, unchecked: 0 };

    for (const f of list) {
      if (f.outcome.status === "completed") completedCount += 1;
      else failedCount += 1;

      let hasTrailingPartial = false;
      for (const s of f.sources) {
        if (s.lines.state === "collected") {
          const partialCount = s.lines.value.trailingPartialLine ? 1 : 0;
          nonBlank += s.lines.value.nonBlank;
          completedNonBlank += Math.max(0, s.lines.value.nonBlank - partialCount);
          jsonObject += s.lines.value.jsonObject;
          parseFailures += s.lines.value.malformed + s.lines.value.nonObjectJson;
          if (s.lines.value.trailingPartialLine) hasTrailingPartial = true;
        }
      }
      if (hasTrailingPartial) trailingPartialLineSessions += 1;

      if (f.trace.state === "collected") {
        const t = f.trace.value;
        mapped += t.linesByClassification.mapped ?? 0;
        unclassified += t.linesByClassification.unclassified ?? 0;
        unrecognizedContentBlocks += t.unrecognizedContentBlocks;
        toolSteps += t.itemsByKind.tool_step ?? 0;
        toolStepsWithoutResult += t.toolStepsWithoutResult;

        const conflictTotal = Object.values(t.unresolvedConflictsByKind).reduce(
          (acc, n) => acc + (n ?? 0),
          0,
        );
        if (conflictTotal > 0) unresolvedConflictSessions += 1;

        const l2Kinds = Object.entries(t.level2ByKind).filter(([, c]) => (c ?? 0) > 0);
        if (l2Kinds.length === 1 && l2Kinds[0]![0] === "source_evidence") {
          fallbackSourceEvidenceOnlySessions += 1;
        }
      }

      if (f.bundle.state === "collected") {
        const b = f.bundle.value;
        if (b.level2) {
          l2Totals.candidates += b.level2.candidates;
          l2Totals.verified += b.level2.verified;
          l2Totals.omittedByBudget += b.level2.omittedByBudget;
          l2Totals.failed += b.level2.failed;
          l2Totals.unchecked += b.level2.unchecked;
        }
        if (b.level2ByKind) {
          for (const [kind, prog] of Object.entries(b.level2ByKind)) {
            if (!prog) continue;
            const k = kind as Level2HeavyItem["kind"];
            const cur = l2ByKindAcc[k] ?? {
              candidates: 0,
              verified: 0,
              omittedByBudget: 0,
              failed: 0,
              unchecked: 0,
            };
            cur.candidates += prog.candidates;
            cur.verified += prog.verified;
            cur.omittedByBudget += prog.omittedByBudget;
            cur.failed += prog.failed;
            cur.unchecked += prog.unchecked;
            l2ByKindAcc[k] = cur;
          }
        }
        if (b.protectedSignals) {
          protectedExpected += b.protectedSignals.expected;
          protectedTruncated += b.protectedSignals.truncated;
          protectedLost += b.protectedSignals.lost;
        }
      }
    }

    const level2RealizationByKind: HarnessQualityMetricsSummary["level2RealizationByKind"] = {};
    for (const [kind, acc] of Object.entries(l2ByKindAcc)) {
      if (!acc) continue;
      level2RealizationByKind[kind as Level2HeavyItem["kind"]] = {
        ...acc,
        realizationRate: makeRatioMetric(acc.verified, acc.candidates),
      };
    }

    out[harness] = {
      harness,
      sampleCount: list.length,
      smallSampleCountsOnly: list.length < 20,
      completedCount,
      failedCount,
      parseFailureRate: makeRatioMetric(parseFailures, completedNonBlank),
      trailingPartialLineSessions,
      unclassifiedLineRate: makeRatioMetric(unclassified, nonBlank),
      unrecognizedContentBlocks,
      overallMappingRate: makeRatioMetric(mapped, nonBlank),
      conditionalMappingRate: makeRatioMetric(mapped, jsonObject),
      toolStepsWithoutResultRate: makeRatioMetric(toolStepsWithoutResult, toolSteps),
      unresolvedConflictSessions,
      fallbackSourceEvidenceOnlySessions,
      protectedSignalTruncationRate: makeRatioMetric(protectedTruncated, protectedExpected),
      protectedSignalLostCount: protectedLost,
      level2RealizationByKind,
      level2VerificationTotals: l2Totals,
    };
  }

  return out;
}
