/** 长新楼的选址：给空分区格打分，挑类别、占地和开门的方向，再把楼放上地图。 */

import type { Climate, DensityTier, SyncBuilding } from '@city-link/protocol';
import {
  getCategoryMaxStars,
  getVarietiesForBuilding,
  listCategoriesByBuildingType,
  mixSeed32,
  pickBuildingVariantAndStyle,
} from './building-catalog';
import type { BuildingCategory, BuildingCategorySpec } from './building-catalog';
import { ZONE_ORDER } from './building-growth-cache';
import type {
  GrowthDerivedCache,
  NormalRoadSurfaceInfo,
  ScoredCandidateTile,
} from './building-growth-cache';
import { decodeZoneType, encodeZoneType } from './codec-sections';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig, LotDimensionRange } from './config/types';
import { clampInt, mulDivFloor } from './fixed-math';
import { isTileOpenForGrowth } from './open-tile';
import {
  computeBuildingJobsByStars,
  ensureBuildingRuntime,
  getBuildingTypeStarCapForLevel,
  getStateRewardMultiplyBps,
  hasStateRewardBuilding,
  i16At,
  i8At,
  isOperationalNormalRoadSlot,
  ORTHO_DX,
  ORTHO_DY,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import {
  allocateObjectId,
  getRoadSegmentTiles,
  setForestCleared,
  setZoneForestPaid,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  upsertBuilding,
} from './sim-state';
import type { CitySimState } from './sim-state';
import {
  decodeTerrainMineral,
  getTileCorners,
  hasForestAt,
  isFlatTile,
  isSaddleTile,
  isSlopeTile,
  isWaterAt,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import type { BrushZoneType } from './zone-actions';

const COARSE_SHIFT = 3;
const COARSE_DIM = SIM_MAP_SIZE >> COARSE_SHIFT;
const COARSE_CELLS = COARSE_DIM * COARSE_DIM;

function stampRoadSlotSurface(
  info: NormalRoadSurfaceInfo,
  tiles: Uint16Array,
  segId: number,
  gRank: number,
): void {
  for (let i = 0; i < tiles.length; i++) {
    const t = u16At(tiles, i);
    if (gRank > u8At(info.gradeMask, t)) {
      info.gradeMask[t] = gRank;
      info.segIdGrid[t] = segId;
    }
    if (i + 1 < tiles.length) {
      const nt = u16At(tiles, i + 1);
      if ((t & 255) !== (nt & 255) && t >> 8 !== nt >> 8) {
        info.diagMask[t] = 1;
        info.diagMask[nt] = 1;
      }
    }
  }
}

function buildNormalRoadSurfaceInfo(state: CitySimState): NormalRoadSurfaceInfo {
  const info: NormalRoadSurfaceInfo = {
    gradeMask: new Uint8Array(SIM_TILE_COUNT),
    segIdGrid: new Uint32Array(SIM_TILE_COUNT),
    diagMask: new Uint8Array(SIM_TILE_COUNT),
  };
  for (let slot = 0; slot < state.roads.count; slot++) {
    if (!isOperationalNormalRoadSlot(state, slot)) continue;
    stampRoadSlotSurface(
      info,
      getRoadSegmentTiles(state, slot),
      u32At(state.roads.id, slot),
      u8At(state.roads.grade, slot) + 1,
    );
  }
  return info;
}

function buildCoarseTypeCounts(state: CitySimState): Record<BrushZoneType, Uint16Array> {
  const grids: Record<BrushZoneType, Uint16Array> = {
    residential: new Uint16Array(COARSE_CELLS),
    commercial: new Uint16Array(COARSE_CELLS),
    industrial: new Uint16Array(COARSE_CELLS),
    agricultural: new Uint16Array(COARSE_CELLS),
  };
  for (const b of state.buildings.values()) {
    const cx = b.anchorX >> COARSE_SHIFT;
    const cy = b.anchorY >> COARSE_SHIFT;
    const idx = cy * COARSE_DIM + cx;
    const arr = grids[b.type];
    arr[idx] = (arr[idx] ?? 0) + 1;
  }
  return grids;
}

function sampleCoarseAdjacency(grid: Uint16Array, x: number, y: number): number {
  const cx = x >> COARSE_SHIFT;
  const cy = y >> COARSE_SHIFT;
  let sum = grid[cy * COARSE_DIM + cx] ?? 0;
  for (let k = 0; k < 4; k++) {
    const nx = cx + (ORTHO_DX[k] ?? 0);
    const ny = cy + (ORTHO_DY[k] ?? 0);
    if (nx >= 0 && ny >= 0 && nx < COARSE_DIM && ny < COARSE_DIM) {
      sum += grid[ny * COARSE_DIM + nx] ?? 0;
    }
  }
  return Math.min(20, sum) * 5;
}

function hasAdjacentRoadTile(gradeMask: Uint8Array, x: number, y: number): boolean {
  for (let k = 0; k < 4; k++) {
    const nx = x + i8At(ORTHO_DX, k);
    const ny = y + i8At(ORTHO_DY, k);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    if (u8At(gradeMask, (ny << 8) | nx) !== 0) return true;
  }
  return false;
}

function getLotRangeForSpec(
  zone: BrushZoneType,
  spec: BuildingCategorySpec,
  densityCap: DensityTier,
  config: BalanceConfig,
): LotDimensionRange {
  const lots = config.growth.lotSizes;
  if (zone === 'residential') return lots.residential[densityCap];
  if (zone === 'agricultural') return lots.agriculture;
  if (zone === 'industrial') return lots.industrial[densityCap];
  return spec.isMall ? lots.mall[densityCap] : lots.office[densityCap];
}

function isTerrainEligibleForLot(
  terrain: SimTerrainView,
  x: number,
  y: number,
  isAgr: boolean,
  targetHeight: number,
): boolean {
  const idx = (y << 8) | x;
  if (isWaterAt(terrain, idx) || isSaddleTile(terrain, x, y)) return false;
  if (isAgr) return true;
  return isFlatTile(terrain, x, y) && getTileCorners(terrain, x, y).minHeight === targetHeight;
}

function isSingleLotTileEligible(
  state: CitySimState,
  terrain: SimTerrainView,
  check: { x: number; y: number; zCode: number; isAgr: boolean; targetHeight: number },
): boolean {
  const { x, y, zCode, isAgr, targetHeight } = check;
  if (x < 0 || y < 0 || x >= SIM_MAP_SIZE || y >= SIM_MAP_SIZE) return false;
  const idx = (y << 8) | x;
  if (u8At(state.zoneGrid, idx) !== zCode || !isTileOpenForGrowth(state, idx)) return false;
  return isTerrainEligibleForLot(terrain, x, y, isAgr, targetHeight);
}

interface ValidPlacement {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly doorDir: number;
  readonly doorRoadId: number;
  readonly roadDistFromSeed: number;
}

interface DoorEdgeSearchState {
  bestGrade: number;
  bestDir: number;
  bestRoadId: number;
  bestDist: number;
}

function inspectDoorSideTile(
  roadInfo: NormalRoadSurfaceInfo,
  side: { dir: number; edgeDist: number; x: number; y: number },
  acc: DoorEdgeSearchState,
): void {
  if (side.x < 0 || side.y < 0 || side.x >= SIM_MAP_SIZE || side.y >= SIM_MAP_SIZE) return;
  const idx = (side.y << 8) | side.x;
  const g = u8At(roadInfo.gradeMask, idx);
  if (g === 0) return;
  if (g > acc.bestGrade || (g === acc.bestGrade && side.dir < acc.bestDir)) {
    acc.bestGrade = g;
    acc.bestDir = side.dir;
    acc.bestRoadId = u32At(roadInfo.segIdGrid, idx);
  }
  if (side.edgeDist < acc.bestDist) acc.bestDist = side.edgeDist;
}

function findRectBestDoorEdge(
  roadInfo: NormalRoadSurfaceInfo,
  rect: { ax: number; ay: number; w: number; d: number },
  seed: { cx: number; cy: number },
): { doorDir: number; doorRoadId: number; roadDistFromSeed: number } | undefined {
  const acc: DoorEdgeSearchState = { bestGrade: 0, bestDir: 4, bestRoadId: 0, bestDist: 999 };
  for (let dx = 0; dx < rect.w; dx++) {
    inspectDoorSideTile(
      roadInfo,
      { dir: 0, edgeDist: seed.cy - rect.ay, x: rect.ax + dx, y: rect.ay - 1 },
      acc,
    );
    inspectDoorSideTile(
      roadInfo,
      { dir: 2, edgeDist: rect.ay + rect.d - 1 - seed.cy, x: rect.ax + dx, y: rect.ay + rect.d },
      acc,
    );
  }
  for (let dy = 0; dy < rect.d; dy++) {
    inspectDoorSideTile(
      roadInfo,
      { dir: 1, edgeDist: rect.ax + rect.w - 1 - seed.cx, x: rect.ax + rect.w, y: rect.ay + dy },
      acc,
    );
    inspectDoorSideTile(
      roadInfo,
      { dir: 3, edgeDist: seed.cx - rect.ax, x: rect.ax - 1, y: rect.ay + dy },
      acc,
    );
  }
  if (acc.bestGrade === 0) return undefined;
  return { doorDir: acc.bestDir, doorRoadId: acc.bestRoadId, roadDistFromSeed: acc.bestDist };
}

function checkFootprintTilesAndResources(
  state: CitySimState,
  terrain: SimTerrainView,
  params: {
    ax: number;
    ay: number;
    w: number;
    d: number;
    zCode: number;
    isAgr: boolean;
    targetHeight: number;
    requiresMineral: boolean;
    requiresPower: boolean;
  },
): boolean {
  let hasMineral = !params.requiresMineral;
  for (let dy = 0; dy < params.d; dy++) {
    for (let dx = 0; dx < params.w; dx++) {
      const tx = params.ax + dx;
      const ty = params.ay + dy;
      if (!isSingleLotTileEligible(state, terrain, { ...params, x: tx, y: ty })) return false;
      const idx = (ty << 8) | tx;
      if (u8At(state.waterMask, idx) === 0) return false;
      if (params.requiresPower && u8At(state.powerMask, idx) === 0) return false;
      if (!hasMineral && decodeTerrainMineral(u8At(terrain.surface, idx)) > 0) hasMineral = true;
    }
  }
  return hasMineral;
}

function validateFootprintRect(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  params: {
    ax: number;
    ay: number;
    w: number;
    d: number;
    cx: number;
    cy: number;
    zCode: number;
    isAgr: boolean;
    targetHeight: number;
    requiresMineral: boolean;
    requiresPower: boolean;
  },
): ValidPlacement | undefined {
  const { ax, ay, w, d } = params;
  if (ax < 0 || ay < 0 || ax + w > SIM_MAP_SIZE || ay + d > SIM_MAP_SIZE) return undefined;
  if (!checkFootprintTilesAndResources(state, terrain, params)) return undefined;
  const door = findRectBestDoorEdge(roadInfo, { ax, ay, w, d }, { cx: params.cx, cy: params.cy });
  if (!door) return undefined;
  return { anchorX: ax, anchorY: ay, width: w, depth: d, ...door };
}

function findBestPlacementForSize(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  params: {
    w: number;
    d: number;
    cx: number;
    cy: number;
    zCode: number;
    isAgr: boolean;
    targetHeight: number;
    requiresMineral: boolean;
    requiresPower: boolean;
  },
): ValidPlacement | undefined {
  let best: ValidPlacement | undefined;
  for (let ay = params.cy - params.d + 1; ay <= params.cy; ay++) {
    for (let ax = params.cx - params.w + 1; ax <= params.cx; ax++) {
      const cand = validateFootprintRect(state, terrain, roadInfo, { ...params, ax, ay });
      if (!cand) continue;
      if (!best) {
        best = cand;
        continue;
      }
      const candAnchor = cand.anchorY * SIM_MAP_SIZE + cand.anchorX;
      const bestAnchor = best.anchorY * SIM_MAP_SIZE + best.anchorX;
      if (
        cand.roadDistFromSeed < best.roadDistFromSeed ||
        (cand.roadDistFromSeed === best.roadDistFromSeed && candAnchor < bestAnchor)
      ) {
        best = cand;
      }
    }
  }
  return best;
}

function detectAdjacentRoadAxes(
  roadInfo: NormalRoadSurfaceInfo,
  cx: number,
  cy: number,
): { hasHorizRoad: boolean; hasVertRoad: boolean; hasDiagRoad: boolean } {
  let hasHorizRoad = false;
  let hasVertRoad = false;
  let hasDiagRoad = false;
  for (let k = 0; k < 4; k++) {
    const nx = cx + i8At(ORTHO_DX, k);
    const ny = cy + i8At(ORTHO_DY, k);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const idx = (ny << 8) | nx;
    if (u8At(roadInfo.gradeMask, idx) === 0) continue;
    if (u8At(roadInfo.diagMask, idx) !== 0) hasDiagRoad = true;
    if (k === 0 || k === 2) hasHorizRoad = true;
    else hasVertRoad = true;
  }
  return { hasHorizRoad, hasVertRoad, hasDiagRoad };
}

function collectSizeOrientations(
  range: LotDimensionRange,
  roadInfo: NormalRoadSurfaceInfo,
  cx: number,
  cy: number,
): readonly { readonly w: number; readonly d: number }[] {
  const axes = detectAdjacentRoadAxes(roadInfo, cx, cy);
  const seen = new Set<number>();
  const dims: { w: number; d: number }[] = [];
  const pushDim = (w: number, d: number): void => {
    const key = (w << 8) | d;
    if (seen.has(key)) return;
    seen.add(key);
    dims.push({ w, d });
  };

  for (let w = range.width.min; w <= range.width.max; w++) {
    for (let d = range.depth.min; d <= range.depth.max; d++) {
      if (axes.hasHorizRoad || axes.hasDiagRoad) pushDim(w, d);
      if (axes.hasVertRoad || axes.hasDiagRoad) pushDim(d, w);
    }
  }
  dims.sort((a, b) => b.w * b.d - a.w * a.d || b.w - a.w || b.d - a.d);
  return dims;
}

export function pickLotPlacement(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  params: {
    cx: number;
    cy: number;
    zone: BrushZoneType;
    spec: BuildingCategorySpec;
    densityCap: DensityTier;
    seed: number;
    config: BalanceConfig;
  },
): ValidPlacement | undefined {
  const range = getLotRangeForSpec(params.zone, params.spec, params.densityCap, params.config);
  const dims = collectSizeOrientations(range, roadInfo, params.cx, params.cy);
  const zCode = encodeZoneType(params.zone);
  const isAgr = params.zone === 'agricultural';
  const targetHeight = getTileCorners(terrain, params.cx, params.cy).minHeight;

  const validList: ValidPlacement[] = [];
  let totalWeight = 0;
  for (const dim of dims) {
    const placed = findBestPlacementForSize(state, terrain, roadInfo, {
      w: dim.w,
      d: dim.d,
      cx: params.cx,
      cy: params.cy,
      zCode,
      isAgr,
      targetHeight,
      requiresMineral: params.spec.requiresMineralTile,
      requiresPower: params.spec.requiresPower,
    });
    if (!placed) continue;
    validList.push(placed);
    const area = placed.width * placed.depth;
    totalWeight += area * area;
  }
  if (validList.length === 0 || totalWeight <= 0) return undefined;

  let roll = mixSeed32(params.seed ^ 0x6a09e667) % totalWeight;
  for (const item of validList) {
    const w = item.width * item.depth * item.width * item.depth;
    if (roll < w) return item;
    roll -= w;
  }
  return validList[0];
}

interface LocalNeighborhoodSummary {
  nearWater: boolean;
  nearForest: boolean;
  nearResidential: boolean;
  nearMetro: boolean;
  readonly nearbyCategories: Set<string>;
}

function inspectNeighborhoodTerrainTile(
  state: CitySimState,
  terrain: SimTerrainView,
  idx: number,
  acc: LocalNeighborhoodSummary,
): void {
  if (!acc.nearWater && isWaterAt(terrain, idx)) acc.nearWater = true;
  if (!acc.nearForest && hasForestAt(terrain, state.clearedForestBits, idx)) {
    acc.nearForest = true;
  }
}

function inspectNeighborhoodTile(
  state: CitySimState,
  terrain: SimTerrainView,
  pos: { idx: number; dist: number },
  acc: LocalNeighborhoodSummary,
): void {
  if (pos.dist <= 4) inspectNeighborhoodTerrainTile(state, terrain, pos.idx, acc);
  const bId = u32At(state.buildingGrid, pos.idx);
  const b = bId > 0 ? state.buildings.get(bId) : undefined;
  if (b) {
    acc.nearbyCategories.add(b.category);
    if (b.type === 'residential') acc.nearResidential = true;
  }
  const fId = u32At(state.facilityGrid, pos.idx);
  if (fId > 0 && state.facilities.get(fId)?.kind === 'metro_station') acc.nearMetro = true;
}

function scanLocalNeighborhoodForCategory(
  state: CitySimState,
  terrain: SimTerrainView,
  cx: number,
  cy: number,
): LocalNeighborhoodSummary {
  const acc: LocalNeighborhoodSummary = {
    nearWater: false,
    nearForest: false,
    nearResidential: false,
    nearMetro: false,
    nearbyCategories: new Set<string>(),
  };
  const x0 = Math.max(0, cx - 8);
  const x1 = Math.min(SIM_MAP_SIZE - 1, cx + 8);
  const y0 = Math.max(0, cy - 8);
  const y1 = Math.min(SIM_MAP_SIZE - 1, cy + 8);
  for (let y = y0; y <= y1; y++) {
    const row = y << 8;
    for (let x = x0; x <= x1; x++) {
      const dist = Math.max(Math.abs(x - cx), Math.abs(y - cy));
      inspectNeighborhoodTile(state, terrain, { idx: row | x, dist }, acc);
    }
  }
  return acc;
}

interface TerrainPrefFlags {
  readonly isSlope: boolean;
  readonly isHill: boolean;
  readonly hasMineral: boolean;
  readonly nb: LocalNeighborhoodSummary;
}

const TERRAIN_PREF_EVALUATORS: Readonly<
  Partial<
    Record<
      BuildingCategorySpec['terrainPreference'][number],
      (f: TerrainPrefFlags) => number | undefined
    >
  >
> = {
  waterEdge: (f) => (f.nb.nearWater ? 1 : undefined),
  slope: (f) => (f.isSlope ? 1 : undefined),
  hill: (f) => (f.isHill ? 1 : undefined),
  forestEdge: (f) => (f.nb.nearForest ? 1 : undefined),
  mineral: (f) => (f.hasMineral ? 1 : undefined),
  awayFromResidential: (f) => (f.nb.nearResidential ? -1 : 1),
};

function matchesSingleTerrainPref(
  pref: BuildingCategorySpec['terrainPreference'][number],
  flags: TerrainPrefFlags,
): number | undefined {
  return TERRAIN_PREF_EVALUATORS[pref]?.(flags);
}

function computeTerrainMatchBps(
  spec: BuildingCategorySpec,
  terrain: SimTerrainView,
  tile: { x: number; y: number; tileIdx: number },
  nb: LocalNeighborhoodSummary,
  matchBps: number,
): number {
  const isSlope = isSlopeTile(terrain, tile.x, tile.y);
  const flags = {
    isSlope,
    isHill: getTileCorners(terrain, tile.x, tile.y).minHeight >= 2 || isSlope,
    hasMineral: decodeTerrainMineral(u8At(terrain.surface, tile.tileIdx)) > 0,
    nb,
  };
  for (const pref of spec.terrainPreference) {
    const res = matchesSingleTerrainPref(pref, flags);
    if (res === 1) return matchBps;
    if (res === -1) return 5_000;
  }
  return BPS_SCALE;
}

function computeClimateMatchBps(
  spec: BuildingCategorySpec,
  climate: Climate,
  matchBps: number,
): number {
  if (spec.climatePreference.includes('all')) return BPS_SCALE;
  return spec.climatePreference.includes(climate) ? matchBps : 5_000;
}

function computeCategoryDemandFactorBps(
  state: CitySimState,
  spec: BuildingCategorySpec,
  config: BalanceConfig,
): number {
  const minF = config.growth.minDemandFactorBps;
  const snap = state.localMarketSnapshot;
  if (spec.isMall) {
    const base = snap.mallSurplusByStarBps[0] > 0 ? BPS_SCALE : 8_000;
    if (spec.id === 'hospitality') {
      const mult = getStateRewardMultiplyBps(state, 'hospitality_demand', config);
      return Math.min(20_000, mulDivFloor(base, mult, BPS_SCALE));
    }
    return base;
  }
  const key = spec.marketKey ?? spec.id;
  const rate = snap.categorySaleRateBps[key];
  const unmet = snap.unmetDemand[key] ?? 0;
  if (rate !== undefined) return Math.max(minF, rate);
  return unmet > 0 ? BPS_SCALE : Math.max(minF, 5_000);
}

function isCategoryEligibleAtTile(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: BuildingCategorySpec,
  ctx: { tileIdx: number; typeMaxStar: number },
): boolean {
  if (spec.minStars > ctx.typeMaxStar) return false;
  if (spec.requiresMineralTile && decodeTerrainMineral(u8At(terrain.surface, ctx.tileIdx)) === 0) {
    return false;
  }
  return !spec.requiresPower || u8At(state.powerMask, ctx.tileIdx) !== 0;
}

function scoreSingleCategory(
  state: CitySimState,
  terrain: SimTerrainView,
  spec: BuildingCategorySpec,
  ctx: {
    x: number;
    y: number;
    tileIdx: number;
    climate: Climate;
    typeMaxStar: number;
    hasAgriTechPark: boolean;
    hasTechPark: boolean;
    nb: LocalNeighborhoodSummary;
    config: BalanceConfig;
  },
): number {
  if (!isCategoryEligibleAtTile(state, terrain, spec, ctx)) return 0;

  const m = ctx.config.growth.categoryScoreMultipliersBps;
  let score = mulDivFloor(
    m.base,
    computeCategoryDemandFactorBps(state, spec, ctx.config),
    BPS_SCALE,
  );
  score = mulDivFloor(
    score,
    computeTerrainMatchBps(spec, terrain, ctx, ctx.nb, m.terrainMatch),
    BPS_SCALE,
  );
  score = mulDivFloor(score, computeClimateMatchBps(spec, ctx.climate, m.climateMatch), BPS_SCALE);
  if (ctx.nb.nearbyCategories.has(spec.id))
    score = mulDivFloor(score, m.surroundingSameKind, BPS_SCALE);
  if (spec.relatedAgricultureCategories.some((c) => ctx.nb.nearbyCategories.has(c))) {
    score = mulDivFloor(score, m.relatedAgriculture, BPS_SCALE);
  }
  if (spec.id === 'highTech' && ctx.hasTechPark) {
    score = mulDivFloor(score, m.techParkForHighTech, BPS_SCALE);
  }
  if (spec.id === 'fintech' && ctx.nb.nearMetro) {
    score = mulDivFloor(score, m.metroDowntownForFintech, BPS_SCALE);
  }
  const effMaxStar = Math.min(getCategoryMaxStars(spec.id, ctx.hasAgriTechPark), ctx.typeMaxStar);
  return Math.max(1, mulDivFloor(score, effMaxStar, 4));
}

export function pickCategoryForTile(
  state: CitySimState,
  terrain: SimTerrainView,
  params: {
    zone: BrushZoneType;
    x: number;
    y: number;
    cityLevel: number;
    climate: Climate;
    seed: number;
    config: BalanceConfig;
  },
): BuildingCategorySpec | undefined {
  const specs = listCategoriesByBuildingType(params.zone);
  if (specs.length === 1) return specs[0];

  const hasAgriTechPark = hasStateRewardBuilding(state, 'agri_tech_park');
  const hasTechPark = hasStateRewardBuilding(state, 'tech_park');
  const typeMaxStar = getBuildingTypeStarCapForLevel(
    params.zone,
    params.cityLevel - 1,
    hasAgriTechPark,
    params.config,
  );
  const nb = scanLocalNeighborhoodForCategory(state, terrain, params.x, params.y);
  const tileIdx = (params.y << 8) | params.x;

  const scored: { spec: BuildingCategorySpec; weight: number }[] = [];
  let totalWeight = 0;
  for (const spec of specs) {
    const w = scoreSingleCategory(state, terrain, spec, {
      x: params.x,
      y: params.y,
      tileIdx,
      climate: params.climate,
      typeMaxStar,
      hasAgriTechPark,
      hasTechPark,
      nb,
      config: params.config,
    });
    if (w > 0) {
      scored.push({ spec, weight: w });
      totalWeight += w;
    }
  }
  if (scored.length === 0 || totalWeight <= 0) return undefined;

  let roll = mixSeed32(params.seed ^ 0x517cc1b7) % totalWeight;
  for (const item of scored) {
    if (roll < item.weight) return item.spec;
    roll -= item.weight;
  }
  return scored[0]?.spec;
}

export function findFirstMineralInRect(
  terrain: SimTerrainView,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): number | undefined {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const m = decodeTerrainMineral(terrain.surface[row + rect.anchorX + dx] ?? 0);
      if (m > 0) return m;
    }
  }
  return undefined;
}

