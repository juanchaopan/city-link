import type {
  BuildingType,
  DensityTier,
  ObjectStatus,
  SyncBuilding,
  SyncSummaryReport,
} from '@city-link/protocol';
import {
  addRoadSegment,
  allocateObjectId,
  type BalanceConfig,
  type CityChannelAvailability,
  type CitySimState,
  computeBuildingDailySupply,
  detectCityChannels,
  getBuildingMissingChannel,
  getBuildingVarietyName,
  getCategoryPollutionLevel,
  getSatisfactionTier,
  hasActiveAgriTechPark,
  hasActiveRewardBuilding,
  isFlatTile,
  isMallCategory,
  isSaddleTile,
  isValidBuildingCategory,
  isWaterAt,
  type MissingChannelKind,
  type PollutionLevel,
  rebuildRoadGridAndGraph,
  recomputeUtilities,
  type SatisfactionTier,
  SIM_MAP_SIZE,
  type SimTerrainView,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';

/** 面向渲染层与 UI 层（E1/E2/E6/F4）的只读建筑完整快照项。 */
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
  readonly hasNearbyMall: boolean;
  readonly envAvg: number;
  readonly missingChannel: MissingChannelKind;
  readonly sellDestinationText: string;
  readonly pollutionTier: PollutionLevel;
  readonly dailyOutput: number;
}

