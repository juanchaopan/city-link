/**
 * 纯 TypeScript 二进制流读写、UTF-8 编解码与防解压炸弹 gzip 封装。
 *
 * 不依赖 Node Buffer 或 DOM TextEncoder/TextDecoder，保证微信小游戏与云函数完全兼容。
 */

import { Gunzip, gzipSync } from 'fflate';

const INITIAL_WRITER_CAPACITY = 256;
const UINT32_MODULO = 0x1_0000_0000;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const GZIP_MIN_BYTES = 18;
const GUNZIP_INPUT_CHUNK_BYTES = 1_024;
const MAX_STRING_BYTES = 65_535;
const SECTION_HEADER_BYTES = 5;

/** 将 JS 字符串编码为标准 UTF-8 字节序列。 */
export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    pushUtf8CodePoint(bytes, code);
  }
  return new Uint8Array(bytes);
}

function pushUtf8CodePoint(out: number[], code: number): void {
  if (code < 0x80) {
    out.push(code);
  } else if (code < 0x800) {
    out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
  } else if (code < 0x10000) {
    out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  } else {
    out.push(
      0xf0 | (code >> 18),
      0x80 | ((code >> 12) & 0x3f),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    );
  }
}

function readContinuationByte(bytes: Uint8Array, pos: number): number {
  const b = bytes[pos];
  if (b === undefined || (b & 0xc0) !== 0x80) {
    throw new Error(`Invalid UTF-8 continuation byte at offset ${String(pos)}`);
  }
  return b & 0x3f;
}

function decodeMultiByteUtf8(
  bytes: Uint8Array,
  offset: number,
  lead: number,
): { codePoint: number; size: number } {
  if ((lead & 0xe0) === 0xc0) {
    const b1 = readContinuationByte(bytes, offset + 1);
    return { codePoint: ((lead & 0x1f) << 6) | b1, size: 2 };
  }
  if ((lead & 0xf0) === 0xe0) {
    const b1 = readContinuationByte(bytes, offset + 1);
    const b2 = readContinuationByte(bytes, offset + 2);
    return { codePoint: ((lead & 0x0f) << 12) | (b1 << 6) | b2, size: 3 };
  }
  if ((lead & 0xf8) === 0xf0) {
    const b1 = readContinuationByte(bytes, offset + 1);
    const b2 = readContinuationByte(bytes, offset + 2);
    const b3 = readContinuationByte(bytes, offset + 3);
    return { codePoint: ((lead & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3, size: 4 };
  }
  throw new Error(`Invalid UTF-8 lead byte 0x${lead.toString(16)} at offset ${String(offset)}`);
}

/** 将 UTF-8 字节序列解码为 JS 字符串，非法字节序列抛错。 */
export function decodeUtf8(bytes: Uint8Array): string {
  const parts: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const b0 = bytes[offset] ?? 0;
    if (b0 < 0x80) {
      parts.push(String.fromCharCode(b0));
      offset += 1;
      continue;
    }
    const { codePoint, size } = decodeMultiByteUtf8(bytes, offset, b0);
    if (codePoint > 0x10ffff) {
      throw new Error(`UTF-8 code point out of range: ${String(codePoint)}`);
    }
    parts.push(String.fromCodePoint(codePoint));
    offset += size;
  }
  return parts.join('');
}

/** 将安全整数拆分为小端无符号低 32 位与有符号高 32 位。 */
export function splitSafeInt64(value: number): { lo: number; hi: number } {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Safe integer required for i64 encoding, got ${String(value)}`);
  }
  let lo = value % UINT32_MODULO;
  if (lo < 0) {
    lo += UINT32_MODULO;
  }
  const hi = (value - lo) / UINT32_MODULO;
  return { lo: lo >>> 0, hi };
}

/** 将无符号低 32 位与有符号高 32 位还原为安全整数。 */
export function joinSafeInt64(lo: number, hi: number): number {
  const value = hi * UINT32_MODULO + (lo >>> 0);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Decoded i64 value exceeds safe integer range: ${String(value)}`);
  }
  return value;
}

