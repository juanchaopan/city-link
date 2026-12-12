/**
 * 纯整数与定点数学原语。
 *
 * 绝不使用 Math.pow / Math.exp / Math.log / 三角函数，保证客户端与服务端在所有 JS 引擎下结果逐位一致。
 */

import { intDiv } from './config/validate-helpers';

const Q16_SCALE = 65_536;
const HALF_POW_SEGMENTS = 64;
const SUB_STEP_SCALE = 1_024;
const MAX_HALVINGS = 53;

/**
 * 64 段 2^(-i / 64) 的 Q16 定点查找表（i = 0..64，每项为 round(2^(-i/64) * 65536)）。
 * 配合段内线性插值，在 [0, 1) 区间内最大相对误差 < 0.004%，远低于 0.05% 精度要求。
 */
const HALF_POW_Q16: readonly number[] = [
  65536, 64830, 64132, 63441, 62757, 62081, 61413, 60751, 60097, 59449, 58809, 58176, 57549, 56929,
  56316, 55709, 55109, 54515, 53928, 53347, 52773, 52204, 51642, 51085, 50535, 49991, 49452, 48920,
  48393, 47871, 47356, 46846, 46341, 45842, 45348, 44859, 44376, 43898, 43425, 42958, 42495, 42037,
  41584, 41136, 40693, 40255, 39821, 39392, 38968, 38548, 38133, 37722, 37316, 36914, 36516, 36123,
  35734, 35349, 34968, 34591, 34219, 33850, 33486, 33125, 32768,
];

function assertNonNegSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} 必须为非负安全整数，收到: ${String(value)}`);
  }
}

function assertPositiveSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} 必须为正安全整数，收到: ${String(value)}`);
  }
}

/** 非负安全整数向下取整除法：floor(numerator / denominator)。 */
export function floorDiv(numerator: number, denominator: number): number {
  assertNonNegSafeInt(numerator, 'numerator');
  assertPositiveSafeInt(denominator, 'denominator');
  return intDiv(numerator, denominator);
}

/** 非负安全整数向上取整除法：ceil(numerator / denominator)。 */
export function ceilDiv(numerator: number, denominator: number): number {
  assertNonNegSafeInt(numerator, 'numerator');
  assertPositiveSafeInt(denominator, 'denominator');
  if (numerator === 0) return 0;
  const q = intDiv(numerator, denominator);
  const r = numerator - q * denominator;
  return r === 0 ? q : q + 1;
}

/**
 * 纯安全整数二分累加计算 floor(a * b / d) 与余数，要求 0 <= a < d 且 0 <= b < d。
 * 使用无溢出差值比较（不计算 remainder + x 或 x * 2 的越界中间值），
 * 保证任意 1 <= d <= Number.MAX_SAFE_INTEGER 均严格不丢精度。
 */
function smallMulDivMod(a: number, b: number, d: number): { quotient: number; remainder: number } {
  let quotient = 0;
  let remainder = 0;
  let x = a;
  let y = b;

  while (y > 0) {
    if (y % 2 === 1) {
      const gap = d - remainder;
      if (x >= gap) {
        quotient += 1;
        remainder = x - gap;
      } else {
        remainder += x;
      }
    }
    y = intDiv(y, 2);
    if (y > 0) {
      const gap = d - x;
      if (x >= gap) {
        quotient += y;
        x = x - gap;
      } else {
        x += x;
      }
    }
  }
  return { quotient, remainder };
}

