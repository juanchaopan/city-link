import {
  applyBoundaryStage,
  applyCoastWater,
  heightThresholds,
  quantizeHeight,
  sampleGlobalRelief,
} from './boundary';
import {
  HEIGHT_LEVELS,
  MAP_SIZE,
  MAX_BRIDGE_SPAN,
  MAX_BRIDGEABLE_GAP,
  MINERAL_COAL,
  MINERAL_COPPER,
  MINERAL_IRON,
  MINERAL_MIXED,
  MINERAL_RARE,
  MINERAL_STONE,
  MIN_BUILDABLE_RATIO_BPS,
  MIN_SHARED_EDGE_BUILDABLE_SPAN,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  WATER_LAKE,
  WATER_NONE,
  WATER_SEA,
  computeTerrainSummary,
  encodeSurfaceByte,
  encodeTerrain,
  extractEdgeSpans,
  packNavigableBits,
} from './codec';
import type { EdgeBuildableSummary, TerrainData, TerrainHeader } from './codec';
import type { CountryLayout, CountrySlot } from './country';
import {
  IntMinHeap,
  computeBounds,
  createRng,
  fbm2D,
  hash2D,
  i16,
  i8,
  ihypot,
  propagate,
  u16,
  u8,
  valueNoise2D,
} from './fixed';
import type { Rng } from './fixed';
import { computeChebyshevDist, runLakeStage, runRiverStage } from './river';
import type { RiverStageResult, RiverWorkBuffers } from './river';
import { SHAPE_FLAT, SHAPE_SADDLE, tileShapeKind, verifySlot } from './verify';
import type { VerifySlotReport } from './verify';

const MAX_ATTEMPTS = 6;

/** 单块地形生成参数。 */
export interface TerrainGenerationParams {
  mapSize: number;
  heightLevels: number;
  slopeRun: number;
  riverWidth: number;
  maxBridgeSpan: number;
  maxBridgeInterval: number;
  minEdgeBuildableSpan: number;
  minBuildableRatioBps: number;
}

/** 256×256 正式默认地形生成参数（对齐 ADR-0001 与 ADR-0009）。 */
export const DEFAULT_GENERATION_PARAMS: Readonly<TerrainGenerationParams> = {
  mapSize: MAP_SIZE,
  heightLevels: HEIGHT_LEVELS,
  slopeRun: SLOPE_RUN_TILES,
  riverWidth: NAVIGABLE_RIVER_WIDTH,
  maxBridgeSpan: MAX_BRIDGE_SPAN,
  maxBridgeInterval: MAX_BRIDGEABLE_GAP,
  minEdgeBuildableSpan: MIN_SHARED_EDGE_BUILDABLE_SPAN,
  minBuildableRatioBps: MIN_BUILDABLE_RATIO_BPS,
};

/** 单块位置生成、验收与打包后的完整产物。 */
export interface GeneratedSlotTerrain {
  slotId: number;
  attempts: number;
  terrain: TerrainData;
  encoded: Uint8Array;
  terrainScore: number;
  mineralArea: number;
  edgeBuildable: EdgeBuildableSummary;
  hasMountain: boolean;
  hasForest: boolean;
  hasNavigableRiver: boolean;
  riverLines: readonly (readonly [number, number][])[];
  report: VerifySlotReport;
}

interface SlotWorkBuffers extends RiverWorkBuffers {
  pins: Int8Array;
  lower: Int16Array;
  upper: Int16Array;
  h: Uint8Array;
  forest: Uint8Array;
  mineral: Uint8Array;
  surface: Uint8Array;
  bridgeZoneMask: Uint8Array;
}

function createSlotWorkBuffers(mapSize: number): SlotWorkBuffers {
  const v = mapSize + 1;
  const nn = mapSize * mapSize;
  const vv = v * v;
  return {
    pins: new Int8Array(vv),
    lower: new Int16Array(vv),
    upper: new Int16Array(vv),
    h: new Uint8Array(vv),
    water: new Uint8Array(nn),
    navigable: new Uint8Array(nn),
    forest: new Uint8Array(nn),
    mineral: new Uint8Array(nn),
    surface: new Uint8Array(nn),
    protectedMask: new Uint8Array(nn),
    bridgeZoneMask: new Uint8Array(nn),
    riverDist: new Uint16Array(nn),
    bfsQueue: new Int32Array(nn),
    blocked64: new Uint8Array(64 * 64),
    cost64: new Int32Array(64 * 64),
    dist64: new Int32Array(64 * 64),
    parent64: new Int32Array(64 * 64),
    heap64: new IntMinHeap(4096),
  };
}

