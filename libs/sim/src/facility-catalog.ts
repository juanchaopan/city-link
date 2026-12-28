/**
 * 设施目录、规范化 subtype 查找与纯整数地形/气候校验（客户端与服务端共用）。
 *
 * 覆盖 5 种公共服务、6 类 3 级水电燃气厂、垃圾处理用地、公园与 30 座奖励建筑；
 * 全部价格、占地、维护费、容量、覆盖半径与工期严格源自 BalanceConfig，严禁写死魔法数。
 */

import type { BudgetByService, Climate, FacilityKind } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type {
  BalanceConfig,
  Footprint,
  RewardBuildingConfig,
  RewardClimate,
  RewardTerrainCondition,
} from './config/types';
import {
  decodeTerrainWater,
  getTileCorners,
  isCoastalTerrain,
  isFlatTile,
  isInTerrainBounds,
  isNavigableRiverAt,
  isWaterAt,
  isWaterSurface,
  TERRAIN_SURFACE,
  tileIndexOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 五种公共服务的规范键名。 */
export type PublicServiceKey = keyof BalanceConfig['money']['publicServices'];

/** 六类水电燃气厂的规范键名。 */
export type UtilityPlantKey = keyof BalanceConfig['money']['utilities'];

/** 四类交通枢纽的规范键名。 */
export type TransportHubKey = keyof BalanceConfig['money']['hubs'];

/** 交通枢纽单城上限分组键（国内/国际机场共用 airport 组）。 */
export type TransportHubUniqueGroup = 'riverPort' | 'airport' | 'internationalPort';

/** 水电燃气三类公用事业资源分类。 */
export type UtilityResourceCategory = 'water' | 'power' | 'gas';

/** 设施地形校验规则联合类型。 */
export type FacilityTerrainRule =
  | 'flat_land'
  | 'adjacent_water'
  | 'adjacent_navigable_river'
  | 'adjacent_sea'
  | 'hill_or_adjacent_sea'
  | Exclude<RewardTerrainCondition, 'none'>;

/** 设施矩形占地输入。 */
export interface FacilityFootprintRect {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
}

/** 设施地形校验失败原因码。 */
export type FacilityTerrainErrorCode =
  | 'OUT_OF_BOUNDS'
  | 'ON_WATER'
  | 'NOT_FLAT'
  | 'HEIGHT_MISMATCH'
  | 'NEEDS_WATER_ADJACENT'
  | 'NEEDS_NAVIGABLE_RIVER'
  | 'NEEDS_COASTAL_CITY'
  | 'NEEDS_SEA'
  | 'NEEDS_HILL_OR_SEA'
  | 'NEEDS_RIVER_OR_LAKE'
  | 'NEEDS_RIVER_LAKE_OR_MOUNTAIN'
  | 'NEEDS_MOUNTAIN_TILES'
  | 'NEEDS_LAKE'
  | 'NEEDS_SEA_OR_LARGE_LAKE';

/** 设施地形校验结果。 */
export interface FacilityTerrainCheckResult {
  readonly ok: boolean;
  readonly errorCode?: FacilityTerrainErrorCode;
  readonly flatHeight?: number;
  readonly mountainTileCount?: number;
}

/** 单次批量设施地形校验中复用的湖泊面积判定缓存（同一片湖泊连通分量绝不重复 BFS）。 */
export interface FacilityTerrainBatchCache {
  readonly largeLakeByTile: Map<number, boolean>;
  largeLakeMinTiles: number;
}

/** 构造单次批量设施地形校验复用的湖泊面积判定缓存。 */
export function createFacilityTerrainBatchCache(): FacilityTerrainBatchCache {
  return { largeLakeByTile: new Map<number, boolean>(), largeLakeMinTiles: -1 };
}

/** 中央公园纯空地检查所需的格子占用只读视图（`CitySimState` 原生满足）。 */
export interface CentralParkOccupancyView {
  readonly zoneGrid: Uint8Array;
  readonly buildingGrid: Uint32Array;
  readonly groundRoadGrid: Uint32Array;
  readonly elevatedRoadGrid: Uint32Array;
  readonly railGrid: Uint32Array;
  readonly facilityGrid: Uint32Array;
}

/** 统一编码后的设施规格对象。 */
export interface FacilitySpec {
  readonly kind: FacilityKind;
  readonly canonicalSubtype: string;
  readonly name: string;
  readonly level: number;
  readonly unlockLevel: number;
  /** 固定占地设施提供精确宽高；公园与垃圾处理用地等刷子设施为 `null`。 */
  readonly footprint: Footprint | null;
  /** 固定设施为整座造价（分）；刷子设施为单格造价（分/格）。 */
  readonly buildCost: number;
  /** 公共服务为固定日维护费（分/日）；刷子设施为单格日维护费（分/格·日）；其余为整座日维护费。 */
  readonly dailyMaintenance: number;
  /** 公共服务按覆盖人口计的日维护费（分/人·日），非公共服务为 0。 */
  readonly perCoveredPopDailyMaintenance: number;
  /** 标准配置工期（现实秒）。 */
  readonly constructionSec: number;
  readonly climate: RewardClimate;
  readonly terrainRule: FacilityTerrainRule;
  /** 是否允许落在旧楼上走 120 秒征收（中央公园为 `false`）。 */
  readonly allowExpropriate: boolean;
  /** 每座城市允许建造数量上限（奖励建筑与交通枢纽为 1，其余为 `null`）。 */
  readonly maxCountPerCity: number | null;
  /** 是否硬性要求矩形外围至少 1 格与在用道路共边（4 类交通枢纽为 `true`）。 */
  readonly requiresRoadAdjacency?: boolean;
  /** 交通枢纽单城上限分组键（国内/国际机场共享 `airport` 组）。 */
  readonly hubUniqueGroup?: TransportHubUniqueGroup;
  readonly coverageRadius?: number;
  readonly budgetGroup?: keyof BudgetByService;
  readonly utilityCategory?: UtilityResourceCategory;
  readonly utilityCapacity?: number;
  readonly wastePopulationPerTile?: number;
  readonly rewardConfig?: RewardBuildingConfig;
}

/** 公园按连通面积与水边派生的外观变体。 */
export type ParkVariant = 'small_park' | 'neighborhood_park' | 'lakeside_promenade';

/** 垃圾处理用地按连通面积派生的外观变体。 */
export type WasteSiteVariant = 'landfill' | 'sorting_station' | 'incinerator';

const DEFAULT_MAP_SIZE = 256;
const MAX_LAKE_BFS_TILES = 256 * 256;
const ALPINE_MIN_MOUNTAIN_TILES = 6;
const WASTE_UNLOCK_LEVEL = 2;
const PARK_UNLOCK_LEVEL = 4;

/** 五种公共服务别名映射表（规范名 + 兼容别名）。 */
export const PUBLIC_SERVICE_SUBTYPE_MAP: ReadonlyMap<string, PublicServiceKey> = new Map([
  ['policeStation', 'policeStation'],
  ['police_station', 'policeStation'],
  ['police', 'policeStation'],
  ['fireStation', 'fireStation'],
  ['fire_station', 'fireStation'],
  ['fire', 'fireStation'],
  ['hospital', 'hospital'],
  ['elementarySchool', 'elementarySchool'],
  ['elementary_school', 'elementarySchool'],
  ['middleSchool', 'middleSchool'],
  ['middle_school', 'middleSchool'],
]);

/** 六类水电燃气厂别名映射表（规范名 + 兼容别名）。 */
export const UTILITY_PLANT_SUBTYPE_MAP: ReadonlyMap<string, UtilityPlantKey> = new Map([
  ['waterPlant', 'waterPlant'],
  ['water_plant', 'waterPlant'],
  ['water', 'waterPlant'],
  ['groundwaterPlant', 'groundwaterPlant'],
  ['groundwater_plant', 'groundwaterPlant'],
  ['thermalPowerPlant', 'thermalPowerPlant'],
  ['thermal_power_plant', 'thermalPowerPlant'],
  ['power', 'thermalPowerPlant'],
  ['windPowerPlant', 'windPowerPlant'],
  ['wind_power_plant', 'windPowerPlant'],
  ['solarPowerPlant', 'solarPowerPlant'],
  ['solar_power_plant', 'solarPowerPlant'],
  ['gasPlant', 'gasPlant'],
  ['gas_plant', 'gasPlant'],
  ['gas', 'gasPlant'],
]);

const WASTE_SITE_ALIASES = new Set(['waste_site', 'wasteLand', 'waste_land', 'waste']);
const PARK_ALIASES = new Set(['park', 'small_park', 'plaza']);

/** 四类交通枢纽别名映射表（规范名 + snake_case 兼容别名）。 */
export const TRANSPORT_HUB_SUBTYPE_MAP: ReadonlyMap<string, TransportHubKey> = new Map([
  ['riverPort', 'riverPort'],
  ['river_port', 'riverPort'],
  ['domesticAirport', 'domesticAirport'],
  ['domestic_airport', 'domesticAirport'],
  ['internationalAirport', 'internationalAirport'],
  ['international_airport', 'internationalAirport'],
  ['internationalPort', 'internationalPort'],
  ['international_port', 'internationalPort'],
]);

interface TransportHubMeta {
  readonly name: string;
  readonly level: number;
  readonly unlockLevel: number;
  readonly terrainRule: FacilityTerrainRule;
  readonly uniqueGroup: TransportHubUniqueGroup;
}

const TRANSPORT_HUB_META: Readonly<Record<TransportHubKey, TransportHubMeta>> = {
  riverPort: {
    name: '内河码头',
    level: 1,
    unlockLevel: 2,
    terrainRule: 'adjacent_navigable_river',
    uniqueGroup: 'riverPort',
  },
  domesticAirport: {
    name: '国内机场',
    level: 1,
    unlockLevel: 8,
    terrainRule: 'flat_land',
    uniqueGroup: 'airport',
  },
  internationalAirport: {
    name: '国际机场',
    level: 2,
    unlockLevel: 9,
    terrainRule: 'flat_land',
    uniqueGroup: 'airport',
  },
  internationalPort: {
    name: '国际港',
    level: 1,
    unlockLevel: 10,
    terrainRule: 'adjacent_sea',
    uniqueGroup: 'internationalPort',
  },
};

const TRANSPORT_HUB_KEYS: readonly TransportHubKey[] = [
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
];

interface PublicServiceMeta {
  readonly name: string;
  readonly unlockLevel: number;
  readonly budgetGroup: keyof BudgetByService;
}

const PUBLIC_SERVICE_META: Readonly<Record<PublicServiceKey, PublicServiceMeta>> = {
  policeStation: { name: '派出所', unlockLevel: 2, budgetGroup: 'police' },
  fireStation: { name: '消防站', unlockLevel: 3, budgetGroup: 'fire' },
  hospital: { name: '医院', unlockLevel: 4, budgetGroup: 'hospital' },
  elementarySchool: { name: '小学', unlockLevel: 2, budgetGroup: 'school' },
  middleSchool: { name: '中学', unlockLevel: 3, budgetGroup: 'school' },
};

interface UtilityPlantMeta {
  readonly name: string;
  readonly category: UtilityResourceCategory;
  readonly unlockLevels: readonly [number, number, number];
  readonly terrainRule: FacilityTerrainRule;
}

const UTILITY_PLANT_META: Readonly<Record<UtilityPlantKey, UtilityPlantMeta>> = {
  waterPlant: {
    name: '水厂',
    category: 'water',
    unlockLevels: [1, 5, 6],
    terrainRule: 'adjacent_water',
  },
  groundwaterPlant: {
    name: '地下水厂',
    category: 'water',
    unlockLevels: [1, 5, 6],
    terrainRule: 'flat_land',
  },
  thermalPowerPlant: {
    name: '火电厂',
    category: 'power',
    unlockLevels: [1, 5, 6],
    terrainRule: 'flat_land',
  },
  windPowerPlant: {
    name: '风电场',
    category: 'power',
    unlockLevels: [5, 5, 6],
    terrainRule: 'hill_or_adjacent_sea',
  },
  solarPowerPlant: {
    name: '太阳能电站',
    category: 'power',
    unlockLevels: [5, 5, 6],
    terrainRule: 'flat_land',
  },
  gasPlant: {
    name: '燃气厂',
    category: 'gas',
    unlockLevels: [4, 5, 6],
    terrainRule: 'flat_land',
  },
};

const PUBLIC_SERVICE_KEYS: readonly PublicServiceKey[] = [
  'policeStation',
  'fireStation',
  'hospital',
  'elementarySchool',
  'middleSchool',
];

const UTILITY_PLANT_KEYS: readonly UtilityPlantKey[] = [
  'waterPlant',
  'groundwaterPlant',
  'thermalPowerPlant',
  'windPowerPlant',
  'solarPowerPlant',
  'gasPlant',
];

/** 将公共服务 subtype（含兼容别名）归一化为规范键名。 */
export function normalizePublicServiceSubtype(subtype: string): PublicServiceKey | undefined {
  return PUBLIC_SERVICE_SUBTYPE_MAP.get(subtype);
}

/** 将水电燃气厂 subtype（含兼容别名）归一化为规范键名。 */
export function normalizeUtilityPlantSubtype(subtype: string): UtilityPlantKey | undefined {
  return UTILITY_PLANT_SUBTYPE_MAP.get(subtype);
}

/** 将交通枢纽 subtype（含兼容别名与历史 `airport` 写法）归一化为规范键名。 */
export function normalizeTransportHubSubtype(
  subtype: string,
  level = 1,
): TransportHubKey | undefined {
  if (subtype === 'airport') {
    return level >= 2 ? 'internationalAirport' : 'domesticAirport';
  }
  return TRANSPORT_HUB_SUBTYPE_MAP.get(subtype);
}

/** 查询交通枢纽所属的单城上限分组。 */
export function getTransportHubUniqueGroup(key: TransportHubKey): TransportHubUniqueGroup {
  return TRANSPORT_HUB_META[key].uniqueGroup;
}

/** 查询公共服务所属的四类独立预算分组。 */
export function getPublicServiceBudgetGroup(key: PublicServiceKey): keyof BudgetByService {
  return PUBLIC_SERVICE_META[key].budgetGroup;
}

/** 查询水电燃气厂所属资源类别（water / power / gas）。 */
export function getUtilityResourceCategory(key: UtilityPlantKey): UtilityResourceCategory {
  return UTILITY_PLANT_META[key].category;
}

const SUBTYPE_NORMALIZERS: Readonly<
  Partial<Record<FacilityKind, (subtype: string, config: BalanceConfig) => string | undefined>>
> = {
  public_service: (subtype) => normalizePublicServiceSubtype(subtype),
  utility_plant: (subtype) => normalizeUtilityPlantSubtype(subtype),
  waste_site: (subtype) => (WASTE_SITE_ALIASES.has(subtype) ? 'waste_site' : undefined),
  park: (subtype) => (PARK_ALIASES.has(subtype) ? 'park' : undefined),
  transport_facility: (subtype) => normalizeTransportHubSubtype(subtype),
  reward_building: (subtype, config) =>
    config.map.rewardBuildings.some((item) => item.id === subtype) ? subtype : undefined,
};

/** 将任意设施 kind + subtype 归一化为规范 subtype 标识；未知返回 undefined。 */
export function normalizeFacilitySubtype(
  kind: FacilityKind,
  subtype: string,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): string | undefined {
  return SUBTYPE_NORMALIZERS[kind]?.(subtype, config);
}

function buildPublicServiceSpec(key: PublicServiceKey, config: BalanceConfig): FacilitySpec {
  const meta = PUBLIC_SERVICE_META[key];
  const cost = config.money.publicServices[key];
  const cov = config.map.publicServices[key];
  return {
    kind: 'public_service',
    canonicalSubtype: key,
    name: meta.name,
    level: 1,
    unlockLevel: meta.unlockLevel,
    footprint: cov.footprint,
    buildCost: cost.buildCost,
    dailyMaintenance: cost.fixedDailyMaintenance,
    perCoveredPopDailyMaintenance: cost.perCoveredPopDailyMaintenance,
    constructionSec: config.time.constructionSec[key],
    climate: 'all',
    terrainRule: 'flat_land',
    allowExpropriate: true,
    maxCountPerCity: null,
    coverageRadius: cov.radius,
    budgetGroup: meta.budgetGroup,
  };
}

function getUtilityTierDurationSec(level: number, config: BalanceConfig): number {
  const sec = config.time.constructionSec;
  if (level === 1) return sec.utilityTier1;
  if (level === 2) return sec.utilityTier2;
  return sec.utilityTier3;
}

function buildUtilityPlantSpec(
  key: UtilityPlantKey,
  level: number,
  config: BalanceConfig,
): FacilitySpec | undefined {
  if (!Number.isSafeInteger(level) || level < 1 || level > 3) return undefined;
  const idx = (level - 1) as 0 | 1 | 2;
  const meta = UTILITY_PLANT_META[key];
  const cost = config.money.utilities[key][idx];
  const cap = config.map.utilities[key][idx];
  return {
    kind: 'utility_plant',
    canonicalSubtype: key,
    name: meta.name,
    level,
    unlockLevel: meta.unlockLevels[idx],
    footprint: cap.footprint,
    buildCost: cost.buildCost,
    dailyMaintenance: cost.dailyMaintenance,
    perCoveredPopDailyMaintenance: 0,
    constructionSec: getUtilityTierDurationSec(level, config),
    climate: 'all',
    terrainRule: meta.terrainRule,
    allowExpropriate: true,
    maxCountPerCity: null,
    utilityCategory: meta.category,
    utilityCapacity: cap.capacity,
  };
}

function buildWasteSiteSpec(config: BalanceConfig): FacilitySpec {
  return {
    kind: 'waste_site',
    canonicalSubtype: 'waste_site',
    name: '垃圾处理用地',
    level: 1,
    unlockLevel: WASTE_UNLOCK_LEVEL,
    footprint: null,
    buildCost: config.money.zoning.wasteLand.buildCost,
    dailyMaintenance: config.money.zoning.wasteLand.dailyMaintenance,
    perCoveredPopDailyMaintenance: 0,
    constructionSec: config.time.constructionSec.wasteLand,
    climate: 'all',
    terrainRule: 'flat_land',
    allowExpropriate: true,
    maxCountPerCity: null,
    wastePopulationPerTile: config.map.wastePopulationPerTile,
  };
}

function buildParkSpec(config: BalanceConfig): FacilitySpec {
  return {
    kind: 'park',
    canonicalSubtype: 'park',
    name: '公园',
    level: 1,
    unlockLevel: PARK_UNLOCK_LEVEL,
    footprint: null,
    buildCost: config.money.zoning.park.buildCost,
    dailyMaintenance: config.money.zoning.park.dailyMaintenance,
    perCoveredPopDailyMaintenance: 0,
    constructionSec: config.time.constructionSec.park,
    climate: 'all',
    terrainRule: 'flat_land',
    allowExpropriate: true,
    maxCountPerCity: null,
  };
}

function buildTransportHubSpec(key: TransportHubKey, config: BalanceConfig): FacilitySpec {
  const meta = TRANSPORT_HUB_META[key];
  const cost = config.money.hubs[key];
  return {
    kind: 'transport_facility',
    canonicalSubtype: key,
    name: meta.name,
    level: meta.level,
    unlockLevel: meta.unlockLevel,
    footprint: config.map.transportFootprints[key],
    buildCost: cost.buildCost,
    dailyMaintenance: cost.dailyMaintenance,
    perCoveredPopDailyMaintenance: 0,
    constructionSec: config.time.constructionSec[key],
    climate: 'all',
    terrainRule: meta.terrainRule,
    allowExpropriate: true,
    maxCountPerCity: 1,
    requiresRoadAdjacency: true,
    hubUniqueGroup: meta.uniqueGroup,
  };
}

function getRewardDurationSec(unlockLevel: number, config: BalanceConfig): number {
  const sec = config.time.constructionSec;
  if (unlockLevel <= 4) return sec.rewardLevel2To4;
  if (unlockLevel <= 7) return sec.rewardLevel5To7;
  return sec.rewardLevel8To10;
}

function buildRewardSpec(reward: RewardBuildingConfig, config: BalanceConfig): FacilitySpec {
  const terrainRule: FacilityTerrainRule =
    reward.terrainCondition === 'none' ? 'flat_land' : reward.terrainCondition;
  return {
    kind: 'reward_building',
    canonicalSubtype: reward.id,
    name: reward.name,
    level: 1,
    unlockLevel: reward.unlockLevel,
    footprint: reward.footprint,
    buildCost: config.money.rewardPriceTiers[reward.priceTier],
    dailyMaintenance: reward.dailyMaintenance,
    perCoveredPopDailyMaintenance: 0,
    constructionSec: getRewardDurationSec(reward.unlockLevel, config),
    climate: reward.climate,
    terrainRule,
    allowExpropriate: reward.terrainCondition !== 'empty_land_no_expropriate',
    maxCountPerCity: 1,
    rewardConfig: reward,
  };
}

type FacilitySpecResolver = (
  subtype: string,
  level: number,
  config: BalanceConfig,
) => FacilitySpec | undefined;

const FACILITY_SPEC_RESOLVERS: Readonly<Partial<Record<FacilityKind, FacilitySpecResolver>>> = {
  public_service: (subtype, _level, config) => {
    const key = normalizePublicServiceSubtype(subtype);
    return key ? buildPublicServiceSpec(key, config) : undefined;
  },
  utility_plant: (subtype, level, config) => {
    const key = normalizeUtilityPlantSubtype(subtype);
    return key ? buildUtilityPlantSpec(key, level, config) : undefined;
  },
  waste_site: (subtype, _level, config) =>
    WASTE_SITE_ALIASES.has(subtype) ? buildWasteSiteSpec(config) : undefined,
  park: (subtype, _level, config) =>
    PARK_ALIASES.has(subtype) ? buildParkSpec(config) : undefined,
  transport_facility: (subtype, level, config) => {
    const key = normalizeTransportHubSubtype(subtype, level);
    return key ? buildTransportHubSpec(key, config) : undefined;
  },
  reward_building: (subtype, _level, config) => {
    const reward = config.map.rewardBuildings.find((item) => item.id === subtype);
    return reward ? buildRewardSpec(reward, config) : undefined;
  },
};

/** 按设施类型、subtype 与等级查询统一规格对象（全部数值源自 BalanceConfig）。 */
export function getFacilitySpec(
  kind: FacilityKind,
  subtype: string,
  level = 1,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): FacilitySpec | undefined {
  const resolver = FACILITY_SPEC_RESOLVERS[kind];
  return resolver ? resolver(subtype, level, config) : undefined;
}

/** 列出当前配置下全部可建造公共服务、三级公用事业厂、垃圾/公园与 30 座奖励建筑规格。 */
export function listCatalogFacilities(
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly FacilitySpec[] {
  const items: FacilitySpec[] = [];
  for (const key of PUBLIC_SERVICE_KEYS) {
    items.push(buildPublicServiceSpec(key, config));
  }
  for (const key of UTILITY_PLANT_KEYS) {
    for (const lvl of [1, 2, 3] as const) {
      const spec = buildUtilityPlantSpec(key, lvl, config);
      if (spec) items.push(spec);
    }
  }
  items.push(buildWasteSiteSpec(config));
  items.push(buildParkSpec(config));
  for (const key of TRANSPORT_HUB_KEYS) {
    items.push(buildTransportHubSpec(key, config));
  }
  for (const reward of config.map.rewardBuildings) {
    items.push(buildRewardSpec(reward, config));
  }
  return items;
}

/** 列出指定气候城市允许建造的全部奖励建筑（全气候 + 本气候专属，最多 26 座）。 */
export function listRewardBuildingsForClimate(
  cityClimate: Climate,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly RewardBuildingConfig[] {
  return config.map.rewardBuildings.filter((item) =>
    isFacilityClimateAllowed(item.climate, cityClimate),
  );
}

/** 校验设施气候条件是否匹配当前城市气候。 */
export function isFacilityClimateAllowed(
  climateRule: RewardClimate,
  cityClimate: Climate,
): boolean {
  return climateRule === 'all' || climateRule === cityClimate;
}

/** 判断地块 `(x, y)` 是否为山体格（非水且最高顶点高度 >= `heightLevels - 2`，即默认 >= 3）。 */
export function isMountainTile(
  terrain: SimTerrainView,
  x: number,
  y: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  if (!isInTerrainBounds(terrain, x, y)) return false;
  const tileIdx = tileIndexOf(x, y, terrain.size);
  if (isWaterAt(terrain, tileIdx)) return false;
  const mountainThreshold = Math.max(1, config.map.terrain.heightLevels - 2);
  return getTileCorners(terrain, x, y).maxHeight >= mountainThreshold;
}

const LAKE_BFS_QUEUE = new Uint16Array(MAX_LAKE_BFS_TILES);
const LAKE_BFS_VISITED = new Uint32Array(MAX_LAKE_BFS_TILES);
let lakeBfsEpoch = 0;

const DIR4_DX = [0, 1, 0, -1] as const;
const DIR4_DY = [-1, 0, 1, 0] as const;

function nextLakeBfsEpoch(): number {
  lakeBfsEpoch += 1;
  if (lakeBfsEpoch >= 0xffff_fffe) {
    LAKE_BFS_VISITED.fill(0);
    lakeBfsEpoch = 1;
  }
  return lakeBfsEpoch;
}

function enqueueLakeTileIfUnvisited(
  terrain: SimTerrainView,
  x: number,
  y: number,
  epoch: number,
  tail: number,
): number {
  if (!isInTerrainBounds(terrain, x, y)) return tail;
  const idx = tileIndexOf(x, y, terrain.size);
  if ((LAKE_BFS_VISITED[idx] ?? 0) === epoch) return tail;
  if (decodeTerrainWater(terrain.surface[idx] ?? 0) !== TERRAIN_SURFACE.LAKE) return tail;
  LAKE_BFS_VISITED[idx] = epoch;
  LAKE_BFS_QUEUE[tail] = idx;
  return tail + 1;
}

function expandLakeBfsNeighbors(
  terrain: SimTerrainView,
  cur: number,
  epoch: number,
  tail: number,
  limit: number,
): number {
  const size = terrain.size;
  const cx = cur % size;
  const cy = Math.trunc(cur / size);
  let nextTail = tail;
  for (let d = 0; d < 4 && nextTail < limit; d++) {
    nextTail = enqueueLakeTileIfUnvisited(
      terrain,
      cx + (DIR4_DX[d] ?? 0),
      cy + (DIR4_DY[d] ?? 0),
      epoch,
      nextTail,
    );
  }
  return nextTail;
}

/**
 * 纯整数 4-邻接 BFS 测量从 `(startX, startY)` 出发的湖泊连通面积，达到 `limit` 立即早停返回。
 */
export function measureConnectedLakeArea(
  terrain: SimTerrainView,
  startX: number,
  startY: number,
  limit: number,
): number {
  if (limit <= 0 || !isInTerrainBounds(terrain, startX, startY)) return 0;
  const startIdx = tileIndexOf(startX, startY, terrain.size);
  if (decodeTerrainWater(terrain.surface[startIdx] ?? 0) !== TERRAIN_SURFACE.LAKE) return 0;

  const epoch = nextLakeBfsEpoch();
  LAKE_BFS_VISITED[startIdx] = epoch;
  LAKE_BFS_QUEUE[0] = startIdx;
  let head = 0;
  let tail = 1;

  while (head < tail && tail < limit) {
    const cur = LAKE_BFS_QUEUE[head] ?? 0;
    head += 1;
    tail = expandLakeBfsNeighbors(terrain, cur, epoch, tail, limit);
  }
  return tail;
}

function isRectInTerrainBounds(terrain: SimTerrainView, rect: FacilityFootprintRect): boolean {
  return (
    Number.isSafeInteger(rect.anchorX) &&
    Number.isSafeInteger(rect.anchorY) &&
    Number.isSafeInteger(rect.width) &&
    Number.isSafeInteger(rect.depth) &&
    rect.width >= 1 &&
    rect.depth >= 1 &&
    rect.anchorX >= 0 &&
    rect.anchorY >= 0 &&
    rect.anchorX + rect.width <= terrain.size &&
    rect.anchorY + rect.depth <= terrain.size
  );
}

function validateAlpineTerrain(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  config: BalanceConfig,
): FacilityTerrainCheckResult {
  let mountainTileCount = 0;
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const x = rect.anchorX + dx;
      const idx = tileIndexOf(x, y, terrain.size);
      if (isWaterAt(terrain, idx)) {
        return { ok: false, errorCode: 'ON_WATER' };
      }
      if (isMountainTile(terrain, x, y, config)) {
        mountainTileCount += 1;
      } else if (!isFlatTile(terrain, x, y)) {
        return { ok: false, errorCode: 'NOT_FLAT' };
      }
    }
  }
  if (mountainTileCount < ALPINE_MIN_MOUNTAIN_TILES) {
    return { ok: false, errorCode: 'NEEDS_MOUNTAIN_TILES', mountainTileCount };
  }
  return { ok: true, mountainTileCount };
}

function checkUniformFlatLand(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
): FacilityTerrainCheckResult {
  let flatHeight: number | undefined;
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const x = rect.anchorX + dx;
      const idx = tileIndexOf(x, y, terrain.size);
      if (isWaterAt(terrain, idx)) return { ok: false, errorCode: 'ON_WATER' };
      if (!isFlatTile(terrain, x, y)) return { ok: false, errorCode: 'NOT_FLAT' };
      const h = getTileCorners(terrain, x, y).minHeight;
      if (flatHeight === undefined) {
        flatHeight = h;
      } else if (h !== flatHeight) {
        return { ok: false, errorCode: 'HEIGHT_MISMATCH' };
      }
    }
  }
  return { ok: true, flatHeight: flatHeight ?? 0 };
}

