// 完全独立的 256×256 地形与全国河网验收器（只读最终地形数据，不复用生成器内部捷径）。

import { DIRS, DX, DY, OPP } from './country.mjs';

export const WATER_NONE = 0;
export const WATER_RIVER = 1;
export const WATER_LAKE = 2;
export const WATER_SEA = 3;

export const SHAPE_FLAT = 0;
export const SHAPE_RAMP = 1;
export const SHAPE_CORNER = 2;
export const SHAPE_SADDLE = 3;

// 8 方向：前 4 个正交，后 4 个对角
export const DIR8 = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
  [1, -1],
  [1, 1],
  [-1, 1],
  [-1, -1],
];

// 16 种四角高差位图对应的地形格形状（与 ADR-0001 及 64 格探针一致）
const SHAPE_TABLE = new Uint8Array([
  SHAPE_FLAT, // 0: 0000
  SHAPE_CORNER, // 1: 0001
  SHAPE_CORNER, // 2: 0010
  SHAPE_RAMP, // 3: 0011
  SHAPE_CORNER, // 4: 0100
  SHAPE_SADDLE, // 5: 0101
  SHAPE_RAMP, // 6: 0110
  SHAPE_CORNER, // 7: 0111
  SHAPE_CORNER, // 8: 1000
  SHAPE_RAMP, // 9: 1001
  SHAPE_SADDLE, // 10: 1010
  SHAPE_CORNER, // 11: 1011
  SHAPE_RAMP, // 12: 1100
  SHAPE_CORNER, // 13: 1101
  SHAPE_CORNER, // 14: 1110
  SHAPE_FLAT, // 15: 1111（理论上归一化后不会出现）
]);

export function tileShapeKind(h, V, x, y) {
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
  return SHAPE_TABLE[(da << 3) | (db << 2) | (dc << 1) | dd];
}

export function getEdgeBit(edgeBuildable, sideIdx, i) {
  const bitIdx = sideIdx * 256 + i;
  return (edgeBuildable[bitIdx >> 3] >> (bitIdx & 7)) & 1;
}

// 复用型工作缓冲，减少重复验收时的 GC 抖动
const scratch = {
  N: 0,
  shape: null,
  water: null,
  visited: null,
  compId: null,
  queue: null,
  flatRunX: null,
  touchMask: null,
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

// 河流观感指标（适配 256×256 格：回环、明显直角/100 格、最长直段）
export function measureRiverLook(riverLines) {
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

    // 明显直角：步长窗口 k=6，转角 > 70°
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
      const angle = (Math.acos(dot) * 180) / Math.PI;
      if (angle > 70) {
        if (!inSharp) totalSharp++;
        inSharp = true;
      } else {
        inSharp = false;
      }
    }

    // 回环：弧长相隔 >= 36 格且欧氏距离 < 12 格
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

    // 最长直段：弦偏离 <= 1.0 格的最大跨度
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
      if (far > 1.0) start = i - 1;
      if (i - start > maxStraight) maxStraight = i - start;
    }
  }

  return {
    totalTiles,
    sharp: totalSharp,
    sharpPer100: totalTiles > 0 ? Number(((totalSharp * 100) / totalTiles).toFixed(3)) : 0,
    loops: totalLoops,
    maxStraight,
  };
}

// 4 条桥轴（前 2 条正交，后 2 条 45° 对角）
const BRIDGE_AXES = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

// 检查一条通航河横截面在 4 个轴向上的最短桥跨（严格只跨 WATER_RIVER，禁跨 LAKE/SEA）
function inspectRiverCrossSection(px, py, N, V, h, water, shape, maxSearch = 24) {
  let bestSpan = 999;
  let orthoSpan = 999;
  let bestFlatSpan = 999;
  let flatBridgeAxis = -1;

  for (let a = 0; a < 4; a++) {
    const dx = BRIDGE_AXES[a][0];
    const dy = BRIDGE_AXES[a][1];

    // 正向走出河面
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
        // 撞到湖或海，该轴禁架桥
        break;
      }
    }
    if (!ok1) continue;

    // 反向走出河面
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

