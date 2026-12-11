/**
 * 全游戏 22 个建筑类别目录与确定性品种/造型挑选工具。
 *
 * 严格对应 `.docs/design/catalog.md` 第 3–6 节：
 * - 住宅（1 类）、商业（6 类：4 商场 + 2 办公）、工业（5 类）、农业（10 类）；
 * - 纯整数确定性混合算法，不依赖随机数与平台 API，客户端与服务端共享。
 */

import type { BuildingType, Climate, DensityTier } from '@city-link/protocol';
import { TERRAIN_MINERAL } from './terrain-view';

/** 住宅建筑类别键。 */
export type ResidentialCategory = 'residential';

/** 商场建筑类别键（按顾客收入星级服务，不直接对外出口）。 */
export type MallCategory = 'retail' | 'dining' | 'lifeService' | 'hospitality';

/** 办公建筑类别键（合并映射为 `officeService` 市场键）。 */
export type OfficeCategory = 'businessService' | 'fintech';

/** 商业建筑类别键（商场 + 办公共 6 类）。 */
export type CommercialCategory = MallCategory | OfficeCategory;

/** 工业建筑类别键（共 5 类）。 */
export type IndustrialCategory =
  'mineral' | 'buildingMaterial' | 'industrialGood' | 'consumerGood' | 'highTech';

/** 农业建筑类别键（共 10 类）。 */
export type AgriculturalCategory =
  | 'grain'
  | 'vegetable'
  | 'orchard'
  | 'tea'
  | 'cashCrop'
  | 'livestock'
  | 'pasture'
  | 'aquaculture'
  | 'greenhouse'
  | 'forestry';

/** 全部 22 个建筑类别联合类型。 */
export type BuildingCategory =
  ResidentialCategory | CommercialCategory | IndustrialCategory | AgriculturalCategory;

/** 污染档位。 */
export type PollutionLevel = 'none' | 'light' | 'medium' | 'heavy';

/** 本城市场与对外出口的 7 类商品/服务市场键。 */
export type MarketCommodityKey =
  | 'agriculture'
  | 'mineral'
  | 'buildingMaterial'
  | 'industrialGood'
  | 'consumerGood'
  | 'highTech'
  | 'officeService';

/** 工业偏好运输方式（仅影响视觉表现，不限制选路）。 */
export type PreferredTransportMode = 'road' | 'rail' | 'waterway' | 'air';

/** 地形偏好标签。 */
export type TerrainPreferenceTag =
  | 'flat'
  | 'slope'
  | 'hill'
  | 'waterEdge'
  | 'forestEdge'
  | 'awayFromResidential'
  | 'mineral'
  | 'any';

/** 住宅按密度与高低星（1–2★ / 3–4★）分档的品种名称表。 */
export interface ResidentialVarietyTable {
  readonly low: { readonly lowStars: readonly string[]; readonly highStars: readonly string[] };
  readonly medium: { readonly lowStars: readonly string[]; readonly highStars: readonly string[] };
  readonly high: { readonly lowStars: readonly string[]; readonly highStars: readonly string[] };
}

/** 单个建筑类别的完整目录定义。 */
export interface BuildingCategorySpec {
  readonly id: BuildingCategory;
  readonly name: string;
  readonly buildingType: BuildingType;
  readonly minStars: number;
  readonly maxStars: number;
  /** 仅农业有效：建成农业科技园后是否允许升至 3★。 */
  readonly agriTechParkCanReachStar3: boolean;
  readonly isMall: boolean;
  readonly isOffice: boolean;
  readonly isFoodFactory: boolean;
  readonly requiresMineralTile: boolean;
  readonly requiresPower: boolean;
  readonly pollution: PollutionLevel;
  /** 对应市场与出口商品键；住宅与商场为 null（不走货运/办公出口）。 */
  readonly marketKey: MarketCommodityKey | null;
  readonly preferredTransport: readonly PreferredTransportMode[];
  readonly climatePreference: readonly (Climate | 'all')[];
  readonly terrainPreference: readonly TerrainPreferenceTag[];
  /** 关联的农业类别（工业/商场靠对应农田时提高长出权重）。 */
  readonly relatedAgricultureCategories: readonly AgriculturalCategory[];
  /** 关联的下游工厂或商业类别（农业品种带动周边相关工厂）。 */
  readonly relatedDownstreamCategories: readonly BuildingCategory[];
  /** 常规平铺品种数组（用于无按星/按密度分档的类别，亦作为兜底列表）。 */
  readonly varieties: readonly string[];
  /** 按星级（1..4）分档的品种数组（商业与消费品使用）。 */
  readonly varietiesByStar?: Readonly<Partial<Record<1 | 2 | 3 | 4, readonly string[]>>>;
  /** 住宅专用按密度 × 低高星分档品种表。 */
  readonly residentialVarieties?: ResidentialVarietyTable;
}