type PerimeterTilePredicate = (nx: number, ny: number, surfaceByte: number) => boolean;

function someHorizontalPerimeterTile(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  y: number,
  predicate: PerimeterTilePredicate,
): boolean {
  if (y < 0 || y >= terrain.size) return false;
  const row = y * terrain.size;
  const xEnd = rect.anchorX + rect.width;
  for (let x = rect.anchorX; x < xEnd; x++) {
    if (predicate(x, y, terrain.surface[row + x] ?? 0)) return true;
  }
  return false;
}

function someVerticalPerimeterTile(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  x: number,
  predicate: PerimeterTilePredicate,
): boolean {
  if (x < 0 || x >= terrain.size) return false;
  const yEnd = rect.anchorY + rect.depth;
  for (let y = rect.anchorY; y < yEnd; y++) {
    if (predicate(x, y, terrain.surface[y * terrain.size + x] ?? 0)) return true;
  }
  return false;
}

function somePerimeterTile(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  predicate: PerimeterTilePredicate,
): boolean {
  return (
    someHorizontalPerimeterTile(terrain, rect, rect.anchorY - 1, predicate) ||
    someHorizontalPerimeterTile(terrain, rect, rect.anchorY + rect.depth, predicate) ||
    someVerticalPerimeterTile(terrain, rect, rect.anchorX - 1, predicate) ||
    someVerticalPerimeterTile(terrain, rect, rect.anchorX + rect.width, predicate)
  );
}

