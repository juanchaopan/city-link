/**
 * 四根需求条计算、确定性长新楼（选址/类别/占地/开门/清森林）与每日 id%24 轮转升降星/密度。
 *
 * 严格遵循纯整数与确定性 PRNG（`citySeed ^ buildingId ^ growthCount`），零 Math.random / Date。
 */

import type { Climate, DensityTier, SyncBuilding } from '@city-link/protocol';
import {
  deriveBuildingSeed,
  getBuildingCategorySpec,
  getCategoryMaxStars,
  getCategoryMinStars,
  getVarietiesForBuilding,
  isMallCategory,
  isOfficeCategory,
  listCategoriesByBuildingType,
  mixSeed32,
  pickBuildingVariantAndStyle,
} from './building-catalog';
import type { BuildingCategory, BuildingCategorySpec } from './building-catalog';
import { getSatisfactionTier } from './satisfaction-sim';
import {
  decodeDensityTier,
  decodeZoneType,
  encodeZoneType,
  getLowEffectiveStarDays,
  getMallLowSaleDays,
  packLowPerfDays,
} from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig, LotDimensionRange } from './config/types';
import { ceilDiv, clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  apportionLargestRemainder,
  atZero,
  computeBuildingJobsByStars,
  computeResidentialCapacity,
  ensureBuildingRuntime,
  ensureRoadGraphFresh,
  getBuildingDenseIndex,
  getBuildingTypeStarCapForLevel,
  getEligibleJobTiersForEdu,
  getJobAssignmentsCache,
  getOrInitDenseRuntime,
  getStateRewardMultiplyBps,
  hasStateRewardBuilding,
  i16At,
  i32At,
  i8At,
  isOperationalNormalRoadSlot,
  lookupBuildingDenseSlot,
  ORTHO_DX,
  ORTHO_DY,
  u16At,
  u32At,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import {
  allocateObjectId,
  getRoadSegmentTiles,
  isTileReservedByPendingUpgrade,
  markBuildingDerivedDirty,
  setForestCleared,
  setZoneForestPaid,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  upsertBuilding,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
import {
  decodeTerrainMineral,
  getTileCorners,
  hasForestAt,
  isFlatTile,
  isSaddleTile,
  isSlopeTile,
  isWaterAt,
  isWaterSurface,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import type { BrushZoneType } from './zone-actions';

const COARSE_SHIFT = 3;
const COARSE_DIM = SIM_MAP_SIZE >> COARSE_SHIFT;
const COARSE_CELLS = COARSE_DIM * COARSE_DIM;

const ZONE_ORDER: readonly BrushZoneType[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

const DENSITY_ORDER: readonly DensityTier[] = ['low', 'medium', 'high'];

/** `stepBuildingGrowth` 的输入上下文。 */
export interface BuildingGrowthContext {
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  readonly climate: Climate;
  readonly simNowMs: number;
  readonly citySeed?: number;
  readonly config?: BalanceConfig;
}

/** 单小时长新楼结果摘要。 */
export interface BuildingGrowthResult {
  readonly createdBuildingIds: readonly number[];
  readonly createdByType: Readonly<Record<BrushZoneType, number>>;
}

/** `stepDailyBuildingEvaluation` 的输入上下文。 */
export interface DailyBuildingEvalContext {
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  readonly hourSlot: number;
  readonly simNowMs: number;
  readonly citySeed?: number;
  readonly config?: BalanceConfig;
}

/** 单小时轮转升降星/密度判定结果摘要。 */
export interface DailyBuildingEvalResult {
  readonly evaluatedCount: number;
  readonly upgradedStarIds: readonly number[];
  readonly downgradedStarIds: readonly number[];
  readonly upgradedDensityIds: readonly number[];
  readonly downgradedDensityIds: readonly number[];
}

function densityIndex(d: DensityTier): number {
  if (d === 'low') return 0;
  if (d === 'medium') return 1;
  return 2;
}

function isTileEmptyOfInfra(state: CitySimState, tile: number): boolean {
  return (
    u32At(state.buildingGrid, tile) === 0 &&
    u32At(state.groundRoadGrid, tile) === 0 &&
    u32At(state.elevatedRoadGrid, tile) === 0 &&
    u32At(state.facilityGrid, tile) === 0 &&
    u32At(state.railGrid, tile) === 0 &&
    !isTileReservedByPendingUpgrade(state, tile & 255, tile >> 8)
  );
}

interface CachedEmployerDemandTotals {
  readonly buildingsVersion: number;
  readonly statusVersion: number;
  readonly metaVersion: number;
  readonly config: BalanceConfig;
  readonly totalJobs: number;
  readonly mallCapacity: number;
  readonly nonOfficeJobs: number;
  readonly officeJobs: number;
}

interface GrowthDerivedCache {
  agriCountValid: boolean;
  agriCountTerrain: SimTerrainView | null;
  openBuildableAgriCount: number;
  roadInfoGraph: RoadGraph | null;
  roadInfo: NormalRoadSurfaceInfo | null;
  candidatesValid: boolean;
  candidatesTerrain: SimTerrainView | null;
  candidatesByZone: Record<BrushZoneType, ScoredCandidateTile[]> | null;
  empDemandTotals: CachedEmployerDemandTotals | null;
}

const GROWTH_CACHE = new WeakMap<CitySimState, GrowthDerivedCache>();

function syncGrowthDerivedCache(state: CitySimState): GrowthDerivedCache {
  let cache = GROWTH_CACHE.get(state);
  if (!cache) {
    cache = {
      agriCountValid: false,
      agriCountTerrain: null,
      openBuildableAgriCount: 0,
      roadInfoGraph: null,
      roadInfo: null,
      candidatesValid: false,
      candidatesTerrain: null,
      candidatesByZone: null,
      empDemandTotals: null,
    };
    GROWTH_CACHE.set(state, cache);
  }
  if (state.zoneCandidatesDirty) {
    cache.agriCountValid = false;
    cache.candidatesValid = false;
    state.zoneCandidatesDirty = false;
  }
  return cache;
}

function countOpenBuildableAgriTiles(state: CitySimState, terrain: SimTerrainView): number {
  const cache = syncGrowthDerivedCache(state);
  if (cache.agriCountValid && cache.agriCountTerrain === terrain) {
    return cache.openBuildableAgriCount;
  }
  const agrCode = encodeZoneType('agricultural');
  let count = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const zCode = u8At(state.zoneGrid, tile);
    if ((zCode !== 0 && zCode !== agrCode) || !isTileEmptyOfInfra(state, tile)) continue;
    if (
      isWaterSurface(u8At(terrain.surface, tile)) ||
      isSaddleTile(terrain, tile & 255, tile >> 8)
    ) {
      continue;
    }
    count += 1;
  }
  cache.openBuildableAgriCount = count;
  cache.agriCountTerrain = terrain;
  cache.agriCountValid = true;
  return count;
}

interface DemandCityStats {
  totalPop: number;
  totalJobs: number;
  filledJobs: number;
  underemployedWorkers: number;
  mallCapacity: number;
  nonOfficeJobs: number;
  officeJobs: number;
  resPopByIncomeStar: [number, number, number, number];
  satWeightedSum: number;
  satPop: number;
  satHouseSum: number;
  satHouseCount: number;
}

function accumulateResDemandStat(
  b: SyncBuilding,
  rt: { readonly satisfaction: number; readonly visualStars: number } | undefined,
  stats: DemandCityStats,
  baseSat: number,
): void {
  const r = b.residentsByEdu;
  const pop = r[0] + r[1] + r[2] + r[3];
  if (b.status !== 'constructing') {
    const sat = rt?.satisfaction ?? baseSat;
    stats.satWeightedSum += sat * pop;
    stats.satPop += pop;
    stats.satHouseSum += sat;
    stats.satHouseCount += 1;
  }
  if (b.status === 'vacating') return;
  stats.totalPop += pop;
  const rawStar = (rt?.visualStars ?? b.stars) - 1;
  const sIdx = rawStar < 0 ? 0 : rawStar > 3 ? 3 : rawStar;
  stats.resPopByIncomeStar[sIdx] = (stats.resPopByIncomeStar[sIdx] ?? 0) + pop;
}

function isEmployerDemandCacheValid(
  state: CitySimState,
  index: BuildingDenseIndex,
  prev: CachedEmployerDemandTotals | null,
  config: BalanceConfig,
): prev is CachedEmployerDemandTotals {
  return (
    prev !== null &&
    index.count > 256 &&
    prev.buildingsVersion === index.version &&
    prev.statusVersion === state.buildingStatusVersion &&
    prev.metaVersion === index.metaVersion &&
    prev.config === config
  );
}

function accumulateSingleEmployerTotals(
  b: SyncBuilding,
  isMall: boolean,
  isOffice: boolean,
  totals: { totalJobs: number; mallCapacity: number; nonOfficeJobs: number; officeJobs: number },
  cfg: { mults: BalanceConfig['growth']['densityMultipliers']; mallBase: number },
): void {
  const j = b.jobsByStars;
  const jobs = j[0] + j[1] + j[2] + j[3];
  totals.totalJobs += jobs;
  if (b.type === 'commercial' && isMall) {
    totals.mallCapacity += b.width * b.depth * cfg.mults[b.density] * cfg.mallBase;
    totals.nonOfficeJobs += jobs;
  } else if (b.type === 'commercial' && isOffice) {
    totals.officeJobs += jobs;
  } else {
    totals.nonOfficeJobs += jobs;
  }
}

function getCachedEmployerDemandTotals(
  state: CitySimState,
  index: BuildingDenseIndex,
  config: BalanceConfig,
): CachedEmployerDemandTotals {
  const cache = syncGrowthDerivedCache(state);
  if (isEmployerDemandCacheValid(state, index, cache.empDemandTotals, config)) {
    return cache.empDemandTotals;
  }
  const totals = { totalJobs: 0, mallCapacity: 0, nonOfficeJobs: 0, officeJobs: 0 };
  const all = index.all;
  const cfg = {
    mults: config.growth.densityMultipliers,
    mallBase: config.growth.lowDensityBasePerTile.mallServiceCapacityPerDay,
  };
  for (const slot of index.employerSlots) {
    const b = all[slot];
    if (!b || b.status === 'vacating') continue;
    accumulateSingleEmployerTotals(
      b,
      (index.isMall[slot] ?? 0) !== 0,
      (index.isOffice[slot] ?? 0) !== 0,
      totals,
      cfg,
    );
  }
  const next: CachedEmployerDemandTotals = {
    buildingsVersion: index.version,
    statusVersion: state.buildingStatusVersion,
    metaVersion: index.metaVersion,
    config,
    ...totals,
  };
  cache.empDemandTotals = next;
  return next;
}

function collectDemandCityStats(state: CitySimState, config: BalanceConfig): DemandCityStats {
  const index = getBuildingDenseIndex(state);
  const empTotals = getCachedEmployerDemandTotals(state, index, config);
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const stats: DemandCityStats = {
    totalPop: 0,
    totalJobs: empTotals.totalJobs,
    filledJobs: jobCache.totalFilledJobs,
    underemployedWorkers: jobCache.underemployedWorkers,
    mallCapacity: empTotals.mallCapacity,
    nonOfficeJobs: empTotals.nonOfficeJobs,
    officeJobs: empTotals.officeJobs,
    resPopByIncomeStar: [0, 0, 0, 0],
    satWeightedSum: 0,
    satPop: 0,
    satHouseSum: 0,
    satHouseCount: 0,
  };
  const baseSat = config.growth.satisfaction.baseScore;
  const all = index.all;
  const runtimes = index.runtimes;
  const resSlots = index.residentialSlots;

  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (b) accumulateResDemandStat(b, runtimes[slot], stats, baseSat);
  }
  return stats;
}

function computeIndustrialDemandFactorBps(
  state: CitySimState,
  cityLevel: number,
  config: BalanceConfig,
): number {
  const minF = config.growth.minDemandFactorBps;
  const maxIndStar = atZero(config.experience.indStarCaps, clampInt(cityLevel - 1, 0, 9));
  const snap = state.localMarketSnapshot;
  let sum = 0;
  let count = 0;
  for (const spec of listCategoriesByBuildingType('industrial')) {
    if (spec.minStars > maxIndStar) continue;
    const rate = snap.categorySaleRateBps[spec.id];
    const unmet = snap.unmetDemand[spec.id] ?? 0;
    const f = rate !== undefined ? Math.max(minF, rate) : unmet > 0 ? BPS_SCALE : minF;
    sum += clampInt(f, minF, BPS_SCALE);
    count += 1;
  }
  return count > 0 ? Math.max(minF, floorDiv(sum, count)) : minF;
}

function computeCommercialNeededTiles(
  state: CitySimState,
  stats: DemandCityStats,
  config: BalanceConfig,
): number {
  const base = config.growth.lowDensityBasePerTile;
  const mallRates = config.demand.residentDemandPerDayBps.mallConsumptionByStar;
  const towerMult = getStateRewardMultiplyBps(state, 'com_office_demand', config);
  let mallDemand = 0;
  for (let s = 0; s < 4; s++) {
    mallDemand += mulDivFloor(atZero(stats.resPopByIncomeStar, s), atZero(mallRates, s), BPS_SCALE);
  }
  mallDemand = mulDivFloor(mallDemand, towerMult, BPS_SCALE);
  const officeJobDemand = mulDivFloor(
    mulDivFloor(
      stats.nonOfficeJobs,
      config.demand.officeServiceDemandPerNonOfficeJobBps,
      BPS_SCALE,
    ),
    towerMult,
    BPS_SCALE,
  );
  const mallGap = Math.max(0, mallDemand - stats.mallCapacity);
  const officeGap = Math.max(0, officeJobDemand - stats.officeJobs);
  return ceilDiv(mallGap, base.mallServiceCapacityPerDay) + ceilDiv(officeGap, base.officeJobs);
}

function computeAgriculturalNeededTiles(
  state: CitySimState,
  terrain: SimTerrainView,
  cityLevel: number,
  config: BalanceConfig,
): number {
  if (cityLevel < 2) return 0;
  const g = config.growth;
  const snap = state.localMarketSnapshot;
  const agrRate = snap.categorySaleRateBps.agriculture;
  const agrUnmet = snap.unmetDemand.agriculture ?? 0;
  const raw =
    agrRate !== undefined
      ? Math.max(g.minDemandFactorBps, agrRate)
      : agrUnmet > 0
        ? BPS_SCALE
        : g.minDemandFactorBps;
  const agrFactor = clampInt(raw, g.minDemandFactorBps, BPS_SCALE);
  const buildable = countOpenBuildableAgriTiles(state, terrain);
  return mulDivFloor(
    mulDivFloor(buildable, agrFactor, BPS_SCALE),
    g.agricultureDemandScaleBps,
    BPS_SCALE,
  );
}

function smoothDemandBar(neededTiles: number, taxMultBps: number, smoothC: number): number {
  if (neededTiles <= 0) return 0;
  const adjusted = mulDivFloor(neededTiles, taxMultBps, BPS_SCALE);
  if (adjusted <= 0) return 0;
  return clampInt(floorDiv(adjusted * BPS_SCALE, adjusted + smoothC), 0, BPS_SCALE);
}

/**
 * 重算四根实时需求条（住宅、商业、工业、农业，单位 bps 0..10_000）并写回 `state.demandBars`。
 */
export function computeDemandBars(
  state: CitySimState,
  terrain: SimTerrainView,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): [number, number, number, number] {
  const lvIdx = clampInt(cityLevel - 1, 0, 9);
  const g = config.growth;
  const base = g.lowDensityBasePerTile;
  const smoothC = atZero(g.demandBarSmoothConstantByLevel, lvIdx);
  const taxMult = g.taxDemandMultipliersBps;
  const stats = collectDemandCityStats(state, config);

  const avgSatScore =
    stats.satPop > 0
      ? Math.trunc(stats.satWeightedSum / stats.satPop)
      : stats.satHouseCount > 0
        ? Math.trunc(stats.satHouseSum / stats.satHouseCount)
        : config.growth.satisfaction.baseScore;
  const avgSatTier = getSatisfactionTier(avgSatScore, config);
  const emptyJobs = Math.max(0, stats.totalJobs - stats.filledJobs);
  const resBase = atZero(g.residentialBaseDemandByLevel, lvIdx);
  const resNeeded = avgSatTier === 0 ? 0 : ceilDiv(emptyJobs + resBase, base.residentialResidents);

  const comNeeded = computeCommercialNeededTiles(state, stats, config);
  const surplusWorkers =
    Math.max(0, stats.totalPop - stats.filledJobs) + stats.underemployedWorkers;
  const indNeeded = ceilDiv(
    mulDivFloor(
      surplusWorkers,
      computeIndustrialDemandFactorBps(state, cityLevel, config),
      BPS_SCALE,
    ),
    base.industrialJobs,
  );
  const agrNeeded = computeAgriculturalNeededTiles(state, terrain, cityLevel, config);

  const bars: [number, number, number, number] = [
    smoothDemandBar(resNeeded, taxMult[state.taxByClass.residential], smoothC),
    smoothDemandBar(comNeeded, taxMult[state.taxByClass.commercial], smoothC),
    smoothDemandBar(indNeeded, taxMult[state.taxByClass.industrial], smoothC),
    smoothDemandBar(agrNeeded, taxMult[state.taxByClass.agricultural], smoothC),
  ];
  state.demandBars = bars;
  return bars;
}

interface NormalRoadSurfaceInfo {
  readonly gradeMask: Uint8Array;
  readonly segIdGrid: Uint32Array;
  readonly diagMask: Uint8Array;
}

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
  if (u8At(state.zoneGrid, idx) !== zCode || !isTileEmptyOfInfra(state, idx)) return false;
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

function pickLotPlacement(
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

function pickCategoryForTile(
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

function findFirstMineralInRect(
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

function commitNewGrownBuilding(
  state: CitySimState,
  terrain: SimTerrainView,
  params: {
    zone: BrushZoneType;
    spec: BuildingCategorySpec;
    placed: ValidPlacement;
    citySeed: number;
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

  const rt = ensureBuildingRuntime(state, building, state.simTime);
  rt.doorDir = params.placed.doorDir;
  rt.envAvg = computeFootprintAvgEnv(state, params.placed);
  clearFootprintForest(state, terrain, building);
  return id;
}

interface ScoredCandidateTile {
  readonly tileIndex: number;
  readonly score: number;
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
  if (!zone || !isTileEmptyOfInfra(state, tile) || u8At(state.waterMask, tile) === 0) {
    return undefined;
  }
  if (zone !== 'agricultural' && u8At(state.powerMask, tile) === 0) return undefined;
  const x = tile & 255;
  const y = tile >> 8;
  if (!hasAdjacentRoadTile(roadInfo.gradeMask, x, y)) return undefined;
  return isTileTerrainBuildableForZone(terrain, zone, tile, x, y) ? zone : undefined;
}

function getCachedNormalRoadSurfaceInfo(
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

function getCachedCandidatesByZone(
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

function growBuildingsForSingleZone(
  state: CitySimState,
  zone: BrushZoneType,
  candidates: readonly ScoredCandidateTile[],
  ctx: {
    terrain: SimTerrainView;
    roadInfo: NormalRoadSurfaceInfo;
    cityLevel: number;
    climate: Climate;
    simNowMs: number;
    citySeed: number;
    quota: number;
    config: BalanceConfig;
  },
): number[] {
  const created: number[] = [];
  for (const cand of candidates) {
    if (created.length >= ctx.quota) break;
    if (u32At(state.buildingGrid, cand.tileIndex) !== 0) continue;

    const cx = cand.tileIndex & 255;
    const cy = cand.tileIndex >> 8;
    const densityCap =
      zone === 'agricultural' ? 'low' : decodeDensityTier(u8At(state.densityGrid, cand.tileIndex));
    const seed = deriveBuildingSeed(ctx.citySeed, state.nextObjectId, 0);
    const spec = pickCategoryForTile(state, ctx.terrain, {
      zone,
      x: cx,
      y: cy,
      cityLevel: ctx.cityLevel,
      climate: ctx.climate,
      seed,
      config: ctx.config,
    });
    if (!spec) continue;
    const placed = pickLotPlacement(state, ctx.terrain, ctx.roadInfo, {
      cx,
      cy,
      zone,
      spec,
      densityCap,
      seed,
      config: ctx.config,
    });
    if (!placed) continue;
    created.push(commitNewGrownBuilding(state, ctx.terrain, { ...ctx, zone, spec, placed }));
  }
  return created;
}

function hasAnyActiveZoneDemand(state: CitySimState, cityLevel: number): boolean {
  return (
    state.demandBars[0] > 0 ||
    state.demandBars[1] > 0 ||
    state.demandBars[2] > 0 ||
    (cityLevel >= 2 && state.demandBars[3] > 0)
  );
}

/**
 * 每小时确定性长新楼：按需求条限额在满足贴路/水电/平地条件的空分区内挑格、挑类、挑大占地矩形并清树开工。
 */
export function stepBuildingGrowth(
  state: CitySimState,
  ctx: BuildingGrowthContext,
): BuildingGrowthResult {
  const createdByType: Record<BrushZoneType, number> = {
    residential: 0,
    commercial: 0,
    industrial: 0,
    agricultural: 0,
  };
  if (state.zonePatches.length === 0 || !hasAnyActiveZoneDemand(state, ctx.cityLevel)) {
    return { createdBuildingIds: [], createdByType };
  }

  const config = ctx.config ?? BALANCE_CONFIG_V1;
  const citySeed = ctx.citySeed ?? 1;
  ensureRoadGraphFresh(state, config);

  const cache = syncGrowthDerivedCache(state);
  const roadInfo = getCachedNormalRoadSurfaceInfo(state, cache);
  const candidatesByZone = getCachedCandidatesByZone(state, ctx.terrain, roadInfo, config, cache);
  const lvIdx = clampInt(ctx.cityLevel - 1, 0, 9);
  const maxPerCat = atZero(config.growth.maxNewBuildingsPerCategoryPerHourByLevel, lvIdx);

  const createdBuildingIds: number[] = [];
  for (let zIdx = 0; zIdx < ZONE_ORDER.length; zIdx++) {
    const zone = ZONE_ORDER[zIdx];
    const barBps = atZero(state.demandBars, zIdx);
    if (!zone || barBps <= 0 || (zone === 'agricultural' && ctx.cityLevel < 2)) continue;
    const quota = ceilDiv(barBps * maxPerCat, BPS_SCALE);
    const ids = growBuildingsForSingleZone(state, zone, candidatesByZone[zone], {
      ...ctx,
      roadInfo,
      citySeed,
      quota,
      config,
    });
    createdByType[zone] = ids.length;
    createdBuildingIds.push(...ids);
  }
  return { createdBuildingIds, createdByType };
}

function deductJobRowFromTalentPool(
  index: BuildingDenseIndex,
  row: {
    readonly residentialId: number;
    readonly employerId: number;
    readonly edu: number;
    readonly count: number;
  },
  pool: [number, number, number, number],
): void {
  if (row.count <= 0) return;
  const resSlot = lookupBuildingDenseSlot(index, row.residentialId);
  const res = resSlot >= 0 ? index.all[resSlot] : undefined;
  if (!res || res.status === 'constructing' || res.status === 'vacating') return;
  const empSlot = lookupBuildingDenseSlot(index, row.employerId);
  const emp = empSlot >= 0 ? index.all[empSlot] : undefined;
  if (!emp || row.edu >= emp.stars) return;
  const e = clampInt(row.edu, 0, 3);
  pool[e] = Math.max(0, (pool[e] ?? 0) - row.count);
}

function computeCitySurplusTalentPool(state: CitySimState): [number, number, number, number] {
  const index = getBuildingDenseIndex(state);
  const pool: [number, number, number, number] = [0, 0, 0, 0];
  for (const b of index.residentials) {
    if (b.status === 'constructing' || b.status === 'vacating') continue;
    pool[0] += b.residentsByEdu[0];
    pool[1] += b.residentsByEdu[1];
    pool[2] += b.residentsByEdu[2];
    pool[3] += b.residentsByEdu[3];
  }
  for (const row of state.jobAssignments) {
    deductJobRowFromTalentPool(index, row, pool);
  }
  return pool;
}

function drawTalentForTier(
  work: [number, number, number, number],
  starIdx: number,
  need: number,
  allowVocational: boolean,
): number {
  let rem = need;
  for (let e = starIdx; e <= 3 && rem > 0; e++) {
    const take = Math.min(rem, atZero(work, e));
    work[e] = atZero(work, e) - take;
    rem -= take;
  }
  if (rem > 0 && allowVocational) {
    for (let e = 1; e >= 0 && rem > 0; e--) {
      const take = Math.min(rem, atZero(work, e));
      work[e] = atZero(work, e) - take;
      rem -= take;
    }
  }
  return rem;
}

function tryConsumeTalentForAddedJobs(
  pool: [number, number, number, number],
  addedByStar: readonly [number, number, number, number],
  opts: {
    isIndustrial: boolean;
    isOffice: boolean;
    hasVocational: boolean;
    hasConvention: boolean;
    config: BalanceConfig;
  },
): boolean {
  const work: [number, number, number, number] = [pool[0], pool[1], pool[2], pool[3]];
  const relaxBps =
    opts.isOffice && opts.hasConvention
      ? BPS_SCALE - opts.config.growth.conventionCenterOfficeEduRelaxBps
      : BPS_SCALE;

  for (let s = 3; s >= 0; s--) {
    let need = atZero(addedByStar, s);
    if (s >= 2 && relaxBps < BPS_SCALE) need = mulDivFloor(need, relaxBps, BPS_SCALE);
    if (need <= 0) continue;
    const allowVoc = s === 2 && opts.isIndustrial && opts.hasVocational;
    if (drawTalentForTier(work, s, need, allowVoc) > 0) return false;
  }
  pool[0] = work[0];
  pool[1] = work[1];
  pool[2] = work[2];
  pool[3] = work[3];
  return true;
}

function reconcileEmployerWorkersAfterRebuild(
  state: CitySimState,
  b: SyncBuilding,
  hasVocational: boolean,
): void {
  const cap: [number, number, number, number] = [...b.jobsByStars];
  const isInd = b.type === 'industrial';
  const rows = state.jobAssignments
    .filter((r) => r.employerId === b.id && r.count > 0)
    .sort((a, c) => c.edu - a.edu || a.residentialId - c.residentialId);

  let anyRemoved = false;
  for (const row of rows) {
    let rem = row.count;
    let kept = 0;
    const tiers = getEligibleJobTiersForEdu(row.edu, isInd && hasVocational);
    for (const s of tiers) {
      if (rem <= 0) break;
      const avail = cap[s] ?? 0;
      if (avail <= 0) continue;
      const take = Math.min(rem, avail);
      cap[s] = avail - take;
      kept += take;
      rem -= take;
    }
    if (kept < row.count) {
      row.count = kept;
      anyRemoved = true;
    }
  }
  if (anyRemoved) {
    state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
    state.jobAssignmentsVersion += 1;
  }
}

function trimResJobRowsForEdu(
  state: CitySimState,
  resId: number,
  edu: number,
  maxAtEdu: number,
): void {
  const rows = state.jobAssignments.filter((r) => r.residentialId === resId && r.edu === edu);
  const sum = rows.reduce((acc, r) => acc + r.count, 0);
  let rowExcess = sum - maxAtEdu;
  for (let i = rows.length - 1; i >= 0 && rowExcess > 0; i--) {
    const r = rows[i];
    if (!r) continue;
    const cut = Math.min(r.count, rowExcess);
    r.count -= cut;
    rowExcess -= cut;
  }
}

function trimResidentialOverflowAfterDowngrade(
  state: CitySimState,
  b: SyncBuilding,
  config: BalanceConfig,
): void {
  const cap = computeResidentialCapacity(b, config);
  const pop = b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  const excess = pop - cap;
  if (excess <= 0) return;

  const cuts = apportionLargestRemainder(excess, b.residentsByEdu);
  for (let e = 0; e < 4; e++) {
    b.residentsByEdu[e] = Math.max(0, atZero(b.residentsByEdu, e) - atZero(cuts, e));
    trimResJobRowsForEdu(state, b.id, e, atZero(b.residentsByEdu, e));
  }
  state.jobAssignments = state.jobAssignments.filter((r) => r.count > 0);
  state.jobAssignmentsVersion += 1;
}

function resolveNextResidentialDensity(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    satScore: number;
    zoneDensityCap: DensityTier;
    hasUtilities: boolean;
    config: BalanceConfig;
  },
): DensityTier {
  const satTier = getSatisfactionTier(ctx.satScore, ctx.config);
  const curD = densityIndex(b.density);
  const capD = densityIndex(ctx.zoneDensityCap);
  if (curD > capD || !ctx.hasUtilities || (satTier <= 1 && curD > 0)) {
    return DENSITY_ORDER[Math.max(0, curD - 1)] ?? 'low';
  }
  if (satTier >= 3 && state.demandBars[0] > 0 && curD < capD) {
    return DENSITY_ORDER[curD + 1] ?? b.density;
  }
  return b.density;
}

function shouldCompanyDowngradeStar(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    minStar: number;
    maxAllowedStar: number;
    hasUtilities: boolean;
    mallLowSaleDays: number;
    isMall: boolean;
    config: BalanceConfig;
  },
): boolean {
  if (b.stars > ctx.maxAllowedStar) return true;
  if (b.stars <= ctx.minStar) return false;
  if (state.taxHighDays[b.type] >= ctx.config.money.highTaxDowngradeDays) return true;
  if (!ctx.hasUtilities) return true;
  return ctx.isMall && ctx.mallLowSaleDays >= ctx.config.growth.lowPerformanceDowngradeDays;
}

function diffJobsTuple4(
  nextJobs: readonly [number, number, number, number],
  baseJobs: readonly [number, number, number, number],
): [number, number, number, number] {
  return [
    Math.max(0, nextJobs[0] - baseJobs[0]),
    Math.max(0, nextJobs[1] - baseJobs[1]),
    Math.max(0, nextJobs[2] - baseJobs[2]),
    Math.max(0, nextJobs[3] - baseJobs[3]),
  ];
}

function canCompanyAttemptStarUpgrade(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    maxAllowedStar: number;
    hasUtilities: boolean;
    lowPerfDays: number;
    isMall: boolean;
    config: BalanceConfig;
  },
): boolean {
  if (b.stars >= ctx.maxAllowedStar || state.taxByClass[b.type] === 'high') return false;
  if (!ctx.hasUtilities || ctx.lowPerfDays > 0) return false;
  if (
    ctx.isMall &&
    atZero(state.localMarketSnapshot.mallSurplusByStarBps, b.stars) <
      ctx.config.growth.mallUpgradeSurplusBps
  ) {
    return false;
  }
  return true;
}

function evaluateCompanyStarChange(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    simTimeSec: number;
    holdSec: number;
    maxAllowedStar: number;
    hasUtilities: boolean;
    getTalentPool: () => [number, number, number, number];
    hasVocational: boolean;
    hasConvention: boolean;
    config: BalanceConfig;
  },
): number {
  const rt = ensureBuildingRuntime(state, b, 0);
  if (ctx.simTimeSec < rt.starsSince + ctx.holdSec) return b.stars;
  const minStar = getCategoryMinStars(b.category);
  const isMall = b.type === 'commercial' && isMallCategory(b.category);
  if (
    shouldCompanyDowngradeStar(state, b, {
      ...ctx,
      minStar,
      mallLowSaleDays: getMallLowSaleDays(rt.lowPerfDays),
      isMall,
    })
  ) {
    return Math.max(minStar, b.stars - 1);
  }
  if (!canCompanyAttemptStarUpgrade(state, b, { ...ctx, lowPerfDays: rt.lowPerfDays, isMall })) {
    return b.stars;
  }
  const nextJobs = computeBuildingJobsByStars(
    b.type,
    b.width * b.depth,
    b.density,
    b.stars + 1,
    ctx.config,
  );
  const ok = tryConsumeTalentForAddedJobs(
    ctx.getTalentPool(),
    diffJobsTuple4(nextJobs, b.jobsByStars),
    {
      isIndustrial: b.type === 'industrial',
      isOffice: b.type === 'commercial' && isOfficeCategory(b.category),
      hasVocational: ctx.hasVocational,
      hasConvention: ctx.hasConvention,
      config: ctx.config,
    },
  );
  return ok ? b.stars + 1 : b.stars;
}

function shouldCompanyDowngradeDensity(
  curD: number,
  capD: number,
  hasUtilities: boolean,
  lowEffStarDays: number,
  downgradeDays: number,
): boolean {
  if (curD > capD) return true;
  return curD > 0 && (!hasUtilities || lowEffStarDays >= downgradeDays);
}

function canCompanyAttemptDensityUpgrade(
  state: CitySimState,
  b: SyncBuilding,
  curD: number,
  capD: number,
  hasUtilities: boolean,
): boolean {
  if (curD >= capD || !hasUtilities || state.taxByClass[b.type] === 'high') return false;
  const demandIdx = b.type === 'commercial' ? 1 : 2;
  return atZero(state.demandBars, demandIdx) > 0;
}

function evaluateCompanyDensityChange(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    simTimeSec: number;
    holdSec: number;
    zoneDensityCap: DensityTier;
    nextStars: number;
    hasUtilities: boolean;
    getTalentPool: () => [number, number, number, number];
    hasVocational: boolean;
    hasConvention: boolean;
    config: BalanceConfig;
  },
): DensityTier {
  if (b.type === 'agricultural') return 'low';
  const rt = ensureBuildingRuntime(state, b, 0);
  if (ctx.simTimeSec < rt.densitySince + ctx.holdSec) return b.density;

  const curD = densityIndex(b.density);
  const capD = densityIndex(ctx.zoneDensityCap);
  if (
    shouldCompanyDowngradeDensity(
      curD,
      capD,
      ctx.hasUtilities,
      getLowEffectiveStarDays(rt.lowPerfDays),
      ctx.config.growth.lowPerformanceDowngradeDays,
    )
  ) {
    return DENSITY_ORDER[Math.max(0, curD - 1)] ?? 'low';
  }
  if (!canCompanyAttemptDensityUpgrade(state, b, curD, capD, ctx.hasUtilities)) {
    return b.density;
  }

  const candDensity = DENSITY_ORDER[curD + 1] ?? b.density;
  const area = b.width * b.depth;
  const baseJobs = computeBuildingJobsByStars(b.type, area, b.density, ctx.nextStars, ctx.config);
  const upJobs = computeBuildingJobsByStars(b.type, area, candDensity, ctx.nextStars, ctx.config);
  const ok = tryConsumeTalentForAddedJobs(ctx.getTalentPool(), diffJobsTuple4(upJobs, baseJobs), {
    isIndustrial: b.type === 'industrial',
    isOffice: b.type === 'commercial' && isOfficeCategory(b.category),
    hasVocational: ctx.hasVocational,
    hasConvention: ctx.hasConvention,
    config: ctx.config,
  });
  return ok ? candDensity : b.density;
}

function applyBuildingRebuild(
  state: CitySimState,
  terrain: SimTerrainView,
  b: SyncBuilding,
  params: {
    nextStars: number;
    nextDensity: DensityTier;
    simNowMs: number;
    simTimeSec: number;
    citySeed: number;
    hasVocational: boolean;
    config: BalanceConfig;
  },
): void {
  const starChanged = params.nextStars !== b.stars;
  const densityChanged = params.nextDensity !== b.density;
  const rt = ensureBuildingRuntime(state, b, params.simTimeSec);

  b.stars = params.nextStars;
  b.density = params.nextDensity;
  if (starChanged) rt.starsSince = params.simTimeSec;
  if (densityChanged) rt.densitySince = params.simTimeSec;
  rt.lowPerfDays = 0;
  state.buildingMetaVersion += 1;

  if (b.type === 'residential' && !densityChanged) {
    return;
  }

  b.status = 'rebuilding';
  b.statusSince = params.simNowMs;
  b.growthCount += 1;
  markBuildingDerivedDirty(state, b);

  const spec = getBuildingCategorySpec(b.category);
  if (spec) {
    const mineralType = spec.id === 'mineral' ? findFirstMineralInRect(terrain, b) : undefined;
    const picked = pickBuildingVariantAndStyle({
      citySeed: params.citySeed,
      buildingId: b.id,
      growthCount: b.growthCount,
      category: spec.id,
      density: b.density,
      stars: b.stars,
      terrainMineral: mineralType,
    });
    b.variant = picked.variant;
    b.styleSeed = picked.styleSeed;
  }

  if (b.type === 'residential') {
    trimResidentialOverflowAfterDowngrade(state, b, params.config);
  } else {
    b.jobsByStars = computeBuildingJobsByStars(
      b.type,
      b.width * b.depth,
      b.density,
      b.stars,
      params.config,
    );
    reconcileEmployerWorkersAfterRebuild(state, b, params.hasVocational);
  }
}

function advanceDailyCityCounters(state: CitySimState): void {
  for (const cls of ZONE_ORDER) {
    if (state.taxByClass[cls] === 'high') {
      state.taxHighDays[cls] += 1;
    } else {
      state.taxHighDays[cls] = 0;
    }
  }
  state.recentBuildSpend = [0, state.recentBuildSpend[0], state.recentBuildSpend[1]];
}

interface EvalRunShared {
  readonly index: BuildingDenseIndex;
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  readonly simNowMs: number;
  readonly simTimeSec: number;
  readonly holdSec: number;
  readonly citySeed: number;
  readonly hasAgriTechPark: boolean;
  readonly hasVocational: boolean;
  readonly hasConvention: boolean;
  readonly getTalentPool: () => [number, number, number, number];
  readonly config: BalanceConfig;
}

interface EvalRunOutput {
  evaluatedCount: number;
  readonly upgradedStarIds: number[];
  readonly downgradedStarIds: number[];
  readonly upgradedDensityIds: number[];
  readonly downgradedDensityIds: number[];
}

function hasBuildingPowerRequirementFallback(b: SyncBuilding): boolean {
  const spec = getBuildingCategorySpec(b.category);
  return spec ? spec.requiresPower : b.type !== 'agricultural';
}

function evaluateResidentialDecisionFast(
  state: CitySimState,
  b: SyncBuilding,
  rt: ReturnType<typeof ensureBuildingRuntime>,
  zoneDensityCap: DensityTier,
  ctx: { hasUtilities: boolean; shared: EvalRunShared },
): { nextStars: number; nextDensity: DensityTier } {
  const { shared, hasUtilities } = ctx;
  const ring = rt.incomeDayRing;
  const avgMilli = Math.trunc((ring[0] + ring[1] + ring[2]) / 3);
  ring[2] = ring[1];
  ring[1] = ring[0];
  const maxStar = getBuildingTypeStarCapForLevel(
    'residential',
    shared.cityLevel - 1,
    shared.hasAgriTechPark,
    shared.config,
  );
  let nextStars = b.stars;
  const targetVisual = clampInt(Math.trunc((avgMilli + 500) / 1_000), 1, maxStar);
  if (targetVisual !== rt.visualStars && shared.simTimeSec >= rt.visualStarSince + shared.holdSec) {
    rt.visualStars = targetVisual > rt.visualStars ? rt.visualStars + 1 : rt.visualStars - 1;
    rt.visualStarSince = shared.simTimeSec;
    nextStars = rt.visualStars;
  }
  const nextDensity =
    shared.simTimeSec >= rt.densitySince + shared.holdSec
      ? resolveNextResidentialDensity(state, b, {
          satScore: rt.satisfaction,
          zoneDensityCap,
          hasUtilities,
          config: shared.config,
        })
      : b.density;
  return { nextStars, nextDensity };
}

function updateLowPerfDaysFast(
  state: CitySimState,
  b: SyncBuilding,
  rt: ReturnType<typeof ensureBuildingRuntime>,
  isMall: boolean,
  config: BalanceConfig,
): void {
  const effStarBps = state.localMarketSnapshot.buildingEffectiveStarBps.get(b.id) ?? 0;
  const effLow = effStarBps < config.growth.lowEffectiveStarThresholdBps;
  const mallLow =
    isMall &&
    Math.trunc(effStarBps / (b.stars > 1 ? b.stars : 1)) < config.growth.solidStarThresholdBps;
  const nextEffDays = effLow ? Math.min(15, getLowEffectiveStarDays(rt.lowPerfDays) + 1) : 0;
  const nextMallDays = mallLow ? Math.min(15, getMallLowSaleDays(rt.lowPerfDays) + 1) : 0;
  rt.lowPerfDays = packLowPerfDays(nextEffDays, nextMallDays);
}

function evaluateCompanyDecisionFast(
  state: CitySimState,
  b: SyncBuilding,
  rt: ReturnType<typeof ensureBuildingRuntime>,
  zoneDensityCap: DensityTier,
  ctx: { isMall: boolean; hasUtilities: boolean; shared: EvalRunShared },
): { nextStars: number; nextDensity: DensityTier } {
  const { shared, hasUtilities, isMall } = ctx;
  updateLowPerfDaysFast(state, b, rt, isMall, shared.config);
  const starReady = shared.simTimeSec >= rt.starsSince + shared.holdSec;
  const densityReady =
    b.type !== 'agricultural' && shared.simTimeSec >= rt.densitySince + shared.holdSec;
  if (!starReady && !densityReady) {
    return { nextStars: b.stars, nextDensity: b.density };
  }
  const maxAllowedStar = Math.min(
    getCategoryMaxStars(b.category, shared.hasAgriTechPark),
    getBuildingTypeStarCapForLevel(
      b.type,
      shared.cityLevel - 1,
      shared.hasAgriTechPark,
      shared.config,
    ),
  );
  const nextStars = starReady
    ? evaluateCompanyStarChange(state, b, { ...shared, maxAllowedStar, hasUtilities })
    : b.stars;
  const nextDensity = densityReady
    ? evaluateCompanyDensityChange(state, b, { ...shared, zoneDensityCap, nextStars, hasUtilities })
    : b.density;
  return { nextStars, nextDensity };
}

function resolveEvalUtilityFlag(
  state: CitySimState,
  index: BuildingDenseIndex,
  b: SyncBuilding,
  slot: number,
  anchorIdx: number,
): boolean {
  if ((state.waterMask[anchorIdx] ?? 0) === 0) return false;
  const needsPower =
    slot >= 0 ? (index.requiresPower[slot] ?? 1) !== 0 : hasBuildingPowerRequirementFallback(b);
  return !needsPower || (state.powerMask[anchorIdx] ?? 0) !== 0;
}

function isFootprintInMapBounds(b: SyncBuilding): boolean {
  return (
    b.width > 0 &&
    b.depth > 0 &&
    b.anchorX >= 0 &&
    b.anchorY >= 0 &&
    b.anchorX + b.width <= SIM_MAP_SIZE &&
    b.anchorY + b.depth <= SIM_MAP_SIZE
  );
}

function resolveBuildingZoneDensityCap(state: CitySimState, b: SyncBuilding): DensityTier {
  if (b.type === 'agricultural' || !isFootprintInMapBounds(b)) return 'low';
  let minCode = 2;
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * SIM_MAP_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      const code = u8At(state.densityGrid, rowStart + dx);
      if (code < minCode) minCode = code;
      if (minCode === 0) return 'low';
    }
  }
  return decodeDensityTier(minCode);
}

function evaluateSingleBuildingDecision(
  state: CitySimState,
  b: SyncBuilding,
  shared: EvalRunShared,
): { nextStars: number; nextDensity: DensityTier } {
  const anchorIdx = b.anchorY * SIM_MAP_SIZE + b.anchorX;
  const zoneDensityCap = resolveBuildingZoneDensityCap(state, b);
  const slot = lookupBuildingDenseSlot(shared.index, b.id);
  const rt =
    slot >= 0
      ? getOrInitDenseRuntime(state, shared.index, slot, 0)
      : ensureBuildingRuntime(state, b, 0);
  const hasUtilities = resolveEvalUtilityFlag(state, shared.index, b, slot, anchorIdx);

  if (b.type === 'residential') {
    return evaluateResidentialDecisionFast(state, b, rt, zoneDensityCap, { hasUtilities, shared });
  }
  const isMall =
    b.type === 'commercial' &&
    (slot >= 0 ? (shared.index.isMall[slot] ?? 0) !== 0 : isMallCategory(b.category));
  return evaluateCompanyDecisionFast(state, b, rt, zoneDensityCap, {
    isMall,
    hasUtilities,
    shared,
  });
}

function recordEvalTransition(
  b: SyncBuilding,
  nextStars: number,
  nextDensity: DensityTier,
  out: EvalRunOutput,
): void {
  if (nextStars > b.stars) out.upgradedStarIds.push(b.id);
  else if (nextStars < b.stars) out.downgradedStarIds.push(b.id);
  if (densityIndex(nextDensity) > densityIndex(b.density)) out.upgradedDensityIds.push(b.id);
  else if (densityIndex(nextDensity) < densityIndex(b.density)) out.downgradedDensityIds.push(b.id);
}

function resolveSlotBuildingsForEval(
  index: BuildingDenseIndex,
  slot: number,
  hoursPerDay: number,
): readonly SyncBuilding[] {
  return hoursPerDay === 24
    ? (index.bySlot24[slot] ?? [])
    : index.all.filter((b) => b.id % hoursPerDay === slot);
}

/**
 * 每日按 `building.id % 24 === hourSlot` 轮转判定星级与密度，即时扣减当小时全城人才池。
 */
export function stepDailyBuildingEvaluation(
  state: CitySimState,
  ctx: DailyBuildingEvalContext,
): DailyBuildingEvalResult {
  const config = ctx.config ?? BALANCE_CONFIG_V1;
  const hoursPerDay = config.time.calendar.gameHoursPerDay;
  const slot = ((ctx.hourSlot % hoursPerDay) + hoursPerDay) % hoursPerDay;
  if (slot === 0) advanceDailyCityCounters(state);

  const index = getBuildingDenseIndex(state);
  const slotBuildings = resolveSlotBuildingsForEval(index, slot, hoursPerDay);
  const out: EvalRunOutput = {
    evaluatedCount: 0,
    upgradedStarIds: [],
    downgradedStarIds: [],
    upgradedDensityIds: [],
    downgradedDensityIds: [],
  };
  if (slotBuildings.length === 0) return out;

  let cachedTalentPool: [number, number, number, number] | null = null;
  const simTimeSec = Math.max(0, Math.trunc(state.simTime));
  const shared: EvalRunShared = {
    index,
    terrain: ctx.terrain,
    cityLevel: ctx.cityLevel,
    simNowMs: ctx.simNowMs,
    simTimeSec,
    holdSec: config.growth.visualStarHoldDays * hoursPerDay * config.time.calendar.secPerGameHour,
    citySeed: ctx.citySeed ?? 1,
    hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park'),
    hasVocational: hasStateRewardBuilding(state, 'vocational_college'),
    hasConvention: hasStateRewardBuilding(state, 'convention_center'),
    getTalentPool: () => {
      cachedTalentPool ??= computeCitySurplusTalentPool(state);
      return cachedTalentPool;
    },
    config,
  };

  for (const b of slotBuildings) {
    if (b.status !== 'active' && b.status !== 'upgrading') continue;
    out.evaluatedCount += 1;
    const { nextStars, nextDensity } = evaluateSingleBuildingDecision(state, b, shared);
    if (nextStars !== b.stars || nextDensity !== b.density) {
      recordEvalTransition(b, nextStars, nextDensity, out);
      applyBuildingRebuild(state, ctx.terrain, b, { ...shared, nextStars, nextDensity });
    }
  }
  return out;
}
