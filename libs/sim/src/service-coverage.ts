/**
 * 五种公共服务精确圆覆盖、设施连路判定、公园/垃圾连通块、双项维护费与奖励建筑全城查询。
 *
 * 严格纯整数 2 倍坐标精确圆判定（无浮点/随机/Date），复用定长 TypedArray 暂存区保证
 * 256×256 满城低毫秒开销；几何覆盖随脏位缓存，人口相关统计按当前状态实时聚合。
 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { decodeRoadGrade } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import {
  classifyParkVariant,
  classifyWasteSiteVariant,
  getPublicServiceBudgetGroup,
  normalizePublicServiceSubtype,
} from './facility-catalog';
import type { ParkVariant, PublicServiceKey, WasteSiteVariant } from './facility-catalog';
import { floorDiv, mulDivFloor } from './fixed-math';
import {
  applyBuildingServiceFlagGroup,
  apportionLargestRemainder,
  ensureRoadGraphFresh,
  findRectRoadContact,
  getBuildingDenseIndex,
  getCachedRoadTileGraphLookup,
  getConnectedRewardBuildings,
  getSortedFacilities,
  getStateRewardMultiplyBps,
  hasStateRewardBuilding,
  i32At,
  i8At,
  isOperationalStatusCode,
  ORTHO_DX,
  ORTHO_DY,
  sumStateRewardAddBonus,
  u16At,
  u32At,
} from './sim-helpers';
import type { BuildingDenseIndex, RoadTileGraphLookup } from './sim-helpers';
import {
  BUILDING_SERVICE_FLAG,
  getRoadSegmentTiles,
  SERVICE_COVERAGE_BIT,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
import {
  computeRailsDailyMaintenance,
  computeRoadsDailyMaintenance,
  getFacilityDailyMaintenance,
  isObjectOperational,
} from './sync-costs';
import { isWaterSurface } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import {
  collectIdleMetroStationIds,
  computeTransitMaintenance,
  isMetroStationFacility,
  listOperatingTransitLines,
} from './transit-lines';

/** 五种公共服务固定遍历顺序（确保确定性）。 */
export const PUBLIC_SERVICE_KEYS_ORDERED: readonly PublicServiceKey[] = [
  'policeStation',
  'fireStation',
  'hospital',
  'elementarySchool',
  'middleSchool',
];

/** 住宅学校覆盖三态（中学仅对已被小学覆盖的住宅生效）。 */
export type ResidentialSchoolStatus = 'none' | 'elementary_only' | 'both';

/** 单座公共服务设施覆盖统计（供 E4 气泡与断路红标使用）。 */
export interface PublicServiceFacilityStats {
  readonly facilityId: number;
  readonly serviceKey: PublicServiceKey;
  readonly connected: boolean;
  readonly radius: number;
  readonly coveredBuildingCount: number;
  readonly coveredPopulation: number;
}

/** 全城公共服务覆盖重算汇总。 */
export interface ServiceCoverageSummary {
  readonly facilityStats: ReadonlyMap<number, PublicServiceFacilityStats>;
  readonly disconnectedServiceIds: readonly number[];
  readonly coveredBuildingCountByService: Readonly<Record<PublicServiceKey, number>>;
  readonly coveredPopulationByService: Readonly<Record<PublicServiceKey, number>>;
  readonly schoolStatusCounts: {
    readonly none: number;
    readonly elementaryOnly: number;
    readonly both: number;
  };
}

/** 公园 4-邻接合并连通块信息（供环境场与 E12 气泡使用）。 */
export interface ParkClusterInfo {
  readonly clusterId: number;
  readonly facilityIds: readonly number[];
  readonly tiles: readonly number[];
  readonly tileCount: number;
  readonly connected: boolean;
  readonly adjacentWater: boolean;
  readonly variant: ParkVariant;
}

/** 垃圾处理用地 4-邻接合并连通块基础信息。 */
export interface WasteClusterInfo {
  readonly clusterId: number;
  readonly facilityIds: readonly number[];
  readonly tiles: readonly number[];
  readonly tileCount: number;
  readonly connected: boolean;
  readonly variant: WasteSiteVariant;
  readonly capacity: number;
}

/** 垃圾处理用地单块实时处理状态（供 E12 气泡容量环与 F2b 视图使用）。 */
export interface WasteClusterStatus extends WasteClusterInfo {
  readonly handledPopulation: number;
  readonly handlingRateBps: number;
}

/** 全城垃圾处理实时状态汇总。 */
export interface CityWasteStatus {
  readonly totalPopulation: number;
  readonly totalCapacity: number;
  readonly handledPopulation: number;
  readonly unhandledPopulation: number;
  readonly shortfallBps: number;
  readonly handlingRateBps: number;
  readonly connectedTileCount: number;
  readonly totalTileCount: number;
  readonly clusters: readonly WasteClusterStatus[];
}

/** 单类公共服务日维护费明细（固定费 + 覆盖人口费 × 预算倍率）。 */
export interface PublicServiceMaintenanceItem {
  readonly facilityCount: number;
  readonly coveredPopulation: number;
  readonly fixedDaily: number;
  readonly popDaily: number;
  readonly budgetMultBps: number;
  readonly effectiveDaily: number;
}

/** 全城日维护费与小时维护费完整明细。 */
export interface CityMaintenanceBreakdown {
  readonly dailyRoads: number;
  readonly dailyRails: number;
  /** 公交线、公交站和地铁线；地铁站是设施，算在 `dailyTransport` 里。 */
  readonly dailyTransit: number;
  readonly dailyUtilities: number;
  readonly dailyPublicServices: number;
  readonly publicServiceDetails: Readonly<Record<PublicServiceKey, PublicServiceMaintenanceItem>>;
  readonly dailyParks: number;
  readonly dailyWaste: number;
  readonly dailyTransport: number;
  /** 交通设施里归属道路类的日维护费（匝道、立交）。 */
  readonly dailyRoadTransport: number;
  /** 交通设施里归属铁路类的日维护费（货运站、客运站）。 */
  readonly dailyRailTransport: number;
  /** 交通设施里归属公交地铁与枢纽类的日维护费（地铁站、公交站、码头、机场、国际港）。 */
  readonly dailyTransitTransport: number;
  readonly dailyRegularBeforeDiscount: number;
  readonly dailyRegularAfterDiscount: number;
  readonly dailyRewards: number;
  readonly civicDiscountBps: number;
  readonly totalDailyMaintenance: number;
  readonly totalHourlyMaintenance: number;
}

