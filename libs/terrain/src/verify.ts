import {
  HEIGHT_LEVELS,
  MAP_SIZE,
  MAX_BRIDGE_SPAN,
  MAX_BRIDGEABLE_GAP,
  MIN_BUILDABLE_RATIO_BPS,
  MIN_SHARED_EDGE_BUILDABLE_SPAN,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
  decodeSurfaceWater,
  isEdgeCellBuildable,
  isNavigableTile,
  unpackNavigableBits,
} from './codec';
import type { EdgeDirection, TerrainData } from './codec';
import { DIRS } from './country';
import type { CountryLayout, CountrySlot } from './country';
import { i32, u16, u8 } from './fixed';

/** 地块形状编码：平地。 */
export const SHAPE_FLAT = 0;
/** 地块形状编码：直坡。 */
export const SHAPE_RAMP = 1;
/** 地块形状编码：角坡。 */
export const SHAPE_CORNER = 2;
/** 地块形状编码：鞍形（线路不可通过）。 */
export const SHAPE_SADDLE = 3;

/** 8 方向增量表：前 4 个正交，后 4 个对角。 */
export const DIR8: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
  [1, -1],
  [1, 1],
  [-1, 1],
  [-1, -1],
];

const BRIDGE_AXES: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

const SHAPE_TABLE = new Uint8Array([
  SHAPE_FLAT,
  SHAPE_CORNER,
  SHAPE_CORNER,
  SHAPE_RAMP,
  SHAPE_CORNER,
  SHAPE_SADDLE,
  SHAPE_RAMP,
  SHAPE_CORNER,
  SHAPE_CORNER,
  SHAPE_RAMP,
  SHAPE_SADDLE,
  SHAPE_CORNER,
  SHAPE_RAMP,
  SHAPE_CORNER,
  SHAPE_CORNER,
  SHAPE_FLAT,
]);

/** 独立验收器的全部阈值参数。 */
export interface VerifyParams {
  mapSize: number;
  heightLevels: number;
  slopeRun: number;
  riverWidth: number;
  maxBridgeSpan: number;
  maxBridgeInterval: number;
  minEdgeBuildableSpan: number;
  minBuildableRatioBps: number;
  waterfrontFlatSize: number;
  largeLakeMinTiles: number;
  temperateLakeMinTiles: number;
  coastalSeaMinTiles: number;
}

/** 256×256 定型验收参数（对齐 ADR-0001 与 ADR-0009）。 */
export const DEFAULT_VERIFY_PARAMS: Readonly<VerifyParams> = {
  mapSize: MAP_SIZE,
  heightLevels: HEIGHT_LEVELS,
  slopeRun: SLOPE_RUN_TILES,
  riverWidth: NAVIGABLE_RIVER_WIDTH,
  maxBridgeSpan: MAX_BRIDGE_SPAN,
  maxBridgeInterval: MAX_BRIDGEABLE_GAP,
  minEdgeBuildableSpan: MIN_SHARED_EDGE_BUILDABLE_SPAN,
  minBuildableRatioBps: MIN_BUILDABLE_RATIO_BPS,
  waterfrontFlatSize: 6,
  largeLakeMinTiles: 1200,
  temperateLakeMinTiles: 400,
  coastalSeaMinTiles: 400,
};

/** 验收器可直接读取的地形输入。 */
export interface VerifiableSlotTerrain {
  heights: Uint8Array;
  surface: Uint8Array;
  navigable: Uint8Array;
  edgeBuildableBits: Uint8Array;
  riverLines?: readonly (readonly (readonly [number, number])[])[];
}

/** 验收采样到的平地建筑位。 */
export interface PadSample {
  x: number;
  y: number;
  w: number;
  d: number;
  height: number;
}

/** 河流观感指标（纯整数）。 */
export interface RiverLookMetrics {
  totalTiles: number;
  sharp: number;
  /** 每 100 格明显直角数的千分比（例如 12 表示 0.012 个/100 格）。 */
  sharpPer100Milli: number;
  loops: number;
  maxStraight: number;
}

/** 单块地形 15 项独立验收的详细指标。 */
export interface VerifySlotMetrics {
  rangeViolations: number;
  slopeViolations: number;
  stepViolations: number;
  waterLevelViolations: number;
  riverbankSaddles: number;
  saddleTiles: number;
  flatTiles: number;
  slopeTiles: number;
  buildableTiles: number;
  buildableRatioBps: number;
  waterTiles: number;
  riverTiles: number;
  lakeTiles: number;
  seaTiles: number;
  forestTiles: number;
  mineralTiles: number;
  hillTiles: number;
  mountainTiles: number;
  peakTiles: number;
  navTiles: number;
  checkedCrossSections: number;
  maxBestSpan: number;
  maxOrthoSpan: number;
  maxNonJunctionOrthoSpan: number;
  maxFlatSpan: number;
  maxBridgeGap: number;
  unbridgeableCrossSections: number;
  mainComponentRatioBps: number;
  secondCompFlat: number;
  isolatedIslandsOver25: number;
  edgeSpanFailures: number;
  edgeInwardViolations: number;
  unreachableEdgeTiles: number;
  edgeMaxRuns: Record<EdgeDirection, number>;
  waterfront6x6Count: number;
  riverPort3x2Count: number;
  seaPort4x4Count: number;
  climateRewardOk: boolean;
  riverLook: RiverLookMetrics;
}

/** 单块验收代表性采样点。 */
export interface VerifySlotSamples {
  bridgeSites: [number, number, number, number][];
  waterfront6x6: PadSample | null;
  climateReward: PadSample | null;
  riverPort3x2: PadSample | null;
  seaPort4x4: PadSample | null;
}

/** 单块地形独立验收报告。 */
export interface VerifySlotReport {
  ok: boolean;
  failures: string[];
  metrics: VerifySlotMetrics;
  samples: VerifySlotSamples;
}

/** 整地区/整国家跨块接缝与通航水网验收报告。 */
export interface VerifyCountryReport {
  ok: boolean;
  totalSlots: number;
  slotsReached: number;
  unreachedSlotIds: number[];
  seamPairsChecked: number;
  heightSeamViolations: number;
  waterSeamViolations: number;
  navSeamViolations: number;
  edgeBuildableMismatch: number;
}

/** 计算指定格 (x, y) 的地形形状编码（0平/1直坡/2角坡/3鞍形）。 */
export function tileShapeKind(heights: Uint8Array, v: number, x: number, y: number): number {
  const i0 = y * v + x;
  const a = u8(heights, i0);
  const b = u8(heights, i0 + 1);
  const c = u8(heights, i0 + v + 1);
  const d = u8(heights, i0 + v);
  const lo = Math.min(a, b, c, d);
  const da = a - lo;
  const db = b - lo;
  const dc = c - lo;
  const dd = d - lo;
  if (da > 1 || db > 1 || dc > 1 || dd > 1) return SHAPE_SADDLE;
  return u8(SHAPE_TABLE, (da << 3) | (db << 2) | (dc << 1) | dd);
}