function checkCachedLargeLakeTile(
  terrain: SimTerrainView,
  nx: number,
  ny: number,
  largeLakeMinTiles: number,
  cache: FacilityTerrainBatchCache,
): boolean {
  if (cache.largeLakeMinTiles !== largeLakeMinTiles) {
    cache.largeLakeByTile.clear();
    cache.largeLakeMinTiles = largeLakeMinTiles;
  }
  const idx = tileIndexOf(nx, ny, terrain.size);
  const cached = cache.largeLakeByTile.get(idx);
  if (cached !== undefined) return cached;
  const visitedCount = measureConnectedLakeArea(terrain, nx, ny, largeLakeMinTiles);
  const isLarge = visitedCount >= largeLakeMinTiles;
  for (let i = 0; i < visitedCount; i++) {
    cache.largeLakeByTile.set(LAKE_BFS_QUEUE[i] ?? 0, isLarge);
  }
  return isLarge;
}

function hasAdjacentSeaOrLargeLake(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  largeLakeMinTiles: number,
  batchCache?: FacilityTerrainBatchCache,
): boolean {
  if (
    somePerimeterTile(
      terrain,
      rect,
      (_nx, _ny, surfaceByte) => decodeTerrainWater(surfaceByte) === TERRAIN_SURFACE.SEA,
    )
  ) {
    return true;
  }
  const cache = batchCache ?? createFacilityTerrainBatchCache();
  return somePerimeterTile(terrain, rect, (nx, ny, surfaceByte) => {
    if (decodeTerrainWater(surfaceByte) !== TERRAIN_SURFACE.LAKE) return false;
    return checkCachedLargeLakeTile(terrain, nx, ny, largeLakeMinTiles, cache);
  });
}

