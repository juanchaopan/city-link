import type {
  CitySyncRequest,
  SyncChanges,
  SyncFacilityObject,
  TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  computeVerifiedSupply,
  isObjectOperational,
  type VerifiedCityState,
  type VerifiedTotals,
} from '@city-link/sim';
import type {
  CityDoc,
  CitySummaryDoc,
  LastBatchImmediateOpRecord,
} from '../repository/city-repository';

const HOUR_MS = 3_600_000;
const BPS_SCALE = 10_000;
const MIN_THROUGH_ROUTE_FACTOR_MILLI = 1_000;
const MAX_THROUGH_ROUTE_FACTOR_MILLI = 5_000;
const BUILDING_MATERIAL_PER_OBJECT = 20;

const DOCK_SUBTYPES = new Set([
  'riverPort',
  'river_port',
  'internationalPort',
  'international_port',
]);

const TOURIST_ATTRACTION_TARGETS = new Set([
  'short_tourist_attraction',
  'long_tourist_attraction',
  'short_tourist_per_neighbor',
]);

function sumTuple4(tuple: readonly [number, number, number, number]): number {
  return tuple[0] + tuple[1] + tuple[2] + tuple[3];
}

function ceilBps(value: number): number {
  return Math.ceil(value / BPS_SCALE);
}

type DemandCategory =
  | 'consumerGood'
  | 'agriculture'
  | 'highTech'
  | 'mineral'
  | 'industrialGood'
  | 'buildingMaterial'
  | 'officeService';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_OBJECT_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

const DEMAND_KEY_ALIASES: ReadonlyMap<string, DemandCategory> = new Map([
  ['consumerGood', 'consumerGood'],
  ['consumer_good', 'consumerGood'],
  ['agriculture', 'agriculture'],
  ['highTech', 'highTech'],
  ['high_tech', 'highTech'],
  ['mineral', 'mineral'],
  ['industrialGood', 'industrialGood'],
  ['industrial_good', 'industrialGood'],
  ['buildingMaterial', 'buildingMaterial'],
  ['building_material', 'buildingMaterial'],
  ['officeService', 'officeService'],
  ['office_service', 'officeService'],
  ['businessService', 'officeService'],
  ['business_service', 'officeService'],
]);

interface DemandContext {
  pop: number;
  comJobs: number;
  indJobs: number;
  agrJobs: number;
  activeObjectCount: number;
}

const DEMAND_CAPS: ReadonlyMap<DemandCategory, (ctx: DemandContext) => number> = new Map([
  [
    'consumerGood',
    ({ pop }) =>
      ceilBps(
        pop * Math.max(...BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.consumerGoodByStar),
      ),
  ],
  [
    'agriculture',
    ({ pop, indJobs }) =>
      ceilBps(
        pop * BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.agricultureAllStars +
          indJobs * BALANCE_CONFIG_V1.demand.factoryMaterialConsumptionPerJobBps.agriculture,
      ),
  ],
  [
    'highTech',
    ({ pop, comJobs }) =>
      ceilBps(
        pop * Math.max(...BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.highTechByStar) +
          comJobs * BALANCE_CONFIG_V1.demand.officeHighTechDemandPerJobBps,
      ),
  ],
  [
    'mineral',
    ({ indJobs }) =>
      ceilBps(indJobs * BALANCE_CONFIG_V1.demand.factoryMaterialConsumptionPerJobBps.mineral),
  ],
  [
    'industrialGood',
    ({ indJobs }) =>
      ceilBps(
        indJobs * BALANCE_CONFIG_V1.demand.factoryMaterialConsumptionPerJobBps.industrialGood,
      ),
  ],
  [
    'buildingMaterial',
    ({ pop, activeObjectCount }) =>
      ceilBps(pop * BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.buildingMaterialPerResident) +
      activeObjectCount * BUILDING_MATERIAL_PER_OBJECT,
  ],
  [
    'officeService',
    ({ comJobs, indJobs, agrJobs }) =>
      ceilBps(
        (comJobs + indJobs + agrJobs) *
          BALANCE_CONFIG_V1.demand.officeServiceDemandPerNonOfficeJobBps,
      ),
  ],
]);

