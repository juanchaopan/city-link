/**
 * 城市升级经验公式、经验里程碑、十级解锁目录与星级上限（客户端与服务端共用）。
 *
 * 严格纯整数与定点数运算，所有阈值、倍率与保底表均源自 `BalanceConfig`。
 */

import type { BuildingType, Climate, CreditSource } from '@city-link/protocol';
import { XP_LEVEL_MILESTONE_COUNT } from './codec-economy';
import { BALANCE_CONFIG_V1, BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig, RewardClimate } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, mulDivFloor } from './fixed-math';

/** 参与经验来源判定的资金入账来源（9 种服务端入账来源 + 税收 + 退款）。 */
export type XpMoneySource = CreditSource | 'tax' | 'refund';

/** 满意度五档字符串枚举（与数值档位 0..4 一一对应）。 */
export type SatisfactionTierName = 'very_poor' | 'poor' | 'neutral' | 'good' | 'very_good';

/** 支持数值档位（0..4）或字符串档位名作为经验计算输入。 */
export type SatisfactionTierInput = 0 | 1 | 2 | 3 | 4 | SatisfactionTierName;

/** 每小时经验增长输入。 */
export interface HourlyXpGainInput {
  readonly population: number;
  readonly satisfactionTier: SatisfactionTierInput;
  readonly money: number;
  readonly eligibleIncomeCents: number;
  readonly config?: BalanceConfig;
}

/** 每小时经验增长拆分输出。 */
export interface HourlyXpGain {
  readonly popXp: number;
  readonly moneyXp: number;
  readonly totalXp: number;
}

/** 解锁项所属大类（供建造托盘与 C5 / B3 展示分类）。 */
export type LevelUnlockKind =
  | 'road'
  | 'zone'
  | 'density'
  | 'utility'
  | 'public_service'
  | 'transport'
  | 'hub'
  | 'star_cap'
  | 'reward_building';

/** 单条城市等级解锁项定义。 */
export interface LevelUnlockItem {
  readonly id: string;
  readonly name: string;
  readonly kind: LevelUnlockKind;
  readonly unlockLevel: number;
  readonly climate: RewardClimate;
  readonly coastalOnly: boolean;
  /** 是否在 B3 升级仪式中高亮展示（次要或配套项设为 false，改由托盘“新”提示）。 */
  readonly showInRitual: boolean;
  readonly aliases?: readonly string[];
}

/** `listUnlocksAtLevel` 的筛选选项。 */
export interface ListUnlocksOptions {
  readonly climate?: Climate;
  readonly coastal?: boolean;
  readonly ritualOnly?: boolean;
}

const FULL_XP_MONEY_SOURCES: ReadonlySet<XpMoneySource> = new Set([
  'tax',
  'offline',
  'offline_double',
  'offline_extend',
  'toll',
]);

const ABOVE_FLOOR_XP_MONEY_SOURCES: ReadonlySet<XpMoneySource> = new Set([
  'ad_money',
  'free_grant',
]);

const INCOME_XP_DENOM = BPS_SCALE * CURRENCY_SUBUNIT_PER_YUAN;

function unlockItem(
  id: string,
  name: string,
  kind: LevelUnlockKind,
  unlockLevel: number,
  opts: {
    climate?: RewardClimate;
    coastalOnly?: boolean;
    showInRitual?: boolean;
    aliases?: readonly string[];
  } = {},
): LevelUnlockItem {
  return {
    id,
    name,
    kind,
    unlockLevel,
    climate: opts.climate ?? 'all',
    coastalOnly: opts.coastalOnly ?? false,
    showInRitual: opts.showInRitual ?? unlockLevel >= 2,
    ...(opts.aliases ? { aliases: opts.aliases } : {}),
  };
}

