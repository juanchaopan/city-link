import { WATER_LAKE, WATER_NONE, WATER_RIVER, WATER_SEA } from './codec';
import type { EdgeDirection } from './codec';
import { DIRS } from './country';
import type { CountryLayout, CountrySlot } from './country';
import {
  IntMinHeap,
  ONE,
  cosQ16,
  hash2D,
  i32,
  ihypot,
  mulQ16,
  sinQ16,
  u16,
  u8,
  valueNoise2D,
} from './fixed';
import type { Rng } from './fixed';

const COARSE_SIZE = 64;
const COARSE_CELLS = COARSE_SIZE * COARSE_SIZE;

const COARSE_DIRS: readonly (readonly [number, number, number])[] = [
  [1, 0, 10],
  [-1, 0, 10],
  [0, 1, 10],
  [0, -1, 10],
  [1, 1, 14],
  [1, -1, 14],
  [-1, 1, 14],
  [-1, -1, 14],
];

/** 单块地形河湖生成的工作缓冲区。 */
export interface RiverWorkBuffers {
  water: Uint8Array;
  navigable: Uint8Array;
  protectedMask: Uint8Array;
  riverDist: Uint16Array;
  bfsQueue: Int32Array;
  blocked64: Uint8Array;
  cost64: Int32Array;
  dist64: Int32Array;
  parent64: Int32Array;
  heap64: IntMinHeap;
}

interface EntryStubInfo {
  side: EdgeDirection;
  offset: number;
  stub: [number, number][];
  cx: number;
  cy: number;
}