function samplePolyline(
  pts: readonly (readonly [number, number])[],
): (readonly [number, number])[] {
  const samples: (readonly [number, number])[] = [];
  let last: readonly [number, number] | null = null;
  for (const p of pts) {
    if (p[0] !== last?.[0] || p[1] !== last[1]) {
      samples.push(p);
      last = p;
    }
  }
  return samples;
}

function isSharpTurnAt(
  samples: readonly (readonly [number, number])[],
  i: number,
  k: number,
): boolean {
  const a = samples[i - k];
  const b = samples[i];
  const c = samples[i + k];
  if (!a || !b || !c) return false;
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const vx = c[0] - b[0];
  const vy = c[1] - b[1];
  const u2 = ux * ux + uy * uy;
  const v2 = vx * vx + vy * vy;
  const dot = ux * vx + uy * vy;
  return u2 > 0 && v2 > 0 && (dot <= 0 || dot * dot * 10_000 < u2 * v2 * 1170);
}

function countSharpTurns(samples: readonly (readonly [number, number])[]): number {
  const k = 6;
  let sharp = 0;
  let inSharp = false;
  for (let i = k; i < samples.length - k; i++) {
    if (isSharpTurnAt(samples, i, k)) {
      if (!inSharp) sharp++;
      inSharp = true;
    } else {
      inSharp = false;
    }
  }
  return sharp;
}

function countLoops(samples: readonly (readonly [number, number])[]): number {
  let loops = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i];
    if (!a) continue;
    for (let j = i + 36; j < samples.length; j++) {
      const b = samples[j];
      if (!b) continue;
      const dx = a[0] - b[0];
      const dy = a[1] - b[1];
      if (dx * dx + dy * dy < 144) {
        loops++;
        i = j;
        break;
      }
    }
  }
  return loops;
}

function chordExceedsOneTile(
  samples: readonly (readonly [number, number])[],
  start: number,
  end: number,
): boolean {
  const a = samples[start];
  const b = samples[end];
  if (!a || !b) return false;
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const segLenSq = abx * abx + aby * aby;
  if (segLenSq <= 0) return false;
  for (let m = start + 1; m < end; m++) {
    const mid = samples[m];
    if (!mid) continue;
    const cross = abx * (a[1] - mid[1]) - (a[0] - mid[0]) * aby;
    if (cross * cross > segLenSq) return true;
  }
  return false;
}

function measureMaxStraight(samples: readonly (readonly [number, number])[]): number {
  let maxStraight = 0;
  let start = 0;
  for (let i = 2; i < samples.length; i++) {
    if (chordExceedsOneTile(samples, start, i)) start = i - 1;
    if (i - start > maxStraight) maxStraight = i - start;
  }
  return maxStraight;
}

/** 计算河流观感指标（回环、明显直角与最长直段，纯整数无浮点）。 */
export function measureRiverLook(
  riverLines?: readonly (readonly (readonly [number, number])[])[],
): RiverLookMetrics {
  if (!riverLines?.length) {
    return { totalTiles: 0, sharp: 0, sharpPer100Milli: 0, loops: 0, maxStraight: 0 };
  }
  let totalTiles = 0;
  let totalSharp = 0;
  let totalLoops = 0;
  let maxStraight = 0;

  for (const pts of riverLines) {
    if (pts.length < 3) continue;
    const samples = samplePolyline(pts);
    totalTiles += samples.length;
    totalSharp += countSharpTurns(samples);
    totalLoops += countLoops(samples);
    maxStraight = Math.max(maxStraight, measureMaxStraight(samples));
  }

  return {
    totalTiles,
    sharp: totalSharp,
    sharpPer100Milli: totalTiles > 0 ? Math.trunc((totalSharp * 100_000) / totalTiles) : 0,
    loops: totalLoops,
    maxStraight,
  };
}

interface VerifyContext {
  n: number;
  v: number;
  maxLevel: number;
  slopeRun: number;
  mountainThresh: number;
  heights: Uint8Array;
  surface: Uint8Array;
  navigable: Uint8Array;
  edgeBuildableBits: Uint8Array;
  shape: Uint8Array;
  water: Uint8Array;
  visited: Uint8Array;
  compId: Int32Array;
  queue: Int32Array;
  flatRunX: Uint16Array;
  touchMask: Uint8Array;
}

function createVerifyContext(data: VerifiableSlotTerrain, params: VerifyParams): VerifyContext {
  const n = params.mapSize;
  const nn = n * n;
  const maxLevel = params.heightLevels - 1;
  return {
    n,
    v: n + 1,
    maxLevel,
    slopeRun: params.slopeRun,
    mountainThresh: Math.max(1, maxLevel - 1),
    heights: data.heights,
    surface: data.surface,
    navigable: data.navigable,
    edgeBuildableBits: data.edgeBuildableBits,
    shape: new Uint8Array(nn),
    water: new Uint8Array(nn),
    visited: new Uint8Array(nn),
    compId: new Int32Array(nn),
    queue: new Int32Array(nn * 8),
    flatRunX: new Uint16Array(nn),
    touchMask: new Uint8Array(nn),
  };
}

function checkDiffViolates(a: number, b: number): number {
  const d = a - b;
  return d > 1 || d < -1 ? 1 : 0;
}

function countStep2RowViolations(
  heights: Uint8Array,
  rowOffset: number,
  x: number,
  v: number,
  val: number,
): number {
  let bad = 0;
  const xMin = Math.max(0, x - 2);
  const xMax = Math.min(v - 1, x + 2);
  for (let nx = xMin; nx <= xMax; nx++) {
    bad += checkDiffViolates(val, u8(heights, rowOffset + nx));
  }
  return bad;
}

function countStep2ViolationsAt(heights: Uint8Array, v: number, x: number, y: number): number {
  const row = y * v;
  const val = u8(heights, row + x);
  let bad = x + 2 < v ? checkDiffViolates(val, u8(heights, row + x + 2)) : 0;
  if (y + 1 < v) {
    const nr = row + v;
    if (x + 2 < v) bad += checkDiffViolates(val, u8(heights, nr + x + 2));
    if (x >= 2) bad += checkDiffViolates(val, u8(heights, nr + x - 2));
  }
  if (y + 2 < v) bad += countStep2RowViolations(heights, row + 2 * v, x, v, val);
  return bad;
}

function countSlopeViolationsAt(heights: Uint8Array, v: number, x: number, y: number): number {
  const row = y * v;
  const val = u8(heights, row + x);
  let bad = x + 1 < v ? checkDiffViolates(val, u8(heights, row + x + 1)) : 0;
  if (y + 1 < v) {
    const nr = row + v;
    bad += checkDiffViolates(val, u8(heights, nr + x));
    if (x + 1 < v) bad += checkDiffViolates(val, u8(heights, nr + x + 1));
    if (x > 0) bad += checkDiffViolates(val, u8(heights, nr + x - 1));
  }
  return bad;
}

function checkHeightsAndSlopes(ctx: VerifyContext): {
  rangeViolations: number;
  slopeViolations: number;
  stepViolations: number;
} {
  const { heights, v, maxLevel, slopeRun } = ctx;
  let rangeViolations = 0;
  let slopeViolations = 0;
  let stepViolations = 0;

  for (let y = 0; y < v; y++) {
    const row = y * v;
    for (let x = 0; x < v; x++) {
      if (u8(heights, row + x) > maxLevel) rangeViolations++;
      slopeViolations += countSlopeViolationsAt(heights, v, x, y);
      if (slopeRun === 2) stepViolations += countStep2ViolationsAt(heights, v, x, y);
    }
  }
  return { rangeViolations, slopeViolations, stepViolations };
}

