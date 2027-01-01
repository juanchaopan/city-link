import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type BrushZoneType,
  type CitySimState,
  findConstructionByObjectId,
  getFacilitySpec,
  getRoadUnlockLevel,
  getUnlockRequirement,
  listTransitLines,
  RAIL_UNLOCK_LEVEL,
  REWARD_BUILDINGS_V1,
  type RailStationKind,
  type RewardBuildingConfig,
  type RewardTerrainCondition,
  TRANSIT_MODE_RULES,
  type TransitMode,
  type TransportHubKey,
  type UtilityPlantKey,
} from '@city-link/sim';
import type { Climate } from '@city-link/terrain/codec';

/** 托盘“新”标签默认从 3 级解锁条目起启用（2 级中不进仪式的条目如内河码头单独纳入）。 */
export const CATALOG_NEW_TAG_MIN_UNLOCK_LEVEL = 3;

/**
 * 判断建造托盘条目在解锁后是否需要显示“新”角标：
 * - 3 级及以上解锁项一律启用；
 * - 2 级解锁且不在升级仪式展示的条目（如内河码头 `river_port`）也启用，靠托盘“新”角标提示。
 */
export function isEligibleForCatalogNewTag(id: string, unlockLevel: number): boolean {
  if (unlockLevel >= CATALOG_NEW_TAG_MIN_UNLOCK_LEVEL) return true;
  if (unlockLevel !== 2) return false;
  const unlockDef = getUnlockRequirement(id);
  return unlockDef?.unlockLevel === 2 && !unlockDef.showInRitual;
}

/**
 * 判断条目当前是否处于未消退的“新”角标状态（同时兼容规范 ID 与托盘别名写入 `seenNewTags`）。
 */
export function isCatalogNewTagUnseen(
  id: string,
  unlockLevel: number,
  unlocked: boolean,
  seenNewTags: ReadonlySet<string>,
  extraSeenKey?: string,
): boolean {
  if (!unlocked || !isEligibleForCatalogNewTag(id, unlockLevel)) return false;
  if (seenNewTags.has(id)) return false;
  if (extraSeenKey !== undefined && seenNewTags.has(extraSeenKey)) return false;
  const unlockDef = getUnlockRequirement(id);
  return unlockDef === undefined || !seenNewTags.has(unlockDef.id);
}

/** 地图数据视图模式（F0 到 F7，以及 F8 地铁）。 */
export type DataViewMode =
  | 'none'
  | 'traffic'
  | 'service'
  | 'utilities'
  | 'population'
  | 'satisfaction'
  | 'environment'
  | 'freight'
  | 'metro';

/** F2 公共服务视图子分项（警察 / 消防 / 医院 / 学校 / 垃圾）。 */
export type ServiceViewSubMode = 'police' | 'fire' | 'hospital' | 'school' | 'waste';

/** F7 货运视图子分项（全部 / 公路 / 铁路 / 水运 / 航空）。 */
export type FreightViewSubMode = 'all' | 'highway' | 'rail' | 'waterway' | 'air';

/** F7 货运视图解锁等级（与内河码头同在 2 级解锁）。 */
export const FREIGHT_VIEW_UNLOCK_LEVEL = 2;

/** F7 货运视图 5 个分项固定展示顺序。 */
export const FREIGHT_VIEW_SUB_MODES: readonly FreightViewSubMode[] = [
  'all',
  'highway',
  'rail',
  'waterway',
  'air',
];

/** 查询 F7 货运视图各分项的解锁等级（全部 2 级、水运 2 级、铁路 3 级、公路 7 级、航空 8 级）。 */
export function getFreightViewSubModeUnlockLevel(
  subMode: FreightViewSubMode,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (subMode === 'all') return FREIGHT_VIEW_UNLOCK_LEVEL;
  if (subMode === 'waterway') {
    return getFacilitySpec('transport_facility', 'riverPort', 1, config)?.unlockLevel ?? 2;
  }
  if (subMode === 'rail') return RAIL_UNLOCK_LEVEL;
  if (subMode === 'highway') return getRoadUnlockLevel('highway');
  return getFacilitySpec('transport_facility', 'domesticAirport', 1, config)?.unlockLevel ?? 8;
}

/** 判断指定城市等级是否已解锁某个 F7 货运视图分项。 */
export function isFreightViewSubModeUnlocked(
  subMode: FreightViewSubMode,
  cityLevel: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return cityLevel >= getFreightViewSubModeUnlockLevel(subMode, config);
}