function resetWorkBuffers(wk: SlotWorkBuffers): void {
  wk.pins.fill(-1);
  wk.water.fill(0);
  wk.navigable.fill(0);
  wk.forest.fill(0);
  wk.mineral.fill(0);
  wk.surface.fill(0);
  wk.protectedMask.fill(0);
  wk.bridgeZoneMask.fill(0);
}

function pinWaterVerticesZero(wk: SlotWorkBuffers, mapSize: number): void {
  const v = mapSize + 1;
  for (let y = 0; y < mapSize; y++) {
    const r = y * mapSize;
    const vr = y * v;
    for (let x = 0; x < mapSize; x++) {
      if (u8(wk.water, r + x) !== WATER_NONE) {
        wk.pins[vr + x] = 0;
        wk.pins[vr + x + 1] = 0;
        wk.pins[vr + v + x] = 0;
        wk.pins[vr + v + x + 1] = 0;
      }
    }
  }
}

function markSquareMask(
  mask: Uint8Array,
  cx: number,
  cy: number,
  rad: number,
  mapSize: number,
): void {
  const y0 = Math.max(2, cy - rad);
  const y1 = Math.min(mapSize - 3, cy + rad);
  const x0 = Math.max(2, cx - rad);
  const x1 = Math.min(mapSize - 3, cx + rad);
  for (let yy = y0; yy <= y1; yy++) {
    const r = yy * mapSize;
    for (let xx = x0; xx <= x1; xx++) mask[r + xx] = 1;
  }
}

function markLineSegmentBridge(
  pts: readonly (readonly [number, number])[],
  range: readonly [number, number],
  bridgePad: number,
  bridgeZoneMask: Uint8Array,
  mapSize: number,
): void {
  for (let k = range[0]; k < range[1]; k++) {
    const pt = pts[k];
    if (pt) markSquareMask(bridgeZoneMask, pt[0], pt[1], bridgePad, mapSize);
  }
}

function buildBridgeZoneMask(
  riverResult: RiverStageResult,
  params: TerrainGenerationParams,
  rng: Rng,
  bridgeZoneMask: Uint8Array,
): void {
  const n = params.mapSize;
  const bridgePad = (params.riverWidth >> 1) + 3;
  const slopeMaxLen = Math.min(23, Math.max(15, params.maxBridgeInterval - 9));

  for (const pts of riverResult.riverLinesTile) {
    const phaseOff = rng.nextInt(14);
    let idx = 0;
    let isFlatStretch = true;
    while (idx < pts.length) {
      const segLen = isFlatStretch ? rng.nextRange(8, 12) : rng.nextRange(14, slopeMaxLen);
      const end = Math.min(pts.length, idx + segLen);
      if (isFlatStretch || idx < phaseOff) {
        markLineSegmentBridge(pts, [idx, end], bridgePad, bridgeZoneMask, n);
      }
      idx = end;
      isFlatStretch = !isFlatStretch;
    }
  }
  for (const jc of riverResult.junctionCenters) {
    markSquareMask(bridgeZoneMask, jc[0], jc[1], bridgePad + 3, n);
  }
}

function isSafeFromMountainEdge(
  slot: CountrySlot,
  x: number,
  y: number,
  mtnSafe: number,
  mapSize: number,
): boolean {
  if (slot.edges.N.type === 'mountain' && y < mtnSafe) return false;
  if (slot.edges.S.type === 'mountain' && y > mapSize - mtnSafe) return false;
  if (slot.edges.W.type === 'mountain' && x < mtnSafe) return false;
  if (slot.edges.E.type === 'mountain' && x > mapSize - mtnSafe) return false;
  return true;
}

