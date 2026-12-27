import type {
  BudgetByService,
  BuildingType,
  DensityTier,
  ObjectStatus,
  PolicyTier,
  SyncBuilding,
  SyncFacilityObject,
  SyncSummaryReport,
} from '@city-link/protocol';
import {
  analyzeParkClusters,
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CityChannelAvailability,
  type CitySimState,
  computeBuildingDailySupply,
  computeClientThroughRouteCongestion,
  computeWasteStatus,
  detectCityChannels,
  ensureServiceCoverageFresh,
  getBuildingMissingChannel,
  getBuildingVarietyName,
  getCategoryMarketKey,
  getCategoryPollutionLevel,
  getFacilityEffectiveDailyMaintenance,
  getFacilitySpec,
  getPublicServiceBudgetGroup,
  getPublicServiceFacilityStats,
  getResidentialSchoolStatus,
  getSatisfactionTier,
  getUtilityPlantUsage,
  hasStateRewardBuilding,
  isFacilityConnectedToRoad,
  isMallCategory,
  isValidBuildingCategory,
  type MissingChannelKind,
  type ParkVariant,
  type PollutionLevel,
  type PublicServiceKey,
  type ResidentialSchoolStatus,
  type RewardModifier,
  type RewardSideEffect,
  type SatisfactionTier,
  SIM_MAP_SIZE,
  type SimTerrainView,
  type ThroughRouteBorderPort,
  tileIndexOf,
  type UtilityPlantKey,
  type UtilityResourceCategory,
  type WasteSiteVariant,
} from '@city-link/sim';

/** 面向渲染层与 UI 层（E1/E2/E6/F2/F3/F4/F5）的只读建筑完整快照项。 */
export interface ReadonlyBuildingRenderItem {
  readonly id: number;
  readonly type: BuildingType;
  readonly category: string;
  readonly variant: number;
  readonly variantName: string;
  readonly styleSeed: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly doorDir: number;
  readonly density: DensityTier;
  readonly stars: number;
  readonly solidStars: number;
  readonly visualStars: number;
  readonly status: ObjectStatus;
  readonly statusSince: number;
  readonly residentsByEdu: readonly [number, number, number, number];
  readonly jobsByStars: readonly [number, number, number, number];
  readonly totalResidents: number;
  readonly totalJobs: number;
  readonly filledJobs: number;
  readonly unemployedResidents: number;
  readonly satisfaction: number;
  readonly satisfactionTier: SatisfactionTier;
  readonly hasWater: boolean;
  readonly hasPower: boolean;
  readonly hasGas?: boolean;
  readonly hasNearbyMall: boolean;
  readonly serviceFlags?: number;
  readonly schoolStatus?: ResidentialSchoolStatus;
  readonly envAvg: number;
  readonly missingChannel: MissingChannelKind;
  readonly sellDestinationText: string;
  readonly pollutionTier: PollutionLevel;
  readonly dailyOutput: number;
}

/** 奖励建筑范围圈元数据（E11 与 D6 预览共用）。 */
export interface RewardEffectCircle {
  readonly radius: number;
  readonly kind: 'wetland_clean' | 'noise' | 'odor';
}

/** E4 公共服务气泡只读详情。 */
export interface PublicServiceInspectDetail {
  readonly kind: 'public_service';
  readonly facilityId: number;
  readonly name: string;
  readonly serviceKey: PublicServiceKey;
  readonly budgetGroup: keyof BudgetByService;
  readonly budgetTier: PolicyTier;
  readonly connected: boolean;
  readonly radius: number;
  readonly coveredBuildingCount: number;
  readonly coveredPopulation: number;
  readonly dailyMaintenance: number;
  readonly fixedDailyMaintenance: number;
  readonly perCoveredPopDailyMaintenance: number;
}

/** E7 水电燃气厂气泡只读详情。 */
export interface UtilityPlantInspectDetail {
  readonly kind: 'utility_plant';
  readonly facilityId: number;
  readonly name: string;
  readonly plantKey: UtilityPlantKey;
  readonly category: UtilityResourceCategory;
  readonly level: number;
  readonly connected: boolean;
  readonly capacity: number;
  readonly usedCapacity: number;
  readonly suppliedBuildingIds: readonly number[];
  readonly dailyMaintenance: number;
}