interface SurfaceStats {
  waterLevelViolations: number;
  flatTiles: number;
  slopeTiles: number;
  saddleTiles: number;
  riverTiles: number;
  lakeTiles: number;
  seaTiles: number;
  forestTiles: number;
  mineralTiles: number;
  hillTiles: number;
  mountainTiles: number;
  peakTiles: number;
  navTiles: number;
}

function isWaterTileFlatZero(heights: Uint8Array, v: number, x: number, y: number): boolean {
  const vr = y * v;
  return (
    u8(heights, vr + x) === 0 &&
    u8(heights, vr + x + 1) === 0 &&
    u8(heights, vr + v + x) === 0 &&
    u8(heights, vr + v + x + 1) === 0
  );
}

function recordWaterTile(st: SurfaceStats, w: number, flatZero: boolean): void {
  if (w === WATER_RIVER) st.riverTiles++;
  else if (w === WATER_LAKE) st.lakeTiles++;
  else if (w === WATER_SEA) st.seaTiles++;
  if (!flatZero) st.waterLevelViolations++;
}

function nextFlatRunLength(
  ctx: VerifyContext,
  x: number,
  vRow: number,
  t: number,
  h0: number,
): number {
  const prevRun = x > 0 ? u16(ctx.flatRunX, t - 1) : 0;
  return prevRun > 0 && u8(ctx.heights, vRow + x - 1) === h0 ? prevRun + 1 : 1;
}

function recordLandTile(
  ctx: VerifyContext,
  st: SurfaceStats,
  x: number,
  y: number,
  tileInfo: { s: number; k: number; t: number },
): number {
  const { s, k, t } = tileInfo;
  const vRow = y * ctx.v;
  const h0 = u8(ctx.heights, vRow + x);
  if ((s & 4) !== 0) st.forestTiles++;
  if (((s >> 3) & 7) !== 0) st.mineralTiles++;
  if (h0 >= 2) st.hillTiles++;
  if (h0 >= ctx.mountainThresh) st.mountainTiles++;
  if (h0 >= ctx.maxLevel) st.peakTiles++;

  if (k === SHAPE_FLAT) {
    st.flatTiles++;
    return nextFlatRunLength(ctx, x, vRow, t, h0);
  }
  if (k === SHAPE_SADDLE) st.saddleTiles++;
  else st.slopeTiles++;
  return 0;
}

function classifySurfaceAndShapes(ctx: VerifyContext): SurfaceStats {
  const { n, v, heights, surface, navigable, water, shape, flatRunX } = ctx;
  const st: SurfaceStats = {
    waterLevelViolations: 0,
    flatTiles: 0,
    slopeTiles: 0,
    saddleTiles: 0,
    riverTiles: 0,
    lakeTiles: 0,
    seaTiles: 0,
    forestTiles: 0,
    mineralTiles: 0,
    hillTiles: 0,
    mountainTiles: 0,
    peakTiles: 0,
    navTiles: 0,
  };

  for (let y = 0; y < n; y++) {
    const row = y * n;
    for (let x = 0; x < n; x++) {
      const t = row + x;
      const s = u8(surface, t);
      const w = decodeSurfaceWater(s);
      water[t] = w;
      const k = tileShapeKind(heights, v, x, y);
      shape[t] = k;
      if (u8(navigable, t) !== 0) st.navTiles++;

      if (w !== WATER_NONE) {
        recordWaterTile(st, w, isWaterTileFlatZero(heights, v, x, y));
        flatRunX[t] = 0;
      } else {
        flatRunX[t] = recordLandTile(ctx, st, x, y, { s, k, t });
      }
    }
  }
  return st;
}

function neighborTouchBit(ctx: VerifyContext, nx: number, ny: number): number {
  const nt = ny * ctx.n + nx;
  const nw = u8(ctx.water, nt);
  if (nw === WATER_RIVER && u8(ctx.navigable, nt) !== 0) return 1;
  if (nw === WATER_LAKE) return 2;
  if (nw === WATER_SEA) return 4;
  if (nw === WATER_NONE && u8(ctx.heights, ny * ctx.v + nx) >= ctx.mountainThresh) return 8;
  return 0;
}

function tileTouchMaskAt(ctx: VerifyContext, x: number, y: number): number {
  let mask = 0;
  for (let d = 0; d < 4; d++) {
    const dir = DIR8[d];
    if (!dir) continue;
    const nx = x + dir[0];
    const ny = y + dir[1];
    if (nx >= 0 && nx < ctx.n && ny >= 0 && ny < ctx.n) {
      mask |= neighborTouchBit(ctx, nx, ny);
    }
  }
  return mask;
}

function computeTouchMask(ctx: VerifyContext): number {
  const { n, water, shape, touchMask } = ctx;
  touchMask.fill(0);
  let riverbankSaddles = 0;

  for (let y = 0; y < n; y++) {
    const row = y * n;
    for (let x = 0; x < n; x++) {
      const t = row + x;
      if (u8(water, t) !== WATER_NONE) continue;
      const mask = tileTouchMaskAt(ctx, x, y);
      touchMask[t] = mask;
      if ((mask & 1) !== 0 && u8(shape, t) === SHAPE_SADDLE) riverbankSaddles++;
    }
  }
  return riverbankSaddles;
}

function walkRiverAxis(
  ctx: VerifyContext,
  startX: number,
  startY: number,
  step: readonly [number, number],
  maxSearch: number,
): { ok: boolean; dist: number; landX: number; landY: number } {
  const { n, water } = ctx;
  let dist = 0;
  let x = startX + step[0];
  let y = startY + step[1];
  while (dist < maxSearch && x >= 0 && x < n && y >= 0 && y < n) {
    const w = u8(water, y * n + x);
    if (w === WATER_RIVER) {
      dist++;
      x += step[0];
      y += step[1];
    } else {
      return { ok: w === WATER_NONE, dist, landX: x, landY: y };
    }
  }
  return { ok: false, dist, landX: x, landY: y };
}

interface CrossSectionInfo {
  bestSpan: number;
  orthoSpan: number;
  bestFlatSpan: number;
  flatBridgeAxis: number;
}

function evaluateBridgeAxis(
  ctx: VerifyContext,
  px: number,
  py: number,
  axis: readonly [number, number],
  maxSearch: number,
): { span: number; flatEqual: boolean } | null {
  const pos = walkRiverAxis(ctx, px, py, axis, maxSearch);
  if (!pos.ok) return null;
  const neg = walkRiverAxis(ctx, px, py, [-axis[0], -axis[1]], maxSearch);
  if (!neg.ok) return null;

  const s1 = u8(ctx.shape, pos.landY * ctx.n + pos.landX);
  const s2 = u8(ctx.shape, neg.landY * ctx.n + neg.landX);
  if (s1 === SHAPE_SADDLE || s2 === SHAPE_SADDLE) return null;

  const sameH =
    u8(ctx.heights, pos.landY * ctx.v + pos.landX) ===
    u8(ctx.heights, neg.landY * ctx.v + neg.landX);
  return {
    span: 1 + pos.dist + neg.dist,
    flatEqual: s1 === SHAPE_FLAT && s2 === SHAPE_FLAT && sameH,
  };
}