function computeMaxDemandForKey(
  key: string,
  totals: VerifiedTotals,
  activeObjectCount: number,
): number {
  const ctx: DemandContext = {
    pop: totals.totalPopulation,
    comJobs: sumTuple4(totals.commercialJobsByStars),
    indJobs: sumTuple4(totals.industrialJobsByStars),
    agrJobs: sumTuple4(totals.agriculturalJobsByStars),
    activeObjectCount,
  };
  const category = DEMAND_KEY_ALIASES.get(key);
  const capFn = category ? DEMAND_CAPS.get(category) : undefined;
  if (capFn) {
    return capFn(ctx);
  }
  const totalJobs = ctx.comJobs + ctx.indJobs + ctx.agrJobs;
  return (
    ceilBps(
      ctx.pop *
        Math.max(...BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.mallConsumptionByStar) +
        totalJobs * BALANCE_CONFIG_V1.demand.factoryMaterialConsumptionPerJobBps.mineral,
    ) +
    activeObjectCount * BUILDING_MATERIAL_PER_OBJECT
  );
}

function clampUnmetDemand(
  reported: Readonly<Record<string, number>>,
  totals: VerifiedTotals,
  activeObjectCount: number,
): Record<string, number> {
  const clamped = new Map<string, number>();
  for (const [key, rawValue] of Object.entries(reported)) {
    if (isForbiddenObjectKey(key)) continue;
    const cap = computeMaxDemandForKey(key, totals, activeObjectCount);
    clamped.set(key, Math.max(0, Math.min(Math.trunc(rawValue), cap)));
  }
  return Object.fromEntries(clamped);
}

/**
 * 把客户端上报的剩余供应逐项夹紧到 `[0, 已核权威供应]`：缺省（协议 v5 客户端）按空对象处理，
 * 原型污染键丢弃，已核供应中不存在的键夹紧为 0。
 */
export function clampExportSupply(
  reported: Readonly<Record<string, number>> | undefined,
  verifiedSupply: Readonly<Record<string, number>>,
): Record<string, number> {
  const clamped = new Map<string, number>();
  for (const [key, rawValue] of Object.entries(reported ?? {})) {
    if (isForbiddenObjectKey(key)) continue;
    const cap = Object.hasOwn(verifiedSupply, key) ? (verifiedSupply[key] ?? 0) : 0;
    clamped.set(key, Math.max(0, Math.min(Math.trunc(rawValue), cap)));
  }
  return Object.fromEntries(clamped);
}

function filterAndClampThroughRoutes(
  reported: CitySyncRequest['summaryReport']['throughRouteCongestion'],
  verifiedState: VerifiedCityState,
): {
  fromPairId: string;
  fromKind: 'highway' | 'rail';
  toPairId: string;
  toKind: 'highway' | 'rail';
  factorMilli: number;
}[] {
  const portKeys = new Set(verifiedState.ports.map((p) => `${p.pairId}:${p.kind}`));
  const routes = [];
  for (const item of reported) {
    const fromKey = `${item.fromPairId}:${item.fromKind}`;
    const toKey = `${item.toPairId}:${item.toKind}`;
    if (!portKeys.has(fromKey) || !portKeys.has(toKey) || fromKey === toKey) {
      continue;
    }
    routes.push({
      fromPairId: item.fromPairId,
      fromKind: item.fromKind,
      toPairId: item.toPairId,
      toKind: item.toKind,
      factorMilli: Math.max(
        MIN_THROUGH_ROUTE_FACTOR_MILLI,
        Math.min(MAX_THROUGH_ROUTE_FACTOR_MILLI, Math.trunc(item.factorMilli)),
      ),
    });
  }
  return routes;
}

function computeRewardAttractionForSubtype(subtype: string): number {
  const reward = BALANCE_CONFIG_V1.map.rewardBuildings.find((item) => item.id === subtype);
  if (!reward) return 0;
  let total = 0;
  for (const mod of reward.modifiers) {
    if (TOURIST_ATTRACTION_TARGETS.has(mod.target)) {
      total += mod.value;
    }
  }
  return total;
}