const FEATURE_UNLOCK_ITEMS: readonly LevelUnlockItem[] = [
  // 1 级基础项
  unlockItem('two_lane', '两车道', 'road', 1, { showInRitual: false }),
  unlockItem('residential', '低密度住宅', 'zone', 1, {
    showInRitual: false,
    aliases: ['zone_residential', 'zone_residential_low'],
  }),
  unlockItem('commercial', '低密度商业', 'zone', 1, {
    showInRitual: false,
    aliases: ['zone_commercial', 'zone_commercial_low'],
  }),
  unlockItem('industrial', '低密度工业', 'zone', 1, {
    showInRitual: false,
    aliases: ['zone_industrial', 'zone_industrial_low'],
  }),
  unlockItem('waterPlant', '水厂', 'utility', 1, {
    showInRitual: false,
    aliases: ['water_plant', 'water'],
  }),
  unlockItem('groundwaterPlant', '地下水厂', 'utility', 1, {
    showInRitual: false,
    aliases: ['groundwater_plant'],
  }),
  unlockItem('thermalPowerPlant', '火电厂', 'utility', 1, {
    showInRitual: false,
    aliases: ['thermal_power_plant', 'power'],
  }),

  // 2 级（仪式不展示内河码头，码头靠托盘“新”提示）
  unlockItem('four_lane', '四车道', 'road', 2),
  unlockItem('riverPort', '内河码头', 'hub', 2, {
    showInRitual: false,
    aliases: ['river_port'],
  }),
  unlockItem('agricultural', '农业', 'zone', 2, { aliases: ['agriculture', 'zone_agricultural'] }),
  unlockItem('elementarySchool', '小学', 'public_service', 2, { aliases: ['elementary_school'] }),
  unlockItem('policeStation', '派出所', 'public_service', 2, {
    aliases: ['police_station', 'police'],
  }),
  unlockItem('waste_site', '垃圾处理', 'utility', 2, {
    aliases: ['waste', 'wasteLand', 'waste_land'],
  }),

  // 3 级
  unlockItem('density_medium', '中密度', 'density', 3, { aliases: ['medium'] }),
  unlockItem('middleSchool', '中学', 'public_service', 3, { aliases: ['middle_school'] }),
  unlockItem('fireStation', '消防站', 'public_service', 3, { aliases: ['fire_station', 'fire'] }),
  unlockItem('rail', '铁路', 'transport', 3, { aliases: ['railTrack', 'rail_track'] }),
  unlockItem('railFreightStation', '铁路货运站', 'transport', 3, {
    showInRitual: false,
    aliases: ['rail_freight_station'],
  }),
  unlockItem('railPassengerStation', '铁路客运站', 'transport', 3, {
    showInRitual: false,
    aliases: ['rail_passenger_station'],
  }),
  unlockItem('star_2', '二星建筑', 'star_cap', 3),

  // 4 级
  unlockItem('bus', '公交', 'transport', 4, {
    aliases: ['busLine', 'bus_line', 'busStop', 'bus_stop'],
  }),
  unlockItem('hospital', '医院', 'public_service', 4),
  unlockItem('gasPlant', '燃气厂', 'utility', 4, { aliases: ['gas_plant', 'gas'] }),
  unlockItem('park', '公园', 'utility', 4, { aliases: ['small_park', 'plaza'] }),

  // 5 级
  unlockItem('star_3', '三星建筑', 'star_cap', 5),
  unlockItem('windPowerPlant', '风电场', 'utility', 5, { aliases: ['wind_power_plant'] }),
  unlockItem('solarPowerPlant', '太阳能电站', 'utility', 5, { aliases: ['solar_power_plant'] }),
  unlockItem('utility_tier_2', '二级公用事业厂', 'utility', 5),

  // 6 级
  unlockItem('density_high', '高密度', 'density', 6, { aliases: ['high'] }),
  unlockItem('metro', '地铁', 'transport', 6, { aliases: ['metroLine', 'metro_line'] }),
  unlockItem('metroStation', '地铁站', 'transport', 6, {
    showInRitual: false,
    aliases: ['metro_station'],
  }),
  unlockItem('utility_tier_3', '三级公用事业厂', 'utility', 6),

  // 7 级
  unlockItem('highway', '高速公路', 'road', 7, {
    aliases: ['highway_ground', 'highway_elevated'],
  }),
  unlockItem('interchange', '立交', 'road', 7),

  // 8 级
  unlockItem('domesticAirport', '国内机场', 'hub', 8, { aliases: ['domestic_airport'] }),
  unlockItem('star_4_res_com', '住宅商业四星', 'star_cap', 8),

  // 9 级
  unlockItem('internationalAirport', '国际机场', 'hub', 9, {
    aliases: ['international_airport'],
  }),
  unlockItem('star_4_ind', '工业四星', 'star_cap', 9),

  // 10 级（国际港仅沿海城市可用，内陆城市不展示）
  unlockItem('internationalPort', '国际港', 'hub', 10, {
    coastalOnly: true,
    aliases: ['international_port'],
  }),
];