/** 当前激活的数据视图状态。 */
export interface ActiveDataViewState {
  readonly mode: DataViewMode;
  readonly serviceSubMode: ServiceViewSubMode;
}

/** 建造托盘 8 个主分类（对齐 D1 / D2 效果图；推土机单独放最右，匝道和立交不进托盘）。 */
export type BuildCategoryId =
  'roads' | 'zones' | 'services' | 'utilities' | 'transit' | 'hubs' | 'parks' | 'rewards';

/** 道路画线工具。 */
export type RoadBuildTool = 'two_lane' | 'four_lane' | 'highway';

/** 沿格子拖出折线的工具：道路、铁路和地铁。 */
export type PathBuildTool = RoadBuildTool | 'rail_track' | 'metro_line';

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

/** 四类交通枢纽定点放置工具联合类型（内河码头、国内机场、国际机场、国际港）。 */
export type TransportHubBuildTool =
  'river_port' | 'domestic_airport' | 'international_airport' | 'international_port';

/** 奖励建筑定点放置工具（格式 `reward:<id>`）。 */
export type RewardBuildTool = `reward:${string}`;

/** 定点放置类设施工具联合类型（公共服务、水电燃气厂、交通枢纽、奖励建筑）。 */
export type FacilityPlaceBuildTool =
  PublicServiceBuildTool | UtilityPlantBuildTool | TransportHubBuildTool | RewardBuildTool;

/** 可直接进入建造/拆除模式的激活工具。 */
export type ActiveBuildTool =
  | PathBuildTool
  | RailStationKind
  | 'bus_line'
  | ZoneBuildTool
  | FacilityPlaceBuildTool
  | FacilityBrushBuildTool
  | 'clear_forest'
  | 'demolish';

/** 奖励建筑卡片状态（对齐 D2 / D2b）。 */
export type RewardCardStatus = 'available' | 'constructing' | 'built' | 'locked';

/** 定点设施工具解析出的规格目标。 */
export interface FacilityPlaceToolSpec {
  readonly kind: 'public_service' | 'utility_plant' | 'transport_facility' | 'reward_building';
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
  /** 线路条数已到上限时是这个上限：卡片变灰，点了提示“最多 N 条”。 */
  readonly reachedLineLimit?: number;
  readonly autoDataView?: DataViewMode;
  readonly autoServiceSubMode?: ServiceViewSubMode;
}

interface CatalogMeta {
  readonly buildCost: number;
  readonly dailyMaintenance: number;
  readonly footprint?: { readonly width: number; readonly depth: number };
  readonly coverageRadius?: number;
}

