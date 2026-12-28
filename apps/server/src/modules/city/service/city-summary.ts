import type {
  BorderPortKind,
  CitySyncRequest,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  computeBuildingDailySupply,
  computeMaxLocalDemandByCategory,
  computeMinExportSupply,
  computeVerifiedSupply,
  computeVerifiedThroughRoutes,
  forEachFacilityContactTile,
  getBorderTileIndex,
  getTransportHubUniqueGroup,
  hasActiveRewardBuilding,
  isMallCategory,
  isObjectOperational,
  normalizeTransportHubSubtype,
  type MarketCommodityKey,
  type SettlementHubFacility,
  type SettlementRewardAttraction,
  type ThroughRouteBorderPort,
  type TransportHubUniqueGroup,
  type VerifiedCityState,
  type VerifiedThroughRouteEntry,
  type VerifiedTotals,
} from '@city-link/sim';
import type {
  CityDoc,
  CitySummaryDoc,
  CitySummaryThroughRoute,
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

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** 过滤原型污染及 Object.prototype 固有属性键。 */
export function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_OBJECT_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

const DEMAND_KEY_ALIASES: ReadonlyMap<string, MarketCommodityKey> = new Map([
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

function computeMaxDemandForKey(
  key: string,
  maxLocalDemand: Readonly<Record<MarketCommodityKey, number>>,
  totals: VerifiedTotals,
  activeObjectCount: number,
): number {
  const category = DEMAND_KEY_ALIASES.get(key);
  if (category) {
    return maxLocalDemand[category];
  }
  const totalJobs =
    sumTuple4(totals.commercialJobsByStars) +
    sumTuple4(totals.industrialJobsByStars) +
    sumTuple4(totals.agriculturalJobsByStars);
  return (
    ceilBps(
      totals.totalPopulation *
        Math.max(...BALANCE_CONFIG_V1.demand.residentDemandPerDayBps.mallConsumptionByStar) +
        totalJobs * BALANCE_CONFIG_V1.demand.factoryMaterialConsumptionPerJobBps.mineral,
    ) +
    activeObjectCount * BUILDING_MATERIAL_PER_OBJECT
  );
}

function clampUnmetDemand(
  reported: Readonly<Record<string, number>>,
  maxLocalDemand: Readonly<Record<MarketCommodityKey, number>>,
  totals: VerifiedTotals,
  activeObjectCount: number,
): Record<string, number> {
  const clamped = new Map<string, number>();
  for (const [key, rawValue] of Object.entries(reported)) {
    if (isForbiddenObjectKey(key)) continue;
    const cap = computeMaxDemandForKey(key, maxLocalDemand, totals, activeObjectCount);
    clamped.set(key, Math.max(0, Math.min(Math.trunc(rawValue), cap)));
  }
  return Object.fromEntries(clamped);
}

function parseSupplyKeyStar(key: string): number {
  const colon = key.lastIndexOf(':');
  if (colon <= 0 || colon >= key.length - 1) return 0;
  const star = Number(key.slice(colon + 1));
  return Number.isSafeInteger(star) ? star : 0;
}

function resolveClampedFloor(
  minExportSupply: Readonly<Record<string, number>> | undefined,
  key: string,
  cap: number,
): number {
  if (!minExportSupply || !Object.hasOwn(minExportSupply, key)) return 0;
  return Math.max(0, Math.min(Math.trunc(minExportSupply[key] ?? 0), cap));
}

function appendMissingMinExportKeys(
  clamped: Map<string, number>,
  verifiedSupply: Readonly<Record<string, number>>,
  minExportSupply: Readonly<Record<string, number>>,
): void {
  for (const [key, rawSup] of Object.entries(verifiedSupply)) {
    if (isForbiddenObjectKey(key) || clamped.has(key) || parseSupplyKeyStar(key) < 2) continue;
    const cap = Math.max(0, Math.trunc(rawSup));
    const floor = resolveClampedFloor(minExportSupply, key, cap);
    if (floor > 0) clamped.set(key, floor);
  }
}

/**
 * 把客户端上报的剩余供应夹紧到权威区间 `[minExport, verifiedSupply]`：
 * - 丢弃原型污染键及不在 `verifiedSupply` 中的伪造键；
 * - 对 `verifiedSupply` 中的 2★–4★ 键（含客户端故意省略的键），强制不低于 `minExportSupply` 下界，
 *   防止通过少报或省略 `exportSupply` 人为拉高地区/全国/海外售出率；
 * - 1★ 键不参与跨城分配，仅在客户端显式上报时夹紧到 `[0, verifiedSupply]`。
 */
export function clampExportSupply(
  reported: Readonly<Record<string, number>> | undefined,
  verifiedSupply: Readonly<Record<string, number>>,
  minExportSupply?: Readonly<Record<string, number>>,
): Record<string, number> {
  const clamped = new Map<string, number>();
  for (const [key, rawValue] of Object.entries(reported ?? {})) {
    if (isForbiddenObjectKey(key) || !Object.hasOwn(verifiedSupply, key)) continue;
    const cap = Math.max(0, Math.trunc(verifiedSupply[key] ?? 0));
    const floor = resolveClampedFloor(minExportSupply, key, cap);
    clamped.set(key, Math.max(floor, Math.min(Math.trunc(rawValue), cap)));
  }
  if (minExportSupply) {
    appendMissingMinExportKeys(clamped, verifiedSupply, minExportSupply);
  }
  return Object.fromEntries(clamped);
}

const PASSENGER_STATION_SUBTYPES = new Set(['railPassengerStation', 'rail_passenger_station']);

function canonicalThroughPairKey(a: string, b: string, kind: BorderPortKind): string {
  return a < b ? `${kind}:${a}:${b}` : `${kind}:${b}:${a}`;
}

function buildReportedCongestionLookup(
  reported: CitySyncRequest['summaryReport']['throughRouteCongestion'],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of reported) {
    if (item.fromKind !== 'highway' || item.toKind !== 'highway') continue;
    if (item.fromPairId === item.toPairId) continue;
    const clamped = Math.max(
      MIN_THROUGH_ROUTE_FACTOR_MILLI,
      Math.min(MAX_THROUGH_ROUTE_FACTOR_MILLI, Math.trunc(item.factorMilli)),
    );
    map.set(canonicalThroughPairKey(item.fromPairId, item.toPairId, 'highway'), clamped);
  }
  return map;
}

function mergeVerifiedThroughRoutesWithCongestion(
  routes: readonly VerifiedThroughRouteEntry[],
  reported: CitySyncRequest['summaryReport']['throughRouteCongestion'],
): CitySummaryThroughRoute[] {
  const congestionMap = buildReportedCongestionLookup(reported);
  return routes.map((route) => {
    const factorMilli =
      route.fromKind === 'rail'
        ? MIN_THROUGH_ROUTE_FACTOR_MILLI
        : (congestionMap.get(
            canonicalThroughPairKey(route.fromPairId, route.toPairId, route.fromKind),
          ) ?? MIN_THROUGH_ROUTE_FACTOR_MILLI);
    return {
      fromPairId: route.fromPairId,
      fromKind: route.fromKind,
      toPairId: route.toPairId,
      toKind: route.toKind,
      baseCostBps: route.baseCostBps,
      factorMilli,
    };
  });
}

function accumulateRewardModifiers(
  subtype: string,
  detail: {
    shortAttraction: number;
    longAttraction: number;
    shortPerNeighbor: number;
    shopperMultiplierBps: number;
  },
): number {
  const reward = BALANCE_CONFIG_V1.map.rewardBuildings.find((item) => item.id === subtype);
  if (!reward) return 0;
  let totalAttraction = 0;
  for (const mod of reward.modifiers) {
    if (TOURIST_ATTRACTION_TARGETS.has(mod.target)) {
      totalAttraction += mod.value;
    }
    if (mod.target === 'short_tourist_attraction') detail.shortAttraction += mod.value;
    else if (mod.target === 'long_tourist_attraction') detail.longAttraction += mod.value;
    else if (mod.target === 'short_tourist_per_neighbor') detail.shortPerNeighbor += mod.value;
    else if (mod.target === 'shopper_inflow' && mod.modifierType === 'multiply') {
      detail.shopperMultiplierBps = Math.floor(
        (detail.shopperMultiplierBps * mod.value) / BPS_SCALE,
      );
    }
  }
  return totalAttraction;
}

interface DerivedObjectMetrics {
  docks: number;
  hubFacilities: SettlementHubFacility[];
  facilities: Record<string, number>;
  rewardAttraction: number;
  rewardAttractionDetail: SettlementRewardAttraction;
  hasLogisticsPark: boolean;
  activeObjectCount: number;
}

interface SelectedHubEntry {
  readonly facility: SettlementHubFacility;
  readonly isDemolishing: boolean;
  readonly isDock: boolean;
}

function recordHubByUniqueGroup(
  obj: SyncFacilityObject,
  hubKey: SettlementHubFacility['subtype'],
  hubsByGroup: Map<TransportHubUniqueGroup, SelectedHubEntry>,
): void {
  const group = getTransportHubUniqueGroup(hubKey);
  const existing = hubsByGroup.get(group);
  const isDemolishing = obj.status === 'demolishing';
  if (existing && (!existing.isDemolishing || isDemolishing)) {
    return;
  }
  hubsByGroup.set(group, {
    facility: { facilityId: obj.id, subtype: hubKey },
    isDemolishing,
    isDock: DOCK_SUBTYPES.has(obj.subtype),
  });
}

function recordOperationalObjectMetric(
  obj: SyncFacilityObject,
  acc: {
    docks: number;
    rewardAttraction: number;
    facilityCounts: Map<string, number>;
    hubsByGroup: Map<TransportHubUniqueGroup, SelectedHubEntry>;
    countedRewards: Set<string>;
    detail: {
      shortAttraction: number;
      longAttraction: number;
      shortPerNeighbor: number;
      shopperMultiplierBps: number;
    };
  },
): void {
  const hubKey =
    obj.kind === 'transport_facility'
      ? normalizeTransportHubSubtype(obj.subtype, obj.level)
      : undefined;
  if (hubKey) {
    recordHubByUniqueGroup(obj, hubKey, acc.hubsByGroup);
    return;
  }
  if (!isForbiddenObjectKey(obj.subtype)) {
    acc.facilityCounts.set(obj.subtype, (acc.facilityCounts.get(obj.subtype) ?? 0) + 1);
  }
  if (obj.kind === 'transport_facility' && DOCK_SUBTYPES.has(obj.subtype)) acc.docks += 1;
  if (obj.kind === 'reward_building' && !acc.countedRewards.has(obj.subtype)) {
    acc.countedRewards.add(obj.subtype);
    acc.rewardAttraction += accumulateRewardModifiers(obj.subtype, acc.detail);
  }
}

function deriveObjectSummaryMetrics(objects: readonly SyncFacilityObject[]): DerivedObjectMetrics {
  const acc = {
    docks: 0,
    rewardAttraction: 0,
    facilityCounts: new Map<string, number>(),
    hubsByGroup: new Map<TransportHubUniqueGroup, SelectedHubEntry>(),
    countedRewards: new Set<string>(),
    detail: {
      shortAttraction: 0,
      longAttraction: 0,
      shortPerNeighbor: 0,
      shopperMultiplierBps: BPS_SCALE,
    },
  };
  let activeObjectCount = 0;

  for (const obj of objects) {
    if (!isObjectOperational(obj.status)) continue;
    activeObjectCount += 1;
    recordOperationalObjectMetric(obj, acc);
  }
  const hubFacilities: SettlementHubFacility[] = [];
  for (const entry of acc.hubsByGroup.values()) {
    hubFacilities.push(entry.facility);
    if (entry.isDock) acc.docks += 1;
    acc.facilityCounts.set(
      entry.facility.subtype,
      (acc.facilityCounts.get(entry.facility.subtype) ?? 0) + 1,
    );
  }
  hubFacilities.sort((a, b) => a.facilityId - b.facilityId);
  return {
    docks: acc.docks,
    hubFacilities,
    facilities: Object.fromEntries(acc.facilityCounts),
    rewardAttraction: acc.rewardAttraction,
    rewardAttractionDetail: acc.detail,
    hasLogisticsPark: hasActiveRewardBuilding(objects, 'logistics_park'),
    activeObjectCount,
  };
}

function computeMallCap2Plus(buildings: readonly SyncBuilding[]): number {
  let total = 0;
  for (const b of buildings) {
    if (!isObjectOperational(b.status) || b.stars < 2 || !isMallCategory(b.category)) continue;
    const workers = b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
    total += computeBuildingDailySupply(b, workers, false, BALANCE_CONFIG_V1);
  }
  return total;
}

function buildRailTileAdjacency(rails: VerifiedCityState['rails']): Map<number, number[]> {
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    const listA = adj.get(a);
    if (listA) listA.push(b);
    else adj.set(a, [b]);
    const listB = adj.get(b);
    if (listB) listB.push(a);
    else adj.set(b, [a]);
  };
  for (const seg of rails) {
    if (seg.tiles.length === 0) continue;
    const first = seg.tiles[0];
    if (first !== undefined && !adj.has(first)) adj.set(first, []);
    for (let i = 1; i < seg.tiles.length; i += 1) {
      const prev = seg.tiles[i - 1];
      const cur = seg.tiles[i];
      if (prev !== undefined && cur !== undefined) link(prev, cur);
    }
  }
  return adj;
}

function collectPassengerStationContactRailTiles(
  stations: readonly SyncFacilityObject[],
  railAdj: ReadonlyMap<number, number[]>,
): number[] {
  const seeds: number[] = [];
  for (const fac of stations) {
    forEachFacilityContactTile(fac, (tile) => {
      if (railAdj.has(tile)) seeds.push(tile);
    });
  }
  return seeds;
}

function hasValidPassengerStation(
  nextVerified: VerifiedCityState,
  borderPorts: readonly ThroughRouteBorderPort[],
): boolean {
  const matchedRailTargets = new Set(
    borderPorts
      .filter((p) => p.kind === 'rail' && p.matched !== false)
      .map((p) => getBorderTileIndex(p.edge, p.cell)),
  );
  if (matchedRailTargets.size === 0) return false;
  const stations = nextVerified.objects.filter(
    (obj) =>
      obj.kind === 'transport_facility' &&
      isObjectOperational(obj.status) &&
      PASSENGER_STATION_SUBTYPES.has(obj.subtype),
  );
  if (stations.length === 0) return false;

  const railAdj = buildRailTileAdjacency(nextVerified.rails);
  const queue = collectPassengerStationContactRailTiles(stations, railAdj);
  const visited = new Set<number>(queue);
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur === undefined) break;
    if (matchedRailTargets.has(cur)) return true;
    for (const next of railAdj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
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
    changes.roadsRemove.length > 0 ||
    changes.railsUpsert.length > 0 ||
    changes.railsRemove.length > 0
  );
}