/** 叶子河终点源头湖提示。 */
export interface SourceLakeTip {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

/** 河道规划与光栅化结果。 */
export interface RiverStageResult {
  riverLinesTile: [number, number][][];
  junctionCenters: [number, number][];
  sourceLakeTip: SourceLakeTip | null;
}

/** 计算二维网格上满足 maskFn 的切比雪夫距离场（截断到 maxD）。 */
export function computeChebyshevDist(
  maskFn: (t: number) => boolean,
  mapSize: number,
  distOut: Uint16Array,
  queue: Int32Array,
  maxD = 72,
): void {
  const nn = mapSize * mapSize;
  distOut.fill(65000);
  let head = 0;
  let tail = 0;
  for (let t = 0; t < nn; t++) {
    if (maskFn(t)) {
      distOut[t] = 0;
      queue[tail++] = t;
    }
  }
  while (head < tail) {
    const t = i32(queue, head++);
    const nd = u16(distOut, t) + 1;
    if (nd > maxD) continue;
    tail = expandChebyshevNeighbors(t, nd, mapSize, distOut, { queue, tail });
  }
}

function expandChebyshevNeighbors(
  t: number,
  nd: number,
  mapSize: number,
  distOut: Uint16Array,
  q: { queue: Int32Array; tail: number },
): number {
  const x = t % mapSize;
  const y = (t / mapSize) | 0;
  const y0 = Math.max(0, y - 1);
  const y1 = Math.min(mapSize - 1, y + 1);
  const x0 = Math.max(0, x - 1);
  const x1 = Math.min(mapSize - 1, x + 1);
  let { tail } = q;
  for (let ny = y0; ny <= y1; ny++) {
    const nr = ny * mapSize;
    for (let nx = x0; nx <= x1; nx++) {
      const nt = nr + nx;
      if (u16(distOut, nt) > nd) {
        distOut[nt] = nd;
        q.queue[tail++] = nt;
      }
    }
  }
  return tail;
}

interface CoarseSearchBuffers {
  blocked64: Uint8Array;
  cost64: Int32Array;
  dist64: Int32Array;
  parent64: Int32Array;
  heap64: IntMinHeap;
}

function inCoarseBounds(x: number, y: number): boolean {
  return x >= 0 && x < COARSE_SIZE && y >= 0 && y < COARSE_SIZE;
}

function octileHeuristic(nx: number, ny: number, gx: number, gy: number): number {
  const dx = Math.abs(nx - gx);
  const dy = Math.abs(ny - gy);
  return Math.max(dx, dy) * 10 + Math.min(dx, dy) * 4;
}

function relaxSingleCoarseDir(
  cur: number,
  dir: readonly [number, number, number],
  goalInfo: { goal: number; gx: number; gy: number },
  buf: CoarseSearchBuffers,
  extraAvoid: Int32Array | null,
): void {
  const nx = (cur & 63) + dir[0];
  const ny = (cur >> 6) + dir[1];
  if (!inCoarseBounds(nx, ny)) return;
  const ni = (ny << 6) | nx;
  if (ni !== goalInfo.goal && u8(buf.blocked64, ni) !== 0) return;

  const extra = extraAvoid ? i32(extraAvoid, ni) : 0;
  const nd = i32(buf.dist64, cur) + dir[2] + i32(buf.cost64, ni) + extra;
  if (nd < i32(buf.dist64, ni)) {
    buf.dist64[ni] = nd;
    buf.parent64[ni] = cur;
    buf.heap64.push(nd + octileHeuristic(nx, ny, goalInfo.gx, goalInfo.gy), ni);
  }
}

function reconstructCoarsePath(
  parent64: Int32Array,
  start: number,
  goal: number,
): [number, number][] | null {
  if (i32(parent64, goal) === -1 && goal !== start) return null;
  const path: [number, number][] = [];
  let p = goal;
  while (p !== -1) {
    path.push([p & 63, p >> 6]);
    if (p === start) break;
    p = i32(parent64, p);
  }
  path.reverse();
  return path;
}

function routeCoarse64(
  startCoord: readonly [number, number],
  goalCoord: readonly [number, number],
  buf: CoarseSearchBuffers,
  extraAvoid: Int32Array | null,
): [number, number][] | null {
  const [sx, sy] = startCoord;
  const [gx, gy] = goalCoord;
  if (!inCoarseBounds(sx, sy) || !inCoarseBounds(gx, gy)) return null;

  buf.dist64.fill(0x3fffffff);
  buf.parent64.fill(-1);
  buf.heap64.clear();

  const start = (sy << 6) | sx;
  const goal = (gy << 6) | gx;
  const goalInfo = { goal, gx, gy };
  buf.dist64[start] = 0;
  buf.heap64.push(0, start);

  while (buf.heap64.size > 0) {
    const cur = buf.heap64.pop();
    if (cur === goal) break;
    for (const dir of COARSE_DIRS) {
      relaxSingleCoarseDir(cur, dir, goalInfo, buf, extraAvoid);
    }
  }
  return reconstructCoarsePath(buf.parent64, start, goal);
}

function loopBadnessScore(pts: readonly (readonly [number, number])[]): number {
  let score = 0;
  for (let i = 0; i < pts.length; i += 2) {
    const pi = pts[i];
    if (!pi) continue;
    for (let j = i + 36; j < pts.length; j += 2) {
      const pj = pts[j];
      if (!pj) continue;
      const dx = pi[0] - pj[0];
      const dy = pi[1] - pj[1];
      if (dx * dx + dy * dy < 196) score += 200;
    }
  }
  return score;
}

function turnBadnessAt(pts: readonly (readonly [number, number])[], i: number, k: number): number {
  const prev = pts[i - k];
  const cur = pts[i];
  const next = pts[i + k];
  if (!prev || !cur || !next) return 0;
  const ux = cur[0] - prev[0];
  const uy = cur[1] - prev[1];
  const vx = next[0] - cur[0];
  const vy = next[1] - cur[1];
  const dot = ux * vx + uy * vy;
  if (dot <= 0) return 40;
  return dot * dot * 100 < (ux * ux + uy * uy) * (vx * vx + vy * vy) * 14 ? 20 : 0;
}

function quickLineBadness(pts: readonly (readonly [number, number])[]): number {
  if (pts.length < 12) return 0;
  let score = loopBadnessScore(pts);
  const k = 6;
  for (let i = k; i < pts.length - k; i += 2) {
    score += turnBadnessAt(pts, i, k);
  }
  return score;
}

function buildControlPoints(
  coarsePath: readonly (readonly [number, number])[],
  startStub: readonly (readonly [number, number])[],
  endStub: readonly (readonly [number, number])[] | null,
): { ptsX: number[]; ptsY: number[] } {
  const ptsX: number[] = [];
  const ptsY: number[] = [];

  for (const pt of startStub) {
    ptsX.push(pt[0]);
    ptsY.push(pt[1]);
  }
  for (let i = 1; i < coarsePath.length - 1; i++) {
    const cp = coarsePath[i];
    if (!cp) continue;
    ptsX.push((cp[0] * 4 + 2) * 16);
    ptsY.push((cp[1] * 4 + 2) * 16);
  }
  if (endStub?.length) {
    for (let i = endStub.length - 1; i >= 0; i--) {
      const pt = endStub[i];
      if (!pt) continue;
      ptsX.push(pt[0]);
      ptsY.push(pt[1]);
    }
  } else {
    const last = coarsePath[coarsePath.length - 1];
    if (last) {
      ptsX.push((last[0] * 4 + 2) * 16);
      ptsY.push((last[1] * 4 + 2) * 16);
    }
  }
  return { ptsX, ptsY };
}

function interpolateControlPoints(
  ptsX: readonly number[],
  ptsY: readonly number[],
): { xArr: number[]; yArr: number[] } {
  const xArr: number[] = [];
  const yArr: number[] = [];
  for (let i = 0; i < ptsX.length - 1; i++) {
    const x0 = ptsX[i] ?? 0;
    const y0 = ptsY[i] ?? 0;
    const x1 = ptsX[i + 1] ?? 0;
    const y1 = ptsY[i + 1] ?? 0;
    const steps = Math.max(1, ihypot(x1 - x0, y1 - y0) >> 5);
    for (let s = 0; s < steps; s++) {
      xArr.push((x0 + ((x1 - x0) * s) / steps) | 0);
      yArr.push((y0 + ((y1 - y0) * s) / steps) | 0);
    }
  }
  xArr.push(ptsX[ptsX.length - 1] ?? 0);
  yArr.push(ptsY[ptsY.length - 1] ?? 0);
  return { xArr, yArr };
}

interface SmoothLineContext {
  pinStart: number;
  pinEnd: number;
  mapSize: number;
  waterForbidden: Uint8Array;
}

function isAllowedWaterTile(ctx: SmoothLineContext, tx: number, ty: number, pad: number): boolean {
  if (tx < pad || tx >= ctx.mapSize - pad || ty < pad || ty >= ctx.mapSize - pad) return false;
  return u8(ctx.waterForbidden, ty * ctx.mapSize + tx) === 0;
}

interface WaveParams {
  phase: number;
  waveStep: number;
  ampQ4: number;
}

function computeMeanderCandidate(
  xArr: readonly number[],
  yArr: readonly number[],
  i: number,
  wave: WaveParams,
  ctx: SmoothLineContext,
): [number, number] {
  const tx = (xArr[i + 2] ?? 0) - (xArr[i - 2] ?? 0);
  const ty = (yArr[i + 2] ?? 0) - (yArr[i - 2] ?? 0);
  const tl = ihypot(tx, ty) || 1;
  const normX = ((-ty * ONE) / tl) | 0;
  const normY = ((tx * ONE) / tl) | 0;
  const env = Math.min(10, i - ctx.pinStart, xArr.length - ctx.pinEnd - i);
  const disp = mulQ16(sinQ16(wave.phase + i * wave.waveStep), ((wave.ampQ4 * env) / 10) | 0);
  return [(xArr[i] ?? 0) + mulQ16(normX, disp), (yArr[i] ?? 0) + mulQ16(normY, disp)];
}

function applyMeanderPerturbation(
  xArr: number[],
  yArr: number[],
  rng: Rng,
  ctx: SmoothLineContext,
): { xArr: number[]; yArr: number[] } {
  const wave: WaveParams = {
    phase: rng.nextInt(256),
    waveStep: rng.nextRange(7, 12),
    ampQ4: rng.nextRange(40, 72),
  };
  const len = xArr.length;
  if (len <= ctx.pinStart + ctx.pinEnd + 10) return { xArr, yArr };

  const nxArr = xArr.slice();
  const nyArr = yArr.slice();
  for (let i = ctx.pinStart + 2; i < len - ctx.pinEnd - 2; i++) {
    const [candX, candY] = computeMeanderCandidate(xArr, yArr, i, wave, ctx);
    if (isAllowedWaterTile(ctx, candX >> 4, candY >> 4, 12)) {
      nxArr[i] = candX;
      nyArr[i] = candY;
    }
  }
  return { xArr: nxArr, yArr: nyArr };
}

function smoothOnePass(
  xArr: readonly number[],
  yArr: readonly number[],
  ctx: SmoothLineContext,
): { xArr: number[]; yArr: number[] } {
  const nxArr = xArr.slice();
  const nyArr = yArr.slice();
  for (let i = ctx.pinStart; i < xArr.length - ctx.pinEnd; i++) {
    const sx = ((xArr[i - 1] ?? 0) + ((xArr[i] ?? 0) << 1) + (xArr[i + 1] ?? 0)) >> 2;
    const sy = ((yArr[i - 1] ?? 0) + ((yArr[i] ?? 0) << 1) + (yArr[i + 1] ?? 0)) >> 2;
    if (isAllowedWaterTile(ctx, sx >> 4, sy >> 4, 8)) {
      nxArr[i] = sx;
      nyArr[i] = sy;
    }
  }
  return { xArr: nxArr, yArr: nyArr };
}

function applyLaplacianSmoothing(
  xArrInit: number[],
  yArrInit: number[],
  ctx: SmoothLineContext,
): { xArr: number[]; yArr: number[] } {
  let cur = { xArr: xArrInit, yArr: yArrInit };
  for (let pass = 0; pass < 8; pass++) {
    cur = smoothOnePass(cur.xArr, cur.yArr, ctx);
  }
  return cur;
}

interface DenseAcc {
  q4Pts: [number, number][];
  tilePts: [number, number][];
  lastTx: number;
  lastTy: number;
}

function appendDenseSegment(
  p0: readonly [number, number],
  p1: readonly [number, number],
  acc: DenseAcc,
): void {
  const steps = Math.max(1, (ihypot(p1[0] - p0[0], p1[1] - p0[1]) + 12) >> 4);
  for (let s = 0; s < steps; s++) {
    const qx = (p0[0] + ((p1[0] - p0[0]) * s) / steps) | 0;
    const qy = (p0[1] + ((p1[1] - p0[1]) * s) / steps) | 0;
    acc.q4Pts.push([qx, qy]);
    const tx = qx >> 4;
    const ty = qy >> 4;
    if (tx !== acc.lastTx || ty !== acc.lastTy) {
      acc.tilePts.push([tx, ty]);
      acc.lastTx = tx;
      acc.lastTy = ty;
    }
  }
}

function sampleDensePoints(
  xArr: readonly number[],
  yArr: readonly number[],
): { q4Pts: [number, number][]; tilePts: [number, number][] } {
  const acc: DenseAcc = { q4Pts: [], tilePts: [], lastTx: -999, lastTy: -999 };
  for (let i = 0; i < xArr.length - 1; i++) {
    appendDenseSegment([xArr[i] ?? 0, yArr[i] ?? 0], [xArr[i + 1] ?? 0, yArr[i + 1] ?? 0], acc);
  }
  const fx = xArr[xArr.length - 1] ?? 0;
  const fy = yArr[yArr.length - 1] ?? 0;
  acc.q4Pts.push([fx, fy]);
  acc.tilePts.push([fx >> 4, fy >> 4]);
  return { q4Pts: acc.q4Pts, tilePts: acc.tilePts };
}

interface UpsampleInput {
  coarsePath: readonly (readonly [number, number])[];
  startStub: readonly (readonly [number, number])[];
  endStub: readonly (readonly [number, number])[] | null;
  rng: Rng;
  mapSize: number;
  waterForbidden: Uint8Array;
}

function upsampleAndSmooth(input: UpsampleInput): {
  q4Pts: [number, number][];
  tilePts: [number, number][];
} {
  const { ptsX, ptsY } = buildControlPoints(input.coarsePath, input.startStub, input.endStub);
  const interp = interpolateControlPoints(ptsX, ptsY);
  const ctx: SmoothLineContext = {
    pinStart: Math.min(interp.xArr.length - 2, 7),
    pinEnd: input.endStub ? Math.min(interp.xArr.length - 2, 7) : 2,
    mapSize: input.mapSize,
    waterForbidden: input.waterForbidden,
  };
  const pert = applyMeanderPerturbation(interp.xArr, interp.yArr, input.rng, ctx);
  const smoothed = applyLaplacianSmoothing(pert.xArr, pert.yArr, ctx);
  return sampleDensePoints(smoothed.xArr, smoothed.yArr);
}

function buildEntryStub(
  side: EdgeDirection,
  offset: number,
  riverWidth: number,
  mapSize: number,
): EntryStubInfo {
  const centerAlong = offset * 16 + ((riverWidth & 1) === 0 ? 0 : 8);
  const stub: [number, number][] = [];
  for (let d = 0; d <= 12; d += 2) {
    if (side === 'N') stub.push([centerAlong, d * 16 + 8]);
    else if (side === 'S') stub.push([centerAlong, (mapSize - 1 - d) * 16 + 8]);
    else if (side === 'W') stub.push([d * 16 + 8, centerAlong]);
    else stub.push([(mapSize - 1 - d) * 16 + 8, centerAlong]);
  }
  const tip = stub[stub.length - 1] ?? [0, 0];
  const cx = Math.max(2, Math.min(61, tip[0] >> 6));
  const cy = Math.max(2, Math.min(61, tip[1] >> 6));
  return { side, offset, stub, cx, cy };
}

function stampRiverDisk(
  pt: readonly [number, number],
  spec: { r2: number; rTiles: number; mapSize: number },
  water: Uint8Array,
  navigable: Uint8Array,
): void {
  const [cx, cy] = pt;
  const tx0 = Math.max(0, (cx >> 4) - spec.rTiles);
  const tx1 = Math.min(spec.mapSize - 1, (cx >> 4) + spec.rTiles);
  const ty0 = Math.max(0, (cy >> 4) - spec.rTiles);
  const ty1 = Math.min(spec.mapSize - 1, (cy >> 4) + spec.rTiles);

  for (let ty = ty0; ty <= ty1; ty++) {
    const dy = ty * 16 + 8 - cy;
    const dy2 = dy * dy;
    const row = ty * spec.mapSize;
    for (let tx = tx0; tx <= tx1; tx++) {
      const dx = tx * 16 + 8 - cx;
      if (dx * dx + dy2 <= spec.r2 && u8(water, row + tx) !== WATER_SEA) {
        water[row + tx] = WATER_RIVER;
        navigable[row + tx] = 1;
      }
    }
  }
}

function rasterizeRiver(
  q4Pts: readonly (readonly [number, number])[],
  water: Uint8Array,
  navigable: Uint8Array,
  riverWidth: number,
  mapSize: number,
): void {
  const rQ4 = riverWidth * 8;
  const spec = { r2: rQ4 * rQ4, rTiles: (riverWidth >> 1) + 2, mapSize };
  for (const pt of q4Pts) {
    stampRiverDisk(pt, spec, water, navigable);
  }
}

function stampExactEntryStub(
  side: EdgeDirection,
  offset: number,
  riverWidth: number,
  buf: { water: Uint8Array; navigable: Uint8Array },
  mapSize: number,
): void {
  const halfL = riverWidth >> 1;
  const aMin = Math.max(0, offset - halfL);
  const aMax = Math.min(mapSize - 1, offset + (riverWidth - halfL) - 1);

  for (let d = 0; d < 10; d++) {
    for (let a = aMin; a <= aMax; a++) {
      const x = side === 'N' || side === 'S' ? a : side === 'W' ? d : mapSize - 1 - d;
      const y = side === 'W' || side === 'E' ? a : side === 'N' ? d : mapSize - 1 - d;
      const t = y * mapSize + x;
      buf.water[t] = WATER_RIVER;
      buf.navigable[t] = 1;
    }
  }
}

interface RiverRoutingEnv {
  country: CountryLayout;
  slot: CountrySlot;
  mapSize: number;
  maxLevel: number;
  slopeRun: number;
  riverWidth: number;
  slotSeed: number;
  rng: Rng;
  coastProfiles: Record<EdgeDirection, Uint8Array>;
  wk: RiverWorkBuffers;
  waterForbidden: Uint8Array;
}

function fillCoarseRect(
  grid: Uint8Array,
  cx: number,
  cy: number,
  rad: number,
  opts: { val: number; minBound: number; maxBound: number },
): void {
  const x0 = Math.max(opts.minBound, cx - rad);
  const x1 = Math.min(opts.maxBound, cx + rad);
  const y0 = Math.max(opts.minBound, cy - rad);
  const y1 = Math.min(opts.maxBound, cy + rad);
  for (let ny = y0; ny <= y1; ny++) {
    for (let nx = x0; nx <= x1; nx++) grid[(ny << 6) | nx] = opts.val;
  }
}

function addCoarseAvoidHalo(
  avoid: Int32Array,
  cx: number,
  cy: number,
  rad: number,
  penalty: number,
): void {
  const x0 = Math.max(0, cx - rad);
  const x1 = Math.min(COARSE_SIZE - 1, cx + rad);
  const y0 = Math.max(0, cy - rad);
  const y1 = Math.min(COARSE_SIZE - 1, cy + rad);
  for (let ny = y0; ny <= y1; ny++) {
    for (let nx = x0; nx <= x1; nx++) {
      const idx = (ny << 6) | nx;
      avoid[idx] = i32(avoid, idx) + penalty;
    }
  }
}

function isCoarseOuterMargin(cx: number, cy: number): boolean {
  return cx < 3 || cx > 60 || cy < 3 || cy > 60;
}

function isCoarseEdgeBlocked(slot: CountrySlot, cx: number, cy: number, mtnCells: number): boolean {
  if (isCoarseOuterMargin(cx, cy)) return true;
  if (slot.edges.N.type === 'mountain' && cy < mtnCells) return true;
  if (slot.edges.S.type === 'mountain' && cy >= COARSE_SIZE - mtnCells) return true;
  if (slot.edges.W.type === 'mountain' && cx < mtnCells) return true;
  return slot.edges.E.type === 'mountain' && cx >= COARSE_SIZE - mtnCells;
}

function dilateCoarseObstacles(
  blocked64: Uint8Array,
  water: Uint8Array,
  protectedMask: Uint8Array,
  mapSize: number,
): void {
  const blockedBase = blocked64.slice();
  const fullOpts = { val: 1, minBound: 0, maxBound: COARSE_SIZE - 1 };
  for (let cy = 2; cy < 62; cy++) {
    for (let cx = 2; cx < 62; cx++) {
      const t = (cy * 4 + 2) * mapSize + (cx * 4 + 2);
      const isSea = u8(water, t) === WATER_SEA;
      if (isSea || u8(protectedMask, t) === 1) {
        fillCoarseRect(blockedBase, cx, cy, isSea ? 3 : 2, fullOpts);
      }
    }
  }
  blocked64.set(blockedBase);
}

function prepareCoarseGrid(env: RiverRoutingEnv): EntryStubInfo[] {
  const { country, slot, mapSize: n, maxLevel, slopeRun, riverWidth, slotSeed, wk } = env;
  const originX = slot.gx * n;
  const originY = slot.gy * n;
  const mtnCells = ((maxLevel * slopeRun + 6) >> 2) + 2;

  wk.blocked64.fill(0);
  for (let cy = 0; cy < COARSE_SIZE; cy++) {
    for (let cx = 0; cx < COARSE_SIZE; cx++) {
      const idx = (cy << 6) | cx;
      const tx = cx * 4 + 2;
      const ty = cy * 4 + 2;
      const tileIdx = ty * n + tx;
      if (
        isCoarseEdgeBlocked(slot, cx, cy, mtnCells) ||
        u8(wk.water, tileIdx) === WATER_SEA ||
        u8(wk.protectedMask, tileIdx) !== 0
      ) {
        wk.blocked64[idx] = 1;
      }
      const mn = valueNoise2D((slotSeed ^ 0x4b1d93) | 0, originX + tx, originY + ty, 5);
      const elev = valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + tx, originY + ty, 7);
      const centerDist = ihypot(cx - 32, cy - 32);
      wk.cost64[idx] =
        ((mn * 20) >>> 16) + ((elev * 14) >>> 16) + (centerDist > 26 ? (centerDist - 26) * 2 : 0);
    }
  }