function pickRiverMeadowCenter(
  slot: CountrySlot,
  riverResult: RiverStageResult,
  mtnSafe: number,
  mapSize: number,
): { x: number; y: number } | null {
  const mainLine = riverResult.riverLinesTile[0];
  if (!mainLine || mainLine.length === 0) return null;
  const startIdx = Math.max(14, mainLine.length >> 2);
  const endIdx = Math.min(mainLine.length - 14, (mainLine.length * 3) >> 2);
  for (let idx = startIdx; idx < endIdx; idx += 3) {
    const pt = mainLine[idx];
    if (!pt) continue;
    const [px, py] = pt;
    if (
      px >= 28 &&
      px < mapSize - 28 &&
      py >= 28 &&
      py < mapSize - 28 &&
      isSafeFromMountainEdge(slot, px, py, mtnSafe, mapSize)
    ) {
      return { x: px, y: py };
    }
  }
  return null;
}

function hasHighPinNearby(
  pins: Int8Array,
  v: number,
  x: number,
  y: number,
  margin: number,
): boolean {
  const y0 = Math.max(0, y - margin);
  const y1 = Math.min(v - 1, y + margin);
  const x0 = Math.max(0, x - margin);
  const x1 = Math.min(v - 1, x + margin);
  for (let yy = y0; yy <= y1; yy++) {
    const pr = yy * v;
    for (let xx = x0; xx <= x1; xx++) {
      if (i8(pins, pr + xx) >= 2) return true;
    }
  }
  return false;
}

interface FlatShoreContext {
  slotSeed: number;
  wk: SlotWorkBuffers;
  wideDist: Uint16Array;
  meadow: { x: number; y: number } | null;
}

function inWideShoreBand(ctx: FlatShoreContext, x: number, y: number, t: number): boolean {
  const dist = u16(ctx.wideDist, t);
  if (dist > 8) return false;
  const wn = valueNoise2D((ctx.slotSeed ^ 0x31f2a) | 0, x, y, 4);
  return dist <= (wn > 18000 ? 7 : 3);
}

function inRiverMeadow(ctx: FlatShoreContext, x: number, y: number): boolean {
  if (!ctx.meadow) return false;
  const mdx = x - ctx.meadow.x;
  const mdy = y - ctx.meadow.y;
  if (Math.abs(mdx) > 16 || Math.abs(mdy) > 16) return false;
  const mn = valueNoise2D((ctx.slotSeed ^ 0x91e4c) | 0, x, y, 3);
  return ihypot(mdx, mdy) <= 13 + (((mn - 32768) * 4) >> 16);
}

function wantsWaterfrontFlat(ctx: FlatShoreContext, x: number, y: number, t: number): boolean {
  if (u8(ctx.wk.bridgeZoneMask, t) === 1 && u16(ctx.wk.riverDist, t) <= 2) return true;
  if (inWideShoreBand(ctx, x, y, t)) return true;
  return inRiverMeadow(ctx, x, y);
}

function tryPinTileFlatZero(
  wk: SlotWorkBuffers,
  v: number,
  x: number,
  y: number,
  margin: number,
): void {
  const v0 = y * v + x;
  const corners = [v0, v0 + 1, v0 + v, v0 + v + 1];
  const canPin = corners.every((ci) => i8(wk.pins, ci) <= 0 && i16(wk.lower, ci) === 0);
  if (canPin && !hasHighPinNearby(wk.pins, v, x, y, margin)) {
    for (const ci of corners) wk.pins[ci] = 0;
  }
}

function pinWaterfrontFlats(
  slot: CountrySlot,
  params: TerrainGenerationParams,
  slotSeed: number,
  wk: SlotWorkBuffers,
  lakeAndRiver: { lakeTilesCount: number; riverResult: RiverStageResult },
): void {
  const n = params.mapSize;
  const v = n + 1;
  const wideDist = new Uint16Array(n * n);
  if (lakeAndRiver.lakeTilesCount > 0 || slot.coastal) {
    computeChebyshevDist(
      (t) => u8(wk.water, t) === WATER_LAKE || u8(wk.water, t) === WATER_SEA,
      n,
      wideDist,
      wk.bfsQueue,
      16,
    );
  } else {
    wideDist.fill(65000);
  }

  const mtnSafe = (params.heightLevels - 1) * params.slopeRun + 4;
  const meadow = pickRiverMeadowCenter(slot, lakeAndRiver.riverResult, mtnSafe, n);
  const ctx: FlatShoreContext = { slotSeed, wk, wideDist, meadow };
  const margin = params.slopeRun + 1;

  for (let y = 2; y < n - 2; y++) {
    const row = y * n;
    for (let x = 2; x < n - 2; x++) {
      if (!isSafeFromMountainEdge(slot, x, y, mtnSafe, n)) continue;
      const t = row + x;
      if (u8(wk.water, t) === WATER_NONE && wantsWaterfrontFlat(ctx, x, y, t)) {
        tryPinTileFlatZero(wk, v, x, y, margin);
      }
    }
  }
}