/** 住宅分档品种表（严格对齐 catalog.md 第 3 节）。 */
export const RESIDENTIAL_VARIETIES: ResidentialVarietyTable = {
  low: {
    lowStars: ['平房', '农家小院', '联排小屋'],
    highStars: ['独栋别墅', '湖景别墅', '庄园'],
  },
  medium: {
    lowStars: ['多层公寓', '老式小区', '单位宿舍'],
    highStars: ['洋房', '花园小区', '酒店式公寓'],
  },
  high: {
    lowStars: ['高层住宅', '安置小区'],
    highStars: ['豪华公寓', '江景塔楼', '顶层复式'],
  },
};

const CONSUMER_GOOD_STAR1_VARIETIES = ['粮油加工坊', '小作坊', '手工作坊'] as const;
const CONSUMER_GOOD_STAR2_PLUS_VARIETIES = [
  '面粉厂',
  '米厂',
  '食品厂',
  '酒厂',
  '饮料厂',
  '乳品厂',
  '罐头厂',
  '纺织厂',
  '服装厂',
  '家具厂',
  '家电厂',
  '日化厂',
  '玩具厂',
] as const;

/** 消费品中属于食品类厂的品种集合（消耗农产品原料、靠农田加分）。 */
export const FOOD_FACTORY_VARIETY_NAMES: ReadonlySet<string> = new Set([
  '粮油加工坊',
  '面粉厂',
  '米厂',
  '食品厂',
  '酒厂',
  '饮料厂',
  '乳品厂',
  '罐头厂',
]);

interface CategorySpecOverrides {
  readonly id: BuildingCategory;
  readonly name: string;
  readonly buildingType: BuildingType;
  readonly minStars: number;
  readonly maxStars: number;
  readonly agriTechParkCanReachStar3?: boolean;
  readonly isMall?: boolean;
  readonly isOffice?: boolean;
  readonly isFoodFactory?: boolean;
  readonly requiresMineralTile?: boolean;
  readonly requiresPower?: boolean;
  readonly pollution?: PollutionLevel;
  readonly marketKey?: MarketCommodityKey | null;
  readonly preferredTransport?: readonly PreferredTransportMode[];
  readonly climatePreference?: readonly (Climate | 'all')[];
  readonly terrainPreference?: readonly TerrainPreferenceTag[];
  readonly relatedAgricultureCategories?: readonly AgriculturalCategory[];
  readonly relatedDownstreamCategories?: readonly BuildingCategory[];
  readonly varieties: readonly string[];
  readonly varietiesByStar?: Readonly<Partial<Record<1 | 2 | 3 | 4, readonly string[]>>>;
  readonly residentialVarieties?: ResidentialVarietyTable;
}

const CATEGORY_DEFAULTS = {
  agriTechParkCanReachStar3: false,
  isMall: false,
  isOffice: false,
  isFoodFactory: false,
  requiresMineralTile: false,
  pollution: 'none' as PollutionLevel,
  marketKey: null as MarketCommodityKey | null,
  preferredTransport: [] as readonly PreferredTransportMode[],
  climatePreference: ['all'] as readonly (Climate | 'all')[],
  terrainPreference: ['flat'] as readonly TerrainPreferenceTag[],
  relatedAgricultureCategories: [] as readonly AgriculturalCategory[],
  relatedDownstreamCategories: [] as readonly BuildingCategory[],
};