/** E11 奖励建筑气泡只读详情。 */
export interface RewardBuildingInspectDetail {
  readonly kind: 'reward_building';
  readonly facilityId: number;
  readonly name: string;
  readonly rewardId: string;
  readonly connected: boolean;
  readonly dailyMaintenance: number;
  readonly dailyVisitors: number;
  readonly effectCircle: RewardEffectCircle | null;
  readonly modifiers: readonly RewardModifier[];
  readonly sideEffects: readonly RewardSideEffect[];
}

/** E12 公园气泡只读详情。 */
export interface ParkInspectDetail {
  readonly kind: 'park';
  readonly facilityId: number;
  readonly name: string;
  readonly variant: ParkVariant;
  readonly connected: boolean;
  readonly tileCount: number;
  readonly facilityIds: readonly number[];
  readonly tiles: readonly number[];
  readonly envBonusPerTile: number;
  readonly envRadius: number;
  readonly dailyMaintenance: number;
}

/** E12 垃圾处理用地气泡只读详情。 */
export interface WasteSiteInspectDetail {
  readonly kind: 'waste_site';
  readonly facilityId: number;
  readonly name: string;
  readonly variant: WasteSiteVariant;
  readonly connected: boolean;
  readonly tileCount: number;
  readonly facilityIds: readonly number[];
  readonly tiles: readonly number[];
  readonly capacity: number;
  readonly handledPopulation: number;
  /** 单块容量利用率（bps，0..10000 = `handledPopulation / capacity`）。 */
  readonly utilizationBps: number;
  /** 全城垃圾处理率（bps，0..10000；`< 10000` 表示全城垃圾容量不足）。 */
  readonly cityHandlingRateBps: number;
  /** 全城垃圾缺口比例（bps，0..10000）。 */
  readonly cityShortfallBps: number;
  readonly dailyMaintenance: number;
  readonly allWasteTiles: readonly number[];
}

/** 其他设施（匝道、立交、站等）通用只读详情。 */
export interface GenericFacilityInspectDetail {
  readonly kind: 'generic';
  readonly facilityId: number;
  readonly name: string;
  readonly connected: boolean;
  readonly dailyMaintenance: number;
}

/** 设施点选气泡统一只读详情（覆盖 E4 / E7 / E11 / E12）。 */
export type FacilityInspectDetail =
  | PublicServiceInspectDetail
  | UtilityPlantInspectDetail
  | RewardBuildingInspectDetail
  | ParkInspectDetail
  | WasteSiteInspectDetail
  | GenericFacilityInspectDetail;

interface JobAggregateMaps {
  readonly filledByEmployer: Map<number, number>;
  readonly employedByResidential: Map<number, number>;
}

const UTILITY_LEVEL_ROMAN = ['I', 'II', 'III'] as const;

/** 解析单座设施的中文显示名。 */
export function resolveFacilityDisplayName(
  facility: Pick<SyncFacilityObject, 'kind' | 'subtype' | 'level'>,
  config: BalanceConfig,
): string {
  if (facility.subtype === 'ramp') return '高速匝道';
  if (facility.subtype === 'interchange') return '高速立交';
  const spec = getFacilitySpec(facility.kind, facility.subtype, facility.level, config);
  if (!spec) return facility.subtype;
  if (facility.kind === 'utility_plant') {
    const roman = UTILITY_LEVEL_ROMAN[Math.max(0, Math.min(2, facility.level - 1))] ?? 'I';
    return `${spec.name} ${roman}`;
  }
  return spec.name;
}

/** 解析带地图范围的奖励建筑效果圈（湿地公园 / 噪音 / 气味，其余返回 `null`）。 */
export function resolveRewardEffectCircle(
  rewardId: string,
  config: BalanceConfig,
): RewardEffectCircle | null {
  const sources = config.growth.environment.sources;
  if (rewardId === 'wetland_park') {
    const reward = config.map.rewardBuildings.find((item) => item.id === rewardId);
    const radius = reward?.modifiers.find((m) => m.target === 'industrial_pollution')?.value ?? 16;
    return { radius, kind: 'wetland_clean' };
  }
  if (rewardId === 'stadium') return { radius: sources.stadiumNoise.radius, kind: 'noise' };
  if (rewardId === 'logistics_park') {
    return { radius: sources.logisticsParkNoise.radius, kind: 'noise' };
  }
  if (rewardId === 'amusement_park') {
    return { radius: sources.amusementParkNoise.radius, kind: 'noise' };
  }
  if (rewardId === 'zoo') return { radius: sources.zooOdor.radius, kind: 'odor' };
  return null;
}

