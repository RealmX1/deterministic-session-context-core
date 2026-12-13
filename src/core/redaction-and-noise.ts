/**
 * 确定性脱敏、程序化注入协议解析、8 类噪声检测与纯确认词判定（零 node:* 依赖）。
 * 规则与历史取证口径吸收自 my-ai-setup/ac08e (fa76d5df)。
 */

import type {
  IntentChannel,
  NoiseDetectorKind,
  NoiseFlag,
} from "./schema.ts";

// ---------------- 字节长度与稳定短哈希（浏览器/Node 通用） ----------------

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

/** 同步、零依赖的 64-bit FNV-1a 双哈希，输出 16 位稳定十六进制 ID。 */
export function stableShortHashHex(input: string): string {
  const bytes = UTF8_ENCODER.encode(input);
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (b + (i & 0xff)) & 0xff;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

// ---------------- Secrets 脱敏（PR-5 词边界安全、上下文感知、结构化 Span 与严格幂等） ----------------

export const REDACTION_POLICY_VERSION = "2.0";

export interface RedactionSpan {
  kind: string;
  /** 替换发生于该轮文本中的 UTF-16 起始偏移（绝不记录明文 secret）。 */
  startOffset: number;
  /** 替换发生于该轮文本中的 UTF-16 结束偏移（左闭右开）。 */
  endOffset: number;
  replacement: string;
}

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  /** 若设置，表示使用 (whole, prefix, value) 保留前缀仅脱敏值捕获组，避免误替键名。 */
  keepPrefixGroup?: boolean;
  /** 可选上下文守卫：返回 false 时跳过误报（如纯源码路径或纯英文 kebab 标识符）。 */
  shouldRedact?: (value: string, fullMatch: string) => boolean;
}

const CODE_FILE_PATH_VALUE_RE =
  /^(?:\.?\.?\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|yml|yaml|toml|css|scss|html|sh|txt)$/i;
const ENV_REF_VALUE_RE = /^(?:process\.env\.[A-Za-z0-9_]+|import\.meta\.env\.[A-Za-z0-9_]+|env\.[A-Za-z0-9_]+)$/;

function isPlausibleLegacyOpenAiKey(token: string): boolean {
  // 真实 legacy sk-<body...> 必含数字或 T3BlbkFJ 或大小写混合的高熵特征，绝非纯小写英文词
  const body = token.slice(3);
  if (body.includes("T3BlbkFJ")) {
    return true;
  }
  const hasDigit = /\d/.test(body);
  const hasUpper = /[A-Z]/.test(body);
  const hasLower = /[a-z]/.test(body);
  return hasDigit || (hasUpper && hasLower);
}

