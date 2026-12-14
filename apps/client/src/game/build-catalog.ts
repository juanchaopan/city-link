import {
  type BalanceConfig,
  type BrushZoneType,
  type CitySimState,
  findConstructionByObjectId,
  type RewardBuildingConfig,
  type RewardTerrainCondition,
} from '@city-link/sim';
import type { Climate } from '@city-link/terrain/codec';

/** 建造托盘 8 个主分类（对齐 D1 / D2 效果图；推土机单独放最右，匝道和立交不进托盘）。 */
export type BuildCategoryId =
  'roads' | 'zones' | 'services' | 'utilities' | 'transit' | 'hubs' | 'parks' | 'rewards';

/** 分区画刷激活工具联合类型。 */
export type ZoneBuildTool =
  'zone_residential' | 'zone_commercial' | 'zone_industrial' | 'zone_agriculture';

/** 可直接进入建造/拆除模式的激活工具。 */
export type ActiveBuildTool =
  'two_lane' | 'four_lane' | 'highway' | ZoneBuildTool | 'clear_forest' | 'demolish';

/** 奖励建筑卡片状态（对齐 D2 / D2b）。 */
export type RewardCardStatus = 'available' | 'constructing' | 'built' | 'locked';

/** 建造托盘分类元数据。 */
export interface BuildCategoryMeta {
  readonly id: BuildCategoryId;
  readonly label: string;
  readonly hasNew: boolean;
}

/** 建造托盘单张卡片元数据（含价格、日维护费、解锁、新标签与奖励建筑状态）。 */
export interface BuildCatalogItem {
  readonly id: string;
  readonly category: BuildCategoryId;
  readonly name: string;
  readonly unlockLevel: number;
  readonly buildCost: number;
  readonly dailyMaintenance: number;
  readonly unitLabel: '格' | '座';
  readonly activeTool?: ActiveBuildTool;
  readonly implemented: boolean;
  readonly unlocked: boolean;
  readonly isNew: boolean;
  readonly newTag: string;
  readonly rewardStatus?: RewardCardStatus;
  readonly constructionProgress?: number;
  readonly terrainCondition?: RewardTerrainCondition;
  readonly footprint?: { readonly width: number; readonly depth: number };
}

interface StaticCatalogDef {
  readonly id: string;
  readonly category: Exclude<BuildCategoryId, 'rewards'>;
  readonly name: string;
  readonly unlockLevel: number;
  readonly unitLabel: '格' | '座';
  readonly activeTool?: ActiveBuildTool;
  readonly implemented: boolean;
  readonly costOf: (config: BalanceConfig) => { buildCost: number; dailyMaintenance: number };
}

/** 8 个托盘分类固定展示顺序与名称。 */
export const BUILD_CATEGORIES: readonly { readonly id: BuildCategoryId; readonly label: string }[] =
  [
    { id: 'roads', label: '道路和铁路' },
    { id: 'zones', label: '分区' },
    { id: 'services', label: '公共服务' },
    { id: 'utilities', label: '水电燃气' },
    { id: 'transit', label: '公交地铁' },
    { id: 'hubs', label: '港口机场' },
    { id: 'parks', label: '公园和垃圾' },
    { id: 'rewards', label: '奖励建筑' },
  ];