const REWARD_UNLOCK_ITEMS: readonly LevelUnlockItem[] = BALANCE_CONFIG_V1.map.rewardBuildings.map(
  (reward) =>
    unlockItem(reward.id, reward.name, 'reward_building', reward.unlockLevel, {
      climate: reward.climate,
      showInRitual: true,
    }),
);

/** 完整十级解锁目录（功能解锁 + 30 座奖励建筑，与 `game-design.md` 第 11 节一一对应）。 */
export const LEVEL_UNLOCK_CATALOG: readonly LevelUnlockItem[] = Object.freeze([
  ...FEATURE_UNLOCK_ITEMS,
  ...REWARD_UNLOCK_ITEMS,
]);

const UNLOCK_BY_TARGET: ReadonlyMap<string, LevelUnlockItem> = (() => {
  const map = new Map<string, LevelUnlockItem>();
  for (const item of LEVEL_UNLOCK_CATALOG) {
    map.set(item.id, item);
    if (item.aliases) {
      for (const alias of item.aliases) {
        map.set(alias, item);
      }
    }
  }
  return map;
})();

/**
 * 按来源清单计算一笔入账中可折算升级经验的金额（整数分）。
 *
 * - 全额计入：`tax`、`offline`、`offline_double`、`offline_extend`、`toll`；
 * - 仅超出本级视频保底部分计入：`ad_money`、`free_grant`；
 * - 不计入（返回 0）：`opening`、`refund`、`level_reward`、`level_reward_double`。
 */
export function computeEligibleXpMoney(
  source: XpMoneySource,
  amount: number,
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const safeAmount = Math.trunc(amount);
  if (safeAmount <= 0) return 0;
  if (FULL_XP_MONEY_SOURCES.has(source)) return safeAmount;
  if (ABOVE_FLOOR_XP_MONEY_SOURCES.has(source)) {
    const floors = config.money.videoMoneyFloors;
    const idx = clampInt(Math.trunc(level) - 1, 0, floors.length - 1);
    const floor = floors[idx] ?? 0;
    return Math.max(0, safeAmount - floor);
  }
  return 0;
}

function resolveSatisfactionXpMultiplierBps(
  tier: SatisfactionTierInput,
  config: BalanceConfig,
): number {
  const m = config.experience.satisfactionXpMultipliersBps;
  if (tier === 0 || tier === 'very_poor') return m.veryPoor;
  if (tier === 1 || tier === 'poor') return m.poor;
  if (tier === 2 || tier === 'neutral') return m.neutral;
  if (tier === 3 || tier === 'good') return m.good;
  return m.veryGood;
}

/**
 * 计算单游戏小时的升级经验增量（人口项 + 可算经验资金项）。
 *
 * 资金为负或满意度为 `'very_poor'`（0）时人口项强制归零；资金项不受负资影响。
 */