function collectAdjacentSameCategoryVariants(
  state: CitySimState,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  category: BuildingCategory,
): Set<number> {
  const used = new Set<number>();
  const check = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= SIM_MAP_SIZE || y >= SIM_MAP_SIZE) return;
    const bId = u32At(state.buildingGrid, (y << 8) | x);
    if (bId <= 0) return;
    const b = state.buildings.get(bId);
    if (b?.category === category) used.add(b.variant);
  };
  for (let dx = 0; dx < rect.width; dx++) {
    check(rect.anchorX + dx, rect.anchorY - 1);
    check(rect.anchorX + dx, rect.anchorY + rect.depth);
  }
  for (let dy = 0; dy < rect.depth; dy++) {
    check(rect.anchorX - 1, rect.anchorY + dy);
    check(rect.anchorX + rect.width, rect.anchorY + dy);
  }
  return used;
}

function computeFootprintAvgEnv(
  state: CitySimState,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): number {
  let sum = 0;
  const area = Math.max(1, rect.width * rect.depth);
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      sum += state.envScoreGrid[row + rect.anchorX + dx] ?? 0;
    }
  }
  return Math.trunc(sum / area);
}

function pickDistinctVariantAndStyle(
  state: CitySimState,
  terrain: SimTerrainView,
  params: {
    id: number;
    spec: BuildingCategorySpec;
    placed: ValidPlacement;
    startStars: number;
    citySeed: number;
  },
): { variant: number; styleSeed: number } {
  const mineralType =
    params.spec.id === 'mineral' ? findFirstMineralInRect(terrain, params.placed) : undefined;
  const picked = pickBuildingVariantAndStyle({
    citySeed: params.citySeed,
    buildingId: params.id,
    growthCount: 1,
    category: params.spec.id,
    density: 'low',
    stars: params.startStars,
    terrainMineral: mineralType,
  });
  const varieties = getVarietiesForBuilding(params.spec.id, 'low', params.startStars);
  const adjVariants = collectAdjacentSameCategoryVariants(state, params.placed, params.spec.id);
  if (varieties.length <= 1 || !adjVariants.has(picked.variant)) {
    return { variant: picked.variant, styleSeed: picked.styleSeed };
  }
  for (let step = 1; step < varieties.length; step++) {
    const alt = (picked.variant + step) % varieties.length;
    if (!adjVariants.has(alt)) {
      return { variant: alt, styleSeed: mixSeed32(picked.styleSeed ^ Math.imul(step, 0x9e3779b1)) };
    }
  }
  return { variant: picked.variant, styleSeed: picked.styleSeed };
}