function aggregateJobAssignments(state: CitySimState): JobAggregateMaps {
  const filledByEmployer = new Map<number, number>();
  const employedByResidential = new Map<number, number>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    filledByEmployer.set(row.employerId, (filledByEmployer.get(row.employerId) ?? 0) + row.count);
    employedByResidential.set(
      row.residentialId,
      (employedByResidential.get(row.residentialId) ?? 0) + row.count,
    );
  }
  return { filledByEmployer, employedByResidential };
}

function lookupDeliveredDestination(state: CitySimState, category: string): string | undefined {
  if (!isValidBuildingCategory(category)) return undefined;
  const marketKey = getCategoryMarketKey(category);
  return marketKey ? state.tradeDelivered.mainDestinations[marketKey] : undefined;
}

function resolveSellDestinationText(
  state: CitySimState,
  b: SyncBuilding,
  solidStars: number,
): string {
  if (b.type === 'residential') return '';
  if (isMallCategory(b.category)) return '服务本城居民';
  if (solidStars >= 2) {
    const dest = lookupDeliveredDestination(state, b.category);
    if (dest) return `销往${dest}`;
  }
  if (solidStars >= 4) return '销往海外市场';
  if (solidStars === 3) return '销往全国市场';
  if (solidStars === 2) return '销往本地区';
  if (solidStars === 1) return '销往本城';
  return '暂无销路';
}

function resolveBuildingSolidStars(state: CitySimState, b: SyncBuilding): number {
  const fromMarket = state.localMarketSnapshot.buildingSolidStars.get(b.id);
  if (fromMarket !== undefined) return fromMarket;
  return b.status === 'active' || b.status === 'vacating' ? Math.min(1, b.stars) : 0;
}

function resolveBuildingVariantName(b: SyncBuilding): string {
  if (!isValidBuildingCategory(b.category)) return b.category;
  return getBuildingVarietyName(b.category, b.density, b.stars, b.variant);
}

function resolveBuildingMissingChannel(
  state: CitySimState,
  b: SyncBuilding,
  solidStars: number,
  channels: CityChannelAvailability,
): MissingChannelKind {
  if (b.type === 'residential' || isMallCategory(b.category) || solidStars >= b.stars) {
    return null;
  }
  return getBuildingMissingChannel(state, b, solidStars, channels);
}

function readBuildingMaskFlags(
  state: CitySimState,
  b: SyncBuilding,
): {
  hasWater: boolean;
  hasPower: boolean;
  hasGas: boolean;
  hasNearbyMall: boolean;
  serviceFlags: number;
  schoolStatus: ResidentialSchoolStatus;
} {
  const anchorIdx = tileIndexOf(b.anchorX, b.anchorY, SIM_MAP_SIZE);
  const serviceFlags = state.buildingServiceFlags.get(b.id) ?? 0;
  return {
    hasWater: (state.waterMask[anchorIdx] ?? 0) !== 0,
    hasPower: (state.powerMask[anchorIdx] ?? 0) !== 0,
    hasGas: (state.gasMask[anchorIdx] ?? 0) !== 0,
    hasNearbyMall: (state.nearbyMallMask[anchorIdx] ?? 0) !== 0,
    serviceFlags,
    schoolStatus: b.type === 'residential' ? getResidentialSchoolStatus(serviceFlags) : 'none',
  };
}

function readBuildingRuntimeMetrics(
  state: CitySimState,
  b: SyncBuilding,
  config: BalanceConfig,
): { doorDir: number; visualStars: number; satisfaction: number; envAvg: number } {
  const rt = state.buildingRuntime.get(b.id);
  return {
    doorDir: rt?.doorDir ?? 0,
    visualStars: rt?.visualStars ?? b.stars,
    satisfaction: rt?.satisfaction ?? config.growth.satisfaction.baseScore,
    envAvg: rt?.envAvg ?? 0,
  };
}

