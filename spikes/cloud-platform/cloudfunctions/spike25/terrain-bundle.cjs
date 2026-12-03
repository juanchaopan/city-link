var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/entry.mjs
var entry_exports = {};
__export(entry_exports, {
  DEFAULT_PARAMS: () => DEFAULT_PARAMS,
  createCountry: () => createCountry,
  generateSlot: () => generateSlot
});
module.exports = __toCommonJS(entry_exports);

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/fixed.mjs
var Q = 16;
var ONE = 1 << Q;
var HALF = 1 << Q - 1;
var SIN_LUT = new Int32Array([
  0,
  1608,
  3216,
  4821,
  6424,
  8022,
  9616,
  11204,
  12785,
  14359,
  15924,
  17479,
  19024,
  20557,
  22078,
  23586,
  25080,
  26558,
  28020,
  29466,
  30893,
  32303,
  33692,
  35062,
  36410,
  37736,
  39040,
  40320,
  41576,
  42806,
  44011,
  45190,
  46341,
  47464,
  48559,
  49624,
  50660,
  51665,
  52639,
  53581,
  54491,
  55368,
  56212,
  57022,
  57798,
  58538,
  59244,
  59914,
  60547,
  61145,
  61705,
  62228,
  62714,
  63162,
  63572,
  63944,
  64277,
  64571,
  64827,
  65043,
  65220,
  65358,
  65457,
  65516,
  65536,
  65516,
  65457,
  65358,
  65220,
  65043,
  64827,
  64571,
  64277,
  63944,
  63572,
  63162,
  62714,
  62228,
  61705,
  61145,
  60547,
  59914,
  59244,
  58538,
  57798,
  57022,
  56212,
  55368,
  54491,
  53581,
  52639,
  51665,
  50660,
  49624,
  48559,
  47464,
  46341,
  45190,
  44011,
  42806,
  41576,
  40320,
  39040,
  37736,
  36410,
  35062,
  33692,
  32303,
  30893,
  29466,
  28020,
  26558,
  25080,
  23586,
  22078,
  20557,
  19024,
  17479,
  15924,
  14359,
  12785,
  11204,
  9616,
  8022,
  6424,
  4821,
  3216,
  1608,
  0,
  -1608,
  -3216,
  -4821,
  -6424,
  -8022,
  -9616,
  -11204,
  -12785,
  -14359,
  -15924,
  -17479,
  -19024,
  -20557,
  -22078,
  -23586,
  -25080,
  -26558,
  -28020,
  -29466,
  -30893,
  -32303,
  -33692,
  -35062,
  -36410,
  -37736,
  -39040,
  -40320,
  -41576,
  -42806,
  -44011,
  -45190,
  -46341,
  -47464,
  -48559,
  -49624,
  -50660,
  -51665,
  -52639,
  -53581,
  -54491,
  -55368,
  -56212,
  -57022,
  -57798,
  -58538,
  -59244,
  -59914,
  -60547,
  -61145,
  -61705,
  -62228,
  -62714,
  -63162,
  -63572,
  -63944,
  -64277,
  -64571,
  -64827,
  -65043,
  -65220,
  -65358,
  -65457,
  -65516,
  -65536,
  -65516,
  -65457,
  -65358,
  -65220,
  -65043,
  -64827,
  -64571,
  -64277,
  -63944,
  -63572,
  -63162,
  -62714,
  -62228,
  -61705,
  -61145,
  -60547,
  -59914,
  -59244,
  -58538,
  -57798,
  -57022,
  -56212,
  -55368,
  -54491,
  -53581,
  -52639,
  -51665,
  -50660,
  -49624,
  -48559,
  -47464,
  -46341,
  -45190,
  -44011,
  -42806,
  -41576,
  -40320,
  -39040,
  -37736,
  -36410,
  -35062,
  -33692,
  -32303,
  -30893,
  -29466,
  -28020,
  -26558,
  -25080,
  -23586,
  -22078,
  -20557,
  -19024,
  -17479,
  -15924,
  -14359,
  -12785,
  -11204,
  -9616,
  -8022,
  -6424,
  -4821,
  -3216,
  -1608
]);
function sinQ16(angle256) {
  return SIN_LUT[angle256 & 255];
}
function cosQ16(angle256) {
  return SIN_LUT[angle256 + 64 & 255];
}
function mulQ16(a, b) {
  a |= 0;
  b |= 0;
  const aHi = a >> 16;
  const aLo = a & 65535;
  const bHi = b >> 16;
  const bLo = b & 65535;
  return (Math.imul(aHi, bHi) << 16) + Math.imul(aHi, bLo) + Math.imul(aLo, bHi) + (Math.imul(aLo, bLo) >>> 16) | 0;
}
function isqrt(n) {
  if (n <= 0) return 0;
  let x = n;
  let y = x + 1 >>> 1;
  while (y < x) {
    x = y;
    y = x + (n / x | 0) >>> 1;
  }
  return x;
}
function ihypot(dx, dy) {
  return isqrt(dx * dx + dy * dy);
}
function createRng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = state + 1831565813 >>> 0;
    let t = state;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return (t ^ t >>> 14) >>> 0;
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
      return min + nextU32() % (max - min + 1);
    },
    // 返回 [0, 65535] Q16 随机数
    nextQ16() {
      return nextU32() >>> 16;
    }
  };
}
function hash2D(seed, x, y) {
  let h = seed ^ Math.imul(x | 0, 668265261) ^ Math.imul(y | 0, 374761393) | 0;
  h = Math.imul(h ^ h >>> 15, 2246822507);
  h = Math.imul(h ^ h >>> 13, 3266489909);
  return (h ^ h >>> 16) >>> 0;
}
function hash1D(seed, x) {
  let h = seed ^ Math.imul(x | 0, 668265261) | 0;
  h = Math.imul(h ^ h >>> 15, 2246822507);
  h = Math.imul(h ^ h >>> 13, 3266489909);
  return (h ^ h >>> 16) >>> 0;
}
function smoothQ16(t) {
  const t2 = Math.imul(t, t) >>> 16;
  const k = 3 * ONE - (t << 1) | 0;
  return mulQ16(t2, k);
}
function valueNoise1D(seed, gx, cellShift) {
  const mask = (1 << cellShift) - 1;
  const ix = gx >> cellShift;
  const fx = (gx & mask) << Q - cellShift;
  const s = smoothQ16(fx);
  const v0 = hash1D(seed, ix) >>> 16;
  const v1 = hash1D(seed, ix + 1) >>> 16;
  return v0 + mulQ16(v1 - v0, s) | 0;
}
function valueNoise2D(seed, gx, gy, cellShift) {
  const mask = (1 << cellShift) - 1;
  const ix = gx >> cellShift;
  const iy = gy >> cellShift;
  const fx = (gx & mask) << Q - cellShift;
  const fy = (gy & mask) << Q - cellShift;
  const sx = smoothQ16(fx);
  const sy = smoothQ16(fy);
  const v00 = hash2D(seed, ix, iy) >>> 16;
  const v10 = hash2D(seed, ix + 1, iy) >>> 16;
  const v01 = hash2D(seed, ix, iy + 1) >>> 16;
  const v11 = hash2D(seed, ix + 1, iy + 1) >>> 16;
  const top = v00 + mulQ16(v10 - v00, sx) | 0;
  const bot = v01 + mulQ16(v11 - v01, sx) | 0;
  return top + mulQ16(bot - top, sy) | 0;
}
function fbm2D(seed, gx, gy, baseShift, octaves) {
  let sum = 0;
  let weight = ONE >> 1;
  let norm = 0;
  let shift = baseShift;
  for (let o = 0; o < octaves; o++) {
    const n = valueNoise2D(seed + Math.imul(o + 1, 2654435761) | 0, gx, gy, shift);
    sum += mulQ16(n, weight);
    norm += weight;
    weight >>= 1;
    if (shift > 1) shift--;
  }
  if (norm === 0) return 0;
  return sum * 8 / (norm >> 13) | 0;
}
function propagate1D(arr, len, sign, slopeRun = 1) {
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
function propagate(field, V, sign, slopeRun = 1) {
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
function computeBounds(pins, V, maxLevel, slopeRun = 1, lowerOut = null, upperOut = null) {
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
var IntMinHeap = class {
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
      const p = i - 1 >> 1;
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
      for (; ; ) {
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
};

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/country.mjs
var DIRS = ["N", "E", "S", "W"];
var DX = { N: 0, E: 1, S: 0, W: -1 };
var DY = { N: -1, E: 0, S: 1, W: 0 };
var OPP = { N: "S", E: "W", S: "N", W: "E" };
var LEFT = { N: "W", W: "S", S: "E", E: "N" };
var RIGHT = { N: "E", E: "S", S: "W", W: "N" };
var REGION_SIZE = 4;
var COUNTRY_SHAPES = [
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 2]
  ],
  // S 型
  [
    [1, 0],
    [0, 1],
    [1, 1],
    [0, 2]
  ],
  // Z 型
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [0, 2]
  ],
  // T 型
  [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, 2]
  ],
  // 反 T 型
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, 2]
  ],
  // L 型
  [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 2]
  ]
  // J 型
];
var CLIMATES_BY_ROW = ["cold", "temperate", "hot"];
function slotKey(gx, gy) {
  return `${gx},${gy}`;
}
function edgeKey(ax, ay, bx, by) {
  if (ax < bx || ax === bx && ay < by) return `${ax},${ay}:${bx},${by}`;
  return `${bx},${by}:${ax},${ay}`;
}
function computeSharedCorridor(seed, ax, ay, bx, by, hasCoastStart, hasCoastEnd, riverOffset, N) {
  const safeMin = hasCoastStart ? 66 : 22;
  const safeMax = hasCoastEnd ? N - 66 : N - 22;
  const corridorLen = 36;
  const halfLen = corridorLen >> 1;
  if (riverOffset < 0) {
    const lo = safeMin + halfLen;
    const hi = safeMax - halfLen;
    const h2 = hash2D(seed ^ 5351363, ax * 31 + bx, ay * 37 + by);
    const center = lo + h2 % Math.max(1, hi - lo + 1);
    return [center - halfLen, center + halfLen - 1];
  }
  const gap = 24;
  const leftLo = safeMin;
  const leftHi = riverOffset - gap;
  const rightLo = riverOffset + gap;
  const rightHi = safeMax;
  const leftSpan = leftHi - leftLo;
  const rightSpan = rightHi - rightLo;
  let bandLo;
  let bandHi;
  if (leftSpan >= rightSpan) {
    bandLo = leftLo;
    bandHi = leftHi;
  } else {
    bandLo = rightLo;
    bandHi = rightHi;
  }
  const avail = bandHi - bandLo;
  const actualLen = avail < corridorLen ? Math.max(28, avail) : corridorLen;
  const slack = Math.max(0, avail - actualLen);
  const h = hash2D(seed ^ 7584031, ax * 17 + bx, ay * 29 + by);
  const start = bandLo + (slack > 0 ? h % (slack + 1) : 0);
  return [start, start + actualLen - 1];
}
function pickRiverOffset(rng, hasCoastStart, hasCoastEnd, avoidOffsets, N) {
  const minOff = hasCoastStart ? 82 : 56;
  const maxOff = hasCoastEnd ? N - 82 : N - 56;
  const minStagger = 48;
  let bestOff = minOff + maxOff >> 1;
  let bestMinDist = -1;
  for (let tries = 0; tries < 24; tries++) {
    const cand = rng.nextRange(minOff, maxOff);
    let minDist = 999;
    for (let i = 0; i < avoidOffsets.length; i++) {
      const d = cand > avoidOffsets[i] ? cand - avoidOffsets[i] : avoidOffsets[i] - cand;
      if (d < minDist) minDist = d;
    }
    if (minDist >= minStagger) return cand;
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestOff = cand;
    }
  }
  return bestOff;
}
function createCountry(seed, options = {}) {
  const N = options.N ?? 256;
  const rng = createRng((seed ^ 324508639) >>> 0);
  const shapeIdx = options.shapeIndex ?? rng.nextInt(COUNTRY_SHAPES.length);
  const shapeCoords = COUNTRY_SHAPES[shapeIdx % COUNTRY_SHAPES.length];
  const regions = [];
  const regionMap = /* @__PURE__ */ new Map();
  let maxRx = 0;
  let maxRy = 0;
  for (let i = 0; i < shapeCoords.length; i++) {
    const [rx, ry] = shapeCoords[i];
    if (rx > maxRx) maxRx = rx;
    if (ry > maxRy) maxRy = ry;
    const region = {
      id: i,
      rx,
      ry,
      climate: CLIMATES_BY_ROW[ry] || "temperate",
      outerSides: {},
      // side -> 'coast' | 'mountain'
      slots: []
    };
    regions.push(region);
    regionMap.set(`${rx},${ry}`, region);
  }
  const outerRegionEdges = [];
  for (const reg of regions) {
    for (const dir of DIRS) {
      const nKey = `${reg.rx + DX[dir]},${reg.ry + DY[dir]}`;
      if (!regionMap.has(nKey)) {
        reg.outerSides[dir] = "mountain";
        outerRegionEdges.push({ region: reg, dir });
      }
    }
  }
  const candidateDirs = ["E", "S", "W", "N"];
  for (let i = candidateDirs.length - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    const tmp = candidateDirs[i];
    candidateDirs[i] = candidateDirs[j];
    candidateDirs[j] = tmp;
  }
  const targetCoastRegions = rng.nextRange(1, Math.min(3, regions.length - 1));
  const coastalRegionIds = /* @__PURE__ */ new Set();
  for (const dir of candidateDirs) {
    if (coastalRegionIds.size >= targetCoastRegions) break;
    const matching = outerRegionEdges.filter((e) => e.dir === dir);
    for (const edge of matching) {
      if (coastalRegionIds.size >= targetCoastRegions && !coastalRegionIds.has(edge.region.id)) {
        continue;
      }
      const currentCoasts = DIRS.filter((d) => edge.region.outerSides[d] === "coast").length;
      if (currentCoasts >= 2) continue;
      edge.region.outerSides[edge.dir] = "coast";
      coastalRegionIds.add(edge.region.id);
      if (coastalRegionIds.size >= targetCoastRegions && rng.nextInt(3) !== 0) break;
    }
  }
  if (coastalRegionIds.size === 0 && outerRegionEdges.length > 0) {
    outerRegionEdges[0].region.outerSides[outerRegionEdges[0].dir] = "coast";
    coastalRegionIds.add(outerRegionEdges[0].region.id);
  }
  if (coastalRegionIds.size >= regions.length) {
    const lastReg = regions[regions.length - 1];
    for (const dir of DIRS) {
      if (lastReg.outerSides[dir] === "coast") lastReg.outerSides[dir] = "mountain";
    }
    coastalRegionIds.delete(lastReg.id);
  }
  const slots = [];
  const slotMap = /* @__PURE__ */ new Map();
  let nextSlotId = 0;
  for (const reg of regions) {
    for (let sy = 0; sy < REGION_SIZE; sy++) {
      for (let sx = 0; sx < REGION_SIZE; sx++) {
        const gx = reg.rx * REGION_SIZE + sx;
        const gy = reg.ry * REGION_SIZE + sy;
        const slot = {
          id: nextSlotId++,
          regionId: reg.id,
          climate: reg.climate,
          slotX: sx,
          slotY: sy,
          gx,
          gy,
          edges: {},
          coastal: false,
          gateway: false,
          confluence: false,
          inland: false,
          riverDegree: 0,
          seaMouthSide: null,
          seaMouthOffset: -1
        };
        slots.push(slot);
        reg.slots.push(slot);
        slotMap.set(slotKey(gx, gy), slot);
      }
    }
  }
  for (const slot of slots) {
    const reg = regions[slot.regionId];
    for (const dir of DIRS) {
      const ngx = slot.gx + DX[dir];
      const ngy = slot.gy + DY[dir];
      const neighbor = slotMap.get(slotKey(ngx, ngy));
      if (!neighbor) {
        const outerType = reg.outerSides[dir] || "mountain";
        slot.edges[dir] = {
          type: outerType,
          neighborId: -1,
          isGateway: false,
          riverOffset: -1,
          corridorStart: -1,
          corridorEnd: -1
        };
        if (outerType === "coast") slot.coastal = true;
      } else {
        const sameRegion = neighbor.regionId === slot.regionId;
        slot.edges[dir] = {
          type: sameRegion ? "shared" : "region_border",
          neighborId: neighbor.id,
          isGateway: false,
          riverOffset: -1,
          corridorStart: -1,
          corridorEnd: -1
        };
      }
    }
  }
  const gateways = [];
  for (const reg of regions) {
    for (const dir of ["E", "S"]) {
      const other = regionMap.get(`${reg.rx + DX[dir]},${reg.ry + DY[dir]}`);
      if (!other) continue;
      const pairs = [];
      for (let i = 0; i < REGION_SIZE; i++) {
        const aGx = dir === "E" ? reg.rx * REGION_SIZE + (REGION_SIZE - 1) : reg.rx * REGION_SIZE + i;
        const aGy = dir === "E" ? reg.ry * REGION_SIZE + i : reg.ry * REGION_SIZE + (REGION_SIZE - 1);
        const bGx = aGx + DX[dir];
        const bGy = aGy + DY[dir];
        const slotA = slotMap.get(slotKey(aGx, aGy));
        const slotB = slotMap.get(slotKey(bGx, bGy));
        if (slotA && slotB) pairs.push([slotA, slotB]);
      }
      const gwCount = rng.nextRange(1, 2);
      const indices = [1, 2, 0, 3];
      if (rng.nextInt(2) === 1) {
        const t = indices[0];
        indices[0] = indices[1];
        indices[1] = t;
      }
      for (let k = 0; k < gwCount && k < pairs.length; k++) {
        const [a, b] = pairs[indices[k]];
        a.edges[dir].type = "gateway";
        a.edges[dir].isGateway = true;
        b.edges[OPP[dir]].type = "gateway";
        b.edges[OPP[dir]].isGateway = true;
        a.gateway = true;
        b.gateway = true;
        gateways.push({ a: a.id, b: b.id, dir });
      }
    }
  }
  const visited = new Uint8Array(slots.length);
  const degree = new Uint8Array(slots.length);
  const treeEdges = [];
  const visitedList = [];
  const edgeCoastEnds = (slotA, dir) => {
    const slotB = slots[slotA.edges[dir].neighborId];
    if (dir === "N" || dir === "S") {
      const startCoast2 = slotA.edges.W.type === "coast" || slotB.edges.W.type === "coast";
      const endCoast2 = slotA.edges.E.type === "coast" || slotB.edges.E.type === "coast";
      return [startCoast2, endCoast2];
    }
    const startCoast = slotA.edges.N.type === "coast" || slotB.edges.N.type === "coast";
    const endCoast = slotA.edges.S.type === "coast" || slotB.edges.S.type === "coast";
    return [startCoast, endCoast];
  };
  const connectRiver = (slotA, dir) => {
    const neighborId = slotA.edges[dir].neighborId;
    const slotB = slots[neighborId];
    const opp = OPP[dir];
    const [coastStart, coastEnd] = edgeCoastEnds(slotA, dir);
    const avoid = [];
    if (slotA.edges[opp].riverOffset >= 0) avoid.push(slotA.edges[opp].riverOffset);
    if (slotB.edges[dir].riverOffset >= 0) avoid.push(slotB.edges[dir].riverOffset);
    const offset = pickRiverOffset(rng, coastStart, coastEnd, avoid, N);
    slotA.edges[dir].riverOffset = offset;
    slotB.edges[opp].riverOffset = offset;
    degree[slotA.id]++;
    degree[slotB.id]++;
    treeEdges.push({ a: slotA.id, b: slotB.id, dir, offset });
  };
  const coastalSlots = slots.filter((s) => s.coastal);
  const startSlot = coastalSlots.length > 0 ? coastalSlots[rng.nextInt(coastalSlots.length)] : slots[slots.length >> 1];
  visited[startSlot.id] = 1;
  visitedList.push(startSlot);
  if (startSlot.coastal) {
    const coastDirs = DIRS.filter((d) => startSlot.edges[d].type === "coast");
    const cDir = coastDirs[rng.nextInt(coastDirs.length)];
    startSlot.seaMouthSide = cDir;
    startSlot.seaMouthOffset = rng.nextRange(80, N - 80);
  }
  const adjVisitedCount = (slot, ignoreId) => {
    let c = 0;
    for (const d of DIRS) {
      const nid = slot.edges[d].neighborId;
      if (nid >= 0 && nid !== ignoreId && visited[nid]) c++;
    }
    return c;
  };
  {
    let cur = startSlot;
    let heading = DIRS[rng.nextInt(4)];
    const trunkTarget = Math.min(slots.length - 1, 16 + rng.nextInt(12));
    for (let step = 0; step < trunkTarget; step++) {
      const roll = rng.nextInt(100);
      const order = roll < 52 ? [heading, LEFT[heading], RIGHT[heading], OPP[heading]] : roll < 76 ? [LEFT[heading], heading, RIGHT[heading], OPP[heading]] : [RIGHT[heading], heading, LEFT[heading], OPP[heading]];
      let moved = false;
      for (const dir of order) {
        const nid = cur.edges[dir].neighborId;
        if (nid < 0 || visited[nid]) continue;
        if (degree[cur.id] >= 3) continue;
        if (adjVisitedCount(slots[nid], cur.id) > 0 && step < trunkTarget - 4) continue;
        connectRiver(cur, dir);
        visited[nid] = 1;
        cur = slots[nid];
        visitedList.push(cur);
        heading = dir;
        moved = true;
        break;
      }
      if (!moved) break;
    }
  }
  let confluenceCount = 0;
  const maxConfluences = Math.max(4, slots.length * 22 / 100 | 0);
  while (visitedList.length < slots.length) {
    const tipCandidates = [];
    const branchCandidates = [];
    const fallbackCandidates = [];
    for (let i = 0; i < visitedList.length; i++) {
      const u2 = visitedList[i];
      const deg = degree[u2.id];
      for (const dir2 of DIRS) {
        const nid = u2.edges[dir2].neighborId;
        if (nid < 0 || visited[nid]) continue;
        const v2 = slots[nid];
        const tight = adjVisitedCount(v2, u2.id);
        if (deg <= 1) {
          tipCandidates.push([u2, dir2, v2, tight]);
        } else if (deg === 2) {
          branchCandidates.push([u2, dir2, v2, tight]);
        } else {
          fallbackCandidates.push([u2, dir2, v2, tight]);
        }
      }
    }
    let pool = null;
    if (tipCandidates.length > 0 && branchCandidates.length > 0) {
      const wantBranch = confluenceCount < maxConfluences && rng.nextInt(100) < 30;
      pool = wantBranch ? branchCandidates : tipCandidates;
    } else if (tipCandidates.length > 0) {
      pool = tipCandidates;
    } else if (branchCandidates.length > 0) {
      pool = branchCandidates;
    } else {
      pool = fallbackCandidates;
    }
    let minTight = 99;
    for (let i = 0; i < pool.length; i++) {
      if (pool[i][3] < minTight) minTight = pool[i][3];
    }
    const best = pool.filter((item) => item[3] === minTight);
    const chosen = best[rng.nextInt(best.length)];
    const [u, dir, v] = chosen;
    const prevDeg = degree[u.id];
    connectRiver(u, dir);
    if (prevDeg === 2 && degree[u.id] === 3) confluenceCount++;
    visited[v.id] = 1;
    visitedList.push(v);
  }
  const doneEdges = /* @__PURE__ */ new Set();
  for (const slot of slots) {
    for (const dir of DIRS) {
      const e = slot.edges[dir];
      if (e.neighborId < 0) continue;
      const other = slots[e.neighborId];
      const ek = edgeKey(slot.gx, slot.gy, other.gx, other.gy);
      if (doneEdges.has(ek)) continue;
      doneEdges.add(ek);
      const [coastStart, coastEnd] = edgeCoastEnds(slot, dir);
      const [cStart, cEnd] = computeSharedCorridor(
        seed,
        slot.gx,
        slot.gy,
        other.gx,
        other.gy,
        coastStart,
        coastEnd,
        e.riverOffset,
        N
      );
      e.corridorStart = cStart;
      e.corridorEnd = cEnd;
      const oppE = other.edges[OPP[dir]];
      oppE.corridorStart = cStart;
      oppE.corridorEnd = cEnd;
    }
  }
  for (const slot of slots) {
    slot.riverDegree = degree[slot.id];
    if (slot.coastal && slot.riverDegree === 1 && !slot.seaMouthSide) {
      if ((hash1D(seed ^ 629275, slot.id) & 15) < 7) {
        const coastDirs = DIRS.filter((d) => slot.edges[d].type === "coast");
        const cDir = coastDirs[hash1D(seed ^ 282401, slot.id) % coastDirs.length];
        slot.seaMouthSide = cDir;
        slot.seaMouthOffset = 72 + hash1D(seed ^ 351794, slot.id) % (N - 144);
      }
    }
    slot.confluence = slot.riverDegree >= 3;
    slot.inland = !slot.coastal && !slot.gateway && !slot.confluence;
  }
  const slotEntries = slots.map((s) => ({
    slotId: s.id,
    regionId: s.regionId,
    gx: s.gx,
    gy: s.gy,
    entries: DIRS.filter((d) => s.edges[d].riverOffset >= 0).map((d) => ({
      side: d,
      offset: s.edges[d].riverOffset,
      neighborId: s.edges[d].neighborId
    })),
    seaMouth: s.seaMouthSide ? { side: s.seaMouthSide, offset: s.seaMouthOffset } : null
  }));
  return {
    seed: seed >>> 0,
    N,
    gridW: (maxRx + 1) * REGION_SIZE,
    gridH: (maxRy + 1) * REGION_SIZE,
    regions,
    slots,
    slotMap,
    gateways,
    riverNetwork: {
      treeEdges,
      slotEntries
    }
  };
}
function cornerHeightAt(country, cgx, cgy, maxLevel, slopeRun) {
  let touchesCoast = false;
  let touchesMountain = false;
  let nearestCoastSlots = 99;
  const probes = [
    [cgx - 1, cgy - 1, "E", "S"],
    [cgx, cgy - 1, "W", "S"],
    [cgx - 1, cgy, "E", "N"],
    [cgx, cgy, "W", "N"]
  ];
  for (const [sx, sy, hSide, vSide] of probes) {
    const slot = country.slotMap.get(`${sx},${sy}`);
    if (!slot) continue;
    const eH = slot.edges[hSide];
    const eV = slot.edges[vSide];
    if (eH.type === "coast" || eV.type === "coast") touchesCoast = true;
    if (eH.type === "mountain" || eV.type === "mountain") touchesMountain = true;
  }
  if (touchesCoast) return 0;
  if (touchesMountain) {
    for (let dy = -1; dy <= 0; dy++) {
      for (let dx = -1; dx <= 0; dx++) {
        const s = country.slotMap.get(`${cgx + dx},${cgy + dy}`);
        if (s && s.coastal) nearestCoastSlots = 0;
      }
    }
    if (nearestCoastSlots === 0) return Math.min(maxLevel, Math.max(1, maxLevel - 1));
    return maxLevel;
  }
  const h = hash2D(country.seed ^ 2903690, cgx, cgy) & 7;
  if (maxLevel >= 4 && slopeRun === 1 && h === 0) return 2;
  return 1;
}

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/terrain.mjs
var import_node_perf_hooks = require("node:perf_hooks");

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/verify.mjs
var WATER_NONE = 0;
var WATER_RIVER = 1;
var WATER_LAKE = 2;
var WATER_SEA = 3;
var SHAPE_FLAT = 0;
var SHAPE_RAMP = 1;
var SHAPE_CORNER = 2;
var SHAPE_SADDLE = 3;
var DIR8 = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
  [1, -1],
  [1, 1],
  [-1, 1],
  [-1, -1]
];
var SHAPE_TABLE = new Uint8Array([
  SHAPE_FLAT,
  // 0: 0000
  SHAPE_CORNER,
  // 1: 0001
  SHAPE_CORNER,
  // 2: 0010
  SHAPE_RAMP,
  // 3: 0011
  SHAPE_CORNER,
  // 4: 0100
  SHAPE_SADDLE,
  // 5: 0101
  SHAPE_RAMP,
  // 6: 0110
  SHAPE_CORNER,
  // 7: 0111
  SHAPE_CORNER,
  // 8: 1000
  SHAPE_RAMP,
  // 9: 1001
  SHAPE_SADDLE,
  // 10: 1010
  SHAPE_CORNER,
  // 11: 1011
  SHAPE_RAMP,
  // 12: 1100
  SHAPE_CORNER,
  // 13: 1101
  SHAPE_CORNER,
  // 14: 1110
  SHAPE_FLAT
  // 15: 1111（理论上归一化后不会出现）
]);
function tileShapeKind(h, V, x, y) {
  const i0 = y * V + x;
  const a = h[i0];
  const b = h[i0 + 1];
  const c = h[i0 + V + 1];
  const d = h[i0 + V];
  let lo = a;
  if (b < lo) lo = b;
  if (c < lo) lo = c;
  if (d < lo) lo = d;
  const da = a - lo;
  const db = b - lo;
  const dc = c - lo;
  const dd = d - lo;
  if (da > 1 || db > 1 || dc > 1 || dd > 1) return SHAPE_SADDLE;
  return SHAPE_TABLE[da << 3 | db << 2 | dc << 1 | dd];
}
function getEdgeBit(edgeBuildable, sideIdx, i) {
  const bitIdx = sideIdx * 256 + i;
  return edgeBuildable[bitIdx >> 3] >> (bitIdx & 7) & 1;
}
var scratch = {
  N: 0,
  shape: null,
  water: null,
  visited: null,
  compId: null,
  queue: null,
  flatRunX: null,
  touchMask: null
};
function ensureScratch(N) {
  if (scratch.N === N) return scratch;
  const NN = N * N;
  scratch.N = N;
  scratch.shape = new Uint8Array(NN);
  scratch.water = new Uint8Array(NN);
  scratch.visited = new Uint8Array(NN);
  scratch.compId = new Int32Array(NN);
  scratch.queue = new Int32Array(NN * 4);
  scratch.flatRunX = new Uint16Array(NN);
  scratch.touchMask = new Uint8Array(NN);
  return scratch;
}
function measureRiverLook(riverLines) {
  if (!riverLines || riverLines.length === 0) {
    return { totalTiles: 0, sharp: 0, sharpPer100: 0, loops: 0, maxStraight: 0 };
  }
  let totalTiles = 0;
  let totalSharp = 0;
  let totalLoops = 0;
  let maxStraight = 0;
  for (let li = 0; li < riverLines.length; li++) {
    const pts = riverLines[li];
    if (!pts || pts.length < 3) continue;
    const samples = [];
    let last = null;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= 1) {
        samples.push(p);
        last = p;
      }
    }
    const len = samples.length;
    totalTiles += len;
    const k = 6;
    let inSharp = false;
    for (let i = k; i < len - k; i++) {
      const [ax, ay] = samples[i - k];
      const [bx, by] = samples[i];
      const [cx, cy] = samples[i + k];
      const ux = bx - ax;
      const uy = by - ay;
      const vx = cx - bx;
      const vy = cy - by;
      const denom = Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1;
      const dot = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / denom));
      const angle = Math.acos(dot) * 180 / Math.PI;
      if (angle > 70) {
        if (!inSharp) totalSharp++;
        inSharp = true;
      } else {
        inSharp = false;
      }
    }
    for (let i = 0; i < len; i++) {
      for (let j = i + 36; j < len; j++) {
        const dx = samples[i][0] - samples[j][0];
        const dy = samples[i][1] - samples[j][1];
        if (dx * dx + dy * dy < 144) {
          totalLoops++;
          i = j;
          break;
        }
      }
    }
    let start = 0;
    for (let i = 2; i < len; i++) {
      const [ax, ay] = samples[start];
      const [bx, by] = samples[i];
      const segLen = Math.hypot(bx - ax, by - ay) || 1;
      let far = 0;
      for (let m = start + 1; m < i; m++) {
        const d = Math.abs((bx - ax) * (ay - samples[m][1]) - (ax - samples[m][0]) * (by - ay)) / segLen;
        if (d > far) far = d;
      }
      if (far > 1) start = i - 1;
      if (i - start > maxStraight) maxStraight = i - start;
    }
  }
  return {
    totalTiles,
    sharp: totalSharp,
    sharpPer100: totalTiles > 0 ? Number((totalSharp * 100 / totalTiles).toFixed(3)) : 0,
    loops: totalLoops,
    maxStraight
  };
}
var BRIDGE_AXES = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1]
];
function inspectRiverCrossSection(px, py, N, V, h, water, shape, maxSearch = 24) {
  let bestSpan = 999;
  let orthoSpan = 999;
  let bestFlatSpan = 999;
  let flatBridgeAxis = -1;
  for (let a = 0; a < 4; a++) {
    const dx = BRIDGE_AXES[a][0];
    const dy = BRIDGE_AXES[a][1];
    let pos = 0;
    let x1 = px + dx;
    let y1 = py + dy;
    let ok1 = false;
    while (pos < maxSearch && x1 >= 0 && x1 < N && y1 >= 0 && y1 < N) {
      const w = water[y1 * N + x1];
      if (w === WATER_RIVER) {
        pos++;
        x1 += dx;
        y1 += dy;
      } else if (w === WATER_NONE) {
        ok1 = true;
        break;
      } else {
        break;
      }
    }
    if (!ok1) continue;
    let neg = 0;
    let x2 = px - dx;
    let y2 = py - dy;
    let ok2 = false;
    while (neg < maxSearch && x2 >= 0 && x2 < N && y2 >= 0 && y2 < N) {
      const w = water[y2 * N + x2];
      if (w === WATER_RIVER) {
        neg++;
        x2 -= dx;
        y2 -= dy;
      } else if (w === WATER_NONE) {
        ok2 = true;
        break;
      } else {
        break;
      }
    }
    if (!ok2) continue;
    const t1 = y1 * N + x1;
    const t2 = y2 * N + x2;
    const s1 = shape[t1];
    const s2 = shape[t2];
    if (s1 === SHAPE_SADDLE || s2 === SHAPE_SADDLE) continue;
    const span = 1 + pos + neg;
    if (span < bestSpan) bestSpan = span;
    if (a < 2 && span < orthoSpan) orthoSpan = span;
    if (s1 === SHAPE_FLAT && s2 === SHAPE_FLAT && h[y1 * V + x1] === h[y2 * V + x2]) {
      if (span < bestFlatSpan) {
        bestFlatSpan = span;
        flatBridgeAxis = a;
      }
    }
  }
  return { bestSpan, orthoSpan, bestFlatSpan, flatBridgeAxis };
}
function findPads(N, V, h, water, shape, flatRunX, touchMask, requiredTouchBit, w, d, minH = 0, maxH = 99) {
  let count = 0;
  let sample = null;
  for (let y = d - 1; y < N; y++) {
    const row = y * N;
    for (let x = w - 1; x < N; x++) {
      if (flatRunX[row + x] < w) continue;
      const baseH = h[y * V + x];
      if (baseH < minH || baseH > maxH) continue;
      let ok = true;
      let touches = requiredTouchBit === 0;
      for (let dy = 0; dy < d; dy++) {
        const yy = y - dy;
        const r = yy * N;
        if (flatRunX[r + x] < w || h[yy * V + x] !== baseH) {
          ok = false;
          break;
        }
        if (!touches) {
          for (let dx = 0; dx < w; dx++) {
            if (touchMask[r + x - dx] & requiredTouchBit) {
              touches = true;
              break;
            }
          }
        }
      }
      if (ok && touches) {
        count++;
        if (!sample) sample = { x: x - w + 1, y: y - d + 1, w, d, height: baseH };
      }
    }
  }
  return { count, sample };
}
function verifySlot(slotData, slotMeta, params) {
  const N = params.N ?? 256;
  const V = N + 1;
  const NN = N * N;
  const maxLevel = params.heightLevels - 1;
  const slopeRun = params.slopeRun ?? 1;
  const maxBridgeSpan = params.maxBridgeSpan ?? params.riverWidth + 2;
  const maxBridgeInterval = params.maxBridgeInterval ?? 32;
  const minEdgeBuildableSpan = params.minEdgeBuildableSpan ?? 24;
  const buildableFloor = params.buildableFloor ?? 0.6;
  const { h, surface, navigable, edgeBuildable, riverLines } = slotData;
  const sc = ensureScratch(N);
  const { shape, water, visited, compId, queue, flatRunX, touchMask } = sc;
  let rangeViolations = 0;
  let slopeViolations = 0;
  let stepViolations = 0;
  for (let y = 0; y < V; y++) {
    const row = y * V;
    for (let x = 0; x < V; x++) {
      const val = h[row + x];
      if (val < 0 || val > maxLevel) rangeViolations++;
      if (x + 1 < V) {
        const d = val - h[row + x + 1];
        if (d > 1 || d < -1) slopeViolations++;
      }
      if (y + 1 < V) {
        const nr = row + V;
        const d0 = val - h[nr + x];
        if (d0 > 1 || d0 < -1) slopeViolations++;
        if (x + 1 < V) {
          const d1 = val - h[nr + x + 1];
          if (d1 > 1 || d1 < -1) slopeViolations++;
        }
        if (x > 0) {
          const d2 = val - h[nr + x - 1];
          if (d2 > 1 || d2 < -1) slopeViolations++;
        }
      }
      if (slopeRun === 2) {
        if (x + 2 < V) {
          const d = val - h[row + x + 2];
          if (d > 1 || d < -1) stepViolations++;
        }
        if (y + 1 < V) {
          const nr = row + V;
          if (x + 2 < V) {
            const d = val - h[nr + x + 2];
            if (d > 1 || d < -1) stepViolations++;
          }
          if (x >= 2) {
            const d = val - h[nr + x - 2];
            if (d > 1 || d < -1) stepViolations++;
          }
        }
        if (y + 2 < V) {
          const nr2 = row + 2 * V;
          const xMin = x >= 2 ? x - 2 : 0;
          const xMax = x + 2 < V ? x + 2 : V - 1;
          for (let nx = xMin; nx <= xMax; nx++) {
            const d = val - h[nr2 + nx];
            if (d > 1 || d < -1) stepViolations++;
          }
        }
      }
    }
  }
  let waterLevelViolations = 0;
  let flatTiles = 0;
  let slopeTiles = 0;
  let saddleTiles = 0;
  let riverTiles = 0;
  let lakeTiles = 0;
  let seaTiles = 0;
  let forestTiles = 0;
  let mineralTiles = 0;
  let hillTiles = 0;
  let mountainTiles = 0;
  let peakTiles = 0;
  let navTiles = 0;
  const mountainThresh = Math.max(1, maxLevel - 1);
  for (let y = 0; y < N; y++) {
    const row = y * N;
    const vRow = y * V;
    for (let x = 0; x < N; x++) {
      const t = row + x;
      const s = surface[t];
      const w = s & 3;
      water[t] = w;
      const k = tileShapeKind(h, V, x, y);
      shape[t] = k;
      if (navigable[t]) navTiles++;
      if (w > 0) {
        if (w === WATER_RIVER) riverTiles++;
        else if (w === WATER_LAKE) lakeTiles++;
        else if (w === WATER_SEA) seaTiles++;
        if (h[vRow + x] !== 0 || h[vRow + x + 1] !== 0 || h[vRow + V + x] !== 0 || h[vRow + V + x + 1] !== 0) {
          waterLevelViolations++;
        }
        flatRunX[t] = 0;
      } else {
        if (s & 4) forestTiles++;
        if (s >> 3 & 7) mineralTiles++;
        const h0 = h[vRow + x];
        if (h0 >= 2) hillTiles++;
        if (h0 >= mountainThresh) mountainTiles++;
        if (h0 >= maxLevel) peakTiles++;
        if (k === SHAPE_FLAT) {
          flatTiles++;
          if (x > 0 && flatRunX[t - 1] > 0 && h[vRow + x - 1] === h0) {
            flatRunX[t] = flatRunX[t - 1] + 1;
          } else {
            flatRunX[t] = 1;
          }
        } else {
          flatRunX[t] = 0;
          if (k === SHAPE_SADDLE) saddleTiles++;
          else slopeTiles++;
        }
      }
    }
  }
  const waterTiles = riverTiles + lakeTiles + seaTiles;
  const buildableTiles = flatTiles;
  const buildableRatio = buildableTiles / NN;
  const flatRatio = flatTiles / NN;
  const slopeRatio = slopeTiles / NN;
  const hillRatio = hillTiles / NN;
  const waterRatio = waterTiles / NN;
  const forestRatio = forestTiles / NN;
  const mineralRatio = mineralTiles / NN;
  touchMask.fill(0);
  let riverbankSaddles = 0;
  for (let y = 0; y < N; y++) {
    const row = y * N;
    for (let x = 0; x < N; x++) {
      const t = row + x;
      if (water[t] !== WATER_NONE) continue;
      let mask = 0;
      for (let d = 0; d < 4; d++) {
        const nx = x + DIR8[d][0];
        const ny = y + DIR8[d][1];
        if (nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        const nt = ny * N + nx;
        const nw = water[nt];
        if (nw === WATER_RIVER && navigable[nt]) mask |= 1;
        else if (nw === WATER_LAKE) mask |= 2;
        else if (nw === WATER_SEA) mask |= 4;
        else if (nw === WATER_NONE && h[ny * V + nx] >= mountainThresh) mask |= 8;
      }
      touchMask[t] = mask;
      if (mask & 1 && shape[t] === SHAPE_SADDLE) riverbankSaddles++;
    }
  }
  let maxBestSpan = 0;
  let maxOrthoSpan = 0;
  let maxNonJunctionOrthoSpan = 0;
  let maxFlatSpan = 0;
  let maxBridgeGap = 0;
  let unbridgeableCrossSections = 0;
  let checkedCrossSections = 0;
  const sampleBridgeSites = [];
  const junctionPts = [];
  if (riverLines && riverLines.length > 1) {
    for (let li = 1; li < riverLines.length; li++) {
      const bPts = riverLines[li];
      if (bPts && bPts.length > 0) junctionPts.push(bPts[bPts.length - 1]);
    }
  }
  if (riverLines && riverLines.length > 0) {
    for (let li = 0; li < riverLines.length; li++) {
      const pts = riverLines[li];
      let gap = 0;
      let lastBridgeIdx = -999;
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i][0] | 0;
        const py = pts[i][1] | 0;
        if (px < 4 || px >= N - 4 || py < 4 || py >= N - 4) continue;
        const t = py * N + px;
        if (water[t] !== WATER_RIVER || !navigable[t]) continue;
        let nearLakeOrSea = false;
        if (i < 8 || i >= pts.length - 10) {
          for (let dy = -3; dy <= 3 && !nearLakeOrSea; dy++) {
            const yy = py + dy;
            if (yy < 0 || yy >= N) continue;
            const r = yy * N;
            for (let dx = -3; dx <= 3; dx++) {
              const xx = px + dx;
              if (xx < 0 || xx >= N) continue;
              const ww = water[r + xx];
              if (ww === WATER_LAKE || ww === WATER_SEA) {
                nearLakeOrSea = true;
                break;
              }
            }
          }
        }
        if (nearLakeOrSea) continue;
        checkedCrossSections++;
        const info = inspectRiverCrossSection(px, py, N, V, h, water, shape, maxBridgeSpan + 10);
        if (info.bestSpan < 999 && info.bestSpan > maxBestSpan) maxBestSpan = info.bestSpan;
        if (info.orthoSpan < 999 && info.orthoSpan > maxOrthoSpan) maxOrthoSpan = info.orthoSpan;
        if (info.orthoSpan < 999) {
          let nearJunc = false;
          for (let ji = 0; ji < junctionPts.length; ji++) {
            const jdx = px - junctionPts[ji][0];
            const jdy = py - junctionPts[ji][1];
            if (jdx * jdx + jdy * jdy <= 64) {
              nearJunc = true;
              break;
            }
          }
          if (!nearJunc && info.orthoSpan > maxNonJunctionOrthoSpan) {
            maxNonJunctionOrthoSpan = info.orthoSpan;
          }
        }
        if (info.bestFlatSpan < 999 && info.bestFlatSpan > maxFlatSpan) maxFlatSpan = info.bestFlatSpan;
        if (info.bestSpan > maxBridgeSpan) {
          unbridgeableCrossSections++;
        }
        if (info.bestFlatSpan <= maxBridgeSpan) {
          if (gap > maxBridgeGap) maxBridgeGap = gap;
          gap = 0;
          if (i - lastBridgeIdx >= 14) {
            sampleBridgeSites.push([px, py, info.flatBridgeAxis, info.bestFlatSpan]);
            lastBridgeIdx = i;
          }
        } else {
          gap++;
          if (gap > maxBridgeGap) maxBridgeGap = gap;
        }
      }
    }
  }
  visited.fill(0);
  compId.fill(-1);
  let nextComp = 0;
  let mainComp = -1;
  let mainCompFlat = 0;
  let secondCompFlat = 0;
  let isolatedIslandsOver25 = 0;
  for (let start = 0; start < NN; start++) {
    if (water[start] !== WATER_NONE || shape[start] !== SHAPE_FLAT || visited[start] !== 0) continue;
    const cid = nextComp++;
    let flatCount = 0;
    let head = 0;
    let tail = 0;
    visited[start] = 255;
    compId[start] = cid;
    queue[tail++] = start << 4 | 8;
    while (head < tail) {
      const state = queue[head++];
      const t = state >>> 4;
      const inDir = state & 15;
      const x = t % N;
      const y = t / N | 0;
      const isFlat = inDir === 8;
      if (isFlat) flatCount++;
      const dStart = isFlat ? 0 : inDir;
      const dEnd = isFlat ? 7 : inDir;
      for (let nd = dStart; nd <= dEnd; nd++) {
        const dx = DIR8[nd][0];
        const dy = DIR8[nd][1];
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        const nt = ny * N + nx;
        const nw = water[nt];
        if (nw === WATER_NONE) {
          const ns = shape[nt];
          if (ns === SHAPE_SADDLE) continue;
          if (nd >= 4) {
            if (water[ny * N + x] !== WATER_NONE || water[y * N + nx] !== WATER_NONE) continue;
          }
          if (ns === SHAPE_FLAT) {
            if (visited[nt] === 0) {
              visited[nt] = 255;
              compId[nt] = cid;
              queue[tail++] = nt << 4 | 8;
            }
          } else {
            const bit = 1 << nd;
            if ((visited[nt] & bit) === 0) {
              visited[nt] |= bit;
              if (compId[nt] < 0) compId[nt] = cid;
              queue[tail++] = nt << 4 | nd;
            }
          }
        } else if (nw === WATER_RIVER) {
          let span = 1;
          let bx = nx + dx;
          let by = ny + dy;
          let landed = false;
          while (bx >= 0 && bx < N && by >= 0 && by < N) {
            const bw = water[by * N + bx];
            if (bw === WATER_RIVER) {
              span++;
              if (span > maxBridgeSpan) break;
              bx += dx;
              by += dy;
            } else if (bw === WATER_NONE) {
              landed = true;
              break;
            } else {
              break;
            }
          }
          if (!landed || span > maxBridgeSpan) continue;
          const lt = by * N + bx;
          const ls = shape[lt];
          if (ls === SHAPE_SADDLE) continue;
          if (ls === SHAPE_FLAT) {
            if (visited[lt] === 0) {
              visited[lt] = 255;
              compId[lt] = cid;
              queue[tail++] = lt << 4 | 8;
            }
          } else {
            const bit = 1 << nd;
            if ((visited[lt] & bit) === 0) {
              visited[lt] |= bit;
              if (compId[lt] < 0) compId[lt] = cid;
              queue[tail++] = lt << 4 | nd;
            }
          }
        }
      }
    }
    if (flatCount > mainCompFlat) {
      if (mainCompFlat > secondCompFlat) secondCompFlat = mainCompFlat;
      if (mainCompFlat >= 25) isolatedIslandsOver25++;
      mainCompFlat = flatCount;
      mainComp = cid;
    } else {
      if (flatCount > secondCompFlat) secondCompFlat = flatCount;
      if (flatCount >= 25) isolatedIslandsOver25++;
    }
  }
  const mainComponentRatio = flatTiles > 0 ? mainCompFlat / flatTiles : 0;
  let edgeSpanFailures = 0;
  let edgeInwardViolations = 0;
  let unreachableEdgeTiles = 0;
  const edgeMaxRuns = {};
  for (let si = 0; si < 4; si++) {
    const side = DIRS[si];
    const edgeInfo = slotMeta.edges[side];
    const isShared = edgeInfo.neighborId >= 0;
    let curRun = 0;
    let maxRun = 0;
    for (let i = 0; i < N; i++) {
      const bit = getEdgeBit(edgeBuildable, si, i);
      if (bit) {
        curRun++;
        if (curRun > maxRun) maxRun = curRun;
        const bx = side === "N" || side === "S" ? i : side === "W" ? 0 : N - 1;
        const by = side === "W" || side === "E" ? i : side === "N" ? 0 : N - 1;
        const idx = side === "W" ? 1 : side === "E" ? -1 : 0;
        const idy = side === "N" ? 1 : side === "S" ? -1 : 0;
        const bt = by * N + bx;
        if (water[bt] !== WATER_NONE || shape[bt] !== SHAPE_FLAT) {
          edgeInwardViolations++;
        } else if (compId[bt] !== mainComp) {
          unreachableEdgeTiles++;
        }
        for (let d = 1; d < 6; d++) {
          const ix = bx + idx * d;
          const iy = by + idy * d;
          const it = iy * N + ix;
          if (water[it] !== WATER_NONE || shape[it] === SHAPE_SADDLE) {
            edgeInwardViolations++;
            break;
          }
        }
      } else {
        curRun = 0;
      }
    }
    edgeMaxRuns[side] = maxRun;
    if (isShared && maxRun < minEdgeBuildableSpan) {
      edgeSpanFailures++;
    }
  }
  const wf6x6 = findPads(N, V, h, water, shape, flatRunX, touchMask, 1 | 2 | 4, 6, 6);
  const lake6x6 = findPads(N, V, h, water, shape, flatRunX, touchMask, 2, 6, 6);
  const sea6x6 = findPads(N, V, h, water, shape, flatRunX, touchMask, 4, 6, 6);
  const riverPortA = findPads(N, V, h, water, shape, flatRunX, touchMask, 1, 3, 2);
  const riverPortB = findPads(N, V, h, water, shape, flatRunX, touchMask, 1, 2, 3);
  const riverPort3x2Count = riverPortA.count + riverPortB.count;
  const sampleRiverPort = riverPortA.sample || riverPortB.sample;
  let seaPort4x4Count = 0;
  let sampleSeaPort = null;
  if (slotMeta.coastal) {
    const sp = findPads(N, V, h, water, shape, flatRunX, touchMask, 4, 4, 4);
    seaPort4x4Count = sp.count;
    sampleSeaPort = sp.sample;
  }
  let climateRewardOk = false;
  let sampleClimateReward = null;
  if (slotMeta.climate === "temperate") {
    climateRewardOk = lakeTiles >= 400 && lake6x6.count >= 1;
    sampleClimateReward = lake6x6.sample;
  } else if (slotMeta.climate === "hot") {
    if (slotMeta.coastal) {
      climateRewardOk = seaTiles >= 400 && sea6x6.count >= 1;
      sampleClimateReward = sea6x6.sample;
    } else {
      climateRewardOk = lakeTiles >= 1200 && lake6x6.count >= 1;
      sampleClimateReward = lake6x6.sample;
    }
  } else if (slotMeta.climate === "cold") {
    const highFlat6x6 = findPads(N, V, h, water, shape, flatRunX, touchMask, 0, 6, 6, mountainThresh, maxLevel);
    const nearMtn6x6 = highFlat6x6.count > 0 ? highFlat6x6 : findPads(N, V, h, water, shape, flatRunX, touchMask, 8, 6, 6);
    climateRewardOk = peakTiles >= 16 && mountainTiles >= 120 && nearMtn6x6.count >= 1;
    sampleClimateReward = nearMtn6x6.sample;
  }
  const riverLook = measureRiverLook(riverLines);
  const failures = [];
  if (rangeViolations > 0) failures.push(`range:${rangeViolations}`);
  if (slopeViolations > 0) failures.push(`slope:${slopeViolations}`);
  if (stepViolations > 0) failures.push(`step2:${stepViolations}`);
  if (waterLevelViolations > 0) failures.push(`waterLevel:${waterLevelViolations}`);
  if (buildableRatio < buildableFloor) failures.push(`buildable:${(buildableRatio * 100).toFixed(1)}%`);
  if (navTiles === 0) failures.push("noNavigableRiver");
  if (unbridgeableCrossSections > 0) failures.push(`unbridgeable:${unbridgeableCrossSections}(max=${maxBestSpan})`);
  if (maxBridgeGap > maxBridgeInterval) failures.push(`bridgeGap:${maxBridgeGap}`);
  if (mainComponentRatio < 0.99 || isolatedIslandsOver25 > 0) {
    failures.push(`connectivity:${(mainComponentRatio * 100).toFixed(2)}%/islands=${isolatedIslandsOver25}`);
  }
  if (edgeSpanFailures > 0) failures.push(`edgeSpan:${edgeSpanFailures}`);
  if (edgeInwardViolations > 0) failures.push(`edgeInward:${edgeInwardViolations}`);
  if (unreachableEdgeTiles > 0) failures.push(`edgeUnreachable:${unreachableEdgeTiles}`);
  if (!climateRewardOk) failures.push(`climateReward:${slotMeta.climate}`);
  if (wf6x6.count < 1) failures.push("noWaterfront6x6");
  if (riverPort3x2Count < 1) failures.push("noRiverPort3x2");
  if (slotMeta.coastal && seaPort4x4Count < 1) failures.push("noSeaPort4x4");
  return {
    ok: failures.length === 0,
    failures,
    metrics: {
      rangeViolations,
      slopeViolations,
      stepViolations,
      waterLevelViolations,
      riverbankSaddles,
      saddleTiles,
      flatTiles,
      slopeTiles,
      buildableTiles,
      buildableRatio,
      flatRatio,
      slopeRatio,
      hillTiles,
      hillRatio,
      waterTiles,
      waterRatio,
      riverTiles,
      lakeTiles,
      seaTiles,
      forestTiles,
      forestRatio,
      mineralTiles,
      mineralRatio,
      mountainTiles,
      peakTiles,
      navTiles,
      checkedCrossSections,
      maxBestSpan,
      maxOrthoSpan,
      maxNonJunctionOrthoSpan,
      maxFlatSpan,
      maxBridgeGap,
      unbridgeableCrossSections,
      mainComponentRatio,
      secondCompFlat,
      isolatedIslandsOver25,
      edgeSpanFailures,
      edgeInwardViolations,
      unreachableEdgeTiles,
      edgeMaxRuns,
      waterfront6x6Count: wf6x6.count,
      riverPort3x2Count,
      seaPort4x4Count,
      climateRewardOk,
      riverLook
    },
    samples: {
      bridgeSites: sampleBridgeSites,
      waterfront6x6: wf6x6.sample,
      climateReward: sampleClimateReward,
      riverPort3x2: sampleRiverPort,
      seaPort4x4: sampleSeaPort
    }
  };
}