function pickColdPeakCenter(
  country: CountryLayout,
  slot: CountrySlot,
  params: TerrainGenerationParams,
  slotSeed: number,
  riverDist: Uint16Array,
): { x: number; y: number } | null {
  if (slot.climate !== 'cold') return null;
  const n = params.mapSize;
  const maxLevel = params.heightLevels - 1;
  const originX = slot.gx * n;
  const originY = slot.gy * n;
  const padEdge = Math.max(28, maxLevel * params.slopeRun + 14);
  const minDist = maxLevel * params.slopeRun + 14;

  let bestX = -1;
  let bestY = -1;
  let bestScore = -999999;
  for (let y = padEdge; y <= n - padEdge; y += 8) {
    const r = y * n;
    for (let x = padEdge; x <= n - padEdge; x += 8) {
      if (u16(riverDist, r + x) < minDist) continue;
      const highN = valueNoise2D((country.seed ^ 0x4d5e6f) | 0, originX + x, originY + y, 7) >> 8;
      const score = highN + (hash2D(slotSeed ^ 0x6f1a23, x, y) & 255);
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
        bestY = y;
      }
    }
  }
  return bestX >= 0 ? { x: bestX, y: bestY } : null;
}

function slotReliefProfile(slot: CountrySlot): { ampQ8: number; bias: number } {
  let ampQ8 = 350;
  let bias = -2400;
  if (slot.gateway) {
    ampQ8 = 540;
    bias = 3400;
  } else if (slot.coastal) {
    ampQ8 = 340;
    bias = -1400;
  } else if (slot.confluence) {
    ampQ8 = 390;
    bias = -800;
  }
  if (slot.climate === 'cold') {
    ampQ8 += 55;
    bias += 2800;
  } else if (slot.climate === 'hot') {
    ampQ8 -= 25;
  }
  return { ampQ8, bias };
}

function coldRidgeBoost(
  peak: { x: number; y: number } | null,
  slotId: number,
  slotSeed: number,
  local: readonly [number, number],
  global: readonly [number, number],
): number {
  if (!peak) return 0;
  const stretchA = (slotId & 1) === 0 ? 11 : 19;
  const stretchB = (slotId & 1) === 0 ? 19 : 11;
  const d = ihypot(((local[0] - peak.x) * stretchA) >> 4, ((local[1] - peak.y) * stretchB) >> 4);
  if (d >= 50) return 0;
  const ridgeN = valueNoise2D((slotSeed ^ 0x4e7a2) | 0, global[0], global[1], 4);
  const dMod = d + (((ridgeN - 32768) * 16) >> 16);
  return dMod < 38 ? ((38 - dMod) * 1350) | 0 : 0;
}

function countPeaksAround(
  h: Uint8Array,
  v: number,
  peak: { x: number; y: number },
  maxLevel: number,
): number {
  let peaks = 0;
  const y0 = Math.max(0, peak.y - 28);
  const y1 = Math.min(v - 1, peak.y + 28);
  const x0 = Math.max(0, peak.x - 28);
  const x1 = Math.min(v - 1, peak.x + 28);
  for (let y = y0; y <= y1; y++) {
    const r = y * v;
    for (let x = x0; x <= x1; x++) {
      if (u8(h, r + x) >= maxLevel) peaks++;
    }
  }
  return peaks;
}

