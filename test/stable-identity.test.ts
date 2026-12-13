import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseTranscriptWithAdapter } from "../src/adapters/detect-harness.ts";
import {
  canonicalizeJson,
  computeChainedRootHex,
  sha256Bytes,
  sha256Digest,
  sha256Hex,
} from "../src/core/crypto-and-canonical-json.ts";
import { isDsccError } from "../src/core/errors.ts";
import {
  assertFindingIdStable,
  computeClaimFingerprint,
  computeFindingId,
  computeOccurrenceId,
  computeRevisionId,
  FindingIdentityRegistry,
  type FindingIdentityInput,
} from "../src/core/stable-identity.ts";
import { buildSessionExtractionTrace } from "../src/core/timeline-and-projections.ts";

function nodeSha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

test("纯 TS FIPS 180-4 SHA-256 与 node:crypto 逐字节对拍（含多字节 UTF-8、块边界与 §7.4 链式根算法）", () => {
  const textVectors = [
    "",
    "abc",
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(63),
    "a".repeat(64),
    "a".repeat(65),
    "a".repeat(128),
    "中文多字节与 Emoji 🚀 边界验证 0123456789".repeat(7),
  ];

  for (const sample of textVectors) {
    assert.equal(sha256Hex(sample), nodeSha256Hex(sample));
    assert.equal(sha256Digest(sample), `sha256:${nodeSha256Hex(sample)}`);
  }

  // 二进制大块向量（覆盖多块压缩循环）
  const binary = new Uint8Array(4099);
  for (let i = 0; i < binary.length; i += 1) {
    binary[i] = (i * 31 + 17) & 0xff;
  }
  assert.equal(Buffer.from(sha256Bytes(binary)).toString("hex"), nodeSha256Hex(binary));

  // 对拍审计规格 §7.4 八文件链式根摘要算法：root = sha256(root + ascii(key) + 0x00 + sha256(file))
  const orderedKeys = [
    "policy",
    "meta",
    "native",
    "out1",
    "err1",
    "out2",
    "err2",
    "report",
  ] as const;
  const mockFiles = orderedKeys.map((key, idx) => ({
    key,
    bytes: Buffer.from(`fixture-${key}-payload-${idx}-中文`, "utf8"),
  }));

  let expectedRoot = Buffer.alloc(32, 0);
  for (const item of mockFiles) {
    const fileDigest = createHash("sha256").update(item.bytes).digest();
    expectedRoot = createHash("sha256")
      .update(Buffer.concat([expectedRoot, Buffer.from(item.key, "ascii"), Buffer.from([0]), fileDigest]))
      .digest();
  }

  assert.equal(computeChainedRootHex(mockFiles), expectedRoot.toString("hex"));
});

test("Canonical JSON 键排序、-0 规范化与非有限数值拒绝", () => {
  const a = { z: 1, a: { d: -0, c: undefined, b: [1, undefined, 2] }, m: "hi" };
  const b = { m: "hi", a: { b: [1, undefined, 2], d: 0 }, z: 1 };
  assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  assert.equal(canonicalizeJson(a), '{"a":{"b":[1,null,2],"d":0},"m":"hi","z":1}');

  assert.throws(
    () => canonicalizeJson({ x: Number.NaN }),
    (err) => isDsccError(err) && err.code === "E_NON_FINITE_NUMBER",
  );
  assert.throws(
    () => canonicalizeJson({ x: Number.POSITIVE_INFINITY }),
    (err) => isDsccError(err) && err.code === "E_NON_FINITE_NUMBER",
  );
});