/** 已连路奖励建筑对游客与购物客的吸引力汇总（供 E11 与服务端派生对齐）。 */
export interface RewardAttractionSummary {
  readonly shortTouristAttraction: number;
  readonly shortTouristPerNeighbor: number;
  readonly longTouristAttraction: number;
  readonly shopperInflowMultiplierBps: number;
}

/** 五种公共服务在 `buildingServiceFlags` 中占据的掩码。 */
export const BUILDING_SERVICE_FLAG_PUBLIC_MASK =
  BUILDING_SERVICE_FLAG.POLICE |
  BUILDING_SERVICE_FLAG.FIRE |
  BUILDING_SERVICE_FLAG.HOSPITAL |
  BUILDING_SERVICE_FLAG.ELEMENTARY |
  BUILDING_SERVICE_FLAG.MIDDLE;

const SERVICE_GRID_BIT_BY_KEY: Readonly<Record<PublicServiceKey, number>> = {
  policeStation: SERVICE_COVERAGE_BIT.POLICE,
  fireStation: SERVICE_COVERAGE_BIT.FIRE,
  hospital: SERVICE_COVERAGE_BIT.HOSPITAL,
  elementarySchool: SERVICE_COVERAGE_BIT.ELEMENTARY,
  middleSchool: SERVICE_COVERAGE_BIT.MIDDLE,
};

const SERVICE_BUILDING_FLAG_BY_KEY: Readonly<Record<PublicServiceKey, number>> = {
  policeStation: BUILDING_SERVICE_FLAG.POLICE,
  fireStation: BUILDING_SERVICE_FLAG.FIRE,
  hospital: BUILDING_SERVICE_FLAG.HOSPITAL,
  elementarySchool: BUILDING_SERVICE_FLAG.ELEMENTARY,
  middleSchool: BUILDING_SERVICE_FLAG.MIDDLE,
};

interface ActiveServiceCircle {
  readonly facilityId: number;
  readonly serviceKey: PublicServiceKey;
  readonly fx2: number;
  readonly fy2: number;
  readonly r2: number;
  readonly r2Sq: number;
  readonly radius: number;
  readonly gridBit: number;
  readonly bldgFlag: number;
  coveredBuildings: number;
  coveredPop: number;
}

interface ServiceCoverageCache {
  roadGraph: RoadGraph | null;
  buildingsVersion: number;
  facilitiesVersion: number;
  configRef: BalanceConfig | null;
  lastSummary: ServiceCoverageSummary | null;
  activeCircles: readonly ActiveServiceCircle[];
  densePublicFlags: Uint16Array | null;
  hasAnyCoveredService: boolean;
  parkRoadGraph: RoadGraph | null;
  parkFacilitiesVersion: number;
  parkTerrainRef: SimTerrainView | null | undefined;
  parkClusters: readonly ParkClusterInfo[] | null;
  wasteRoadGraph: RoadGraph | null;
  wasteFacilitiesVersion: number;
  wasteConfigRef: BalanceConfig | null;
  wasteClusters: readonly WasteClusterInfo[] | null;
}

const SERVICE_CACHE = new WeakMap<CitySimState, ServiceCoverageCache>();

let SERVICE_FLAG_SCRATCH = new Uint16Array(16_384);

function acquireServiceFlagScratch(minLen: number): Uint16Array {
  if (SERVICE_FLAG_SCRATCH.length < minLen) {
    let cap = SERVICE_FLAG_SCRATCH.length;
    while (cap < minLen) cap <<= 1;
    SERVICE_FLAG_SCRATCH = new Uint16Array(cap);
  }
  SERVICE_FLAG_SCRATCH.fill(0, 0, minLen);
  return SERVICE_FLAG_SCRATCH;
}

const CLUSTER_FAC_OWNER = new Uint32Array(SIM_TILE_COUNT);
const CLUSTER_MARK = new Uint32Array(SIM_TILE_COUNT);
const CLUSTER_VISITED = new Uint32Array(SIM_TILE_COUNT);
const CLUSTER_QUEUE = new Uint16Array(SIM_TILE_COUNT);
let clusterEpoch = 0;

function nextClusterEpoch(): number {
  clusterEpoch += 1;
  if (clusterEpoch >= 0xffff_fffe) {
    CLUSTER_MARK.fill(0);
    CLUSTER_VISITED.fill(0);
    clusterEpoch = 1;
  }
  return clusterEpoch;
}

function getOrCreateServiceCache(state: CitySimState): ServiceCoverageCache {
  let cache = SERVICE_CACHE.get(state);
  if (!cache) {
    cache = {
      roadGraph: null,
      buildingsVersion: -1,
      facilitiesVersion: -1,
      configRef: null,
      lastSummary: null,
      activeCircles: [],
      densePublicFlags: null,
      hasAnyCoveredService: false,
      parkRoadGraph: null,
      parkFacilitiesVersion: -1,
      parkTerrainRef: undefined,
      parkClusters: null,
      wasteRoadGraph: null,
      wasteFacilitiesVersion: -1,
      wasteConfigRef: null,
      wasteClusters: null,
    };
    SERVICE_CACHE.set(state, cache);
  }
  return cache;
}

/** 由住宅的 `buildingServiceFlags` 派生学校三态（无 / 仅小学 / 小+中）。 */
export function getResidentialSchoolStatus(flags: number): ResidentialSchoolStatus {
  if ((flags & BUILDING_SERVICE_FLAG.ELEMENTARY) === 0) return 'none';
  return (flags & BUILDING_SERVICE_FLAG.MIDDLE) !== 0 ? 'both' : 'elementary_only';
}

function isRectCenterInCircleFast(b: SyncBuilding, c: ActiveServiceCircle): boolean {
  const dx = (b.anchorX << 1) + b.width - c.fx2;
  const dy = (b.anchorY << 1) + b.depth - c.fy2;
  if (dx > c.r2 || dx < -c.r2 || dy > c.r2 || dy < -c.r2) return false;
  return dx * dx + dy * dy <= c.r2Sq;
}

