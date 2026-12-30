/** 住宅、商业、工业、农业四根需求条：按人口、岗位、商场和售出率算每类还缺多少格。 */

import type { SyncBuilding } from '@city-link/protocol';
import { listCategoriesByBuildingType } from './building-catalog';
import { syncGrowthDerivedCache } from './building-growth-cache';
import type { CachedEmployerDemandTotals } from './building-growth-cache';
import { encodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { isTileOpenForGrowth } from './open-tile';
import { getSatisfactionTier } from './satisfaction-sim';
import {
  atZero,
  getBuildingDenseIndex,
  getJobAssignmentsCache,
  getStateRewardMultiplyBps,
  i32At,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import { SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { isSaddleTile, isWaterSurface } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function countOpenBuildableAgriTiles(state: CitySimState, terrain: SimTerrainView): number {
  const cache = syncGrowthDerivedCache(state);
  if (cache.agriCountValid && cache.agriCountTerrain === terrain) {
    return cache.openBuildableAgriCount;
  }
  const agrCode = encodeZoneType('agricultural');
  let count = 0;
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const zCode = u8At(state.zoneGrid, tile);
    if ((zCode !== 0 && zCode !== agrCode) || !isTileOpenForGrowth(state, tile)) continue;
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
