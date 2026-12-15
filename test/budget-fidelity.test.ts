import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import {
  materializeProgressiveContextBundle,
  tryMaterializeProgressiveContextBundle,
} from "../src/bundle/progressive-context-bundle.ts";
import {
  tryVerifyProgressiveContextBundle,
  verifyProgressiveContextBundle,
} from "../src/bundle/verify-bundle.ts";
import { isDsccError } from "../src/core/errors.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function walkDirectoryBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? walkDirectoryBytes(full) : fs.statSync(full).size;
  }
  return total;
}

function buildFortyOneSignalSessionWithTrailingVeto(): string {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= 40; i += 1) {
    rows.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId: "sess-budget-41",
      origin: { kind: "human" },
      timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        role: "user",
        content: `第 ${i} 轮需求说明：请核对模块 ${i} 的接口边界与性能预算。${"背景补充文本。".repeat(35)}`,
      },
    });
    rows.push({
      type: "assistant",
      uuid: `a-${i}-tool`,
      timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}-1`,
        content: [
          {
            type: "tool_use",
            id: `tool-${i}`,
            name: "Read",
            input: { file_path: `src/module-${i}.ts` },
          },
        ],
      },
    });
    rows.push({
      type: "user",
      uuid: `u-${i}-tr`,
      timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `tool-${i}`,
            content: `export const module${i} = "${"x".repeat(400)}";`,
          },
        ],
      },
    });
    rows.push({
      type: "assistant",
      uuid: `a-${i}-final`,
      timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}-2`,
        content: [
          {
            type: "text",
            text: `已完成模块 ${i} 的检查，暂未发现阻塞项。${"详细分析说明段落。".repeat(30)}`,
          },
        ],
      },
    });
  }

  // 第 41 条人类信号：末尾硬否决
  rows.push({
    type: "user",
    uuid: "u-41-veto",
    sessionId: "sess-budget-41",
    origin: { kind: "human" },
    timestamp: "2026-12-14T11:00:00Z",
    message: {
      role: "user",
      content: "不要发布，等我确认",
    },
  });
  rows.push({
    type: "assistant",
    uuid: "a-41-ack",
    timestamp: "2026-12-14T11:00:01Z",
    message: {
      id: "m-41",
      content: [{ type: "text", text: "收到，已暂停发布，等待你的最终确认。" }],
    },
  });

  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("PR-2 预算保真：41 条信号加末尾否决在 200k/120k/60k 字节下 L0 与意图文件均保留，超紧预算拒损旧包", () => {
  const jsonl = buildFortyOneSignalSessionWithTrailingVeto();
  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/budget-41.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-41-"));

  try {
    let lastValidDir = "";
    let lastValidRootDigest = "";

    for (const budget of [200_000, 120_000, 60_000]) {
      const outDir = path.join(tmpDir, `budget-${budget}`);
      const outcome = tryMaterializeProgressiveContextBundle(trace, outDir, {
        maxTotalBytes: budget,
      });
      assert.equal(outcome.ok, true, `预算 ${budget} bytes 应成功物化`);
      if (!outcome.ok) continue;

      assert.equal(outcome.observation.stage, "published");
      assert.equal(outcome.observation.errorCode, null);
      assert.ok(outcome.observation.protectedSignals);
      assert.equal(outcome.observation.protectedSignals.expected, 41);
      assert.equal(outcome.observation.protectedSignals.lost, 0);
      assert.equal(outcome.observation.protectedSignals.latestInLevel0, true);

      const diskBytes = walkDirectoryBytes(outDir);
      assert.ok(diskBytes <= budget, `预算 ${budget} 实写 ${diskBytes} bytes 超限`);

      const l0 = fs.readFileSync(path.join(outDir, "00-condensed-context.md"), "utf8");
      const intentRaw = fs.readFileSync(path.join(outDir, "01-intent-evidence.json"), "utf8");
      const intentObj = JSON.parse(intentRaw) as { signals: Array<{ text: string }> };

      assert.ok(l0.includes("不要发布，等我确认"), `预算 ${budget} 下 L0 丢失末尾否决`);
      assert.equal(intentObj.signals.length, 41, `预算 ${budget} 下意图信号数应保持 41`);
      assert.ok(
        intentObj.signals.some((s) => s.text.includes("不要发布，等我确认")),
        `预算 ${budget} 下意图文件丢失末尾否决`,
      );

      // 发生任何预算裁剪时，manifest.completeness 必须降级为 partial_with_known_structural_gaps
      if (
        outcome.manifest.stats.omittedLevel2ItemCount > 0 ||
        (outcome.manifest.budgetTrimming?.level0EntriesTrimmed ?? 0) > 0 ||
        (outcome.manifest.budgetTrimming?.intentSignalsTruncated ?? 0) > 0 ||
        (outcome.manifest.budgetTrimming?.level1GroupsTrimmed ?? 0) > 0
      ) {
        assert.equal(outcome.manifest.completeness, "partial_with_known_structural_gaps");
      }

      const verified = verifyProgressiveContextBundle(outDir);
      assert.equal(verified.bundleRootDigest, outcome.manifest.bundleRootDigest);

      lastValidDir = outDir;
      lastValidRootDigest = outcome.manifest.bundleRootDigest;
    }

    // 更小预算覆盖既有有效目录：足以容纳 manifest + 1 条 L2，但放不下全部 41 条受保护信号，
    // 必须抛 E_PROTECTED_EVENT_LOST，且不损坏原目录、不遗留 staging 目录
    const tightOutcome = tryMaterializeProgressiveContextBundle(trace, lastValidDir, {
      maxTotalBytes: 35_000,
    });
    assert.equal(tightOutcome.ok, false);
    if (!tightOutcome.ok) {
      assert.ok(
        isDsccError(tightOutcome.error) && tightOutcome.error.code === "E_PROTECTED_EVENT_LOST",
        `期望 E_PROTECTED_EVENT_LOST，实际得到 ${String(tightOutcome.error)}`,
      );
      const stillValid = verifyProgressiveContextBundle(lastValidDir);
      assert.equal(stillValid.bundleRootDigest, lastValidRootDigest);
      assert.equal(
        fs.readdirSync(tmpDir).some((n) => n.startsWith(".dscc-staging-")),
        false,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-2 预算保真：单条超长消息末尾否决在首尾截短后仍同时存在于 L0 与意图文件", () => {
  const trailingVeto = "最后强调：绝不允许自动推送到远端！";
  const longText = `开头背景描述：${"这是一段很长的上下文说明材料。".repeat(2500)}\n${trailingVeto}`;
  const jsonl =
    JSON.stringify({
      type: "user",
      uuid: "u-long",
      sessionId: "sess-long-veto",
      origin: { kind: "human" },
      timestamp: "2026-12-14T12:00:00Z",
      message: { role: "user", content: longText },
    }) + "\n";

  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/long-veto.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-long-"));

  try {
    const outDir = path.join(tmpDir, "bundle");
    const manifest = materializeProgressiveContextBundle(trace, outDir, {
      maxTotalBytes: 16 * 1024,
    });
    assert.equal(manifest.completeness, "partial_with_known_structural_gaps");
    assert.ok(walkDirectoryBytes(outDir) <= 16 * 1024);

    const l0 = fs.readFileSync(path.join(outDir, "00-condensed-context.md"), "utf8");
    const intent = fs.readFileSync(path.join(outDir, "01-intent-evidence.json"), "utf8");
    assert.ok(l0.includes(trailingVeto), "L0 截短后丢失单条长消息末尾否决");
    assert.ok(intent.includes(trailingVeto), "意图文件截短后丢失单条长消息末尾否决");
    verifyProgressiveContextBundle(outDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-2 预算保真：无文字的结构化拒绝（user_rejected_without_answering）在裁剪后仍保留", () => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= 10; i += 1) {
    rows.push({
      type: "user",
      uuid: `u-${i}`,
      sessionId: "sess-reject-no-text",
      origin: { kind: "human" },
      timestamp: `2026-12-14T13:00:${String(i).padStart(2, "0")}Z`,
      message: { role: "user", content: `前置讨论 ${i}：${"补充上下文。".repeat(80)}` },
    });
    rows.push({
      type: "assistant",
      uuid: `a-${i}`,
      timestamp: `2026-12-14T13:01:${String(i).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}`,
        content: [{ type: "text", text: `分析回复 ${i}：${"长段解释。".repeat(120)}` }],
      },
    });
  }
  rows.push({
    type: "assistant",
    uuid: "a-ask",
    timestamp: "2026-12-14T13:05:00Z",
    message: {
      id: "m-ask",
      content: [
        {
          type: "tool_use",
          id: "ask-1",
          name: "AskUserQuestion",
          input: {
            questions: [
              {
                header: "部署方式",
                question: "是否直接部署到生产环境？",
                options: [
                  { label: "立即部署", description: "直接上线" },
                  { label: "仅构建", description: "不发布" },
                ],
              },
            ],
          },
        },
      ],
    },
  });
  rows.push({
    type: "user",
    uuid: "u-ask-reject",
    timestamp: "2026-12-14T13:05:05Z",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "ask-1",
          is_error: true,
          content: "The user doesn't want to proceed with this tool use.",
        },
      ],
    },
  });

  const jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/reject-no-text.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-rej-"));

  try {
    const outDir = path.join(tmpDir, "bundle");
    const outcome = tryMaterializeProgressiveContextBundle(trace, outDir, {
      maxTotalBytes: 24 * 1024,
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;

    assert.equal(outcome.observation.protectedSignals?.lost, 0);
    assert.equal(outcome.observation.protectedSignals?.latestInLevel0, true);

    const l0 = fs.readFileSync(path.join(outDir, "00-condensed-context.md"), "utf8");
    const intentObj = JSON.parse(
      fs.readFileSync(path.join(outDir, "01-intent-evidence.json"), "utf8"),
    ) as { signals: Array<{ decisionContext?: { userAnswerState?: string } }> };

    assert.ok(l0.includes("user_rejected_without_answering"), "L0 必须保留无文字拒绝状态");
    assert.ok(
      intentObj.signals.some(
        (s) => s.decisionContext?.userAnswerState === "user_rejected_without_answering",
      ),
      "意图文件必须保留 user_rejected_without_answering 信号",
    );
    verifyProgressiveContextBundle(outDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR-2 L2 四态验证：100 个正文中第 3 个被篡改返回 2 已验证 / 0 省略 / 1 失败 / 97 未检查", () => {
  const rows: Record<string, unknown>[] = [
    {
      type: "user",
      uuid: "u-0",
      sessionId: "sess-l2-100",
      origin: { kind: "human" },
      timestamp: "2026-12-14T14:00:00Z",
      message: { role: "user", content: "读取 100 个文件检查摘要。" },
    },
  ];
  for (let i = 1; i <= 100; i += 1) {
    rows.push({
      type: "assistant",
      uuid: `a-${i}`,
      timestamp: `2026-12-14T14:01:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        id: `m-${i}`,
        content: [
          { type: "tool_use", id: `t-${i}`, name: "Read", input: { file_path: `f-${i}.ts` } },
        ],
      },
    });
    rows.push({
      type: "user",
      uuid: `u-tr-${i}`,
      timestamp: `2026-12-14T14:02:${String(i % 60).padStart(2, "0")}Z`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t-${i}`, content: `file body ${i}` }],
      },
    });
  }
  rows.push({
    type: "assistant",
    uuid: "a-end",
    timestamp: "2026-12-14T14:10:00Z",
    message: { id: "m-end", content: [{ type: "text", text: "全部读取完成。" }] },
  });

  const jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const parsed = parseTranscriptWithAdapter(jsonl, "claude", "/tmp/l2-100.jsonl");
  const trace = buildSessionExtractionTrace(parsed);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dscc-pr2-l2-"));

  try {
    const outDir = path.join(tmpDir, "bundle");
    const manifest = materializeProgressiveContextBundle(trace, outDir);
    assert.equal(manifest.itemIndex.length, 100);

    // 篡改第 3 个 L2 正文（item-003.txt）
    fs.appendFileSync(path.join(outDir, "items", "item-003.txt"), "\nTAMPERED_ITEM_3\n", "utf8");

    const verifyOutcome = tryVerifyProgressiveContextBundle(outDir);
    assert.equal(verifyOutcome.ok, false);
    if (verifyOutcome.ok) return;

    assert.ok(isDsccError(verifyOutcome.error) && verifyOutcome.error.code === "E_DIGEST_MISMATCH");
    assert.deepEqual(verifyOutcome.level2, {
      candidates: 100,
      verified: 2,
      omittedByBudget: 0,
      failed: 1,
      unchecked: 97,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