function stampServiceCircleToGrid(grid: Uint8Array, c: ActiveServiceCircle): void {
  const xMin = Math.max(0, (c.fx2 - c.r2) >> 1);
  const xMax = Math.min(SIM_MAP_SIZE - 1, (c.fx2 + c.r2) >> 1);
  const yMin = Math.max(0, (c.fy2 - c.r2) >> 1);
  const yMax = Math.min(SIM_MAP_SIZE - 1, (c.fy2 + c.r2) >> 1);
  const bit = c.gridBit;
  for (let y = yMin; y <= yMax; y++) {
    const dy = (y << 1) + 1 - c.fy2;
    const dy2 = dy * dy;
    if (dy2 > c.r2Sq) continue;
    const row = y << 8;
    for (let x = xMin; x <= xMax; x++) {
      const dx = (x << 1) + 1 - c.fx2;
      if (dx * dx + dy2 <= c.r2Sq) {
        grid[row | x] = (grid[row | x] ?? 0) | bit;
      }
    }
  }
}

function collectPublicServiceCircles(
  state: CitySimState,
  lookup: RoadTileGraphLookup,
  config: BalanceConfig,
): {
  circles: ActiveServiceCircle[];
  disconnectedIds: number[];
  disconnectedStats: PublicServiceFacilityStats[];
} {
  const circles: ActiveServiceCircle[] = [];
  const disconnectedIds: number[] = [];
  const disconnectedStats: PublicServiceFacilityStats[] = [];

  for (const fac of getSortedFacilities(state)) {
    if (fac.kind !== 'public_service' || !isObjectOperational(fac.status)) continue;
    const key = normalizePublicServiceSubtype(fac.subtype);
    if (!key) continue;
    const radius = config.map.publicServices[key].radius;
    const connected = findRectRoadContact(lookup, fac) !== undefined;
    if (!connected) {
      disconnectedIds.push(fac.id);
      disconnectedStats.push({
        facilityId: fac.id,
        serviceKey: key,
        connected: false,
        radius,
        coveredBuildingCount: 0,
        coveredPopulation: 0,
      });
      continue;
    }
    const r2 = radius << 1;
    circles.push({
      facilityId: fac.id,
      serviceKey: key,
      fx2: (fac.anchorX << 1) + fac.width,
      fy2: (fac.anchorY << 1) + fac.depth,
      r2,
      r2Sq: r2 * r2,
      radius,
      gridBit: SERVICE_GRID_BIT_BY_KEY[key],
      bldgFlag: SERVICE_BUILDING_FLAG_BY_KEY[key],
      coveredBuildings: 0,
      coveredPop: 0,
    });
  }
  return { circles, disconnectedIds, disconnectedStats };
}

function applyCirclesToSingleHouse(
  b: SyncBuilding,
  pop: number,
  otherCircles: readonly ActiveServiceCircle[],
  middleCircles: readonly ActiveServiceCircle[],
): number {
  let bits = 0;
  for (const c of otherCircles) {
    if (!isRectCenterInCircleFast(b, c)) continue;
    bits |= c.bldgFlag;
    c.coveredBuildings += 1;
    c.coveredPop += pop;
  }
  if ((bits & BUILDING_SERVICE_FLAG.ELEMENTARY) === 0 || middleCircles.length === 0) return bits;
  for (const c of middleCircles) {
    if (!isRectCenterInCircleFast(b, c)) continue;
    bits |= BUILDING_SERVICE_FLAG.MIDDLE;
    c.coveredBuildings += 1;
    c.coveredPop += pop;
  }
  return bits;
}

function evaluateResidentialCoverageFlags(
  index: BuildingDenseIndex,
  circles: readonly ActiveServiceCircle[],
  flagBuf: Uint16Array,
): {
  coveredBuildingCountByService: Record<PublicServiceKey, number>;
  coveredPopulationByService: Record<PublicServiceKey, number>;
  schoolStatusCounts: { none: number; elementaryOnly: number; both: number };
} {
  const countBySvc = createZeroServiceRecord();
  const popBySvc = createZeroServiceRecord();
  const schoolCounts = { none: 0, elementaryOnly: 0, both: 0 };
  const middleCircles: ActiveServiceCircle[] = [];
  const otherCircles: ActiveServiceCircle[] = [];
  for (const c of circles) {
    if (c.serviceKey === 'middleSchool') middleCircles.push(c);
    else otherCircles.push(c);
  }

  const all = index.all;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!b) continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    const bits = applyCirclesToSingleHouse(b, pop, otherCircles, middleCircles);
    flagBuf[slot] = bits;
    accumulateHouseServiceTotals(bits, pop, countBySvc, popBySvc, schoolCounts);
  }
  return {
    coveredBuildingCountByService: countBySvc,
    coveredPopulationByService: popBySvc,
    schoolStatusCounts: schoolCounts,
  };
}

function createZeroServiceRecord(): Record<PublicServiceKey, number> {
  return {
    policeStation: 0,
    fireStation: 0,
    hospital: 0,
    elementarySchool: 0,
    middleSchool: 0,
  };
}

function accumulateHouseServiceTotals(
  bits: number,
  pop: number,
  countBySvc: Record<PublicServiceKey, number>,
  popBySvc: Record<PublicServiceKey, number>,
  schoolCounts: { none: number; elementaryOnly: number; both: number },
): void {
  for (const key of PUBLIC_SERVICE_KEYS_ORDERED) {
    if ((bits & SERVICE_BUILDING_FLAG_BY_KEY[key]) !== 0) {
      countBySvc[key] += 1;
      popBySvc[key] += pop;
    }
  }
  const status = getResidentialSchoolStatus(bits);
  if (status === 'none') schoolCounts.none += 1;
  else if (status === 'elementary_only') schoolCounts.elementaryOnly += 1;
  else schoolCounts.both += 1;
}

function syncCachedDensePublicFlags(
  cache: ServiceCoverageCache,
  counts: Readonly<Record<PublicServiceKey, number>>,
  flagBuf: Uint16Array,
  count: number,
): void {
  const hasAny = PUBLIC_SERVICE_KEYS_ORDERED.some((key) => counts[key] > 0);
  if (!hasAny) {
    cache.densePublicFlags = null;
    cache.hasAnyCoveredService = false;
    return;
  }
  const buf =
    cache.densePublicFlags && cache.densePublicFlags.length >= count
      ? cache.densePublicFlags
      : new Uint16Array(Math.max(16, count));
  buf.set(flagBuf.subarray(0, count), 0);
  cache.densePublicFlags = buf;
  cache.hasAnyCoveredService = true;
}

