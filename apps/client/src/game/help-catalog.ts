/**
 * J4 帮助页 12 个系统完整目录与 C5 / 建造托盘 `?` 入口映射表。
 *
 * 严格遵循 `.docs/design/my-city-end-and-account.md` 第 1.5 节：
 * 每页由程序化矢量示意图标识、精确 3 步无具体数值图解步骤与相关系统页跳转组成。
 */

import { getUnlockRequirement, REWARD_BUILDINGS_V1 } from '@city-link/sim';

/** 12 页帮助系统标准标识。 */
export type HelpPageId =
  | 'roads'
  | 'zones'
  | 'services'
  | 'utilities'
  | 'transit'
  | 'rail'
  | 'highways'
  | 'waterway'
  | 'air_port'
  | 'borders'
  | 'economy'
  | 'rewards';

/** 单条图解步骤（图标标识 + 无具体数值的一句话说明）。 */
export interface HelpStepItem {
  readonly icon: string;
  readonly text: string;
}

/** 单页帮助完整定义。 */
export interface HelpPageDefinition {
  readonly id: HelpPageId;
  readonly title: string;
  readonly diagramKind: HelpPageId;
  readonly steps: readonly [HelpStepItem, HelpStepItem, HelpStepItem];
  readonly relatedIds: readonly HelpPageId[];
}

/** 12 页帮助系统固定展示顺序。 */
export const HELP_PAGE_ORDER: readonly HelpPageId[] = [
  'roads',
  'zones',
  'services',
  'utilities',
  'transit',
  'rail',
  'highways',
  'waterway',
  'air_port',
  'borders',
  'economy',
  'rewards',
];