function inspectRiverCrossSection(
  ctx: VerifyContext,
  px: number,
  py: number,
  maxSearch: number,
): CrossSectionInfo {
  let bestSpan = 999;
  let orthoSpan = 999;
  let bestFlatSpan = 999;
  let flatBridgeAxis = -1;

  for (let a = 0; a < BRIDGE_AXES.length; a++) {
    const axis = BRIDGE_AXES[a];
    if (!axis) continue;
    const evalRes = evaluateBridgeAxis(ctx, px, py, axis, maxSearch);
    if (!evalRes) continue;
    if (evalRes.span < bestSpan) bestSpan = evalRes.span;
    if (a < 2 && evalRes.span < orthoSpan) orthoSpan = evalRes.span;
    if (evalRes.flatEqual && evalRes.span < bestFlatSpan) {
      bestFlatSpan = evalRes.span;
      flatBridgeAxis = a;
    }
  }
  return { bestSpan, orthoSpan, bestFlatSpan, flatBridgeAxis };
}

function isNearLakeOrSea(ctx: VerifyContext, px: number, py: number): boolean {
  const { n, water } = ctx;
  const y0 = Math.max(0, py - 3);
  const y1 = Math.min(n - 1, py + 3);
  const x0 = Math.max(0, px - 3);
  const x1 = Math.min(n - 1, px + 3);
  for (let yy = y0; yy <= y1; yy++) {
    const r = yy * n;
    for (let xx = x0; xx <= x1; xx++) {
      const ww = u8(water, r + xx);
      if (ww === WATER_LAKE || ww === WATER_SEA) return true;
    }
  }
  return false;
}

function isNearJunction(
  px: number,
  py: number,
  junctionPts: readonly (readonly [number, number])[],
): boolean {
  for (const jp of junctionPts) {
    const dx = px - jp[0];
    const dy = py - jp[1];
    if (dx * dx + dy * dy <= 64) return true;
  }
  return false;
}

interface BridgeAuditResult {
  checkedCrossSections: number;
  maxBestSpan: number;
  maxOrthoSpan: number;
  maxNonJunctionOrthoSpan: number;
  maxFlatSpan: number;
  maxBridgeGap: number;
  unbridgeableCrossSections: number;
  sampleBridgeSites: [number, number, number, number][];
}

function auditRiverBridges(
  ctx: VerifyContext,
  riverLines: readonly (readonly (readonly [number, number])[])[] | undefined,
  maxBridgeSpan: number,
): BridgeAuditResult {
  const res: BridgeAuditResult = {
    checkedCrossSections: 0,
    maxBestSpan: 0,
    maxOrthoSpan: 0,
    maxNonJunctionOrthoSpan: 0,
    maxFlatSpan: 0,
    maxBridgeGap: 0,
    unbridgeableCrossSections: 0,
    sampleBridgeSites: [],
  };
  if (!riverLines?.length) return res;

  const junctionPts: (readonly [number, number])[] = [];
  for (let li = 1; li < riverLines.length; li++) {
    const line = riverLines[li];
    const tailPt = line?.[line.length - 1];
    if (tailPt) junctionPts.push(tailPt);
  }

  for (const pts of riverLines) {
    auditSingleRiverLine(ctx, pts, junctionPts, maxBridgeSpan, res);
  }
  return res;
}

function isInsideRiverAuditMargin(px: number, py: number, n: number): boolean {
  return px >= 4 && px < n - 4 && py >= 4 && py < n - 4;
}

function shouldInspectRiverPoint(
  ctx: VerifyContext,
  pts: readonly (readonly [number, number])[],
  i: number,
): readonly [number, number] | null {
  const pt = pts[i];
  if (!pt) return null;
  const px = pt[0] | 0;
  const py = pt[1] | 0;
  if (!isInsideRiverAuditMargin(px, py, ctx.n)) return null;
  const t = py * ctx.n + px;
  if (u8(ctx.water, t) !== WATER_RIVER || u8(ctx.navigable, t) === 0) return null;
  if ((i < 8 || i >= pts.length - 10) && isNearLakeOrSea(ctx, px, py)) return null;
  return [px, py];
}

function auditSingleRiverLine(
  ctx: VerifyContext,
  pts: readonly (readonly [number, number])[],
  junctionPts: readonly (readonly [number, number])[],
  maxBridgeSpan: number,
  res: BridgeAuditResult,
): void {
  let gap = 0;
  let lastBridgeIdx = -999;

  for (let i = 0; i < pts.length; i++) {
    const coord = shouldInspectRiverPoint(ctx, pts, i);
    if (!coord) continue;
    const [px, py] = coord;

    res.checkedCrossSections++;
    const info = inspectRiverCrossSection(ctx, px, py, maxBridgeSpan + 10);
    updateBridgeMetrics(res, info, px, py, junctionPts);

    if (info.bestSpan > maxBridgeSpan) res.unbridgeableCrossSections++;
    if (info.bestFlatSpan <= maxBridgeSpan) {
      res.maxBridgeGap = Math.max(res.maxBridgeGap, gap);
      gap = 0;
      if (i - lastBridgeIdx >= 14) {
        res.sampleBridgeSites.push([px, py, info.flatBridgeAxis, info.bestFlatSpan]);
        lastBridgeIdx = i;
      }
    } else {
      gap++;
      res.maxBridgeGap = Math.max(res.maxBridgeGap, gap);
    }
  }
}

function updateBridgeMetrics(
  res: BridgeAuditResult,
  info: CrossSectionInfo,
  px: number,
  py: number,
  junctionPts: readonly (readonly [number, number])[],
): void {
  if (info.bestSpan < 999 && info.bestSpan > res.maxBestSpan) res.maxBestSpan = info.bestSpan;
  if (info.orthoSpan < 999 && info.orthoSpan > res.maxOrthoSpan) res.maxOrthoSpan = info.orthoSpan;
  if (
    info.orthoSpan < 999 &&
    !isNearJunction(px, py, junctionPts) &&
    info.orthoSpan > res.maxNonJunctionOrthoSpan
  ) {
    res.maxNonJunctionOrthoSpan = info.orthoSpan;
  }
  if (info.bestFlatSpan < 999 && info.bestFlatSpan > res.maxFlatSpan) {
    res.maxFlatSpan = info.bestFlatSpan;
  }
}

