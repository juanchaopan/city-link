import {
  type BalanceConfig,
  type BrushZoneType,
  type CitySimState,
  findConstructionByObjectId,
  getFacilitySpec,
  REWARD_BUILDINGS_V1,
  type RewardBuildingConfig,
  type RewardTerrainCondition,
  type UtilityPlantKey,
} from '@city-link/sim';
import type { Climate } from '@city-link/terrain/codec';

/** 地图数据视图模式（F0 / F2 / F3 / F4 / F5 / F6）。 */
export type DataViewMode =
  'none' | 'service' | 'utilities' | 'population' | 'satisfaction' | 'environment';

/** F2 公共服务视图子分项（警察 / 消防 / 医院 / 学校 / 垃圾）。 */
export type ServiceViewSubMode = 'police' | 'fire' | 'hospital' | 'school' | 'waste';

/** 当前激活的数据视图状态。 */
export interface ActiveDataViewState {
  readonly mode: DataViewMode;
  readonly serviceSubMode: ServiceViewSubMode;
}

/** 建造托盘 8 个主分类（对齐 D1 / D2 效果图；推土机单独放最右，匝道和立交不进托盘）。 */
export type BuildCategoryId =
  'roads' | 'zones' | 'services' | 'utilities' | 'transit' | 'hubs' | 'parks' | 'rewards';

/** 分区画刷激活工具联合类型。 */
export type ZoneBuildTool =
  'zone_residential' | 'zone_commercial' | 'zone_industrial' | 'zone_agriculture';

/** 公共服务定点放置工具联合类型。 */
export type PublicServiceBuildTool =
  'police_station' | 'fire_station' | 'hospital' | 'elementary_school' | 'middle_school';

/** 水电燃气厂定点放置工具联合类型（6 类 × 3 级）。 */
export type UtilityPlantBuildTool =
  | 'water_plant'
  | 'water_plant_2'
  | 'water_plant_3'
  | 'groundwater_plant'
  | 'groundwater_plant_2'
  | 'groundwater_plant_3'
  | 'thermal_power_plant'
  | 'thermal_power_plant_2'
  | 'thermal_power_plant_3'
  | 'wind_power_plant'
  | 'wind_power_plant_2'
  | 'wind_power_plant_3'
  | 'solar_power_plant'
  | 'solar_power_plant_2'
  | 'solar_power_plant_3'
  | 'gas_plant'
  | 'gas_plant_2'
  | 'gas_plant_3';

/** 公园与垃圾用地矩形刷子工具。 */
export type FacilityBrushBuildTool = 'park' | 'waste_land';

/** 奖励建筑定点放置工具（格式 `reward:<id>`）。 */
export type RewardBuildTool = `reward:${string}`;

/** 定点放置类设施工具联合类型（公共服务、水电燃气厂、奖励建筑）。 */
export type FacilityPlaceBuildTool =
  PublicServiceBuildTool | UtilityPlantBuildTool | RewardBuildTool;

/** 可直接进入建造/拆除模式的激活工具。 */
export type ActiveBuildTool =
  | 'two_lane'
  | 'four_lane'
  | 'highway'
  | ZoneBuildTool
  | PublicServiceBuildTool
  | UtilityPlantBuildTool
  | FacilityBrushBuildTool
  | RewardBuildTool
  | 'clear_forest'
  | 'demolish';

/** 奖励建筑卡片状态（对齐 D2 / D2b）。 */
export type RewardCardStatus = 'available' | 'constructing' | 'built' | 'locked';

/** 定点设施工具解析出的规格目标。 */
export interface FacilityPlaceToolSpec {
  readonly kind: 'public_service' | 'utility_plant' | 'reward_building';
  readonly subtype: string;
  readonly level: number;
}

/** 建造托盘分类元数据。 */
export interface BuildCategoryMeta {
  readonly id: BuildCategoryId;
  readonly label: string;
  readonly hasNew: boolean;
}

/** 建造托盘单张卡片元数据（含价格、日维护费、占地、覆盖半径、解锁、视图联动与奖励建筑状态）。 */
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
  readonly coverageRadius?: number;
  readonly facilityLevel?: number;
  readonly autoDataView?: DataViewMode;
  readonly autoServiceSubMode?: ServiceViewSubMode;
}