  dilateCoarseObstacles(wk.blocked64, wk.water, wk.protectedMask, n);
  const clearOpts = { val: 0, minBound: 1, maxBound: COARSE_SIZE - 2 };
  const entries: EntryStubInfo[] = [];
  for (const side of DIRS) {
    const off = slot.edges[side].riverOffset;
    if (off >= 0) {
      const stubInfo = buildEntryStub(side, off, riverWidth, n);
      entries.push(stubInfo);
      fillCoarseRect(wk.blocked64, stubInfo.cx, stubInfo.cy, 2, clearOpts);
    }
  }
  return entries;
}

function countClearNeighborhood(blocked64: Uint8Array, cx: number, cy: number): number {
  let clear = 0;
  for (let dy = -4; dy <= 4; dy += 2) {
    for (let dx = -4; dx <= 4; dx += 2) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx >= 3 && nx < 61 && ny >= 3 && ny < 61 && u8(blocked64, (ny << 6) | nx) === 0) clear++;
    }
  }
  return clear;
}

function pickRoomyCoarsePoint(
  blocked64: Uint8Array,
  slotSeed: number,
  ref: readonly [number, number],
  distRange: readonly [number, number],
): [number, number] {
  let bestX = 32;
  let bestY = 32;
  let bestScore = -999999;
  for (let cy = 11; cy <= 52; cy += 2) {
    for (let cx = 11; cx <= 52; cx += 2) {
      if (u8(blocked64, (cy << 6) | cx) !== 0) continue;
      const d = ihypot(cx - ref[0], cy - ref[1]);
      if (d < distRange[0] || d > distRange[1]) continue;
      const score =
        countClearNeighborhood(blocked64, cx, cy) * 4 +
        Math.min(cx, 63 - cx, cy, 63 - cy) +
        (hash2D(slotSeed ^ 0x7711aa, cx, cy) & 63);
      if (score > bestScore) {
        bestScore = score;
        bestX = cx;
        bestY = cy;
      }
    }
  }
  return [bestX, bestY];
}