function buildPublicServiceStatsMap(
  disconnectedStats: readonly PublicServiceFacilityStats[],
  circles: readonly ActiveServiceCircle[],
): Map<number, PublicServiceFacilityStats> {
  const facilityStats = new Map<number, PublicServiceFacilityStats>();
  for (const item of disconnectedStats) {
    facilityStats.set(item.facilityId, item);
  }
  for (const c of circles) {
    facilityStats.set(c.facilityId, {
      facilityId: c.facilityId,
      serviceKey: c.serviceKey,
      connected: true,
      radius: c.radius,
      coveredBuildingCount: c.coveredBuildings,
      coveredPopulation: c.coveredPop,
    });
  }
  return facilityStats;
}

/**
 * 重算全城五种公共服务的精确圆覆盖、连路状态、`state.serviceCoverageGrid` 与 `state.buildingServiceFlags`。
 */
export function recomputeServiceCoverage(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ServiceCoverageSummary {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateServiceCache(state);
  const index = getBuildingDenseIndex(state);
  const lookup = getCachedRoadTileGraphLookup(state);

  state.serviceCoverageGrid.fill(0);
  const { circles, disconnectedIds, disconnectedStats } = collectPublicServiceCircles(
    state,
    lookup,
    config,
  );
  for (const c of circles) {
    stampServiceCircleToGrid(state.serviceCoverageGrid, c);
  }

  const flagBuf = acquireServiceFlagScratch(Math.max(1, index.count));
  const totals = evaluateResidentialCoverageFlags(index, circles, flagBuf);
  applyBuildingServiceFlagGroup(state, index, BUILDING_SERVICE_FLAG_PUBLIC_MASK, flagBuf);
  syncCachedDensePublicFlags(cache, totals.coveredBuildingCountByService, flagBuf, index.count);

  const summary: ServiceCoverageSummary = {
    facilityStats: buildPublicServiceStatsMap(disconnectedStats, circles),
    disconnectedServiceIds: disconnectedIds,
    ...totals,
  };
  state.serviceCoverageDirty = false;
  cache.roadGraph = graph;
  cache.buildingsVersion = index.version;
  cache.facilitiesVersion = state.facilitiesVersion;
  cache.configRef = config;
  cache.lastSummary = summary;
  cache.activeCircles = circles;
  return summary;
}

/** 仅在公共服务/路网/建筑标脏时重算覆盖，稳态 O(1) 返回缓存汇总。 */
export function ensureServiceCoverageFresh(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ServiceCoverageSummary {
  const cache = getOrCreateServiceCache(state);
  if (
    !state.serviceCoverageDirty &&
    !state.roadGraphDirty &&
    cache.lastSummary !== null &&
    cache.roadGraph === state.roadGraph &&
    cache.buildingsVersion === state.buildingsVersion &&
    cache.facilitiesVersion === state.facilitiesVersion &&
    cache.configRef === config
  ) {
    return cache.lastSummary;
  }
  return recomputeServiceCoverage(state, config);
}

/** 获取与 `BuildingDenseIndex` 槽位对齐的公共服务覆盖标志紧凑数组（无任何覆盖时返回 null，热路径零 Map 查找）。 */
export function getDensePublicServiceFlags(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): Uint16Array | null {
  ensureServiceCoverageFresh(state, config);
  const cache = getOrCreateServiceCache(state);
  return cache.hasAnyCoveredService ? cache.densePublicFlags : null;
}

function addPopForServiceBits(
  bits: number,
  pop: number,
  popBySvc: Record<PublicServiceKey, number>,
): void {
  if ((bits & BUILDING_SERVICE_FLAG.POLICE) !== 0) popBySvc.policeStation += pop;
  if ((bits & BUILDING_SERVICE_FLAG.FIRE) !== 0) popBySvc.fireStation += pop;
  if ((bits & BUILDING_SERVICE_FLAG.HOSPITAL) !== 0) popBySvc.hospital += pop;
  if ((bits & BUILDING_SERVICE_FLAG.ELEMENTARY) !== 0) popBySvc.elementarySchool += pop;
  if ((bits & BUILDING_SERVICE_FLAG.MIDDLE) !== 0) popBySvc.middleSchool += pop;
}

/** 按当前实时住宅人口统计五种公共服务的去重覆盖总人口（同一住宅被多座同类设施覆盖仅计 1 次）。 */
export function computeCoveredPopulationByService(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): Record<PublicServiceKey, number> {
  const denseFlags = getDensePublicServiceFlags(state, config);
  const popBySvc = createZeroServiceRecord();
  if (!denseFlags) return popBySvc;
  const index = getBuildingDenseIndex(state);
  const all = index.all;
  const resSlots = index.residentialSlots;

  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const bits = u16At(denseFlags, slot);
    if (bits === 0) continue;
    const b = all[slot];
    if (!b) continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    if (pop > 0) addPopForServiceBits(bits, pop, popBySvc);
  }
  return popBySvc;
}

function isHouseEligibleForCircle(
  state: CitySimState,
  b: SyncBuilding,
  circle: ActiveServiceCircle,
): boolean {
  if (circle.serviceKey === 'middleSchool') {
    const bits = state.buildingServiceFlags.get(b.id) ?? 0;
    if ((bits & BUILDING_SERVICE_FLAG.ELEMENTARY) === 0) return false;
  }
  return isRectCenterInCircleFast(b, circle);
}

function addHousePopToActiveCircles(
  b: SyncBuilding,
  bits: number,
  pop: number,
  circles: readonly ActiveServiceCircle[],
  out: Map<number, number>,
): void {
  for (const c of circles) {
    if ((bits & c.bldgFlag) !== 0 && isRectCenterInCircleFast(b, c)) {
      out.set(c.facilityId, (out.get(c.facilityId) ?? 0) + pop);
    }
  }
}

/** 一次遍历住宅按已缓存 `activeCircles` 聚合各在用连路公共服务设施的覆盖人口。 */
export function computeCoveredPopulationByPublicServiceFacility(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): Map<number, number> {
  ensureServiceCoverageFresh(state, config);
  const cache = getOrCreateServiceCache(state);
  const out = new Map<number, number>();
  const denseFlags = cache.hasAnyCoveredService ? cache.densePublicFlags : null;
  if (cache.activeCircles.length === 0 || !denseFlags) return out;

  const index = getBuildingDenseIndex(state);
  const all = index.all;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const bits = u16At(denseFlags, slot);
    const b = bits !== 0 ? all[slot] : undefined;
    if (!b) continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    if (pop > 0) addHousePopToActiveCircles(b, bits, pop, cache.activeCircles, out);
  }
  return out;
}