interface StaticCatalogDef {
  readonly id: string;
  readonly category: Exclude<BuildCategoryId, 'rewards'>;
  readonly name: string;
  readonly unlockLevel: number;
  readonly unitLabel: '格' | '座';
  /** 没有工具的卡片还不能用。 */
  readonly activeTool?: ActiveBuildTool;
  readonly facilityLevel?: number;
  /** 这张卡片造的是哪种线路；用来判断条数上限。 */
  readonly transitMode?: TransitMode;
  /** 仅沿海城市可展示（如国际港）。 */
  readonly coastalOnly?: boolean;
  readonly autoDataView?: DataViewMode;
  readonly autoServiceSubMode?: ServiceViewSubMode;
  readonly resolveMeta: (config: BalanceConfig) => CatalogMeta;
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

interface PublicServiceToolMeta {
  readonly subtype: string;
  readonly name: string;
  readonly unlockLevel: number;
  readonly serviceSubMode: ServiceViewSubMode;
}

const PUBLIC_SERVICE_TOOL_MAP: Readonly<Record<PublicServiceBuildTool, PublicServiceToolMeta>> = {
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

const UTILITY_LEVELS = [
  { level: 1, roman: 'I' },
  { level: 2, roman: 'II' },
  { level: 3, roman: 'III' },
] as const;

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

function resolveFacilityMeta(
  config: BalanceConfig,
  target: Pick<FacilityPlaceToolSpec, 'kind' | 'subtype' | 'level'>,
): CatalogMeta {
  const spec = getFacilitySpec(target.kind, target.subtype, target.level, config);
  return {
    buildCost: spec?.buildCost ?? 0,
    dailyMaintenance: spec?.dailyMaintenance ?? 0,
    ...(spec?.footprint ? { footprint: spec.footprint } : {}),
    ...(spec?.coverageRadius !== undefined ? { coverageRadius: spec.coverageRadius } : {}),
  };
}

function buildUtilityCatalogDefs(): StaticCatalogDef[] {
  return UTILITY_PLANT_SERIES.flatMap((series) =>
    UTILITY_LEVELS.map(({ level, roman }, idx): StaticCatalogDef => {
      const { subtype } = series;
      const toolId = (
        level === 1 ? series.baseId : `${series.baseId}_${String(level)}`
      ) as UtilityPlantBuildTool;
      const displayName = `${series.name} ${roman}`;
      UTILITY_TOOL_MAP.set(toolId, { subtype, level, displayName });
      return {
        id: toolId,
        category: 'utilities',
        name: displayName,
        unlockLevel: series.unlockLevels[idx] ?? 1,
        unitLabel: '座',
        activeTool: toolId,
        facilityLevel: level,
        autoDataView: 'utilities',
        resolveMeta: (c) => resolveFacilityMeta(c, { kind: 'utility_plant', subtype, level }),
      };
    }),
  );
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
    const { subtype, name, unlockLevel, serviceSubMode } = PUBLIC_SERVICE_TOOL_MAP[tool];
    return {
      id: tool,
      category: 'services',
      name,
      unlockLevel,
      unitLabel: '座',
      activeTool: tool,
      facilityLevel: 1,
      autoDataView: 'service',
      autoServiceSubMode: serviceSubMode,
      resolveMeta: (c) => resolveFacilityMeta(c, { kind: 'public_service', subtype, level: 1 }),
    };
  });
}

const ROAD_AND_RAIL_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  {
    id: 'two_lane',
    category: 'roads',
    name: '两车道',
    unlockLevel: 1,
    unitLabel: '格',
    activeTool: 'two_lane',
    resolveMeta: (c) => c.money.transportInfra.twoLaneRoad,
  },
  {
    id: 'four_lane',
    category: 'roads',
    name: '四车道',
    unlockLevel: 2,
    unitLabel: '格',
    activeTool: 'four_lane',
    resolveMeta: (c) => c.money.transportInfra.fourLaneRoad,
  },
  {
    id: 'highway',
    category: 'roads',
    name: '高速公路',
    unlockLevel: 7,
    unitLabel: '格',
    activeTool: 'highway',
    resolveMeta: (c) => c.money.transportInfra.highwayGround,
  },
  {
    id: 'rail_track',
    category: 'roads',
    name: '铁路线',
    unlockLevel: RAIL_UNLOCK_LEVEL,
    unitLabel: '格',
    activeTool: 'rail_track',
    resolveMeta: (c) => c.money.transportInfra.railTrack,
  },
  {
    id: 'rail_freight_station',
    category: 'roads',
    name: '货运站',
    unlockLevel: RAIL_UNLOCK_LEVEL,
    unitLabel: '座',
    activeTool: 'rail_freight_station',
    resolveMeta: (c) => ({
      ...c.money.transportInfra.railFreightStation,
      footprint: c.map.transportFootprints.railFreightStation,
    }),
  },
  {
    id: 'rail_passenger_station',
    category: 'roads',
    name: '客运站',
    unlockLevel: RAIL_UNLOCK_LEVEL,
    unitLabel: '座',
    activeTool: 'rail_passenger_station',
    resolveMeta: (c) => ({
      ...c.money.transportInfra.railPassengerStation,
      footprint: c.map.transportFootprints.railPassengerStation,
    }),
  },
];

function defineZoneCard(
  id: ZoneBuildTool,
  name: string,
  unlockLevel: number,
  readCost: (zoning: BalanceConfig['money']['zoning']) => number,
): StaticCatalogDef {
  return {
    id,
    category: 'zones',
    name,
    unlockLevel,
    unitLabel: '格',
    activeTool: id,
    resolveMeta: (c) => ({ buildCost: readCost(c.money.zoning), dailyMaintenance: 0 }),
  };
}

const ZONE_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  defineZoneCard('zone_residential', '住宅区', 1, (z) => z.residentialBuildCost.low),
  defineZoneCard('zone_commercial', '商业区', 1, (z) => z.commercialBuildCost.low),
  defineZoneCard('zone_industrial', '工业区', 1, (z) => z.industrialBuildCost.low),
  defineZoneCard('zone_agriculture', '农田', 2, (z) => z.agricultureBuildCost),
];