/** 12 页完整系统帮助目录。 */
export const HELP_CATALOG: readonly HelpPageDefinition[] = [
  {
    id: 'roads',
    title: '道路与路口',
    diagramKind: 'roads',
    steps: [
      { icon: 'road_drag', text: '选道路沿八个方向拖出路网，过坡过河自动造坡道和桥' },
      { icon: 'junction_toggle', text: '路网交汇自动成路口，点路口可切换红绿灯或环岛' },
      { icon: 'road_upgrade', text: '选更高等级直接画在旧路上即可原地升级' },
    ],
    relatedIds: ['zones', 'highways', 'transit'],
  },
  {
    id: 'zones',
    title: '分区与建筑',
    diagramKind: 'zones',
    steps: [
      { icon: 'zone_brush', text: '选分区和密度上限，沿路拖出矩形即可划区' },
      { icon: 'building_grow', text: '贴路且有水电时楼会自动长出来，星级随人才和市场提升' },
      { icon: 'density_upgrade', text: '重刷更高密度补差价升级，换分区或盖设施会自动征收旧楼' },
    ],
    relatedIds: ['roads', 'utilities', 'economy'],
  },
  {
    id: 'services',
    title: '公共服务',
    diagramKind: 'services',
    steps: [
      { icon: 'service_radius', text: '公共服务要贴路建造，圆圈覆盖到的住宅才会获得加分' },
      { icon: 'school_waste', text: '小学和中学依次培养人才，垃圾用地按面积处理全城垃圾' },
      { icon: 'service_budget', text: '点设施可分项调预算，刚解锁的服务有短暂缓冲期' },
    ],
    relatedIds: ['zones', 'utilities', 'rewards'],
  },
  {
    id: 'utilities',
    title: '水电燃气',
    diagramKind: 'utilities',
    steps: [
      { icon: 'utility_site', text: '水厂建在水边，无水区建地下水厂；风电建在丘陵或海边' },
      { icon: 'utility_pipe', text: '管线沿相连的路网自动送达，互不连通的片区要各建厂' },
      { icon: 'utility_upgrade', text: '选更高级或更干净的厂直接盖在原厂上即可原地换建' },
    ],
    relatedIds: ['roads', 'zones', 'services'],
  },
  {
    id: 'transit',
    title: '公交与地铁',
    diagramKind: 'transit',
    steps: [
      { icon: 'bus_loop', text: '选公交依次点路面放站，点回首站成环线，不走高速和匝道' },
      { icon: 'metro_transfer', text: '地铁在地下穿楼过河不堵车，两条线交汇的站自动成换乘站' },
      { icon: 'commute_flow', text: '合理设站可分流车流，减轻道路拥堵并缩短通勤' },
    ],
    relatedIds: ['roads', 'rail', 'highways'],
  },
  {
    id: 'rail',
    title: '铁路与货运站',
    diagramKind: 'rail',
    steps: [
      { icon: 'rail_drag', text: '解锁后拖出八方向铁路，跨过普通路自动做平交道口' },
      { icon: 'rail_station', text: '在笔直铁轨旁放货运站装货，放客运站接邻居火车客人' },
      { icon: 'rail_border', text: '把铁路修到边界接上邻居，城里的货就能卖到别的城市' },
    ],
    relatedIds: ['borders', 'highways', 'waterway'],
  },
  {
    id: 'highways',
    title: '高速公路与匝道',
    diagramKind: 'highways',
    steps: [
      { icon: 'highway_ramp', text: '高速可修地面或高架，普通路拉到高速边松手自动出匝道' },
      { icon: 'interchange_swap', text: '两条高速相交自动套用立交模板，左右滑可切换样式' },
      { icon: 'highway_border', text: '高速不和普通路平交，修到边界可连通邻居和跨地区口岸' },
    ],
    relatedIds: ['roads', 'borders', 'rail'],
  },
  {
    id: 'waterway',
    title: '内河码头与水运',
    diagramKind: 'waterway',
    steps: [
      { icon: 'river_port', text: '把内河码头建在能通航的河岸平地并贴着路' },
      { icon: 'cargo_barge', text: '货船沿天然河网自动连通本地区城市并能直出地区' },
      { icon: 'water_fallback', text: '即使邻居没接陆路，水运也是谁也挡不住的保底通道' },
    ],
    relatedIds: ['rail', 'air_port', 'borders'],
  },
  {
    id: 'air_port',
    title: '机场与国际港',
    diagramKind: 'air_port',
    steps: [
      { icon: 'domestic_air', text: '国内机场把高价值货物、办公服务和远途游客接往外地区' },
      { icon: 'intl_air', text: '把国际机场直接盖在国内机场上原地升级，开通海外市场' },
      { icon: 'intl_port', text: '沿海城市满级后建国际港，享受更低折扣把货销往海外' },
    ],
    relatedIds: ['waterway', 'economy', 'rewards'],
  },
  {
    id: 'borders',
    title: '边界接口与线头',
    diagramKind: 'borders',
    steps: [
      { icon: 'border_stub', text: '只有高速和铁路能修到边界，且必须连到城里主路网' },
      { icon: 'border_deadline', text: '邻居线头对着你时点“去接上”，在期限内接通才不会结束城市' },
      { icon: 'border_toll', text: '两边接好的口岸能出地区，过境货物还会为你带来过路费' },
    ],
    relatedIds: ['rail', 'highways', 'waterway'],
  },
  {
    id: 'economy',
    title: '城市经济与税收',
    diagramKind: 'economy',
    steps: [
      { icon: 'tax_income', text: '税收每小时自动入账，维护费按小时扣减，点资金可看来源' },
      { icon: 'tax_slider', text: '造好市政厅后可分四类调税率，高税会压低满意度和生长' },
      { icon: 'redline_save', text: '资金跌破红线进入破产保护，可通过调支或看视频快速补钱' },
    ],
    relatedIds: ['zones', 'services', 'rewards'],
  },
  {
    id: 'rewards',
    title: '奖励建筑与等级',
    diagramKind: 'rewards',
    steps: [
      { icon: 'xp_badge', text: '人口和入账持续涨经验，经验满后点发光徽章触发升级仪式' },
      { icon: 'reward_trophy', text: '每种奖励建筑可建一座，能提升满意度、环境、吸引游客或提效' },
      { icon: 'max_level_new', text: '满级后可继续经营，也能随时结束这座城带着城名开新城' },
    ],
    relatedIds: ['economy', 'services', 'zones'],
  },
];

const HELP_PAGE_MAP: ReadonlyMap<HelpPageId, HelpPageDefinition> = new Map(
  HELP_CATALOG.map((page) => [page.id, page]),
);

const REWARD_ID_SET: ReadonlySet<string> = new Set(REWARD_BUILDINGS_V1.map((item) => item.id));

