/**
 * 每小时确定性长新楼：按需求条定名额，在贴路、有水电的空分区里挑格、挑类、挑占地开工，可以分片做。
 *
 * 严格遵循纯整数与确定性 PRNG（`citySeed ^ buildingId ^ growthCount`），零 Math.random / Date。
 */

import type { Climate } from '@city-link/protocol';
import { deriveBuildingSeed } from './building-catalog';
import { computeDemandBars } from './building-demand';
import { syncGrowthDerivedCache, ZONE_ORDER } from './building-growth-cache';
import type { NormalRoadSurfaceInfo, ScoredCandidateTile } from './building-growth-cache';
import {
  commitNewGrownBuilding,
  getCachedCandidatesByZone,
  getCachedNormalRoadSurfaceInfo,
  pickCategoryForTile,
  pickLotPlacement,
} from './building-sites';
import { decodeDensityTier } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, clampInt } from './fixed-math';
import { atZero, ensureRoadGraphFresh, u32At, u8At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import type { BrushZoneType } from './zone-actions';

export { computeDemandBars } from './building-demand';
export { stepDailyBuildingEvaluation } from './building-evaluation';
export type { DailyBuildingEvalContext, DailyBuildingEvalResult } from './building-evaluation';

/** 农业从第几级开始长。 */
const AGRICULTURE_MIN_LEVEL = 2;

/** 长新楼的输入上下文。 */
export interface BuildingGrowthContext {
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  readonly climate: Climate;
  readonly simNowMs: number;
  readonly citySeed?: number;
  readonly config?: BalanceConfig;
}

/** 长新楼结果摘要。 */
export interface BuildingGrowthResult {
  readonly createdBuildingIds: readonly number[];
  readonly createdByType: Readonly<Record<BrushZoneType, number>>;
}

/** 一类分区这个小时还能长几栋。 */
interface ZoneQuota {
  readonly zone: BrushZoneType;
  left: number;
}

/** 分片长楼的会话；候选格从高分到低分只试一遍。 */
export interface BuildingGrowthSession {
  readonly state: CitySimState;
  readonly context: Required<BuildingGrowthContext>;
  readonly roadInfo: NormalRoadSurfaceInfo;
  readonly candidatesByZone: Readonly<Record<BrushZoneType, readonly ScoredCandidateTile[]>>;
  /** 每类分区试到第几个候选格。 */
  readonly nextCandidate: Record<BrushZoneType, number>;
  /** 当前这个小时之后还剩几个小时。 */
  hoursLeft: number;
  quotas: ZoneQuota[];
  createdThisHour: number;
  readonly createdBuildingIds: number[];
  readonly createdByType: Record<BrushZoneType, number>;
}

const countPerZone = (): Record<BrushZoneType, number> => ({
  residential: 0,
  commercial: 0,
  industrial: 0,
  agricultural: 0,
});

/** 按这时的需求条定每类分区一个小时的名额；没有需求的不列。 */
function listZoneQuotas(
  state: CitySimState,
  { cityLevel, config }: Required<BuildingGrowthContext>,
): ZoneQuota[] {
  const { maxNewBuildingsPerCategoryPerHourByLevel: maxByLevel } = config.growth;
  const maxPerHour = atZero(maxByLevel, clampInt(cityLevel - 1, 0, maxByLevel.length - 1));
  return ZONE_ORDER.flatMap((zone, i) => {
    const demandBps = atZero(state.demandBars, i);
    const isLocked = zone === 'agricultural' && cityLevel < AGRICULTURE_MIN_LEVEL;
    if (demandBps <= 0 || isLocked) return [];
    return [{ zone, left: ceilDiv(demandBps * maxPerHour, BPS_SCALE) }];
  });
}

/** 准备长 `hours` 个小时的楼；没有分区或没有需求时返回 null。需求条要先算好。 */
export function beginBuildingGrowth(
  state: CitySimState,
  ctx: BuildingGrowthContext,
  hours = 1,
): BuildingGrowthSession | null {
  const context = { citySeed: 1, config: BALANCE_CONFIG_V1, ...ctx };
  if (state.zonePatches.length === 0) return null;
  const quotas = listZoneQuotas(state, context);
  if (quotas.length === 0) return null;
  const { terrain, config } = context;
  ensureRoadGraphFresh(state, config);
  const cache = syncGrowthDerivedCache(state);
  const roadInfo = getCachedNormalRoadSurfaceInfo(state, cache);
  return {
    state,
    context,
    roadInfo,
    candidatesByZone: getCachedCandidatesByZone(state, terrain, roadInfo, config, cache),
    nextCandidate: countPerZone(),
    hoursLeft: hours - 1,
    quotas,
    createdThisHour: 0,
    createdBuildingIds: [],
    createdByType: countPerZone(),
  };
}

/** 在一个候选格上试着开工，返回成没成。 */
function tryGrowAt(session: BuildingGrowthSession, zone: BrushZoneType, tile: number): boolean {
  const { state, context, roadInfo, hoursLeft } = session;
  const { terrain, cityLevel, climate, citySeed, config } = context;
  const x = tile & 255;
  const y = tile >> 8;
  const seed = deriveBuildingSeed(citySeed, state.nextObjectId, 0);
  const spec = pickCategoryForTile(state, terrain, {
    zone,
    x,
    y,
    cityLevel,
    climate,
    seed,
    config,
  });
  if (!spec) return false;
  const placed = pickLotPlacement(state, terrain, roadInfo, {
    cx: x,
    cy: y,
    zone,
    spec,
    densityCap: zone === 'agricultural' ? 'low' : decodeDensityTier(u8At(state.densityGrid, tile)),
    seed,
    config,
  });
  if (!placed) return false;
  const agoSec = hoursLeft * config.time.calendar.secPerGameHour;
  const id = commitNewGrownBuilding(state, terrain, {
    zone,
    spec,
    placed,
    citySeed,
    simTimeSec: Math.max(0, state.simTime - agoSec),
    simNowMs: context.simNowMs - agoSec * 1_000,
    config,
  });
  session.createdBuildingIds.push(id);
  session.createdByType[zone] += 1;
  session.createdThisHour += 1;
  return true;
}

/** 用一类分区的名额，最多试 `maxTries` 个候选格，返回试了几个。 */
function growInZone(session: BuildingGrowthSession, quota: ZoneQuota, maxTries: number): number {
  const { state, candidatesByZone, nextCandidate } = session;
  const { zone } = quota;
  const candidates = candidatesByZone[zone];
  let tries = 0;
  while (quota.left > 0 && tries < maxTries) {
    const candidate = candidates[nextCandidate[zone]];
    if (!candidate) {
      quota.left = 0;
      break;
    }
    nextCandidate[zone] += 1;
    if (u32At(state.buildingGrid, candidate.tileIndex) !== 0) continue;
    tries += 1;
    if (tryGrowAt(session, zone, candidate.tileIndex)) quota.left -= 1;
  }
  return tries;
}

/** 换到下一个小时，按刚长出来的楼重算需求和名额；一栋都没长出来时后面也不会再长。 */
function startNextHour(session: BuildingGrowthSession): boolean {
  if (session.hoursLeft === 0 || session.createdThisHour === 0) return false;
  const { state, context } = session;
  session.hoursLeft -= 1;
  session.createdThisHour = 0;
  computeDemandBars(state, context.terrain, context.cityLevel, context.config);
  session.quotas = listZoneQuotas(state, context);
  return true;
}

/** 做一片长楼：最多试 `maxTries` 个候选格，或做完一个小时；全部做完时返回 true。 */
export function runBuildingGrowthSlice(session: BuildingGrowthSession, maxTries: number): boolean {
  let left = maxTries;
  for (const quota of session.quotas) {
    left -= growInZone(session, quota, left);
    if (left <= 0) return false;
  }
  return !startNextHour(session);
}

/**
 * 每小时确定性长新楼：按需求条限额在满足贴路/水电/平地条件的空分区内挑格、挑类、挑大占地矩形并清树开工。
 */
export function stepBuildingGrowth(
  state: CitySimState,
  ctx: BuildingGrowthContext,
): BuildingGrowthResult {
  const session = beginBuildingGrowth(state, ctx);
  if (!session) return { createdBuildingIds: [], createdByType: countPerZone() };
  runBuildingGrowthSlice(session, Infinity);
  const { createdBuildingIds, createdByType } = session;
  return { createdBuildingIds, createdByType };
}