/** 自动扩容的小端二进制写入器。 */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = INITIAL_WRITER_CAPACITY) {
    this.buf = new Uint8Array(Math.max(16, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos), 0);
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeU8(value: number): void {
    this.ensure(1);
    this.view.setUint8(this.pos, value & 0xff);
    this.pos += 1;
  }

  writeU16(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, value & 0xffff, true);
    this.pos += 2;
  }

  writeI16(value: number): void {
    this.ensure(2);
    this.view.setInt16(this.pos, value, true);
    this.pos += 2;
  }

  writeU32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, value >>> 0, true);
    this.pos += 4;
  }

  writeI32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, value | 0, true);
    this.pos += 4;
  }

  writeSafeInt64(value: number): void {
    const { lo, hi } = splitSafeInt64(value);
    this.ensure(8);
    this.view.setUint32(this.pos, lo, true);
    this.view.setInt32(this.pos + 4, hi, true);
    this.pos += 8;
  }

  writeBool(value: boolean): void {
    this.writeU8(value ? 1 : 0);
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeString(text: string): void {
    const encoded = encodeUtf8(text);
    if (encoded.byteLength > MAX_STRING_BYTES) {
      throw new RangeError(`String UTF-8 length exceeds u16 limit: ${String(encoded.byteLength)}`);
    }
    this.writeU16(encoded.byteLength);
    this.writeBytes(encoded);
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** 带严格边界检查的小端二进制读取器。 */
export class ByteReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  remaining(): number {
    return this.bytes.byteLength - this.pos;
  }

  private requireBytes(count: number): void {
    if (count < 0 || this.pos + count > this.bytes.byteLength) {
      throw new Error(
        `Unexpected EOF: need ${String(count)} bytes, remaining ${String(this.remaining())}`,
      );
    }
  }

  readU8(): number {
    this.requireBytes(1);
    const val = this.view.getUint8(this.pos);
    this.pos += 1;
    return val;
  }

  readU16(): number {
    this.requireBytes(2);
    const val = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return val;
  }

  readI16(): number {
    this.requireBytes(2);
    const val = this.view.getInt16(this.pos, true);
    this.pos += 2;
    return val;
  }

  readU32(): number {
    this.requireBytes(4);
    const val = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readI32(): number {
    this.requireBytes(4);
    const val = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readSafeInt64(): number {
    this.requireBytes(8);
    const lo = this.view.getUint32(this.pos, true);
    const hi = this.view.getInt32(this.pos + 4, true);
    this.pos += 8;
    return joinSafeInt64(lo, hi);
  }

  readBool(): boolean {
    const raw = this.readU8();
    if (raw !== 0 && raw !== 1) {
      throw new Error(`Invalid boolean byte: ${String(raw)}`);
    }
    return raw === 1;
  }

  readBytes(length: number): Uint8Array {
    this.requireBytes(length);
    const slice = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    const len = this.readU16();
    return decodeUtf8(this.readBytes(len));
  }
}

/** 写入单个段（u8 sectionId + u32 byteLength + payload）。 */
export function writeSection(writer: ByteWriter, sectionId: number, payload: Uint8Array): void {
  writer.writeU8(sectionId);
  writer.writeU32(payload.byteLength);
  writer.writeBytes(payload);
}

/** 读取并校验全部段，禁止越界与重复段 ID。 */
export function readSections(payload: Uint8Array): Map<number, Uint8Array> {
  const reader = new ByteReader(payload);
  const sections = new Map<number, Uint8Array>();
  while (reader.remaining() > 0) {
    if (reader.remaining() < SECTION_HEADER_BYTES) {
      throw new Error('Truncated section header in binary payload');
    }
    const sectionId = reader.readU8();
    const byteLength = reader.readU32();
    if (sections.has(sectionId)) {
      throw new Error(`Duplicate binary section ID: ${String(sectionId)}`);
    }
    sections.set(sectionId, reader.readBytes(byteLength));
  }
  return sections;
}

/** 从段映射中获取必需段，缺失时抛出清晰错误。 */
export function requireSection(sections: Map<number, Uint8Array>, sectionId: number): Uint8Array {
  const data = sections.get(sectionId);
  if (!data) {
    throw new Error(`Missing required binary section ID: ${String(sectionId)}`);
  }
  return data;
}

/** 确定性 gzip 压缩（固定 mtime = 0）。 */
export function compressGzipDeterministic(raw: Uint8Array): Uint8Array {
  return gzipSync(raw, { mtime: 0 });
}

function streamGunzipBounded(gzBytes: Uint8Array, limit: number, declaredSize: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalOut = 0;
  const gunzip = new Gunzip((chunk) => {
    if (totalOut + chunk.byteLength > limit) {
      throw new Error(
        `Decompressed size exceeds bound: >${String(limit)} (declared ${String(declaredSize)})`,
      );
    }
    if (chunk.byteLength > 0) {
      chunks.push(chunk.slice());
      totalOut += chunk.byteLength;
    }
  });
  gunzip.onmember = () => {
    throw new Error('Multi-member gzip stream is not supported');
  };
  for (let offset = 0; offset < gzBytes.byteLength; offset += GUNZIP_INPUT_CHUNK_BYTES) {
    const end = Math.min(gzBytes.byteLength, offset + GUNZIP_INPUT_CHUNK_BYTES);
    gunzip.push(gzBytes.subarray(offset, end), end >= gzBytes.byteLength);
  }
  if (totalOut !== declaredSize) {
    throw new Error(
      `Decompressed size mismatch: got ${String(totalOut)}, declared ${String(declaredSize)}`,
    );
  }
  const out = new Uint8Array(totalOut);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** 安全解压 gzip 字节流，校验头部魔数、压缩上限、尾部声明尺寸并流式限流解压，防范解压炸弹与伪造 ISIZE。 */
export function decompressGzipBounded(
  gzBytes: Uint8Array,
  minRawBytes: number,
  maxCompressedBytes: number,
  maxRawBytes: number,
): Uint8Array {
  if (gzBytes.byteLength < GZIP_MIN_BYTES || gzBytes.byteLength > maxCompressedBytes) {
    throw new Error(`Invalid compressed byte length: ${String(gzBytes.byteLength)}`);
  }
  if (gzBytes[0] !== GZIP_MAGIC_0 || gzBytes[1] !== GZIP_MAGIC_1) {
    throw new Error('Invalid gzip magic header');
  }
  const view = new DataView(gzBytes.buffer, gzBytes.byteOffset, gzBytes.byteLength);
  const declaredSize = view.getUint32(gzBytes.byteLength - 4, true);
  if (declaredSize < minRawBytes || declaredSize > maxRawBytes) {
    throw new Error(`Uncompressed size out of bounds: ${String(declaredSize)}`);
  }
  return streamGunzipBounded(gzBytes, Math.min(maxRawBytes, declaredSize), declaredSize);
}

/** 校验并断言一个非负安全整数。 */
export function assertNonNegSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer: ${String(value)}`);
  }
  return value;
}

/** 写入可空非负安全整数（u8 存在标志 + 可选 i64）。 */
export function writeNullableSafeInt64(
  writer: ByteWriter,
  value: number | null,
  label: string,
): void {
  writer.writeBool(value !== null);
  if (value !== null) {
    writer.writeSafeInt64(assertNonNegSafeInt(value, label));
  }
}

/** 读取可空非负安全整数（u8 存在标志 + 可选 i64）。 */
export function readNullableSafeInt64(reader: ByteReader, label: string): number | null {
  if (!reader.readBool()) return null;
  return assertNonNegSafeInt(reader.readSafeInt64(), label);
}

/** 校验并断言一个非负整数计数在安全范围内（防畸形长度导致 OOM）。 */
export function assertBoundedCount(count: number, max: number, label: string): number {
  if (!Number.isSafeInteger(count) || count < 0 || count > max) {
    throw new Error(`${label} count out of range: ${String(count)} (max ${String(max)})`);
  }
  return count;
}

/** 将四字节 ASCII 魔数写入缓冲区前 4 字节。 */
export function writeMagic4(out: Uint8Array, magic: string): void {
  for (let i = 0; i < 4; i++) {
    out[i] = magic.charCodeAt(i) & 0xff;
  }
}

/** 校验缓冲区前 4 字节是否匹配预期魔数。 */
export function assertMagic4(bytes: Uint8Array, magic: string, label: string): void {
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== (magic.charCodeAt(i) & 0xff)) {
      throw new Error(`Invalid ${label} magic header`);
    }
  }
}