const REDACTION_RULES: readonly RedactionRule[] = [
  {
    kind: "anthropic-key",
    pattern: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "openai-key",
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj|svcacct|admin|live|test)-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "openai-key",
    pattern: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
    shouldRedact: (value) => isPlausibleLegacyOpenAiKey(value),
  },
  {
    kind: "github-token",
    pattern: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "aws-access-key-id",
    pattern: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "google-api-key",
    pattern: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "slack-token",
    pattern: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "jwt",
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "bearer-token",
    pattern: /(?<![A-Za-z0-9_-])bearer\s+[A-Za-z0-9._\-~+/]{16,}=*(?![A-Za-z0-9_-])/gi,
  },
  {
    kind: "authorization-header",
    pattern:
      /((?:["']?)\bauthorization\b(?:["']?)\s*[:=]\s*["']?(?:basic|token|digest|apikey)\s+)([A-Za-z0-9._\-~+/=]{12,})/gi,
    keepPrefixGroup: true,
  },
  {
    kind: "private-key-block",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    kind: "labeled-secret-assignment",
    // 同时匹配 `password: xxx`、`password=xxx` 与 JSON `"password": "xxx"`；跳过源码路径与环境变量引用
    pattern:
      /((?:["']?)\b(?:api[_-]?key|access[_-]?token|secret|password|passwd|auth[_-]?token)\b(?:["']?)\s*[:=]\s*["']?)([A-Za-z0-9._\-/+]{12,})/gi,
    keepPrefixGroup: true,
    shouldRedact: (value) =>
      !value.startsWith("[REDACTED:") &&
      !CODE_FILE_PATH_VALUE_RE.test(value) &&
      !ENV_REF_VALUE_RE.test(value),
  },
];

export interface RedactionResult {
  text: string;
  hits: string[];
  spans: RedactionSpan[];
  policyVersion: typeof REDACTION_POLICY_VERSION;
}

export function redactSecrets(text: string): RedactionResult {
  if (!text) {
    return { text, hits: [], spans: [], policyVersion: REDACTION_POLICY_VERSION };
  }
  const hits: string[] = [];
  const spans: RedactionSpan[] = [];
  let redacted = text;

  for (const rule of REDACTION_RULES) {
    if (rule.keepPrefixGroup) {
      redacted = redacted.replace(
        rule.pattern,
        (whole: string, prefix: string, value: string, offset: number) => {
          if (value.startsWith("[REDACTED:")) {
            return whole;
          }
          if (rule.shouldRedact && !rule.shouldRedact(value, whole)) {
            return whole;
          }
          const replacement = `[REDACTED:${rule.kind}]`;
          hits.push(rule.kind);
          spans.push({
            kind: rule.kind,
            startOffset: offset + prefix.length,
            endOffset: offset + prefix.length + value.length,
            replacement,
          });
          return `${prefix}${replacement}`;
        },
      );
    } else {
      redacted = redacted.replace(rule.pattern, (whole: string, offset: number) => {
        if (whole.startsWith("[REDACTED:")) {
          return whole;
        }
        if (rule.shouldRedact && !rule.shouldRedact(whole, whole)) {
          return whole;
        }
        const replacement = `[REDACTED:${rule.kind}]`;
        hits.push(rule.kind);
        spans.push({
          kind: rule.kind,
          startOffset: offset,
          endOffset: offset + whole.length,
          replacement,
        });
        return replacement;
      });
    }
  }

  return { text: redacted, hits, spans, policyVersion: REDACTION_POLICY_VERSION };
}

/**
 * 仅对显式声明的已知工作区根前缀做确定性映射（`<WORKSPACE>`），
 * 完整保留仓库相对路径的大小写、Unicode、连字符与符号。
 */
export function normalizeWorkspacePathPrefix(
  text: string,
  workspaceRoot: string | null | undefined,
  placeholder = "<WORKSPACE>",
): string {
  if (!text || !workspaceRoot) {
    return text;
  }
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  if (!normalizedRoot) {
    return text;
  }
  const escaped = normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}(?=[/\\\\]|$|[^A-Za-z0-9._-])`, "g");
  return text.replace(re, placeholder);
}

// ---------------- 程序化自提示溯源块协议 v1 与历史兜底 ----------------

export const PROGRAMMATIC_PROVENANCE_OPEN_SENTINEL =
  "[[programmatic-prompt-injection-provenance v1]]";
export const PROGRAMMATIC_PROVENANCE_CLOSE_SENTINEL =
  "[[/programmatic-prompt-injection-provenance]]";

export const INJECTION_TREATMENT_CONTEXT_ONLY =
  "context_only_never_quote_as_user_statement";
export const INJECTION_TREATMENT_USER_AUTHORED =
  "user_authored_delivered_programmatically";

const PROVENANCE_FIELD_RE = /^([a-z][a-z0-9_]*)\s*:\s*(.*)$/;

export interface ParsedProvenanceBlock {
  fields: Record<string, string>;
  body: string;
  declarationSource: "provenance_block_v1" | "xml_programmatic_tag";
}

/**
 * 解析消息最开头的程序化自提示声明块（仅接受前导位置，避免正文粘贴伪造声明）。
 * 同时支持 ac08e v1 方括号哨兵与 `<programmatic-prompt-injection ...>` 标签形态。
 */
export function parseProgrammaticPromptInjectionProvenanceBlock(
  text: string,
): ParsedProvenanceBlock | null {
  if (typeof text !== "string") {
    return null;
  }
  const stripped = text.trimStart();

  if (stripped.startsWith(PROGRAMMATIC_PROVENANCE_OPEN_SENTINEL)) {
    const lines = stripped.split(/\r?\n/);
    const fields: Record<string, string> = {};
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = (lines[i] ?? "").trim();
      if (trimmed === PROGRAMMATIC_PROVENANCE_CLOSE_SENTINEL) {
        const body = lines.slice(i + 1).join("\n").replace(/^\n+/, "");
        return { fields, body, declarationSource: "provenance_block_v1" };
      }
      const match = PROVENANCE_FIELD_RE.exec(trimmed);
      if (!match) {
        return null;
      }
      fields[match[1]!] = match[2]!.trim();
    }
    return null;
  }

  if (stripped.startsWith("<programmatic-prompt-injection")) {
    const openEnd = stripped.indexOf(">");
    const closeStart = stripped.indexOf("</programmatic-prompt-injection>");
    if (openEnd > 0 && closeStart > openEnd) {
      const header = stripped.slice(0, openEnd);
      const fields: Record<string, string> = {};
      const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"/g;
      let match: RegExpExecArray | null = attrRe.exec(header);
      while (match !== null) {
        fields[match[1]!.replace(/-/g, "_")] = match[2]!;
        match = attrRe.exec(header);
      }
      const inner = stripped.slice(openEnd + 1, closeStart).trim();
      const rest = stripped.slice(closeStart + "</programmatic-prompt-injection>".length).trim();
      const body = [inner, rest].filter(Boolean).join("\n\n");
      return { fields, body, declarationSource: "xml_programmatic_tag" };
    }
  }

  return null;
}

export function intentExtractionTreatmentOfDeclaredInjection(
  fields: Record<string, string> | null | undefined,
): typeof INJECTION_TREATMENT_CONTEXT_ONLY | typeof INJECTION_TREATMENT_USER_AUTHORED {
  const treatment = fields?.intent_extraction_treatment;
  if (treatment === INJECTION_TREATMENT_USER_AUTHORED) {
    return INJECTION_TREATMENT_USER_AUTHORED;
  }
  return INJECTION_TREATMENT_CONTEXT_ONLY;
}

export const LEGACY_PROGRAMMATIC_INJECTION_TEXT_MARKERS: ReadonlyArray<
  readonly [markerName: string, literal: string, pattern: RegExp]
> = [
  [
    "rvf_decision_point_banner_delivered_by_kanban",
    "REVIEW-VALIDATE-FIX 发起决策点",
    /(?:^|\n)\s*=*\s*REVIEW-VALIDATE-FIX 发起决策点/,
  ],
  [
    "rvf_kanban_followup_trigger",
    "RVF_KANBAN_FOLLOWUP_TRIGGER",
    /(?:^|\n)\s*RVF_KANBAN_FOLLOWUP_TRIGGER(?:\b|[:=])/,
  ],
  [
    "rvf_dispatch_token_injection",
    "RVF_DISPATCH=token=",
    /(?:^|\n)\s*RVF_DISPATCH=token=\S+/,
  ],
  [
    "kanban_main_session_handover_report",
    "KANBAN_MAIN_SESSION_HANDOVER_REPORT:",
    /(?:^|\n)\s*KANBAN_MAIN_SESSION_HANDOVER_REPORT:/,
  ],
];

export function legacyProgrammaticInjectionMarkerIn(text: string): string | null {
  const body = text || "";
  for (const [markerName, _literal, pattern] of LEGACY_PROGRAMMATIC_INJECTION_TEXT_MARKERS) {
    if (pattern.test(body)) {
      return markerName;
    }
  }
  return null;
}

// ---------------- 真实用户 Prompt 与归一化（精确识别系统包装，不误杀真实 XML/HTML 开头） ----------------

const NON_PROMPT_PREFIXES_RAW = ["# AGENTS.md instructions for", "# AGENTS.md instructions"];
const NON_PROMPT_PREFIXES_LOWER = ["caveat:", "[request interrupted"];
const KNOWN_SYSTEM_XML_OPEN_TAG_PREFIXES: readonly string[] = [
  "<system-reminder",
  "<system_message",
  "<task-notification",
  "<local-command-",
  "<command-name",
  "<command-message",
  "<command-stdout",
  "<command-args",
  "<environment_context",
  "<user_instructions",
  "<permissions instructions",
  "<collaboration_mode",
  "<app-context",
  "<recommended_plugins",
  "<hook_prompt",
  "<bash-input",
  "<bash-stdout",
  "<bash-stderr",
  "<turn_aborted",
];
const NON_PROMPT_HEAD_MARKERS = ["local-command", "command-name", "system-reminder"];

export function isRealUserPrompt(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw) {
    return false;
  }
  for (const prefix of NON_PROMPT_PREFIXES_RAW) {
    if (raw.startsWith(prefix)) {
      return false;
    }
  }
  const lower = raw.toLowerCase();
  for (const prefix of NON_PROMPT_PREFIXES_LOWER) {
    if (lower.startsWith(prefix)) {
      return false;
    }
  }
  for (const tagPrefix of KNOWN_SYSTEM_XML_OPEN_TAG_PREFIXES) {
    if (lower.startsWith(tagPrefix)) {
      return false;
    }
  }
  const head = lower.slice(0, 60);
  for (const mark of NON_PROMPT_HEAD_MARKERS) {
    if (head.includes(mark)) {
      return false;
    }
  }
  return true;
}

export function normalizePromptForDedup(text: string): string {
  return (text || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 200);
}

/** 完整空白归一化（不截断 200 字符），用于精确匹配。 */
export function normalizePromptFullForExactMatch(text: string): string {
  return (text || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** 保留大小写与完整正文的精确归一化，专用于同会话双写 envelope 回显抵消，不误删大小写不同的真实输入。 */
export function normalizePromptExactCaseForEnvelopeDedup(text: string): string {
  return (text || "").replace(/\r\n/g, "\n").trim();
}

// ---------------- 语言感知内容单元计数与纯确认词白名单 ----------------

const PER_CHARACTER_SCRIPT_RE =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF]/g;
const WRITTEN_WORD_UNIT_RE = /[\p{L}]+|\d+/gu;

export function countSubstantiveContentUnits(text: string): number {
  const raw = text || "";
  const perCharMatches = raw.match(PER_CHARACTER_SCRIPT_RE);
  const remainder = raw.replace(PER_CHARACTER_SCRIPT_RE, " ");
  const wordMatches = remainder.match(WRITTEN_WORD_UNIT_RE);
  return (perCharMatches?.length ?? 0) + (wordMatches?.length ?? 0);
}

const MAXIMUM_PURE_ACKNOWLEDGEMENT_CHARACTERS = 40;
const PURE_ACKNOWLEDGEMENT_PATTERN = new RegExp(
  "^(?:" +
    "(?:ok|okay|k|yes|yep|yeah|sure|fine|good|great|nice|thanks|thank you|ty|got it|" +
    "go|go ahead|do it|just do it|proceed|continue|carry on|keep going|resume|next|" +
    "start|start implementation|implement|implement it|implement the plan|plan it|" +
    "sure plan it|sounds good|lgtm|approved|agreed|correct|right|yup|please|now continue|" +
    "好|好的|可以|行|嗯|对|是的|继续|请继续|开始|执行|去做|就这样|同意|没问题|辛苦了)" +
    "[\\s,.!;:，。！；：、~-]*" +
    ")+$",
  "i",
);

/** 白名单通道：仅对自由输入类通道执行纯确认词判定，绝不误伤结构化决策选项短 label。 */
export const CHANNELS_WHERE_PURE_ACKNOWLEDGEMENT_IS_DROPPABLE: ReadonlySet<IntentChannel> =
  new Set<IntentChannel>(["typed_user_prompt", "plan_rejection_followup_instruction"]);

export function isPureAcknowledgementText(text: string): boolean {
  const stripped = (text || "").trim();
  if (!stripped || stripped.length > MAXIMUM_PURE_ACKNOWLEDGEMENT_CHARACTERS) {
    return false;
  }
  return PURE_ACKNOWLEDGEMENT_PATTERN.test(stripped);
}

export function isAcknowledgementOnlyPromptWithoutExtractableClaim(
  channel: IntentChannel,
  text: string,
): boolean {
  if (!CHANNELS_WHERE_PURE_ACKNOWLEDGEMENT_IS_DROPPABLE.has(channel)) {
    return false;
  }
  if (isPureAcknowledgementText(text)) {
    return true;
  }
  return countSubstantiveContentUnits(text) === 0;
}

// ---------------- 8 类噪声检测器 ----------------

const MACHINE_AUTHORED_TEXT_MARKERS: ReadonlyArray<
  readonly [detector: NoiseDetectorKind, reason: string, marker: string]
> = [
  [
    "machine_authored_rvf_decision_point_banner",
    "RVF 发起决策点横幅，由 Stop hook 经终端投递成 user message，非人类手打",
    "REVIEW-VALIDATE-FIX 发起决策点",
  ],
  [
    "machine_authored_rvf_dispatch_or_followup_trigger",
    "RVF 自注入的派发/收尾 trigger，机器生成的祈使句",
    "RVF_KANBAN_FOLLOWUP_TRIGGER",
  ],
  [
    "machine_authored_rvf_dispatch_or_followup_trigger",
    "RVF dispatch token 注入消息，机器生成",
    "RVF_DISPATCH=token=",
  ],
  [
    "pasted_rvf_handoff_marker_or_body",
    "粘贴回来的 RVF handoff 正文/路径标记，内容由 agent 撰写",
    "RVF_HANDOFF_FILE:",
  ],
  [
    "subagent_dispatch_boilerplate_prompt",
    "派给子代理的样板 prompt（主 agent 撰写，不是用户 intent）",
    "你是 RVF",
  ],
  [
    "harness_injected_reminder_or_notification_block",
    "harness 注入的系统提醒块",
    "<system-reminder>",
  ],
  [
    "harness_injected_reminder_or_notification_block",
    "后台任务完成通知，由 harness 注入",
    "<task-notification>",
  ],
  [
    "harness_injected_reminder_or_notification_block",
    "本地斜杠命令回显输出，不是用户对 agent 的表达",
    "local-command-stdout",
  ],
];

const SKILL_INVOCATION_LITERAL_RE =
  /(?:^|\s)[/$:](?:review-validate-fix|rvf-land|rvf-reopen|rvf-analyze|rvf-handoff-\w+|base-branch-sync|compact|clear|chinese)\b/;

export const DETECTORS_RECOMMENDED_FOR_REMOVAL_BY_DEFAULT: ReadonlySet<NoiseDetectorKind> =
  new Set<NoiseDetectorKind>([
    "machine_authored_rvf_decision_point_banner",
    "machine_authored_rvf_dispatch_or_followup_trigger",
    "pasted_rvf_handoff_marker_or_body",
    "subagent_dispatch_boilerplate_prompt",
    "harness_injected_reminder_or_notification_block",
  ]);

export function detectNoiseFlagsForChannelText(
  channel: IntentChannel,
  text: string,
): NoiseFlag[] {
  if (channel === "programmatic_prompt_injection_declared_by_delivery_layer") {
    return [];
  }
  const body = text || "";
  const seen = new Set<NoiseDetectorKind>();
  const flags: NoiseFlag[] = [];

  for (const [detector, reason, marker] of MACHINE_AUTHORED_TEXT_MARKERS) {
    if (body.includes(marker) && !seen.has(detector)) {
      seen.add(detector);
      flags.push({
        detector,
        reason,
        matchedMarker: marker,
        recommendedForRemovalByDefault:
          DETECTORS_RECOMMENDED_FOR_REMOVAL_BY_DEFAULT.has(detector),
      });
    }
  }

  const skillMatch = SKILL_INVOCATION_LITERAL_RE.exec(body);
  if (skillMatch) {
    flags.push({
      detector: "bare_skill_or_slash_command_invocation_literal",
      reason: "含 skill / 斜杠命令字面量——可能整条只是调用，也可能夹带真实需求，保留供人复核",
      matchedMarker: skillMatch[0].trim(),
      recommendedForRemovalByDefault: false,
    });
  }

  if (isAcknowledgementOnlyPromptWithoutExtractableClaim(channel, body)) {
    flags.push({
      detector: "acknowledgement_only_prompt_without_extractable_claim",
      reason:
        "整条只是确认/续跑词（或不含任何可计数文字），不含可提炼约束；仅限自由输入通道，不影响简短约束与结构化选项",
      matchedMarker: null,
      recommendedForRemovalByDefault: false,
    });
  }

  return flags;
}

// ---------------- 跨转录 fork 副本检测（双锚点） ----------------

export interface ForkDuplicateCandidateSignal {
  signalId: string;
  harness: string;
  channel: IntentChannel;
  text: string;
  timestampIso: string | null;
  sourceFile: string;
  sourceLocator: string;
}

const MINIMUM_REPLAYED_HISTORY_BATCH_COPY_COUNT = 3;

function secondResolutionTimestamp(ts: string | null): string {
  const raw = (ts || "").trim();
  return raw.length >= 19 ? raw.slice(0, 19) : "";
}

export function detectForkedTranscriptDuplicates(
  signals: readonly ForkDuplicateCandidateSignal[],
): Map<string, NoiseFlag> {
  const grouped = new Map<string, ForkDuplicateCandidateSignal[]>();
  for (const signal of signals) {
    if (signal.channel === "user_maintained_agent_instruction_file_section") {
      continue;
    }
    const norm = normalizePromptForDedup(signal.text);
    if (!norm) {
      continue;
    }
    const key = `${signal.harness}\0${signal.channel}\0${norm}`;
    const list = grouped.get(key);
    if (list) {
      list.push(signal);
    } else {
      grouped.set(key, [signal]);
    }
  }

  interface CandidateCopy {
    duplicate: ForkDuplicateCandidateSignal;
    earliest: ForkDuplicateCandidateSignal;
    groupSize: number;
  }

  const candidateCopies = new Map<string, CandidateCopy>();
  for (const group of grouped.values()) {
    if (group.length < 2) {
      continue;
    }
    const distinctFiles = new Set(group.map((s) => s.sourceFile));
    if (distinctFiles.size < 2) {
      continue;
    }
    const ordered = [...group].sort((a, b) => {
      const ta = a.timestampIso?.trim() || "\uffff";
      const tb = b.timestampIso?.trim() || "\uffff";
      if (ta !== tb) {
        return ta < tb ? -1 : 1;
      }
      return a.signalId < b.signalId ? -1 : a.signalId > b.signalId ? 1 : 0;
    });
    const earliest = ordered[0]!;
    for (let i = 1; i < ordered.length; i += 1) {
      const dup = ordered[i]!;
      if (dup.sourceFile === earliest.sourceFile) {
        continue;
      }
      candidateCopies.set(dup.signalId, {
        duplicate: dup,
        earliest,
        groupSize: ordered.length,
      });
    }
  }

  const copiesPerFileSecond = new Map<string, number>();
  for (const { duplicate } of candidateCopies.values()) {
    const sec = secondResolutionTimestamp(duplicate.timestampIso);
    if (sec) {
      const key = `${duplicate.sourceFile}\0${sec}`;
      copiesPerFileSecond.set(key, (copiesPerFileSecond.get(key) ?? 0) + 1);
    }
  }

  const flagged = new Map<string, NoiseFlag>();
  for (const [signalId, { duplicate, earliest, groupSize }] of candidateCopies.entries()) {
    let anchor:
      | "copy_preserved_original_timestamp_and_source_locator"
      | "copy_written_in_one_second_history_replay_batch"
      | null = null;

    if (
      duplicate.timestampIso &&
      duplicate.timestampIso === earliest.timestampIso &&
      duplicate.sourceLocator &&
      duplicate.sourceLocator === earliest.sourceLocator
    ) {
      anchor = "copy_preserved_original_timestamp_and_source_locator";
    } else {
      const sec = secondResolutionTimestamp(duplicate.timestampIso);
      const batchCount = sec
        ? (copiesPerFileSecond.get(`${duplicate.sourceFile}\0${sec}`) ?? 0)
        : 0;
      if (
        batchCount >= MINIMUM_REPLAYED_HISTORY_BATCH_COPY_COUNT &&
        Boolean(earliest.timestampIso) &&
        Boolean(duplicate.timestampIso) &&
        earliest.timestampIso! < duplicate.timestampIso!
      ) {
        anchor = "copy_written_in_one_second_history_replay_batch";
      }
    }

    if (!anchor) {
      continue;
    }

    flagged.set(signalId, {
      detector: "duplicate_text_from_forked_transcript_copy",
      reason:
        anchor === "copy_preserved_original_timestamp_and_source_locator"
          ? "另一份转录里存在同一原始事件：时间戳与 locator 原样保留，是 fork/resume 复制的逐字副本"
          : "同一转录文件同一秒内写入 ≥3 条对应更早转录的消息，属于 resume 重放历史批次",
      matchedMarker: null,
      recommendedForRemovalByDefault: false,
      forkCopyEvidenceAnchor: anchor,
      earliestOccurrenceSignalId: earliest.signalId,
      earliestOccurrenceTimestampIso: earliest.timestampIso,
      duplicateCopyCount: groupSize,
    });
  }

  return flagged;
}