// 寻找指定尺寸 w×d 的同高度平地，且至少有一格 4 邻接满足 touchPred(x, y)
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

// 单块 256×256 独立验收
export function verifySlot(slotData, slotMeta, params) {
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

  // 1. 高度合法性检查：范围 [0..maxLevel]、8 邻域高差 <= 1、若 slopeRun=2 检查 5×5 阶梯约束
  let rangeViolations = 0;
  let slopeViolations = 0;
  let stepViolations = 0;

  for (let y = 0; y < V; y++) {
    const row = y * V;
    for (let x = 0; x < V; x++) {
      const val = h[row + x];
      if (val < 0 || val > maxLevel) rangeViolations++;
      // 只需检查右下 4 个邻居即可覆盖全部无向 8 邻域边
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
        // 检查 Chebyshev 距离恰好为 2 的半平面邻域，覆盖全部无向距离-2 顶点对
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

  // 2. 地表分类、水位合法性、地块形状与面积统计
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
        if (
          h[vRow + x] !== 0 ||
          h[vRow + x + 1] !== 0 ||
          h[vRow + V + x] !== 0 ||
          h[vRow + V + x + 1] !== 0
        ) {
          waterLevelViolations++;
        }
        flatRunX[t] = 0;
      } else {
        if (s & 4) forestTiles++;
        if ((s >> 3) & 7) mineralTiles++;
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

  // 严格按 REQ-034 口径：仅同一高度平地（含可清除森林）计入可建面积，坡地、水体、鞍形格不计入
  const waterTiles = riverTiles + lakeTiles + seaTiles;
  const buildableTiles = flatTiles;
  const buildableRatio = buildableTiles / NN;
  const flatRatio = flatTiles / NN;
  const slopeRatio = slopeTiles / NN;
  const hillRatio = hillTiles / NN;
  const waterRatio = waterTiles / NN;
  const forestRatio = forestTiles / NN;
  const mineralRatio = mineralTiles / NN;

  // 3. 河岸邻接掩码（bit0=邻通航河, bit1=邻湖, bit2=邻海, bit3=邻山地）与鞍形检查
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
      if ((mask & 1) && shape[t] === SHAPE_SADDLE) riverbankSaddles++;
    }
  }

  // 4. 通航河桥跨与最大架桥间隔检查（独立扫描河道光栅）
  let maxBestSpan = 0;
  let maxOrthoSpan = 0;
  let maxNonJunctionOrthoSpan = 0;
  let maxFlatSpan = 0;
  let maxBridgeGap = 0;
  let unbridgeableCrossSections = 0;
  let checkedCrossSections = 0;
  const sampleBridgeSites = [];

  // 收集汇合点坐标（支流终点）用于区分正常河段与 T 型汇合口的正交跨度统计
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

        // 若该点位于入海口或源头湖口最末端的河湖/河海交界处（距离湖/海 <= 3 格），跳过横截面桥跨检查（不在此处架桥）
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

  // 5. 全城可建地连通性检查（严格遵循 ADR-0001：平地 8 向转向、坡地直行、只跨 RIVER 桥 <= maxBridgeSpan）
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
    visited[start] = 0xff;
    compId[start] = cid;
    queue[tail++] = (start << 4) | 8; // dir=8 表示平地（允许向全部 8 方向出发）

    while (head < tail) {
      const state = queue[head++];
      const t = state >>> 4;
      const inDir = state & 15;
      const x = t % N;
      const y = (t / N) | 0;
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
          // 对角走陆地不可切过水面角
          if (nd >= 4) {
            if (water[ny * N + x] !== WATER_NONE || water[y * N + nx] !== WATER_NONE) continue;
          }
          if (ns === SHAPE_FLAT) {
            if (visited[nt] === 0) {
              visited[nt] = 0xff;
              compId[nt] = cid;
              queue[tail++] = (nt << 4) | 8;
            }
          } else {
            const bit = 1 << nd;
            if ((visited[nt] & bit) === 0) {
              visited[nt] |= bit;
              if (compId[nt] < 0) compId[nt] = cid;
              queue[tail++] = (nt << 4) | nd;
            }
          }
        } else if (nw === WATER_RIVER) {
          // 只能直行跨河架桥（严格禁跨 LAKE 和 SEA）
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
              // 碰到湖或海，禁架桥
              break;
            }
          }
          if (!landed || span > maxBridgeSpan) continue;
          const lt = by * N + bx;
          const ls = shape[lt];
          if (ls === SHAPE_SADDLE) continue;
          if (ls === SHAPE_FLAT) {
            if (visited[lt] === 0) {
              visited[lt] = 0xff;
              compId[lt] = cid;
              queue[tail++] = (lt << 4) | 8;
            }
          } else {
            const bit = 1 << nd;
            if ((visited[lt] & bit) === 0) {
              visited[lt] |= bit;
              if (compId[lt] < 0) compId[lt] = cid;
              queue[tail++] = (lt << 4) | nd;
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

  // 6. 共享边可建地段验证：每条有效共享边连续 >= minEdgeBuildableSpan、向内 6 格合法、且 100% 连通主分量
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

        // 独立验证边界平地 + 向内 6 格非水非鞍形
        const bx = side === 'N' || side === 'S' ? i : side === 'W' ? 0 : N - 1;
        const by = side === 'W' || side === 'E' ? i : side === 'N' ? 0 : N - 1;
        const idx = side === 'W' ? 1 : side === 'E' ? -1 : 0;
        const idy = side === 'N' ? 1 : side === 'S' ? -1 : 0;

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

  // 7. 10 级气候专属奖励建筑、水边 6×6 平地、3×2 内河码头、4×4 国际港验收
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
  if (slotMeta.climate === 'temperate') {
    climateRewardOk = lakeTiles >= 400 && lake6x6.count >= 1;
    sampleClimateReward = lake6x6.sample;
  } else if (slotMeta.climate === 'hot') {
    if (slotMeta.coastal) {
      climateRewardOk = seaTiles >= 400 && sea6x6.count >= 1;
      sampleClimateReward = sea6x6.sample;
    } else {
      climateRewardOk = lakeTiles >= 1200 && lake6x6.count >= 1;
      sampleClimateReward = lake6x6.sample;
    }
  } else if (slotMeta.climate === 'cold') {
    // 寒冷：有山地（达到 maxLevel 且成片山丘），并有 6×6 高地平地或紧挨山地的 6×6 平地
    const highFlat6x6 = findPads(N, V, h, water, shape, flatRunX, touchMask, 0, 6, 6, mountainThresh, maxLevel);
    const nearMtn6x6 =
      highFlat6x6.count > 0
        ? highFlat6x6
        : findPads(N, V, h, water, shape, flatRunX, touchMask, 8, 6, 6);
    climateRewardOk = peakTiles >= 16 && mountainTiles >= 120 && nearMtn6x6.count >= 1;
    sampleClimateReward = nearMtn6x6.sample;
  }

  // 8. 河流观感指标
  const riverLook = measureRiverLook(riverLines);

  // 9. 汇总硬失败清单
  const failures = [];
  if (rangeViolations > 0) failures.push(`range:${rangeViolations}`);
  if (slopeViolations > 0) failures.push(`slope:${slopeViolations}`);
  if (stepViolations > 0) failures.push(`step2:${stepViolations}`);
  if (waterLevelViolations > 0) failures.push(`waterLevel:${waterLevelViolations}`);
  if (buildableRatio < buildableFloor) failures.push(`buildable:${(buildableRatio * 100).toFixed(1)}%`);
  if (navTiles === 0) failures.push('noNavigableRiver');
  if (unbridgeableCrossSections > 0) failures.push(`unbridgeable:${unbridgeableCrossSections}(max=${maxBestSpan})`);
  if (maxBridgeGap > maxBridgeInterval) failures.push(`bridgeGap:${maxBridgeGap}`);
  if (mainComponentRatio < 0.99 || isolatedIslandsOver25 > 0) {
    failures.push(`connectivity:${(mainComponentRatio * 100).toFixed(2)}%/islands=${isolatedIslandsOver25}`);
  }
  if (edgeSpanFailures > 0) failures.push(`edgeSpan:${edgeSpanFailures}`);
  if (edgeInwardViolations > 0) failures.push(`edgeInward:${edgeInwardViolations}`);
  if (unreachableEdgeTiles > 0) failures.push(`edgeUnreachable:${unreachableEdgeTiles}`);
  if (!climateRewardOk) failures.push(`climateReward:${slotMeta.climate}`);
  if (wf6x6.count < 1) failures.push('noWaterfront6x6');
  if (riverPort3x2Count < 1) failures.push('noRiverPort3x2');
  if (slotMeta.coastal && seaPort4x4Count < 1) failures.push('noSeaPort4x4');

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
      riverLook,
    },
    samples: {
      bridgeSites: sampleBridgeSites,
      waterfront6x6: wf6x6.sample,
      climateReward: sampleClimateReward,
      riverPort3x2: sampleRiverPort,
      seaPort4x4: sampleSeaPort,
    },
  };
}

