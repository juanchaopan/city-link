import type { AdminAuth } from '@city-link/protocol';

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

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const HMAC_BLOCK_BYTES = 64;

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** 计算字符串按 UTF-8 编码后的字节长度（无 Node 依赖，兼容浏览器与云函数）。 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 将 JS 字符串编码为 UTF-8 字节数组（纯 TS 实现，兼容浏览器与 Node）。 */
export function utf8ToBytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code <= 0x7f) {
      out.push(code);
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
        i += 1;
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function padSha256Input(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x1_0000_0000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);
  return padded;
}

function readU32(arr: Uint32Array, index: number): number {
  return arr[index] ?? 0;
}

function expandMessageSchedule(view: DataView, offset: number, w: Uint32Array): void {
  for (let i = 0; i < 16; i += 1) {
    w[i] = view.getUint32(offset + i * 4, false);
  }
  for (let i = 16; i < 64; i += 1) {
    const w15 = readU32(w, i - 15);
    const w2 = readU32(w, i - 2);
    const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
    w[i] = (readU32(w, i - 16) + s0 + readU32(w, i - 7) + s1) >>> 0;
  }
}

function compressSha256Block(h: Uint32Array, w: Uint32Array): void {
  let a = readU32(h, 0);
  let b = readU32(h, 1);
  let c = readU32(h, 2);
  let d = readU32(h, 3);
  let e = readU32(h, 4);
  let f = readU32(h, 5);
  let g = readU32(h, 6);
  let hh = readU32(h, 7);

  for (let i = 0; i < 64; i += 1) {
    const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (hh + s1 + ch + readU32(SHA256_K, i) + readU32(w, i)) >>> 0;
    const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + maj) >>> 0;

    hh = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  h[0] = (readU32(h, 0) + a) >>> 0;
  h[1] = (readU32(h, 1) + b) >>> 0;
  h[2] = (readU32(h, 2) + c) >>> 0;
  h[3] = (readU32(h, 3) + d) >>> 0;
  h[4] = (readU32(h, 4) + e) >>> 0;
  h[5] = (readU32(h, 5) + f) >>> 0;
  h[6] = (readU32(h, 6) + g) >>> 0;
  h[7] = (readU32(h, 7) + hh) >>> 0;
}

/** 计算输入字节的 SHA-256 摘要（32 字节，纯 TS 无平台依赖）。 */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  const padded = padSha256Input(data);
  const view = new DataView(padded.buffer);
  const h = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    expandMessageSchedule(view, offset, w);
    compressSha256Block(h, w);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, h[i] ?? 0, false);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** 计算字符串或字节数组的 64 位小写十六进制 SHA-256 摘要。 */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;
  return bytesToHex(sha256Bytes(bytes));
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const combined = new Uint8Array(a.length + b.length);
  combined.set(a);
  combined.set(b, a.length);
  return combined;
}

/** 计算 RFC 2104 HMAC-SHA256（返回 64 位小写十六进制字符串，无 Node 依赖）。 */
export function hmacSha256Hex(secret: string, message: string): string {
  const rawKey = utf8ToBytes(secret);
  const key = rawKey.length > HMAC_BLOCK_BYTES ? sha256Bytes(rawKey) : rawKey;
  const paddedKey = new Uint8Array(HMAC_BLOCK_BYTES);
  paddedKey.set(key);

  const innerPad = new Uint8Array(HMAC_BLOCK_BYTES);
  const outerPad = new Uint8Array(HMAC_BLOCK_BYTES);
  for (let i = 0; i < HMAC_BLOCK_BYTES; i += 1) {
    const byte = paddedKey[i] ?? 0;
    innerPad[i] = byte ^ 0x36;
    outerPad[i] = byte ^ 0x5c;
  }

  const innerHash = sha256Bytes(concatBytes(innerPad, utf8ToBytes(message)));
  return bytesToHex(sha256Bytes(concatBytes(outerPad, innerHash)));
}

/** 常时间十六进制字符串比对，长度不等直接返回 false。 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 按键名字典序递归稳定序列化 JSON（忽略对象值为 undefined 的键，与签名规范一致）。 */
export function canonicalJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item)));
    return `[${items.join(',')}]`;
  }
  if (isPlainJsonObject(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const child = value[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(child)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 按设计规范构造管理通道 HMAC 签名原串（移除顶层 adminAuth 后计算规范 JSON 摘要）。 */
export function buildAdminSigningString(
  payload: Record<string, unknown>,
  params: { actor: string; timestamp: number; nonce: string; action: string },
): string {
  const withoutAuth: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'adminAuth' || value === undefined) continue;
    withoutAuth[key] = value;
  }
  const bodyHash = sha256Hex(canonicalJsonStringify(withoutAuth));
  return `${params.actor}\n${String(params.timestamp)}\n${params.nonce}\n${params.action}\n${bodyHash}`;
}

export interface SignAdminRequestOptions {
  secret: string;
  actor?: string;
  timestamp: number;
  nonce: string;
}

/** 为无 openid 管理通道请求附加 HMAC-SHA256 `adminAuth`（供内存模式与单测使用）。 */
export function signAdminRequest<T extends Record<string, unknown> & { action: string }>(
  payloadWithoutAuth: T,
  options: SignAdminRequestOptions,
): T & { adminAuth: AdminAuth } {
  const actor = options.actor ?? 'admin';
  const signingString = buildAdminSigningString(payloadWithoutAuth, {
    actor,
    timestamp: options.timestamp,
    nonce: options.nonce,
    action: payloadWithoutAuth.action,
  });
  const signature = hmacSha256Hex(options.secret, signingString);
  const rest = { ...payloadWithoutAuth };
  delete rest.adminAuth;
  return {
    ...rest,
    adminAuth: {
      actor,
      timestamp: options.timestamp,
      nonce: options.nonce,
      signature,
    },
  };
}