function buildSingleBuildingRenderItem(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    readonly jobs: JobAggregateMaps;
    readonly hasAgriTechPark: boolean;
    readonly channels: CityChannelAvailability;
    readonly config: BalanceConfig;
  },
): ReadonlyBuildingRenderItem {
  const totalResidents =
    b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  const totalJobs = b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
  const filledJobs = Math.min(totalJobs, ctx.jobs.filledByEmployer.get(b.id) ?? 0);
  const employedRes = Math.min(totalResidents, ctx.jobs.employedByResidential.get(b.id) ?? 0);
  const solidStars = resolveBuildingSolidStars(state, b);
  const rt = readBuildingRuntimeMetrics(state, b, ctx.config);
  const masks = readBuildingMaskFlags(state, b);
  const pollutionTier = isValidBuildingCategory(b.category)
    ? getCategoryPollutionLevel(b.category)
    : 'none';

  return {
    id: b.id,
    type: b.type,
    category: b.category,
    variant: b.variant,
    variantName: resolveBuildingVariantName(b),
    styleSeed: b.styleSeed,
    anchorX: b.anchorX,
    anchorY: b.anchorY,
    width: b.width,
    depth: b.depth,
    doorDir: rt.doorDir,
    density: b.density,
    stars: b.stars,
    solidStars,
    visualStars: rt.visualStars,
    status: b.status,
    statusSince: b.statusSince,
    residentsByEdu: [...b.residentsByEdu],
    jobsByStars: [...b.jobsByStars],
    totalResidents,
    totalJobs,
    filledJobs,
    unemployedResidents: Math.max(0, totalResidents - employedRes),
    satisfaction: rt.satisfaction,
    satisfactionTier: getSatisfactionTier(rt.satisfaction, ctx.config),
    ...masks,
    envAvg: rt.envAvg,
    missingChannel: resolveBuildingMissingChannel(state, b, solidStars, ctx.channels),
    sellDestinationText: resolveSellDestinationText(state, b, solidStars),
    pollutionTier,
    dailyOutput: computeBuildingDailySupply(b, filledJobs, ctx.hasAgriTechPark, ctx.config),
  };
}