type FlatTerrainRule = Exclude<FacilityTerrainRule, 'at_least_6_mountain_tiles'>;

type FlatRuleChecker = (
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  flatHeight: number,
  config: BalanceConfig,
  batchCache?: FacilityTerrainBatchCache,
) => FacilityTerrainCheckResult;

function flatResult(
  ok: boolean,
  flatHeight: number,
  errorCode: FacilityTerrainErrorCode,
): FacilityTerrainCheckResult {
  return ok ? { ok: true, flatHeight } : { ok: false, errorCode, flatHeight };
}

const FLAT_RULE_CHECKERS: Readonly<Record<FlatTerrainRule, FlatRuleChecker>> = {
  flat_land: (_t, _r, flatHeight) => ({ ok: true, flatHeight }),
  empty_land_no_expropriate: (_t, _r, flatHeight) => ({ ok: true, flatHeight }),
  adjacent_water: (terrain, rect, flatHeight) =>
    flatResult(
      somePerimeterTile(terrain, rect, (_x, _y, s) => isWaterSurface(s)),
      flatHeight,
      'NEEDS_WATER_ADJACENT',
    ),
  adjacent_navigable_river: (terrain, rect, flatHeight) =>
    flatResult(
      somePerimeterTile(terrain, rect, (nx, ny) =>
        isNavigableRiverAt(terrain, tileIndexOf(nx, ny, terrain.size)),
      ),
      flatHeight,
      'NEEDS_NAVIGABLE_RIVER',
    ),
  adjacent_sea: (terrain, rect, flatHeight) => {
    if (!isCoastalTerrain(terrain)) {
      return { ok: false, errorCode: 'NEEDS_COASTAL_CITY', flatHeight };
    }
    return flatResult(
      somePerimeterTile(
        terrain,
        rect,
        (_x, _y, s) => decodeTerrainWater(s) === TERRAIN_SURFACE.SEA,
      ),
      flatHeight,
      'NEEDS_SEA',
    );
  },
  hill_or_adjacent_sea: (terrain, rect, flatHeight) =>
    flatResult(
      flatHeight >= 1 ||
        somePerimeterTile(
          terrain,
          rect,
          (_x, _y, s) => decodeTerrainWater(s) === TERRAIN_SURFACE.SEA,
        ),
      flatHeight,
      'NEEDS_HILL_OR_SEA',
    ),
  adjacent_river_or_lake: (terrain, rect, flatHeight) =>
    flatResult(
      somePerimeterTile(terrain, rect, (_x, _y, s) => {
        const w = decodeTerrainWater(s);
        return w === TERRAIN_SURFACE.RIVER || w === TERRAIN_SURFACE.LAKE;
      }),
      flatHeight,
      'NEEDS_RIVER_OR_LAKE',
    ),
  adjacent_river_lake_or_mountain: (terrain, rect, flatHeight, config) =>
    flatResult(
      somePerimeterTile(terrain, rect, (nx, ny, s) => {
        const w = decodeTerrainWater(s);
        return (
          w === TERRAIN_SURFACE.RIVER ||
          w === TERRAIN_SURFACE.LAKE ||
          isMountainTile(terrain, nx, ny, config)
        );
      }),
      flatHeight,
      'NEEDS_RIVER_LAKE_OR_MOUNTAIN',
    ),
  adjacent_lake: (terrain, rect, flatHeight) =>
    flatResult(
      somePerimeterTile(
        terrain,
        rect,
        (_x, _y, s) => decodeTerrainWater(s) === TERRAIN_SURFACE.LAKE,
      ),
      flatHeight,
      'NEEDS_LAKE',
    ),
  adjacent_sea_or_large_lake: (terrain, rect, flatHeight, config, batchCache) =>
    flatResult(
      hasAdjacentSeaOrLargeLake(terrain, rect, config.map.terrain.largeLakeMinTiles, batchCache),
      flatHeight,
      'NEEDS_SEA_OR_LARGE_LAKE',
    ),
};