function defineCategory(spec: CategorySpecOverrides): BuildingCategorySpec {
  return {
    ...CATEGORY_DEFAULTS,
    requiresPower: spec.buildingType !== 'agricultural',
    ...spec,
  };
}

const COMMERCIAL_SPECS: readonly BuildingCategorySpec[] = [
  defineCategory({
    id: 'retail',
    name: '零售',
    buildingType: 'commercial',
    minStars: 1,
    maxStars: 2,
    isMall: true,
    relatedAgricultureCategories: ['greenhouse'],
    varieties: [
      '便利店',
      '杂货铺',
      '报刊亭',
      '水果店',
      '超市',
      '百货商场',
      '购物中心',
      '家居卖场',
      '电器城',
      '花卉市场',
    ],
    varietiesByStar: {
      1: ['便利店', '杂货铺', '报刊亭', '水果店'],
      2: ['超市', '百货商场', '购物中心', '家居卖场', '电器城', '花卉市场'],
    },
  }),
  defineCategory({
    id: 'dining',
    name: '餐饮',
    buildingType: 'commercial',
    minStars: 1,
    maxStars: 2,
    isMall: true,
    varieties: ['小吃店', '面馆', '早餐铺', '奶茶店', '餐厅', '火锅店', '咖啡馆', '美食街'],
    varietiesByStar: {
      1: ['小吃店', '面馆', '早餐铺', '奶茶店'],
      2: ['餐厅', '火锅店', '咖啡馆', '美食街'],
    },
  }),
  defineCategory({
    id: 'lifeService',
    name: '生活服务',
    buildingType: 'commercial',
    minStars: 1,
    maxStars: 2,
    isMall: true,
    varieties: [
      '理发店',
      '洗衣店',
      '药店',
      '维修铺',
      '健身房',
      '养老院',
      '幼儿园',
      '宠物医院',
      '驾校',
    ],
    varietiesByStar: {
      1: ['理发店', '洗衣店', '药店', '维修铺'],
      2: ['健身房', '养老院', '幼儿园', '宠物医院', '驾校'],
    },
  }),
  defineCategory({
    id: 'hospitality',
    name: '住宿文娱',
    buildingType: 'commercial',
    minStars: 2,
    maxStars: 4,
    isMall: true,
    varieties: [
      '快捷酒店',
      '电影院',
      'KTV',
      '网吧',
      '桌游馆',
      '星级酒店',
      '剧院',
      '主题餐厅',
      '温泉会所',
      '国际度假酒店',
      '大型演艺中心',
      '主题度假区',
    ],
    varietiesByStar: {
      2: ['快捷酒店', '电影院', 'KTV', '网吧', '桌游馆'],
      3: ['星级酒店', '剧院', '主题餐厅', '温泉会所'],
      4: ['国际度假酒店', '大型演艺中心', '主题度假区'],
    },
  }),
  defineCategory({
    id: 'businessService',
    name: '商务服务',
    buildingType: 'commercial',
    minStars: 1,
    maxStars: 4,
    isOffice: true,
    marketKey: 'officeService',
    varieties: [
      '中介',
      '打印店',
      '小事务所',
      '律师事务所',
      '会计师事务所',
      '广告公司',
      '设计公司',
      '咨询公司',
      '传媒公司',
      '企业总部',
      '跨国咨询',
      '国际律所',
    ],
    varietiesByStar: {
      1: ['中介', '打印店', '小事务所'],
      2: ['律师事务所', '会计师事务所', '广告公司'],
      3: ['设计公司', '咨询公司', '传媒公司'],
      4: ['企业总部', '跨国咨询', '国际律所'],
    },
  }),
  defineCategory({
    id: 'fintech',
    name: '金融科技',
    buildingType: 'commercial',
    minStars: 3,
    maxStars: 4,
    isOffice: true,
    marketKey: 'officeService',
    varieties: [
      '银行',
      '保险公司',
      '软件公司',
      '游戏公司',
      '投资银行',
      '证券交易所',
      '互联网总部',
      '研发中心',
    ],
    varietiesByStar: {
      3: ['银行', '保险公司', '软件公司', '游戏公司'],
      4: ['投资银行', '证券交易所', '互联网总部', '研发中心'],
    },
  }),
];

