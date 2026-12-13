/**
 * 纯 TypeScript 同步 FIPS 180-4 SHA-256 与与区域设置无关的 Canonical JSON 序列化。
 * 零 node:* 依赖，确保浏览器、Vite 前端、离线 IIFE 与 Node 24 同步结果逐字节一致。
 */

import { DsccError } from "./errors.ts";
import type { Digest } from "./schema.ts";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX_CHARS = "0123456789abcdef";
const UTF8_ENCODER = new TextEncoder();

export function encodeUtf8Bytes(input: string): Uint8Array {
  return UTF8_ENCODER.encode(input);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    out += HEX_CHARS[(b >>> 4) & 0x0f]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** 同步纯 TypeScript FIPS 180-4 SHA-256，返回 32 字节摘要。 */
export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  const data = typeof input === "string" ? encodeUtf8Bytes(input) : input;
  const len = data.length;
  // 按 FIPS 180-4：原始字节 + 0x80 + 补零 + 64-bit 大端比特长度，向上对齐到 64 字节块
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;

  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = SHA256_INIT[0]!;
  let h1 = SHA256_INIT[1]!;
  let h2 = SHA256_INIT[2]!;
  let h3 = SHA256_INIT[3]!;
  let h4 = SHA256_INIT[4]!;
  let h5 = SHA256_INIT[5]!;
  let h6 = SHA256_INIT[6]!;
  let h7 = SHA256_INIT[7]!;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256Bytes(input));
}

export function sha256Digest(input: string | Uint8Array): Digest {
  return `sha256:${sha256Hex(input)}`;
}

/**
 * 与审计规格 §7.4 完全一致的链式根摘要算法：
 * root_0 = 32 个 0 字节；对每个 (key, bytes) 计算 root = SHA256(root || utf8(key) || 0x00 || SHA256(bytes))。
 */
export function computeChainedRootHex(
  entries: readonly { key: string; bytes: string | Uint8Array }[],
): string {
  let root: Uint8Array = new Uint8Array(32);
  const zero = new Uint8Array([0]);
  for (const entry of entries) {
    const keyBytes = encodeUtf8Bytes(entry.key);
    const contentHash = sha256Bytes(entry.bytes);
    root = sha256Bytes(concatUint8Arrays([root, keyBytes, zero, contentHash]));
  }
  return bytesToHex(root);
}

export function computeChainedRootDigest(
  entries: readonly { key: string; bytes: string | Uint8Array }[],
): Digest {
  return `sha256:${computeChainedRootHex(entries)}`;
}

/** 码元字典序比较（显式脱离 localeCompare 与 LC_ALL）。 */
export function compareCodeUnitStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeInner(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "boolean") {
    return value ? "true" : "false";
  }
  if (kind === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new DsccError(
        "E_NON_FINITE_NUMBER",
        `Canonical JSON 不允许非有限数值：${String(num)}`,
        { details: { value: String(num) } },
      );
    }
    return Object.is(num, -0) ? "0" : JSON.stringify(num);
  }
  if (kind === "string") {
    return JSON.stringify(value);
  }
  if (kind === "undefined") {
    throw new DsccError("E_INVALID_CLI_ARGS", "Canonical JSON 顶层值不能为 undefined");
  }
  if (kind === "bigint" || kind === "symbol" || kind === "function") {
    throw new DsccError(
      "E_INVALID_CLI_ARGS",
      `Canonical JSON 不支持类型：${kind}`,
    );
  }

  const obj = value as Record<string, unknown> & { toJSON?: () => unknown };
  if (typeof obj.toJSON === "function") {
    return canonicalizeInner(obj.toJSON(), ancestors);
  }

  if (ancestors.has(obj)) {
    throw new DsccError("E_INVALID_CLI_ARGS", "Canonical JSON 检测到循环引用");
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const el = obj[i];
        if (el === undefined || typeof el === "function" || typeof el === "symbol") {
          parts.push("null");
        } else {
          parts.push(canonicalizeInner(el, ancestors));
        }
      }
      return `[${parts.join(",")}]`;
    }

    const keys = Object.keys(obj).sort(compareCodeUnitStrings);
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") {
        continue;
      }
      parts.push(`${JSON.stringify(k)}:${canonicalizeInner(v, ancestors)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/** 生成与键顺序、区域设置和 -0 无关的确定性 Canonical JSON 文本。 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeInner(value, new Set<object>());
}

export function sha256CanonicalJsonHex(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

export function sha256CanonicalJsonDigest(value: unknown): Digest {
  return `sha256:${sha256CanonicalJsonHex(value)}`;
}