interface RoutedRiverLine {
  q4Pts: [number, number][];
  tilePts: [number, number][];
}

function routeViaWaypoint(
  env: RiverRoutingEnv,
  endpoints: { ax: number; ay: number; bx: number; by: number },
  waypoint: readonly [number, number],
  avoidField: Int32Array | null,
): [number, number][] | null {
  const [wx, wy] = waypoint;
  if (u8(env.wk.blocked64, (wy << 6) | wx) !== 0) return null;
  const p1 = routeCoarse64([endpoints.ax, endpoints.ay], [wx, wy], env.wk, avoidField);
  if (!p1) return null;
  const tempAvoid = avoidField ? avoidField.slice() : new Int32Array(COARSE_CELLS);
  for (const pt of p1) {
    if (ihypot(pt[0] - wx, pt[1] - wy) > 5) addCoarseAvoidHalo(tempAvoid, pt[0], pt[1], 4, 400);
  }
  const p2 = routeCoarse64([wx, wy], [endpoints.bx, endpoints.by], env.wk, tempAvoid);
  return p2 ? p1.concat(p2.slice(1)) : null;
}

function routeBent(
  env: RiverRoutingEnv,
  startEntry: EntryStubInfo,
  endEntry: EntryStubInfo | null,
  target: readonly [number, number],
  avoidField: Int32Array | null,
): RoutedRiverLine | null {
  const endpoints = {
    ax: startEntry.cx,
    ay: startEntry.cy,
    bx: endEntry ? endEntry.cx : target[0],
    by: endEntry ? endEntry.cy : target[1],
  };
  const chordLen = ihypot(endpoints.bx - endpoints.ax, endpoints.by - endpoints.ay) || 1;
  const nx = ((-(endpoints.by - endpoints.ay) * 256) / chordLen) | 0;
  const ny = (((endpoints.bx - endpoints.ax) * 256) / chordLen) | 0;

  let bestRes: RoutedRiverLine | null = null;
  let bestBad = 999999;

  const consider = (coarsePath: [number, number][] | null): void => {
    if (!coarsePath || coarsePath.length < 2) return;
    const up = upsampleAndSmooth({
      coarsePath,
      startStub: startEntry.stub,
      endStub: endEntry ? endEntry.stub : null,
      rng: env.rng,
      mapSize: env.mapSize,
      waterForbidden: env.waterForbidden,
    });
    const bad = quickLineBadness(up.tilePts);
    if (bad < bestBad) {
      bestBad = bad;
      bestRes = up;
    }
  };

  for (let tries = 0; tries < 4 && bestBad > 0; tries++) {
    const swing = env.rng.nextRange(6, 13) * ((tries & 1) === 0 ? 1 : -1);
    const along = 35 + env.rng.nextInt(31);
    const wx = Math.max(
      6,
      Math.min(
        57,
        (endpoints.ax + ((endpoints.bx - endpoints.ax) * along) / 100 + ((nx * swing) >> 8)) | 0,
      ),
    );
    const wy = Math.max(
      6,
      Math.min(
        57,
        (endpoints.ay + ((endpoints.by - endpoints.ay) * along) / 100 + ((ny * swing) >> 8)) | 0,
      ),
    );
    consider(routeViaWaypoint(env, endpoints, [wx, wy], avoidField));
  }

  if (bestBad >= 150) {
    consider(
      routeCoarse64([endpoints.ax, endpoints.ay], [endpoints.bx, endpoints.by], env.wk, avoidField),
    );
  }
  return bestRes;
}

