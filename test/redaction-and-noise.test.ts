import assert from "node:assert/strict";
import test from "node:test";
import {
  countSubstantiveContentUnits,
  detectForkedTranscriptDuplicates,
  detectNoiseFlagsForChannelText,
  INJECTION_TREATMENT_CONTEXT_ONLY,
  INJECTION_TREATMENT_USER_AUTHORED,
  intentExtractionTreatmentOfDeclaredInjection,
  isAcknowledgementOnlyPromptWithoutExtractableClaim,
  isRealUserPrompt,
  legacyProgrammaticInjectionMarkerIn,
  parseProgrammaticPromptInjectionProvenanceBlock,
  redactSecrets,
} from "../src/core/redaction-and-noise.ts";

test("secrets 脱敏覆盖常见凭据且不误伤普通文本", () => {
  const cases: Array<[string, string | null]> = [
    ["Authorization: Bearer sk-ant-oat01-abcDEF123456ghiJKL7890mnop", "anthropic-key"],
    ["请用 bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadpart.signaturepart 调用", "jwt"],
    ["export OPENAI_API_KEY=sk-proj-ABCdef0123456789ABCdef0123", "openai-key"],
    ["token = ghp_ABCdefGHIjklMNOpqrsTUVwxyz0123", "github-token"],
    ["我的密码 password: hunter2hunter2xx 别外泄", "labeled-secret-assignment"],
    ["aws AKIAIOSFODNN7EXAMPLE 别提交", "aws-access-key-id"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE\n-----END RSA PRIVATE KEY-----", "private-key-block"],
    ["这是一句完全没有 secret 的普通中文用户 intent", null],
  ];

  for (const [input, wantKind] of cases) {
    const res = redactSecrets(input);
    if (wantKind === null) {
      assert.deepEqual(res.hits, []);
      assert.equal(res.text, input);
    } else {
      assert.ok(res.hits.includes(wantKind), `期望命中 ${wantKind}，实际 ${res.hits.join(",")}`);
      assert.ok(res.text.includes(`[REDACTED:${wantKind}]`));
    }
  }
});

test("程序化自提示溯源块协议 v1 仅在前导位置生效并遵循 fail-closed", () => {
  const validContextOnly = [
    "[[programmatic-prompt-injection-provenance v1]]",
    "delivery_layer: cline_kanban_rvf_stop_hook",
    "intent_extraction_treatment: context_only_never_quote_as_user_statement",
    "[[/programmatic-prompt-injection-provenance]]",
    "=== REVIEW-VALIDATE-FIX 发起决策点 ===",
  ].join("\n");

  const parsed = parseProgrammaticPromptInjectionProvenanceBlock(validContextOnly);
  assert.ok(parsed);
  assert.equal(parsed.fields.delivery_layer, "cline_kanban_rvf_stop_hook");
  assert.equal(
    intentExtractionTreatmentOfDeclaredInjection(parsed.fields),
    INJECTION_TREATMENT_CONTEXT_ONLY,
  );
  assert.equal(parsed.body, "=== REVIEW-VALIDATE-FIX 发起决策点 ===");

  const queuedHuman = [
    "[[programmatic-prompt-injection-provenance v1]]",
    "delivery_layer: queued_prompt_dequeue",
    "intent_extraction_treatment: user_authored_delivered_programmatically",
    "[[/programmatic-prompt-injection-provenance]]",
    "请顺便把测试也补上。",
  ].join("\n");
  const parsedHuman = parseProgrammaticPromptInjectionProvenanceBlock(queuedHuman);
  assert.ok(parsedHuman);
  assert.equal(
    intentExtractionTreatmentOfDeclaredInjection(parsedHuman.fields),
    INJECTION_TREATMENT_USER_AUTHORED,
  );

  // 正文中间粘贴的块不得被解析，防止伪造声明
  const pastedInMiddle = `这是我自己的约束：\n${validContextOnly}`;
  assert.equal(parseProgrammaticPromptInjectionProvenanceBlock(pastedInMiddle), null);

  // 缺关闭哨兵整块作废
  const unclosed = "[[programmatic-prompt-injection-provenance v1]]\nfoo: bar\nbody";
  assert.equal(parseProgrammaticPromptInjectionProvenanceBlock(unclosed), null);
});

test("语言感知内容单元与纯确认词白名单：不误删简短约束与结构化选项", () => {
  assert.equal(countSubstantiveContentUnits("커밋하지 마세요."), 7);
  assert.equal(countSubstantiveContentUnits("不要提交。"), 4);
  assert.equal(countSubstantiveContentUnits("never force push"), 3);
  assert.equal(countSubstantiveContentUnits("не коммить"), 2);
  assert.equal(countSubstantiveContentUnits("？？…… 👍"), 0);

  for (const constraint of [
    "不要提交。",
    "必须原子写入。",
    "커밋하지 마세요.",
    "never force push.",
    "commit your work.",
  ]) {
    assert.equal(
      isAcknowledgementOnlyPromptWithoutExtractableClaim("typed_user_prompt", constraint),
      false,
      `简短完整约束不应判为纯确认词: ${constraint}`,
    );
  }

  for (const filler of ["continue", "好的", "do it", "lgtm", "嗯，可以。", "？？"]) {
    assert.equal(
      isAcknowledgementOnlyPromptWithoutExtractableClaim("typed_user_prompt", filler),
      true,
      `纯确认词应被识别: ${filler}`,
    );
  }

  // 白名单硬约束：结构化选项 label 绝不能判为纯确认词
  assert.equal(
    isAcknowledgementOnlyPromptWithoutExtractableClaim("structured_question_selected_option", "同意"),
    false,
  );
  assert.deepEqual(
    detectNoiseFlagsForChannelText("structured_question_selected_option", "同意"),
    [],
  );

  // 混合 skill 字面量 + 真实 intent 只标注、不默认移除
  const mixed = detectNoiseFlagsForChannelText(
    "typed_user_prompt",
    "/review-validate-fix:rvf-land 顺便把 base 同步一下，另外我要你回顾这个 task",
  );
  assert.ok(mixed.some((f) => f.detector === "bare_skill_or_slash_command_invocation_literal"));
  assert.equal(mixed.some((f) => f.recommendedForRemovalByDefault), false);
});

test("跨转录 fork 副本检测支持 Claude 逐字锚点与 Codex 同秒重放批次锚点", () => {
  const claudeFork = [
    {
      signalId: "d1",
      harness: "claude",
      channel: "typed_user_prompt" as const,
      text: "命名一律采用过度指定风格。",
      timestampIso: "2026-08-01T00:00:02Z",
      sourceFile: "/x/a.jsonl",
      sourceLocator: "uuid-1",
    },
    {
      signalId: "d2",
      harness: "claude",
      channel: "typed_user_prompt" as const,
      text: "命名一律采用过度指定风格。",
      timestampIso: "2026-08-01T00:00:02Z",
      sourceFile: "/x/b.jsonl",
      sourceLocator: "uuid-1",
    },
  ];
  const flags1 = detectForkedTranscriptDuplicates(claudeFork);
  assert.deepEqual([...flags1.keys()], ["d2"]);
  assert.equal(
    flags1.get("d2")?.forkCopyEvidenceAnchor,
    "copy_preserved_original_timestamp_and_source_locator",
  );

  const codexReplay = [
    {
      signalId: "o1",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "把时间窗改成半开区间。",
      timestampIso: "2026-05-04T01:22:04.096Z",
      sourceFile: "/c/1.jsonl",
      sourceLocator: "line-12",
    },
    {
      signalId: "o2",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "确认归仓映射支持 worktree。",
      timestampIso: "2026-05-04T03:22:51.785Z",
      sourceFile: "/c/1.jsonl",
      sourceLocator: "line-136",
    },
    {
      signalId: "o3",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "脱敏规则补上 bearer token。",
      timestampIso: "2026-05-04T03:50:04.870Z",
      sourceFile: "/c/1.jsonl",
      sourceLocator: "line-156",
    },
    {
      signalId: "c1",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "把时间窗改成半开区间。",
      timestampIso: "2026-05-04T14:59:48.414Z",
      sourceFile: "/c/2.jsonl",
      sourceLocator: "line-13",
    },
    {
      signalId: "c2",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "确认归仓映射支持 worktree。",
      timestampIso: "2026-05-04T14:59:48.416Z",
      sourceFile: "/c/2.jsonl",
      sourceLocator: "line-137",
    },
    {
      signalId: "c3",
      harness: "codex",
      channel: "typed_user_prompt" as const,
      text: "脱敏规则补上 bearer token。",
      timestampIso: "2026-05-04T14:59:48.417Z",
      sourceFile: "/c/2.jsonl",
      sourceLocator: "line-157",
    },
  ];
  const flags2 = detectForkedTranscriptDuplicates(codexReplay);
  assert.deepEqual([...flags2.keys()].sort(), ["c1", "c2", "c3"]);
  assert.equal(
    flags2.get("c1")?.forkCopyEvidenceAnchor,
    "copy_written_in_one_second_history_replay_batch",
  );
});

test("RVF 回归：脱敏补全 JSON/OpenAI/Authorization、isRealUserPrompt 不误杀 HTML、历史标记收紧与缺时间戳排序", () => {
  // F01: OpenAI key 含 _ 和 -、Authorization Basic/Token、JSON "password"、键名与值同前缀不误替键名
  const openaiHyphen = redactSecrets("key=sk-proj-abc_DEF-0123456789_xyz-9876");
  assert.ok(openaiHyphen.hits.includes("openai-key"));
  assert.equal(openaiHyphen.text.includes("abc_DEF"), false);

  const basicAuth = redactSecrets("Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk");
  assert.ok(basicAuth.hits.includes("authorization-header"));
  assert.equal(basicAuth.text.includes("dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk"), false);

  // FR02: JSON 键值形态的 Basic Authorization 同样必须脱敏
  const jsonBasicAuth = redactSecrets('{"Authorization": "Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk"}');
  assert.ok(jsonBasicAuth.hits.includes("authorization-header"));
  assert.equal(jsonBasicAuth.text.includes("dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk"), false);
  assert.ok(jsonBasicAuth.text.includes('"Authorization": "Basic [REDACTED:authorization-header]"'));

  const jsonPass = redactSecrets('{"password": "my_super_secret_password_123"}');
  assert.ok(jsonPass.hits.includes("labeled-secret-assignment"));
  assert.ok(jsonPass.text.includes('"password": "[REDACTED:labeled-secret-assignment]"'));

  const samePrefix = redactSecrets("password=password12345678");
  assert.equal(samePrefix.text, "password=[REDACTED:labeled-secret-assignment]");

  // F04: isRealUserPrompt 允许 HTML/JSX 开头，精确拦截系统 XML 包装
  assert.equal(isRealUserPrompt("<div>请修复这个组件样式</div>"), true);
  assert.equal(isRealUserPrompt("<MyButton onClick={fn} /> 报错了"), true);
  assert.equal(isRealUserPrompt("<system-reminder>内部提示</system-reminder>"), false);
  assert.equal(isRealUserPrompt("<task-notification>done</task-notification>"), false);

  // F14: 真人讨论 RVF_KANBAN_FOLLOWUP_TRIGGER 不应被误判为机器横幅
  assert.equal(
    legacyProgrammaticInjectionMarkerIn("请检查代码里对 RVF_KANBAN_FOLLOWUP_TRIGGER 的处理逻辑"),
    null,
  );
  assert.equal(
    legacyProgrammaticInjectionMarkerIn("RVF_KANBAN_FOLLOWUP_TRIGGER: run-step-2"),
    "rvf_kanban_followup_trigger",
  );

  // F21: 缺时间戳的记录排在有时间戳的真实最早记录之后
  const missingTsFork = detectForkedTranscriptDuplicates([
    {
      signalId: "no-ts",
      harness: "claude",
      channel: "typed_user_prompt",
      text: "重复约束文本测试",
      timestampIso: null,
      sourceFile: "/a.jsonl",
      sourceLocator: "u1",
    },
    {
      signalId: "has-ts-1",
      harness: "claude",
      channel: "typed_user_prompt",
      text: "重复约束文本测试",
      timestampIso: "2026-08-01T00:00:02Z",
      sourceFile: "/b.jsonl",
      sourceLocator: "u1",
    },
    {
      signalId: "has-ts-2",
      harness: "claude",
      channel: "typed_user_prompt",
      text: "重复约束文本测试",
      timestampIso: "2026-08-01T00:00:02Z",
      sourceFile: "/c.jsonl",
      sourceLocator: "u1",
    },
  ]);
  assert.ok(missingTsFork.has("has-ts-2"));
  assert.equal(missingTsFork.get("has-ts-2")?.earliestOccurrenceSignalId, "has-ts-1");
});
