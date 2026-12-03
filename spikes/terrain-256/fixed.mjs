// 纯 32 位整数与 Q16 定点数数学库：PRNG、坐标哈希、平滑噪声、正弦表与切比雪夫约束传播。

export const Q = 16;
export const ONE = 1 << Q; // 65536
export const HALF = 1 << (Q - 1); // 32768

// 256 项 Q16 正弦查找表（round(sin(2πi/256) * 65536)）
export const SIN_LUT = new Int32Array([
  0, 1608, 3216, 4821, 6424, 8022, 9616, 11204, 12785, 14359, 15924, 17479, 19024, 20557, 22078, 23586,
  25080, 26558, 28020, 29466, 30893, 32303, 33692, 35062, 36410, 37736, 39040, 40320, 41576, 42806, 44011, 45190,
  46341, 47464, 48559, 49624, 50660, 51665, 52639, 53581, 54491, 55368, 56212, 57022, 57798, 58538, 59244, 59914,
  60547, 61145, 61705, 62228, 62714, 63162, 63572, 63944, 64277, 64571, 64827, 65043, 65220, 65358, 65457, 65516,
  65536, 65516, 65457, 65358, 65220, 65043, 64827, 64571, 64277, 63944, 63572, 63162, 62714, 62228, 61705, 61145,
  60547, 59914, 59244, 58538, 57798, 57022, 56212, 55368, 54491, 53581, 52639, 51665, 50660, 49624, 48559, 47464,
  46341, 45190, 44011, 42806, 41576, 40320, 39040, 37736, 36410, 35062, 33692, 32303, 30893, 29466, 28020, 26558,
  25080, 23586, 22078, 20557, 19024, 17479, 15924, 14359, 12785, 11204, 9616, 8022, 6424, 4821, 3216, 1608,
  0, -1608, -3216, -4821, -6424, -8022, -9616, -11204, -12785, -14359, -15924, -17479, -19024, -20557, -22078, -23586,
  -25080, -26558, -28020, -29466, -30893, -32303, -33692, -35062, -36410, -37736, -39040, -40320, -41576, -42806, -44011, -45190,
  -46341, -47464, -48559, -49624, -50660, -51665, -52639, -53581, -54491, -55368, -56212, -57022, -57798, -58538, -59244, -59914,
  -60547, -61145, -61705, -62228, -62714, -63162, -63572, -63944, -64277, -64571, -64827, -65043, -65220, -65358, -65457, -65516,
  -65536, -65516, -65457, -65358, -65220, -65043, -64827, -64571, -64277, -63944, -63572, -63162, -62714, -62228, -61705, -61145,
  -60547, -59914, -59244, -58538, -57798, -57022, -56212, -55368, -54491, -53581, -52639, -51665, -50660, -49624, -48559, -47464,
  -46341, -45190, -44011, -42806, -41576, -40320, -39040, -37736, -36410, -35062, -33692, -32303, -30893, -29466, -28020, -26558,
  -25080, -23586, -22078, -20557, -19024, -17479, -15924, -14359, -12785, -11204, -9616, -8022, -6424, -4821, -3216, -1608,
]);

export function sinQ16(angle256) {
  return SIN_LUT[angle256 & 255];
}

export function cosQ16(angle256) {
  return SIN_LUT[(angle256 + 64) & 255];
}

// 纯 32 位有符号 Q16 乘法（拆高低 16 位避免溢出与浮点误差）
export function mulQ16(a, b) {
  a |= 0;
  b |= 0;
  const aHi = a >> 16;
  const aLo = a & 0xffff;
  const bHi = b >> 16;
  const bLo = b & 0xffff;
  return (
    ((Math.imul(aHi, bHi) << 16) +
      Math.imul(aHi, bLo) +
      Math.imul(aLo, bHi) +
      (Math.imul(aLo, bLo) >>> 16)) |
    0
  );
}

// 整数平方根（非负 32 位整数，精确向下取整，零浮点）
export function isqrt(n) {
  if (n <= 0) return 0;
  let x = n;
  let y = (x + 1) >>> 1;
  while (y < x) {
    x = y;
    y = ((x + ((n / x) | 0)) >>> 1);
  }
  return x;
}

export function ihypot(dx, dy) {
  return isqrt(dx * dx + dy * dy);
}