interface JobAggregateMaps {
  readonly filledByEmployer: Map<number, number>;
  readonly employedByResidential: Map<number, number>;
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

function resolveSellDestinationText(b: SyncBuilding, solidStars: number): string {
  if (b.type === 'residential') return '';
  if (isMallCategory(b.category)) return '服务本城居民';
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
  anchorX: number,
  anchorY: number,
): { hasWater: boolean; hasPower: boolean; hasNearbyMall: boolean } {
  const anchorIdx = tileIndexOf(anchorX, anchorY, SIM_MAP_SIZE);
  return {
    hasWater: (state.waterMask[anchorIdx] ?? 0) !== 0,
    hasPower: (state.powerMask[anchorIdx] ?? 0) !== 0,
    hasNearbyMall: (state.nearbyMallMask[anchorIdx] ?? 0) !== 0,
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
  const masks = readBuildingMaskFlags(state, b.anchorX, b.anchorY);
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
    sellDestinationText: resolveSellDestinationText(b, solidStars),
    pollutionTier,
    dailyOutput: computeBuildingDailySupply(b, filledJobs, ctx.hasAgriTechPark, ctx.config),
  };
}

/** 按建筑 ID 升序构建面向渲染层与 E1/E2/E6/F4 的完整只读建筑快照列表。 */
export function buildDetailedBuildingItems(
  state: CitySimState,
  config: BalanceConfig,
): ReadonlyBuildingRenderItem[] {
  if (state.buildings.size === 0) return [];
  const ctx = {
    jobs: aggregateJobAssignments(state),
    hasAgriTechPark: hasActiveAgriTechPark(Array.from(state.facilities.values())),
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

/** 判断城市是否存在生效中的职业技术学院奖励建筑。 */
export function hasActiveVocationalCollege(state: CitySimState): boolean {
  return hasActiveRewardBuilding(Array.from(state.facilities.values()), 'vocational_college');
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
): SyncBuilding[] {
  if (buildings.length === 0) return [];
  let workersByEdu: Map<number, [number, number, number, number]> | null = null;
  let hasVocational: boolean | null = null;
  return buildings.map((b) => {
    if (b.type === 'residential') {
      return { ...b, residentsByEdu: [...b.residentsByEdu], jobsByStars: [0, 0, 0, 0] };
    }
    workersByEdu ??= buildEmployerWorkersByEduMap(state);
    hasVocational ??= hasActiveVocationalCollege(state);
    const jobs = projectEmployedJobsByStars(b, workersByEdu, hasVocational);
    return { ...b, residentsByEdu: [...b.residentsByEdu], jobsByStars: jobs };
  });
}

/** 从本城市场快照构造协议 v6 同步摘要（携带 `exportSupply` 与 7 类 `unmetDemand`）。 */
export function buildSyncSummaryReportFromState(state: CitySimState): SyncSummaryReport {
  const { exportSupply, unmetDemand } = state.localMarketSnapshot;
  const exportCopy: Record<string, number> = {};
  for (const [k, v] of Object.entries(exportSupply)) {
    if (v > 0) exportCopy[k] = v;
  }
  const unmetCopy: Record<string, number> = {};
  for (const [k, v] of Object.entries(unmetDemand)) {
    if (v >= 0) unmetCopy[k] = v;
  }
  return {
    unmetDemand: unmetCopy,
    exportSupply: exportCopy,
    throughRouteCongestion: [],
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

function isFlatDryBlock(
  terrain: SimTerrainView,
  x0: number,
  y0: number,
  w: number,
  h: number,
): boolean {
  if (x0 < 2 || y0 < 2 || x0 + w >= terrain.size - 2 || y0 + h >= terrain.size - 2) {
    return false;
  }
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      const tx = x0 + dx;
      const ty = y0 + dy;
      const idx = tileIndexOf(tx, ty, terrain.size);
      if (
        isWaterAt(terrain, idx) ||
        isSaddleTile(terrain, tx, ty) ||
        !isFlatTile(terrain, tx, ty)
      ) {
        return false;
      }
    }
  }
  return true;
}

function scanStarterRing(
  terrain: SimTerrainView,
  center: number,
  radius: number,
): { x: number; y: number } | null {
  for (let dy = -radius; dy <= radius; dy += 4) {
    for (let dx = -radius; dx <= radius; dx += 4) {
      if (Math.abs(dx) !== radius && Math.abs(dy) !== radius) continue;
      const x0 = center + dx - 3;
      const y0 = center + dy - 2;
      if (isFlatDryBlock(terrain, x0, y0, 6, 4)) {
        return { x: x0, y: y0 };
      }
    }
  }
  return null;
}

function findDemoStarterSite(terrain: SimTerrainView): { x: number; y: number } | null {
  const center = Math.floor(terrain.size / 2);
  for (let radius = 0; radius <= 100; radius += 4) {
    const found = scanStarterRing(terrain, center, radius);
    if (found) return found;
  }
  return null;
}

function hasAnyUtilityPlant(state: CitySimState): boolean {
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'utility_plant') return true;
  }
  return false;
}

/**
 * 临时演示预置（待 `#32` 水电厂建造工具上线后移除）：
 * 仅在本地内存演示模式且城市尚无任何水电厂、道路与建筑时，
 * 预置一段 6 格起手两车道 + 紧贴该路的一级水厂与一级火电厂，
 * 全程走标准 `state.facilities` / 道路数据结构，不绕过任何 `libs/sim` 水电门控规则。
 */
export function installDemoStarterUtilities(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): number[] | null {
  if (hasAnyUtilityPlant(state) || state.roads.count > 0 || state.buildings.size > 0) {
    return null;
  }
  const site = findDemoStarterSite(terrain);
  if (!site) return null;

  const roadTiles: number[] = [];
  const roadY = site.y + 2;
  for (let i = 0; i < 6; i += 1) {
    roadTiles.push(tileIndexOf(site.x + i, roadY, SIM_MAP_SIZE));
  }
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: roadTiles,
    status: 'active',
  });

  const waterId = allocateObjectId(state);
  upsertFacility(state, {
    id: waterId,
    kind: 'utility_plant',
    subtype: 'water_plant',
    level: 1,
    anchorX: site.x,
    anchorY: site.y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });

  const powerId = allocateObjectId(state);
  upsertFacility(state, {
    id: powerId,
    kind: 'utility_plant',
    subtype: 'thermal_power_plant',
    level: 1,
    anchorX: site.x + 3,
    anchorY: site.y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });

  rebuildRoadGridAndGraph(state, config);
  recomputeUtilities(state, config);

  const dirtyTiles = [...roadTiles];
  for (let dy = 0; dy < 2; dy += 1) {
    for (let dx = 0; dx < 2; dx += 1) {
      dirtyTiles.push(tileIndexOf(site.x + dx, site.y + dy, SIM_MAP_SIZE));
      dirtyTiles.push(tileIndexOf(site.x + 3 + dx, site.y + dy, SIM_MAP_SIZE));
    }
  }
  return dirtyTiles;
}