/** 纯整数校验设施占地的地形条件（供客户端预览落盘与服务端核设施共用）。 */
export function validateFacilityTerrain(
  terrain: SimTerrainView,
  rect: FacilityFootprintRect,
  rule: FacilityTerrainRule,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  batchCache?: FacilityTerrainBatchCache,
): FacilityTerrainCheckResult {
  if (!isRectInTerrainBounds(terrain, rect)) {
    return { ok: false, errorCode: 'OUT_OF_BOUNDS' };
  }
  if (rule === 'at_least_6_mountain_tiles') {
    return validateAlpineTerrain(terrain, rect, config);
  }
  const flatCheck = checkUniformFlatLand(terrain, rect);
  if (!flatCheck.ok) return flatCheck;
  return FLAT_RULE_CHECKERS[rule](terrain, rect, flatCheck.flatHeight ?? 0, config, batchCache);
}

function hasNonZeroGridAt(grid: Uint8Array | Uint32Array, idx: number): boolean {
  return (grid[idx] ?? 0) !== 0;
}

function isTileOccupiedForCentralPark(grids: CentralParkOccupancyView, idx: number): boolean {
  return (
    hasNonZeroGridAt(grids.zoneGrid, idx) ||
    hasNonZeroGridAt(grids.buildingGrid, idx) ||
    hasNonZeroGridAt(grids.groundRoadGrid, idx) ||
    hasNonZeroGridAt(grids.elevatedRoadGrid, idx) ||
    hasNonZeroGridAt(grids.railGrid, idx) ||
    hasNonZeroGridAt(grids.facilityGrid, idx)
  );
}