function mulDivWithRemainder(
  a: number,
  b: number,
  denominator: number,
): { quotient: number; remainder: number } {
  assertNonNegSafeInt(a, 'a');
  assertNonNegSafeInt(b, 'b');
  assertPositiveSafeInt(denominator, 'denominator');
  if (a === 0 || b === 0) {
    return { quotient: 0, remainder: 0 };
  }
  if (a <= intDiv(Number.MAX_SAFE_INTEGER, b)) {
    const product = a * b;
    const quotient = intDiv(product, denominator);
    return { quotient, remainder: product - quotient * denominator };
  }
  const qA = intDiv(a, denominator);
  const rA = a - qA * denominator;
  const qB = intDiv(b, denominator);
  const rB = b - qB * denominator;
  const tail = smallMulDivMod(rA, rB, denominator);
  return {
    quotient: qA * b + rA * qB + tail.quotient,
    remainder: tail.remainder,
  };
}

const FAST_MUL_LIMIT = 67_108_863;

/** 防溢出纯整数乘除（向下取整）：floor(a * b / denominator)。 */
export function mulDivFloor(a: number, b: number, denominator: number): number {
  if (
    a >= 0 &&
    b >= 0 &&
    denominator > 0 &&
    a <= FAST_MUL_LIMIT &&
    b <= FAST_MUL_LIMIT &&
    Number.isInteger(a) &&
    Number.isInteger(b) &&
    Number.isInteger(denominator)
  ) {
    return intDiv(a * b, denominator);
  }
  return mulDivWithRemainder(a, b, denominator).quotient;
}

/** 防溢出纯整数乘除（向上取整）：ceil(a * b / denominator)。 */
export function mulDivCeil(a: number, b: number, denominator: number): number {
  const { quotient, remainder } = mulDivWithRemainder(a, b, denominator);
  return remainder === 0 ? quotient : quotient + 1;
}

/** 将整数夹紧在 [min, max] 闭区间内。 */
export function clampInt(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function pow2SafeInt(exp: number): number {
  let result = 1;
  for (let i = 0; i < exp; i++) {
    result *= 2;
  }
  return result;
}

function lookupFracDecayQ16(remMilli: number, halfLifeMilli: number): number {
  const scaledSeg = mulDivFloor(remMilli, HALF_POW_SEGMENTS * SUB_STEP_SCALE, halfLifeMilli);
  const segIndex = intDiv(scaledSeg, SUB_STEP_SCALE);
  const subOffset = scaledSeg - segIndex * SUB_STEP_SCALE;
  const y0 = HALF_POW_Q16[segIndex] ?? Q16_SCALE;
  const y1 = HALF_POW_Q16[segIndex + 1] ?? 32_768;
  return y0 - intDiv((y0 - y1) * subOffset, SUB_STEP_SCALE);
}

/**
 * 纯整数定点指数衰减：计算 floor(value * 0.5^(elapsedHours / halfLifeHours))。
 *
 * - `elapsedHoursMilli` 为经过的游戏小时数 × 1000（毫小时，非负整数）
 * - `halfLifeHours` 为半衰期（游戏小时，正整数）
 * - 完整半衰期通过 2^k 整除处理，小数部分 [0, 1) 通过 64 段 Q16 线性插值表计算
 */
export function decayByHalfLife(
  value: number,
  elapsedHoursMilli: number,
  halfLifeHours: number,
): number {
  assertNonNegSafeInt(value, 'value');
  assertNonNegSafeInt(elapsedHoursMilli, 'elapsedHoursMilli');
  assertPositiveSafeInt(halfLifeHours, 'halfLifeHours');

  if (value === 0 || elapsedHoursMilli === 0) {
    return value;
  }

  const halfLifeMilli = halfLifeHours * 1_000;
  const fullHalvings = intDiv(elapsedHoursMilli, halfLifeMilli);
  if (fullHalvings >= MAX_HALVINGS) {
    return 0;
  }

  const remMilli = elapsedHoursMilli - fullHalvings * halfLifeMilli;
  const factorQ16 = lookupFracDecayQ16(remMilli, halfLifeMilli);
  const afterFrac = mulDivFloor(value, factorQ16, Q16_SCALE);
  if (fullHalvings === 0) {
    return afterFrac;
  }
  return intDiv(afterFrac, pow2SafeInt(fullHalvings));
}
