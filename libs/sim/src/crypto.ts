/**
 * 纯 TypeScript 确定性校验和与密码学哈希（IEEE 802.3 CRC-32 与 FIPS 180-4 SHA-256）。
 *
 * 零浮点运算、零随机源、零平台或 Node/DOM API，在微信小游戏、浏览器与云函数中产出逐位一致结果。
 */

const CRC32_POLYNOMIAL = 0xedb88320;
const HEX_DIGITS = '0123456789abcdef';

/** 预计算 256 项 IEEE 802.3 CRC-32 查找表。 */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ CRC32_POLYNOMIAL : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

/** FIPS 180-4 SHA-256 64 轮常量。 */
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

/** FIPS 180-4 SHA-256 初始哈希状态。 */
const SHA256_INIT_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function padSha256Message(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  const rem = (len + 9) & 63;
  const paddedLen = rem === 0 ? len + 9 : len + 9 + (64 - rem);
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[len] = 0x80;

  const bitLenHi = (len - (len % 0x20000000)) / 0x20000000;
  const bitLenLo = (len << 3) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi >>> 0, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);
  return padded;
}

function u32At(arr: Uint32Array, idx: number): number {
  return arr[idx] ?? 0;
}

function expandMessageSchedule(blockView: DataView, blockOffset: number, w: Uint32Array): void {
  for (let i = 0; i < 16; i++) {
    w[i] = blockView.getUint32(blockOffset + i * 4, false);
  }
  for (let i = 16; i < 64; i++) {
    const w15 = u32At(w, i - 15);
    const w2 = u32At(w, i - 2);
    const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
    w[i] = (u32At(w, i - 16) + s0 + u32At(w, i - 7) + s1) >>> 0;
  }
}

function compressSha256Block(h: Uint32Array, w: Uint32Array): void {
  let a = u32At(h, 0);
  let b = u32At(h, 1);
  let c = u32At(h, 2);
  let d = u32At(h, 3);
  let e = u32At(h, 4);
  let f = u32At(h, 5);
  let g = u32At(h, 6);
  let hh = u32At(h, 7);

  for (let i = 0; i < 64; i++) {
    const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (hh + s1 + ch + u32At(SHA256_K, i) + u32At(w, i)) >>> 0;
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

  const deltas = [a, b, c, d, e, f, g, hh];
  for (let i = 0; i < 8; i++) {
    h[i] = (u32At(h, i) + (deltas[i] ?? 0)) >>> 0;
  }
}

function wordsToLowerHex(words: Uint32Array): string {
  let out = '';
  for (const word of words) {
    for (let shift = 28; shift >= 0; shift -= 4) {
      out += HEX_DIGITS[(word >>> shift) & 0x0f] ?? '0';
    }
  }
  return out;
}

/** 计算字节序列的标准 IEEE 802.3 CRC-32 校验和（返回无符号 32 位整数）。 */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    const idx = (crc ^ byte) & 0xff;
    crc = (crc >>> 8) ^ (CRC32_TABLE[idx] ?? 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 计算字节序列的标准 FIPS 180-4 SHA-256 摘要（返回 64 位小写十六进制字符串）。 */
export function sha256Hex(bytes: Uint8Array): string {
  const padded = padSha256Message(bytes);
  const view = new DataView(padded.buffer);
  const h = new Uint32Array(SHA256_INIT_H);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.byteLength; offset += 64) {
    expandMessageSchedule(view, offset, w);
    compressSha256Block(h, w);
  }
  return wordsToLowerHex(h);
}