interface StaticCatalogDef {
  readonly id: string;
  readonly category: Exclude<BuildCategoryId, 'rewards'>;
  readonly name: string;
  readonly unlockLevel: number;
  readonly unitLabel: '格' | '座';
  readonly activeTool?: ActiveBuildTool;
  readonly implemented: boolean;
  readonly facilityLevel?: number;
  readonly autoDataView?: DataViewMode;
  readonly autoServiceSubMode?: ServiceViewSubMode;
  readonly resolveMeta: (config: BalanceConfig) => {
    readonly buildCost: number;
    readonly dailyMaintenance: number;
    readonly footprint?: { readonly width: number; readonly depth: number };
    readonly coverageRadius?: number;
  };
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

const PUBLIC_SERVICE_TOOL_MAP: Readonly<
  Record<
    PublicServiceBuildTool,
    {
      readonly subtype: string;
      readonly name: string;
      readonly unlockLevel: number;
      readonly serviceSubMode: ServiceViewSubMode;
    }
  >
> = {
  police_station: {
    subtype: 'policeStation',
    name: '派出所',
    unlockLevel: 2,
    serviceSubMode: 'police',
  },
  fire_station: {
    subtype: 'fireStation',
    name: '消防站',
    unlockLevel: 3,
    serviceSubMode: 'fire',
  },
  hospital: {
    subtype: 'hospital',
    name: '医院',
    unlockLevel: 4,
    serviceSubMode: 'hospital',
  },
  elementary_school: {
    subtype: 'elementarySchool',
    name: '小学',
    unlockLevel: 2,
    serviceSubMode: 'school',
  },
  middle_school: {
    subtype: 'middleSchool',
    name: '中学',
    unlockLevel: 3,
    serviceSubMode: 'school',
  },
};

const UTILITY_ROMAN_NUMERALS = ['I', 'II', 'III'] as const;

interface UtilityPlantSeriesDef {
  readonly baseId: string;
  readonly subtype: UtilityPlantKey;
  readonly name: string;
  readonly unlockLevels: readonly [number, number, number];
}

const UTILITY_PLANT_SERIES: readonly UtilityPlantSeriesDef[] = [
  { baseId: 'water_plant', subtype: 'waterPlant', name: '水厂', unlockLevels: [1, 5, 6] },
  {
    baseId: 'groundwater_plant',
    subtype: 'groundwaterPlant',
    name: '地下水厂',
    unlockLevels: [1, 5, 6],
  },
  {
    baseId: 'thermal_power_plant',
    subtype: 'thermalPowerPlant',
    name: '火电厂',
    unlockLevels: [1, 5, 6],
  },
  {
    baseId: 'wind_power_plant',
    subtype: 'windPowerPlant',
    name: '风电场',
    unlockLevels: [5, 5, 6],
  },
  {
    baseId: 'solar_power_plant',
    subtype: 'solarPowerPlant',
    name: '太阳能电站',
    unlockLevels: [5, 5, 6],
  },
  { baseId: 'gas_plant', subtype: 'gasPlant', name: '燃气厂', unlockLevels: [4, 5, 6] },
];

const UTILITY_TOOL_MAP = new Map<
  UtilityPlantBuildTool,
  { readonly subtype: UtilityPlantKey; readonly level: 1 | 2 | 3; readonly displayName: string }
>();

function buildUtilityCatalogDefs(): StaticCatalogDef[] {
  const defs: StaticCatalogDef[] = [];
  for (const series of UTILITY_PLANT_SERIES) {
    for (let idx = 0; idx < 3; idx += 1) {
      const level = (idx + 1) as 1 | 2 | 3;
      const toolId = (
        level === 1 ? series.baseId : `${series.baseId}_${String(level)}`
      ) as UtilityPlantBuildTool;
      const roman = UTILITY_ROMAN_NUMERALS[idx] ?? 'I';
      const displayName = `${series.name} ${roman}`;
      UTILITY_TOOL_MAP.set(toolId, { subtype: series.subtype, level, displayName });
      defs.push({
        id: toolId,
        category: 'utilities',
        name: displayName,
        unlockLevel: series.unlockLevels[idx] ?? 1,
        unitLabel: '座',
        activeTool: toolId,
        implemented: true,
        facilityLevel: level,
        autoDataView: 'utilities',
        resolveMeta: (c) => {
          const spec = getFacilitySpec('utility_plant', series.subtype, level, c);
          return {
            buildCost: spec?.buildCost ?? 0,
            dailyMaintenance: spec?.dailyMaintenance ?? 0,
            ...(spec?.footprint ? { footprint: spec.footprint } : {}),
          };
        },
      });
    }
  }
  return defs;
}

function buildPublicServiceCatalogDefs(): StaticCatalogDef[] {
  const orderedTools: readonly PublicServiceBuildTool[] = [
    'police_station',
    'fire_station',
    'hospital',
    'elementary_school',
    'middle_school',
  ];
  return orderedTools.map((tool) => {
    const meta = PUBLIC_SERVICE_TOOL_MAP[tool];
    return {
      id: tool,
      category: 'services',
      name: meta.name,
      unlockLevel: meta.unlockLevel,
      unitLabel: '座',
      activeTool: tool,
      implemented: true,
      facilityLevel: 1,
      autoDataView: 'service',
      autoServiceSubMode: meta.serviceSubMode,
      resolveMeta: (c) => {
        const spec = getFacilitySpec('public_service', meta.subtype, 1, c);
        return {
          buildCost: spec?.buildCost ?? 0,
          dailyMaintenance: spec?.dailyMaintenance ?? 0,
          ...(spec?.footprint ? { footprint: spec.footprint } : {}),
          ...(spec?.coverageRadius !== undefined ? { coverageRadius: spec.coverageRadius } : {}),
        };
      },
    };
  });
}

const ROAD_AND_ZONE_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  {
    id: 'two_lane',
    category: 'roads',
    name: '两车道',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'two_lane',
    implemented: true,
    resolveMeta: (c) => c.money.transportInfra.twoLaneRoad,
  },
  {
    id: 'four_lane',
    category: 'roads',
    name: '四车道',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'four_lane',
    implemented: true,
    resolveMeta: (c) => c.money.transportInfra.fourLaneRoad,
  },
  {
    id: 'highway',
    category: 'roads',
    name: '高速公路',
    unlockLevel: 7,
    unitLabel: '格',
    activeTool: 'highway',
    implemented: true,
    resolveMeta: (c) => c.money.transportInfra.highwayGround,
  },
  {
    id: 'rail_track',
    category: 'roads',
    name: '铁路线',
    unlockLevel: 3,
    unitLabel: '格',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.railTrack,
  },
  {
    id: 'rail_freight_station',
    category: 'roads',
    name: '货运站',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.railFreightStation,
  },
  {
    id: 'rail_passenger_station',
    category: 'roads',
    name: '客运站',
    unlockLevel: 3,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.railPassengerStation,
  },
  {
    id: 'zone_residential',
    category: 'zones',
    name: '住宅区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_residential',
    implemented: true,
    resolveMeta: (c) => ({
      buildCost: c.money.zoning.residentialBuildCost.low,
      dailyMaintenance: 0,
    }),
  },
  {
    id: 'zone_commercial',
    category: 'zones',
    name: '商业区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_commercial',
    implemented: true,
    resolveMeta: (c) => ({
      buildCost: c.money.zoning.commercialBuildCost.low,
      dailyMaintenance: 0,
    }),
  },
  {
    id: 'zone_industrial',
    category: 'zones',
    name: '工业区',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'zone_industrial',
    implemented: true,
    resolveMeta: (c) => ({
      buildCost: c.money.zoning.industrialBuildCost.low,
      dailyMaintenance: 0,
    }),
  },
  {
    id: 'zone_agriculture',
    category: 'zones',
    name: '农田',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'zone_agriculture',
    implemented: true,
    resolveMeta: (c) => ({ buildCost: c.money.zoning.agricultureBuildCost, dailyMaintenance: 0 }),
  },
];