function clearFootprintForest(
  state: CitySimState,
  terrain: SimTerrainView,
  building: SyncBuilding,
): void {
  for (let dy = 0; dy < building.depth; dy++) {
    const row = (building.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < building.width; dx++) {
      const tIdx = row + building.anchorX + dx;
      if (hasForestAt(terrain, state.clearedForestBits, tIdx)) {
        setForestCleared(state, tIdx, true);
        setZoneForestPaid(state, tIdx, false);
      }
    }
  }
}

export function commitNewGrownBuilding(
  state: CitySimState,
  terrain: SimTerrainView,
  params: {
    zone: BrushZoneType;
    spec: BuildingCategorySpec;
    placed: ValidPlacement;
    citySeed: number;
    simTimeSec: number;
    simNowMs: number;
    config: BalanceConfig;
  },
): number {
  const id = allocateObjectId(state);
  const startStars = Math.max(1, params.spec.minStars);
  const { variant, styleSeed } = pickDistinctVariantAndStyle(state, terrain, {
    id,
    spec: params.spec,
    placed: params.placed,
    startStars,
    citySeed: params.citySeed,
  });

  const area = params.placed.width * params.placed.depth;
  const building: SyncBuilding = {
    id,
    type: params.zone,
    anchorX: params.placed.anchorX,
    anchorY: params.placed.anchorY,
    width: params.placed.width,
    depth: params.placed.depth,
    doorRoadId: params.placed.doorRoadId,
    category: params.spec.id,
    variant,
    styleSeed,
    growthCount: 1,
    density: 'low',
    stars: startStars,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: computeBuildingJobsByStars(params.zone, area, 'low', startStars, params.config),
    status: 'constructing',
    statusSince: params.simNowMs,
  };
  upsertBuilding(state, building);

  const rt = ensureBuildingRuntime(state, building, params.simTimeSec);
  rt.doorDir = params.placed.doorDir;
  rt.envAvg = computeFootprintAvgEnv(state, params.placed);
  clearFootprintForest(state, terrain, building);
  return id;
}