interface TransportHubToolMeta {
  readonly subtype: TransportHubKey;
  readonly level: number;
  readonly coastalOnly?: boolean;
}

const TRANSPORT_HUB_TOOL_MAP: Readonly<Record<TransportHubBuildTool, TransportHubToolMeta>> = {
  river_port: { subtype: 'riverPort', level: 1 },
  domestic_airport: { subtype: 'domesticAirport', level: 1 },
  international_airport: { subtype: 'internationalAirport', level: 2 },
  international_port: { subtype: 'internationalPort', level: 1, coastalOnly: true },
};

const TRANSPORT_HUB_TOOLS_ORDERED: readonly TransportHubBuildTool[] = [
  'river_port',
  'domestic_airport',
  'international_airport',
  'international_port',
];

function buildTransportHubCatalogDefs(): StaticCatalogDef[] {
  return TRANSPORT_HUB_TOOLS_ORDERED.map((tool): StaticCatalogDef => {
    const meta = TRANSPORT_HUB_TOOL_MAP[tool];
    const spec = getFacilitySpec('transport_facility', meta.subtype, meta.level, BALANCE_CONFIG_V1);
    return {
      id: tool,
      category: 'hubs',
      name: spec?.name ?? tool,
      unlockLevel: spec?.unlockLevel ?? 1,
      unitLabel: '座',
      activeTool: tool,
      facilityLevel: meta.level,
      ...(meta.coastalOnly ? { coastalOnly: true } : {}),
      resolveMeta: (c) =>
        resolveFacilityMeta(c, {
          kind: 'transport_facility',
          subtype: meta.subtype,
          level: meta.level,
        }),
    };
  });
}

const TRANSIT_HUB_PARK_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  {
    id: 'bus_line',
    category: 'transit',
    name: '公交线',
    unlockLevel: TRANSIT_MODE_RULES.bus.unlockLevel,
    unitLabel: '格',
    activeTool: 'bus_line',
    transitMode: 'bus',
    resolveMeta: (c) => c.money.transportInfra.busLine,
  },
  {
    id: 'metro_line',
    category: 'transit',
    name: '地铁',
    unlockLevel: TRANSIT_MODE_RULES.metro.unlockLevel,
    unitLabel: '格',
    activeTool: 'metro_line',
    transitMode: 'metro',
    resolveMeta: (c) => c.money.transportInfra.metroLine,
  },
  ...buildTransportHubCatalogDefs(),
  {
    id: 'park',
    category: 'parks',
    name: '公园',
    unlockLevel: 4,
    unitLabel: '格',
    activeTool: 'park',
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
    resolveMeta: (c) => ({ buildCost: c.money.clearForestPerTile, dailyMaintenance: 0 }),
  },
];

const STATIC_CATALOG_DEFS: readonly StaticCatalogDef[] = [
  ...ROAD_AND_RAIL_CATALOG_DEFS,
  ...ZONE_CATALOG_DEFS,
  ...buildPublicServiceCatalogDefs(),
  ...buildUtilityCatalogDefs(),
  ...TRANSIT_HUB_PARK_CATALOG_DEFS,
];

const STATIC_DEF_BY_ID = new Map(STATIC_CATALOG_DEFS.map((def) => [def.id, def]));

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

function resolveReachedLineLimit(
  state: CitySimState,
  mode: TransitMode | undefined,
): number | undefined {
  if (!mode) return undefined;
  const { maxLines } = TRANSIT_MODE_RULES[mode];
  const count = listTransitLines(state).filter((line) => line.mode === mode).length;
  return count >= maxLines ? maxLines : undefined;
}