function ensureColdPeakFloor(
  peak: { x: number; y: number } | null,
  wk: SlotWorkBuffers,
  v: number,
  maxLevel: number,
  slopeRun: number,
): void {
  if (!peak || countPeaksAround(wk.h, v, peak, maxLevel) >= 36) return;
  const y0 = Math.max(2, peak.y - 9);
  const y1 = Math.min(v - 3, peak.y + 9);
  const x0 = Math.max(2, peak.x - 9);
  const x1 = Math.min(v - 3, peak.x + 9);
  for (let y = y0; y <= y1; y++) {
    const r = y * v;
    for (let x = x0; x <= x1; x++) {
      const idx = r + x;
      if (i16(wk.upper, idx) >= maxLevel && i8(wk.pins, idx) < 0) wk.h[idx] = maxLevel;
    }
  }
  propagate(wk.h, v, 1, slopeRun);
}

function canLowerVertexSafely(
  h: Uint8Array,
  v: number,
  coord: readonly [number, number],
  nv: number,
  slopeRun: number,
): boolean {
  const [cx, cy] = coord;
  const y0 = Math.max(0, cy - slopeRun);
  const y1 = Math.min(v - 1, cy + slopeRun);
  const x0 = Math.max(0, cx - slopeRun);
  const x1 = Math.min(v - 1, cx + slopeRun);
  for (let ny = y0; ny <= y1; ny++) {
    const nr = ny * v;
    for (let nx = x0; nx <= x1; nx++) {
      const diff = nv - u8(h, nr + nx);
      if (diff > 1 || diff < -1) return false;
    }
  }
  return true;
}

function isLowerableSaddleCorner(
  wk: SlotWorkBuffers,
  ci: number,
  hiVal: number,
  mapSize: number,
  slopeRun: number,
): boolean {
  const v = mapSize + 1;
  if (u8(wk.h, ci) !== hiVal || i8(wk.pins, ci) >= 0 || hiVal - 1 < i16(wk.lower, ci)) return false;
  const cx = ci % v;
  const cy = (ci / v) | 0;
  if (cx === 0 || cx === mapSize || cy === 0 || cy === mapSize) return false;
  return canLowerVertexSafely(wk.h, v, [cx, cy], hiVal - 1, slopeRun);
}

function tryFixSaddleTile(
  wk: SlotWorkBuffers,
  x: number,
  y: number,
  mapSize: number,
  slopeRun: number,
): void {
  const v = mapSize + 1;
  if (u8(wk.water, y * mapSize + x) !== WATER_NONE) return;
  if (tileShapeKind(wk.h, v, x, y) !== SHAPE_SADDLE) return;

  const vr = y * v;
  const corners = [vr + x, vr + x + 1, vr + v + x, vr + v + x + 1];
  let hiVal = 0;
  for (const ci of corners) hiVal = Math.max(hiVal, u8(wk.h, ci));

  for (const ci of corners) {
    if (isLowerableSaddleCorner(wk, ci, hiVal, mapSize, slopeRun)) {
      wk.h[ci] = hiVal - 1;
      return;
    }
  }
}

function cleanupInternalSaddles(wk: SlotWorkBuffers, mapSize: number, slopeRun: number): void {
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 1; y < mapSize - 1; y++) {
      for (let x = 1; x < mapSize - 1; x++) {
        tryFixSaddleTile(wk, x, y, mapSize, slopeRun);
      }
    }
  }
}

function generateHeightField(
  country: CountryLayout,
  slot: CountrySlot,
  params: TerrainGenerationParams,
  slotSeed: number,
  wk: SlotWorkBuffers,
): void {
  const n = params.mapSize;
  const v = n + 1;
  const maxLevel = params.heightLevels - 1;
  const originX = slot.gx * n;
  const originY = slot.gy * n;
  const thresholds = heightThresholds(params.heightLevels);
  const { ampQ8, bias } = slotReliefProfile(slot);
  const coldPeak = pickColdPeakCenter(country, slot, params, slotSeed, wk.riverDist);

  computeBounds(wk.pins, v, maxLevel, params.slopeRun, { lower: wk.lower, upper: wk.upper });

  for (let y = 0; y < v; y++) {
    const gy = originY + y;
    const vRow = y * v;
    for (let x = 0; x < v; x++) {
      const idx = vRow + x;
      const lo = i16(wk.lower, idx);
      const hi = i16(wk.upper, idx);
      if (lo >= hi) {
        wk.h[idx] = lo;
        continue;
      }
      const gx = originX + x;
      const val =
        sampleGlobalRelief(country.seed, gx, gy, ampQ8, bias) +
        coldRidgeBoost(coldPeak, slot.id, slotSeed, [x, y], [gx, gy]);
      wk.h[idx] = Math.max(lo, Math.min(hi, quantizeHeight(val, thresholds)));
    }
  }

  propagate(wk.h, v, 1, params.slopeRun);
  ensureColdPeakFloor(coldPeak, wk, v, maxLevel, params.slopeRun);
  cleanupInternalSaddles(wk, n, params.slopeRun);
}