const INDUSTRIAL_SPECS: readonly BuildingCategorySpec[] = [
  defineCategory({
    id: 'mineral',
    name: '矿产',
    buildingType: 'industrial',
    minStars: 1,
    maxStars: 2,
    requiresMineralTile: true,
    pollution: 'heavy',
    marketKey: 'mineral',
    preferredTransport: ['rail', 'waterway'],
    terrainPreference: ['mineral'],
    varieties: ['采石场', '煤矿', '铁矿', '铜矿', '稀土矿', '选矿厂'],
  }),
  defineCategory({
    id: 'buildingMaterial',
    name: '建材',
    buildingType: 'industrial',
    minStars: 1,
    maxStars: 2,
    pollution: 'heavy',
    marketKey: 'buildingMaterial',
    preferredTransport: ['rail', 'waterway'],
    relatedAgricultureCategories: ['forestry'],
    varieties: ['砖瓦厂', '水泥厂', '玻璃厂', '木材加工厂', '预制件厂'],
  }),
  defineCategory({
    id: 'industrialGood',
    name: '工业品',
    buildingType: 'industrial',
    minStars: 2,
    maxStars: 3,
    pollution: 'medium',
    marketKey: 'industrialGood',
    preferredTransport: ['rail', 'waterway', 'road'],
    varieties: ['钢铁厂', '化工厂', '机械厂', '零件厂', '造纸厂', '塑料厂'],
  }),
  defineCategory({
    id: 'consumerGood',
    name: '消费品',
    buildingType: 'industrial',
    minStars: 1,
    maxStars: 4,
    isFoodFactory: true,
    pollution: 'light',
    marketKey: 'consumerGood',
    preferredTransport: ['road', 'air'],
    relatedAgricultureCategories: [
      'grain',
      'vegetable',
      'orchard',
      'tea',
      'cashCrop',
      'livestock',
      'pasture',
      'aquaculture',
    ],
    varieties: [...CONSUMER_GOOD_STAR1_VARIETIES, ...CONSUMER_GOOD_STAR2_PLUS_VARIETIES],
    varietiesByStar: {
      1: CONSUMER_GOOD_STAR1_VARIETIES,
      2: CONSUMER_GOOD_STAR2_PLUS_VARIETIES,
      3: CONSUMER_GOOD_STAR2_PLUS_VARIETIES,
      4: CONSUMER_GOOD_STAR2_PLUS_VARIETIES,
    },
  }),
  defineCategory({
    id: 'highTech',
    name: '高科技',
    buildingType: 'industrial',
    minStars: 3,
    maxStars: 4,
    pollution: 'none',
    marketKey: 'highTech',
    preferredTransport: ['air', 'road'],
    varieties: ['电子厂', '芯片厂', '医药厂', '新能源电池厂', '机器人厂', '航天零件厂'],
  }),
];