const TRANSIT_HUB_PARK_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  {
    id: 'bus_stop',
    category: 'transit',
    name: '公交站',
    unlockLevel: 4,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.busStop,
  },
  {
    id: 'bus_line',
    category: 'transit',
    name: '公交线',
    unlockLevel: 4,
    unitLabel: '格',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.busLine,
  },
  {
    id: 'metro_station',
    category: 'transit',
    name: '地铁站',
    unlockLevel: 6,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.metroStation,
  },
  {
    id: 'metro_line',
    category: 'transit',
    name: '地铁线',
    unlockLevel: 6,
    unitLabel: '格',
    implemented: false,
    resolveMeta: (c) => c.money.transportInfra.metroLine,
  },
  {
    id: 'river_port',
    category: 'hubs',
    name: '内河码头',
    unlockLevel: 2,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.hubs.riverPort,
  },
  {
    id: 'domestic_airport',
    category: 'hubs',
    name: '国内机场',
    unlockLevel: 8,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.hubs.domesticAirport,
  },
  {
    id: 'international_airport',
    category: 'hubs',
    name: '国际机场',
    unlockLevel: 9,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.hubs.internationalAirport,
  },
  {
    id: 'international_port',
    category: 'hubs',
    name: '国际港',
    unlockLevel: 10,
    unitLabel: '座',
    implemented: false,
    resolveMeta: (c) => c.money.hubs.internationalPort,
  },
  {
    id: 'park',
    category: 'parks',
    name: '公园',
    unlockLevel: 4,
    unitLabel: '格',
    activeTool: 'park',
    implemented: true,
    autoDataView: 'environment',
    resolveMeta: (c) => c.money.zoning.park,
  },
  {
    id: 'waste_land',
    category: 'parks',
    name: '垃圾处理用地',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'waste_land',
    implemented: true,
    autoDataView: 'service',
    autoServiceSubMode: 'waste',
    resolveMeta: (c) => c.money.zoning.wasteLand,
  },
  {
    id: 'clear_forest',
    category: 'parks',
    name: '清森林',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'clear_forest',
    implemented: true,
    resolveMeta: (c) => ({ buildCost: c.money.clearForestPerTile, dailyMaintenance: 0 }),
  },
];