/** 校验中央公园（8×8）占地内是否无分区、无楼、无路、无铁路、无设施（严禁征收）。 */
export function hasCentralParkEmptyLand(
  grids: CentralParkOccupancyView,
  rect: FacilityFootprintRect,
  mapSize = DEFAULT_MAP_SIZE,
): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * mapSize;
    for (let dx = 0; dx < rect.width; dx++) {
      if (isTileOccupiedForCentralPark(grids, row + rect.anchorX + dx)) {
        return false;
      }
    }
  }
  return true;
}

function isDoubledPointCoveredByCircle(
  source: FacilityFootprintRect,
  targetX2: number,
  targetY2: number,
  radius: number,
): boolean {
  const fx2 = 2 * source.anchorX + source.width;
  const fy2 = 2 * source.anchorY + source.depth;
  const dx = targetX2 - fx2;
  const dy = targetY2 - fy2;
  const r2 = 2 * radius;
  return dx * dx + dy * dy <= r2 * r2;
}

/**
 * 纯整数 2 倍坐标精确圆覆盖判定：目标矩形中心落在源矩形中心半径 `radius` 圆内或圆周上返回 true。
 */
export function isRectCenterCoveredByCircle(
  source: FacilityFootprintRect,
  target: FacilityFootprintRect,
  radius: number,
): boolean {
  return isDoubledPointCoveredByCircle(
    source,
    2 * target.anchorX + target.width,
    2 * target.anchorY + target.depth,
    radius,
  );
}

/** 纯整数 2 倍坐标精确圆覆盖判定（单格中心版）。 */
export function isTileCenterCoveredByCircle(
  source: FacilityFootprintRect,
  tileX: number,
  tileY: number,
  radius: number,
): boolean {
  return isDoubledPointCoveredByCircle(source, 2 * tileX + 1, 2 * tileY + 1, radius);
}

/** 根据公园连通块面积与是否临水派生公园外观变体。 */
export function classifyParkVariant(connectedTiles: number, adjacentWater: boolean): ParkVariant {
  if (adjacentWater) return 'lakeside_promenade';
  return connectedTiles >= 9 ? 'neighborhood_park' : 'small_park';
}

/** 根据垃圾处理用地连通块面积派生外观变体。 */
export function classifyWasteSiteVariant(connectedTiles: number): WasteSiteVariant {
  if (connectedTiles >= 16) return 'incinerator';
  if (connectedTiles >= 6) return 'sorting_station';
  return 'landfill';
}