/** 判断本次同步是否满足重写 city_summary 的条件。 */
export function shouldBuildCitySummary(params: {
  city: CityDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  nextVerified: VerifiedCityState;
  plannedImmediateOps: readonly LastBatchImmediateOpRecord[];
  plannedRecheckCount?: number;
  prevGameDate: number;
  gameDate: number;
  hadPendingPostCommit: boolean;
}): boolean {
  return (
    params.hadPendingPostCommit ||
    params.gameDate > params.prevGameDate ||
    params.city.sync_seq === 0 ||
    params.plannedImmediateOps.some((o) => o.status === 'accepted') ||
    (params.plannedRecheckCount ?? 0) > 0 ||
    params.nextVerified.totals.totalPopulation !== params.prevVerified.totals.totalPopulation ||
    hasStructuralChanges(params.request.changes)
  );
}

function parseSupplyCategory(key: string): MarketCommodityKey | undefined {
  const colon = key.indexOf(':');
  const rawCategory = colon > 0 ? key.slice(0, colon) : key;
  return DEMAND_KEY_ALIASES.get(rawCategory);
}

function addPositiveExportCategories(
  source: Readonly<Record<string, number>> | undefined,
  out: Set<MarketCommodityKey>,
): void {
  if (!source) return;
  for (const [key, rawValue] of Object.entries(source)) {
    if (isForbiddenObjectKey(key) || Math.trunc(rawValue) <= 0) continue;
    const category = parseSupplyCategory(key);
    if (category) out.add(category);
  }
}