const STATIC_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  ...ROAD_AND_ZONE_CATALOG_DEFS,
  ...buildPublicServiceCatalogDefs(),
  ...buildUtilityCatalogDefs(),
  ...TRANSIT_HUB_PARK_CATALOG_DEFS,
];

const REWARD_AUTO_VIEW_MAP: Readonly<Record<string, DataViewMode>> = {
  eco_center: 'environment',
  central_park: 'environment',
  botanical_garden: 'environment',
  wetland_park: 'environment',
  stadium: 'satisfaction',
  zoo: 'satisfaction',
  cultural_center: 'satisfaction',
};

const REWARD_NAME_MAP = new Map<string, string>(REWARD_BUILDINGS_V1.map((r) => [r.id, r.name]));

function resolveRewardStatus(
  state: CitySimState,
  reward: RewardBuildingConfig,
  simNowMs: number,
): { status: RewardCardStatus; progress?: number } {
  if (state.level < reward.unlockLevel) return { status: 'locked' };

  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'reward_building' || fac.subtype !== reward.id) continue;
    if (fac.status === 'constructing') {
      const c = findConstructionByObjectId(state, fac.id);
      const total = c ? Math.max(1, c.finishAt - c.startedAt) : 1;
      const elapsed = c ? Math.max(0, simNowMs - c.startedAt) : 0;
      return { status: 'constructing', progress: Math.min(1, elapsed / total) };
    }
    return { status: 'built' };
  }
  return { status: 'available' };
}