function enqueueReachableTile(
  ctx: VerifyContext,
  tileIdx: number,
  nd: number,
  cid: number,
  tailRef: { tail: number },
): void {
  const s = u8(ctx.shape, tileIdx);
  if (s === SHAPE_SADDLE) return;
  if (s === SHAPE_FLAT) {
    if (u8(ctx.visited, tileIdx) === 0) {
      ctx.visited[tileIdx] = 0xff;
      ctx.compId[tileIdx] = cid;
      ctx.queue[tailRef.tail++] = (tileIdx << 4) | 8;
    }
    return;
  }
  const bit = 1 << nd;
  const prevVis = u8(ctx.visited, tileIdx);
  if ((prevVis & bit) === 0) {
    ctx.visited[tileIdx] = prevVis | bit;
    if (i32(ctx.compId, tileIdx) < 0) ctx.compId[tileIdx] = cid;
    ctx.queue[tailRef.tail++] = (tileIdx << 4) | nd;
  }
}

function findBridgeLanding(
  ctx: VerifyContext,
  startX: number,
  startY: number,
  dir: readonly [number, number],
  maxBridgeSpan: number,
): number {
  const { n, water } = ctx;
  let span = 1;
  let bx = startX + dir[0];
  let by = startY + dir[1];
  while (bx >= 0 && bx < n && by >= 0 && by < n) {
    const bw = u8(water, by * n + bx);
    if (bw === WATER_RIVER) {
      span++;
      if (span > maxBridgeSpan) return -1;
      bx += dir[0];
      by += dir[1];
    } else {
      return bw === WATER_NONE && span <= maxBridgeSpan ? by * n + bx : -1;
    }
  }
  return -1;
}

function isDiagLandClear(
  ctx: VerifyContext,
  from: { x: number; y: number; nd: number },
  nx: number,
  ny: number,
): boolean {
  if (from.nd < 4) return true;
  return (
    u8(ctx.water, ny * ctx.n + from.x) === WATER_NONE &&
    u8(ctx.water, from.y * ctx.n + nx) === WATER_NONE
  );
}

function stepConnectivityDir(
  ctx: VerifyContext,
  from: { x: number; y: number; nd: number },
  cid: number,
  maxBridgeSpan: number,
  tailRef: { tail: number },
): void {
  const dir = DIR8[from.nd];
  if (!dir) return;
  const nx = from.x + dir[0];
  const ny = from.y + dir[1];
  if (nx < 0 || nx >= ctx.n || ny < 0 || ny >= ctx.n) return;

  const nt = ny * ctx.n + nx;
  const nw = u8(ctx.water, nt);
  if (nw === WATER_NONE) {
    if (isDiagLandClear(ctx, from, nx, ny)) enqueueReachableTile(ctx, nt, from.nd, cid, tailRef);
    return;
  }
  if (nw === WATER_RIVER) {
    const landTile = findBridgeLanding(ctx, nx, ny, dir, maxBridgeSpan);
    if (landTile >= 0) enqueueReachableTile(ctx, landTile, from.nd, cid, tailRef);
  }
}

function bfsLandComponent(
  ctx: VerifyContext,
  start: number,
  cid: number,
  maxBridgeSpan: number,
): number {
  const tailRef = { tail: 0 };
  let head = 0;
  let flatCount = 0;
  ctx.visited[start] = 0xff;
  ctx.compId[start] = cid;
  ctx.queue[tailRef.tail++] = (start << 4) | 8;

  while (head < tailRef.tail) {
    const state = i32(ctx.queue, head++);
    const t = state >>> 4;
    const inDir = state & 15;
    const x = t % ctx.n;
    const y = (t / ctx.n) | 0;
    const isFlat = inDir === 8;
    if (isFlat) flatCount++;

    const dStart = isFlat ? 0 : inDir;
    const dEnd = isFlat ? 7 : inDir;
    for (let nd = dStart; nd <= dEnd; nd++) {
      stepConnectivityDir(ctx, { x, y, nd }, cid, maxBridgeSpan, tailRef);
    }
  }
  return flatCount;
}

function checkLandConnectivity(
  ctx: VerifyContext,
  maxBridgeSpan: number,
): {
  mainComp: number;
  mainCompFlat: number;
  secondCompFlat: number;
  isolatedIslandsOver25: number;
} {
  ctx.visited.fill(0);
  ctx.compId.fill(-1);
  const nn = ctx.n * ctx.n;
  let nextComp = 0;
  let mainComp = -1;
  let mainCompFlat = 0;
  let secondCompFlat = 0;
  let isolatedIslandsOver25 = 0;

  for (let start = 0; start < nn; start++) {
    if (
      u8(ctx.water, start) !== WATER_NONE ||
      u8(ctx.shape, start) !== SHAPE_FLAT ||
      u8(ctx.visited, start) !== 0
    ) {
      continue;
    }
    const cid = nextComp++;
    const flatCount = bfsLandComponent(ctx, start, cid, maxBridgeSpan);
    const smaller = flatCount > mainCompFlat ? mainCompFlat : flatCount;
    if (smaller > secondCompFlat) secondCompFlat = smaller;
    if (smaller >= 25) isolatedIslandsOver25++;
    if (flatCount > mainCompFlat) {
      mainCompFlat = flatCount;
      mainComp = cid;
    }
  }
  return { mainComp, mainCompFlat, secondCompFlat, isolatedIslandsOver25 };
}

function inwardCellInvalid(
  ctx: VerifyContext,
  bx: number,
  by: number,
  idx: number,
  idy: number,
): boolean {
  for (let d = 1; d < 6; d++) {
    const it = (by + idy * d) * ctx.n + (bx + idx * d);
    if (u8(ctx.water, it) !== WATER_NONE || u8(ctx.shape, it) === SHAPE_SADDLE) return true;
  }
  return false;
}

function edgeCellCoords(side: EdgeDirection, i: number, n: number): [number, number] {
  const bx = side === 'N' || side === 'S' ? i : side === 'W' ? 0 : n - 1;
  const by = side === 'W' || side === 'E' ? i : side === 'N' ? 0 : n - 1;
  return [bx, by];
}

const EDGE_INWARD_DELTA: Record<EdgeDirection, readonly [number, number]> = {
  N: [0, 1],
  E: [-1, 0],
  S: [0, -1],
  W: [1, 0],
};

function auditSingleEdge(
  ctx: VerifyContext,
  side: EdgeDirection,
  mainComp: number,
): { maxRun: number; inwardViolations: number; unreachableTiles: number } {
  const { n, water, shape, compId, edgeBuildableBits } = ctx;
  const [idx, idy] = EDGE_INWARD_DELTA[side];
  let curRun = 0;
  let maxRun = 0;
  let inwardViolations = 0;
  let unreachableTiles = 0;

  for (let i = 0; i < n; i++) {
    if (!isEdgeCellBuildable(edgeBuildableBits, side, i, n)) {
      curRun = 0;
      continue;
    }
    curRun++;
    if (curRun > maxRun) maxRun = curRun;

    const [bx, by] = edgeCellCoords(side, i, n);
    const bt = by * n + bx;
    if (u8(water, bt) !== WATER_NONE || u8(shape, bt) !== SHAPE_FLAT) inwardViolations++;
    else if (i32(compId, bt) !== mainComp) unreachableTiles++;
    if (inwardCellInvalid(ctx, bx, by, idx, idy)) inwardViolations++;
  }
  return { maxRun, inwardViolations, unreachableTiles };
}