/** 按建筑 ID 升序构建面向渲染层与 E1/E2/E6/F2/F3/F4/F5 的完整只读建筑快照列表。 */
export function buildDetailedBuildingItems(
  state: CitySimState,
  config: BalanceConfig,
): ReadonlyBuildingRenderItem[] {
  if (state.buildings.size === 0) return [];
  ensureServiceCoverageFresh(state, config);
  const ctx = {
    jobs: aggregateJobAssignments(state),
    hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park', config),
    channels: detectCityChannels(state),
    config,
  };
  const items: ReadonlyBuildingRenderItem[] = [];
  for (const b of state.buildings.values()) {
    items.push(buildSingleBuildingRenderItem(state, b, ctx));
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

function buildPublicServiceDetail(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): PublicServiceInspectDetail | null {
  const stats = getPublicServiceFacilityStats(state, fac.id, config);
  const spec = getFacilitySpec(fac.kind, fac.subtype, fac.level, config);
  if (!stats || !spec) return null;
  const budgetGroup = getPublicServiceBudgetGroup(stats.serviceKey);
  return {
    kind: 'public_service',
    facilityId: fac.id,
    name: spec.name,
    serviceKey: stats.serviceKey,
    budgetGroup,
    budgetTier: state.budgetByService[budgetGroup],
    connected: stats.connected,
    radius: stats.radius,
    coveredBuildingCount: stats.coveredBuildingCount,
    coveredPopulation: stats.coveredPopulation,
    dailyMaintenance: getFacilityEffectiveDailyMaintenance(state, fac.id, config),
    fixedDailyMaintenance: spec.dailyMaintenance,
    perCoveredPopDailyMaintenance: spec.perCoveredPopDailyMaintenance,
  };
}

function buildUtilityPlantDetail(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): UtilityPlantInspectDetail | null {
  const usage = getUtilityPlantUsage(state, fac.id, config);
  if (!usage) return null;
  return {
    kind: 'utility_plant',
    facilityId: fac.id,
    name: resolveFacilityDisplayName(fac, config),
    plantKey: usage.plantKey,
    category: usage.category,
    level: usage.level,
    connected: usage.connected,
    capacity: usage.capacity,
    usedCapacity: usage.usedCapacity,
    suppliedBuildingIds: usage.suppliedBuildingIds,
    dailyMaintenance: getFacilityEffectiveDailyMaintenance(state, fac.id, config),
  };
}

function buildRewardBuildingDetail(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): RewardBuildingInspectDetail | null {
  const spec = getFacilitySpec(fac.kind, fac.subtype, fac.level, config);
  const reward = spec?.rewardConfig;
  if (!spec || !reward) return null;
  return {
    kind: 'reward_building',
    facilityId: fac.id,
    name: reward.name,
    rewardId: reward.id,
    connected: isFacilityConnectedToRoad(state, fac, config),
    dailyMaintenance: getFacilityEffectiveDailyMaintenance(state, fac.id, config),
    dailyVisitors: 0,
    effectCircle: resolveRewardEffectCircle(reward.id, config),
    modifiers: reward.modifiers,
    sideEffects: reward.sideEffects,
  };
}

function sumClusterDailyMaintenance(
  state: CitySimState,
  facilityIds: readonly number[],
  config: BalanceConfig,
): number {
  let total = 0;
  for (const id of facilityIds) {
    total += getFacilityEffectiveDailyMaintenance(state, id, config);
  }
  return total;
}

function buildParkDetail(
  state: CitySimState,
  terrain: SimTerrainView,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): ParkInspectDetail {
  const clusters = analyzeParkClusters(state, terrain, config);
  const cluster = clusters.find((item) => item.facilityIds.includes(fac.id));
  const parkSrc = config.growth.environment.sources.park;
  const memberIds = cluster ? cluster.facilityIds : [fac.id];
  return {
    kind: 'park',
    facilityId: fac.id,
    name: '公园',
    variant: cluster ? cluster.variant : 'small_park',
    connected: cluster ? cluster.connected : isFacilityConnectedToRoad(state, fac, config),
    tileCount: cluster ? cluster.tileCount : fac.width * fac.depth,
    facilityIds: memberIds,
    tiles: cluster ? cluster.tiles : [],
    envBonusPerTile: parkSrc.centerScore,
    envRadius: parkSrc.radius,
    dailyMaintenance: sumClusterDailyMaintenance(state, memberIds, config),
  };
}

function buildWasteSiteDetail(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
): WasteSiteInspectDetail {
  const waste = computeWasteStatus(state, config);
  const cluster = waste.clusters.find((item) => item.facilityIds.includes(fac.id));
  const allWasteTiles = waste.clusters.flatMap((item) => item.tiles);
  const memberIds = cluster ? cluster.facilityIds : [fac.id];
  const baseFields = cluster
    ? {
        variant: cluster.variant,
        connected: cluster.connected,
        tileCount: cluster.tileCount,
        tiles: cluster.tiles,
        capacity: cluster.capacity,
        handledPopulation: cluster.handledPopulation,
        utilizationBps: cluster.handlingRateBps,
      }
    : {
        variant: 'landfill' as const,
        connected: isFacilityConnectedToRoad(state, fac, config),
        tileCount: fac.width * fac.depth,
        tiles: [],
        capacity: 0,
        handledPopulation: 0,
        utilizationBps: 0,
      };
  return {
    kind: 'waste_site',
    facilityId: fac.id,
    name: '垃圾处理用地',
    facilityIds: memberIds,
    cityHandlingRateBps: waste.handlingRateBps,
    cityShortfallBps: waste.shortfallBps,
    dailyMaintenance: sumClusterDailyMaintenance(state, memberIds, config),
    allWasteTiles,
    ...baseFields,
  };
}

/** 构造单座设施的 E4 / E7 / E11 / E12 只读气泡详情。 */
export function buildFacilityInspectDetail(
  state: CitySimState,
  terrain: SimTerrainView,
  facilityId: number,
  config: BalanceConfig,
): FacilityInspectDetail | null {
  const fac = state.facilities.get(facilityId);
  if (!fac) return null;
  if (fac.kind === 'public_service') return buildPublicServiceDetail(state, fac, config);
  if (fac.kind === 'utility_plant') return buildUtilityPlantDetail(state, fac, config);
  if (fac.kind === 'reward_building') return buildRewardBuildingDetail(state, fac, config);
  if (fac.kind === 'park') return buildParkDetail(state, terrain, fac, config);
  if (fac.kind === 'waste_site') return buildWasteSiteDetail(state, fac, config);
  return {
    kind: 'generic',
    facilityId: fac.id,
    name: resolveFacilityDisplayName(fac, config),
    connected: isFacilityConnectedToRoad(state, fac, config),
    dailyMaintenance: getFacilityEffectiveDailyMaintenance(state, fac.id, config),
  };
}

/** 从当前就业分配表汇总各用工楼宇按学历档位（0..3）统计的在岗人数。 */
export function buildEmployerWorkersByEduMap(
  state: CitySimState,
): Map<number, [number, number, number, number]> {
  const map = new Map<number, [number, number, number, number]>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    let tuple = map.get(row.employerId);
    if (!tuple) {
      tuple = [0, 0, 0, 0];
      map.set(row.employerId, tuple);
    }
    const e = row.edu & 3;
    tuple[e] = (tuple[e] ?? 0) + row.count;
  }
  return map;
}

/** 判断城市是否存在已连路且生效中的职业技术学院奖励建筑。 */
export function hasActiveVocationalCollege(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return hasStateRewardBuilding(state, 'vocational_college', config);
}

function fillEmployedJobsForEdu(
  workersCount: number,
  edu: number,
  rem: [number, number, number, number],
  out: [number, number, number, number],
): number {
  let w = workersCount;
  for (let star = edu; star >= 0 && w > 0; star -= 1) {
    const avail = rem[star] ?? 0;
    const take = w < avail ? w : avail;
    out[star] = (out[star] ?? 0) + take;
    rem[star] = avail - take;
    w -= take;
  }
  return w;
}

function applyVocationalStar3Overflow(
  overflow: number,
  rem: [number, number, number, number],
  out: [number, number, number, number],
): void {
  if (overflow <= 0) return;
  const take = overflow < rem[2] ? overflow : rem[2];
  out[2] += take;
  rem[2] -= take;
}

/**
 * 将楼宇岗位容量按在岗员工学历投影为服务端可核验的实际在岗分布。
 * 活跃职业技术学院仅允许工业楼未上中学/小学工人的溢出补入 3★（star = 2）槽位。
 */
export function projectEmployedJobsByStars(
  b: SyncBuilding,
  workersByEdu: ReadonlyMap<number, readonly [number, number, number, number]>,
  hasVocational: boolean,
): [number, number, number, number] {
  if (b.type === 'residential' || b.status === 'constructing') return [0, 0, 0, 0];
  const workers = workersByEdu.get(b.id);
  if (!workers) return [0, 0, 0, 0];
  const rem: [number, number, number, number] = [...b.jobsByStars];
  const out: [number, number, number, number] = [0, 0, 0, 0];
  let vocationalOverflow = 0;
  for (let edu = 3; edu >= 0; edu -= 1) {
    const leftover = fillEmployedJobsForEdu(workers[edu] ?? 0, edu, rem, out);
    if (edu < 2) vocationalOverflow += leftover;
  }
  if (hasVocational && b.type === 'industrial') {
    applyVocationalStar3Overflow(vocationalOverflow, rem, out);
  }
  return out;
}

/** 将待同步楼宇列表投影为客户端上报载荷（非住宅楼 `jobsByStars` 转为实际在岗分布）。 */
export function projectBuildingsForSync(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SyncBuilding[] {
  if (buildings.length === 0) return [];
  let workersByEdu: Map<number, [number, number, number, number]> | null = null;
  let hasVocational: boolean | null = null;
  return buildings.map((b) => {
    if (b.type === 'residential') {
      return { ...b, residentsByEdu: [...b.residentsByEdu], jobsByStars: [0, 0, 0, 0] };
    }
    workersByEdu ??= buildEmployerWorkersByEduMap(state);
    hasVocational ??= hasActiveVocationalCollege(state, config);
    const jobs = projectEmployedJobsByStars(b, workersByEdu, hasVocational);
    return { ...b, residentsByEdu: [...b.residentsByEdu], jobsByStars: jobs };
  });
}

/** 从本城市场快照与已接好边界接口构造协议同步摘要（携带 `exportSupply`、`unmetDemand` 与穿城拥堵系数）。 */
export function buildSyncSummaryReportFromState(
  state: CitySimState,
  matchedBorderPorts: readonly ThroughRouteBorderPort[] = [],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SyncSummaryReport {
  const { exportSupply, unmetDemand } = state.localMarketSnapshot;
  const exportCopy: Record<string, number> = {};
  for (const [k, v] of Object.entries(exportSupply)) {
    if (v > 0) exportCopy[k] = v;
  }
  const unmetCopy: Record<string, number> = {};
  for (const [k, v] of Object.entries(unmetDemand)) {
    if (v >= 0) unmetCopy[k] = v;
  }
  const throughRouteCongestion =
    matchedBorderPorts.length >= 2
      ? computeClientThroughRouteCongestion(state, matchedBorderPorts, config)
      : [];
  return {
    unmetDemand: unmetCopy,
    exportSupply: exportCopy,
    throughRouteCongestion,
  };
}

/** 统计全城当前总人口（所有住宅四档学历之和）。 */
export function countCityTotalPopulation(state: CitySimState): number {
  let total = 0;
  for (const b of state.buildings.values()) {
    if (b.type !== 'residential') continue;
    total += b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
  }
  return total;
}