function decodeBrushZoneCode(zCode: number): BrushZoneType | undefined {
  if (zCode === 0) return undefined;
  const zone = decodeZoneType(zCode);
  return zone === 'none' || zone === 'waste' || zone === 'park' ? undefined : zone;
}

function isTileTerrainBuildableForZone(
  terrain: SimTerrainView,
  zone: BrushZoneType,
  tile: number,
  x: number,
  y: number,
): boolean {
  if (isWaterAt(terrain, tile) || isSaddleTile(terrain, x, y)) return false;
  return zone === 'agricultural' || isFlatTile(terrain, x, y);
}

function resolveCandidateBrushZone(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  tile: number,
): BrushZoneType | undefined {
  const zone = decodeBrushZoneCode(u8At(state.zoneGrid, tile));
  if (!zone || !isTileOpenForGrowth(state, tile) || u8At(state.waterMask, tile) === 0) {
    return undefined;
  }
  if (zone !== 'agricultural' && u8At(state.powerMask, tile) === 0) return undefined;
  const x = tile & 255;
  const y = tile >> 8;
  if (!hasAdjacentRoadTile(roadInfo.gradeMask, x, y)) return undefined;
  return isTileTerrainBuildableForZone(terrain, zone, tile, x, y) ? zone : undefined;
}