function auditAllEdges(
  ctx: VerifyContext,
  slotMeta: CountrySlot,
  mainComp: number,
  minEdgeBuildableSpan: number,
): {
  edgeSpanFailures: number;
  edgeInwardViolations: number;
  unreachableEdgeTiles: number;
  edgeMaxRuns: Record<EdgeDirection, number>;
} {
  let edgeSpanFailures = 0;
  let edgeInwardViolations = 0;
  let unreachableEdgeTiles = 0;
  const edgeMaxRuns: Record<EdgeDirection, number> = { N: 0, E: 0, S: 0, W: 0 };

  for (const side of DIRS) {
    const res = auditSingleEdge(ctx, side, mainComp);
    edgeMaxRuns[side] = res.maxRun;
    edgeInwardViolations += res.inwardViolations;
    unreachableEdgeTiles += res.unreachableTiles;
    if (slotMeta.edges[side].neighborId >= 0 && res.maxRun < minEdgeBuildableSpan) {
      edgeSpanFailures++;
    }
  }
  return { edgeSpanFailures, edgeInwardViolations, unreachableEdgeTiles, edgeMaxRuns };
}

interface PadSearchQuery {
  requiredTouchBit: number;
  w: number;
  d: number;
  minH?: number;
  maxH?: number;
}

function rowTouchesMask(
  touchMask: Uint8Array,
  rowOffset: number,
  x: number,
  w: number,
  requiredTouchBit: number,
): boolean {
  for (let dx = 0; dx < w; dx++) {
    if ((u8(touchMask, rowOffset + x - dx) & requiredTouchBit) !== 0) return true;
  }
  return false;
}

function checkPadRect(
  ctx: VerifyContext,
  x: number,
  y: number,
  baseH: number,
  query: PadSearchQuery,
): boolean {
  let touches = query.requiredTouchBit === 0;
  for (let dy = 0; dy < query.d; dy++) {
    const yy = y - dy;
    const r = yy * ctx.n;
    if (u16(ctx.flatRunX, r + x) < query.w || u8(ctx.heights, yy * ctx.v + x) !== baseH) {
      return false;
    }
    if (!touches) touches = rowTouchesMask(ctx.touchMask, r, x, query.w, query.requiredTouchBit);
  }
  return touches;
}

function findPads(
  ctx: VerifyContext,
  query: PadSearchQuery,
): { count: number; sample: PadSample | null } {
  const minH = query.minH ?? 0;
  const maxH = query.maxH ?? 99;
  let count = 0;
  let sample: PadSample | null = null;

  for (let y = query.d - 1; y < ctx.n; y++) {
    const row = y * ctx.n;
    for (let x = query.w - 1; x < ctx.n; x++) {
      if (u16(ctx.flatRunX, row + x) < query.w) continue;
      const baseH = u8(ctx.heights, y * ctx.v + x);
      if (baseH < minH || baseH > maxH) continue;
      if (checkPadRect(ctx, x, y, baseH, query)) {
        count++;
        sample ??= {
          x: x - query.w + 1,
          y: y - query.d + 1,
          w: query.w,
          d: query.d,
          height: baseH,
        };
      }
    }
  }
  return { count, sample };
}

function evaluateClimateReward(
  ctx: VerifyContext,
  slotMeta: CountrySlot,
  st: SurfaceStats,
  params: VerifyParams,
): { ok: boolean; sample: PadSample | null } {
  const sz = params.waterfrontFlatSize;
  if (slotMeta.climate === 'temperate') {
    const lakePad = findPads(ctx, { requiredTouchBit: 2, w: sz, d: sz });
    return {
      ok: st.lakeTiles >= params.temperateLakeMinTiles && lakePad.count >= 1,
      sample: lakePad.sample,
    };
  }
  if (slotMeta.climate === 'hot') {
    if (slotMeta.coastal) {
      const seaPad = findPads(ctx, { requiredTouchBit: 4, w: sz, d: sz });
      return {
        ok: st.seaTiles >= params.coastalSeaMinTiles && seaPad.count >= 1,
        sample: seaPad.sample,
      };
    }
    const lakePad = findPads(ctx, { requiredTouchBit: 2, w: sz, d: sz });
    return {
      ok: st.lakeTiles >= params.largeLakeMinTiles && lakePad.count >= 1,
      sample: lakePad.sample,
    };
  }
  const highFlat = findPads(ctx, {
    requiredTouchBit: 0,
    w: sz,
    d: sz,
    minH: ctx.mountainThresh,
    maxH: ctx.maxLevel,
  });
  const mtnPad =
    highFlat.count > 0 ? highFlat : findPads(ctx, { requiredTouchBit: 8, w: sz, d: sz });
  return {
    ok: st.peakTiles >= 16 && st.mountainTiles >= 120 && mtnPad.count >= 1,
    sample: mtnPad.sample,
  };
}

function appendGeometryFailures(
  failures: string[],
  metrics: VerifySlotMetrics,
  params: VerifyParams,
  nn: number,
): void {
  if (metrics.rangeViolations > 0) failures.push(`range:${String(metrics.rangeViolations)}`);
  if (metrics.slopeViolations > 0) failures.push(`slope:${String(metrics.slopeViolations)}`);
  if (metrics.stepViolations > 0) failures.push(`step2:${String(metrics.stepViolations)}`);
  if (metrics.waterLevelViolations > 0)
    failures.push(`waterLevel:${String(metrics.waterLevelViolations)}`);
  if (metrics.buildableTiles * 10_000 < params.minBuildableRatioBps * nn) {
    failures.push(`buildable:${String(metrics.buildableRatioBps)}bps`);
  }
}

function appendRiverAndConnectivityFailures(
  failures: string[],
  metrics: VerifySlotMetrics,
  params: VerifyParams,
  mainCompFlat: number,
): void {
  if (metrics.navTiles === 0) failures.push('noNavigableRiver');
  if (metrics.unbridgeableCrossSections > 0) {
    failures.push(
      `unbridgeable:${String(metrics.unbridgeableCrossSections)}(max=${String(metrics.maxBestSpan)})`,
    );
  }
  if (metrics.maxBridgeGap > params.maxBridgeInterval) {
    failures.push(`bridgeGap:${String(metrics.maxBridgeGap)}`);
  }
  if (mainCompFlat * 100 < metrics.flatTiles * 99 || metrics.isolatedIslandsOver25 > 0) {
    failures.push(
      `connectivity:${String(metrics.mainComponentRatioBps)}bps/islands=${String(metrics.isolatedIslandsOver25)}`,
    );
  }
}

function appendEdgeAndFacilityFailures(
  failures: string[],
  metrics: VerifySlotMetrics,
  slotMeta: CountrySlot,
): void {
  if (metrics.edgeSpanFailures > 0) failures.push(`edgeSpan:${String(metrics.edgeSpanFailures)}`);
  if (metrics.edgeInwardViolations > 0)
    failures.push(`edgeInward:${String(metrics.edgeInwardViolations)}`);
  if (metrics.unreachableEdgeTiles > 0)
    failures.push(`edgeUnreachable:${String(metrics.unreachableEdgeTiles)}`);
  if (!metrics.climateRewardOk) failures.push(`climateReward:${slotMeta.climate}`);
  if (metrics.waterfront6x6Count < 1) failures.push('noWaterfront6x6');
  if (metrics.riverPort3x2Count < 1) failures.push('noRiverPort3x2');
  if (slotMeta.coastal && metrics.seaPort4x4Count < 1) failures.push('noSeaPort4x4');
}