export function computeHourlyXpGain(input: HourlyXpGainInput): HourlyXpGain {
  const cfg = input.config ?? BALANCE_CONFIG_V1;
  const safePop = Math.max(0, Math.trunc(input.population));
  const safeIncome = Math.max(0, Math.trunc(input.eligibleIncomeCents));
  const satMultBps = resolveSatisfactionXpMultiplierBps(input.satisfactionTier, cfg);
  const popXp =
    input.money < 0 || satMultBps <= 0
      ? 0
      : mulDivFloor(integerSqrt(safePop), satMultBps, BPS_SCALE);
  const moneyXp = mulDivFloor(safeIncome, cfg.experience.incomeXpRatePerYuanBps, INCOME_XP_DENOM);
  return { popXp, moneyXp, totalXp: popXp + moneyXp };
}

/**
 * 计算界面展示用的封顶经验值 `xp`：
 * 当前等级 `L < 9` 时溢出封顶在 `levelThresholds[L + 1]`（再下一级门槛）；`L >= 9` 时封顶在 `levelThresholds[9]`（10 级门槛）。
 */
export function capDisplayXp(
  xpTotal: number,
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const safeTotal = Math.max(0, Math.trunc(xpTotal));
  const clampedLevel = clampInt(Math.trunc(level), 1, 10);
  const capIndex = clampedLevel < 9 ? clampedLevel + 1 : 9;
  const cap = config.experience.levelThresholds[capIndex] ?? 0;
  return Math.min(safeTotal, cap);
}

/** 判断城市当前等级与累计经验是否已满足联网升级条件（满级 10 级返回 false）。 */
export function canCityLevelUp(
  level: number,
  xpTotal: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  const curLevel = Math.trunc(level);
  if (curLevel < 1 || curLevel >= 10) return false;
  const nextThreshold = config.experience.levelThresholds[curLevel];
  return nextThreshold !== undefined && xpTotal >= nextThreshold;
}

/**
 * 更新 1–10 级经验首次达标时刻表 `xpLevelAt`（下标 `L - 1` 对应 `L = 2..10` 级）。
 * 已记录过非 0 时刻的等级保持原值不变。
 */
export function updateXpLevelMilestones(
  xpLevelAt: readonly number[],
  xpTotal: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number[] {
  const safeNow = Math.max(0, Math.trunc(nowMs));
  const next = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, i) => xpLevelAt[i] ?? 0);
  for (let i = 1; i < XP_LEVEL_MILESTONE_COUNT; i++) {
    const threshold = config.experience.levelThresholds[i];
    if ((next[i] ?? 0) === 0 && threshold !== undefined && xpTotal >= threshold) {
      next[i] = safeNow;
    }
  }
  return next;
}

/** 按功能或建筑标识查询对应解锁条目（支持规范名与常见 snake_case 别名）。 */
export function getUnlockRequirement(targetId: string): LevelUnlockItem | undefined {
  return UNLOCK_BY_TARGET.get(targetId);
}

/** 列出指定等级的解锁项，支持按气候、沿海条件与“仅仪式展示”过滤。 */
export function listUnlocksAtLevel(
  level: number,
  options: ListUnlocksOptions = {},
): readonly LevelUnlockItem[] {
  const targetLevel = Math.trunc(level);
  return LEVEL_UNLOCK_CATALOG.filter((item) => {
    if (item.unlockLevel !== targetLevel) return false;
    if (
      options.climate !== undefined &&
      item.climate !== 'all' &&
      item.climate !== options.climate
    ) {
      return false;
    }
    if (options.coastal === false && item.coastalOnly) return false;
    if (options.ritualOnly === true && !item.showInRitual) return false;
    return true;
  });
}

/** 查询指定城市等级、分区类型（以及是否拥有生效农业科技园）下的最高允许星级。 */
export function getStarCapForCity(
  level: number,
  zoneType: BuildingType,
  hasAgriTechPark = false,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const idx = clampInt(Math.trunc(level) - 1, 0, 9);
  const exp = config.experience;
  if (zoneType === 'industrial') return exp.indStarCaps[idx] ?? 1;
  if (zoneType === 'agricultural') {
    const caps = hasAgriTechPark ? exp.agrStarCapsWithTechPark : exp.agrStarCaps;
    return caps[idx] ?? 1;
  }
  return exp.resComStarCaps[idx] ?? 1;
}
