/** Q16 定点数小数位数。 */
export const Q = 16;

/** Q16 定点数常量 1.0。 */
export const ONE = 1 << Q;

/** Q16 定点数常量 0.5。 */
export const HALF = 1 << (Q - 1);

/** 256 项 Q16 正弦查找表（round(sin(2πi/256) * 65536)）。 */
export const SIN_LUT = new Int32Array([
  0, 1608, 3216, 4821, 6424, 8022, 9616, 11204, 12785, 14359, 15924, 17479, 19024, 20557, 22078,
  23586, 25080, 26558, 28020, 29466, 30893, 32303, 33692, 35062, 36410, 37736, 39040, 40320, 41576,
  42806, 44011, 45190, 46341, 47464, 48559, 49624, 50660, 51665, 52639, 53581, 54491, 55368, 56212,
  57022, 57798, 58538, 59244, 59914, 60547, 61145, 61705, 62228, 62714, 63162, 63572, 63944, 64277,
  64571, 64827, 65043, 65220, 65358, 65457, 65516, 65536, 65516, 65457, 65358, 65220, 65043, 64827,
  64571, 64277, 63944, 63572, 63162, 62714, 62228, 61705, 61145, 60547, 59914, 59244, 58538, 57798,
  57022, 56212, 55368, 54491, 53581, 52639, 51665, 50660, 49624, 48559, 47464, 46341, 45190, 44011,
  42806, 41576, 40320, 39040, 37736, 36410, 35062, 33692, 32303, 30893, 29466, 28020, 26558, 25080,
  23586, 22078, 20557, 19024, 17479, 15924, 14359, 12785, 11204, 9616, 8022, 6424, 4821, 3216, 1608,
  0, -1608, -3216, -4821, -6424, -8022, -9616, -11204, -12785, -14359, -15924, -17479, -19024,
  -20557, -22078, -23586, -25080, -26558, -28020, -29466, -30893, -32303, -33692, -35062, -36410,
  -37736, -39040, -40320, -41576, -42806, -44011, -45190, -46341, -47464, -48559, -49624, -50660,
  -51665, -52639, -53581, -54491, -55368, -56212, -57022, -57798, -58538, -59244, -59914, -60547,
  -61145, -61705, -62228, -62714, -63162, -63572, -63944, -64277, -64571, -64827, -65043, -65220,
  -65358, -65457, -65516, -65536, -65516, -65457, -65358, -65220, -65043, -64827, -64571, -64277,
  -63944, -63572, -63162, -62714, -62228, -61705, -61145, -60547, -59914, -59244, -58538, -57798,
  -57022, -56212, -55368, -54491, -53581, -52639, -51665, -50660, -49624, -48559, -47464, -46341,
  -45190, -44011, -42806, -41576, -40320, -39040, -37736, -36410, -35062, -33692, -32303, -30893,
  -29466, -28020, -26558, -25080, -23586, -22078, -20557, -19024, -17479, -15924, -14359, -12785,
  -11204, -9616, -8022, -6424, -4821, -3216, -1608,
]);

/** 单态安全读取 Uint8Array 元素，便于 V8 内联优化且避免 undefined 分支。 */
export function u8(arr: Uint8Array, idx: number): number {
  return arr[idx] ?? 0;
}

/** 单态安全读取 Int8Array 元素。 */
export function i8(arr: Int8Array, idx: number): number {
  return arr[idx] ?? 0;
}

/** 单态安全读取 Uint16Array 元素。 */
export function u16(arr: Uint16Array, idx: number): number {
  return arr[idx] ?? 0;
}

/** 单态安全读取 Int16Array 元素。 */
export function i16(arr: Int16Array, idx: number): number {
  return arr[idx] ?? 0;
}

/** 单态安全读取 Int32Array 元素。 */
export function i32(arr: Int32Array, idx: number): number {
  return arr[idx] ?? 0;
}

function hb(arr: HeightBuffer, idx: number): number {
  return arr[idx] ?? 0;
}

/** 确定性 32 位伪随机数生成器接口。 */
export interface Rng {
  nextU32(): number;
  nextInt(max: number): number;
  nextRange(min: number, max: number): number;
  nextQ16(): number;
}

