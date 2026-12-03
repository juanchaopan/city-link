// 256×256 独立位置地形生成器（纯 32 位整数与 Q16 定点数，无浮点随机/三角函数）。
// 每个位置仅依据国家元数据和全局坐标独立生成，相邻位置边界 100% 严丝合缝。

import { performance } from 'node:perf_hooks';
import {
  ONE,
  computeBounds,
  cosQ16,
  createRng,
  fbm2D,
  hash2D,
  ihypot,
  IntMinHeap,
  mulQ16,
  propagate,
  propagate1D,
  sinQ16,
  valueNoise1D,
  valueNoise2D,
} from './fixed.mjs';
import { DIRS, cornerHeightAt } from './country.mjs';
import {
  SHAPE_FLAT,
  SHAPE_SADDLE,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
  tileShapeKind,
  verifySlot,
} from './verify.mjs';

export const MINERAL_NONE = 0;
export const MINERAL_STONE = 1;
export const MINERAL_COAL = 2;
export const MINERAL_IRON = 3;
export const MINERAL_COPPER = 4;
export const MINERAL_RARE = 5;
export const MINERAL_MIXED = 6;

const CLIMATE_CODE = { cold: 0, temperate: 1, hot: 2 };
const MAX_ATTEMPTS = 6;

export const DEFAULT_PARAMS = {
  N: 256,
  heightLevels: 5,
  slopeRun: 1,
  riverWidth: 5,
  maxBridgeSpan: 7,
  maxBridgeInterval: 32,
  minEdgeBuildableSpan: 24,
  buildableFloor: 0.6,
};