function buildStaticItem(
  def: StaticCatalogDef,
  state: CitySimState,
  config: BalanceConfig,
): BuildCatalogItem {
  const meta = def.resolveMeta(config);
  const unlocked = state.level >= def.unlockLevel;
  const reachedLineLimit = resolveReachedLineLimit(state, def.transitMode);
  return {
    id: def.id,
    category: def.category,
    name: def.name,
    unlockLevel: def.unlockLevel,
    buildCost: meta.buildCost,
    dailyMaintenance: meta.dailyMaintenance,
    unitLabel: def.unitLabel,
    ...(def.activeTool ? { activeTool: def.activeTool } : {}),
    implemented: def.activeTool !== undefined,
    unlocked,
    isNew: isCatalogNewTagUnseen(def.id, def.unlockLevel, unlocked, state.seenNewTags),
    newTag: def.id,
    ...(meta.footprint ? { footprint: meta.footprint } : {}),
    ...(meta.coverageRadius !== undefined ? { coverageRadius: meta.coverageRadius } : {}),
    ...(def.facilityLevel !== undefined ? { facilityLevel: def.facilityLevel } : {}),
    ...(reachedLineLimit !== undefined ? { reachedLineLimit } : {}),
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
    isNew: isCatalogNewTagUnseen(reward.id, reward.unlockLevel, unlocked, state.seenNewTags),
    newTag: reward.id,
    rewardStatus: statusInfo.status,
    ...(statusInfo.progress !== undefined ? { constructionProgress: statusInfo.progress } : {}),
    terrainCondition: reward.terrainCondition,
    footprint: reward.footprint,
    ...(autoView ? { autoDataView: autoView } : {}),
  };
}

/** 按当前城市等级、气候、是否沿海、已建奖励建筑与 `seenNewTags` 生成建造托盘完整目录。 */
export function buildCatalogSnapshot(
  state: CitySimState,
  climate: Climate,
  config: BalanceConfig,
  simNowMs: number,
  coastal = true,
): {
  readonly categories: readonly BuildCategoryMeta[];
  readonly items: readonly BuildCatalogItem[];
  readonly itemsByCategory: Readonly<Record<BuildCategoryId, readonly BuildCatalogItem[]>>;
  readonly hasAnyNew: boolean;
} {
  const items: BuildCatalogItem[] = [];
  for (const def of STATIC_CATALOG_DEFS) {
    if (def.coastalOnly && !coastal) continue;
    items.push(buildStaticItem(def, state, config));
  }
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

/** 判断工具是否为三种等级的道路之一。 */
export function isRoadBuildTool(tool: ActiveBuildTool | null): tool is RoadBuildTool {
  return tool === 'two_lane' || tool === 'four_lane' || tool === 'highway';
}

/** 判断工具是否沿格子拖出折线。 */
export function isPathBuildTool(tool: ActiveBuildTool | null): tool is PathBuildTool {
  return isRoadBuildTool(tool) || tool === 'rail_track' || tool === 'metro_line';
}

/** 判断工具是否为货运站或客运站。 */
export function isRailStationTool(tool: ActiveBuildTool | null): tool is RailStationKind {
  return tool === 'rail_freight_station' || tool === 'rail_passenger_station';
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

/** 判断工具是否为四类交通枢纽定点放置工具之一。 */
export function isTransportHubTool(tool: ActiveBuildTool | null): tool is TransportHubBuildTool {
  return tool !== null && tool in TRANSPORT_HUB_TOOL_MAP;
}

/** 判断工具是否为公共服务、水电燃气厂、交通枢纽或奖励建筑定点放置工具。 */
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
  if (tool in TRANSPORT_HUB_TOOL_MAP) {
    const hub = TRANSPORT_HUB_TOOL_MAP[tool as TransportHubBuildTool];
    return { kind: 'transport_facility', subtype: hub.subtype, level: hub.level };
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
  const def = STATIC_DEF_BY_ID.get(tool);
  const mode = def ? def.autoDataView : REWARD_AUTO_VIEW_MAP[toolToNewTag(tool)];
  if (!mode) return null;
  return { mode, ...(def?.autoServiceSubMode ? { serviceSubMode: def.autoServiceSubMode } : {}) };
}

/** 将建造工具转换为 `seenNewTags` 存储键（奖励建筑去掉 `reward:` 前缀）。 */
export function toolToNewTag(tool: ActiveBuildTool): string {
  return tool.startsWith('reward:') ? tool.slice('reward:'.length) : tool;
}

/** 获取单个激活工具的中文显示名（顶部建造模式工具名胶囊用）。 */
export function getBuildToolDisplayName(tool: ActiveBuildTool, highwayElevated = false): string {
  if (tool === 'highway' && highwayElevated) return '高架高速';
  if (tool === 'demolish') return '拆除';
  const tag = toolToNewTag(tool);
  return STATIC_DEF_BY_ID.get(tool)?.name ?? REWARD_NAME_MAP.get(tag) ?? tag;
}