const STATIC_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  // 道路和铁路（匝道/立交自动弹出，不进托盘）
  {
    id: 'two_lane',
    category: 'roads',
    name: '两车道',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'two_lane',
    implemented: true,
    costOf: (c) => c.money.transportInfra.twoLaneRoad,
  },
  {
    id: 'four_lane',
    category: 'roads',
    name: '四车道',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'four_lane',
    implemented: true,
    costOf: (c) => c.money.transportInfra.fourLaneRoad,
  },
  {
    id: 'highway',
    category: 'roads',
    name: '高速公路',
    unlockLevel: 7,
    unitLabel: '格',
    activeTool: 'highway',
    implemented: true,
    costOf: (c) => c.money.transportInfra.highwayGround,
  },
  {
    id: 'rail_track',
    category: 'roads',
    name: '铁路线',
    unlockLevel: 3,
    unitLabel: '格',
    implemented: false,
    costOf: (c) => c.money.transportInfra.railTrack,
  },
  {
    id: 'rail_freight_station',
    category: 'roads',
    name: '货运站',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.transportInfra.railFreightStation,
  },
  {
    id: 'rail_passenger_station',
    category: 'roads',
    name: '客运站',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.transportInfra.railPassengerStation,
  },
  // 分区
  {
    id: 'zone_residential',
    category: 'zones',
    name: '住宅区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_residential',
    implemented: true,
    costOf: (c) => ({ buildCost: c.money.zoning.residentialBuildCost.low, dailyMaintenance: 0 }),
  },
  {
    id: 'zone_commercial',
    category: 'zones',
    name: '商业区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_commercial',
    implemented: true,
    costOf: (c) => ({ buildCost: c.money.zoning.commercialBuildCost.low, dailyMaintenance: 0 }),
  },
  {
    id: 'zone_industrial',
    category: 'zones',
    name: '工业区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_industrial',
    implemented: true,
    costOf: (c) => ({ buildCost: c.money.zoning.industrialBuildCost.low, dailyMaintenance: 0 }),
  },
  {
    id: 'zone_agriculture',
    category: 'zones',
    name: '农田',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'zone_agriculture',
    implemented: true,
    costOf: (c) => ({ buildCost: c.money.zoning.agricultureBuildCost, dailyMaintenance: 0 }),
  },
  // 公共服务
  {
    id: 'police_station',
    category: 'services',
    name: '派出所',
    unlockLevel: 2,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => ({
      buildCost: c.money.publicServices.policeStation.buildCost,
      dailyMaintenance: c.money.publicServices.policeStation.fixedDailyMaintenance,
    }),
  },
  {
    id: 'fire_station',
    category: 'services',
    name: '消防站',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => ({
      buildCost: c.money.publicServices.fireStation.buildCost,
      dailyMaintenance: c.money.publicServices.fireStation.fixedDailyMaintenance,
    }),
  },
  {
    id: 'elementary_school',
    category: 'services',
    name: '小学',
    unlockLevel: 2,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => ({
      buildCost: c.money.publicServices.elementarySchool.buildCost,
      dailyMaintenance: c.money.publicServices.elementarySchool.fixedDailyMaintenance,
    }),
  },
  {
    id: 'hospital',
    category: 'services',
    name: '医院',
    unlockLevel: 4,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => ({
      buildCost: c.money.publicServices.hospital.buildCost,
      dailyMaintenance: c.money.publicServices.hospital.fixedDailyMaintenance,
    }),
  },
  {
    id: 'middle_school',
    category: 'services',
    name: '中学',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => ({
      buildCost: c.money.publicServices.middleSchool.buildCost,
      dailyMaintenance: c.money.publicServices.middleSchool.fixedDailyMaintenance,
    }),
  },
  // 水电燃气
  {
    id: 'water_plant',
    category: 'utilities',
    name: '水厂',
    unlockLevel: 1,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.waterPlant[0],
  },
  {
    id: 'thermal_power_plant',
    category: 'utilities',
    name: '火电厂',
    unlockLevel: 1,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.thermalPowerPlant[0],
  },
  {
    id: 'groundwater_plant',
    category: 'utilities',
    name: '地下水厂',
    unlockLevel: 1,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.groundwaterPlant[0],
  },
  {
    id: 'wind_power_plant',
    category: 'utilities',
    name: '风电场',
    unlockLevel: 5,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.windPowerPlant[0],
  },
  {
    id: 'solar_power_plant',
    category: 'utilities',
    name: '太阳能电站',
    unlockLevel: 5,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.solarPowerPlant[0],
  },
  {
    id: 'gas_plant',
    category: 'utilities',
    name: '燃气厂',
    unlockLevel: 4,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.utilities.gasPlant[0],
  },
  // 公交地铁
  {
    id: 'bus_stop',
    category: 'transit',
    name: '公交站',
    unlockLevel: 4,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.transportInfra.busStop,
  },
  {
    id: 'bus_line',
    category: 'transit',
    name: '公交线',
    unlockLevel: 4,
    unitLabel: '格',
    implemented: false,
    costOf: (c) => c.money.transportInfra.busLine,
  },
  {
    id: 'metro_station',
    category: 'transit',
    name: '地铁站',
    unlockLevel: 6,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.transportInfra.metroStation,
  },
  {
    id: 'metro_line',
    category: 'transit',
    name: '地铁线',
    unlockLevel: 6,
    unitLabel: '格',
    implemented: false,
    costOf: (c) => c.money.transportInfra.metroLine,
  },
  // 港口机场
  {
    id: 'river_port',
    category: 'hubs',
    name: '内河码头',
    unlockLevel: 2,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.hubs.riverPort,
  },
  {
    id: 'domestic_airport',
    category: 'hubs',
    name: '国内机场',
    unlockLevel: 8,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.hubs.domesticAirport,
  },
  {
    id: 'international_airport',
    category: 'hubs',
    name: '国际机场',
    unlockLevel: 9,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.hubs.internationalAirport,
  },
  {
    id: 'international_port',
    category: 'hubs',
    name: '国际港',
    unlockLevel: 10,
    unitLabel: '座',
    implemented: false,
    costOf: (c) => c.money.hubs.internationalPort,
  },
  // 公园和垃圾（含清森林）
  {
    id: 'clear_forest',
    category: 'parks',
    name: '清森林',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'clear_forest',
    implemented: true,
    costOf: (c) => ({ buildCost: c.money.clearForestPerTile, dailyMaintenance: 0 }),
  },
  {
    id: 'park',
    category: 'parks',
    name: '公园',
    unlockLevel: 4,
    unitLabel: '格',
    implemented: false,
    costOf: (c) => c.money.zoning.park,
  },
  {
    id: 'waste_land',
    category: 'parks',
    name: '垃圾处理用地',
    unlockLevel: 2,
    unitLabel: '格',
    implemented: false,
    costOf: (c) => c.money.zoning.wasteLand,
  },
];