// ../../.gemini/antigravity-cli/brain/1f03a504-d137-4297-8cb6-8c274af9ba32/scratch/terrain23/terrain.mjs
var MINERAL_STONE = 1;
var MINERAL_COAL = 2;
var MINERAL_IRON = 3;
var MINERAL_COPPER = 4;
var MINERAL_RARE = 5;
var MINERAL_MIXED = 6;
var CLIMATE_CODE = { cold: 0, temperate: 1, hot: 2 };
var MAX_ATTEMPTS = 6;
var DEFAULT_PARAMS = {
  N: 256,
  heightLevels: 5,
  slopeRun: 1,
  riverWidth: 5,
  maxBridgeSpan: 7,
  maxBridgeInterval: 32,
  minEdgeBuildableSpan: 24,
  buildableFloor: 0.6
};
var work = {
  N: 0,
  pins: null,
  lower: null,
  upper: null,
  h: null,
  water: null,
  navigable: null,
  forest: null,
  mineral: null,
  surface: null,
  protectedMask: null,
  bridgeZoneMask: null,
  riverDist: null,
  bfsQueue: null,
  blocked64: null,
  cost64: null,
  dist64: null,
  parent64: null,
  heap64: null
};
function ensureWork(N) {
  if (work.N === N) return work;
  const V = N + 1;
  const NN = N * N;
  const VV = V * V;
  work.N = N;
  work.pins = new Int8Array(VV);
  work.lower = new Int16Array(VV);
  work.upper = new Int16Array(VV);
  work.h = new Uint8Array(VV);
  work.water = new Uint8Array(NN);
  work.navigable = new Uint8Array(NN);
  work.forest = new Uint8Array(NN);
  work.mineral = new Uint8Array(NN);
  work.surface = new Uint8Array(NN);
  work.protectedMask = new Uint8Array(NN);
  work.bridgeZoneMask = new Uint8Array(NN);
  work.riverDist = new Uint16Array(NN);
  work.bfsQueue = new Int32Array(NN);
  work.blocked64 = new Uint8Array(64 * 64);
  work.cost64 = new Int32Array(64 * 64);
  work.dist64 = new Int32Array(64 * 64);
  work.parent64 = new Int32Array(64 * 64);
  work.heap64 = new IntMinHeap(4096);
  return work;
}
function heightThresholds(heightLevels) {
  if (heightLevels === 4) return [28e3, 41500, 52e3];
  if (heightLevels === 5) return [24500, 38500, 47e3, 54500];
  return [22e3, 35500, 43500, 5e4, 56e3];
}
function sampleGlobalRelief(countrySeed, gx, gy, ampQ8, bias) {
  const macro = valueNoise2D(countrySeed ^ 5070447 | 0, gx, gy, 7);
  const hills = valueNoise2D(countrySeed ^ 1715004 | 0, gx, gy, 5);
  const detail = valueNoise2D(countrySeed ^ 9310885 | 0, gx, gy, 4);
  const raw = (macro * 26 + hills * 36 + detail * 38) / 100 | 0;
  return 32768 + ((raw - 32768) * ampQ8 >> 8) + bias | 0;
}
function quantizeHeight(val, thresholds) {
  let lvl = 0;
  for (let t = 0; t < thresholds.length; t++) {
    if (val >= thresholds[t]) lvl = t + 1;
    else break;
  }
  return lvl;
}
function rawCoastDepth(seed, sideCode, globalCoord) {
  const n1 = valueNoise1D(seed ^ 3830213 + sideCode * 65793 | 0, globalCoord, 6);
  const n2 = valueNoise1D(seed ^ 10167521 + sideCode * 131586 | 0, globalCoord, 5);
  const n3 = valueNoise1D(seed ^ 6062383 + sideCode * 197379 | 0, globalCoord, 3);
  return 23 + (n1 * 14 >>> 16) + (n2 * 8 >>> 16) + (n3 * 4 >>> 16);
}
function computeCoastProfile(country, slot, side, N) {
  const sideIdx = side === "N" ? 0 : side === "E" ? 1 : side === "S" ? 2 : 3;
  const prof = new Uint8Array(N);
  if (slot.edges[side].type !== "coast") return prof;
  const isHoriz = side === "N" || side === "S";
  const startDir = isHoriz ? "W" : "N";
  const endDir = isHoriz ? "E" : "S";
  const startEdge = slot.edges[startDir];
  const endEdge = slot.edges[endDir];
  const contStart = startEdge.type === "coast" || startEdge.neighborId >= 0 && country.slots[startEdge.neighborId].edges[side].type === "coast";
  const contEnd = endEdge.type === "coast" || endEdge.neighborId >= 0 && country.slots[endEdge.neighborId].edges[side].type === "coast";
  const baseGlobal = (isHoriz ? slot.gx : slot.gy) * N;
  const taperLen = 36;
  const zeroPad = 10;
  for (let i = 0; i < N; i++) {
    let gCoord = baseGlobal + i;
    if (i === 0 && contStart) gCoord = baseGlobal;
    else if (i === N - 1 && contEnd) gCoord = baseGlobal + N;
    let d = rawCoastDepth(country.seed, sideIdx, gCoord);
    if (!contStart) {
      if (i < zeroPad) d = 0;
      else if (i < zeroPad + taperLen) d = d * (i - zeroPad) / taperLen | 0;
    }
    if (!contEnd) {
      const rem = N - 1 - i;
      if (rem < zeroPad) d = 0;
      else if (rem < zeroPad + taperLen) d = d * (rem - zeroPad) / taperLen | 0;
    }
    prof[i] = d;
  }
  return prof;
}
function sharedEdgeCoastEnds(country, slot, side, N) {
  const e = slot.edges[side];
  if (e.neighborId < 0) return [0, 0];
  const other = country.slots[e.neighborId];
  const isHoriz = side === "N" || side === "S";
  if (isHoriz) {
    const sideY = side === "N" ? slot.gy * N : (slot.gy + 1) * N;
    const wCoast = slot.edges.W.type === "coast" && other.edges.W.type === "coast";
    const eCoast = slot.edges.E.type === "coast" && other.edges.E.type === "coast";
    const dStart = wCoast ? rawCoastDepth(country.seed, 3, sideY) : 0;
    const dEnd = eCoast ? rawCoastDepth(country.seed, 1, sideY) : 0;
    return [dStart, dEnd];
  } else {
    const sideX = side === "W" ? slot.gx * N : (slot.gx + 1) * N;
    const nCoast = slot.edges.N.type === "coast" && other.edges.N.type === "coast";
    const sCoast = slot.edges.S.type === "coast" && other.edges.S.type === "coast";
    const dStart = nCoast ? rawCoastDepth(country.seed, 0, sideX) : 0;
    const dEnd = sCoast ? rawCoastDepth(country.seed, 2, sideX) : 0;
    return [dStart, dEnd];
  }
}
function computeEdgeContract(country, slot, side, params, coastProfiles) {
  const N = params.N;
  const V = N + 1;
  const maxLevel = params.heightLevels - 1;
  const slopeRun = params.slopeRun;
  const riverWidth = params.riverWidth;
  const minEdgeBuildableSpan = params.minEdgeBuildableSpan;
  const e = slot.edges[side];
  const PAD = slopeRun + 2;
  const thresholds = heightThresholds(params.heightLevels);
  const isHoriz = side === "N" || side === "S";
  const c0x = side === "E" ? slot.gx + 1 : slot.gx;
  const c0y = side === "S" ? slot.gy + 1 : slot.gy;
  const c1x = isHoriz ? c0x + 1 : c0x;
  const c1y = isHoriz ? c0y : c0y + 1;
  const h0 = cornerHeightAt(country, c0x, c0y, maxLevel, slopeRun);
  const h1 = cornerHeightAt(country, c1x, c1y, maxLevel, slopeRun);
  const edgeH = new Uint8Array(V);
  const buildableFlags = new Uint8Array(N);
  if (e.type === "coast") {
    edgeH.fill(0);
    return { edgeH, buildableFlags };
  }
  const pins = new Int8Array(V).fill(-1);
  for (let i = 0; i <= PAD; i++) pins[i] = h0;
  for (let i = N - PAD; i <= N; i++) pins[i] = h1;
  const fixedG = isHoriz ? c0y * N : c0x * N;
  const varG0 = isHoriz ? c0x * N : c0y * N;
  if (e.type === "mountain") {
    const startDir = isHoriz ? "W" : "N";
    const endDir = isHoriz ? "E" : "S";
    const startCoast = slot.edges[startDir].type === "coast";
    const endCoast = slot.edges[endDir].type === "coast";
    const startCoastDepth = startCoast ? coastProfiles[startDir][side === "N" || side === "W" ? 0 : N - 1] : 0;
    const endCoastDepth = endCoast ? coastProfiles[endDir][side === "N" || side === "W" ? 0 : N - 1] : 0;
    if (startCoastDepth > 0) {
      for (let i = 0; i <= Math.min(N, startCoastDepth + 6); i++) pins[i] = 0;
    }
    if (endCoastDepth > 0) {
      for (let i = Math.max(0, N - endCoastDepth - 6); i <= N; i++) pins[i] = 0;
    }
    const lower2 = new Int16Array(V);
    const upper2 = new Int16Array(V);
    for (let i = 0; i < V; i++) {
      lower2[i] = pins[i] >= 0 ? pins[i] : -100;
      upper2[i] = pins[i] >= 0 ? pins[i] : 100;
    }
    propagate1D(lower2, V, -1, slopeRun);
    propagate1D(upper2, V, 1, slopeRun);
    for (let i = 0; i < V; i++) {
      const gx = isHoriz ? varG0 + i : fixedG;
      const gy = isHoriz ? fixedG : varG0 + i;
      const n = valueNoise2D(country.seed ^ 404881, gx, gy, 5);
      let target = n > 24e3 ? maxLevel : Math.max(1, maxLevel - 1);
      const lo = lower2[i] < 0 ? 0 : lower2[i];
      const hi = upper2[i] > maxLevel ? maxLevel : upper2[i];
      if (target < lo) target = lo;
      if (target > hi) target = hi;
      edgeH[i] = target;
    }
    propagate1D(edgeH, V, 1, slopeRun);
    return { edgeH, buildableFlags };
  }
  const [dStart, dEnd] = sharedEdgeCoastEnds(country, slot, side, N);
  if (dStart > 0) {
    for (let i = 0; i <= Math.min(N, dStart + 6); i++) pins[i] = 0;
  }
  if (dEnd > 0) {
    for (let i = Math.max(0, N - dEnd - 6); i <= N; i++) pins[i] = 0;
  }
  if (e.riverOffset >= 0) {
    const halfL2 = riverWidth >> 1;
    const halfR2 = riverWidth - halfL2;
    const rMin = Math.max(0, e.riverOffset - halfL2 - 2);
    const rMax = Math.min(N, e.riverOffset + halfR2 + 2);
    for (let i = rMin; i <= rMax; i++) pins[i] = 0;
  }
  const naturalH = new Uint8Array(V);
  const edgeCap = Math.min(maxLevel, Math.max(2, maxLevel - 1));
  for (let i = 0; i < V; i++) {
    const gx = isHoriz ? varG0 + i : fixedG;
    const gy = isHoriz ? fixedG : varG0 + i;
    const val = sampleGlobalRelief(country.seed, gx, gy, 280, -1e3);
    const q = quantizeHeight(val, thresholds);
    naturalH[i] = q > edgeCap ? edgeCap : q;
  }
  if (e.corridorStart >= 0 && e.corridorEnd >= e.corridorStart) {
    let sum = 0;
    let cnt = 0;
    for (let i = e.corridorStart; i <= e.corridorEnd + 1 && i <= N; i++) {
      sum += naturalH[i];
      cnt++;
    }
    const corridorH = Math.min(2, Math.max(0, (sum + (cnt >> 1)) / cnt | 0));
    for (let i = e.corridorStart; i <= e.corridorEnd + 1 && i <= N; i++) {
      if (pins[i] < 0) pins[i] = corridorH;
    }
  }
  const lower = new Int16Array(V);
  const upper = new Int16Array(V);
  for (let i = 0; i < V; i++) {
    lower[i] = pins[i] >= 0 ? pins[i] : -100;
    upper[i] = pins[i] >= 0 ? pins[i] : 100;
  }
  propagate1D(lower, V, -1, slopeRun);
  propagate1D(upper, V, 1, slopeRun);
  for (let i = 0; i < V; i++) {
    let target = naturalH[i];
    const lo = lower[i] < 0 ? 0 : lower[i];
    const hi = upper[i] > maxLevel ? maxLevel : upper[i];
    if (target < lo) target = lo;
    if (target > hi) target = hi;
    edgeH[i] = target;
  }
  propagate1D(edgeH, V, 1, slopeRun);
  const safeMin = Math.max(10, dStart > 0 ? dStart + 5 : 10);
  const safeMax = Math.min(N - 11, dEnd > 0 ? N - 1 - dEnd - 5 : N - 11);
  const halfL = riverWidth >> 1;
  const halfR = riverWidth - halfL;
  const rBlockMin = e.riverOffset >= 0 ? e.riverOffset - halfL - 5 : -999;
  const rBlockMax = e.riverOffset >= 0 ? e.riverOffset + halfR + 4 : -999;
  let runStart = -1;
  let runH = -1;
  const flushRun = (endIdx) => {
    if (runStart >= 0 && endIdx - runStart >= minEdgeBuildableSpan) {
      for (let k = runStart; k < endIdx; k++) buildableFlags[k] = 1;
    }
    runStart = -1;
    runH = -1;
  };
  for (let i = 0; i < N; i++) {
    const inSafe = i >= safeMin && i <= safeMax && (i < rBlockMin || i > rBlockMax);
    const isFlat = edgeH[i] === edgeH[i + 1];
    if (inSafe && isFlat) {
      if (runStart < 0) {
        runStart = i;
        runH = edgeH[i];
      } else if (edgeH[i] !== runH) {
        flushRun(i);
        runStart = i;
        runH = edgeH[i];
      }
    } else {
      flushRun(i);
    }
  }
  flushRun(N);
  return { edgeH, buildableFlags };
}
function routeCoarse64(sx, sy, gx, gy, blocked64, cost64, dist64, parent64, heap64, extraAvoid) {
  const C = 64;
  if (sx < 0 || sy < 0 || sx >= C || sy >= C || gx < 0 || gy < 0 || gx >= C || gy >= C) return null;
  dist64.fill(1073741823);
  parent64.fill(-1);
  heap64.clear();
  const start = sy * C + sx;
  const goal = gy * C + gx;
  dist64[start] = 0;
  heap64.push(0, start);
  const dirs = [
    [1, 0, 10],
    [-1, 0, 10],
    [0, 1, 10],
    [0, -1, 10],
    [1, 1, 14],
    [1, -1, 14],
    [-1, 1, 14],
    [-1, -1, 14]
  ];
  while (heap64.size > 0) {
    const cur = heap64.pop();
    if (cur === goal) break;
    const cx = cur & 63;
    const cy = cur >> 6;
    const baseD = dist64[cur];
    for (let d = 0; d < 8; d++) {
      const nx = cx + dirs[d][0];
      const ny = cy + dirs[d][1];
      if (nx < 0 || nx >= C || ny < 0 || ny >= C) continue;
      const ni = ny << 6 | nx;
      if (ni !== goal && blocked64[ni]) continue;
      let stepCost = dirs[d][2] + cost64[ni];
      if (extraAvoid && extraAvoid[ni]) stepCost += extraAvoid[ni];
      const nd = baseD + stepCost;
      if (nd < dist64[ni]) {
        dist64[ni] = nd;
        parent64[ni] = cur;
        const dx = nx > gx ? nx - gx : gx - nx;
        const dy = ny > gy ? ny - gy : gy - ny;
        const h = (dx > dy ? dx : dy) * 10 + (dx > dy ? dy : dx) * 4;
        heap64.push(nd + h, ni);
      }
    }
  }
  if (parent64[goal] === -1 && goal !== start) return null;
  const path = [];
  let p = goal;
  while (p !== -1) {
    path.push([p & 63, p >> 6]);
    if (p === start) break;
    p = parent64[p];
  }
  path.reverse();
  return path;
}
function quickLineBadness(pts) {
  const len = pts.length;
  if (len < 12) return 0;
  let score = 0;
  for (let i = 0; i < len; i += 2) {
    for (let j = i + 36; j < len; j += 2) {
      const dx = pts[i][0] - pts[j][0];
      const dy = pts[i][1] - pts[j][1];
      if (dx * dx + dy * dy < 196) score += 200;
    }
  }
  const k = 6;
  for (let i = k; i < len - k; i += 2) {
    const ux = pts[i][0] - pts[i - k][0];
    const uy = pts[i][1] - pts[i - k][1];
    const vx = pts[i + k][0] - pts[i][0];
    const vy = pts[i + k][1] - pts[i][1];
    const dot = ux * vx + uy * vy;
    const u2 = ux * ux + uy * uy;
    const v2 = vx * vx + vy * vy;
    if (dot <= 0) {
      score += 40;
    } else if (dot * dot * 100 < u2 * v2 * 14) {
      score += 20;
    }
  }
  return score;
}
function upsampleAndSmooth(coarsePath, startStub, endStub, rng, N, waterForbidden) {
  const ptsX = [];
  const ptsY = [];
  for (let i = 0; i < startStub.length; i++) {
    ptsX.push(startStub[i][0]);
    ptsY.push(startStub[i][1]);
  }
  for (let i = 1; i < coarsePath.length - 1; i++) {
    ptsX.push((coarsePath[i][0] * 4 + 2) * 16);
    ptsY.push((coarsePath[i][1] * 4 + 2) * 16);
  }
  if (endStub && endStub.length > 0) {
    for (let i = endStub.length - 1; i >= 0; i--) {
      ptsX.push(endStub[i][0]);
      ptsY.push(endStub[i][1]);
    }
  } else if (coarsePath.length > 0) {
    const last = coarsePath[coarsePath.length - 1];
    ptsX.push((last[0] * 4 + 2) * 16);
    ptsY.push((last[1] * 4 + 2) * 16);
  }
  let xArr = [];
  let yArr = [];
  for (let i = 0; i < ptsX.length - 1; i++) {
    const x0 = ptsX[i];
    const y0 = ptsY[i];
    const x1 = ptsX[i + 1];
    const y1 = ptsY[i + 1];
    const dist = ihypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, dist >> 5);
    for (let s = 0; s < steps; s++) {
      xArr.push(x0 + (x1 - x0) * s / steps | 0);
      yArr.push(y0 + (y1 - y0) * s / steps | 0);
    }
  }
  xArr.push(ptsX[ptsX.length - 1]);
  yArr.push(ptsY[ptsY.length - 1]);
  const pinStart = Math.min(xArr.length - 2, 7);
  const pinEnd = endStub ? Math.min(xArr.length - 2, 7) : 2;
  const phase = rng.nextInt(256);
  const waveStep = rng.nextRange(7, 12);
  const ampQ4 = rng.nextRange(40, 72);
  const len = xArr.length;
  if (len > pinStart + pinEnd + 10) {
    const nxArr = xArr.slice();
    const nyArr = yArr.slice();
    for (let i = pinStart + 2; i < len - pinEnd - 2; i++) {
      const tx = xArr[i + 2] - xArr[i - 2];
      const ty = yArr[i + 2] - yArr[i - 2];
      const tl = ihypot(tx, ty) || 1;
      const normX = -ty * ONE / tl | 0;
      const normY = tx * ONE / tl | 0;
      const dLeft = i - pinStart;
      const dRight = len - pinEnd - i;
      const dEdge = dLeft < dRight ? dLeft : dRight;
      const env = dEdge >= 10 ? 10 : dEdge;
      const sVal = sinQ16(phase + i * waveStep);
      const disp = mulQ16(sVal, ampQ4 * env / 10 | 0);
      const candX = xArr[i] + mulQ16(normX, disp);
      const candY = yArr[i] + mulQ16(normY, disp);
      const cx = candX >> 4;
      const cy = candY >> 4;
      if (cx >= 12 && cx < N - 12 && cy >= 12 && cy < N - 12 && !waterForbidden[cy * N + cx]) {
        nxArr[i] = candX;
        nyArr[i] = candY;
      }
    }
    xArr = nxArr;
    yArr = nyArr;
  }
  for (let pass = 0; pass < 8; pass++) {
    const nxArr = xArr.slice();
    const nyArr = yArr.slice();
    for (let i = pinStart; i < len - pinEnd; i++) {
      const sx = xArr[i - 1] + (xArr[i] << 1) + xArr[i + 1] >> 2;
      const sy = yArr[i - 1] + (yArr[i] << 1) + yArr[i + 1] >> 2;
      const tx = sx >> 4;
      const ty = sy >> 4;
      if (tx >= 8 && tx < N - 8 && ty >= 8 && ty < N - 8 && !waterForbidden[ty * N + tx]) {
        nxArr[i] = sx;
        nyArr[i] = sy;
      }
    }
    xArr = nxArr;
    yArr = nyArr;
  }
  const q4Pts = [];
  const tilePts = [];
  let lastTx = -999;
  let lastTy = -999;
  for (let i = 0; i < len - 1; i++) {
    const x0 = xArr[i];
    const y0 = yArr[i];
    const x1 = xArr[i + 1];
    const y1 = yArr[i + 1];
    const dist = ihypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, dist + 12 >> 4);
    for (let s = 0; s < steps; s++) {
      const qx = x0 + (x1 - x0) * s / steps | 0;
      const qy = y0 + (y1 - y0) * s / steps | 0;
      q4Pts.push([qx, qy]);
      const tx = qx >> 4;
      const ty = qy >> 4;
      if (tx !== lastTx || ty !== lastTy) {
        tilePts.push([tx, ty]);
        lastTx = tx;
        lastTy = ty;
      }
    }
  }
  const fx = xArr[len - 1];
  const fy = yArr[len - 1];
  q4Pts.push([fx, fy]);
  tilePts.push([fx >> 4, fy >> 4]);
  return { q4Pts, tilePts };
}
function buildEntryStub(side, offset, riverWidth, N) {
  const isEven = (riverWidth & 1) === 0;
  const centerAlong = offset * 16 + (isEven ? 0 : 8);
  const stub = [];
  const stubLen = 12;
  for (let d = 0; d <= stubLen; d += 2) {
    if (side === "N") stub.push([centerAlong, d * 16 + 8]);
    else if (side === "S") stub.push([centerAlong, (N - 1 - d) * 16 + 8]);
    else if (side === "W") stub.push([d * 16 + 8, centerAlong]);
    else stub.push([(N - 1 - d) * 16 + 8, centerAlong]);
  }
  const tip = stub[stub.length - 1];
  const cx = Math.max(2, Math.min(61, tip[0] >> 6));
  const cy = Math.max(2, Math.min(61, tip[1] >> 6));
  return { side, offset, stub, cx, cy };
}
function rasterizeRiver(q4Pts, water, navigable, riverWidth, N, skipSeaOverlap) {
  const rQ4 = riverWidth * 8;
  const r2 = rQ4 * rQ4;
  const rTiles = (riverWidth >> 1) + 2;
  for (let i = 0; i < q4Pts.length; i++) {
    const cx = q4Pts[i][0];
    const cy = q4Pts[i][1];
    const tx0 = (cx >> 4) - rTiles;
    const tx1 = (cx >> 4) + rTiles;
    const ty0 = (cy >> 4) - rTiles;
    const ty1 = (cy >> 4) + rTiles;
    for (let ty = ty0; ty <= ty1; ty++) {
      if (ty < 0 || ty >= N) continue;
      const py = ty * 16 + 8;
      const dy = py - cy;
      const dy2 = dy * dy;
      const row = ty * N;
      for (let tx = tx0; tx <= tx1; tx++) {
        if (tx < 0 || tx >= N) continue;
        const px = tx * 16 + 8;
        const dx = px - cx;
        if (dx * dx + dy2 <= r2) {
          const t = row + tx;
          if (skipSeaOverlap && water[t] === WATER_SEA) continue;
          water[t] = WATER_RIVER;
          navigable[t] = 1;
        }
      }
    }
  }
}
function stampExactEntryStub(side, offset, riverWidth, water, navigable, N) {
  const halfL = riverWidth >> 1;
  const halfR = riverWidth - halfL;
  const aMin = Math.max(0, offset - halfL);
  const aMax = Math.min(N - 1, offset + halfR - 1);
  for (let d = 0; d < 10; d++) {
    for (let a = aMin; a <= aMax; a++) {
      let x;
      let y;
      if (side === "N") {
        x = a;
        y = d;
      } else if (side === "S") {
        x = a;
        y = N - 1 - d;
      } else if (side === "W") {
        x = d;
        y = a;
      } else {
        x = N - 1 - d;
        y = a;
      }
      const t = y * N + x;
      water[t] = WATER_RIVER;
      navigable[t] = 1;
    }
  }
}
function computeChebyshevDist(maskFn, N, distOut, queue, maxD = 72) {
  const NN = N * N;
  distOut.fill(65e3);
  let head = 0;
  let tail = 0;
  for (let t = 0; t < NN; t++) {
    if (maskFn(t)) {
      distOut[t] = 0;
      queue[tail++] = t;
    }
  }
  while (head < tail) {
    const t = queue[head++];
    const nd = distOut[t] + 1;
    if (nd > maxD) continue;
    const x = t % N;
    const y = t / N | 0;
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y + 1 < N ? y + 1 : N - 1;
    const x0 = x > 0 ? x - 1 : 0;
    const x1 = x + 1 < N ? x + 1 : N - 1;
    for (let ny = y0; ny <= y1; ny++) {
      const nr = ny * N;
      for (let nx = x0; nx <= x1; nx++) {
        const nt = nr + nx;
        if (distOut[nt] > nd) {
          distOut[nt] = nd;
          queue[tail++] = nt;
        }
      }
    }
  }
}
function carveMultiLobeLake(cx, cy, baseRadius, lakeSeed, rng, water, forbidMask, N) {
  const lobes = [];
  const mainSx = rng.nextRange(12, 20);
  const mainSy = rng.nextRange(12, 20);
  lobes.push({ x: cx, y: cy, r: baseRadius, sx: mainSx, sy: mainSy });
  const extraLobes = rng.nextRange(1, 2);
  const baseAngle = rng.nextInt(256);
  for (let k = 0; k < extraLobes; k++) {
    const ang = baseAngle + k * 96 + rng.nextRange(-24, 24) & 255;
    const offDist = baseRadius * rng.nextRange(45, 70) / 100 | 0;
    const lx = cx + mulQ16(cosQ16(ang), offDist);
    const ly = cy + mulQ16(sinQ16(ang), offDist);
    const lr = Math.max(8, baseRadius * rng.nextRange(55, 76) / 100 | 0);
    lobes.push({
      x: Math.max(20, Math.min(N - 21, lx)),
      y: Math.max(20, Math.min(N - 21, ly)),
      r: lr,
      sx: rng.nextRange(13, 19),
      sy: rng.nextRange(13, 19)
    });
  }
  let count = 0;
  for (let li = 0; li < lobes.length; li++) {
    const lb = lobes[li];
    const maxR = lb.r + 14;
    const y0 = Math.max(16, lb.y - maxR);
    const y1 = Math.min(N - 17, lb.y + maxR);
    const x0 = Math.max(16, lb.x - maxR);
    const x1 = Math.min(N - 17, lb.x + maxR);
    const lSeed = lakeSeed ^ Math.imul(li + 1, 4577779) | 0;
    for (let y = y0; y <= y1; y++) {
      const dy = y - lb.y;
      const sdy = dy * lb.sy >> 4;
      const row = y * N;
      for (let x = x0; x <= x1; x++) {
        const t = row + x;
        if (forbidMask[t] || water[t] !== WATER_NONE) continue;
        const dx = x - lb.x;
        const sdx = dx * lb.sx >> 4;
        const dist = ihypot(sdx, sdy);
        const n1 = valueNoise2D(lSeed, x, y, 4);
        const n2 = valueNoise2D(lSeed ^ 377761 | 0, x, y, 3);
        const rMod = lb.r + ((n1 - 32768) * 8 >> 16) + ((n2 - 32768) * 3 >> 16);
        if (dist <= rMod) {
          water[t] = WATER_LAKE;
          count++;
        }
      }
    }
  }
  return count;
}
function packTerrain(slotData, slotMeta, params) {
  const N = params.N ?? 256;
  const V = N + 1;
  const hLen = V * V;
  const sLen = N * N;
  const navLen = sLen >> 3;
  const edgeLen = 128;
  const headerLen = 32;
  const totalLen = headerLen + hLen + sLen + navLen + edgeLen;
  const buf = Buffer.allocUnsafe(totalLen);
  buf.write("CTLN", 0, 4, "ascii");
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(N, 6);
  buf.writeUInt8(params.heightLevels, 8);
  buf.writeUInt8(params.slopeRun, 9);
  buf.writeUInt8(params.riverWidth, 10);
  buf.writeUInt8(CLIMATE_CODE[slotMeta.climate] ?? 1, 11);
  buf.writeUInt32LE(slotData.seed >>> 0, 12);
  buf.writeUInt32LE(slotData.salt >>> 0, 16);
  buf.writeUInt16LE(slotData.terrainScore & 65535, 20);
  buf.writeUInt16LE(slotData.mineralArea & 65535, 22);
  const flags = (slotMeta.coastal ? 1 : 0) | (slotMeta.gateway ? 2 : 0) | (slotMeta.confluence ? 4 : 0) | (slotMeta.inland ? 8 : 0);
  buf.writeUInt8(flags, 24);
  buf.fill(0, 25, 32);
  let off = headerLen;
  buf.set(slotData.h, off);
  off += hLen;
  buf.set(slotData.surface, off);
  off += sLen;
  buf.fill(0, off, off + navLen);
  const nav = slotData.navigable;
  for (let i = 0; i < sLen; i++) {
    if (nav[i]) buf[off + (i >> 3)] |= 1 << (i & 7);
  }
  off += navLen;
  buf.set(slotData.edgeBuildable, off);
  return buf;
}
function generateSlotOnce(country, slot, params, attempt, profileStages) {
  const N = params.N;
  const V = N + 1;
  const NN = N * N;
  const maxLevel = params.heightLevels - 1;
  const slopeRun = params.slopeRun;
  const riverWidth = params.riverWidth;
  const PAD = slopeRun + 2;
  const thresholds = heightThresholds(params.heightLevels);
  const salt = (slot.id * 2654435761 ^ attempt * 2246822507 ^ 1597463007) >>> 0;
  const slotSeed = (country.seed ^ salt) >>> 0;
  const rng = createRng(slotSeed);
  const originX = slot.gx * N;
  const originY = slot.gy * N;
  const wk = ensureWork(N);
  const {
    pins,
    lower,
    upper,
    h,
    water,
    navigable,
    forest,
    mineral,
    surface,
    protectedMask,
    bridgeZoneMask,
    riverDist,
    bfsQueue
  } = wk;
  const { blocked64, cost64, dist64, parent64, heap64 } = wk;
  pins.fill(-1);
  water.fill(0);
  navigable.fill(0);
  forest.fill(0);
  mineral.fill(0);
  surface.fill(0);
  protectedMask.fill(0);
  bridgeZoneMask.fill(0);
  const stageMark = profileStages ? () => import_node_perf_hooks.performance.now() : null;
  let t0 = stageMark ? stageMark() : 0;
  const coastProfiles = {
    N: computeCoastProfile(country, slot, "N", N),
    E: computeCoastProfile(country, slot, "E", N),
    S: computeCoastProfile(country, slot, "S", N),
    W: computeCoastProfile(country, slot, "W", N)
  };
  const edgeContracts = {
    N: computeEdgeContract(country, slot, "N", params, coastProfiles),
    E: computeEdgeContract(country, slot, "E", params, coastProfiles),
    S: computeEdgeContract(country, slot, "S", params, coastProfiles),
    W: computeEdgeContract(country, slot, "W", params, coastProfiles)
  };
  for (let i = 0; i < V; i++) {
    pins[i] = edgeContracts.N.edgeH[i];
    pins[N * V + i] = edgeContracts.S.edgeH[i];
    pins[i * V] = edgeContracts.W.edgeH[i];
    pins[i * V + N] = edgeContracts.E.edgeH[i];
  }
  const cNW = edgeContracts.N.edgeH[0];
  const cNE = edgeContracts.N.edgeH[N];
  const cSW = edgeContracts.S.edgeH[0];
  const cSE = edgeContracts.S.edgeH[N];
  for (let dy = 0; dy <= PAD; dy++) {
    for (let dx = 0; dx <= PAD; dx++) {
      pins[dy * V + dx] = cNW;
      pins[dy * V + (N - dx)] = cNE;
      pins[(N - dy) * V + dx] = cSW;
      pins[(N - dy) * V + (N - dx)] = cSE;
    }
  }
  const edgeBuildable = new Uint8Array(128);
  const setEdgeBit = (sideIdx, i) => {
    const bitIdx = sideIdx * 256 + i;
    edgeBuildable[bitIdx >> 3] |= 1 << (bitIdx & 7);
  };
  for (let si = 0; si < 4; si++) {
    const side = DIRS[si];
    const e = slot.edges[side];
    if (e.neighborId < 0) continue;
    const { edgeH, buildableFlags } = edgeContracts[side];
    for (let i = 0; i < N; i++) {
      if (!buildableFlags[i]) continue;
      setEdgeBit(si, i);
      const eh = edgeH[i];
      if (side === "N") {
        pins[V + i] = eh;
        pins[V + i + 1] = eh;
      } else if (side === "S") {
        pins[(N - 1) * V + i] = eh;
        pins[(N - 1) * V + i + 1] = eh;
      } else if (side === "W") {
        pins[i * V + 1] = eh;
        pins[(i + 1) * V + 1] = eh;
      } else {
        pins[i * V + (N - 1)] = eh;
        pins[(i + 1) * V + (N - 1)] = eh;
      }
      for (let d = 0; d < 8; d++) {
        const tx = side === "N" || side === "S" ? i : side === "W" ? d : N - 1 - d;
        const ty = side === "W" || side === "E" ? i : side === "N" ? d : N - 1 - d;
        protectedMask[ty * N + tx] = 1;
      }
    }
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.boundary += t1 - t0;
    t0 = t1;
  }
  if (slot.coastal) {
    for (const side of DIRS) {
      if (slot.edges[side].type !== "coast") continue;
      const prof = coastProfiles[side];
      for (let i = 0; i < N; i++) {
        const depth = prof[i];
        for (let d = 0; d < depth; d++) {
          const x = side === "N" || side === "S" ? i : side === "W" ? d : N - 1 - d;
          const y = side === "W" || side === "E" ? i : side === "N" ? d : N - 1 - d;
          water[y * N + x] = WATER_SEA;
        }
      }
    }
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.coast += t1 - t0;
    t0 = t1;
  }
  blocked64.fill(0);
  const mtnMargin = maxLevel * slopeRun + 6;
  const mtnCells = (mtnMargin >> 2) + 2;
  for (let cy = 0; cy < 64; cy++) {
    for (let cx = 0; cx < 64; cx++) {
      const idx = cy << 6 | cx;
      if (cx < 3 || cx > 60 || cy < 3 || cy > 60) {
        blocked64[idx] = 1;
      }
      if (slot.edges.N.type === "mountain" && cy < mtnCells) blocked64[idx] = 1;
      if (slot.edges.S.type === "mountain" && cy >= 64 - mtnCells) blocked64[idx] = 1;
      if (slot.edges.W.type === "mountain" && cx < mtnCells) blocked64[idx] = 1;
      if (slot.edges.E.type === "mountain" && cx >= 64 - mtnCells) blocked64[idx] = 1;
      const tx = cx * 4 + 2;
      const ty = cy * 4 + 2;
      if (water[ty * N + tx] === WATER_SEA || protectedMask[ty * N + tx]) {
        blocked64[idx] = 1;
      }
      const mn = valueNoise2D(slotSeed ^ 4922771 | 0, originX + tx, originY + ty, 5);
      const elevBias = valueNoise2D(country.seed ^ 5070447 | 0, originX + tx, originY + ty, 7);
      const centerDist = ihypot(cx - 32, cy - 32);
      cost64[idx] = (mn * 20 >>> 16) + (elevBias * 14 >>> 16) + (centerDist > 26 ? (centerDist - 26) * 2 : 0);
    }
  }
  const blockedBase = blocked64.slice();
  for (let cy = 2; cy < 62; cy++) {
    for (let cx = 2; cx < 62; cx++) {
      const tx = cx * 4 + 2;
      const ty = cy * 4 + 2;
      const isSea = water[ty * N + tx] === WATER_SEA;
      const isProt = protectedMask[ty * N + tx] === 1;
      if (isSea || isProt) {
        const rad = isSea ? 3 : 2;
        for (let dy = -rad; dy <= rad; dy++) {
          for (let dx = -rad; dx <= rad; dx++) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx >= 0 && nx < 64 && ny >= 0 && ny < 64) blockedBase[ny << 6 | nx] = 1;
          }
        }
      }
    }
  }
  blocked64.set(blockedBase);
  const entries = [];
  for (const side of DIRS) {
    const off = slot.edges[side].riverOffset;
    if (off >= 0) {
      const stubInfo = buildEntryStub(side, off, riverWidth, N);
      entries.push(stubInfo);
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = stubInfo.cx + dx;
          const ny = stubInfo.cy + dy;
          if (nx >= 1 && nx < 63 && ny >= 1 && ny < 63) blocked64[ny << 6 | nx] = 0;
        }
      }
    }
  }
  const waterForbidden = new Uint8Array(NN);
  for (let t = 0; t < NN; t++) {
    if (water[t] === WATER_SEA || protectedMask[t]) waterForbidden[t] = 1;
  }
  if (slot.coastal) {
    computeChebyshevDist((t) => water[t] === WATER_SEA, N, riverDist, bfsQueue, 16);
    for (let t = 0; t < NN; t++) {
      if (riverDist[t] <= 8) waterForbidden[t] = 1;
    }
  }
  const pickRoomyCoarsePoint = (refX, refY, minDist, maxDist) => {
    let bestX = 32;
    let bestY = 32;
    let bestScore = -999999;
    for (let cy = 11; cy <= 52; cy += 2) {
      for (let cx = 11; cx <= 52; cx += 2) {
        if (blocked64[cy << 6 | cx]) continue;
        const d = ihypot(cx - refX, cy - refY);
        if (d < minDist || d > maxDist) continue;
        let clear = 0;
        for (let dy = -4; dy <= 4; dy += 2) {
          for (let dx = -4; dx <= 4; dx += 2) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx >= 3 && nx < 61 && ny >= 3 && ny < 61 && !blocked64[ny << 6 | nx]) clear++;
          }
        }
        const edgeDist = Math.min(cx, 63 - cx, cy, 63 - cy);
        const jitter = hash2D(slotSeed ^ 7803306, cx, cy) & 63;
        const score = clear * 4 + edgeDist + jitter;
        if (score > bestScore) {
          bestScore = score;
          bestX = cx;
          bestY = cy;
        }
      }
    }
    return [bestX, bestY];
  };
  const routeBent = (startEntry, endEntry, targetCx, targetCy, avoidField) => {
    const ax = startEntry.cx;
    const ay = startEntry.cy;
    const bx = endEntry ? endEntry.cx : targetCx;
    const by = endEntry ? endEntry.cy : targetCy;
    const chordLen = ihypot(bx - ax, by - ay) || 1;
    const nx = -(by - ay) * 256 / chordLen | 0;
    const ny = (bx - ax) * 256 / chordLen | 0;
    let bestRes = null;
    let bestBad = 999999;
    const consider = (coarsePath) => {
      if (!coarsePath || coarsePath.length < 2) return;
      const up = upsampleAndSmooth(coarsePath, startEntry.stub, endEntry ? endEntry.stub : null, rng, N, waterForbidden);
      const bad = quickLineBadness(up.tilePts);
      if (bad < bestBad) {
        bestBad = bad;
        bestRes = { coarsePath, ...up };
      }
    };
    for (let tries = 0; tries < 4 && bestBad > 0; tries++) {
      const sign = (tries & 1) === 0 ? 1 : -1;
      const swing = rng.nextRange(6, 13) * sign;
      const along = 35 + rng.nextInt(31);
      const wx = Math.max(6, Math.min(57, ax + (bx - ax) * along / 100 + (nx * swing >> 8) | 0));
      const wy = Math.max(6, Math.min(57, ay + (by - ay) * along / 100 + (ny * swing >> 8) | 0));
      if (blocked64[wy << 6 | wx]) continue;
      const p1 = routeCoarse64(ax, ay, wx, wy, blocked64, cost64, dist64, parent64, heap64, avoidField);
      if (!p1) continue;
      const tempAvoid = avoidField ? avoidField.slice() : new Int32Array(64 * 64);
      for (let i = 0; i < p1.length; i++) {
        const px = p1[i][0];
        const py = p1[i][1];
        if (ihypot(px - wx, py - wy) <= 5) continue;
        for (let dy = -4; dy <= 4; dy++) {
          for (let dx = -4; dx <= 4; dx++) {
            const xx = px + dx;
            const yy = py + dy;
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) tempAvoid[yy << 6 | xx] += 400;
          }
        }
      }
      const p2 = routeCoarse64(wx, wy, bx, by, blocked64, cost64, dist64, parent64, heap64, tempAvoid);
      if (p2) consider(p1.concat(p2.slice(1)));
    }
    if (!bestRes || bestBad >= 150) {
      const direct = routeCoarse64(ax, ay, bx, by, blocked64, cost64, dist64, parent64, heap64, avoidField);
      if (direct) consider(direct);
    }
    return bestRes;
  };
  const riverLinesQ4 = [];
  const riverLinesTile = [];
  const junctionCenters = [];
  let sourceLakeTip = null;
  let seaMouthConnect = false;
  if (entries.length === 1) {
    const e0 = entries[0];
    if (slot.seaMouthSide && slot.seaMouthSide !== e0.side && slot.edges[slot.seaMouthSide].type === "coast") {
      const mSide = slot.seaMouthSide;
      const mOff = slot.seaMouthOffset;
      const coastD = coastProfiles[mSide][Math.max(0, Math.min(N - 1, mOff))];
      if (coastD >= 14) {
        const mx = mSide === "N" || mSide === "S" ? mOff : mSide === "W" ? Math.max(4, coastD - 2) : Math.min(N - 5, N - 1 - coastD + 2);
        const my = mSide === "W" || mSide === "E" ? mOff : mSide === "N" ? Math.max(4, coastD - 2) : Math.min(N - 5, N - 1 - coastD + 2);
        const mcx = Math.max(2, Math.min(61, mx >> 2));
        const mcy = Math.max(2, Math.min(61, my >> 2));
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const nx = mcx + dx;
            const ny = mcy + dy;
            if (nx >= 1 && nx < 63 && ny >= 1 && ny < 63) blocked64[ny << 6 | nx] = 0;
          }
        }
        const routed = routeBent(e0, null, mcx, mcy, null);
        if (routed) {
          riverLinesQ4.push(routed.q4Pts);
          riverLinesTile.push(routed.tilePts);
          seaMouthConnect = true;
        }
      }
    }
    if (!seaMouthConnect) {
      const [tx, ty] = pickRoomyCoarsePoint(e0.cx, e0.cy, 24, 35);
      const routed = routeBent(e0, null, tx, ty, null);
      if (routed) {
        riverLinesQ4.push(routed.q4Pts);
        riverLinesTile.push(routed.tilePts);
        const last = routed.tilePts[routed.tilePts.length - 1];
        const prev = routed.tilePts[Math.max(0, routed.tilePts.length - 8)];
        sourceLakeTip = { x: last[0], y: last[1], dx: last[0] - prev[0], dy: last[1] - prev[1] };
      }
    }
  } else if (entries.length === 2) {
    const routed = routeBent(entries[0], entries[1], 0, 0, null);
    if (routed) {
      riverLinesQ4.push(routed.q4Pts);
      riverLinesTile.push(routed.tilePts);
    }
  } else if (entries.length >= 3) {
    const oppPair = (a, b) => a === "N" && b === "S" || a === "S" && b === "N" || a === "W" && b === "E" || a === "E" && b === "W";
    outerPair: for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        if (oppPair(entries[i].side, entries[j].side)) {
          const a = entries[i];
          const b = entries[j];
          const rest = entries.filter((_, idx) => idx !== i && idx !== j);
          entries.length = 0;
          entries.push(a, b, ...rest);
          break outerPair;
        }
      }
    }
    const [hx, hy] = pickRoomyCoarsePoint(32, 32, 0, 14);
    const hubQ4 = [(hx * 4 + 2) * 16, (hy * 4 + 2) * 16];
    const pA = routeCoarse64(entries[0].cx, entries[0].cy, hx, hy, blocked64, cost64, dist64, parent64, heap64, null);
    const avoidA = new Int32Array(64 * 64);
    if (pA) {
      for (let i = 0; i < pA.length; i++) {
        const px = pA[i][0];
        const py = pA[i][1];
        if (ihypot(px - hx, py - hy) <= 5) continue;
        for (let dy = -5; dy <= 5; dy++) {
          for (let dx = -5; dx <= 5; dx++) {
            const xx = px + dx;
            const yy = py + dy;
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) avoidA[yy << 6 | xx] += 500;
          }
        }
      }
    }
    const pB = routeCoarse64(hx, hy, entries[1].cx, entries[1].cy, blocked64, cost64, dist64, parent64, heap64, avoidA);
    if (pA && pB) {
      const mainCoarse = pA.concat(pB.slice(1));
      const mainUp = upsampleAndSmooth(mainCoarse, entries[0].stub, entries[1].stub, rng, N, waterForbidden);
      riverLinesQ4.push(mainUp.q4Pts);
      riverLinesTile.push(mainUp.tilePts);
      let bestJoinIdx = mainUp.q4Pts.length >> 1;
      let bestJoinScore = 1073741823;
      const iMin = Math.min(mainUp.q4Pts.length - 1, Math.max(24, mainUp.q4Pts.length * 2 / 10 | 0));
      const iMax = Math.max(iMin + 1, mainUp.q4Pts.length * 8 / 10 | 0);
      for (let i = iMin; i < iMax; i++) {
        const pt = mainUp.q4Pts[i];
        const px = pt[0] >> 4;
        const py = pt[1] >> 4;
        if (px < 36 || px >= N - 36 || py < 36 || py >= N - 36) continue;
        const pPrev = mainUp.q4Pts[Math.max(0, i - 8)];
        const pNext = mainUp.q4Pts[Math.min(mainUp.q4Pts.length - 1, i + 8)];
        const tx = Math.abs(pNext[0] - pPrev[0]);
        const ty = Math.abs(pNext[1] - pPrev[1]);
        const minor = tx < ty ? tx : ty;
        const major = tx > ty ? tx : ty;
        const diagPenalty = major > 0 ? minor * 1e3 / major | 0 : 1e3;
        const dHub = ihypot(pt[0] - hubQ4[0], pt[1] - hubQ4[1]) >> 4;
        const score = diagPenalty * 2 + dHub * 4;
        if (score < bestJoinScore) {
          bestJoinScore = score;
          bestJoinIdx = i;
        }
      }
      const joinPt = mainUp.q4Pts[bestJoinIdx];
      junctionCenters.push([joinPt[0] >> 4, joinPt[1] >> 4]);
      const jpPrev = mainUp.q4Pts[Math.max(0, bestJoinIdx - 8)];
      const jpNext = mainUp.q4Pts[Math.min(mainUp.q4Pts.length - 1, bestJoinIdx + 8)];
      const mTx = jpNext[0] - jpPrev[0];
      const mTy = jpNext[1] - jpPrev[1];
      const mainIsHoriz = Math.abs(mTx) >= Math.abs(mTy);
      const branchAvoid = new Int32Array(64 * 64);
      const markAvoid = (pts, exemptX, exemptY) => {
        for (let i = 0; i < pts.length; i += 2) {
          const cx = pts[i][0] >> 6;
          const cy = pts[i][1] >> 6;
          if (ihypot(cx - exemptX, cy - exemptY) <= 4) continue;
          for (let dy = -5; dy <= 5; dy++) {
            for (let dx = -5; dx <= 5; dx++) {
              const xx = cx + dx;
              const yy = cy + dy;
              if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) branchAvoid[yy << 6 | xx] += 650;
            }
          }
        }
      };
      const baseJoinCx = Math.max(4, Math.min(59, joinPt[0] >> 6));
      const baseJoinCy = Math.max(4, Math.min(59, joinPt[1] >> 6));
      markAvoid(mainUp.q4Pts, baseJoinCx, baseJoinCy);
      for (let k = 2; k < entries.length; k++) {
        const ent = entries[k];
        let nDx = 0;
        let nDy = 0;
        if (mainIsHoriz) nDy = ent.stub[0][1] >= joinPt[1] ? 1 : -1;
        else nDx = ent.stub[0][0] >= joinPt[0] ? 1 : -1;
        const joinStub = [];
        for (let d = 0; d <= 16; d += 2) {
          const jx = Math.max(16 * 8, Math.min(16 * (N - 8), joinPt[0] + nDx * d * 16));
          const jy = Math.max(16 * 8, Math.min(16 * (N - 8), joinPt[1] + nDy * d * 16));
          joinStub.push([jx, jy]);
        }
        const tipJ = joinStub[joinStub.length - 1];
        const tipCx = Math.max(3, Math.min(60, tipJ[0] >> 6));
        const tipCy = Math.max(3, Math.min(60, tipJ[1] >> 6));
        const localAvoid = branchAvoid.slice();
        for (let dy = -4; dy <= 4; dy++) {
          for (let dx = -4; dx <= 4; dx++) {
            const xx = tipCx + dx;
            const yy = tipCy + dy;
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) localAvoid[yy << 6 | xx] = 0;
          }
        }
        const pb = routeCoarse64(
          ent.cx,
          ent.cy,
          tipCx,
          tipCy,
          blocked64,
          cost64,
          dist64,
          parent64,
          heap64,
          localAvoid
        );
        if (pb) {
          const bUp = upsampleAndSmooth(pb, ent.stub, joinStub, rng, N, waterForbidden);
          riverLinesQ4.push(bUp.q4Pts);
          riverLinesTile.push(bUp.tilePts);
          markAvoid(bUp.q4Pts, baseJoinCx, baseJoinCy);
        }
      }
    }
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.riverRoute += t1 - t0;
    t0 = t1;
  }
  for (let i = 0; i < riverLinesQ4.length; i++) {
    rasterizeRiver(riverLinesQ4[i], water, navigable, riverWidth, N, true);
  }
  for (let i = 0; i < entries.length; i++) {
    stampExactEntryStub(entries[i].side, entries[i].offset, riverWidth, water, navigable, N);
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.riverCarve += t1 - t0;
    t0 = t1;
  }
  computeChebyshevDist((t) => water[t] === WATER_RIVER || water[t] === WATER_SEA, N, riverDist, bfsQueue, 72);
  let lakeTilesCount = 0;
  if (sourceLakeTip) {
    const dirLen = ihypot(sourceLakeTip.dx, sourceLakeTip.dy) || 1;
    const isHotInland2 = slot.climate === "hot" && !slot.coastal;
    const baseR = isHotInland2 ? rng.nextRange(22, 27) : rng.nextRange(13, 17);
    const lx = Math.max(
      baseR + 10,
      Math.min(N - baseR - 11, sourceLakeTip.x + (sourceLakeTip.dx * (baseR + 2) / dirLen | 0))
    );
    const ly = Math.max(
      baseR + 10,
      Math.min(N - baseR - 11, sourceLakeTip.y + (sourceLakeTip.dy * (baseR + 2) / dirLen | 0))
    );
    const srcForbid = protectedMask.slice();
    const mtnPad = maxLevel * slopeRun + 8;
    for (let y = 0; y < N; y++) {
      const r = y * N;
      const badY = y < 14 || y >= N - 14 || slot.edges.N.type === "mountain" && y < mtnPad || slot.edges.S.type === "mountain" && y >= N - mtnPad;
      for (let x = 0; x < N; x++) {
        if (badY || x < 14 || x >= N - 14 || slot.edges.W.type === "mountain" && x < mtnPad || slot.edges.E.type === "mountain" && x >= N - mtnPad || water[r + x] === WATER_SEA) {
          srcForbid[r + x] = 1;
        }
      }
    }
    if (riverLinesTile.length > 0) {
      const pts = riverLinesTile[0];
      const keepEnd = Math.max(0, pts.length - 6);
      const halfPad = (riverWidth >> 1) + 6;
      for (let i = 0; i < keepEnd; i++) {
        const rx = pts[i][0];
        const ry = pts[i][1];
        for (let dy = -halfPad; dy <= halfPad; dy++) {
          const yy = ry + dy;
          if (yy < 0 || yy >= N) continue;
          const r = yy * N;
          for (let dx = -halfPad; dx <= halfPad; dx++) {
            const xx = rx + dx;
            if (xx >= 0 && xx < N) srcForbid[r + xx] = 1;
          }
        }
      }
    }
    lakeTilesCount += carveMultiLobeLake(lx, ly, baseR, slotSeed ^ 334634 | 0, rng, water, srcForbid, N);
  }
  const isHotInland = slot.climate === "hot" && !slot.coastal;
  const needLake = slot.climate === "temperate" && lakeTilesCount < 650 || isHotInland && lakeTilesCount < 1350 || slot.climate === "cold" && lakeTilesCount === 0 && rng.nextInt(100) < 30;
  if (needLake) {
    const targetR = isHotInland ? rng.nextRange(22, 28) : rng.nextRange(15, 20);
    const minRiverClear = targetR + 12;
    const borderClear = Math.max(targetR + 14, maxLevel * slopeRun + targetR + 8);
    let bestX = -1;
    let bestY = -1;
    let bestScore = -999999;
    for (let y = borderClear; y <= N - borderClear; y += 8) {
      const row = y * N;
      const gy = originY + y;
      for (let x = borderClear; x <= N - borderClear; x += 8) {
        const d = riverDist[row + x];
        if (d < minRiverClear || water[row + x] !== WATER_NONE) continue;
        const valley = 65535 - valueNoise2D(country.seed ^ 5070447 | 0, originX + x, gy, 7) >> 8;
        const jitter = hash2D(slotSeed ^ 2737319, x, y) & 511;
        const score = valley + jitter;
        if (score > bestScore) {
          bestScore = score;
          bestX = x;
          bestY = y;
        }
      }
    }
    if (bestX < 0) {
      const fallbackClear = Math.max(24, targetR + 8);
      for (let y = fallbackClear; y <= N - fallbackClear; y += 6) {
        const row = y * N;
        for (let x = fallbackClear; x <= N - fallbackClear; x += 6) {
          const d = riverDist[row + x];
          if (d < 18 || water[row + x] !== WATER_NONE) continue;
          const score = Math.min(d, 40) * 4 + (hash2D(slotSeed ^ 399915, x, y) & 255);
          if (score > bestScore) {
            bestScore = score;
            bestX = x;
            bestY = y;
          }
        }
      }
    }
    if (bestX >= 0) {
      const lakeForbid = protectedMask.slice();
      const mtnPad = maxLevel * slopeRun + 8;
      for (let y = 0; y < N; y++) {
        const r = y * N;
        const badY = y < 14 || y >= N - 14 || slot.edges.N.type === "mountain" && y < mtnPad || slot.edges.S.type === "mountain" && y >= N - mtnPad;
        for (let x = 0; x < N; x++) {
          const t = r + x;
          if (badY || x < 14 || x >= N - 14 || slot.edges.W.type === "mountain" && x < mtnPad || slot.edges.E.type === "mountain" && x >= N - mtnPad || riverDist[t] <= 9) {
            lakeForbid[t] = 1;
          }
        }
      }
      lakeTilesCount += carveMultiLobeLake(bestX, bestY, targetR, slotSeed ^ 558017 | 0, rng, water, lakeForbid, N);
    }
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.lakes += t1 - t0;
    t0 = t1;
  }
  for (let y = 0; y < N; y++) {
    const r = y * N;
    const vr = y * V;
    for (let x = 0; x < N; x++) {
      if (water[r + x] !== WATER_NONE) {
        pins[vr + x] = 0;
        pins[vr + x + 1] = 0;
        pins[vr + V + x] = 0;
        pins[vr + V + x + 1] = 0;
      }
    }
  }
  const bridgePad = (riverWidth >> 1) + 3;
  for (let li = 0; li < riverLinesTile.length; li++) {
    const pts = riverLinesTile[li];
    const phaseOff = rng.nextInt(14);
    let idx = 0;
    let isFlatStretch = true;
    while (idx < pts.length) {
      const segLen = isFlatStretch ? rng.nextRange(8, 12) : rng.nextRange(14, Math.min(23, Math.max(15, params.maxBridgeInterval - 9)));
      const end = Math.min(pts.length, idx + segLen);
      if (isFlatStretch || idx < phaseOff) {
        for (let k = idx; k < end; k++) {
          const px = pts[k][0];
          const py = pts[k][1];
          for (let dy = -bridgePad; dy <= bridgePad; dy++) {
            const yy = py + dy;
            if (yy < 2 || yy >= N - 2) continue;
            const r = yy * N;
            for (let dx = -bridgePad; dx <= bridgePad; dx++) {
              const xx = px + dx;
              if (xx >= 2 && xx < N - 2) bridgeZoneMask[r + xx] = 1;
            }
          }
        }
      }
      idx = end;
      isFlatStretch = !isFlatStretch;
    }
  }
  for (const [jx, jy] of junctionCenters) {
    const jRad = bridgePad + 3;
    for (let dy = -jRad; dy <= jRad; dy++) {
      const yy = jy + dy;
      if (yy < 2 || yy >= N - 2) continue;
      const r = yy * N;
      for (let dx = -jRad; dx <= jRad; dx++) {
        const xx = jx + dx;
        if (xx >= 2 && xx < N - 2) bridgeZoneMask[r + xx] = 1;
      }
    }
  }
  computeChebyshevDist((t) => water[t] !== WATER_NONE, N, riverDist, bfsQueue, 40);
  const mtnSafe = maxLevel * slopeRun + 4;
  const safeFromMtn = (x, y) => {
    if (slot.edges.N.type === "mountain" && y < mtnSafe) return false;
    if (slot.edges.S.type === "mountain" && y > N - mtnSafe) return false;
    if (slot.edges.W.type === "mountain" && x < mtnSafe) return false;
    if (slot.edges.E.type === "mountain" && x > N - mtnSafe) return false;
    return true;
  };
  computeBounds(pins, V, maxLevel, slopeRun, lower, upper);
  const wideWaterMask = new Uint8Array(NN);
  for (let t = 0; t < NN; t++) {
    if (water[t] === WATER_LAKE || water[t] === WATER_SEA) wideWaterMask[t] = 1;
  }
  const wideDist = new Uint16Array(NN);
  if (lakeTilesCount > 0 || slot.coastal) {
    computeChebyshevDist((t) => wideWaterMask[t] === 1, N, wideDist, bfsQueue, 16);
  } else {
    wideDist.fill(65e3);
  }
  let riverMeadowX = -1;
  let riverMeadowY = -1;
  if (riverLinesTile.length > 0) {
    const pts = riverLinesTile[0];
    const startIdx = Math.max(14, pts.length >> 2);
    const endIdx = Math.min(pts.length - 14, pts.length * 3 >> 2);
    for (let idx = startIdx; idx < endIdx; idx += 3) {
      const px = pts[idx][0];
      const py = pts[idx][1];
      if (px >= 28 && px < N - 28 && py >= 28 && py < N - 28 && safeFromMtn(px, py)) {
        riverMeadowX = px;
        riverMeadowY = py;
        break;
      }
    }
  }
  for (let y = 2; y < N - 2; y++) {
    const row = y * N;
    const vRow = y * V;
    for (let x = 2; x < N - 2; x++) {
      if (!safeFromMtn(x, y)) continue;
      const t = row + x;
      if (water[t] !== WATER_NONE) continue;
      let wantFlatZero = bridgeZoneMask[t] === 1 && riverDist[t] <= 2;
      if (!wantFlatZero && wideDist[t] <= 8) {
        const wn = valueNoise2D(slotSeed ^ 204586 | 0, x, y, 4);
        const wLim = wn > 18e3 ? 7 : 3;
        if (wideDist[t] <= wLim) wantFlatZero = true;
      }
      if (!wantFlatZero && riverMeadowX >= 0) {
        const mdx = x - riverMeadowX;
        const mdy = y - riverMeadowY;
        if (mdx >= -16 && mdx <= 16 && mdy >= -16 && mdy <= 16) {
          const md = ihypot(mdx, mdy);
          const mn = valueNoise2D(slotSeed ^ 597580 | 0, x, y, 3);
          const mLim = 13 + ((mn - 32768) * 4 >> 16);
          if (md <= mLim) wantFlatZero = true;
        }
      }
      if (!wantFlatZero) continue;
      const v0 = vRow + x;
      const v1 = v0 + 1;
      const v2 = v0 + V;
      const v3 = v2 + 1;
      if (pins[v0] <= 0 && pins[v1] <= 0 && pins[v2] <= 0 && pins[v3] <= 0 && lower[v0] === 0 && lower[v1] === 0 && lower[v2] === 0 && lower[v3] === 0) {
        let nearHighPin = false;
        const margin = slopeRun + 1;
        for (let dy = -margin; dy <= margin && !nearHighPin; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= V) continue;
          const pr = yy * V;
          for (let dx = -margin; dx <= margin; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= V) continue;
            if (pins[pr + xx] >= 2) {
              nearHighPin = true;
              break;
            }
          }
        }
        if (!nearHighPin) {
          pins[v0] = 0;
          pins[v1] = 0;
          pins[v2] = 0;
          pins[v3] = 0;
        }
      }
    }
  }
  let coldPeakX = -1;
  let coldPeakY = -1;
  if (slot.climate === "cold") {
    let bestScore = -999999;
    const padEdge = Math.max(28, maxLevel * slopeRun + 14);
    for (let y = padEdge; y <= N - padEdge; y += 8) {
      const r = y * N;
      const gy = originY + y;
      for (let x = padEdge; x <= N - padEdge; x += 8) {
        const d = riverDist[r + x];
        if (d < maxLevel * slopeRun + 14) continue;
        const highN = valueNoise2D(country.seed ^ 5070447 | 0, originX + x, gy, 7) >> 8;
        const jitter = hash2D(slotSeed ^ 7281187, x, y) & 255;
        const score = highN + jitter;
        if (score > bestScore) {
          bestScore = score;
          coldPeakX = x;
          coldPeakY = y;
        }
      }
    }
  }
  computeBounds(pins, V, maxLevel, slopeRun, lower, upper);
  let hillAmpQ8 = 420;
  let hillBias = 0;
  if (slot.gateway) {
    hillAmpQ8 = 540;
    hillBias = 3400;
  } else if (slot.coastal) {
    hillAmpQ8 = 340;
    hillBias = -1400;
  } else if (slot.confluence) {
    hillAmpQ8 = 390;
    hillBias = -800;
  } else {
    hillAmpQ8 = 350;
    hillBias = -2400;
  }
  if (slot.climate === "cold") {
    hillAmpQ8 += 55;
    hillBias += 2800;
  } else if (slot.climate === "hot") {
    hillAmpQ8 -= 25;
  }
  for (let y = 0; y < V; y++) {
    const gy = originY + y;
    const vRow = y * V;
    for (let x = 0; x < V; x++) {
      const idx = vRow + x;
      const lo = lower[idx];
      const hi = upper[idx];
      if (lo >= hi) {
        h[idx] = lo;
        continue;
      }
      const gx = originX + x;
      let val = sampleGlobalRelief(country.seed, gx, gy, hillAmpQ8, hillBias);
      if (coldPeakX >= 0) {
        const dx = x - coldPeakX;
        const dy = y - coldPeakY;
        const stretchA = (slot.id & 1) === 0 ? 11 : 19;
        const stretchB = (slot.id & 1) === 0 ? 19 : 11;
        const d = ihypot(dx * stretchA >> 4, dy * stretchB >> 4);
        if (d < 50) {
          const ridgeN = valueNoise2D(slotSeed ^ 321442 | 0, gx, gy, 4);
          const dMod = d + ((ridgeN - 32768) * 16 >> 16);
          if (dMod < 38) {
            val += (38 - dMod) * 1350 | 0;
          }
        }
      }
      let lvl = quantizeHeight(val, thresholds);
      if (lvl < lo) lvl = lo;
      else if (lvl > hi) lvl = hi;
      h[idx] = lvl;
    }
  }
  propagate(h, V, 1, slopeRun);
  if (coldPeakX >= 0) {
    let peaks = 0;
    for (let y = Math.max(0, coldPeakY - 28); y <= Math.min(V - 1, coldPeakY + 28); y++) {
      const r = y * V;
      for (let x = Math.max(0, coldPeakX - 28); x <= Math.min(V - 1, coldPeakX + 28); x++) {
        if (h[r + x] >= maxLevel) peaks++;
      }
    }
    if (peaks < 36) {
      for (let dy = -9; dy <= 9; dy++) {
        for (let dx = -9; dx <= 9; dx++) {
          const x = coldPeakX + dx;
          const y = coldPeakY + dy;
          if (x <= 1 || x >= V - 2 || y <= 1 || y >= V - 2) continue;
          const idx = y * V + x;
          if (upper[idx] >= maxLevel && pins[idx] < 0) h[idx] = maxLevel;
        }
      }
      propagate(h, V, 1, slopeRun);
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 1; y < N - 1; y++) {
      const vr = y * V;
      for (let x = 1; x < N - 1; x++) {
        if (water[y * N + x] !== WATER_NONE) continue;
        if (tileShapeKind(h, V, x, y) !== SHAPE_SADDLE) continue;
        const corners = [vr + x, vr + x + 1, vr + V + x, vr + V + x + 1];
        let hiVal = 0;
        for (let c = 0; c < 4; c++) if (h[corners[c]] > hiVal) hiVal = h[corners[c]];
        for (let c = 0; c < 4; c++) {
          const ci = corners[c];
          if (h[ci] !== hiVal || pins[ci] >= 0 || hiVal - 1 < lower[ci]) continue;
          const cx = ci % V;
          const cy = ci / V | 0;
          if (cx === 0 || cx === N || cy === 0 || cy === N) continue;
          let ok = true;
          const nv = hiVal - 1;
          for (let dy = -slopeRun; dy <= slopeRun && ok; dy++) {
            const ny = cy + dy;
            if (ny < 0 || ny >= V) continue;
            const nr = ny * V;
            for (let dx = -slopeRun; dx <= slopeRun; dx++) {
              const nx = cx + dx;
              if (nx < 0 || nx >= V) continue;
              const diff = nv - h[nr + nx];
              if (diff > 1 || diff < -1) {
                ok = false;
                break;
              }
            }
          }
          if (ok) {
            h[ci] = nv;
            break;
          }
        }
      }
    }
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.heightAndPropagate += t1 - t0;
    t0 = t1;
  }
  const forestSeed = country.seed ^ 8162718 | 0;
  const forestThreshold = slot.climate === "cold" ? 35e3 : slot.climate === "temperate" ? 38e3 : 45500;
  for (let y = 0; y < N; y++) {
    const gy = originY + y;
    const r = y * N;
    for (let x = 0; x < N; x++) {
      const t = r + x;
      if (water[t] !== WATER_NONE) continue;
      const fn = fbm2D(forestSeed, originX + x, gy, 5, 2);
      if (fn >= forestThreshold) forest[t] = 1;
    }
  }
  const baseClusters = slot.inland ? rng.nextRange(9, 13) : slot.gateway ? rng.nextRange(5, 7) : rng.nextRange(4, 6);
  let mineralArea = 0;
  const mineralByType = new Uint16Array(7);
  for (let c = 0; c < baseClusters; c++) {
    const roll = rng.nextInt(100);
    const mType = roll < 24 ? MINERAL_STONE : roll < 46 ? MINERAL_COAL : roll < 66 ? MINERAL_IRON : roll < 82 ? MINERAL_COPPER : roll < 92 ? MINERAL_RARE : MINERAL_MIXED;
    let bestMx = -1;
    let bestMy = -1;
    let bestMScore = -1;
    for (let tries = 0; tries < 10; tries++) {
      const mx = rng.nextRange(14, N - 15);
      const my = rng.nextRange(14, N - 15);
      const t = my * N + mx;
      if (water[t] !== WATER_NONE || mineral[t] !== 0) continue;
      const elev = h[my * V + mx];
      const sc = elev * 10 + rng.nextInt(10);
      if (sc > bestMScore) {
        bestMScore = sc;
        bestMx = mx;
        bestMy = my;
      }
    }
    if (bestMx < 0) continue;
    const mRadius = rng.nextRange(5, 9);
    const mSeed = slotSeed ^ Math.imul(c + 1, 243487) | 0;
    const y0 = Math.max(4, bestMy - mRadius - 3);
    const y1 = Math.min(N - 5, bestMy + mRadius + 3);
    const x0 = Math.max(4, bestMx - mRadius - 3);
    const x1 = Math.min(N - 5, bestMx + mRadius + 3);
    for (let y = y0; y <= y1; y++) {
      const dy = y - bestMy;
      const r = y * N;
      for (let x = x0; x <= x1; x++) {
        const t = r + x;
        if (water[t] !== WATER_NONE || mineral[t] !== 0) continue;
        const dx = x - bestMx;
        const d = ihypot(dx, dy);
        const n = valueNoise2D(mSeed, x, y, 3);
        const lim = mRadius + ((n - 32768) * 3 >> 16);
        if (d <= lim) {
          mineral[t] = mType;
          forest[t] = 0;
          mineralArea++;
          mineralByType[mType]++;
        }
      }
    }
  }
  for (let t = 0; t < NN; t++) {
    const w = water[t];
    if (w !== WATER_NONE) surface[t] = w;
    else surface[t] = (forest[t] ? 4 : 0) | (mineral[t] & 7) << 3;
  }
  if (profileStages) {
    const t1 = stageMark();
    profileStages.forestAndMineral += t1 - t0;
    t0 = t1;
  }
  let flatCount = 0;
  let navCount = 0;
  for (let y = 0; y < N; y++) {
    const r = y * N;
    for (let x = 0; x < N; x++) {
      const t = r + x;
      if (navigable[t]) navCount++;
      if (water[t] !== WATER_NONE) continue;
      if (tileShapeKind(h, V, x, y) === SHAPE_FLAT) flatCount++;
    }
  }
  const flatScore = flatCount * 680 / NN | 0;
  const mineralScore = Math.min(140, mineralArea * 140 / 1800 | 0);
  const navScore = Math.min(100, navCount * 100 / 3600 | 0);
  const bonusScore = (slot.coastal ? 95 : 0) + (slot.gateway ? 65 : 0) + (slot.confluence ? 55 : 0);
  const terrainScore = Math.min(1e3, flatScore + mineralScore + navScore + bonusScore);
  const result = {
    slotId: slot.id,
    seed: country.seed,
    salt,
    attempt,
    N,
    h: h.slice(),
    surface: surface.slice(),
    navigable: navigable.slice(),
    edgeBuildable,
    riverLines: riverLinesTile,
    terrainScore,
    mineralArea,
    mineralByType: Array.from(mineralByType)
  };
  if (profileStages) {
    const t1 = stageMark();
    profileStages.edgeAndScore += t1 - t0;
  }
  return result;
}
function generateSlot(country, slot, userParams = {}, options = {}) {
  const params = {
    ...DEFAULT_PARAMS,
    ...userParams
  };
  if (userParams.maxBridgeSpan === void 0) {
    params.maxBridgeSpan = params.riverWidth + 2;
  }
  const profile = Boolean(options.profile);
  const stages = profile ? {
    boundary: 0,
    coast: 0,
    riverRoute: 0,
    riverCarve: 0,
    lakes: 0,
    heightAndPropagate: 0,
    forestAndMineral: 0,
    edgeAndScore: 0,
    verify: 0,
    pack: 0
  } : null;
  const tStart = import_node_perf_hooks.performance.now();
  let lastData = null;
  let lastReport = null;
  let totalVerifyMs = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const data = generateSlotOnce(country, slot, params, attempt, stages);
    const tv0 = import_node_perf_hooks.performance.now();
    const report = verifySlot(data, slot, params);
    const tv1 = import_node_perf_hooks.performance.now();
    totalVerifyMs += tv1 - tv0;
    if (stages) stages.verify += tv1 - tv0;
    lastData = data;
    lastReport = report;
    if (report.ok) break;
  }
  let packed = null;
  if (options.pack !== false) {
    const tp0 = import_node_perf_hooks.performance.now();
    packed = packTerrain(lastData, slot, params);
    const tp1 = import_node_perf_hooks.performance.now();
    if (stages) stages.pack += tp1 - tp0;
  }
  const totalMs = import_node_perf_hooks.performance.now() - tStart;
  const genOnlyMs = totalMs - totalVerifyMs - (stages ? stages.pack : 0);
  return {
    data: lastData,
    report: lastReport,
    packed,
    attempts: lastData.attempt,
    timings: {
      totalMs,
      genOnlyMs,
      verifyMs: totalVerifyMs,
      stages
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_PARAMS,
  createCountry,
  generateSlot
});