function rollMineralType(rng: Rng): number {
  const roll = rng.nextInt(100);
  if (roll < 24) return MINERAL_STONE;
  if (roll < 46) return MINERAL_COAL;
  if (roll < 66) return MINERAL_IRON;
  if (roll < 82) return MINERAL_COPPER;
  if (roll < 92) return MINERAL_RARE;
  return MINERAL_MIXED;
}

function pickMineralSeedPoint(
  wk: SlotWorkBuffers,
  rng: Rng,
  mapSize: number,
): { x: number; y: number } | null {
  const v = mapSize + 1;
  let bestX = -1;
  let bestY = -1;
  let bestScore = -1;
  for (let tries = 0; tries < 10; tries++) {
    const mx = rng.nextRange(14, mapSize - 15);
    const my = rng.nextRange(14, mapSize - 15);
    const t = my * mapSize + mx;
    if (u8(wk.water, t) !== WATER_NONE || u8(wk.mineral, t) !== 0) continue;
    const sc = u8(wk.h, my * v + mx) * 10 + rng.nextInt(10);
    if (sc > bestScore) {
      bestScore = sc;
      bestX = mx;
      bestY = my;
    }
  }
  return bestX >= 0 ? { x: bestX, y: bestY } : null;
}

function stampMineralCluster(
  wk: SlotWorkBuffers,
  center: { x: number; y: number },
  cluster: { mType: number; mRadius: number; mSeed: number },
  mapSize: number,
): number {
  const y0 = Math.max(4, center.y - cluster.mRadius - 3);
  const y1 = Math.min(mapSize - 5, center.y + cluster.mRadius + 3);
  const x0 = Math.max(4, center.x - cluster.mRadius - 3);
  const x1 = Math.min(mapSize - 5, center.x + cluster.mRadius + 3);
  let added = 0;

  for (let y = y0; y <= y1; y++) {
    const dy = y - center.y;
    const r = y * mapSize;
    for (let x = x0; x <= x1; x++) {
      const t = r + x;
      if (u8(wk.water, t) !== WATER_NONE || u8(wk.mineral, t) !== 0) continue;
      const n = valueNoise2D(cluster.mSeed, x, y, 3);
      if (ihypot(x - center.x, dy) <= cluster.mRadius + (((n - 32768) * 3) >> 16)) {
        wk.mineral[t] = cluster.mType;
        wk.forest[t] = 0;
        added++;
      }
    }
  }
  return added;
}

function populateForest(country: CountryLayout, slot: CountrySlot, wk: SlotWorkBuffers): void {
  const n = country.mapSize;
  const originX = slot.gx * n;
  const originY = slot.gy * n;
  const forestSeed = (country.seed ^ 0x7c8d9e) | 0;
  const threshold = slot.climate === 'cold' ? 35000 : slot.climate === 'temperate' ? 38000 : 45500;

  for (let y = 0; y < n; y++) {
    const gy = originY + y;
    const r = y * n;
    for (let x = 0; x < n; x++) {
      const t = r + x;
      if (u8(wk.water, t) === WATER_NONE && fbm2D(forestSeed, originX + x, gy, 5, 2) >= threshold) {
        wk.forest[t] = 1;
      }
    }
  }
}

function populateMinerals(
  slot: CountrySlot,
  slotSeed: number,
  rng: Rng,
  wk: SlotWorkBuffers,
  mapSize: number,
): number {
  const baseClusters = slot.inland
    ? rng.nextRange(9, 13)
    : slot.gateway
      ? rng.nextRange(5, 7)
      : rng.nextRange(4, 6);
  let mineralArea = 0;
  for (let c = 0; c < baseClusters; c++) {
    const mType = rollMineralType(rng);
    const center = pickMineralSeedPoint(wk, rng, mapSize);
    if (!center) continue;
    const mRadius = rng.nextRange(5, 9);
    const mSeed = (slotSeed ^ Math.imul(c + 1, 0x3b71f)) | 0;
    mineralArea += stampMineralCluster(wk, center, { mType, mRadius, mSeed }, mapSize);
  }
  return mineralArea;
}