/** 按当前实时住宅人口查询单座公共服务设施的覆盖栋数、覆盖人口与连路状态（供 E4 气泡展示）。 */
export function getPublicServiceFacilityStats(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): PublicServiceFacilityStats | undefined {
  const summary = ensureServiceCoverageFresh(state, config);
  const cachedStat = summary.facilityStats.get(facilityId);
  if (!cachedStat?.connected) return cachedStat;

  const circle = getOrCreateServiceCache(state).activeCircles.find(
    (c) => c.facilityId === facilityId,
  );
  if (!circle) return cachedStat;

  const index = getBuildingDenseIndex(state);
  let coveredBuildingCount = 0;
  let coveredPopulation = 0;
  for (let i = 0; i < index.residentialSlots.length; i++) {
    const b = index.all[i32At(index.residentialSlots, i)];
    if (!b || !isHouseEligibleForCircle(state, b, circle)) continue;
    coveredBuildingCount += 1;
    coveredPopulation +=
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  }
  return {
    facilityId: circle.facilityId,
    serviceKey: circle.serviceKey,
    connected: true,
    radius: circle.radius,
    coveredBuildingCount,
    coveredPopulation,
  };
}

interface RawFacilityCluster {
  readonly clusterId: number;
  readonly facilityIds: number[];
  readonly tiles: number[];
  readonly connected: boolean;
  readonly adjacentWater: boolean;
}

function stampFacilityTilesForCluster(
  fac: SyncFacilityObject,
  epoch: number,
  seedTiles: number[],
): void {
  for (let dy = 0; dy < fac.depth; dy++) {
    const y = fac.anchorY + dy;
    if (y < 0 || y >= SIM_MAP_SIZE) continue;
    const row = y << 8;
    for (let dx = 0; dx < fac.width; dx++) {
      const x = fac.anchorX + dx;
      if (x < 0 || x >= SIM_MAP_SIZE) continue;
      const idx = row | x;
      if (u32At(CLUSTER_MARK, idx) !== epoch) {
        CLUSTER_MARK[idx] = epoch;
        CLUSTER_FAC_OWNER[idx] = fac.id;
        seedTiles.push(idx);
      }
    }
  }
}

interface ClusterBfsState {
  tail: number;
  connected: boolean;
  adjacentWater: boolean;
}

function inspectClusterNeighbor(
  nIdx: number,
  epoch: number,
  lookup: RoadTileGraphLookup,
  terrain: SimTerrainView | undefined,
  bfs: ClusterBfsState,
): void {
  if (!bfs.connected && u32At(lookup.segmentId, nIdx) !== 0) bfs.connected = true;
  if (!bfs.adjacentWater && terrain && isWaterSurface(terrain.surface[nIdx] ?? 0)) {
    bfs.adjacentWater = true;
  }
  if (u32At(CLUSTER_MARK, nIdx) === epoch && u32At(CLUSTER_VISITED, nIdx) !== epoch) {
    CLUSTER_VISITED[nIdx] = epoch;
    CLUSTER_QUEUE[bfs.tail] = nIdx;
    bfs.tail += 1;
  }
}

function expandSingleClusterBfs(
  startTile: number,
  epoch: number,
  lookup: RoadTileGraphLookup,
  terrain: SimTerrainView | undefined,
): Omit<RawFacilityCluster, 'clusterId'> {
  CLUSTER_VISITED[startTile] = epoch;
  CLUSTER_QUEUE[0] = startTile;
  let head = 0;
  const bfs: ClusterBfsState = { tail: 1, connected: false, adjacentWater: false };
  const tiles: number[] = [];
  const facIdSet = new Set<number>();

  while (head < bfs.tail) {
    const cur = u16At(CLUSTER_QUEUE, head);
    head += 1;
    tiles.push(cur);
    const owner = u32At(CLUSTER_FAC_OWNER, cur);
    if (owner > 0) facIdSet.add(owner);
    const cx = cur & 255;
    const cy = cur >> 8;
    for (let k = 0; k < 4; k++) {
      const nx = cx + i8At(ORTHO_DX, k);
      const ny = cy + i8At(ORTHO_DY, k);
      if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
      inspectClusterNeighbor((ny << 8) | nx, epoch, lookup, terrain, bfs);
    }
  }
  return {
    facilityIds: Array.from(facIdSet).sort((a, b) => a - b),
    tiles,
    connected: bfs.connected,
    adjacentWater: bfs.adjacentWater,
  };
}

function collectFacilityClusters(
  state: CitySimState,
  kind: 'park' | 'waste_site',
  lookup: RoadTileGraphLookup,
  terrain?: SimTerrainView,
): RawFacilityCluster[] {
  const epoch = nextClusterEpoch();
  const seedTiles: number[] = [];
  for (const fac of getSortedFacilities(state)) {
    if (fac.kind === kind && isObjectOperational(fac.status)) {
      stampFacilityTilesForCluster(fac, epoch, seedTiles);
    }
  }
  if (seedTiles.length === 0) return [];
  seedTiles.sort((a, b) => a - b);

  const clusters: RawFacilityCluster[] = [];
  let nextId = 1;
  for (const tile of seedTiles) {
    if (u32At(CLUSTER_VISITED, tile) === epoch) continue;
    const body = expandSingleClusterBfs(tile, epoch, lookup, terrain);
    clusters.push({ clusterId: nextId, ...body });
    nextId += 1;
  }
  return clusters;
}