function zeroConflictingUnmetDemand(
  unmetDemand: Record<string, number>,
  exportingCategories: ReadonlySet<MarketCommodityKey>,
): Record<string, number> {
  if (exportingCategories.size === 0) return unmetDemand;
  const next = new Map<string, number>();
  for (const [key, value] of Object.entries(unmetDemand)) {
    const category = DEMAND_KEY_ALIASES.get(key);
    next.set(key, category && exportingCategories.has(category) ? 0 : value);
  }
  return Object.fromEntries(next);
}

function computeSummaryMarketFields(
  request: CitySyncRequest,
  nextVerified: VerifiedCityState,
  activeObjectCount: number,
): Pick<CitySummaryDoc, 'unmet_demand' | 'export_supply' | 'verified_supply'> {
  const verifiedSupply = computeVerifiedSupply(nextVerified, BALANCE_CONFIG_V1);
  const maxLocalDemand = computeMaxLocalDemandByCategory(
    nextVerified.totals,
    activeObjectCount,
    hasActiveRewardBuilding(nextVerified.objects, 'sightseeing_tower'),
    BALANCE_CONFIG_V1,
  );
  const minExportSupply = computeMinExportSupply(verifiedSupply, maxLocalDemand);
  const exportSupply = clampExportSupply(
    request.summaryReport.exportSupply,
    verifiedSupply,
    minExportSupply,
  );
  const exportingCategories = new Set<MarketCommodityKey>();
  addPositiveExportCategories(exportSupply, exportingCategories);
  addPositiveExportCategories(request.summaryReport.exportSupply, exportingCategories);
  const clampedUnmet = clampUnmetDemand(
    request.summaryReport.unmetDemand,
    maxLocalDemand,
    nextVerified.totals,
    activeObjectCount,
  );
  return {
    unmet_demand: zeroConflictingUnmetDemand(clampedUnmet, exportingCategories),
    export_supply: exportSupply,
    verified_supply: verifiedSupply,
  };
}