interface FacilityAuditResult {
  wf6x6: { count: number; sample: PadSample | null };
  riverPortCount: number;
  riverPortSample: PadSample | null;
  seaPort: { count: number; sample: PadSample | null };
  climateReward: { ok: boolean; sample: PadSample | null };
}

function auditFacilities(
  ctx: VerifyContext,
  slotMeta: CountrySlot,
  st: SurfaceStats,
  params: VerifyParams,
): FacilityAuditResult {
  const sz = params.waterfrontFlatSize;
  const wf6x6 = findPads(ctx, { requiredTouchBit: 1 | 2 | 4, w: sz, d: sz });
  const riverPortA = findPads(ctx, { requiredTouchBit: 1, w: 3, d: 2 });
  const riverPortB = findPads(ctx, { requiredTouchBit: 1, w: 2, d: 3 });
  const seaPort = slotMeta.coastal
    ? findPads(ctx, { requiredTouchBit: 4, w: 4, d: 4 })
    : { count: 0, sample: null };
  const climateReward = evaluateClimateReward(ctx, slotMeta, st, params);
  return {
    wf6x6,
    riverPortCount: riverPortA.count + riverPortB.count,
    riverPortSample: riverPortA.sample ?? riverPortB.sample,
    seaPort,
    climateReward,
  };
}

/** 对单块 256×256 地形执行全部 15 项独立验收（只读最终地形数组，无状态可重入）。 */
export function verifySlot(
  slotData: VerifiableSlotTerrain,
  slotMeta: CountrySlot,
  userParams: Partial<VerifyParams> = {},
): VerifySlotReport {
  const params: VerifyParams = { ...DEFAULT_VERIFY_PARAMS, ...userParams };
  const ctx = createVerifyContext(slotData, params);
  const nn = ctx.n * ctx.n;

  const heightCheck = checkHeightsAndSlopes(ctx);
  const st = classifySurfaceAndShapes(ctx);
  const riverbankSaddles = computeTouchMask(ctx);
  const bridges = auditRiverBridges(ctx, slotData.riverLines, params.maxBridgeSpan);
  const conn = checkLandConnectivity(ctx, params.maxBridgeSpan);
  const edges = auditAllEdges(ctx, slotMeta, conn.mainComp, params.minEdgeBuildableSpan);
  const fac = auditFacilities(ctx, slotMeta, st, params);
  const riverLook = measureRiverLook(slotData.riverLines);

  const metrics: VerifySlotMetrics = {
    ...heightCheck,
    ...st,
    riverbankSaddles,
    buildableTiles: st.flatTiles,
    buildableRatioBps: Math.trunc((st.flatTiles * 10_000) / nn),
    waterTiles: st.riverTiles + st.lakeTiles + st.seaTiles,
    checkedCrossSections: bridges.checkedCrossSections,
    maxBestSpan: bridges.maxBestSpan,
    maxOrthoSpan: bridges.maxOrthoSpan,
    maxNonJunctionOrthoSpan: bridges.maxNonJunctionOrthoSpan,
    maxFlatSpan: bridges.maxFlatSpan,
    maxBridgeGap: bridges.maxBridgeGap,
    unbridgeableCrossSections: bridges.unbridgeableCrossSections,
    mainComponentRatioBps:
      st.flatTiles > 0 ? Math.trunc((conn.mainCompFlat * 10_000) / st.flatTiles) : 0,
    secondCompFlat: conn.secondCompFlat,
    isolatedIslandsOver25: conn.isolatedIslandsOver25,
    ...edges,
    waterfront6x6Count: fac.wf6x6.count,
    riverPort3x2Count: fac.riverPortCount,
    seaPort4x4Count: fac.seaPort.count,
    climateRewardOk: fac.climateReward.ok,
    riverLook,
  };

  const failures: string[] = [];
  appendGeometryFailures(failures, metrics, params, nn);
  appendRiverAndConnectivityFailures(failures, metrics, params, conn.mainCompFlat);
  appendEdgeAndFacilityFailures(failures, metrics, slotMeta);

  return {
    ok: failures.length === 0,
    failures,
    metrics,
    samples: {
      bridgeSites: bridges.sampleBridgeSites,
      waterfront6x6: fac.wf6x6.sample,
      climateReward: fac.climateReward.sample,
      riverPort3x2: fac.riverPortSample,
      seaPort4x4: fac.seaPort.sample,
    },
  };
}

/** 直接对已解码的 TerrainData 执行 15 项独立验收。 */
export function verifyTerrainData(
  terrain: TerrainData,
  slotMeta: CountrySlot,
  userParams: Partial<VerifyParams> = {},
  riverLines?: readonly (readonly (readonly [number, number])[])[],
): VerifySlotReport {
  const n = terrain.header.mapSize;
  return verifySlot(
    {
      heights: terrain.heights,
      surface: terrain.surface,
      navigable: unpackNavigableBits(terrain.navigableBits, n * n),
      edgeBuildableBits: terrain.edgeBuildableBits,
      riverLines,
    },
    slotMeta,
    {
      mapSize: terrain.header.mapSize,
      heightLevels: terrain.header.heightLevels,
      slopeRun: terrain.header.slopeRun,
      riverWidth: terrain.header.riverWidth,
      ...userParams,
    },
  );
}

interface SeamCounters {
  seamPairsChecked: number;
  heightSeamViolations: number;
  waterSeamViolations: number;
  navSeamViolations: number;
  edgeBuildableMismatch: number;
}

function checkSeamHeights(a: TerrainData, b: TerrainData, isEast: boolean, n: number): number {
  const v = n + 1;
  let bad = 0;
  for (let i = 0; i <= n; i++) {
    const ha = isEast ? u8(a.heights, i * v + n) : u8(a.heights, n * v + i);
    const hb = isEast ? u8(b.heights, i * v) : u8(b.heights, i);
    if (ha !== hb) bad++;
  }
  return bad;
}

function checkSeamTileAt(
  a: TerrainData,
  b: TerrainData,
  spec: { isEast: boolean; i: number; n: number; sideA: EdgeDirection; sideB: EdgeDirection },
  counters: SeamCounters,
): void {
  const { isEast, i, n, sideA, sideB } = spec;
  const ax = isEast ? n - 1 : i;
  const ay = isEast ? i : n - 1;
  const bx = isEast ? 0 : i;
  const by = isEast ? i : 0;
  if (
    decodeSurfaceWater(u8(a.surface, ay * n + ax)) !==
    decodeSurfaceWater(u8(b.surface, by * n + bx))
  ) {
    counters.waterSeamViolations++;
  }
  if (isNavigableTile(a.navigableBits, n, ax, ay) !== isNavigableTile(b.navigableBits, n, bx, by)) {
    counters.navSeamViolations++;
  }
  if (
    isEdgeCellBuildable(a.edgeBuildableBits, sideA, i, n) !==
    isEdgeCellBuildable(b.edgeBuildableBits, sideB, i, n)
  ) {
    counters.edgeBuildableMismatch++;
  }
}