/** 合并所有在用公园为 4-邻接连通块，判定连路、临水与外观变体（小游园/街心公园/湖滨步道）。 */
export function analyzeParkClusters(
  state: CitySimState,
  terrain?: SimTerrainView,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly ParkClusterInfo[] {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateServiceCache(state);
  if (
    cache.parkClusters !== null &&
    cache.parkRoadGraph === graph &&
    cache.parkFacilitiesVersion === state.facilitiesVersion &&
    cache.parkTerrainRef === terrain
  ) {
    return cache.parkClusters;
  }
  const lookup = getCachedRoadTileGraphLookup(state);
  const raw = collectFacilityClusters(state, 'park', lookup, terrain);
  const clusters: ParkClusterInfo[] = raw.map((c) => ({
    clusterId: c.clusterId,
    facilityIds: c.facilityIds,
    tiles: c.tiles,
    tileCount: c.tiles.length,
    connected: c.connected,
    adjacentWater: c.adjacentWater,
    variant: classifyParkVariant(c.tiles.length, c.adjacentWater),
  }));
  cache.parkRoadGraph = graph;
  cache.parkFacilitiesVersion = state.facilitiesVersion;
  cache.parkTerrainRef = terrain;
  cache.parkClusters = clusters;
  return clusters;
}

/** 合并所有在用垃圾处理用地为 4-邻接连通块，判定连路、容量与外观变体（填埋场/分拣站/焚烧厂）。 */
export function analyzeWasteClusters(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly WasteClusterInfo[] {
  const graph = ensureRoadGraphFresh(state, config);
  const cache = getOrCreateServiceCache(state);
  if (
    cache.wasteClusters !== null &&
    cache.wasteRoadGraph === graph &&
    cache.wasteFacilitiesVersion === state.facilitiesVersion &&
    cache.wasteConfigRef === config
  ) {
    return cache.wasteClusters;
  }
  const lookup = getCachedRoadTileGraphLookup(state);
  const perTile = config.map.wastePopulationPerTile;
  const raw = collectFacilityClusters(state, 'waste_site', lookup);
  const clusters: WasteClusterInfo[] = raw.map((c) => ({
    clusterId: c.clusterId,
    facilityIds: c.facilityIds,
    tiles: c.tiles,
    tileCount: c.tiles.length,
    connected: c.connected,
    variant: classifyWasteSiteVariant(c.tiles.length),
    capacity: c.connected ? c.tiles.length * perTile : 0,
  }));
  cache.wasteRoadGraph = graph;
  cache.wasteFacilitiesVersion = state.facilitiesVersion;
  cache.wasteConfigRef = config;
  cache.wasteClusters = clusters;
  return clusters;
}

function countOperationalCityPopulation(state: CitySimState): number {
  const index = getBuildingDenseIndex(state);
  let total = 0;
  for (let i = 0; i < index.residentialSlots.length; i++) {
    const b = index.all[i32At(index.residentialSlots, i)];
    if (!b || b.status === 'constructing') continue;
    total += b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  }
  return total;
}

/** 计算全城垃圾处理总容量、缺口万分比与每块垃圾用地的实时已处理人数（供 E12/F2b/满意度使用）。 */
export function computeWasteStatus(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityWasteStatus {
  const rawClusters = analyzeWasteClusters(state, config);
  const totalPopulation = countOperationalCityPopulation(state);
  let totalCapacity = 0;
  let connectedTileCount = 0;
  let totalTileCount = 0;
  const capWeights: number[] = [];

  for (const c of rawClusters) {
    totalTileCount += c.tileCount;
    if (c.connected) {
      connectedTileCount += c.tileCount;
      totalCapacity += c.capacity;
    }
    capWeights.push(c.capacity);
  }

  const unhandledPopulation = Math.max(0, totalPopulation - totalCapacity);
  const handledPopulation = totalPopulation - unhandledPopulation;
  const shortfallBps =
    totalPopulation > 0 ? floorDiv(unhandledPopulation * BPS_SCALE, totalPopulation) : 0;
  const handlingRateBps = totalPopulation > 0 ? BPS_SCALE - shortfallBps : BPS_SCALE;
  const clusterHandled = apportionLargestRemainder(handledPopulation, capWeights);

  const clusters: WasteClusterStatus[] = rawClusters.map((c, idx) => {
    const handled = clusterHandled[idx] ?? 0;
    const rate = c.capacity > 0 ? floorDiv(handled * BPS_SCALE, c.capacity) : 0;
    return {
      ...c,
      handledPopulation: handled,
      handlingRateBps: rate,
    };
  });

  return {
    totalPopulation,
    totalCapacity,
    handledPopulation,
    unhandledPopulation,
    shortfallBps,
    handlingRateBps,
    connectedTileCount,
    totalTileCount,
    clusters,
  };
}

const ROAD_ATTACHED_TRANSPORT_SUBTYPES = new Set(['ramp', 'interchange', 'busStop']);

function addDisconnectedClusterFacilityIds(
  clusters: readonly { readonly connected: boolean; readonly facilityIds: readonly number[] }[],
  out: Set<number>,
): void {
  for (const c of clusters) {
    if (c.connected) continue;
    for (const id of c.facilityIds) out.add(id);
  }
}

/** 地铁站靠步行到达，不用贴路。 */
function requiresDirectRoadContact(fac: SyncFacilityObject): boolean {
  if (!isObjectOperational(fac.status) || isMetroStationFacility(fac)) return false;
  if (fac.kind === 'park' || fac.kind === 'waste_site') return false;
  return !(fac.kind === 'transport_facility' && ROAD_ATTACHED_TRANSPORT_SUBTYPES.has(fac.subtype));
}

function getParkClustersForConnectivity(
  state: CitySimState,
  graph: RoadGraph,
  lookup: RoadTileGraphLookup,
): readonly { readonly connected: boolean; readonly facilityIds: readonly number[] }[] {
  const cache = getOrCreateServiceCache(state);
  if (
    cache.parkClusters !== null &&
    cache.parkRoadGraph === graph &&
    cache.parkFacilitiesVersion === state.facilitiesVersion
  ) {
    return cache.parkClusters;
  }
  return collectFacilityClusters(state, 'park', lookup);
}

/** 列出当前所有在用但未连路生效的设施 ID（供客户端渲染闪红断路标）。 */
export function getDisconnectedFacilityIds(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly number[] {
  const graph = ensureRoadGraphFresh(state, config);
  const lookup = getCachedRoadTileGraphLookup(state);
  const disconnected = new Set<number>();

  addDisconnectedClusterFacilityIds(
    getParkClustersForConnectivity(state, graph, lookup),
    disconnected,
  );
  addDisconnectedClusterFacilityIds(analyzeWasteClusters(state, config), disconnected);
  for (const fac of getSortedFacilities(state)) {
    if (requiresDirectRoadContact(fac) && !findRectRoadContact(lookup, fac)) {
      disconnected.add(fac.id);
    }
  }
  return Array.from(disconnected).sort((a, b) => a - b);
}

function sumOperationalRoadsDailyMaintenance(state: CitySimState, config: BalanceConfig): number {
  const { roads } = state;
  const operational = Array.from({ length: roads.count }, (_, slot) => slot)
    .filter((slot) => isOperationalStatusCode(roads.status[slot] ?? 0))
    .map((slot) => ({
      grade: decodeRoadGrade(roads.grade[slot] ?? 0),
      elevated: roads.elevated[slot] !== 0,
      length: roads.length[slot] ?? 0,
      tiles: getRoadSegmentTiles(state, slot),
    }));
  return computeRoadsDailyMaintenance(operational, config);
}

function sumTransitLinesDailyMaintenance(state: CitySimState, config: BalanceConfig): number {
  const { dailyBusLines, dailyBusStops, dailyMetroLines } = computeTransitMaintenance(
    listOperatingTransitLines(state),
    config,
  );
  return dailyBusLines + dailyBusStops + dailyMetroLines;
}

function buildPublicServiceMaintenanceDetails(
  state: CitySimState,
  config: BalanceConfig,
): {
  details: Record<PublicServiceKey, PublicServiceMaintenanceItem>;
  totalDaily: number;
} {
  const coveredPop = computeCoveredPopulationByService(state, config);
  const counts = createZeroServiceRecord();
  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'public_service' || !isObjectOperational(fac.status)) continue;
    const key = normalizePublicServiceSubtype(fac.subtype);
    if (key) counts[key] += 1;
  }

  const details = {} as Record<PublicServiceKey, PublicServiceMaintenanceItem>;
  let totalDaily = 0;
  for (const key of PUBLIC_SERVICE_KEYS_ORDERED) {
    const cfg = config.money.publicServices[key];
    const group = getPublicServiceBudgetGroup(key);
    const budgetMultBps = config.money.budgetMaintMultipliersBps[state.budgetByService[group]];
    const fixedDaily = counts[key] * cfg.fixedDailyMaintenance;
    const popDaily = coveredPop[key] * cfg.perCoveredPopDailyMaintenance;
    const effectiveDaily = mulDivFloor(fixedDaily + popDaily, budgetMultBps, BPS_SCALE);
    details[key] = {
      facilityCount: counts[key],
      coveredPopulation: coveredPop[key],
      fixedDaily,
      popDaily,
      budgetMultBps,
      effectiveDaily,
    };
    totalDaily += effectiveDaily;
  }
  return { details, totalDaily };
}

/** C1/C2a 展示与 24h 账本共用的 7 类维护费固定键顺序。 */
export const MAINTENANCE_CATEGORIES = [
  'roads',
  'rail',
  'transit',
  'utilities',
  'publicServices',
  'wasteAndPark',
  'rewardBuildings',
] as const;

/** 7 类维护费分项键名。 */
export type MaintenanceCategory = (typeof MAINTENANCE_CATEGORIES)[number];

const ROAD_TRANSPORT_SUBTYPES = new Set(['ramp', 'interchange']);
const RAIL_TRANSPORT_SUBTYPES = new Set([
  'railFreightStation',
  'rail_freight_station',
  'railPassengerStation',
  'rail_passenger_station',
]);

/** 将单个设施对象归类到 7 类维护费分项之一。 */
export function classifyFacilityMaintenanceCategory(
  fac: Pick<SyncFacilityObject, 'kind' | 'subtype'>,
): MaintenanceCategory {
  if (fac.kind === 'utility_plant') return 'utilities';
  if (fac.kind === 'public_service') return 'publicServices';
  if (fac.kind === 'park' || fac.kind === 'waste_site') return 'wasteAndPark';
  if (fac.kind === 'reward_building') return 'rewardBuildings';
  if (ROAD_TRANSPORT_SUBTYPES.has(fac.subtype)) return 'roads';
  if (RAIL_TRANSPORT_SUBTYPES.has(fac.subtype)) return 'rail';
  return 'transit';
}

interface NonPublicMaintSums {
  dailyUtilities: number;
  dailyParks: number;
  dailyWaste: number;
  dailyRoadTransport: number;
  dailyRailTransport: number;
  dailyTransitTransport: number;
  dailyRewards: number;
}

function accumulateNonPublicFacility(
  fac: SyncFacilityObject,
  daily: number,
  sums: NonPublicMaintSums,
): void {
  const category = classifyFacilityMaintenanceCategory(fac);
  if (category === 'utilities') sums.dailyUtilities += daily;
  else if (category === 'wasteAndPark') {
    if (fac.kind === 'park') sums.dailyParks += daily;
    else sums.dailyWaste += daily;
  } else if (category === 'rewardBuildings') sums.dailyRewards += daily;
  else if (category === 'roads') sums.dailyRoadTransport += daily;
  else if (category === 'rail') sums.dailyRailTransport += daily;
  else sums.dailyTransitTransport += daily;
}

function sumNonPublicFacilityDailyMaintenance(
  state: CitySimState,
  config: BalanceConfig,
): NonPublicMaintSums & { dailyTransport: number } {
  const sums: NonPublicMaintSums = {
    dailyUtilities: 0,
    dailyParks: 0,
    dailyWaste: 0,
    dailyRoadTransport: 0,
    dailyRailTransport: 0,
    dailyTransitTransport: 0,
    dailyRewards: 0,
  };
  const idleStationIds = collectIdleMetroStationIds(state);

  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status) || fac.kind === 'public_service') continue;
    if (idleStationIds.has(fac.id)) continue;
    accumulateNonPublicFacility(
      fac,
      getFacilityDailyMaintenance(fac, state.budgetByService, config),
      sums,
    );
  }
  return {
    ...sums,
    dailyTransport: sums.dailyRoadTransport + sums.dailyRailTransport + sums.dailyTransitTransport,
  };
}