// 复用型工作内存，避免单块生成热循环产生大量短命 TypedArray 与 GC 抖动
const work = {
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
  heap64: null,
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

// 按高度层数返回基础分级阈值（Q16 空间：低地开阔、山丘 >=2 层占 ~20%~32%、坡地 ~11%~17%）
function heightThresholds(heightLevels) {
  if (heightLevels === 4) return [28000, 41500, 52000];
  if (heightLevels === 5) return [24500, 38500, 47000, 54500];
  return [22000, 35500, 43500, 50000, 56000];
}

// 全局一致的多尺度基础地形高度采样（边界与内部共用，消除块界处的色彩与高度阶跃）
function sampleGlobalRelief(countrySeed, gx, gy, ampQ8, bias) {
  const macro = valueNoise2D((countrySeed ^ 0x4d5e6f) | 0, gx, gy, 7); // 128 格宏观山脉
  const hills = valueNoise2D((countrySeed ^ 0x1a2b3c) | 0, gx, gy, 5); // 32 格主体丘陵
  const detail = valueNoise2D((countrySeed ^ 0x8e12a5) | 0, gx, gy, 4); // 16 格明快山脊与坡阶
  const raw = ((macro * 26 + hills * 36 + detail * 38) / 100) | 0;
  return (32768 + (((raw - 32768) * ampQ8) >> 8) + bias) | 0;
}

function quantizeHeight(val, thresholds) {
  let lvl = 0;
  for (let t = 0; t < thresholds.length; t++) {
    if (val >= thresholds[t]) lvl = t + 1;
    else break;
  }
  return lvl;
}

// 全局无缝海岸线深度函数（三倍频自然海湾起伏，深度 24..48 格，占沿海块约 10%~16%）
function rawCoastDepth(seed, sideCode, globalCoord) {
  const n1 = valueNoise1D((seed ^ (0x3a71c5 + sideCode * 0x10101)) | 0, globalCoord, 6);
  const n2 = valueNoise1D((seed ^ (0x9b24e1 + sideCode * 0x20202)) | 0, globalCoord, 5);
  const n3 = valueNoise1D((seed ^ (0x5c812f + sideCode * 0x30303)) | 0, globalCoord, 3);
  return 23 + ((n1 * 14) >>> 16) + ((n2 * 8) >>> 16) + ((n3 * 4) >>> 16); // [23..48] 格
}

// 检查某一海岸边在两端是否连续延伸到相邻位置，若未延伸则平滑收束到 0，保证跨块海面零接缝错误
function computeCoastProfile(country, slot, side, N) {
  const sideIdx = side === 'N' ? 0 : side === 'E' ? 1 : side === 'S' ? 2 : 3;
  const prof = new Uint8Array(N);
  if (slot.edges[side].type !== 'coast') return prof;

  const isHoriz = side === 'N' || side === 'S';
  const startDir = isHoriz ? 'W' : 'N';
  const endDir = isHoriz ? 'E' : 'S';

  const startEdge = slot.edges[startDir];
  const endEdge = slot.edges[endDir];

  const contStart =
    startEdge.type === 'coast' ||
    (startEdge.neighborId >= 0 && country.slots[startEdge.neighborId].edges[side].type === 'coast');
  const contEnd =
    endEdge.type === 'coast' ||
    (endEdge.neighborId >= 0 && country.slots[endEdge.neighborId].edges[side].type === 'coast');

  const baseGlobal = (isHoriz ? slot.gx : slot.gy) * N;
  const taperLen = 36;
  const zeroPad = 10; // 与非海岸角/外山边留出干岸缓冲，杜绝 slopeRun=2 下海面与山边角冲突

  for (let i = 0; i < N; i++) {
    let gCoord = baseGlobal + i;
    if (i === 0 && contStart) gCoord = baseGlobal;
    else if (i === N - 1 && contEnd) gCoord = baseGlobal + N;

    let d = rawCoastDepth(country.seed, sideIdx, gCoord);
    if (!contStart) {
      if (i < zeroPad) d = 0;
      else if (i < zeroPad + taperLen) d = ((d * (i - zeroPad)) / taperLen) | 0;
    }
    if (!contEnd) {
      const rem = N - 1 - i;
      if (rem < zeroPad) d = 0;
      else if (rem < zeroPad + taperLen) d = ((d * (rem - zeroPad)) / taperLen) | 0;
    }
    prof[i] = d;
  }
  return prof;
}

// 查询某条共享边两端是否紧邻同一条延续海岸，并返回完全对称的海岸深度
function sharedEdgeCoastEnds(country, slot, side, N) {
  const e = slot.edges[side];
  if (e.neighborId < 0) return [0, 0];
  const other = country.slots[e.neighborId];
  const isHoriz = side === 'N' || side === 'S';

  if (isHoriz) {
    const sideY = side === 'N' ? slot.gy * N : (slot.gy + 1) * N;
    const wCoast = slot.edges.W.type === 'coast' && other.edges.W.type === 'coast';
    const eCoast = slot.edges.E.type === 'coast' && other.edges.E.type === 'coast';
    const dStart = wCoast ? rawCoastDepth(country.seed, 3, sideY) : 0;
    const dEnd = eCoast ? rawCoastDepth(country.seed, 1, sideY) : 0;
    return [dStart, dEnd];
  } else {
    const sideX = side === 'W' ? slot.gx * N : (slot.gx + 1) * N;
    const nCoast = slot.edges.N.type === 'coast' && other.edges.N.type === 'coast';
    const sCoast = slot.edges.S.type === 'coast' && other.edges.S.type === 'coast';
    const dStart = nCoast ? rawCoastDepth(country.seed, 0, sideX) : 0;
    const dEnd = sCoast ? rawCoastDepth(country.seed, 2, sideX) : 0;
    return [dStart, dEnd];
  }
}

// 计算单条边的确定性 1D 高度剖面 edgeH[0..N] 及自然可建段位图（相邻两块 100% 一致，无硬矩形贴片）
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

  const isHoriz = side === 'N' || side === 'S';
  const c0x = side === 'E' ? slot.gx + 1 : slot.gx;
  const c0y = side === 'S' ? slot.gy + 1 : slot.gy;
  const c1x = isHoriz ? c0x + 1 : c0x;
  const c1y = isHoriz ? c0y : c0y + 1;

  const h0 = cornerHeightAt(country, c0x, c0y, maxLevel, slopeRun);
  const h1 = cornerHeightAt(country, c1x, c1y, maxLevel, slopeRun);

  const edgeH = new Uint8Array(V);
  const buildableFlags = new Uint8Array(N);

  if (e.type === 'coast') {
    edgeH.fill(0);
    return { edgeH, buildableFlags };
  }

  const pins = new Int8Array(V).fill(-1);
  for (let i = 0; i <= PAD; i++) pins[i] = h0;
  for (let i = N - PAD; i <= N; i++) pins[i] = h1;

  const fixedG = isHoriz ? c0y * N : c0x * N;
  const varG0 = isHoriz ? c0x * N : c0y * N;

  if (e.type === 'mountain') {
    const startDir = isHoriz ? 'W' : 'N';
    const endDir = isHoriz ? 'E' : 'S';
    const startCoast = slot.edges[startDir].type === 'coast';
    const endCoast = slot.edges[endDir].type === 'coast';
    const startCoastDepth = startCoast ? coastProfiles[startDir][side === 'N' || side === 'W' ? 0 : N - 1] : 0;
    const endCoastDepth = endCoast ? coastProfiles[endDir][side === 'N' || side === 'W' ? 0 : N - 1] : 0;

    if (startCoastDepth > 0) {
      for (let i = 0; i <= Math.min(N, startCoastDepth + 6); i++) pins[i] = 0;
    }
    if (endCoastDepth > 0) {
      for (let i = Math.max(0, N - endCoastDepth - 6); i <= N; i++) pins[i] = 0;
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
      const gx = isHoriz ? varG0 + i : fixedG;
      const gy = isHoriz ? fixedG : varG0 + i;
      const n = valueNoise2D(country.seed ^ 0x62d91, gx, gy, 5);
      let target = n > 24000 ? maxLevel : Math.max(1, maxLevel - 1);
      const lo = lower[i] < 0 ? 0 : lower[i];
      const hi = upper[i] > maxLevel ? maxLevel : upper[i];
      if (target < lo) target = lo;
      if (target > hi) target = hi;
      edgeH[i] = target;
    }
    propagate1D(edgeH, V, 1, slopeRun);
    return { edgeH, buildableFlags };
  }

  // 共享边：与全球基础地势完全一致，保底可建区间取当地自然主高程（无突兀贴片）
  const [dStart, dEnd] = sharedEdgeCoastEnds(country, slot, side, N);
  if (dStart > 0) {
    for (let i = 0; i <= Math.min(N, dStart + 6); i++) pins[i] = 0;
  }
  if (dEnd > 0) {
    for (let i = Math.max(0, N - dEnd - 6); i <= N; i++) pins[i] = 0;
  }

  if (e.riverOffset >= 0) {
    const halfL = riverWidth >> 1;
    const halfR = riverWidth - halfL;
    const rMin = Math.max(0, e.riverOffset - halfL - 2);
    const rMax = Math.min(N, e.riverOffset + halfR + 2);
    for (let i = rMin; i <= rMax; i++) pins[i] = 0;
  }

  // 先采样整条共享边的自然全球高度，为保底区间挑选与周边最融洽的自然高程
  const naturalH = new Uint8Array(V);
  const edgeCap = Math.min(maxLevel, Math.max(2, maxLevel - 1));
  for (let i = 0; i < V; i++) {
    const gx = isHoriz ? varG0 + i : fixedG;
    const gy = isHoriz ? fixedG : varG0 + i;
    const val = sampleGlobalRelief(country.seed, gx, gy, 280, -1000);
    const q = quantizeHeight(val, thresholds);
    naturalH[i] = q > edgeCap ? edgeCap : q;
  }

  // 对保底可建区间取该段自然高程均值，柔和拉平该段（而非强行砸成固定 1 级凹槽）
  if (e.corridorStart >= 0 && e.corridorEnd >= e.corridorStart) {
    let sum = 0;
    let cnt = 0;
    for (let i = e.corridorStart; i <= e.corridorEnd + 1 && i <= N; i++) {
      sum += naturalH[i];
      cnt++;
    }
    const corridorH = Math.min(2, Math.max(0, ((sum + (cnt >> 1)) / cnt) | 0));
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

  // 扫描整条共享边，把所有自然连续平坦（>= minEdgeBuildableSpan 格）且避开海岸与河口的区段全部标为 edge_buildable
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

// 64×64 粗网格 A* 寻路（纯整数，速度 < 0.3ms）
function routeCoarse64(sx, sy, gx, gy, blocked64, cost64, dist64, parent64, heap64, extraAvoid) {
  const C = 64;
  if (sx < 0 || sy < 0 || sx >= C || sy >= C || gx < 0 || gy < 0 || gx >= C || gy >= C) return null;
  dist64.fill(0x3fffffff);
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
    [-1, -1, 14],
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
      const ni = (ny << 6) | nx;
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

// 评估一条 256×256 中心线的粗略观感罚分（纯整数，越低越好：重罚回环与急折）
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

// 将 64×64 粗路径上采样到 256×256，叠加纯整数 Q16 蜿蜒扰动 + 多次平滑，端点严格对接接口短直段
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
      xArr.push((x0 + (((x1 - x0) * s) / steps)) | 0);
      yArr.push((y0 + (((y1 - y0) * s) / steps)) | 0);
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
      const normX = ((-ty * ONE) / tl) | 0;
      const normY = ((tx * ONE) / tl) | 0;

      const dLeft = i - pinStart;
      const dRight = len - pinEnd - i;
      const dEdge = dLeft < dRight ? dLeft : dRight;
      const env = dEdge >= 10 ? 10 : dEdge;

      const sVal = sinQ16(phase + i * waveStep);
      const disp = mulQ16(sVal, ((ampQ4 * env) / 10) | 0);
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
      const sx = (xArr[i - 1] + (xArr[i] << 1) + xArr[i + 1]) >> 2;
      const sy = (yArr[i - 1] + (yArr[i] << 1) + yArr[i + 1]) >> 2;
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
    const steps = Math.max(1, (dist + 12) >> 4);
    for (let s = 0; s < steps; s++) {
      const qx = (x0 + (((x1 - x0) * s) / steps)) | 0;
      const qy = (y0 + (((y1 - y0) * s) / steps)) | 0;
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

// 构造共享边河口垂直入城短直段（Q4 坐标，长 12 格）
function buildEntryStub(side, offset, riverWidth, N) {
  const isEven = (riverWidth & 1) === 0;
  const centerAlong = offset * 16 + (isEven ? 0 : 8);
  const stub = [];
  const stubLen = 12;
  for (let d = 0; d <= stubLen; d += 2) {
    if (side === 'N') stub.push([centerAlong, d * 16 + 8]);
    else if (side === 'S') stub.push([centerAlong, (N - 1 - d) * 16 + 8]);
    else if (side === 'W') stub.push([d * 16 + 8, centerAlong]);
    else stub.push([(N - 1 - d) * 16 + 8, centerAlong]);
  }
  const tip = stub[stub.length - 1];
  const cx = Math.max(2, Math.min(61, tip[0] >> 6));
  const cy = Math.max(2, Math.min(61, tip[1] >> 6));
  return { side, offset, stub, cx, cy };
}

// 按精确半宽 rQ4 = riverWidth * 8 将中心线光栅化为通航河道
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

// 精确冲压边界 10 格垂直入城河道，确保相邻两块共享边水面与通航位 100% 一致
function stampExactEntryStub(side, offset, riverWidth, water, navigable, N) {
  const halfL = riverWidth >> 1;
  const halfR = riverWidth - halfL;
  const aMin = Math.max(0, offset - halfL);
  const aMax = Math.min(N - 1, offset + halfR - 1);

  for (let d = 0; d < 10; d++) {
    for (let a = aMin; a <= aMax; a++) {
      let x;
      let y;
      if (side === 'N') {
        x = a;
        y = d;
      } else if (side === 'S') {
        x = a;
        y = N - 1 - d;
      } else if (side === 'W') {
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

// 计算 256×256 上某掩码的切比雪夫距离场（支持最大截断距离 maxD）
function computeChebyshevDist(maskFn, N, distOut, queue, maxD = 72) {
  const NN = N * N;
  distOut.fill(65000);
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
    const y = (t / N) | 0;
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

// 雕刻多瓣自然有机湖泊（主湖体 + 1~2 个错位湖湾，双倍频噪声调制自然湖岸），返回新增湖格数
function carveMultiLobeLake(cx, cy, baseRadius, lakeSeed, rng, water, forbidMask, N) {
  const lobes = [];
  const mainSx = rng.nextRange(12, 20);
  const mainSy = rng.nextRange(12, 20);
  lobes.push({ x: cx, y: cy, r: baseRadius, sx: mainSx, sy: mainSy });

  const extraLobes = rng.nextRange(1, 2);
  const baseAngle = rng.nextInt(256);
  for (let k = 0; k < extraLobes; k++) {
    const ang = (baseAngle + k * 96 + rng.nextRange(-24, 24)) & 255;
    const offDist = ((baseRadius * rng.nextRange(45, 70)) / 100) | 0;
    const lx = cx + mulQ16(cosQ16(ang), offDist);
    const ly = cy + mulQ16(sinQ16(ang), offDist);
    const lr = Math.max(8, ((baseRadius * rng.nextRange(55, 76)) / 100) | 0);
    lobes.push({
      x: Math.max(20, Math.min(N - 21, lx)),
      y: Math.max(20, Math.min(N - 21, ly)),
      r: lr,
      sx: rng.nextRange(13, 19),
      sy: rng.nextRange(13, 19),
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
    const lSeed = (lakeSeed ^ Math.imul(li + 1, 0x45d9f3)) | 0;

    for (let y = y0; y <= y1; y++) {
      const dy = y - lb.y;
      const sdy = (dy * lb.sy) >> 4;
      const row = y * N;
      for (let x = x0; x <= x1; x++) {
        const t = row + x;
        if (forbidMask[t] || water[t] !== WATER_NONE) continue;
        const dx = x - lb.x;
        const sdx = (dx * lb.sx) >> 4;
        const dist = ihypot(sdx, sdy);
        const n1 = valueNoise2D(lSeed, x, y, 4);
        const n2 = valueNoise2D((lSeed ^ 0x5c3a1) | 0, x, y, 3);
        const rMod = lb.r + (((n1 - 32768) * 8) >> 16) + (((n2 - 32768) * 3) >> 16);
        if (dist <= rMod) {
          water[t] = WATER_LAKE;
          count++;
        }
      }
    }
  }
  return count;
}

// 二进制紧凑打包（头部 32B + heights 66049B + surface 65536B + navigable 8192B + edge_buildable 128B）
export function packTerrain(slotData, slotMeta, params) {
  const N = params.N ?? 256;
  const V = N + 1;
  const hLen = V * V;
  const sLen = N * N;
  const navLen = sLen >> 3;
  const edgeLen = 128;
  const headerLen = 32;
  const totalLen = headerLen + hLen + sLen + navLen + edgeLen;

  const buf = Buffer.allocUnsafe(totalLen);
  buf.write('CTLN', 0, 4, 'ascii');
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(N, 6);
  buf.writeUInt8(params.heightLevels, 8);
  buf.writeUInt8(params.slopeRun, 9);
  buf.writeUInt8(params.riverWidth, 10);
  buf.writeUInt8(CLIMATE_CODE[slotMeta.climate] ?? 1, 11);
  buf.writeUInt32LE(slotData.seed >>> 0, 12);
  buf.writeUInt32LE(slotData.salt >>> 0, 16);
  buf.writeUInt16LE(slotData.terrainScore & 0xffff, 20);
  buf.writeUInt16LE(slotData.mineralArea & 0xffff, 22);
  const flags =
    (slotMeta.coastal ? 1 : 0) |
    (slotMeta.gateway ? 2 : 0) |
    (slotMeta.confluence ? 4 : 0) |
    (slotMeta.inland ? 8 : 0);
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

// 内部单次尝试生成
function generateSlotOnce(country, slot, params, attempt, profileStages) {
  const N = params.N;
  const V = N + 1;
  const NN = N * N;
  const maxLevel = params.heightLevels - 1;
  const slopeRun = params.slopeRun;
  const riverWidth = params.riverWidth;
  const PAD = slopeRun + 2;
  const thresholds = heightThresholds(params.heightLevels);

  const salt = ((slot.id * 0x9e3779b1) ^ (attempt * 0x85ebca6b) ^ 0x5f3759df) >>> 0;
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
    bfsQueue,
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

  const stageMark = profileStages ? () => performance.now() : null;
  let t0 = stageMark ? stageMark() : 0;

  // ========== 阶段 1：海岸线剖面与四条确定性边界（全边自然扫描可建段，零硬矩形贴片） ==========
  const coastProfiles = {
    N: computeCoastProfile(country, slot, 'N', N),
    E: computeCoastProfile(country, slot, 'E', N),
    S: computeCoastProfile(country, slot, 'S', N),
    W: computeCoastProfile(country, slot, 'W', N),
  };

  const edgeContracts = {
    N: computeEdgeContract(country, slot, 'N', params, coastProfiles),
    E: computeEdgeContract(country, slot, 'E', params, coastProfiles),
    S: computeEdgeContract(country, slot, 'S', params, coastProfiles),
    W: computeEdgeContract(country, slot, 'W', params, coastProfiles),
  };

  for (let i = 0; i < V; i++) {
    pins[i] = edgeContracts.N.edgeH[i];
    pins[N * V + i] = edgeContracts.S.edgeH[i];
    pins[i * V] = edgeContracts.W.edgeH[i];
    pins[i * V + N] = edgeContracts.E.edgeH[i];
  }

  // 四角平台（消除两条边界在角点附近的约束冲突）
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

  // 写入全边自然可建位图（128B），仅向内钉 1 格边界平地顶点（肉眼完全不可见），并用 protectedMask 保护前 7 格禁水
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
      // 仅钉死 d=1 内侧顶点使边界格（d=0）严格为平地，不造硬矩形凹块
      if (side === 'N') {
        pins[V + i] = eh;
        pins[V + i + 1] = eh;
      } else if (side === 'S') {
        pins[(N - 1) * V + i] = eh;
        pins[(N - 1) * V + i + 1] = eh;
      } else if (side === 'W') {
        pins[i * V + 1] = eh;
        pins[(i + 1) * V + 1] = eh;
      } else {
        pins[i * V + (N - 1)] = eh;
        pins[(i + 1) * V + (N - 1)] = eh;
      }
      // 保护边界向内 8 格不被河湖侵占，确保向内 6 格始终可修路接入
      for (let d = 0; d < 8; d++) {
        const tx = side === 'N' || side === 'S' ? i : side === 'W' ? d : N - 1 - d;
        const ty = side === 'W' || side === 'E' ? i : side === 'N' ? d : N - 1 - d;
        protectedMask[ty * N + tx] = 1;
      }
    }
  }

  if (profileStages) {
    const t1 = stageMark();
    profileStages.boundary += t1 - t0;
    t0 = t1;
  }

  // ========== 阶段 2：海岸线铺设 ==========
  if (slot.coastal) {
    for (const side of DIRS) {
      if (slot.edges[side].type !== 'coast') continue;
      const prof = coastProfiles[side];
      for (let i = 0; i < N; i++) {
        const depth = prof[i];
        for (let d = 0; d < depth; d++) {
          const x = side === 'N' || side === 'S' ? i : side === 'W' ? d : N - 1 - d;
          const y = side === 'W' || side === 'E' ? i : side === 'N' ? d : N - 1 - d;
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

  // ========== 阶段 3：64×64 粗网格有机河流寻路 ==========
  blocked64.fill(0);

  const mtnMargin = maxLevel * slopeRun + 6;
  const mtnCells = (mtnMargin >> 2) + 2;

  for (let cy = 0; cy < 64; cy++) {
    for (let cx = 0; cx < 64; cx++) {
      const idx = (cy << 6) | cx;
      if (cx < 3 || cx > 60 || cy < 3 || cy > 60) {
        blocked64[idx] = 1;
      }
      if (slot.edges.N.type === 'mountain' && cy < mtnCells) blocked64[idx] = 1;
      if (slot.edges.S.type === 'mountain' && cy >= 64 - mtnCells) blocked64[idx] = 1;
      if (slot.edges.W.type === 'mountain' && cx < mtnCells) blocked64[idx] = 1;
      if (slot.edges.E.type === 'mountain' && cx >= 64 - mtnCells) blocked64[idx] = 1;

      const tx = cx * 4 + 2;
      const ty = cy * 4 + 2;
      if (water[ty * N + tx] === WATER_SEA || protectedMask[ty * N + tx]) {
        blocked64[idx] = 1;
      }

      // 粗网格蜿蜒代价场：融合全球低谷地形偏向，河流自然沿谷底穿行
      const mn = valueNoise2D((slotSeed ^ 0x4b1d93) | 0, originX + tx, originY + ty, 5);
      const elevBias = valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + tx, originY + ty, 7);
      const centerDist = ihypot(cx - 32, cy - 32);
      cost64[idx] = ((mn * 20) >>> 16) + ((elevBias * 14) >>> 16) + (centerDist > 26 ? (centerDist - 26) * 2 : 0);
    }
  }

  // 扩张海岸阻塞 3 粗格、可建边保护区阻塞 2 粗格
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
            if (nx >= 0 && nx < 64 && ny >= 0 && ny < 64) blockedBase[(ny << 6) | nx] = 1;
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
          if (nx >= 1 && nx < 63 && ny >= 1 && ny < 63) blocked64[(ny << 6) | nx] = 0;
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
        if (blocked64[(cy << 6) | cx]) continue;
        const d = ihypot(cx - refX, cy - refY);
        if (d < minDist || d > maxDist) continue;
        let clear = 0;
        for (let dy = -4; dy <= 4; dy += 2) {
          for (let dx = -4; dx <= 4; dx += 2) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx >= 3 && nx < 61 && ny >= 3 && ny < 61 && !blocked64[(ny << 6) | nx]) clear++;
          }
        }
        const edgeDist = Math.min(cx, 63 - cx, cy, 63 - cy);
        const jitter = hash2D(slotSeed ^ 0x7711aa, cx, cy) & 63;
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
    const nx = ((-(by - ay) * 256) / chordLen) | 0;
    const ny = (((bx - ax) * 256) / chordLen) | 0;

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
      const wx = Math.max(6, Math.min(57, (ax + (((bx - ax) * along) / 100) + ((nx * swing) >> 8)) | 0));
      const wy = Math.max(6, Math.min(57, (ay + (((by - ay) * along) / 100) + ((ny * swing) >> 8)) | 0));
      if (blocked64[(wy << 6) | wx]) continue;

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
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) tempAvoid[(yy << 6) | xx] += 400;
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
    if (slot.seaMouthSide && slot.seaMouthSide !== e0.side && slot.edges[slot.seaMouthSide].type === 'coast') {
      const mSide = slot.seaMouthSide;
      const mOff = slot.seaMouthOffset;
      const coastD = coastProfiles[mSide][Math.max(0, Math.min(N - 1, mOff))];
      if (coastD >= 14) {
        const mx =
          mSide === 'N' || mSide === 'S'
            ? mOff
            : mSide === 'W'
              ? Math.max(4, coastD - 2)
              : Math.min(N - 5, N - 1 - coastD + 2);
        const my =
          mSide === 'W' || mSide === 'E'
            ? mOff
            : mSide === 'N'
              ? Math.max(4, coastD - 2)
              : Math.min(N - 5, N - 1 - coastD + 2);
        const mcx = Math.max(2, Math.min(61, mx >> 2));
        const mcy = Math.max(2, Math.min(61, my >> 2));
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const nx = mcx + dx;
            const ny = mcy + dy;
            if (nx >= 1 && nx < 63 && ny >= 1 && ny < 63) blocked64[(ny << 6) | nx] = 0;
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
      // 全部非入海叶子河深入城内 96~140 格并汇入自然源头湖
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
    const oppPair = (a, b) =>
      (a === 'N' && b === 'S') ||
      (a === 'S' && b === 'N') ||
      (a === 'W' && b === 'E') ||
      (a === 'E' && b === 'W');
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
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) avoidA[(yy << 6) | xx] += 500;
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
      let bestJoinScore = 0x3fffffff;
      const iMin = Math.min(mainUp.q4Pts.length - 1, Math.max(24, ((mainUp.q4Pts.length * 2) / 10) | 0));
      const iMax = Math.max(iMin + 1, ((mainUp.q4Pts.length * 8) / 10) | 0);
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
        const diagPenalty = major > 0 ? ((minor * 1000) / major) | 0 : 1000;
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
              if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) branchAvoid[(yy << 6) | xx] += 650;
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
            if (xx >= 0 && xx < 64 && yy >= 0 && yy < 64) localAvoid[(yy << 6) | xx] = 0;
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
          localAvoid,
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

  // ========== 阶段 4：通航河道精确光栅化 ==========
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

  // ========== 阶段 5：多瓣自然大湖（全非入海叶子河必有源头湖 + 温和常规大湖 + 炎热内陆超大湖） ==========
  computeChebyshevDist((t) => water[t] === WATER_RIVER || water[t] === WATER_SEA, N, riverDist, bfsQueue, 72);

  let lakeTilesCount = 0;

  // 1) 所有非入海叶子河终点一律汇入自然源头湖（含寒冷气候，消除直棍断尾）
  if (sourceLakeTip) {
    const dirLen = ihypot(sourceLakeTip.dx, sourceLakeTip.dy) || 1;
    const isHotInland = slot.climate === 'hot' && !slot.coastal;
    const baseR = isHotInland ? rng.nextRange(22, 27) : rng.nextRange(13, 17);
    const lx = Math.max(
      baseR + 10,
      Math.min(N - baseR - 11, sourceLakeTip.x + (((sourceLakeTip.dx * (baseR + 2)) / dirLen) | 0)),
    );
    const ly = Math.max(
      baseR + 10,
      Math.min(N - baseR - 11, sourceLakeTip.y + (((sourceLakeTip.dy * (baseR + 2)) / dirLen) | 0)),
    );
    const srcForbid = protectedMask.slice();
    // 保护边缘与海面、以及除叶子河最末端 5 格以外的两岸不被源头湖吞噬
    const mtnPad = maxLevel * slopeRun + 8;
    for (let y = 0; y < N; y++) {
      const r = y * N;
      const badY =
        y < 14 ||
        y >= N - 14 ||
        (slot.edges.N.type === 'mountain' && y < mtnPad) ||
        (slot.edges.S.type === 'mountain' && y >= N - mtnPad);
      for (let x = 0; x < N; x++) {
        if (
          badY ||
          x < 14 ||
          x >= N - 14 ||
          (slot.edges.W.type === 'mountain' && x < mtnPad) ||
          (slot.edges.E.type === 'mountain' && x >= N - mtnPad) ||
          water[r + x] === WATER_SEA
        ) {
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
    lakeTilesCount += carveMultiLobeLake(lx, ly, baseR, (slotSeed ^ 0x51b2a) | 0, rng, water, srcForbid, N);
  }

  // 2) 独立内陆湖：温和保底常规大湖（半径 15~21，>= 700 格），炎热内陆保底大湖（半径 22~29，>= 1200 格），寒冷偶发点缀湖
  const isHotInland = slot.climate === 'hot' && !slot.coastal;
  const needLake =
    (slot.climate === 'temperate' && lakeTilesCount < 650) ||
    (isHotInland && lakeTilesCount < 1350) ||
    (slot.climate === 'cold' && lakeTilesCount === 0 && rng.nextInt(100) < 30);

  if (needLake) {
    const targetR = isHotInland ? rng.nextRange(22, 28) : rng.nextRange(15, 20);
    const minRiverClear = targetR + 12;
    const borderClear = Math.max(targetR + 14, maxLevel * slopeRun + targetR + 8);

    // 选址结合自然低谷地势与强确定性随机扰动，彻底打破“每块城都在顶边正中”的刻板重复
    let bestX = -1;
    let bestY = -1;
    let bestScore = -999999;

    for (let y = borderClear; y <= N - borderClear; y += 8) {
      const row = y * N;
      const gy = originY + y;
      for (let x = borderClear; x <= N - borderClear; x += 8) {
        const d = riverDist[row + x];
        if (d < minRiverClear || water[row + x] !== WATER_NONE) continue;
        // 偏向低谷（噪声越低分越高），并叠加充足的确定性空间随机散列（覆盖全图四象限）
        const valley = (65535 - valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + x, gy, 7)) >> 8; // 0..255
        const jitter = hash2D(slotSeed ^ 0x29c4a7, x, y) & 511; // 0..511
        const score = valley + jitter;
        if (score > bestScore) {
          bestScore = score;
          bestX = x;
          bestY = y;
        }
      }
    }

    // 空间紧凑时的兜底选址：放宽间距但仍避开通航河至少 10 格
    if (bestX < 0) {
      const fallbackClear = Math.max(24, targetR + 8);
      for (let y = fallbackClear; y <= N - fallbackClear; y += 6) {
        const row = y * N;
        for (let x = fallbackClear; x <= N - fallbackClear; x += 6) {
          const d = riverDist[row + x];
          if (d < 18 || water[row + x] !== WATER_NONE) continue;
          const score = Math.min(d, 40) * 4 + (hash2D(slotSeed ^ 0x61a2b, x, y) & 255);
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
        const badY =
          y < 14 ||
          y >= N - 14 ||
          (slot.edges.N.type === 'mountain' && y < mtnPad) ||
          (slot.edges.S.type === 'mountain' && y >= N - mtnPad);
        for (let x = 0; x < N; x++) {
          const t = r + x;
          if (
            badY ||
            x < 14 ||
            x >= N - 14 ||
            (slot.edges.W.type === 'mountain' && x < mtnPad) ||
            (slot.edges.E.type === 'mountain' && x >= N - mtnPad) ||
            riverDist[t] <= 9
          ) {
            lakeForbid[t] = 1;
          }
        }
      }
      lakeTilesCount += carveMultiLobeLake(bestX, bestY, targetR, (slotSeed ^ 0x883c1) | 0, rng, water, lakeForbid, N);
    }
  }

  if (profileStages) {
    const t1 = stageMark();
    profileStages.lakes += t1 - t0;
    t0 = t1;
  }

  // ========== 阶段 6：自然河岸桥位带、水岸平地、多尺度起伏山丘与切比雪夫约束传播 ==========
  // 1) 钉死全部水格四角顶点为 0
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

  // 2) 沿每条通航河构造“平地桥位谷地 ↔ 自然山坡贴岸段”交替掩码：
  //    - 谷地桥位段（长 8~12 格）：压平两岸 2 格保证同高平地架桥；
  //    - 自然坡岸段（长 12~20 格，严格 < maxBridgeInterval）：不强压河岸，允许山丘自然贴近河道！
  const bridgePad = (riverWidth >> 1) + 3;
  for (let li = 0; li < riverLinesTile.length; li++) {
    const pts = riverLinesTile[li];
    const phaseOff = rng.nextInt(14);
    let idx = 0;
    let isFlatStretch = true;
    while (idx < pts.length) {
      const segLen = isFlatStretch
        ? rng.nextRange(8, 12)
        : rng.nextRange(14, Math.min(23, Math.max(15, params.maxBridgeInterval - 9)));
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

  // T 型汇合点周边保持平坦便于路口与桥位展开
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
    if (slot.edges.N.type === 'mountain' && y < mtnSafe) return false;
    if (slot.edges.S.type === 'mountain' && y > N - mtnSafe) return false;
    if (slot.edges.W.type === 'mountain' && x < mtnSafe) return false;
    if (slot.edges.E.type === 'mountain' && x > N - mtnSafe) return false;
    return true;
  };

  computeBounds(pins, V, maxLevel, slopeRun, lower, upper);

  // 为湖岸与海岸选定自然平缓水岸（局部 7~8 格平地供 6×6 水边建筑和 4×4 国际港，其余湖岸允许自然起伏）
  const wideWaterMask = new Uint8Array(NN);
  for (let t = 0; t < NN; t++) {
    if (water[t] === WATER_LAKE || water[t] === WATER_SEA) wideWaterMask[t] = 1;
  }
  const wideDist = new Uint16Array(NN);
  if (lakeTilesCount > 0 || slot.coastal) {
    computeChebyshevDist((t) => wideWaterMask[t] === 1, N, wideDist, bfsQueue, 16);
  } else {
    wideDist.fill(65000);
  }

  // 在河道中段挑一处开阔点做自然曲线水边草甸（兜底全气候水边 6×6 平地）
  let riverMeadowX = -1;
  let riverMeadowY = -1;
  if (riverLinesTile.length > 0) {
    const pts = riverLinesTile[0];
    const startIdx = Math.max(14, pts.length >> 2);
    const endIdx = Math.min(pts.length - 14, (pts.length * 3) >> 2);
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
        const wn = valueNoise2D((slotSeed ^ 0x31f2a) | 0, x, y, 4);
        // 湖岸/海岸按噪声保留大部分 7 格自然平滩，局部允许丘陵柔和靠近海湾
        const wLim = wn > 18000 ? 7 : 3;
        if (wideDist[t] <= wLim) wantFlatZero = true;
      }
      if (!wantFlatZero && riverMeadowX >= 0) {
        const mdx = x - riverMeadowX;
        const mdy = y - riverMeadowY;
        if (mdx >= -16 && mdx <= 16 && mdy >= -16 && mdy <= 16) {
          const md = ihypot(mdx, mdy);
          const mn = valueNoise2D((slotSeed ^ 0x91e4c) | 0, x, y, 3);
          const mLim = 13 + (((mn - 32768) * 4) >> 16);
          if (md <= mLim) wantFlatZero = true;
        }
      }
      if (!wantFlatZero) continue;

      const v0 = vRow + x;
      const v1 = v0 + 1;
      const v2 = v0 + V;
      const v3 = v2 + 1;
      if (
        pins[v0] <= 0 &&
        pins[v1] <= 0 &&
        pins[v2] <= 0 &&
        pins[v3] <= 0 &&
        lower[v0] === 0 &&
        lower[v1] === 0 &&
        lower[v2] === 0 &&
        lower[v3] === 0
      ) {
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

  // 3) 寒冷气候：在远离河湖海的开阔高地选定山地主脊中心（保证成片达到 maxLevel 的山地与 6×6 高地/山边平地）
  let coldPeakX = -1;
  let coldPeakY = -1;
  if (slot.climate === 'cold') {
    let bestScore = -999999;
    const padEdge = Math.max(28, maxLevel * slopeRun + 14);
    for (let y = padEdge; y <= N - padEdge; y += 8) {
      const r = y * N;
      const gy = originY + y;
      for (let x = padEdge; x <= N - padEdge; x += 8) {
        const d = riverDist[r + x];
        if (d < maxLevel * slopeRun + 14) continue;
        const highN = valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + x, gy, 7) >> 8;
        const jitter = hash2D(slotSeed ^ 0x6f1a23, x, y) & 255;
        const score = highN + jitter;
        if (score > bestScore) {
          bestScore = score;
          coldPeakX = x;
          coldPeakY = y;
        }
      }
    }
  }

  // 4) 完整 pins 上下界传播
  computeBounds(pins, V, maxLevel, slopeRun, lower, upper);

  // 5) 多尺度噪声生成丰富丘陵、山脊与谷地，并体现四类位置家底平衡：
  //    - 沿海(coastal)：海占 ~12-16%，内陆适度温和，平地 ~68-76%
  //    - 口岸(gateway)：起伏明显更大、坡地更多，平地 ~72-79%
  //    - 汇合处(confluence)：河网占比高、温和丘陵，平地 ~74-82%
  //    - 内陆(inland)：开阔平地最多（~78-86%）且矿产更富
  let hillAmpQ8 = 420; // Q8 振幅倍率（256 = 1.0x）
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
    // inland
    hillAmpQ8 = 350;
    hillBias = -2400;
  }
  if (slot.climate === 'cold') {
    hillAmpQ8 += 55;
    hillBias += 2800;
  } else if (slot.climate === 'hot') {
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

      // 寒冷气候不规则山脉隆起
      if (coldPeakX >= 0) {
        const dx = x - coldPeakX;
        const dy = y - coldPeakY;
        const stretchA = (slot.id & 1) === 0 ? 11 : 19;
        const stretchB = (slot.id & 1) === 0 ? 19 : 11;
        const d = ihypot((dx * stretchA) >> 4, (dy * stretchB) >> 4);
        if (d < 50) {
          const ridgeN = valueNoise2D((slotSeed ^ 0x4e7a2) | 0, gx, gy, 4);
          const dMod = d + (((ridgeN - 32768) * 16) >> 16);
          if (dMod < 38) {
            val += ((38 - dMod) * 1350) | 0;
          }
        }
      }

      let lvl = quantizeHeight(val, thresholds);
      if (lvl < lo) lvl = lo;
      else if (lvl > hi) lvl = hi;
      h[idx] = lvl;
    }
  }

  // 6) 上界约束传播：严格满足 slopeRun（1 或 2）并 100% 保持全部边界与水体 pins
  propagate(h, V, 1, slopeRun);

  // 寒冷气候保底山峰（确保成片达到 maxLevel）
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

  // 7) 双轮轻量内部鞍形清理（在更丰富的 32 格丘陵起伏下仍把鞍形格压到极低，绝不触碰边界与水格 pins）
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
          const cy = (ci / V) | 0;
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

  // ========== 阶段 7：森林与 6 种矿产团块（内陆矿产显著更富） ==========
  const forestSeed = (country.seed ^ 0x7c8d9e) | 0;
  const forestThreshold = slot.climate === 'cold' ? 35000 : slot.climate === 'temperate' ? 38000 : 45500;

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
    const mType =
      roll < 24
        ? MINERAL_STONE
        : roll < 46
          ? MINERAL_COAL
          : roll < 66
            ? MINERAL_IRON
            : roll < 82
              ? MINERAL_COPPER
              : roll < 92
                ? MINERAL_RARE
                : MINERAL_MIXED;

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
    const mSeed = (slotSeed ^ Math.imul(c + 1, 0x3b71f)) | 0;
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
        const lim = mRadius + (((n - 32768) * 3) >> 16);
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
    else surface[t] = (forest[t] ? 4 : 0) | ((mineral[t] & 7) << 3);
  }

  if (profileStages) {
    const t1 = stageMark();
    profileStages.forestAndMineral += t1 - t0;
    t0 = t1;
  }

  // ========== 阶段 8：计算 terrain_score（按平地可建面积为主体） ==========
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

  // 综合家底评分（0..1000 纯整数）：平地可建面积 + 矿产 + 水运岸线 + 战略区位补偿
  const flatScore = ((flatCount * 680) / NN) | 0; // ~460..580
  const mineralScore = Math.min(140, ((mineralArea * 140) / 1800) | 0);
  const navScore = Math.min(100, ((navCount * 100) / 3600) | 0);
  const bonusScore = (slot.coastal ? 95 : 0) + (slot.gateway ? 65 : 0) + (slot.confluence ? 55 : 0);
  const terrainScore = Math.min(1000, flatScore + mineralScore + navScore + bonusScore);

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
    mineralByType: Array.from(mineralByType),
  };

  if (profileStages) {
    const t1 = stageMark();
    profileStages.edgeAndScore += t1 - t0;
  }

  return result;
}

// 对外入口：生成单块 256×256 地形并调用独立验收器，不通过则换盐重试（最多 6 次）
export function generateSlot(country, slot, userParams = {}, options = {}) {
  const params = {
    ...DEFAULT_PARAMS,
    ...userParams,
  };
  if (userParams.maxBridgeSpan === undefined) {
    params.maxBridgeSpan = params.riverWidth + 2;
  }

  const profile = Boolean(options.profile);
  const stages = profile
    ? {
        boundary: 0,
        coast: 0,
        riverRoute: 0,
        riverCarve: 0,
        lakes: 0,
        heightAndPropagate: 0,
        forestAndMineral: 0,
        edgeAndScore: 0,
        verify: 0,
        pack: 0,
      }
    : null;

  const tStart = performance.now();
  let lastData = null;
  let lastReport = null;
  let totalVerifyMs = 0;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const data = generateSlotOnce(country, slot, params, attempt, stages);
    const tv0 = performance.now();
    const report = verifySlot(data, slot, params);
    const tv1 = performance.now();
    totalVerifyMs += tv1 - tv0;
    if (stages) stages.verify += tv1 - tv0;

    lastData = data;
    lastReport = report;
    if (report.ok) break;
  }

  let packed = null;
  if (options.pack !== false) {
    const tp0 = performance.now();
    packed = packTerrain(lastData, slot, params);
    const tp1 = performance.now();
    if (stages) stages.pack += tp1 - tp0;
  }

  const totalMs = performance.now() - tStart;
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
      stages,
    },
  };
}