function seaMouthCoarseCoord(
  mSide: EdgeDirection,
  mOff: number,
  coastD: number,
  n: number,
): [number, number] {
  const insetNear = Math.max(4, coastD - 2);
  const insetFar = Math.min(n - 5, n - 1 - coastD + 2);
  const mx = mSide === 'N' || mSide === 'S' ? mOff : mSide === 'W' ? insetNear : insetFar;
  const my = mSide === 'W' || mSide === 'E' ? mOff : mSide === 'N' ? insetNear : insetFar;
  return [Math.max(2, Math.min(61, mx >> 2)), Math.max(2, Math.min(61, my >> 2))];
}

function tryRouteSeaMouth(env: RiverRoutingEnv, entry: EntryStubInfo): RoutedRiverLine | null {
  const { slot, mapSize: n, coastProfiles, wk } = env;
  const mSide = slot.seaMouthSide;
  if (!mSide || mSide === entry.side || slot.edges[mSide].type !== 'coast') return null;
  const mOff = slot.seaMouthOffset;
  const coastD = u8(coastProfiles[mSide], Math.max(0, Math.min(n - 1, mOff)));
  if (coastD < 14) return null;

  const [mcx, mcy] = seaMouthCoarseCoord(mSide, mOff, coastD, n);
  fillCoarseRect(wk.blocked64, mcx, mcy, 3, { val: 0, minBound: 1, maxBound: COARSE_SIZE - 2 });
  return routeBent(env, entry, null, [mcx, mcy], null);
}

function routeSingleEntry(
  env: RiverRoutingEnv,
  entry: EntryStubInfo,
  riverLinesQ4: [number, number][][],
  riverLinesTile: [number, number][][],
): SourceLakeTip | null {
  const seaRouted = tryRouteSeaMouth(env, entry);
  if (seaRouted) {
    riverLinesQ4.push(seaRouted.q4Pts);
    riverLinesTile.push(seaRouted.tilePts);
    return null;
  }
  const target = pickRoomyCoarsePoint(
    env.wk.blocked64,
    env.slotSeed,
    [entry.cx, entry.cy],
    [24, 35],
  );
  const routed = routeBent(env, entry, null, target, null);
  if (!routed) return null;
  riverLinesQ4.push(routed.q4Pts);
  riverLinesTile.push(routed.tilePts);
  const last = routed.tilePts[routed.tilePts.length - 1] ?? [128, 128];
  const prev = routed.tilePts[Math.max(0, routed.tilePts.length - 8)] ?? last;
  return { x: last[0], y: last[1], dx: last[0] - prev[0], dy: last[1] - prev[1] };
}

function prioritizeOppositeEntries(entries: EntryStubInfo[]): void {
  const isOpp = (a: EdgeDirection, b: EdgeDirection): boolean =>
    (a === 'N' && b === 'S') ||
    (a === 'S' && b === 'N') ||
    (a === 'W' && b === 'E') ||
    (a === 'E' && b === 'W');
  for (let i = 0; i < entries.length; i++) {
    const ea = entries[i];
    if (!ea) continue;
    for (let j = i + 1; j < entries.length; j++) {
      const eb = entries[j];
      if (eb && isOpp(ea.side, eb.side)) {
        const rest = entries.filter((_, idx) => idx !== i && idx !== j);
        entries.length = 0;
        entries.push(ea, eb, ...rest);
        return;
      }
    }
  }
}

function scoreJunctionCandidate(
  q4Pts: readonly (readonly [number, number])[],
  i: number,
  hubQ4: readonly [number, number],
  mapSize: number,
): number {
  const pt = q4Pts[i];
  if (!pt) return 0x3fffffff;
  const px = pt[0] >> 4;
  const py = pt[1] >> 4;
  if (px < 36 || px >= mapSize - 36 || py < 36 || py >= mapSize - 36) return 0x3fffffff;
  const pPrev = q4Pts[Math.max(0, i - 8)] ?? pt;
  const pNext = q4Pts[Math.min(q4Pts.length - 1, i + 8)] ?? pt;
  const tx = Math.abs(pNext[0] - pPrev[0]);
  const ty = Math.abs(pNext[1] - pPrev[1]);
  const major = Math.max(tx, ty);
  const diagPenalty = major > 0 ? ((Math.min(tx, ty) * 1000) / major) | 0 : 1000;
  return diagPenalty * 2 + (ihypot(pt[0] - hubQ4[0], pt[1] - hubQ4[1]) >> 4) * 4;
}