/** 查表计算 Q16 正弦值（angle256 为 0..255 的圆周角）。 */
export function sinQ16(angle256: number): number {
  return SIN_LUT[angle256 & 255] ?? 0;
}

/** 查表计算 Q16 余弦值（angle256 为 0..255 的圆周角）。 */
export function cosQ16(angle256: number): number {
  return SIN_LUT[(angle256 + 64) & 255] ?? 0;
}

/** 纯 32 位有符号 Q16 乘法（拆高低 16 位避免溢出与浮点误差）。 */
export function mulQ16(a: number, b: number): number {
  const ai = a | 0;
  const bi = b | 0;
  const aHi = ai >> 16;
  const aLo = ai & 0xffff;
  const bHi = bi >> 16;
  const bLo = bi & 0xffff;
  return (
    ((Math.imul(aHi, bHi) << 16) +
      Math.imul(aHi, bLo) +
      Math.imul(aLo, bHi) +
      (Math.imul(aLo, bLo) >>> 16)) |
    0
  );
}

/** 非负 32 位整数精确向下取整平方根（纯整数牛顿迭代）。 */
export function isqrt(n: number): number {
  if (n <= 0) return 0;
  let x = n;
  let y = (x + 1) >>> 1;
  while (y < x) {
    x = y;
    y = (x + ((n / x) | 0)) >>> 1;
  }
  return x;
}

/** 纯整数二维欧氏距离（向下取整）。 */
export function ihypot(dx: number, dy: number): number {
  return isqrt(dx * dx + dy * dy);
}

/** 创建 32 位确定性 PRNG（mulberry32 纯整数版）。 */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextU32,
    nextInt(max: number): number {
      if (max <= 1) return 0;
      return nextU32() % max;
    },
    nextRange(min: number, max: number): number {
      if (max <= min) return min;
      return min + (nextU32() % (max - min + 1));
    },
    nextQ16(): number {
      return nextU32() >>> 16;
    },
  };
}