function populateForestMineralsAndSurface(
  country: CountryLayout,
  slot: CountrySlot,
  slotSeed: number,
  rng: Rng,
  wk: SlotWorkBuffers,
): number {
  populateForest(country, slot, wk);
  const mineralArea = populateMinerals(slot, slotSeed, rng, wk, country.mapSize);
  const nn = country.mapSize * country.mapSize;
  for (let t = 0; t < nn; t++) {
    wk.surface[t] = encodeSurfaceByte(u8(wk.water, t), u8(wk.forest, t) !== 0, u8(wk.mineral, t));
  }
  return mineralArea;
}

function computeTerrainScore(
  slot: CountrySlot,
  wk: SlotWorkBuffers,
  mineralArea: number,
  mapSize: number,
): number {
  const v = mapSize + 1;
  const nn = mapSize * mapSize;
  let flatCount = 0;
  let navCount = 0;

  for (let y = 0; y < mapSize; y++) {
    const r = y * mapSize;
    for (let x = 0; x < mapSize; x++) {
      const t = r + x;
      if (u8(wk.navigable, t) !== 0) navCount++;
      if (u8(wk.water, t) === WATER_NONE && tileShapeKind(wk.h, v, x, y) === SHAPE_FLAT) {
        flatCount++;
      }
    }
  }

  const flatScore = ((flatCount * 680) / nn) | 0;
  const mineralScore = Math.min(140, ((mineralArea * 140) / 1800) | 0);
  const navScore = Math.min(100, ((navCount * 100) / 3600) | 0);
  const bonusScore = (slot.coastal ? 95 : 0) + (slot.gateway ? 65 : 0) + (slot.confluence ? 55 : 0);
  return Math.min(1000, flatScore + mineralScore + navScore + bonusScore);
}

function buildTerrainHeader(
  country: CountryLayout,
  slot: CountrySlot,
  params: TerrainGenerationParams,
  meta: { salt: number; terrainScore: number; mineralArea: number },
): TerrainHeader {
  return {
    formatVersion: TERRAIN_FORMAT_VERSION,
    mapSize: params.mapSize,
    heightLevels: params.heightLevels,
    slopeRun: params.slopeRun,
    riverWidth: params.riverWidth,
    climate: slot.climate,
    seed: country.seed,
    salt: meta.salt,
    terrainScore: meta.terrainScore,
    mineralArea: meta.mineralArea,
    flags: {
      coastal: slot.coastal,
      gateway: slot.gateway,
      confluence: slot.confluence,
      inland: slot.inland,
    },
    terrainVersion: TERRAIN_VERSION,
  };
}

interface AttemptOutput {
  attempt: number;
  salt: number;
  terrain: TerrainData;
  navigable: Uint8Array;
  riverLines: [number, number][][];
}

function runTerrainStages(
  country: CountryLayout,
  slot: CountrySlot,
  params: TerrainGenerationParams,
  slotSeed: number,
  state: { rng: Rng; wk: SlotWorkBuffers },
): { edgeBuildableBits: Uint8Array; riverLines: [number, number][][]; mineralArea: number } {
  const { rng, wk } = state;
  const n = params.mapSize;
  const maxLevel = params.heightLevels - 1;
  const { coastProfiles, edgeBuildableBits } = applyBoundaryStage(
    country,
    slot,
    params,
    wk.pins,
    wk.protectedMask,
  );
  applyCoastWater(slot, coastProfiles, wk.water, n);

  const riverInput = {
    country,
    slot,
    mapSize: n,
    maxLevel,
    slopeRun: params.slopeRun,
    riverWidth: params.riverWidth,
    slotSeed,
    rng,
    wk,
  };
  const riverResult = runRiverStage({ ...riverInput, coastProfiles });
  const lakeTilesCount = runLakeStage({ ...riverInput, riverResult });

  pinWaterVerticesZero(wk, n);
  buildBridgeZoneMask(riverResult, params, rng, wk.bridgeZoneMask);
  computeChebyshevDist((t) => u8(wk.water, t) !== WATER_NONE, n, wk.riverDist, wk.bfsQueue, 40);
  computeBounds(wk.pins, n + 1, maxLevel, params.slopeRun, { lower: wk.lower, upper: wk.upper });
  pinWaterfrontFlats(slot, params, slotSeed, wk, { lakeTilesCount, riverResult });
  generateHeightField(country, slot, params, slotSeed, wk);
  const mineralArea = populateForestMineralsAndSurface(country, slot, slotSeed, rng, wk);
  return { edgeBuildableBits, riverLines: riverResult.riverLinesTile, mineralArea };
}