function checkSeamPair(
  a: TerrainData,
  b: TerrainData,
  isEast: boolean,
  n: number,
  counters: SeamCounters,
): void {
  counters.seamPairsChecked++;
  counters.heightSeamViolations += checkSeamHeights(a, b, isEast, n);
  const sideA: EdgeDirection = isEast ? 'E' : 'S';
  const sideB: EdgeDirection = isEast ? 'W' : 'N';
  for (let i = 0; i < n; i++) {
    checkSeamTileAt(a, b, { isEast, i, n, sideA, sideB }, counters);
  }
}

interface CountrySlotEntry {
  meta: CountrySlot;
  data: TerrainData;
}

function stampSlotIntoGlobalNav(
  entry: CountrySlotEntry,
  grid: { minGx: number; minGy: number; gw: number; globalNav: Uint8Array },
  n: number,
): { firstCell: number; count: number } {
  const ox = (entry.meta.gx - grid.minGx) * n;
  const oy = (entry.meta.gy - grid.minGy) * n;
  let firstCell = -1;
  let count = 0;
  for (let y = 0; y < n; y++) {
    const gRow = (oy + y) * grid.gw + ox;
    for (let x = 0; x < n; x++) {
      if (!isNavigableTile(entry.data.navigableBits, n, x, y)) continue;
      const g = gRow + x;
      grid.globalNav[g] = 1;
      count++;
      if (firstCell < 0) firstCell = g;
    }
  }
  return { firstCell, count };
}

function buildGlobalNavGrid(
  slotList: readonly CountrySlotEntry[],
  n: number,
): {
  minGx: number;
  minGy: number;
  gw: number;
  gh: number;
  globalNav: Uint8Array;
  startCell: number;
  navTotal: number;
} {
  if (slotList.length === 0) {
    return {
      minGx: 0,
      minGy: 0,
      gw: 0,
      gh: 0,
      globalNav: new Uint8Array(0),
      startCell: -1,
      navTotal: 0,
    };
  }
  let minGx = 999;
  let maxGx = -999;
  let minGy = 999;
  let maxGy = -999;
  for (const { meta } of slotList) {
    minGx = Math.min(minGx, meta.gx);
    maxGx = Math.max(maxGx, meta.gx);
    minGy = Math.min(minGy, meta.gy);
    maxGy = Math.max(maxGy, meta.gy);
  }

  const gw = (maxGx - minGx + 1) * n;
  const gh = (maxGy - minGy + 1) * n;
  const globalNav = new Uint8Array(gw * gh);
  let startCell = -1;
  let navTotal = 0;

  for (const entry of slotList) {
    const stamped = stampSlotIntoGlobalNav(entry, { minGx, minGy, gw, globalNav }, n);
    navTotal += stamped.count;
    if (startCell < 0 && stamped.firstCell >= 0) startCell = stamped.firstCell;
  }
  return { minGx, minGy, gw, gh, globalNav, startCell, navTotal };
}

function bfsGlobalNav(
  globalNav: Uint8Array,
  gw: number,
  gh: number,
  startCell: number,
  navTotal: number,
): Uint8Array {
  const seen = new Uint8Array(gw * gh);
  if (startCell < 0) return seen;
  const q = new Int32Array(navTotal + 16);
  let head = 0;
  let tail = 0;
  seen[startCell] = 1;
  q[tail++] = startCell;

  const tryVisit = (idx: number): void => {
    if (u8(globalNav, idx) !== 0 && u8(seen, idx) === 0) {
      seen[idx] = 1;
      q[tail++] = idx;
    }
  };

  while (head < tail) {
    const g = i32(q, head++);
    const x = g % gw;
    const y = (g / gw) | 0;
    if (x > 0) tryVisit(g - 1);
    if (x + 1 < gw) tryVisit(g + 1);
    if (y > 0) tryVisit(g - gw);
    if (y + 1 < gh) tryVisit(g + gw);
  }
  return seen;
}

function isSlotReachedInGlobalNav(
  entry: CountrySlotEntry,
  grid: { minGx: number; minGy: number; gw: number },
  seen: Uint8Array,
  n: number,
): boolean {
  const ox = (entry.meta.gx - grid.minGx) * n;
  const oy = (entry.meta.gy - grid.minGy) * n;
  for (let y = 0; y < n; y++) {
    const gRow = (oy + y) * grid.gw + ox;
    for (let x = 0; x < n; x++) {
      if (isNavigableTile(entry.data.navigableBits, n, x, y) && u8(seen, gRow + x) !== 0) {
        return true;
      }
    }
  }
  return false;
}

function countAllSeamPairs(
  slotList: readonly CountrySlotEntry[],
  generatedMap: ReadonlyMap<number, TerrainData>,
  mapSize: number,
): SeamCounters {
  const counters: SeamCounters = {
    seamPairsChecked: 0,
    heightSeamViolations: 0,
    waterSeamViolations: 0,
    navSeamViolations: 0,
    edgeBuildableMismatch: 0,
  };
  for (const { meta, data } of slotList) {
    const eastOther = generatedMap.get(meta.edges.E.neighborId);
    if (eastOther) checkSeamPair(data, eastOther, true, mapSize, counters);
    const southOther = generatedMap.get(meta.edges.S.neighborId);
    if (southOther) checkSeamPair(data, southOther, false, mapSize, counters);
  }
  return counters;
}

/** 整地区/整国家跨块独立验收：共享边 0 错位 + 全局通航河网 BFS 100% 连通。 */
export function verifyCountry(
  country: CountryLayout,
  generatedMap: ReadonlyMap<number, TerrainData>,
  mapSize = country.mapSize,
): VerifyCountryReport {
  const slotList: CountrySlotEntry[] = [];
  for (const [slotId, data] of generatedMap.entries()) {
    const meta = country.slots[slotId];
    if (meta) slotList.push({ meta, data });
  }
  if (slotList.length === 0) {
    return {
      ok: true,
      totalSlots: 0,
      slotsReached: 0,
      unreachedSlotIds: [],
      seamPairsChecked: 0,
      heightSeamViolations: 0,
      waterSeamViolations: 0,
      navSeamViolations: 0,
      edgeBuildableMismatch: 0,
    };
  }

  const counters = countAllSeamPairs(slotList, generatedMap, mapSize);
  const grid = buildGlobalNavGrid(slotList, mapSize);
  const seen = bfsGlobalNav(grid.globalNav, grid.gw, grid.gh, grid.startCell, grid.navTotal);

  let slotsReached = 0;
  const unreachedSlotIds: number[] = [];
  for (const entry of slotList) {
    if (isSlotReachedInGlobalNav(entry, grid, seen, mapSize)) slotsReached++;
    else unreachedSlotIds.push(entry.meta.id);
  }

  const seamViolations =
    counters.heightSeamViolations +
    counters.waterSeamViolations +
    counters.navSeamViolations +
    counters.edgeBuildableMismatch;

  return {
    ok: seamViolations === 0 && slotsReached === slotList.length,
    totalSlots: slotList.length,
    slotsReached,
    unreachedSlotIds,
    ...counters,
  };
}