/** 坐标顺序无关的 2D 确定性整数哈希，返回 uint32。 */
export function hash2D(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** 1D 确定性整数哈希，返回 uint32。 */
export function hash1D(seed: number, x: number): number {
  let h = (seed ^ Math.imul(x | 0, 0x27d4eb2d)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Q16 平滑插值曲线：3t^2 - 2t^3，t ∈ [0, 65536]。 */
export function smoothQ16(t: number): number {
  const t2 = Math.imul(t, t) >>> 16;
  const k = (3 * ONE - (t << 1)) | 0;
  return mulQ16(t2, k);
}

/** Q16 一维 Value Noise（cellShift 为 2 的幂次，返回 [0, 65535]）。 */
export function valueNoise1D(seed: number, gx: number, cellShift: number): number {
  const mask = (1 << cellShift) - 1;
  const ix = gx >> cellShift;
  const fx = (gx & mask) << (Q - cellShift);
  const s = smoothQ16(fx);
  const v0 = hash1D(seed, ix) >>> 16;
  const v1 = hash1D(seed, ix + 1) >>> 16;
  return (v0 + mulQ16(v1 - v0, s)) | 0;
}

/** Q16 二维无缝 Value Noise（全局坐标直接采样，返回 [0, 65535]）。 */
export function valueNoise2D(seed: number, gx: number, gy: number, cellShift: number): number {
  const mask = (1 << cellShift) - 1;
  const ix = gx >> cellShift;
  const iy = gy >> cellShift;
  const fx = (gx & mask) << (Q - cellShift);
  const fy = (gy & mask) << (Q - cellShift);
  const sx = smoothQ16(fx);
  const sy = smoothQ16(fy);

  const v00 = hash2D(seed, ix, iy) >>> 16;
  const v10 = hash2D(seed, ix + 1, iy) >>> 16;
  const v01 = hash2D(seed, ix, iy + 1) >>> 16;
  const v11 = hash2D(seed, ix + 1, iy + 1) >>> 16;

  const top = (v00 + mulQ16(v10 - v00, sx)) | 0;
  const bot = (v01 + mulQ16(v11 - v01, sx)) | 0;
  return (top + mulQ16(bot - top, sy)) | 0;
}

/** Q16 多倍频 2D fBm（每倍频格距减半、权重减半，归一化回 [0, 65535]）。 */
export function fbm2D(
  seed: number,
  gx: number,
  gy: number,
  baseShift: number,
  octaves: number,
): number {
  let sum = 0;
  let weight = ONE >> 1;
  let norm = 0;
  let shift = baseShift;
  for (let o = 0; o < octaves; o++) {
    const n = valueNoise2D((seed + Math.imul(o + 1, 0x9e3779b1)) | 0, gx, gy, shift);
    sum += mulQ16(n, weight);
    norm += weight;
    weight >>= 1;
    if (shift > 1) shift--;
  }
  if (norm === 0) return 0;
  return Math.min(65535, Math.floor((sum * ONE) / norm));
}

type HeightBuffer = Int16Array | Uint8Array;

function betterBound(cand: number, best: number, sign: 1 | -1): number {
  return sign > 0 ? (cand < best ? cand : best) : cand > best ? cand : best;
}

function sweep1D(
  arr: HeightBuffer,
  len: number,
  sign: 1 | -1,
  slopeRun: number,
  step: 1 | -1,
): void {
  const start = step > 0 ? 0 : len - 1;
  const end = step > 0 ? len : -1;
  for (let i = start; i !== end; i += step) {
    let best = arr[i] ?? 0;
    const avail = step > 0 ? i : len - 1 - i;
    const dMax = avail < slopeRun ? avail : slopeRun;
    for (let d = 1; d <= dMax; d++) {
      const cand = (arr[i - step * d] ?? 0) + sign;
      best = betterBound(cand, best, sign);
    }
    arr[i] = best;
  }
}

/** 一维切比雪夫约束传播（sign = -1 求下界，sign = +1 求上界）。 */
export function propagate1D(arr: HeightBuffer, len: number, sign: 1 | -1, slopeRun = 1): void {
  sweep1D(arr, len, sign, slopeRun, 1);
  sweep1D(arr, len, sign, slopeRun, -1);
}

function relaxRun1Row(field: HeightBuffer, v: number, y: number, sign: 1 | -1, dir: 1 | -1): void {
  const row = y * v;
  const prevY = y - dir;
  const hasPrevRow = prevY >= 0 && prevY < v;
  const prevRow = prevY * v;
  const xStart = dir > 0 ? 0 : v - 1;
  const xEnd = dir > 0 ? v : -1;

  for (let x = xStart; x !== xEnd; x += dir) {
    let best = hb(field, row + x);
    const prevX = x - dir;
    if (prevX >= 0 && prevX < v) best = betterBound(hb(field, row + prevX) + sign, best, sign);
    if (hasPrevRow) {
      best = betterBound(hb(field, prevRow + x) + sign, best, sign);
      if (x > 0) best = betterBound(hb(field, prevRow + x - 1) + sign, best, sign);
      if (x + 1 < v) best = betterBound(hb(field, prevRow + x + 1) + sign, best, sign);
    }
    field[row + x] = best;
  }
}

function relaxRowSegment(
  params: GeneralPassParams,
  rowOffset: number,
  xFrom: number,
  xTo: number,
  initBest: number,
): number {
  const { field, sign } = params;
  let best = initBest;
  for (let px = xFrom; px <= xTo; px++) {
    best = betterBound(hb(field, rowOffset + px) + sign, best, sign);
  }
  return best;
}

interface GeneralPassParams {
  field: HeightBuffer;
  v: number;
  sign: 1 | -1;
  radius: number;
  dir: 1 | -1;
}

function relaxGeneralCell(params: GeneralPassParams, x: number, y: number): void {
  const { field, v, radius, dir } = params;
  const row = y * v;
  let best = hb(field, row + x);
  const xMin = Math.max(0, x - radius);
  const xMax = Math.min(v - 1, x + radius);

  const yFrom = dir > 0 ? Math.max(0, y - radius) : y + 1;
  const yTo = dir > 0 ? y - 1 : Math.min(v - 1, y + radius);
  for (let py = yFrom; py <= yTo; py++) {
    best = relaxRowSegment(params, py * v, xMin, xMax, best);
  }

  const sameFrom = dir > 0 ? xMin : x + 1;
  const sameTo = dir > 0 ? x - 1 : xMax;
  field[row + x] = relaxRowSegment(params, row, sameFrom, sameTo, best);
}

function propagateGeneralPass(params: GeneralPassParams): void {
  const { v, dir } = params;
  const start = dir > 0 ? 0 : v - 1;
  const end = dir > 0 ? v : -1;
  for (let y = start; y !== end; y += dir) {
    for (let x = start; x !== end; x += dir) {
      relaxGeneralCell(params, x, y);
    }
  }
}

/** 二维切比雪夫约束传播（sign = -1 下界，sign = +1 上界）。 */
export function propagate(field: HeightBuffer, v: number, sign: 1 | -1, slopeRun = 1): void {
  if (slopeRun === 1) {
    for (let y = 0; y < v; y++) relaxRun1Row(field, v, y, sign, 1);
    for (let y = v - 1; y >= 0; y--) relaxRun1Row(field, v, y, sign, -1);
    return;
  }
  propagateGeneralPass({ field, v, sign, radius: slopeRun, dir: 1 });
  propagateGeneralPass({ field, v, sign, radius: slopeRun, dir: -1 });
}

/** 约束传播上下界计算结果。 */
export interface BoundsResult {
  lower: Int16Array;
  upper: Int16Array;
  conflicts: number;
}

function initBoundBuffers(
  pins: Int8Array,
  lower: Int16Array,
  upper: Int16Array,
  len: number,
): void {
  for (let i = 0; i < len; i++) {
    const p = i8(pins, i);
    lower[i] = p >= 0 ? p : -100;
    upper[i] = p >= 0 ? p : 100;
  }
}

/** 由钉死顶点数组 pins（-1 表示未钉死）计算全局上下界，支持传入复用缓冲区。 */
export function computeBounds(
  pins: Int8Array,
  v: number,
  maxLevel: number,
  slopeRun = 1,
  buffers?: { lower: Int16Array; upper: Int16Array },
): BoundsResult {
  const len = v * v;
  const lower = buffers?.lower ?? new Int16Array(len);
  const upper = buffers?.upper ?? new Int16Array(len);
  initBoundBuffers(pins, lower, upper, len);
  propagate(lower, v, -1, slopeRun);
  propagate(upper, v, 1, slopeRun);
  let conflicts = 0;
  for (let i = 0; i < len; i++) {
    const lo = Math.max(0, i16(lower, i));
    const hi = Math.min(maxLevel, i16(upper, i));
    lower[i] = lo;
    upper[i] = hi;
    if (lo > hi) conflicts++;
  }
  return { lower, upper, conflicts };
}

/** 紧凑型整数最小堆（用于 64×64 粗网格寻路，避免热循环对象分配）。 */
export class IntMinHeap {
  keys: Int32Array;
  vals: Int32Array;
  size: number;

  constructor(capacity = 4096) {
    this.keys = new Int32Array(capacity);
    this.vals = new Int32Array(capacity);
    this.size = 0;
  }

  clear(): void {
    this.size = 0;
  }

  private grow(): void {
    const nextCap = this.keys.length * 2;
    const nk = new Int32Array(nextCap);
    const nv = new Int32Array(nextCap);
    nk.set(this.keys);
    nv.set(this.vals);
    this.keys = nk;
    this.vals = nv;
  }

  push(key: number, val: number): void {
    if (this.size >= this.keys.length) this.grow();
    const { keys, vals } = this;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pk = keys[p] ?? 0;
      if (pk <= key) break;
      keys[i] = pk;
      vals[i] = vals[p] ?? 0;
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }

  private smallerChild(i: number, last: number): number {
    const left = (i << 1) + 1;
    if (left >= last) return -1;
    const right = left + 1;
    if (right < last && i32(this.keys, right) < i32(this.keys, left)) return right;
    return left;
  }

  pop(): number {
    const { keys, vals } = this;
    const top = i32(vals, 0);
    const last = --this.size;
    if (last <= 0) return top;

    const key = i32(keys, last);
    const val = i32(vals, last);
    let i = 0;
    for (;;) {
      const c = this.smallerChild(i, last);
      if (c < 0 || i32(keys, c) >= key) break;
      keys[i] = i32(keys, c);
      vals[i] = i32(vals, c);
      i = c;
    }
    keys[i] = key;
    vals[i] = val;
    return top;
  }
}