test("PR-0 三层稳定身份：脱离顺序、工作目录与匿名化策略；冲突与越界路径显式抛错", () => {
  const claimFp = computeClaimFingerprint({
    subject: "codex-adapter",
    defect: "inner command nonzero exit code dropped",
  });

  const baseFinding: FindingIdentityInput = {
    repoId: "RealmX1/deterministic-session-context-core",
    taskId: "eab5e",
    originScope: "stage-b-codex-parser",
    defectClass: "silent_exit_loss",
    canonicalAnchor: {
      repoRelPath: "src/adapters/codex-adapter.ts",
      symbol: "detectCodexToolOutputError",
      hunkFingerprint: "hunk:v1:abc123",
    },
    claimFingerprint: claimFp,
  };

  const idA = computeFindingId(baseFinding);
  assert.match(idA, /^finding:[0-9a-f]{64}$/);

  // 即使在报告前插入其他 finding、替换 Windows 斜杠/前导 ./，原 findingId 保持完全不变
  const idFromDifferentStyle = computeFindingId({
    ...baseFinding,
    canonicalAnchor: {
      repoRelPath: "./src\\adapters\\codex-adapter.ts",
      symbol: "detectCodexToolOutputError",
      hunkFingerprint: "hunk:v1:abc123",
    },
  });
  assert.equal(idFromDifferentStyle, idA);
  assert.doesNotThrow(() => assertFindingIdStable(idA, baseFinding));

  // 绝对路径或父目录越界必须拒绝，防止宿主机路径引发漂移
  assert.throws(
    () =>
      computeFindingId({
        ...baseFinding,
        canonicalAnchor: { repoRelPath: "/Users/alice/repo/src/adapters/codex-adapter.ts" },
      }),
    (err) => isDsccError(err) && err.code === "E_FINDING_DRIFT",
  );
  assert.throws(
    () =>
      computeFindingId({
        ...baseFinding,
        canonicalAnchor: { repoRelPath: "../outside/secret.ts" },
      }),
    (err) => isDsccError(err) && err.code === "E_FINDING_DRIFT",
  );

  // 改变语义 anchor 必产生不同 findingId，显式复用旧 ID 必报 E_FINDING_ID_COLLISION
  const modifiedFinding: FindingIdentityInput = {
    ...baseFinding,
    canonicalAnchor: {
      repoRelPath: "src/adapters/antigravity-adapter.ts",
      symbol: "parseAntigravityTranscript",
    },
  };
  const idB = computeFindingId(modifiedFinding);
  assert.notEqual(idB, idA);

  const registry = new FindingIdentityRegistry();
  registry.registerFinding(baseFinding);
  assert.throws(
    () => registry.registerFinding(modifiedFinding, { explicitFindingId: idA }),
    (err) => isDsccError(err) && err.code === "E_FINDING_ID_COLLISION",
  );

  // 不确定语义等价时仅记录候选链接，保留两个独立 findingId
  registry.registerFinding(modifiedFinding);
  registry.recordCandidateLink(idA, idB, "可能涉及相似解析缺失，需人工复核");
  assert.equal(registry.listFindings().length, 2);
  assert.equal(registry.listCandidateLinks().length, 1);

  // 多 seat 对立证言（supports vs refutes）与 revision 顺序无关性
  const ev1 = sha256Digest("evidence-1");
  const ev2 = sha256Digest("evidence-2");
  const occ1 = registry.registerOccurrence({
    findingId: idA,
    roundId: "round-1",
    seatOpaqueId: "seat-alpha",
    sourceDigest: ev1,
    sourceSpan: { startLine: 42, endLine: 50 },
    stance: "supports",
    reviewedTreeSha: "tree-sha-111",
    evidenceDigests: [ev1],
  });
  const occ2 = registry.registerOccurrence({
    findingId: idA,
    roundId: "round-1",
    seatOpaqueId: "seat-beta",
    sourceDigest: ev2,
    sourceSpan: { startLine: 18, endLine: 26 },
    stance: "refutes",
    reviewedTreeSha: "tree-sha-111",
    evidenceDigests: [ev2],
  });
  assert.notEqual(occ1.occurrenceId, occ2.occurrenceId);
  assert.equal(
    occ1.occurrenceId,
    computeOccurrenceId({
      findingId: idA,
      roundId: "round-1",
      seatOpaqueId: "seat-alpha",
      sourceDigest: ev1,
      sourceSpan: { startLine: 42, endLine: 50 },
    }),
  );

  const disagreement = registry.assertDisagreementPreserved(idA, "tree-sha-111");
  assert.deepEqual(disagreement.supportingOccurrenceIds, [occ1.occurrenceId]);
  assert.deepEqual(disagreement.refutingOccurrenceIds, [occ2.occurrenceId]);

  // RevisionId 对 evidenceDigests 输入顺序与重复项不敏感
  const rev1 = computeRevisionId({
    findingId: idA,
    canonicalClaim: "Codex inner nonzero exit dropped",
    evidenceDigests: [ev2, ev1, ev1],
    reviewedTreeSha: "tree-sha-111",
  });
  const rev2 = computeRevisionId({
    findingId: idA,
    canonicalClaim: "Codex inner nonzero exit dropped",
    evidenceDigests: [ev1, ev2],
    reviewedTreeSha: "tree-sha-111",
  });
  assert.equal(rev1, rev2);
  assert.equal(
    registry.registerRevision({
      findingId: idA,
      canonicalClaim: "Codex inner nonzero exit dropped",
      evidenceDigests: [ev1, ev2],
      reviewedTreeSha: "tree-sha-111",
    }),
    rev1,
  );
});

test("canonicalSourceUri 消除跨宿主机路径导致的 signalId 与 Markdown 漂移，且输出 contentDigest", () => {
  const jsonl = [
    {
      type: "user",
      uuid: "u1",
      sessionId: "sess-canonical-uri",
      promptSource: "typed",
      origin: { kind: "human" },
      timestamp: "2026-12-10T01:00:00Z",
      message: { role: "user", content: "请定位跨机身份漂移问题。" },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-10T01:00:02Z",
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/core/schema.ts" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "u2",
      timestamp: "2026-12-10T01:00:03Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "export type Digest = ..." }],
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-12-10T01:00:04Z",
      message: { id: "m2", content: [{ type: "text", text: "已定位完毕。" }] },
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  const parsedHostA = parseTranscriptWithAdapter(
    jsonl,
    "claude",
    "/Users/alice/workspace-a/transcript.jsonl",
  );
  const parsedHostB = parseTranscriptWithAdapter(
    jsonl,
    "claude",
    "/home/bob/ci-runner/transcript.jsonl",
  );

  const traceA = buildSessionExtractionTrace(parsedHostA, {
    canonicalSourceUri: "source://rvf/task-eab5e/seat-1.jsonl",
  });
  const traceB = buildSessionExtractionTrace(parsedHostB, {
    canonicalSourceUri: "source://rvf/task-eab5e/seat-1.jsonl",
  });

  assert.equal(traceA.metadata.sourceFile, "source://rvf/task-eab5e/seat-1.jsonl");
  assert.equal(traceA.condensed.renderedMarkdown, traceB.condensed.renderedMarkdown);
  assert.deepEqual(
    traceA.strictIntent.signals.map((s) => s.signalId),
    traceB.strictIntent.signals.map((s) => s.signalId),
  );
  assert.deepEqual(
    traceA.canonicalItems.map((it) => it.contentDigest),
    traceB.canonicalItems.map((it) => it.contentDigest),
  );
  assert.equal(traceA.condensed.level2Items.length, 1);
  assert.equal(
    traceA.condensed.level2Items[0]!.contentDigest,
    sha256Digest(traceA.condensed.level2Items[0]!.content),
  );
});