const AGRICULTURAL_SPECS: readonly BuildingCategorySpec[] = [
  defineCategory({
    id: 'grain',
    name: '粮食',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 1,
    agriTechParkCanReachStar3: true,
    marketKey: 'agriculture',
    terrainPreference: ['flat', 'waterEdge'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['稻田', '麦田', '玉米地'],
  }),
  defineCategory({
    id: 'vegetable',
    name: '蔬菜',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 1,
    marketKey: 'agriculture',
    terrainPreference: ['flat'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['菜地', '南瓜地', '土豆地'],
  }),
  defineCategory({
    id: 'orchard',
    name: '果园',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    agriTechParkCanReachStar3: true,
    marketKey: 'agriculture',
    terrainPreference: ['flat', 'slope'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['苹果园', '柑橘园', '葡萄园', '桃园'],
  }),
  defineCategory({
    id: 'tea',
    name: '茶园',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    agriTechParkCanReachStar3: true,
    marketKey: 'agriculture',
    climatePreference: ['temperate', 'hot'],
    terrainPreference: ['hill', 'slope'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['茶山', '咖啡园'],
  }),
  defineCategory({
    id: 'cashCrop',
    name: '经济作物',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    agriTechParkCanReachStar3: true,
    marketKey: 'agriculture',
    climatePreference: ['temperate', 'hot'],
    terrainPreference: ['flat'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['棉花田', '油菜花田', '甘蔗田', '向日葵田'],
  }),
  defineCategory({
    id: 'livestock',
    name: '养殖',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    pollution: 'light',
    marketKey: 'agriculture',
    terrainPreference: ['awayFromResidential'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['牛棚', '猪场', '养鸡场', '养蜂场'],
  }),
  defineCategory({
    id: 'pasture',
    name: '牧场',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    agriTechParkCanReachStar3: true,
    marketKey: 'agriculture',
    climatePreference: ['cold', 'temperate'],
    terrainPreference: ['slope', 'hill'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['草场', '羊群', '马场'],
  }),
  defineCategory({
    id: 'aquaculture',
    name: '水产',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 2,
    marketKey: 'agriculture',
    terrainPreference: ['waterEdge'],
    relatedDownstreamCategories: ['consumerGood'],
    varieties: ['鱼塘', '虾塘', '蟹塘'],
  }),
  defineCategory({
    id: 'greenhouse',
    name: '温室',
    buildingType: 'agricultural',
    minStars: 2,
    maxStars: 2,
    agriTechParkCanReachStar3: true,
    requiresPower: true,
    marketKey: 'agriculture',
    terrainPreference: ['any'],
    relatedDownstreamCategories: ['retail'],
    varieties: ['暖棚葡萄', '草莓大棚', '花卉温室'],
  }),
  defineCategory({
    id: 'forestry',
    name: '林场',
    buildingType: 'agricultural',
    minStars: 1,
    maxStars: 1,
    marketKey: 'agriculture',
    terrainPreference: ['hill', 'forestEdge'],
    relatedDownstreamCategories: ['buildingMaterial'],
    varieties: ['苗圃', '速生林'],
  }),
];

/** 全部 22 个建筑类别的有序目录数组。 */
export const BUILDING_CATEGORIES: readonly BuildingCategorySpec[] = [
  defineCategory({
    id: 'residential',
    name: '住宅',
    buildingType: 'residential',
    minStars: 1,
    maxStars: 4,
    varieties: [
      ...RESIDENTIAL_VARIETIES.low.lowStars,
      ...RESIDENTIAL_VARIETIES.low.highStars,
      ...RESIDENTIAL_VARIETIES.medium.lowStars,
      ...RESIDENTIAL_VARIETIES.medium.highStars,
      ...RESIDENTIAL_VARIETIES.high.lowStars,
      ...RESIDENTIAL_VARIETIES.high.highStars,
    ],
    residentialVarieties: RESIDENTIAL_VARIETIES,
  }),
  ...COMMERCIAL_SPECS,
  ...INDUSTRIAL_SPECS,
  ...AGRICULTURAL_SPECS,
];

/** 按类别 ID 索引的只读查找表。 */
export const BUILDING_CATEGORY_MAP: ReadonlyMap<string, BuildingCategorySpec> = new Map(
  BUILDING_CATEGORIES.map((spec) => [spec.id, spec]),
);

const CATEGORIES_BY_TYPE: Readonly<Record<BuildingType, readonly BuildingCategorySpec[]>> = {
  residential: BUILDING_CATEGORIES.filter((s) => s.buildingType === 'residential'),
  commercial: BUILDING_CATEGORIES.filter((s) => s.buildingType === 'commercial'),
  industrial: BUILDING_CATEGORIES.filter((s) => s.buildingType === 'industrial'),
  agricultural: BUILDING_CATEGORIES.filter((s) => s.buildingType === 'agricultural'),
};

/** 校验给定字符串是否为合法的 22 个建筑类别之一。 */
export function isValidBuildingCategory(category: string): category is BuildingCategory {
  return BUILDING_CATEGORY_MAP.has(category);
}

/** 查询类别定义，不存在时返回 undefined。 */
export function getBuildingCategorySpec(category: string): BuildingCategorySpec | undefined {
  return BUILDING_CATEGORY_MAP.get(category);
}

/** 校验类别是否属于指定建筑大类（住宅/商业/工业/农业）。 */
export function isCategoryForBuildingType(
  type: BuildingType,
  category: string,
): category is BuildingCategory {
  return BUILDING_CATEGORY_MAP.get(category)?.buildingType === type;
}

/** 按建筑大类列出其全部合法类别定义。 */
export function listCategoriesByBuildingType(type: BuildingType): readonly BuildingCategorySpec[] {
  return CATEGORIES_BY_TYPE[type];
}

/** 查询类别合法最小星级；未知类别返回 1。 */
export function getCategoryMinStars(category: string): number {
  return BUILDING_CATEGORY_MAP.get(category)?.minStars ?? 1;
}

/** 查询类别合法最大星级（含农业科技园 3★ 解锁规则）；未知类别返回 1。 */
export function getCategoryMaxStars(category: string, hasAgriTechPark = false): number {
  const spec = BUILDING_CATEGORY_MAP.get(category);
  if (!spec) return 1;
  if (hasAgriTechPark && spec.agriTechParkCanReachStar3) {
    return 3;
  }
  return spec.maxStars;
}

/** 判断商业类别是否属于商场（零售/餐饮/生活服务/住宿文娱）。 */
export function isMallCategory(category: string): boolean {
  return BUILDING_CATEGORY_MAP.get(category)?.isMall ?? false;
}

/** 判断商业类别是否属于办公（商务服务/金融科技）。 */
export function isOfficeCategory(category: string): boolean {
  return BUILDING_CATEGORY_MAP.get(category)?.isOffice ?? false;
}

/** 查询建筑类别对应的污染档位；未知类别返回 'none'。 */
export function getCategoryPollutionLevel(category: string): PollutionLevel {
  return BUILDING_CATEGORY_MAP.get(category)?.pollution ?? 'none';
}

/**
 * 查询建筑类别对应的市场与出口商品键：
 * - 办公两类 → `officeService`；
 * - 农田十类 → `agriculture`；
 * - 工业五类 → 原类别名；
 * - 住宅与商场 → `null`（不出口）。
 */
export function getCategoryMarketKey(category: string): MarketCommodityKey | null {
  return BUILDING_CATEGORY_MAP.get(category)?.marketKey ?? null;
}

/** 拼接协议 v6 `exportSupply` 的 `category:star` 键。 */
export function formatExportSupplyKey(marketKey: MarketCommodityKey, stars: number): string {
  const clamped = stars < 1 ? 1 : stars > 4 ? 4 : Math.trunc(stars);
  return `${marketKey}:${String(clamped)}`;
}

function clampStarKey(stars: number): 1 | 2 | 3 | 4 {
  const clamped = stars < 1 ? 1 : stars > 4 ? 4 : Math.trunc(stars);
  return clamped as 1 | 2 | 3 | 4;
}

function resolveVarietiesByStar(
  spec: BuildingCategorySpec,
  stars: number,
): readonly string[] | undefined {
  const byStar = spec.varietiesByStar;
  if (!byStar) return undefined;
  const exact = byStar[clampStarKey(stars)];
  if (exact && exact.length > 0) return exact;
  const fallbackKey = clampStarKey(stars < spec.minStars ? spec.minStars : spec.maxStars);
  return byStar[fallbackKey];
}

/** 读取指定建筑（类别 × 密度 × 星级）对应的品种中文名数组。 */
export function getVarietiesForBuilding(
  category: string,
  density: DensityTier,
  stars: number,
): readonly string[] {
  const spec = BUILDING_CATEGORY_MAP.get(category);
  if (!spec) return [];
  if (spec.residentialVarieties) {
    const tier = spec.residentialVarieties[density];
    return stars >= 3 ? tier.highStars : tier.lowStars;
  }
  const byStar = resolveVarietiesByStar(spec, stars);
  return byStar && byStar.length > 0 ? byStar : spec.varieties;
}

/** 读取指定建筑的品种中文名（越界时按数组长度取模）。 */
export function getBuildingVarietyName(
  category: string,
  density: DensityTier,
  stars: number,
  variant: number,
): string {
  const list = getVarietiesForBuilding(category, density, stars);
  if (list.length === 0) return category;
  const idx = ((Math.trunc(variant) % list.length) + list.length) % list.length;
  return list[idx] ?? category;
}

/** 判断指定建筑品种是否属于食品类消费品工厂。 */
export function isFoodFactoryVariety(
  category: string,
  density: DensityTier,
  stars: number,
  variant: number,
): boolean {
  if (category !== 'consumerGood') return false;
  return FOOD_FACTORY_VARIETY_NAMES.has(getBuildingVarietyName(category, density, stars, variant));
}

/** 纯 32 位无符号整数确定性混合函数（Murmur3 fmix32，零浮点运算）。 */
export function mixSeed32(seed: number): number {
  let h = seed >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** 构造一栋楼某次生长的确定性 32 位随机种子（`citySeed ^ buildingId ^ growthCount` 混合）。 */
export function deriveBuildingSeed(
  citySeed: number,
  buildingId: number,
  growthCount: number,
): number {
  const mixed1 = mixSeed32((citySeed >>> 0) ^ Math.imul(buildingId >>> 0, 0x9e3779b1));
  return mixSeed32(mixed1 ^ Math.imul((growthCount + 1) >>> 0, 0x7f4a7c15));
}

/** 建筑确定性品种与造型挑选输入。 */
export interface PickBuildingVariantInput {
  readonly citySeed: number;
  readonly buildingId: number;
  readonly growthCount: number;
  readonly category: BuildingCategory;
  readonly density: DensityTier;
  readonly stars: number;
  /** 矿产类可选传入地块矿种编号（1..6）以匹配对应矿场品种。 */
  readonly terrainMineral?: number;
}

/** 建筑确定性品种与造型挑选结果。 */
export interface PickedBuildingVariant {
  readonly variant: number;
  readonly styleSeed: number;
  readonly varietyName: string;
}

function resolveMineralVariantIndex(
  terrainMineral: number | undefined,
  count: number,
): number | null {
  if (terrainMineral === undefined || count <= 0) return null;
  if (terrainMineral === TERRAIN_MINERAL.STONE) return 0 % count;
  if (terrainMineral === TERRAIN_MINERAL.COAL) return 1 % count;
  if (terrainMineral === TERRAIN_MINERAL.IRON) return 2 % count;
  if (terrainMineral === TERRAIN_MINERAL.COPPER) return 3 % count;
  if (terrainMineral === TERRAIN_MINERAL.RARE) return 4 % count;
  if (terrainMineral === TERRAIN_MINERAL.MIXED) return 5 % count;
  return null;
}

/** 确定性挑选建筑品种编号、造型种子与中文品种名。 */
export function pickBuildingVariantAndStyle(
  input: PickBuildingVariantInput,
): PickedBuildingVariant {
  const baseSeed = deriveBuildingSeed(input.citySeed, input.buildingId, input.growthCount);
  const styleSeed = mixSeed32(baseSeed ^ 0x27d4eb2d);
  const varieties = getVarietiesForBuilding(input.category, input.density, input.stars);
  if (varieties.length === 0) {
    return { variant: 0, styleSeed, varietyName: input.category };
  }
  const mineralIdx =
    input.category === 'mineral'
      ? resolveMineralVariantIndex(input.terrainMineral, varieties.length)
      : null;
  const variant = mineralIdx ?? baseSeed % varieties.length;
  return {
    variant,
    styleSeed,
    varietyName: varieties[variant] ?? input.category,
  };
}