function buildStaticItem(
  def: StaticCatalogDef,
  state: CitySimState,
  config: BalanceConfig,
): BuildCatalogItem {
  const meta = def.resolveMeta(config);
  const unlocked = state.level >= def.unlockLevel;
  const isNew = unlocked && !state.seenNewTags.has(def.id);
  return {
    id: def.id,
    category: def.category,
    name: def.name,
    unlockLevel: def.unlockLevel,
    buildCost: meta.buildCost,
    dailyMaintenance: meta.dailyMaintenance,
    unitLabel: def.unitLabel,
    ...(def.activeTool ? { activeTool: def.activeTool } : {}),
    implemented: def.implemented,
    unlocked,
    isNew,
    newTag: def.id,
    ...(meta.footprint ? { footprint: meta.footprint } : {}),
    ...(meta.coverageRadius !== undefined ? { coverageRadius: meta.coverageRadius } : {}),
    ...(def.facilityLevel !== undefined ? { facilityLevel: def.facilityLevel } : {}),
    ...(def.autoDataView ? { autoDataView: def.autoDataView } : {}),
    ...(def.autoServiceSubMode ? { autoServiceSubMode: def.autoServiceSubMode } : {}),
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
  const autoView = REWARD_AUTO_VIEW_MAP[reward.id];
  return {
    id: reward.id,
    category: 'rewards',
    name: reward.name,
    unlockLevel: reward.unlockLevel,
    buildCost: config.money.rewardPriceTiers[reward.priceTier],
    dailyMaintenance: reward.dailyMaintenance,
    unitLabel: '座',
    activeTool: `reward:${reward.id}`,
    implemented: true,
    unlocked,
    isNew: unlocked && !state.seenNewTags.has(reward.id),
    newTag: reward.id,
    rewardStatus: statusInfo.status,
    ...(statusInfo.progress !== undefined ? { constructionProgress: statusInfo.progress } : {}),
    terrainCondition: reward.terrainCondition,
    footprint: reward.footprint,
    ...(autoView ? { autoDataView: autoView } : {}),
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

/** 判断工具是否为公园或垃圾用地矩形刷子。 */
export function isFacilityBrushTool(tool: ActiveBuildTool | null): tool is FacilityBrushBuildTool {
  return tool === 'park' || tool === 'waste_land';
}

/** 将公园/垃圾刷子工具映射为 `libs/sim` 设施类型。 */
export function toolToFacilityBrushKind(tool: FacilityBrushBuildTool): 'park' | 'waste_site' {
  return tool === 'park' ? 'park' : 'waste_site';
}

/** 判断工具是否为公共服务、水电燃气厂或奖励建筑定点放置工具。 */
export function isFacilityPlaceTool(tool: ActiveBuildTool | null): tool is FacilityPlaceBuildTool {
  return resolveFacilityPlaceToolSpec(tool) !== null;
}

/** 将定点设施工具解析为 `libs/sim` 放置参数 `(kind, subtype, level)`。 */
export function resolveFacilityPlaceToolSpec(
  tool: ActiveBuildTool | null,
): FacilityPlaceToolSpec | null {
  if (!tool) return null;
  if (tool in PUBLIC_SERVICE_TOOL_MAP) {
    const meta = PUBLIC_SERVICE_TOOL_MAP[tool as PublicServiceBuildTool];
    return { kind: 'public_service', subtype: meta.subtype, level: 1 };
  }
  const utility = UTILITY_TOOL_MAP.get(tool as UtilityPlantBuildTool);
  if (utility) {
    return { kind: 'utility_plant', subtype: utility.subtype, level: utility.level };
  }
  if (tool.startsWith('reward:')) {
    const rewardId = tool.slice('reward:'.length);
    if (rewardId.length > 0) {
      return { kind: 'reward_building', subtype: rewardId, level: 1 };
    }
  }
  return null;
}

/** 获取指定建造工具对应的自动联动数据视图（无联动返回 `null`）。 */
export function getAutoViewForBuildTool(
  tool: ActiveBuildTool | null,
): { readonly mode: DataViewMode; readonly serviceSubMode?: ServiceViewSubMode } | null {
  if (!tool) return null;
  if (tool in PUBLIC_SERVICE_TOOL_MAP) {
    const meta = PUBLIC_SERVICE_TOOL_MAP[tool as PublicServiceBuildTool];
    return { mode: 'service', serviceSubMode: meta.serviceSubMode };
  }
  if (UTILITY_TOOL_MAP.has(tool as UtilityPlantBuildTool)) {
    return { mode: 'utilities' };
  }
  if (tool === 'park') return { mode: 'environment' };
  if (tool === 'waste_land') return { mode: 'service', serviceSubMode: 'waste' };
  if (tool.startsWith('reward:')) {
    const view = REWARD_AUTO_VIEW_MAP[tool.slice('reward:'.length)];
    return view ? { mode: view } : null;
  }
  return null;
}

/** 将建造工具转换为 `seenNewTags` 存储键（奖励建筑去掉 `reward:` 前缀）。 */
export function toolToNewTag(tool: ActiveBuildTool): string {
  return tool.startsWith('reward:') ? tool.slice('reward:'.length) : tool;
}

const STATIC_TOOL_LABELS: Readonly<Record<string, string>> = {
  two_lane: '两车道',
  four_lane: '四车道',
  highway: '高速公路',
  zone_residential: '住宅区',
  zone_commercial: '商业区',
  zone_industrial: '工业区',
  zone_agriculture: '农田',
  park: '公园',
  waste_land: '垃圾处理用地',
  clear_forest: '清森林',
  demolish: '拆除',
};

/** 获取单个激活工具的中文显示名（顶部建造模式工具名胶囊用）。 */
export function getBuildToolDisplayName(tool: ActiveBuildTool, highwayElevated = false): string {
  if (tool === 'highway' && highwayElevated) return '高架高速';
  if (tool in PUBLIC_SERVICE_TOOL_MAP) {
    return PUBLIC_SERVICE_TOOL_MAP[tool as PublicServiceBuildTool].name;
  }
  const utility = UTILITY_TOOL_MAP.get(tool as UtilityPlantBuildTool);
  if (utility) return utility.displayName;
  if (tool.startsWith('reward:')) {
    const rewardId = tool.slice('reward:'.length);
    return REWARD_NAME_MAP.get(rewardId) ?? rewardId;
  }
  return STATIC_TOOL_LABELS[tool] ?? tool;
}