/** 查询当前市政服务中心对常规维护费的万分比折扣系数（默认 10_000，生效后 8_000）。 */
export function getCivicDiscountBps(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  return hasStateRewardBuilding(state, 'civic_service_center', config)
    ? getStateRewardMultiplyBps(state, 'city_regular_maintenance', config)
    : BPS_SCALE;
}

/**
 * 计算全城日维护费与小时维护费完整明细：
 * - 含五类公共服务固定费 + 去重覆盖人口费 × 预算倍率；
 * - 含道路、铁路、公交地铁线、公用事业厂、公园、垃圾用地、交通设施与奖励建筑；
 * - 连路生效中的 10 级奖励建筑 `civic_service_center` 使常规维护费乘 8,000 / 10,000（-20%）。
 */
export function computeCityMaintenanceBreakdown(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityMaintenanceBreakdown {
  const dailyRoads = sumOperationalRoadsDailyMaintenance(state, config);
  const dailyRails = computeRailsDailyMaintenance(state.rails.values(), config);
  const dailyTransit = sumTransitLinesDailyMaintenance(state, config);
  const pub = buildPublicServiceMaintenanceDetails(state, config);
  const nonPub = sumNonPublicFacilityDailyMaintenance(state, config);

  const dailyRegularBeforeDiscount =
    dailyRoads +
    dailyRails +
    dailyTransit +
    nonPub.dailyUtilities +
    pub.totalDaily +
    nonPub.dailyParks +
    nonPub.dailyWaste +
    nonPub.dailyTransport;

  const civicDiscountBps = getCivicDiscountBps(state, config);
  const dailyRegularAfterDiscount = mulDivFloor(
    dailyRegularBeforeDiscount,
    civicDiscountBps,
    BPS_SCALE,
  );
  const totalDailyMaintenance = dailyRegularAfterDiscount + nonPub.dailyRewards;
  const totalHourlyMaintenance = floorDiv(
    totalDailyMaintenance,
    config.time.calendar.gameHoursPerDay,
  );

  return {
    dailyRoads,
    dailyRails,
    dailyTransit,
    dailyUtilities: nonPub.dailyUtilities,
    dailyPublicServices: pub.totalDaily,
    publicServiceDetails: pub.details,
    dailyParks: nonPub.dailyParks,
    dailyWaste: nonPub.dailyWaste,
    dailyTransport: nonPub.dailyTransport,
    dailyRoadTransport: nonPub.dailyRoadTransport,
    dailyRailTransport: nonPub.dailyRailTransport,
    dailyTransitTransport: nonPub.dailyTransitTransport,
    dailyRegularBeforeDiscount,
    dailyRegularAfterDiscount,
    dailyRewards: nonPub.dailyRewards,
    civicDiscountBps,
    totalDailyMaintenance,
    totalHourlyMaintenance,
  };
}

/** 批量查询单座设施维护费时可复用的预计算上下文（避免循环内重复全城扫描）。 */
export interface FacilityMaintenancePrecomputed {
  readonly civicDiscountBps?: number;
  readonly idleMetroStationIds?: ReadonlySet<number>;
  readonly publicServiceCoveredPop?: ReadonlyMap<number, number>;
}

/** 单座公共服务的固定费加覆盖人口费，乘预算倍率。 */
function getPublicServiceDailyMaintenance(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
  coveredPopMap?: ReadonlyMap<number, number>,
): number {
  const key = normalizePublicServiceSubtype(fac.subtype);
  if (!key) return 0;
  const cfg = config.money.publicServices[key];
  const group = getPublicServiceBudgetGroup(key);
  const budgetMultBps = config.money.budgetMaintMultipliersBps[state.budgetByService[group]];
  const coveredPop = coveredPopMap
    ? (coveredPopMap.get(fac.id) ?? 0)
    : (getPublicServiceFacilityStats(state, fac.id, config)?.coveredPopulation ?? 0);
  const raw = cfg.fixedDailyMaintenance + coveredPop * cfg.perCoveredPopDailyMaintenance;
  return mulDivFloor(raw, budgetMultBps, BPS_SCALE);
}

function isIdleMetroStation(
  state: CitySimState,
  fac: SyncFacilityObject,
  precomputed?: FacilityMaintenancePrecomputed,
): boolean {
  if (!isMetroStationFacility(fac)) return false;
  const idleIds = precomputed?.idleMetroStationIds ?? collectIdleMetroStationIds(state);
  return idleIds.has(fac.id);
}

/** 计算单座设施当前生效的日维护费（分/游戏日，供 E4/E7/E9/E11/E12 气泡与 C2a 列表展示）。 */
export function getFacilityEffectiveDailyMaintenance(
  state: CitySimState,
  facilityId: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  precomputed?: FacilityMaintenancePrecomputed,
): number {
  const fac = state.facilities.get(facilityId);
  if (!fac || !isObjectOperational(fac.status)) return 0;
  if (fac.kind === 'reward_building') {
    return getFacilityDailyMaintenance(fac, state.budgetByService, config);
  }
  if (isIdleMetroStation(state, fac, precomputed)) return 0;
  const base =
    fac.kind === 'public_service'
      ? getPublicServiceDailyMaintenance(state, fac, config, precomputed?.publicServiceCoveredPop)
      : getFacilityDailyMaintenance(fac, state.budgetByService, config);
  const discountBps = precomputed?.civicDiscountBps ?? getCivicDiscountBps(state, config);
  return mulDivFloor(base, discountBps, BPS_SCALE);
}

/** 判断城市是否拥有在用且已连路的市政厅（`city_hall`），决定是否允许四类税率分开调整。 */
export function hasActiveCityHall(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return hasStateRewardBuilding(state, 'city_hall', config);
}

/** 交通指挥中心路口容量倍率（万分比，默认 10_000，连路生效后 11_500）。 */
export function getIntersectionCapacityMultiplierBps(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  return getStateRewardMultiplyBps(state, 'intersection_capacity', config);
}

/** 物流园货运选路代价倍率（万分比，默认 10_000，连路生效后 7_500）。 */
export function getFreightRouteCostMultiplierBps(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  return getStateRewardMultiplyBps(state, 'freight_route_cost', config);
}

/** 汇总所有已连路生效奖励建筑的游客吸引力与购物客流入倍率。 */
export function computeRewardAttractionSummary(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RewardAttractionSummary {
  // 触发一次连路奖励缓存刷新并统一读取配置驱动修正
  getConnectedRewardBuildings(state, config);
  return {
    shortTouristAttraction: sumStateRewardAddBonus(state, 'short_tourist_attraction', config),
    shortTouristPerNeighbor: sumStateRewardAddBonus(state, 'short_tourist_per_neighbor', config),
    longTouristAttraction: sumStateRewardAddBonus(state, 'long_tourist_attraction', config),
    shopperInflowMultiplierBps: getStateRewardMultiplyBps(state, 'shopper_inflow', config),
  };
}