function generateSlotOnce(
  country: CountryLayout,
  slot: CountrySlot,
  params: TerrainGenerationParams,
  attempt: number,
  wk: SlotWorkBuffers,
): AttemptOutput {
  const salt = ((slot.id * 0x9e3779b1) ^ (attempt * 0x85ebca6b) ^ 0x5f3759df) >>> 0;
  const slotSeed = (country.seed ^ salt) >>> 0;
  const rng = createRng(slotSeed);
  resetWorkBuffers(wk);

  const { edgeBuildableBits, riverLines, mineralArea } = runTerrainStages(
    country,
    slot,
    params,
    slotSeed,
    { rng, wk },
  );
  const terrainScore = computeTerrainScore(slot, wk, mineralArea, params.mapSize);
  const navigable = wk.navigable.slice();
  const header = buildTerrainHeader(country, slot, params, { salt, terrainScore, mineralArea });

  return {
    attempt,
    salt,
    terrain: {
      header,
      heights: wk.h.slice(),
      surface: wk.surface.slice(),
      navigableBits: packNavigableBits(navigable),
      edgeBuildableBits,
    },
    navigable,
    riverLines,
  };
}

/**
 * 独立生成单个 256×256 位置地形并执行 15 项独立验收（不过则换盐重试最多 6 次），
 * 返回解码结构、gzip 字节流、数据库摘要与完整验收报告。完全无全局可变状态，可安全重入。
 */
export function generateSlot(
  country: CountryLayout,
  slot: CountrySlot,
  userParams: Partial<TerrainGenerationParams> = {},
): GeneratedSlotTerrain {
  const params: TerrainGenerationParams = {
    ...DEFAULT_GENERATION_PARAMS,
    mapSize: country.mapSize,
    ...userParams,
  };
  if (userParams.maxBridgeSpan === undefined && userParams.riverWidth !== undefined) {
    params.maxBridgeSpan = params.riverWidth + 3;
  }

  const wk = createSlotWorkBuffers(params.mapSize);
  let lastAttempt: AttemptOutput | null = null;
  let lastReport: VerifySlotReport | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const out = generateSlotOnce(country, slot, params, attempt, wk);
    const report = verifySlot(
      {
        heights: out.terrain.heights,
        surface: out.terrain.surface,
        navigable: out.navigable,
        edgeBuildableBits: out.terrain.edgeBuildableBits,
        riverLines: out.riverLines,
      },
      slot,
      params,
    );
    lastAttempt = out;
    lastReport = report;
    if (report.ok) break;
  }

  if (!lastAttempt || !lastReport) {
    throw new Error(`Failed to generate terrain for slot ${String(slot.id)}`);
  }

  const encoded = encodeTerrain(lastAttempt.terrain);
  const edgeBuildable = extractEdgeSpans(lastAttempt.terrain.edgeBuildableBits, params.mapSize);
  const summary = computeTerrainSummary(lastAttempt.terrain);

  return {
    slotId: slot.id,
    attempts: lastAttempt.attempt,
    terrain: lastAttempt.terrain,
    encoded,
    terrainScore: summary.terrainScore,
    mineralArea: summary.mineralArea,
    edgeBuildable,
    hasMountain: summary.hasMountain,
    hasForest: summary.hasForest,
    hasNavigableRiver: summary.hasNavigableRiver,
    riverLines: lastAttempt.riverLines,
    report: lastReport,
  };
}