/** 按已核数据、穿城最短路基础代价与夹紧后的上报指标构造计划写入的 city_summary（未发生变更时返回 null）。 */
export function buildPlannedCitySummary(params: {
  city: CityDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  nextVerified: VerifiedCityState;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  plannedImmediateOps: readonly LastBatchImmediateOpRecord[];
  plannedRecheckCount?: number;
  borderPorts?: readonly ThroughRouteBorderPort[];
  prevGameDate: number;
  gameDate: number;
  hadPendingPostCommit: boolean;
  serverNow: number;
}): CitySummaryDoc | null {
  if (!shouldBuildCitySummary(params)) return null;
  const { city, request, nextVerified } = params;
  const borderPorts = params.borderPorts ?? [];
  const onlineUntilRaw = params.serverNow + BALANCE_CONFIG_V1.time.inMarketWindowSec * 1_000;
  const onlineUntil = Math.ceil(onlineUntilRaw / HOUR_MS) * HOUR_MS;
  const objectMetrics = deriveObjectSummaryMetrics(nextVerified.objects);
  const marketFields = computeSummaryMarketFields(
    request,
    nextVerified,
    objectMetrics.activeObjectCount,
  );
  const verifiedThrough = computeVerifiedThroughRoutes(nextVerified, borderPorts);

  return {
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    slot_id: city.slot_id,
    sync_seq: city.sync_seq + 1,
    population: nextVerified.totals.totalPopulation,
    tax_per_game_day: computeTaxPerGameDay(
      params.nextVerifiedTaxByClass,
      params.nextVerifiedHoursMilli,
    ),
    online_until: onlineUntil,
    ended: false,
    ...marketFields,
    through_routes: mergeVerifiedThroughRoutesWithCongestion(
      verifiedThrough.routes,
      request.summaryReport.throughRouteCongestion,
    ),
    connected_port_keys: [...verifiedThrough.connectedPortKeys],
    docks: objectMetrics.docks,
    hub_facilities: objectMetrics.hubFacilities,
    facilities: objectMetrics.facilities,
    reward_attraction: objectMetrics.rewardAttraction,
    reward_attraction_detail: objectMetrics.rewardAttractionDetail,
    has_logistics_park: objectMetrics.hasLogisticsPark,
    has_valid_passenger_station: hasValidPassengerStation(nextVerified, borderPorts),
    mall_cap_2plus: computeMallCap2Plus(nextVerified.buildings),
  };
}