function resolveRewardStatus(
  state: CitySimState,
  reward: RewardBuildingConfig,
  simNowMs: number,
): { status: RewardCardStatus; progress?: number } {
  if (state.level < reward.unlockLevel) return { status: 'locked' };

  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'reward_building' || fac.subtype !== reward.id) continue;
    if (fac.status === 'constructing' || fac.status === 'upgrading') {
      const c = findConstructionByObjectId(state, fac.id);
      const total = c ? Math.max(1, c.finishAt - c.startedAt) : 1;
      const elapsed = c ? Math.max(0, simNowMs - c.startedAt) : 0;
      return { status: 'constructing', progress: Math.min(1, elapsed / total) };
    }
    if (fac.status !== 'demolishing') {
      return { status: 'built' };
    }
  }
  return { status: 'available' };
}

function buildStaticItem(
  def: StaticCatalogDef,
  state: CitySimState,
  config: BalanceConfig,
): BuildCatalogItem {
  const { buildCost, dailyMaintenance } = def.costOf(config);
  const unlocked = state.level >= def.unlockLevel;
  const isNew = unlocked && !state.seenNewTags.has(def.id);
  return {
    id: def.id,
    category: def.category,
    name: def.name,
    unlockLevel: def.unlockLevel,
    buildCost,
    dailyMaintenance,
    unitLabel: def.unitLabel,
    ...(def.activeTool ? { activeTool: def.activeTool } : {}),
    implemented: def.implemented,
    unlocked,
    isNew,
    newTag: def.id,
  };
}