function selectJunctionIndex(
  q4Pts: readonly (readonly [number, number])[],
  hubQ4: readonly [number, number],
  mapSize: number,
): number {
  let bestIdx = q4Pts.length >> 1;
  let bestScore = 0x3fffffff;
  const iMin = Math.min(q4Pts.length - 1, Math.max(24, ((q4Pts.length * 2) / 10) | 0));
  const iMax = Math.max(iMin + 1, ((q4Pts.length * 8) / 10) | 0);
  for (let i = iMin; i < iMax; i++) {
    const score = scoreJunctionCandidate(q4Pts, i, hubQ4, mapSize);
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function markQ4Avoid(
  avoid: Int32Array,
  pts: readonly (readonly [number, number])[],
  exemptX: number,
  exemptY: number,
): void {
  for (let i = 0; i < pts.length; i += 2) {
    const pt = pts[i];
    if (!pt) continue;
    const cx = pt[0] >> 6;
    const cy = pt[1] >> 6;
    if (ihypot(cx - exemptX, cy - exemptY) > 4) addCoarseAvoidHalo(avoid, cx, cy, 5, 650);
  }
}

function clearAvoidSquare(avoid: Int32Array, cx: number, cy: number, rad: number): void {
  const x0 = Math.max(0, cx - rad);
  const x1 = Math.min(COARSE_SIZE - 1, cx + rad);
  const y0 = Math.max(0, cy - rad);
  const y1 = Math.min(COARSE_SIZE - 1, cy + rad);
  for (let yy = y0; yy <= y1; yy++) {
    for (let xx = x0; xx <= x1; xx++) avoid[(yy << 6) | xx] = 0;
  }
}

function buildJoinStub(
  joinPt: readonly [number, number],
  ent: EntryStubInfo,
  mainIsHoriz: boolean,
  mapSize: number,
): [number, number][] {
  const entStart = ent.stub[0] ?? [0, 0];
  const nDx = mainIsHoriz ? 0 : entStart[0] >= joinPt[0] ? 1 : -1;
  const nDy = mainIsHoriz ? (entStart[1] >= joinPt[1] ? 1 : -1) : 0;
  const joinStub: [number, number][] = [];
  for (let d = 0; d <= 16; d += 2) {
    const jx = Math.max(16 * 8, Math.min(16 * (mapSize - 8), joinPt[0] + nDx * d * 16));
    const jy = Math.max(16 * 8, Math.min(16 * (mapSize - 8), joinPt[1] + nDy * d * 16));
    joinStub.push([jx, jy]);
  }
  return joinStub;
}

interface ConfluenceOutput {
  riverLinesQ4: [number, number][][];
  riverLinesTile: [number, number][][];
  junctionCenters: [number, number][];
}

function routeSingleConfluenceBranch(
  env: RiverRoutingEnv,
  ent: EntryStubInfo,
  joinInfo: {
    joinPt: readonly [number, number];
    mainIsHoriz: boolean;
    baseCx: number;
    baseCy: number;
  },
  branchAvoid: Int32Array,
  out: ConfluenceOutput,
): void {
  const joinStub = buildJoinStub(joinInfo.joinPt, ent, joinInfo.mainIsHoriz, env.mapSize);
  const tipJ = joinStub[joinStub.length - 1] ?? joinInfo.joinPt;
  const tipCx = Math.max(3, Math.min(60, tipJ[0] >> 6));
  const tipCy = Math.max(3, Math.min(60, tipJ[1] >> 6));

  const localAvoid = branchAvoid.slice();
  clearAvoidSquare(localAvoid, tipCx, tipCy, 4);
  const pb = routeCoarse64([ent.cx, ent.cy], [tipCx, tipCy], env.wk, localAvoid);
  if (!pb) return;
  const bUp = upsampleAndSmooth({
    coarsePath: pb,
    startStub: ent.stub,
    endStub: joinStub,
    rng: env.rng,
    mapSize: env.mapSize,
    waterForbidden: env.waterForbidden,
  });
  out.riverLinesQ4.push(bUp.q4Pts);
  out.riverLinesTile.push(bUp.tilePts);
  markQ4Avoid(branchAvoid, bUp.q4Pts, joinInfo.baseCx, joinInfo.baseCy);
}

function routeConfluenceBranches(
  env: RiverRoutingEnv,
  entries: readonly EntryStubInfo[],
  mainUp: RoutedRiverLine,
  hubQ4: readonly [number, number],
  out: ConfluenceOutput,
): void {
  const bestJoinIdx = selectJunctionIndex(mainUp.q4Pts, hubQ4, env.mapSize);
  const joinPt = mainUp.q4Pts[bestJoinIdx] ?? [env.mapSize * 8, env.mapSize * 8];
  out.junctionCenters.push([joinPt[0] >> 4, joinPt[1] >> 4]);
  const jpPrev = mainUp.q4Pts[Math.max(0, bestJoinIdx - 8)] ?? joinPt;
  const jpNext = mainUp.q4Pts[Math.min(mainUp.q4Pts.length - 1, bestJoinIdx + 8)] ?? joinPt;
  const mainIsHoriz = Math.abs(jpNext[0] - jpPrev[0]) >= Math.abs(jpNext[1] - jpPrev[1]);

  const branchAvoid = new Int32Array(COARSE_CELLS);
  const baseCx = Math.max(4, Math.min(59, joinPt[0] >> 6));
  const baseCy = Math.max(4, Math.min(59, joinPt[1] >> 6));
  markQ4Avoid(branchAvoid, mainUp.q4Pts, baseCx, baseCy);

  for (let k = 2; k < entries.length; k++) {
    const ent = entries[k];
    if (ent)
      routeSingleConfluenceBranch(
        env,
        ent,
        { joinPt, mainIsHoriz, baseCx, baseCy },
        branchAvoid,
        out,
      );
  }
}

function routeConfluenceEntries(
  env: RiverRoutingEnv,
  entries: EntryStubInfo[],
  out: ConfluenceOutput,
): void {
  prioritizeOppositeEntries(entries);
  const e0 = entries[0];
  const e1 = entries[1];
  if (!e0 || !e1) return;

  const [hx, hy] = pickRoomyCoarsePoint(env.wk.blocked64, env.slotSeed, [32, 32], [0, 14]);
  const hubQ4: [number, number] = [(hx * 4 + 2) * 16, (hy * 4 + 2) * 16];
  const pA = routeCoarse64([e0.cx, e0.cy], [hx, hy], env.wk, null);
  const avoidA = new Int32Array(COARSE_CELLS);
  if (pA) {
    for (const pt of pA) {
      if (ihypot(pt[0] - hx, pt[1] - hy) > 5) addCoarseAvoidHalo(avoidA, pt[0], pt[1], 5, 500);
    }
  }
  const pB = routeCoarse64([hx, hy], [e1.cx, e1.cy], env.wk, avoidA);
  if (!pA || !pB) return;

  const mainUp = upsampleAndSmooth({
    coarsePath: pA.concat(pB.slice(1)),
    startStub: e0.stub,
    endStub: e1.stub,
    rng: env.rng,
    mapSize: env.mapSize,
    waterForbidden: env.waterForbidden,
  });
  out.riverLinesQ4.push(mainUp.q4Pts);
  out.riverLinesTile.push(mainUp.tilePts);
  routeConfluenceBranches(env, entries, mainUp, hubQ4, out);
}

function buildWaterForbiddenMask(slot: CountrySlot, wk: RiverWorkBuffers, n: number): Uint8Array {
  const nn = n * n;
  const waterForbidden = new Uint8Array(nn);
  for (let t = 0; t < nn; t++) {
    if (u8(wk.water, t) === WATER_SEA || u8(wk.protectedMask, t) !== 0) waterForbidden[t] = 1;
  }
  if (slot.coastal) {
    computeChebyshevDist((t) => u8(wk.water, t) === WATER_SEA, n, wk.riverDist, wk.bfsQueue, 16);
    for (let t = 0; t < nn; t++) {
      if (u16(wk.riverDist, t) <= 8) waterForbidden[t] = 1;
    }
  }
  return waterForbidden;
}

/** 规划并光栅化单块位置内的全部通航河道与精确边界河口。 */
export function runRiverStage(input: Omit<RiverRoutingEnv, 'waterForbidden'>): RiverStageResult {
  const { mapSize: n, slot, wk, riverWidth } = input;
  const env: RiverRoutingEnv = { ...input, waterForbidden: buildWaterForbiddenMask(slot, wk, n) };
  const entries = prepareCoarseGrid(env);

  const riverLinesQ4: [number, number][][] = [];
  const riverLinesTile: [number, number][][] = [];
  const junctionCenters: [number, number][] = [];
  let sourceLakeTip: SourceLakeTip | null = null;

  if (entries.length === 1 && entries[0]) {
    sourceLakeTip = routeSingleEntry(env, entries[0], riverLinesQ4, riverLinesTile);
  } else if (entries.length === 2 && entries[0] && entries[1]) {
    const routed = routeBent(env, entries[0], entries[1], [0, 0], null);
    if (routed) {
      riverLinesQ4.push(routed.q4Pts);
      riverLinesTile.push(routed.tilePts);
    }
  } else if (entries.length >= 3) {
    routeConfluenceEntries(env, entries, { riverLinesQ4, riverLinesTile, junctionCenters });
  }

  for (const line of riverLinesQ4) rasterizeRiver(line, wk.water, wk.navigable, riverWidth, n);
  for (const entry of entries) stampExactEntryStub(entry.side, entry.offset, riverWidth, wk, n);
  return { riverLinesTile, junctionCenters, sourceLakeTip };
}

interface LakeLobe {
  x: number;
  y: number;
  r: number;
  sx: number;
  sy: number;
}

function buildLakeLobes(
  cx: number,
  cy: number,
  baseRadius: number,
  rng: Rng,
  mapSize: number,
): LakeLobe[] {
  const lobes: LakeLobe[] = [
    { x: cx, y: cy, r: baseRadius, sx: rng.nextRange(12, 20), sy: rng.nextRange(12, 20) },
  ];
  const extraLobes = rng.nextRange(1, 2);
  const baseAngle = rng.nextInt(256);
  for (let k = 0; k < extraLobes; k++) {
    const ang = (baseAngle + k * 96 + rng.nextRange(-24, 24)) & 255;
    const offDist = ((baseRadius * rng.nextRange(45, 70)) / 100) | 0;
    const lx = cx + mulQ16(cosQ16(ang), offDist);
    const ly = cy + mulQ16(sinQ16(ang), offDist);
    lobes.push({
      x: Math.max(20, Math.min(mapSize - 21, lx)),
      y: Math.max(20, Math.min(mapSize - 21, ly)),
      r: Math.max(8, ((baseRadius * rng.nextRange(55, 76)) / 100) | 0),
      sx: rng.nextRange(13, 19),
      sy: rng.nextRange(13, 19),
    });
  }
  return lobes;
}

function carveSingleLobe(
  lb: LakeLobe,
  lSeed: number,
  water: Uint8Array,
  forbidMask: Uint8Array,
  mapSize: number,
): number {
  const maxR = lb.r + 14;
  const y0 = Math.max(16, lb.y - maxR);
  const y1 = Math.min(mapSize - 17, lb.y + maxR);
  const x0 = Math.max(16, lb.x - maxR);
  const x1 = Math.min(mapSize - 17, lb.x + maxR);
  let count = 0;

  for (let y = y0; y <= y1; y++) {
    const sdy = ((y - lb.y) * lb.sy) >> 4;
    const row = y * mapSize;
    for (let x = x0; x <= x1; x++) {
      const t = row + x;
      if (u8(forbidMask, t) !== 0 || u8(water, t) !== WATER_NONE) continue;
      const n1 = valueNoise2D(lSeed, x, y, 4);
      const n2 = valueNoise2D((lSeed ^ 0x5c3a1) | 0, x, y, 3);
      const rMod = lb.r + (((n1 - 32768) * 8) >> 16) + (((n2 - 32768) * 3) >> 16);
      if (ihypot(((x - lb.x) * lb.sx) >> 4, sdy) <= rMod) {
        water[t] = WATER_LAKE;
        count++;
      }
    }
  }
  return count;
}

interface CarveLakeInput {
  cx: number;
  cy: number;
  baseRadius: number;
  lakeSeed: number;
  rng: Rng;
  water: Uint8Array;
  forbidMask: Uint8Array;
  mapSize: number;
}

function carveMultiLobeLake(input: CarveLakeInput): number {
  const lobes = buildLakeLobes(input.cx, input.cy, input.baseRadius, input.rng, input.mapSize);
  let count = 0;
  for (let li = 0; li < lobes.length; li++) {
    const lb = lobes[li];
    if (!lb) continue;
    const lSeed = (input.lakeSeed ^ Math.imul(li + 1, 0x45d9f3)) | 0;
    count += carveSingleLobe(lb, lSeed, input.water, input.forbidMask, input.mapSize);
  }
  return count;
}

function isLakeCoordNearEdge(
  slot: CountrySlot,
  coord: number,
  isY: boolean,
  mapSize: number,
  mtnPad: number,
): boolean {
  if (coord < 14 || coord >= mapSize - 14) return true;
  const loSide: EdgeDirection = isY ? 'N' : 'W';
  const hiSide: EdgeDirection = isY ? 'S' : 'E';
  if (slot.edges[loSide].type === 'mountain' && coord < mtnPad) return true;
  return slot.edges[hiSide].type === 'mountain' && coord >= mapSize - mtnPad;
}

function buildLakeForbidMask(
  slot: CountrySlot,
  baseMask: Uint8Array,
  mapSize: number,
  mtnPad: number,
  extraPred: (t: number) => boolean,
): Uint8Array {
  const out = baseMask.slice();
  for (let y = 0; y < mapSize; y++) {
    const r = y * mapSize;
    const badY = isLakeCoordNearEdge(slot, y, true, mapSize, mtnPad);
    for (let x = 0; x < mapSize; x++) {
      const t = r + x;
      if (badY || isLakeCoordNearEdge(slot, x, false, mapSize, mtnPad) || extraPred(t)) out[t] = 1;
    }
  }
  return out;
}

function protectLeafRiverBanks(
  forbid: Uint8Array,
  pts: readonly (readonly [number, number])[],
  riverWidth: number,
  mapSize: number,
): void {
  const keepEnd = Math.max(0, pts.length - 6);
  const halfPad = (riverWidth >> 1) + 6;
  for (let i = 0; i < keepEnd; i++) {
    const pt = pts[i];
    if (!pt) continue;
    const y0 = Math.max(0, pt[1] - halfPad);
    const y1 = Math.min(mapSize - 1, pt[1] + halfPad);
    const x0 = Math.max(0, pt[0] - halfPad);
    const x1 = Math.min(mapSize - 1, pt[0] + halfPad);
    for (let yy = y0; yy <= y1; yy++) {
      for (let xx = x0; xx <= x1; xx++) forbid[yy * mapSize + xx] = 1;
    }
  }
}

interface LakeStageInput {
  country: CountryLayout;
  slot: CountrySlot;
  mapSize: number;
  maxLevel: number;
  slopeRun: number;
  riverWidth: number;
  slotSeed: number;
  rng: Rng;
  wk: RiverWorkBuffers;
  riverResult: RiverStageResult;
}

function searchPrimaryLakeCenter(
  input: LakeStageInput,
  targetR: number,
): { x: number; y: number } | null {
  const { country, slot, mapSize: n, maxLevel, slopeRun, slotSeed, wk } = input;
  const originX = slot.gx * n;
  const originY = slot.gy * n;
  const minRiverClear = targetR + 12;
  const borderClear = Math.max(targetR + 14, maxLevel * slopeRun + targetR + 8);
  let best: { x: number; y: number } | null = null;
  let bestScore = -999999;

  for (let y = borderClear; y <= n - borderClear; y += 8) {
    const row = y * n;
    for (let x = borderClear; x <= n - borderClear; x += 8) {
      if (u16(wk.riverDist, row + x) < minRiverClear || u8(wk.water, row + x) !== WATER_NONE)
        continue;
      const valley =
        (65535 - valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + x, originY + y, 7)) >> 8;
      const score = valley + (hash2D(slotSeed ^ 0x29c4a7, x, y) & 511);
      if (score > bestScore) {
        bestScore = score;
        best = { x, y };
      }
    }
  }
  return best;
}

function searchFallbackLakeCenter(
  input: LakeStageInput,
  targetR: number,
): { x: number; y: number } | null {
  const { mapSize: n, slotSeed, wk } = input;
  const fallbackClear = Math.max(24, targetR + 8);
  let best: { x: number; y: number } | null = null;
  let bestScore = -999999;

  for (let y = fallbackClear; y <= n - fallbackClear; y += 6) {
    const row = y * n;
    for (let x = fallbackClear; x <= n - fallbackClear; x += 6) {
      const d = u16(wk.riverDist, row + x);
      if (d < 18 || u8(wk.water, row + x) !== WATER_NONE) continue;
      const score = Math.min(d, 40) * 4 + (hash2D(slotSeed ^ 0x61a2b, x, y) & 255);
      if (score > bestScore) {
        bestScore = score;
        best = { x, y };
      }
    }
  }
  return best;
}

function carveSourceLake(input: LakeStageInput, mtnPad: number, isHotInland: boolean): number {
  const tip = input.riverResult.sourceLakeTip;
  if (!tip) return 0;
  const { slot, mapSize: n, riverWidth, slotSeed, rng, wk } = input;
  const dirLen = ihypot(tip.dx, tip.dy) || 1;
  const baseR = isHotInland ? rng.nextRange(22, 27) : rng.nextRange(13, 17);
  const lx = Math.max(
    baseR + 10,
    Math.min(n - baseR - 11, tip.x + (((tip.dx * (baseR + 2)) / dirLen) | 0)),
  );
  const ly = Math.max(
    baseR + 10,
    Math.min(n - baseR - 11, tip.y + (((tip.dy * (baseR + 2)) / dirLen) | 0)),
  );
  const srcForbid = buildLakeForbidMask(
    slot,
    wk.protectedMask,
    n,
    mtnPad,
    (t) => u8(wk.water, t) === WATER_SEA,
  );
  const mainLine = input.riverResult.riverLinesTile[0];
  if (mainLine) protectLeafRiverBanks(srcForbid, mainLine, riverWidth, n);
  return carveMultiLobeLake({
    cx: lx,
    cy: ly,
    baseRadius: baseR,
    lakeSeed: (slotSeed ^ 0x51b2a) | 0,
    rng,
    water: wk.water,
    forbidMask: srcForbid,
    mapSize: n,
  });
}

function carveInlandLake(input: LakeStageInput, mtnPad: number, isHotInland: boolean): number {
  const targetR = isHotInland ? input.rng.nextRange(22, 28) : input.rng.nextRange(15, 20);
  const center =
    searchPrimaryLakeCenter(input, targetR) ?? searchFallbackLakeCenter(input, targetR);
  if (!center) return 0;
  const lakeForbid = buildLakeForbidMask(
    input.slot,
    input.wk.protectedMask,
    input.mapSize,
    mtnPad,
    (t) => u16(input.wk.riverDist, t) <= 9,
  );
  return carveMultiLobeLake({
    cx: center.x,
    cy: center.y,
    baseRadius: targetR,
    lakeSeed: (input.slotSeed ^ 0x883c1) | 0,
    rng: input.rng,
    water: input.wk.water,
    forbidMask: lakeForbid,
    mapSize: input.mapSize,
  });
}

/** 雕刻源头湖与气候所需的自然多瓣内陆大湖，返回总湖泊格数。 */
export function runLakeStage(input: LakeStageInput): number {
  const { slot, mapSize: n, maxLevel, slopeRun, rng, wk } = input;
  computeChebyshevDist(
    (t) => u8(wk.water, t) === WATER_RIVER || u8(wk.water, t) === WATER_SEA,
    n,
    wk.riverDist,
    wk.bfsQueue,
    72,
  );

  const mtnPad = maxLevel * slopeRun + 8;
  const isHotInland = slot.climate === 'hot' && !slot.coastal;
  let lakeTilesCount = carveSourceLake(input, mtnPad, isHotInland);

  const needLake =
    (slot.climate === 'temperate' && lakeTilesCount < 650) ||
    (isHotInland && lakeTilesCount < 1350) ||
    (slot.climate === 'cold' && lakeTilesCount === 0 && rng.nextInt(100) < 30);

  if (needLake) lakeTilesCount += carveInlandLake(input, mtnPad, isHotInland);
  return lakeTilesCount;
}