// 32 位确定性 PRNG（mulberry32 整数版）
export function createRng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextU32,
    // 返回 [0, max - 1]
    nextInt(max) {
      if (max <= 1) return 0;
      return nextU32() % max;
    },
    // 返回 [min, max] 含端点
    nextRange(min, max) {
      if (max <= min) return min;
      return min + (nextU32() % (max - min + 1));
    },
    // 返回 [0, 65535] Q16 随机数
    nextQ16() {
      return nextU32() >>> 16;
    },
  };
}

// 坐标无关顺序的 2D 确定性整数哈希，返回 uint32
export function hash2D(seed, x, y) {
  let h = (seed ^ Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

export function hash1D(seed, x) {
  let h = (seed ^ Math.imul(x | 0, 0x27d4eb2d)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// Q16 平滑插值曲线：3t^2 - 2t^3，t ∈ [0, 65536]
export function smoothQ16(t) {
  const t2 = Math.imul(t, t) >>> 16;
  const k = (3 * ONE - (t << 1)) | 0;
  return mulQ16(t2, k);
}

// Q16 一维 Value Noise（cellShift 为 2 的幂次，返回 [0, 65535]）
export function valueNoise1D(seed, gx, cellShift) {
  const mask = (1 << cellShift) - 1;
  const ix = gx >> cellShift;
  const fx = (gx & mask) << (Q - cellShift);
  const s = smoothQ16(fx);
  const v0 = hash1D(seed, ix) >>> 16;
  const v1 = hash1D(seed, ix + 1) >>> 16;
  return (v0 + mulQ16(v1 - v0, s)) | 0;
}

// Q16 二维无缝 Value Noise（全国全局坐标直接采样，返回 [0, 65535]）
export function valueNoise2D(seed, gx, gy, cellShift) {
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

// Q16 多倍频 2D fBm（每倍频格距减半、权重减半，归一化回 [0, 65535]）
export function fbm2D(seed, gx, gy, baseShift, octaves) {
  let sum = 0;
  let weight = ONE >> 1; // 0.5
  let norm = 0;
  let shift = baseShift;
  for (let o = 0; o < octaves; o++) {
    const n = valueNoise2D((seed + Math.imul(o + 1, 0x9e3779b1)) | 0, gx, gy, shift);
    sum += mulQ16(n, weight);
    norm += weight;
    weight >>= 1;
    if (shift > 1) shift--;
  }
  // 归一化：当 octaves=3 时 norm = 57344 = 7/8，精确整数缩放
  if (norm === 0) return 0;
  return (((sum * 8) / (norm >> 13)) | 0);
}

// 一维约束传播（支持 slopeRun = 1 或 2）
// sign = -1 求下界（不低于邻居 - 1），sign = +1 求上界（不高于邻居 + 1）
export function propagate1D(arr, len, sign, slopeRun = 1) {
  if (sign > 0) {
    for (let i = 0; i < len; i++) {
      let best = arr[i];
      const dMax = i < slopeRun ? i : slopeRun;
      for (let d = 1; d <= dMax; d++) {
        const cand = arr[i - d] + 1;
        if (cand < best) best = cand;
      }
      arr[i] = best;
    }
    for (let i = len - 1; i >= 0; i--) {
      let best = arr[i];
      const rem = len - 1 - i;
      const dMax = rem < slopeRun ? rem : slopeRun;
      for (let d = 1; d <= dMax; d++) {
        const cand = arr[i + d] + 1;
        if (cand < best) best = cand;
      }
      arr[i] = best;
    }
  } else {
    for (let i = 0; i < len; i++) {
      let best = arr[i];
      const dMax = i < slopeRun ? i : slopeRun;
      for (let d = 1; d <= dMax; d++) {
        const cand = arr[i - d] - 1;
        if (cand > best) best = cand;
      }
      arr[i] = best;
    }
    for (let i = len - 1; i >= 0; i--) {
      let best = arr[i];
      const rem = len - 1 - i;
      const dMax = rem < slopeRun ? rem : slopeRun;
      for (let d = 1; d <= dMax; d++) {
        const cand = arr[i + d] - 1;
        if (cand > best) best = cand;
      }
      arr[i] = best;
    }
  }
}

// 二维切比雪夫约束传播（sign = -1 下界，sign = +1 上界）
// slopeRun = 1：8 邻域（d_inf <= 1），相邻顶点高差 <= 1
// slopeRun = 2：5×5 邻域（d_inf <= 2），相邻高度跃迁之间至少留 1 格平地台地
export function propagate(field, V, sign, slopeRun = 1) {
  if (slopeRun === 1) {
    if (sign > 0) {
      for (let y = 0; y < V; y++) {
        const row = y * V;
        const prevRow = row - V;
        for (let x = 0; x < V; x++) {
          const i = row + x;
          let best = field[i];
          if (x > 0) {
            const c = field[i - 1] + 1;
            if (c < best) best = c;
          }
          if (y > 0) {
            const p = prevRow + x;
            const c0 = field[p] + 1;
            if (c0 < best) best = c0;
            if (x > 0) {
              const c1 = field[p - 1] + 1;
              if (c1 < best) best = c1;
            }
            if (x < V - 1) {
              const c2 = field[p + 1] + 1;
              if (c2 < best) best = c2;
            }
          }
          field[i] = best;
        }
      }
      for (let y = V - 1; y >= 0; y--) {
        const row = y * V;
        const nextRow = row + V;
        for (let x = V - 1; x >= 0; x--) {
          const i = row + x;
          let best = field[i];
          if (x < V - 1) {
            const c = field[i + 1] + 1;
            if (c < best) best = c;
          }
          if (y < V - 1) {
            const n = nextRow + x;
            const c0 = field[n] + 1;
            if (c0 < best) best = c0;
            if (x < V - 1) {
              const c1 = field[n + 1] + 1;
              if (c1 < best) best = c1;
            }
            if (x > 0) {
              const c2 = field[n - 1] + 1;
              if (c2 < best) best = c2;
            }
          }
          field[i] = best;
        }
      }
    } else {
      for (let y = 0; y < V; y++) {
        const row = y * V;
        const prevRow = row - V;
        for (let x = 0; x < V; x++) {
          const i = row + x;
          let best = field[i];
          if (x > 0) {
            const c = field[i - 1] - 1;
            if (c > best) best = c;
          }
          if (y > 0) {
            const p = prevRow + x;
            const c0 = field[p] - 1;
            if (c0 > best) best = c0;
            if (x > 0) {
              const c1 = field[p - 1] - 1;
              if (c1 > best) best = c1;
            }
            if (x < V - 1) {
              const c2 = field[p + 1] - 1;
              if (c2 > best) best = c2;
            }
          }
          field[i] = best;
        }
      }
      for (let y = V - 1; y >= 0; y--) {
        const row = y * V;
        const nextRow = row + V;
        for (let x = V - 1; x >= 0; x--) {
          const i = row + x;
          let best = field[i];
          if (x < V - 1) {
            const c = field[i + 1] - 1;
            if (c > best) best = c;
          }
          if (y < V - 1) {
            const n = nextRow + x;
            const c0 = field[n] - 1;
            if (c0 > best) best = c0;
            if (x < V - 1) {
              const c1 = field[n + 1] - 1;
              if (c1 > best) best = c1;
            }
            if (x > 0) {
              const c2 = field[n - 1] - 1;
              if (c2 > best) best = c2;
            }
          }
          field[i] = best;
        }
      }
    }
    return;
  }

  // slopeRun >= 2：展开 5×5 前向与后向邻域松弛（高差 <= 1 在 d_inf <= slopeRun 内）
  const r = slopeRun;
  if (sign > 0) {
    for (let y = 0; y < V; y++) {
      const row = y * V;
      const yMin = y >= r ? y - r : 0;
      for (let x = 0; x < V; x++) {
        const i = row + x;
        let best = field[i];
        const xMin = x >= r ? x - r : 0;
        const xMax = x + r < V ? x + r : V - 1;
        for (let py = yMin; py < y; py++) {
          const pRow = py * V;
          for (let px = xMin; px <= xMax; px++) {
            const c = field[pRow + px] + 1;
            if (c < best) best = c;
          }
        }
        for (let px = xMin; px < x; px++) {
          const c = field[row + px] + 1;
          if (c < best) best = c;
        }
        field[i] = best;
      }
    }
    for (let y = V - 1; y >= 0; y--) {
      const row = y * V;
      const yMax = y + r < V ? y + r : V - 1;
      for (let x = V - 1; x >= 0; x--) {
        const i = row + x;
        let best = field[i];
        const xMin = x >= r ? x - r : 0;
        const xMax = x + r < V ? x + r : V - 1;
        for (let ny = y + 1; ny <= yMax; ny++) {
          const nRow = ny * V;
          for (let nx = xMin; nx <= xMax; nx++) {
            const c = field[nRow + nx] + 1;
            if (c < best) best = c;
          }
        }
        for (let nx = x + 1; nx <= xMax; nx++) {
          const c = field[row + nx] + 1;
          if (c < best) best = c;
        }
        field[i] = best;
      }
    }
  } else {
    for (let y = 0; y < V; y++) {
      const row = y * V;
      const yMin = y >= r ? y - r : 0;
      for (let x = 0; x < V; x++) {
        const i = row + x;
        let best = field[i];
        const xMin = x >= r ? x - r : 0;
        const xMax = x + r < V ? x + r : V - 1;
        for (let py = yMin; py < y; py++) {
          const pRow = py * V;
          for (let px = xMin; px <= xMax; px++) {
            const c = field[pRow + px] - 1;
            if (c > best) best = c;
          }
        }
        for (let px = xMin; px < x; px++) {
          const c = field[row + px] - 1;
          if (c > best) best = c;
        }
        field[i] = best;
      }
    }
    for (let y = V - 1; y >= 0; y--) {
      const row = y * V;
      const yMax = y + r < V ? y + r : V - 1;
      for (let x = V - 1; x >= 0; x--) {
        const i = row + x;
        let best = field[i];
        const xMin = x >= r ? x - r : 0;
        const xMax = x + r < V ? x + r : V - 1;
        for (let ny = y + 1; ny <= yMax; ny++) {
          const nRow = ny * V;
          for (let nx = xMin; nx <= xMax; nx++) {
            const c = field[nRow + nx] - 1;
            if (c > best) best = c;
          }
        }
        for (let nx = x + 1; nx <= xMax; nx++) {
          const c = field[row + nx] - 1;
          if (c > best) best = c;
        }
        field[i] = best;
      }
    }
  }
}

// 由钉死的顶点数组 pins（-1 表示未钉死）计算全局上下界，支持复用缓冲区
export function computeBounds(pins, V, maxLevel, slopeRun = 1, lowerOut = null, upperOut = null) {
  const len = V * V;
  const lower = lowerOut || new Int16Array(len);
  const upper = upperOut || new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const p = pins[i];
    if (p >= 0) {
      lower[i] = p;
      upper[i] = p;
    } else {
      lower[i] = -100;
      upper[i] = 100;
    }
  }
  propagate(lower, V, -1, slopeRun);
  propagate(upper, V, 1, slopeRun);
  let conflicts = 0;
  for (let i = 0; i < len; i++) {
    if (lower[i] < 0) lower[i] = 0;
    if (upper[i] > maxLevel) upper[i] = maxLevel;
    if (lower[i] > upper[i]) conflicts++;
  }
  return { lower, upper, conflicts };
}

// 紧凑型最小堆（整数 key + 整数 val，避免对象分配，用于 64×64 粗网格寻路）
export class IntMinHeap {
  constructor(capacity = 4096) {
    this.keys = new Int32Array(capacity);
    this.vals = new Int32Array(capacity);
    this.size = 0;
  }

  clear() {
    this.size = 0;
  }

  push(key, val) {
    if (this.size >= this.keys.length) {
      const nextCap = this.keys.length * 2;
      const nk = new Int32Array(nextCap);
      const nv = new Int32Array(nextCap);
      nk.set(this.keys);
      nv.set(this.vals);
      this.keys = nk;
      this.vals = nv;
    }
    const keys = this.keys;
    const vals = this.vals;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }

  pop() {
    const keys = this.keys;
    const vals = this.vals;
    const top = vals[0];
    const last = --this.size;
    if (last > 0) {
      const key = keys[last];
      const val = vals[last];
      let i = 0;
      for (;;) {
        let c = (i << 1) + 1;
        if (c >= last) break;
        if (c + 1 < last && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        keys[i] = keys[c];
        vals[i] = vals[c];
        i = c;
      }
      keys[i] = key;
      vals[i] = val;
    }
    return top;
  }
}