function buildRewardItem(
  reward: RewardBuildingConfig,
  state: CitySimState,
  config: BalanceConfig,
  simNowMs: number,
): BuildCatalogItem {
  const unlocked = state.level >= reward.unlockLevel;
  const statusInfo = resolveRewardStatus(state, reward, simNowMs);
  return {
    id: reward.id,
    category: 'rewards',
    name: reward.name,
    unlockLevel: reward.unlockLevel,
    buildCost: config.money.rewardPriceTiers[reward.priceTier],
    dailyMaintenance: reward.dailyMaintenance,
    unitLabel: '座',
    implemented: false,
    unlocked,
    isNew: unlocked && !state.seenNewTags.has(reward.id),
    newTag: reward.id,
    rewardStatus: statusInfo.status,
    ...(statusInfo.progress !== undefined ? { constructionProgress: statusInfo.progress } : {}),
    terrainCondition: reward.terrainCondition,
    footprint: reward.footprint,
  };
}

/** 按当前城市等级、气候、已建奖励建筑与 `seenNewTags` 生成建造托盘完整目录。 */
export function buildCatalogSnapshot(
  state: CitySimState,
  climate: Climate,
  config: BalanceConfig,
  simNowMs: number,
): {
  readonly categories: readonly BuildCategoryMeta[];
  readonly items: readonly BuildCatalogItem[];
  readonly itemsByCategory: Readonly<Record<BuildCategoryId, readonly BuildCatalogItem[]>>;
  readonly hasAnyNew: boolean;
} {
  const items: BuildCatalogItem[] = STATIC_CATALOG_DEFS.map((def) =>
    buildStaticItem(def, state, config),
  );
  for (const reward of config.map.rewardBuildings) {
    if (reward.climate !== 'all' && reward.climate !== climate) continue;
    items.push(buildRewardItem(reward, state, config, simNowMs));
  }

  const buckets: Record<BuildCategoryId, BuildCatalogItem[]> = {
    roads: [],
    zones: [],
    services: [],
    utilities: [],
    transit: [],
    hubs: [],
    parks: [],
    rewards: [],
  };
  for (const item of items) {
    buckets[item.category].push(item);
  }

  const categories: BuildCategoryMeta[] = BUILD_CATEGORIES.map((cat) => ({
    id: cat.id,
    label: cat.label,
    hasNew: buckets[cat.id].some((item) => item.isNew),
  }));

  return {
    categories,
    items,
    itemsByCategory: buckets,
    hasAnyNew: categories.some((c) => c.hasNew),
  };
}

/** 判断工具是否为四类分区画刷之一。 */
export function isZoneBuildTool(tool: ActiveBuildTool | null): tool is ZoneBuildTool {
  return (
    tool === 'zone_residential' ||
    tool === 'zone_commercial' ||
    tool === 'zone_industrial' ||
    tool === 'zone_agriculture'
  );
}

/** 将分区激活工具映射为 `libs/sim` 的 `BrushZoneType`。 */
export function toolToBrushZoneType(tool: ZoneBuildTool): BrushZoneType {
  if (tool === 'zone_residential') return 'residential';
  if (tool === 'zone_commercial') return 'commercial';
  if (tool === 'zone_industrial') return 'industrial';
  return 'agricultural';
}

const BUILD_TOOL_LABELS: Readonly<Record<ActiveBuildTool, string>> = {
  two_lane: '两车道',
  four_lane: '四车道',
  highway: '高速公路',
  zone_residential: '住宅区',
  zone_commercial: '商业区',
  zone_industrial: '工业区',
  zone_agriculture: '农田',
  clear_forest: '清森林',
  demolish: '拆除',
};

/** 获取单个激活工具的中文显示名（顶部建造模式工具名胶囊用）。 */
export function getBuildToolDisplayName(tool: ActiveBuildTool, highwayElevated = false): string {
  if (tool === 'highway' && highwayElevated) return '高架高速';
  return BUILD_TOOL_LABELS[tool];
}