// 整地区 / 整国家跨块验收：接缝 100% 相等 + 跨块通航河网 BFS 100% 连通
export function verifyCountry(country, generatedMap, params) {
  const N = params.N ?? 256;
  const V = N + 1;

  let seamPairsChecked = 0;
  let heightSeamViolations = 0;
  let waterSeamViolations = 0;
  let navSeamViolations = 0;
  let edgeBuildableMismatch = 0;

  const slotList = [];
  for (const [slotId, slotData] of generatedMap.entries()) {
    slotList.push({ meta: country.slots[slotId], data: slotData });
  }

  // 1. 逐对检查所有相邻已生成位置的共享边接缝
  for (const { meta, data } of slotList) {
    // 检查东邻 (E <-> W)
    const eastId = meta.edges.E.neighborId;
    if (eastId >= 0 && generatedMap.has(eastId)) {
      const other = generatedMap.get(eastId);
      seamPairsChecked++;
      for (let i = 0; i <= N; i++) {
        if (data.h[i * V + N] !== other.h[i * V]) heightSeamViolations++;
      }
      for (let i = 0; i < N; i++) {
        if ((data.surface[i * N + (N - 1)] & 3) !== (other.surface[i * N] & 3)) waterSeamViolations++;
        if (data.navigable[i * N + (N - 1)] !== other.navigable[i * N]) navSeamViolations++;
        // E=1, W=3
        if (getEdgeBit(data.edgeBuildable, 1, i) !== getEdgeBit(other.edgeBuildable, 3, i)) {
          edgeBuildableMismatch++;
        }
      }
    }

    // 检查南邻 (S <-> N)
    const southId = meta.edges.S.neighborId;
    if (southId >= 0 && generatedMap.has(southId)) {
      const other = generatedMap.get(southId);
      seamPairsChecked++;
      for (let i = 0; i <= N; i++) {
        if (data.h[N * V + i] !== other.h[i]) heightSeamViolations++;
      }
      for (let i = 0; i < N; i++) {
        if ((data.surface[(N - 1) * N + i] & 3) !== (other.surface[i] & 3)) waterSeamViolations++;
        if (data.navigable[(N - 1) * N + i] !== other.navigable[i]) navSeamViolations++;
        // S=2, N=0
        if (getEdgeBit(data.edgeBuildable, 2, i) !== getEdgeBit(other.edgeBuildable, 0, i)) {
          edgeBuildableMismatch++;
        }
      }
    }
  }

  // 2. 跨块通航河网全局 BFS（在拼接的大地图 navigable 水面上做 4 邻接 BFS）
  let minGx = 999;
  let maxGx = -999;
  let minGy = 999;
  let maxGy = -999;
  for (const { meta } of slotList) {
    if (meta.gx < minGx) minGx = meta.gx;
    if (meta.gx > maxGx) maxGx = meta.gx;
    if (meta.gy < minGy) minGy = meta.gy;
    if (meta.gy > maxGy) maxGy = meta.gy;
  }

  const gw = (maxGx - minGx + 1) * N;
  const gh = (maxGy - minGy + 1) * N;
  const globalNav = new Uint8Array(gw * gh);
  const slotHasNav = new Map();
  let startCell = -1;

  for (const { meta, data } of slotList) {
    const ox = (meta.gx - minGx) * N;
    const oy = (meta.gy - minGy) * N;
    let firstCell = -1;
    for (let y = 0; y < N; y++) {
      const gRow = (oy + y) * gw + ox;
      const lRow = y * N;
      for (let x = 0; x < N; x++) {
        if (data.navigable[lRow + x]) {
          const g = gRow + x;
          globalNav[g] = 1;
          if (firstCell < 0) firstCell = g;
        }
      }
    }
    slotHasNav.set(meta.id, firstCell);
    if (startCell < 0 && firstCell >= 0) startCell = firstCell;
  }

  // 在 globalNav 上跑 4 邻接 BFS
  const seen = new Uint8Array(gw * gh);
  if (startCell >= 0) {
    // 估计通航水面最多占 15%，按需分配队列
    let navTotal = 0;
    for (let i = 0; i < globalNav.length; i++) if (globalNav[i]) navTotal++;
    const q = new Int32Array(navTotal + 16);
    let head = 0;
    let tail = 0;
    seen[startCell] = 1;
    q[tail++] = startCell;

    while (head < tail) {
      const g = q[head++];
      const x = g % gw;
      const y = (g / gw) | 0;
      if (x > 0) {
        const n = g - 1;
        if (globalNav[n] && !seen[n]) {
          seen[n] = 1;
          q[tail++] = n;
        }
      }
      if (x + 1 < gw) {
        const n = g + 1;
        if (globalNav[n] && !seen[n]) {
          seen[n] = 1;
          q[tail++] = n;
        }
      }
      if (y > 0) {
        const n = g - gw;
        if (globalNav[n] && !seen[n]) {
          seen[n] = 1;
          q[tail++] = n;
        }
      }
      if (y + 1 < gh) {
        const n = g + gw;
        if (globalNav[n] && !seen[n]) {
          seen[n] = 1;
          q[tail++] = n;
        }
      }
    }
  }

  // 检查每一个已生成位置是否被主通航水网到达
  let slotsReached = 0;
  const unreachedSlotIds = [];
  for (const { meta, data } of slotList) {
    const ox = (meta.gx - minGx) * N;
    const oy = (meta.gy - minGy) * N;
    let reached = false;
    for (let y = 0; y < N && !reached; y++) {
      const gRow = (oy + y) * gw + ox;
      const lRow = y * N;
      for (let x = 0; x < N; x++) {
        if (data.navigable[lRow + x] && seen[gRow + x]) {
          reached = true;
          break;
        }
      }
    }
    if (reached) slotsReached++;
    else unreachedSlotIds.push(meta.id);
  }

  const ok =
    heightSeamViolations === 0 &&
    waterSeamViolations === 0 &&
    navSeamViolations === 0 &&
    edgeBuildableMismatch === 0 &&
    slotsReached === slotList.length;

  return {
    ok,
    totalSlots: slotList.length,
    slotsReached,
    unreachedSlotIds,
    seamPairsChecked,
    heightSeamViolations,
    waterSeamViolations,
    navSeamViolations,
    edgeBuildableMismatch,
  };
}