const BUILD_TOOL_TO_HELP_PAGE: Readonly<Record<string, HelpPageId>> = {
  // 道路与清森林
  roads: 'roads',
  two_lane: 'roads',
  four_lane: 'roads',
  roundabout: 'roads',
  traffic_light: 'roads',
  clear_forest: 'roads',
  demolish: 'roads',
  // 高速公路与立交
  highways: 'highways',
  highway: 'highways',
  highway_ground: 'highways',
  highway_elevated: 'highways',
  interchange: 'highways',
  ramp: 'highways',
  // 铁路与货运/客运站
  rail: 'rail',
  rail_track: 'rail',
  railTrack: 'rail',
  rail_freight_station: 'rail',
  railFreightStation: 'rail',
  rail_passenger_station: 'rail',
  railPassengerStation: 'rail',
  // 分区与公园
  zones: 'zones',
  parks: 'zones',
  zone_residential: 'zones',
  zone_commercial: 'zones',
  zone_industrial: 'zones',
  zone_agriculture: 'zones',
  zone_agricultural: 'zones',
  residential: 'zones',
  commercial: 'zones',
  industrial: 'zones',
  agricultural: 'zones',
  agriculture: 'zones',
  park: 'zones',
  small_park: 'zones',
  plaza: 'zones',
  // 公共服务与垃圾用地
  services: 'services',
  police_station: 'services',
  policeStation: 'services',
  police: 'services',
  fire_station: 'services',
  fireStation: 'services',
  fire: 'services',
  hospital: 'services',
  elementary_school: 'services',
  elementarySchool: 'services',
  middle_school: 'services',
  middleSchool: 'services',
  waste_land: 'services',
  waste_site: 'services',
  wasteLand: 'services',
  waste: 'services',
  // 水电燃气（全部三级）
  utilities: 'utilities',
  water_plant: 'utilities',
  water_plant_2: 'utilities',
  water_plant_3: 'utilities',
  waterPlant: 'utilities',
  water: 'utilities',
  groundwater_plant: 'utilities',
  groundwater_plant_2: 'utilities',
  groundwater_plant_3: 'utilities',
  groundwaterPlant: 'utilities',
  thermal_power_plant: 'utilities',
  thermal_power_plant_2: 'utilities',
  thermal_power_plant_3: 'utilities',
  thermalPowerPlant: 'utilities',
  power: 'utilities',
  wind_power_plant: 'utilities',
  wind_power_plant_2: 'utilities',
  wind_power_plant_3: 'utilities',
  windPowerPlant: 'utilities',
  solar_power_plant: 'utilities',
  solar_power_plant_2: 'utilities',
  solar_power_plant_3: 'utilities',
  solarPowerPlant: 'utilities',
  gas_plant: 'utilities',
  gas_plant_2: 'utilities',
  gas_plant_3: 'utilities',
  gasPlant: 'utilities',
  gas: 'utilities',
  // 公交与地铁
  transit: 'transit',
  bus: 'transit',
  bus_line: 'transit',
  busLine: 'transit',
  bus_stop: 'transit',
  busStop: 'transit',
  metro: 'transit',
  metro_line: 'transit',
  metroLine: 'transit',
  metro_station: 'transit',
  metroStation: 'transit',
  // 内河码头与水运
  waterway: 'waterway',
  river_port: 'waterway',
  riverPort: 'waterway',
  // 机场与国际港
  hubs: 'air_port',
  air_port: 'air_port',
  domestic_airport: 'air_port',
  domesticAirport: 'air_port',
  international_airport: 'air_port',
  internationalAirport: 'air_port',
  international_port: 'air_port',
  internationalPort: 'air_port',
  // 边界接口与线头
  borders: 'borders',
  border: 'borders',
  border_port: 'borders',
  gateway: 'borders',
  // 经济与奖励
  economy: 'economy',
  tax: 'economy',
  money: 'economy',
  rewards: 'rewards',
};

const UNLOCK_ID_TO_HELP_PAGE: Readonly<Record<string, HelpPageId>> = {
  density_medium: 'zones',
  density_high: 'zones',
  medium: 'zones',
  high: 'zones',
  star_2: 'zones',
  star_3: 'zones',
  star_4_res_com: 'zones',
  star_4_ind: 'zones',
  utility_tier_2: 'utilities',
  utility_tier_3: 'utilities',
};

/** 按页码 ID 获取帮助页定义。 */
export function getHelpPage(id: HelpPageId): HelpPageDefinition {
  const page = HELP_PAGE_MAP.get(id);
  if (!page) {
    throw new Error(`未知帮助页标识：${id}`);
  }
  return page;
}

/** 将建造托盘卡片 ID、激活工具 ID、分类 ID 或奖励建筑 ID 映射到对应的 J4 帮助页。 */
export function resolveHelpPageForBuildTool(toolIdOrCategory: string): HelpPageId {
  if (toolIdOrCategory.startsWith('reward:')) return 'rewards';
  if (REWARD_ID_SET.has(toolIdOrCategory)) return 'rewards';
  const direct = BUILD_TOOL_TO_HELP_PAGE[toolIdOrCategory];
  if (direct) return direct;
  if (toolIdOrCategory.startsWith('zone_')) return 'zones';
  if (toolIdOrCategory.includes('_plant')) return 'utilities';
  return 'roads';
}

/** 将 C5 等级解锁项 ID（含别名与 30 座奖励建筑）映射到对应的 J4 帮助页。 */
export function resolveHelpPageForUnlockItem(unlockId: string): HelpPageId {
  const explicit = UNLOCK_ID_TO_HELP_PAGE[unlockId] ?? BUILD_TOOL_TO_HELP_PAGE[unlockId];
  if (explicit) return explicit;
  if (unlockId.startsWith('reward:') || REWARD_ID_SET.has(unlockId)) return 'rewards';

  const req = getUnlockRequirement(unlockId);
  if (req) {
    if (req.kind === 'reward_building') return 'rewards';
    const canonical = UNLOCK_ID_TO_HELP_PAGE[req.id] ?? BUILD_TOOL_TO_HELP_PAGE[req.id];
    if (canonical) return canonical;
  }
  return 'rewards';
}