export function getCachedNormalRoadSurfaceInfo(
  state: CitySimState,
  cache: GrowthDerivedCache,
): NormalRoadSurfaceInfo {
  if (cache.roadInfo && cache.roadInfoGraph === state.roadGraph) {
    return cache.roadInfo;
  }
  const info = buildNormalRoadSurfaceInfo(state);
  cache.roadInfo = info;
  cache.roadInfoGraph = state.roadGraph;
  return info;
}

function collectCandidateTilesByZone(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  coarseCounts: Record<BrushZoneType, Uint16Array>,
  config: BalanceConfig,
): Record<BrushZoneType, ScoredCandidateTile[]> {
  const out: Record<BrushZoneType, ScoredCandidateTile[]> = {
    residential: [],
    commercial: [],
    industrial: [],
    agricultural: [],
  };
  if (state.zonePatches.length === 0) return out;
  const weights = config.growth.siteScoreWeightsBps;

  for (const patch of state.zonePatches) {
    const start = Math.max(0, patch.start);
    const end = Math.min(SIM_TILE_COUNT, patch.start + patch.count);
    for (let tile = start; tile < end; tile++) {
      const zone = resolveCandidateBrushZone(state, terrain, roadInfo, tile);
      if (!zone) continue;
      const adj = sampleCoarseAdjacency(coarseCounts[zone], tile & 255, tile >> 8);
      const env = clampInt(i16At(state.envScoreGrid, tile), -200, 200);
      out[zone].push({
        tileIndex: tile,
        score: adj * weights.sameKindAdjacency + env * weights.environment,
      });
    }
  }
  for (const zone of ZONE_ORDER) {
    out[zone].sort((a, b) => b.score - a.score || a.tileIndex - b.tileIndex);
  }
  return out;
}

export function getCachedCandidatesByZone(
  state: CitySimState,
  terrain: SimTerrainView,
  roadInfo: NormalRoadSurfaceInfo,
  config: BalanceConfig,
  cache: GrowthDerivedCache,
): Record<BrushZoneType, ScoredCandidateTile[]> {
  if (cache.candidatesValid && cache.candidatesTerrain === terrain && cache.candidatesByZone) {
    return cache.candidatesByZone;
  }
  const coarseCounts = buildCoarseTypeCounts(state);
  const built = collectCandidateTilesByZone(state, terrain, roadInfo, coarseCounts, config);
  cache.candidatesByZone = built;
  cache.candidatesTerrain = terrain;
  cache.candidatesValid = true;
  return built;
}