function deriveObjectSummaryMetrics(objects: readonly SyncFacilityObject[]): {
  docks: number;
  facilities: Record<string, number>;
  rewardAttraction: number;
  activeObjectCount: number;
} {
  let docks = 0;
  let rewardAttraction = 0;
  let activeObjectCount = 0;
  const facilityCounts = new Map<string, number>();
  const countedRewards = new Set<string>();

  for (const obj of objects) {
    if (!isObjectOperational(obj.status)) continue;
    activeObjectCount += 1;
    if (!isForbiddenObjectKey(obj.subtype)) {
      facilityCounts.set(obj.subtype, (facilityCounts.get(obj.subtype) ?? 0) + 1);
    }
    if (obj.kind === 'transport_facility' && DOCK_SUBTYPES.has(obj.subtype)) {
      docks += 1;
    }
    if (obj.kind === 'reward_building' && !countedRewards.has(obj.subtype)) {
      countedRewards.add(obj.subtype);
      rewardAttraction += computeRewardAttractionForSubtype(obj.subtype);
    }
  }
  return {
    docks,
    facilities: Object.fromEntries(facilityCounts),
    rewardAttraction,
    activeObjectCount,
  };
}

function computeTaxPerGameDay(taxByClass: TaxByClass, hoursMilli: number): number {
  if (hoursMilli <= 0) return 0;
  const totalTax =
    taxByClass.residential +
    taxByClass.commercial +
    taxByClass.industrial +
    taxByClass.agricultural;
  const dayHoursMilli = BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay * 1_000;
  return Math.floor((totalTax * dayHoursMilli) / hoursMilli);
}

function hasStructuralChanges(changes: SyncChanges): boolean {
  return (
    changes.buildingsUpsert.length > 0 ||
    changes.buildingsRemove.length > 0 ||
    changes.objectsUpsert.length > 0 ||
    changes.objectsRemove.length > 0 ||
    changes.roadsUpsert.length > 0 ||
    changes.railsUpsert.length > 0
  );
}

/** 按已核数据与夹紧后的上报指标构造计划写入的 city_summary（未发生结构/日历变更时返回 null）。 */
export function buildPlannedCitySummary(params: {
  city: CityDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  nextVerified: VerifiedCityState;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  plannedImmediateOps: readonly LastBatchImmediateOpRecord[];
  prevGameDate: number;
  gameDate: number;
  hadPendingPostCommit: boolean;
  serverNow: number;
}): CitySummaryDoc | null {
  const { city, request, prevVerified, nextVerified } = params;
  const structuralChanged =
    params.hadPendingPostCommit ||
    params.gameDate > params.prevGameDate ||
    city.sync_seq === 0 ||
    params.plannedImmediateOps.some((o) => o.status === 'accepted') ||
    nextVerified.totals.totalPopulation !== prevVerified.totals.totalPopulation ||
    hasStructuralChanges(request.changes);
  if (!structuralChanged) return null;

  const onlineUntilRaw = params.serverNow + BALANCE_CONFIG_V1.time.inMarketWindowSec * 1_000;
  const onlineUntil = Math.ceil(onlineUntilRaw / HOUR_MS) * HOUR_MS;
  const objectMetrics = deriveObjectSummaryMetrics(nextVerified.objects);
  const verifiedSupply = computeVerifiedSupply(nextVerified, BALANCE_CONFIG_V1);

  return {
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    sync_seq: city.sync_seq + 1,
    population: nextVerified.totals.totalPopulation,
    tax_per_game_day: computeTaxPerGameDay(
      params.nextVerifiedTaxByClass,
      params.nextVerifiedHoursMilli,
    ),
    online_until: onlineUntil,
    ended: false,
    unmet_demand: clampUnmetDemand(
      request.summaryReport.unmetDemand,
      nextVerified.totals,
      objectMetrics.activeObjectCount,
    ),
    export_supply: clampExportSupply(request.summaryReport.exportSupply, verifiedSupply),
    verified_supply: verifiedSupply,
    through_routes: filterAndClampThroughRoutes(
      request.summaryReport.throughRouteCongestion,
      nextVerified,
    ),
    docks: objectMetrics.docks,
    facilities: objectMetrics.facilities,
    reward_attraction: objectMetrics.rewardAttraction,
  };
}
