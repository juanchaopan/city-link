import type { ErrorCode } from '@city-link/protocol';

/** 北京时间偏移（UTC+8，毫秒）。 */
export const BEIJING_OFFSET_MS = 8 * 3_600_000;

/** 一天的毫秒数。 */
export const DAY_MS = 86_400_000;

/** 无 Node 依赖的唯一编号生成器接口。 */
export type IdGenerator = () => string;

const INVITE_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const INVITE_CODE_LENGTH = 12;
const INVITE_CODE_REJECTION_LIMIT = 248;

/** 使用给定随机字节源生成 12 位无模偏差 `[A-Za-z0-9]` 邀请短码。 */
export function generateInviteCodeFromBytes(nextBytes: (size: number) => Uint8Array): string {
  const chars: string[] = [];
  while (chars.length < INVITE_CODE_LENGTH) {
    const buf = nextBytes(24);
    for (const byte of buf) {
      if (byte >= INVITE_CODE_REJECTION_LIMIT) continue;
      chars.push(INVITE_CODE_ALPHABET[byte % INVITE_CODE_ALPHABET.length] ?? 'A');
      if (chars.length >= INVITE_CODE_LENGTH) return chars.join('');
    }
  }
  return chars.join('');
}

/** 浏览器与测试可用的随机字节源（优先 Web Crypto，不依赖 Node API）。 */
export function readWebCryptoRandomBytes(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  const cryptoObj = globalThis.crypto as
    { getRandomValues?: (arr: Uint8Array) => Uint8Array } | undefined;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(buf);
    return buf;
  }
  for (let i = 0; i < size; i += 1) {
    buf[i] = Math.floor(Math.random() * 256);
  }
  return buf;
}

/** 带标准协议错误码的服务端领域错误，由 router 统一映射为失败响应。 */
export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

/** 判断未知异常是否为标准领域错误。 */
export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** 判断城市是否已结束或已盖章待结束（涵盖 `status !== 'active'` 与 `last_batch_result.cityEndReason != null` 窗口）。 */
export function isCityEndedOrEnding(
  city:
    | {
        readonly status: string;
        readonly last_batch_result?: { readonly cityEndReason?: string | null } | null;
      }
    | null
    | undefined,
): boolean {
  if (!city) return true;
  return city.status !== 'active' || city.last_batch_result?.cityEndReason != null;
}

/** 判断值是否为非数组普通对象记录。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 计算给定时间戳对应的北京时间自然日编号（显式按 UTC+8 计算，不依赖容器本地时区）。 */
export function beijingCalendarDay(timestampMs: number): number {
  return Math.floor((timestampMs + BEIJING_OFFSET_MS) / DAY_MS);
}

/** 将时间戳按 UTC+8 格式化为北京时间 `YYYY-MM-DD` 日期串（不依赖容器本地时区）。 */
export function formatBeijingDate(timestampMs: number): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const year = String(shifted.getUTCFullYear());
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 显式按 UTC+8 换算北京时间日期键（YYYYMMDD）与小时键（YYYYMMDDHH），不依赖容器本地时区。 */
export function formatBeijingDateAndHour(timestampMs: number): {
  beijingDate: string;
  beijingHour: string;
} {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const year = String(shifted.getUTCFullYear());
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  const hour = String(shifted.getUTCHours()).padStart(2, '0');
  const beijingDate = `${year}${month}${day}`;
  return { beijingDate, beijingHour: `${beijingDate}${hour}` };
}

/** 构造相邻两位置的规范化 border_pair / gateway 文档主键（字典序小的在前）。 */
export function makeOrderedPairId(slotA: string, slotB: string): string {
  return slotA < slotB ? `${slotA}_${slotB}` : `${slotB}_${slotA}`;
}

/** 按国家序号（从 1 开始）确定性派生 32 位无符号国家种子。 */
export function deriveCountrySeed(countrySeq: number): number {
  const mixed = (Math.imul(countrySeq | 0, 0x9e3779b1) ^ 0x51a7c3d5) >>> 0;
  return mixed === 0 ? 0x13579bdf : mixed;
}

/** 按城市编号与国家种子确定性派生 32 位无符号城市种子。 */
export function deriveCitySeed(cityId: string, countrySeed: number): number {
  let hash = (countrySeed ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < cityId.length; i += 1) {
    hash ^= cityId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash === 0 ? 1 : hash;
}
