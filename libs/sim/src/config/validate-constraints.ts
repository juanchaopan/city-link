import { BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './balance-v1';
import type {
  BalanceConfig,
  CostAndMaintenance,
  DensityTierValues,
  LotDimensionRange,
  RewardBuildingConfig,
  RewardModifierType,
  SatisfactionTierValues,
  TieredPolicyBps,
  Tuple3,
  ValidationResult,
} from './types';
import { formatSafePreview, intDiv, integerSqrt, ValidationCollector } from './validate-helpers';

const PLAYABLE_CLIMATES = ['cold', 'temperate', 'hot'] as const;
const LOW_MAINT_REWARD_IDS = ['city_hall', 'library', 'vocational_college'] as const;
const MAX_FULL_CITY_BUILDINGS = 10_000;
const ZONED_LAND_RATIO_BPS = 4_500;
const SERVICE_COVERAGE_RATIO_BPS = 9_000;
const REF_MAINT_TOLERANCE_BPS = 500;

type ReferenceSatTier = 'neutral' | 'good';

interface ReferenceLevelProfile {
  readonly level: number;
  readonly population: number;
  readonly avgStarBps: number;
  readonly waterwayStarBps: number;
  readonly employmentRateBps: number;
  readonly satTier: ReferenceSatTier;
  readonly twoLane: number;
  readonly fourLane: number;
  readonly hwGround: number;
  readonly hwElevated: number;
  readonly ramps: number;
  readonly interchanges: number;
  readonly railTrack: number;
  readonly railFreight: number;
  readonly railPassenger: number;
  readonly busStops: number;
  readonly busLines: number;
  readonly metroStations: number;
  readonly metroLines: number;
  readonly parks: number;
  readonly wasteTiles: number;
  readonly waterTiers: Tuple3<number>;
  readonly coalTiers: Tuple3<number>;
  readonly windTiers: Tuple3<number>;
  readonly gasTiers: Tuple3<number>;
  readonly police: number;
  readonly fire: number;
  readonly hospital: number;
  readonly elementary: number;
  readonly middle: number;
  readonly riverPorts: number;
  readonly domesticAirports: number;
  readonly internationalAirports: number;
  readonly internationalPorts: number;
  readonly lowZoneTiles: number;
  readonly medZoneTiles: number;
  readonly highZoneTiles: number;
}

type ProfileInit = Pick<
  ReferenceLevelProfile,
  'level' | 'population' | 'avgStarBps' | 'waterwayStarBps' | 'employmentRateBps' | 'satTier'
> &
  Partial<ReferenceLevelProfile>;

const ZERO_TIERS: Tuple3<number> = [0, 0, 0];

function makeProfile(init: ProfileInit): ReferenceLevelProfile {
  return {
    twoLane: 0,
    fourLane: 0,
    hwGround: 0,
    hwElevated: 0,
    ramps: 0,
    interchanges: 0,
    railTrack: 0,
    railFreight: 0,
    railPassenger: 0,
    busStops: 0,
    busLines: 0,
    metroStations: 0,
    metroLines: 0,
    parks: 0,
    wasteTiles: 0,
    waterTiers: ZERO_TIERS,
    coalTiers: ZERO_TIERS,
    windTiers: ZERO_TIERS,
    gasTiers: ZERO_TIERS,
    police: 0,
    fire: 0,
    hospital: 0,
    elementary: 0,
    middle: 0,
    riverPorts: 0,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 0,
    medZoneTiles: 0,
    highZoneTiles: 0,
    ...init,
  };
}

/** 1–10 级参照玩家设施规模快照（严格按解锁表，用于配置驱动的收支与约束核算）。 */
const REFERENCE_PROFILES: readonly ReferenceLevelProfile[] = [
  makeProfile({
    level: 1,
    population: 140,
    avgStarBps: 10_000,
    waterwayStarBps: 10_000,
    employmentRateBps: 8_500,
    satTier: 'neutral',
    twoLane: 60,
    waterTiers: [1, 0, 0],
    coalTiers: [1, 0, 0],
    lowZoneTiles: 110,
  }),
  makeProfile({
    level: 2,
    population: 520,
    avgStarBps: 10_000,
    waterwayStarBps: 10_000,
    employmentRateBps: 8_800,
    satTier: 'neutral',
    twoLane: 140,
    fourLane: 40,
    waterTiers: [2, 0, 0],
    coalTiers: [2, 0, 0],
    elementary: 1,
    police: 1,
    wasteTiles: 12,
    lowZoneTiles: 280,
  }),
  makeProfile({
    level: 3,
    population: 1_500,
    avgStarBps: 15_000,
    waterwayStarBps: 12_500,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 320,
    fourLane: 160,
    waterTiers: [4, 0, 0],
    coalTiers: [4, 0, 0],
    elementary: 2,
    middle: 1,
    police: 2,
    fire: 2,
    wasteTiles: 30,
    riverPorts: 1,
    railTrack: 80,
    railFreight: 1,
    lowZoneTiles: 400,
    medZoneTiles: 260,
  }),
  makeProfile({
    level: 4,
    population: 3_600,
    avgStarBps: 18_000,
    waterwayStarBps: 14_500,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 520,
    fourLane: 360,
    parks: 120,
    waterTiers: [6, 0, 0],
    coalTiers: [6, 0, 0],
    gasTiers: [2, 0, 0],
    elementary: 4,
    middle: 2,
    police: 4,
    fire: 4,
    hospital: 2,
    wasteTiles: 60,
    riverPorts: 1,
    railTrack: 140,
    railFreight: 1,
    railPassenger: 1,
    busStops: 18,
    busLines: 180,
    lowZoneTiles: 500,
    medZoneTiles: 700,
  }),
  makeProfile({
    level: 5,
    population: 7_800,
    avgStarBps: 23_000,
    waterwayStarBps: 17_500,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 800,
    fourLane: 600,
    parks: 250,
    waterTiers: [0, 3, 0],
    coalTiers: [0, 2, 0],
    windTiers: [0, 2, 0],
    gasTiers: [0, 2, 0],
    elementary: 5,
    middle: 3,
    police: 5,
    fire: 5,
    hospital: 3,
    wasteTiles: 110,
    riverPorts: 2,
    railTrack: 200,
    railFreight: 2,
    railPassenger: 1,
    busStops: 30,
    busLines: 300,
    lowZoneTiles: 600,
    medZoneTiles: 1_500,
  }),
  makeProfile({
    level: 6,
    population: 16_000,
    avgStarBps: 26_000,
    waterwayStarBps: 19_000,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 1_200,
    fourLane: 1_000,
    parks: 450,
    waterTiers: [0, 0, 2],
    windTiers: [0, 0, 2],
    gasTiers: [0, 0, 2],
    elementary: 9,
    middle: 6,
    police: 9,
    fire: 9,
    hospital: 5,
    wasteTiles: 200,
    riverPorts: 2,
    railTrack: 280,
    railFreight: 2,
    railPassenger: 2,
    busStops: 54,
    busLines: 540,
    metroStations: 4,
    metroLines: 120,
    lowZoneTiles: 600,
    medZoneTiles: 1_800,
    highZoneTiles: 600,
  }),
  makeProfile({
    level: 7,
    population: 30_000,
    avgStarBps: 28_500,
    waterwayStarBps: 20_000,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 1_800,
    fourLane: 1_500,
    hwGround: 260,
    hwElevated: 120,
    interchanges: 2,
    ramps: 16,
    parks: 700,
    waterTiers: [0, 0, 5],
    windTiers: [0, 0, 5],
    gasTiers: [0, 0, 4],
    elementary: 15,
    middle: 11,
    police: 15,
    fire: 15,
    hospital: 9,
    wasteTiles: 350,
    riverPorts: 2,
    railTrack: 360,
    railFreight: 3,
    railPassenger: 2,
    busStops: 84,
    busLines: 840,
    metroStations: 10,
    metroLines: 300,
    lowZoneTiles: 600,
    medZoneTiles: 2_200,
    highZoneTiles: 1_600,
  }),
  makeProfile({
    level: 8,
    population: 52_000,
    avgStarBps: 31_500,
    waterwayStarBps: 21_000,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 2_600,
    fourLane: 2_200,
    hwGround: 420,
    hwElevated: 240,
    interchanges: 4,
    ramps: 28,
    parks: 1_000,
    waterTiers: [0, 0, 8],
    windTiers: [0, 0, 8],
    gasTiers: [0, 0, 6],
    elementary: 24,
    middle: 18,
    police: 24,
    fire: 24,
    hospital: 15,
    wasteTiles: 550,
    riverPorts: 3,
    railTrack: 460,
    railFreight: 3,
    railPassenger: 3,
    busStops: 126,
    busLines: 1_260,
    metroStations: 18,
    metroLines: 540,
    domesticAirports: 1,
    lowZoneTiles: 600,
    medZoneTiles: 2_600,
    highZoneTiles: 3_200,
  }),
  makeProfile({
    level: 9,
    population: 80_000,
    avgStarBps: 35_500,
    waterwayStarBps: 22_000,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 3_600,
    fourLane: 3_000,
    hwGround: 650,
    hwElevated: 400,
    interchanges: 6,
    ramps: 44,
    parks: 1_400,
    waterTiers: [0, 0, 12],
    windTiers: [0, 0, 12],
    gasTiers: [0, 0, 9],
    elementary: 36,
    middle: 28,
    police: 36,
    fire: 36,
    hospital: 24,
    wasteTiles: 850,
    riverPorts: 3,
    railTrack: 560,
    railFreight: 4,
    railPassenger: 3,
    busStops: 180,
    busLines: 1_800,
    metroStations: 30,
    metroLines: 900,
    internationalAirports: 1,
    lowZoneTiles: 600,
    medZoneTiles: 3_000,
    highZoneTiles: 5_200,
  }),
  makeProfile({
    level: 10,
    population: 115_000,
    avgStarBps: 38_000,
    waterwayStarBps: 22_500,
    employmentRateBps: 9_000,
    satTier: 'good',
    twoLane: 5_000,
    fourLane: 4_200,
    hwGround: 900,
    hwElevated: 600,
    interchanges: 8,
    ramps: 60,
    parks: 2_000,
    waterTiers: [0, 0, 18],
    windTiers: [0, 0, 18],
    gasTiers: [0, 0, 14],
    elementary: 52,
    middle: 42,
    police: 52,
    fire: 52,
    hospital: 36,
    wasteTiles: 1_300,
    riverPorts: 3,
    railTrack: 700,
    railFreight: 5,
    railPassenger: 4,
    busStops: 260,
    busLines: 2_600,
    metroStations: 48,
    metroLines: 1_440,
    internationalAirports: 1,
    internationalPorts: 1,
    lowZoneTiles: 600,
    medZoneTiles: 3_500,
    highZoneTiles: 8_000,
  }),
];

/** 4 级 3,000 人纯本市 1★、全一级厂、无外部通道与码头的极端孤岛城快照。 */
const ISLAND_CITY_PROFILE: ReferenceLevelProfile = makeProfile({
  level: 4,
  population: 3_000,
  avgStarBps: 10_000,
  waterwayStarBps: 10_000,
  employmentRateBps: 9_000,
  satTier: 'neutral',
  twoLane: 450,
  fourLane: 200,
  waterTiers: [5, 0, 0],
  coalTiers: [5, 0, 0],
  gasTiers: [2, 0, 0],
  elementary: 3,
  middle: 2,
  police: 3,
  fire: 3,
  hospital: 1,
  wasteTiles: 50,
});

function checkStrictlyIncreasing(
  values: readonly number[],
  path: string,
  label: string,
  collector: ValidationCollector,
): void {
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev !== undefined && curr !== undefined && curr <= prev) {
      collector.add(`${path}[${String(i)}]`, 'CONSTRAINT', `${label}必须随索引严格递增`);
    }
  }
}

function checkNonDecreasing(
  values: readonly number[],
  path: string,
  label: string,
  collector: ValidationCollector,
): void {
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev !== undefined && curr !== undefined && curr < prev) {
      collector.add(`${path}[${String(i)}]`, 'CONSTRAINT', `${label}必须随等级单调非递减`);
    }
  }
}

function checkTieredStrictNormal(
  policy: TieredPolicyBps,
  path: string,
  collector: ValidationCollector,
): void {
  if (policy.normal !== BPS_SCALE) {
    collector.add(`${path}.normal`, 'CONSTRAINT', `正常档必须等于 ${String(BPS_SCALE)} bps`);
  }
  if (!(policy.low < policy.normal && policy.normal < policy.high)) {
    collector.add(path, 'CONSTRAINT', '三档倍率必须满足 low < normal < high');
  }
}

function checkDensityCostMonotonic(
  tiers: DensityTierValues,
  path: string,
  collector: ValidationCollector,
): void {
  if (!(tiers.low <= tiers.medium && tiers.medium <= tiers.high)) {
    collector.add(path, 'CONSTRAINT', '分区建造价必须满足 low <= medium <= high');
  }
}

function checkSatisfactionMonotonic(
  tiers: SatisfactionTierValues,
  path: string,
  collector: ValidationCollector,
): void {
  if (tiers.veryPoor !== 0) {
    collector.add(`${path}.veryPoor`, 'CONSTRAINT', '很差满意度档位必须为 0');
  }
  const ordered = [tiers.veryPoor, tiers.poor, tiers.neutral, tiers.good, tiers.veryGood];
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (prev !== undefined && curr !== undefined && curr < prev) {
      collector.add(path, 'CONSTRAINT', '满意度五档数值必须单调非递减');
      return;
    }
  }
}

function checkTimeInvariants(config: BalanceConfig, collector: ValidationCollector): void {
  const { time } = config;
  if (time.settlementIntervalSec % time.syncIntervalSec !== 0) {
    collector.add(
      'time.settlementIntervalSec',
      'CONSTRAINT',
      '地区结算周期必须为在线同步间隔的整数倍',
    );
  }
  if (time.calendar.gameHoursPerDay !== 24) {
    collector.add('time.calendar.gameHoursPerDay', 'CONSTRAINT', '每游戏日必须为 24 游戏小时');
  }
  if (time.calendar.secPerGameHour !== 60) {
    collector.add('time.calendar.secPerGameHour', 'CONSTRAINT', '每游戏小时必须为 60 现实秒');
  }
  if (time.offlineCapGameHours * time.calendar.secPerGameHour !== time.inMarketWindowSec) {
    collector.add(
      'time.inMarketWindowSec',
      'CONSTRAINT',
      '在市场里有效时长必须等于离线封顶游戏小时数乘以每游戏小时秒数',
    );
  }
}

function checkFreightTolls(config: BalanceConfig, collector: ValidationCollector): void {
  const { freight } = config.money;
  if (freight.dailyTollCapOfTaxBps <= 0 || freight.dailyTollCapOfTaxBps > 1_000) {
    collector.add(
      'money.freight.dailyTollCapOfTaxBps',
      'CONSTRAINT',
      '单城单日过路费上限必须在 (0, 1000] bps（≤ 10%）范围内',
    );
  }
  const tollEntries: readonly (readonly [string, number])[] = [
    ['road', freight.tollRateBps.road],
    ['rail', freight.tollRateBps.rail],
    ['waterway', freight.tollRateBps.waterway],
    ['exportGateway', freight.tollRateBps.exportGateway],
  ];
  for (const [key, rate] of tollEntries) {
    if (rate < 500 || rate > 1_000) {
      collector.add(
        `money.freight.tollRateBps.${key}`,
        'CONSTRAINT',
        '单城过路费率必须在 [500, 1000] bps（5%–10%）区间内',
      );
    }
  }
}

function checkFreightConstraints(config: BalanceConfig, collector: ValidationCollector): void {
  checkFreightTolls(config, collector);
  const { freight } = config.money;
  if (freight.airportDiscountBps <= 0 || freight.airportDiscountBps >= BPS_SCALE) {
    collector.add(
      'money.freight.airportDiscountBps',
      'CONSTRAINT',
      '机场出口折扣必须满足 0 < 机场折扣 < 10000',
    );
  }
  if (freight.portDiscountBps <= 0 || freight.portDiscountBps >= freight.airportDiscountBps) {
    collector.add(
      'money.freight.portDiscountBps',
      'CONSTRAINT',
      '港口出口折扣必须满足 0 < 港口折扣 < 机场折扣',
    );
  }
  if (
    freight.waterwayDiscountBps <= freight.tollRateBps.road * 2 ||
    freight.waterwayDiscountBps > 5_000
  ) {
    collector.add(
      'money.freight.waterwayDiscountBps',
      'CONSTRAINT',
      '水运折扣必须大于 2 座公路城过路费且不超过 5000 bps',
    );
  }
}

function checkUpgradeCostMonotonicity(config: BalanceConfig, collector: ValidationCollector): void {
  const { zoning, transportInfra, hubs, utilities } = config.money;
  checkDensityCostMonotonic(
    zoning.residentialBuildCost,
    'money.zoning.residentialBuildCost',
    collector,
  );
  checkDensityCostMonotonic(
    zoning.commercialBuildCost,
    'money.zoning.commercialBuildCost',
    collector,
  );
  checkDensityCostMonotonic(
    zoning.industrialBuildCost,
    'money.zoning.industrialBuildCost',
    collector,
  );
  if (transportInfra.twoLaneRoad.buildCost > transportInfra.fourLaneRoad.buildCost) {
    collector.add(
      'money.transportInfra.fourLaneRoad.buildCost',
      'CONSTRAINT',
      '四车道建造价不得低于两车道建造价',
    );
  }
  if (hubs.domesticAirport.buildCost > hubs.internationalAirport.buildCost) {
    collector.add(
      'money.hubs.internationalAirport.buildCost',
      'CONSTRAINT',
      '国际机场建造价不得低于国内机场建造价',
    );
  }
  const utilityEntries: readonly (readonly [string, Tuple3<CostAndMaintenance>])[] = [
    ['waterPlant', utilities.waterPlant],
    ['groundwaterPlant', utilities.groundwaterPlant],
    ['thermalPowerPlant', utilities.thermalPowerPlant],
    ['windPowerPlant', utilities.windPowerPlant],
    ['solarPowerPlant', utilities.solarPowerPlant],
    ['gasPlant', utilities.gasPlant],
  ];
  for (const [key, tiers] of utilityEntries) {
    if (!(tiers[0].buildCost <= tiers[1].buildCost && tiers[1].buildCost <= tiers[2].buildCost)) {
      collector.add(`money.utilities.${key}`, 'CONSTRAINT', '公用事业 1–3 级建造价必须单调非递减');
    }
  }
}

function checkStarCapsMonotonic(config: BalanceConfig, collector: ValidationCollector): void {
  const { experience } = config;
  checkNonDecreasing(
    experience.resComStarCaps,
    'experience.resComStarCaps',
    '住宅/商业星级上限',
    collector,
  );
  checkNonDecreasing(experience.indStarCaps, 'experience.indStarCaps', '工业星级上限', collector);
  checkNonDecreasing(experience.agrStarCaps, 'experience.agrStarCaps', '农业星级上限', collector);
  checkNonDecreasing(
    experience.agrStarCapsWithTechPark,
    'experience.agrStarCapsWithTechPark',
    '含科技园农业星级上限',
    collector,
  );
  for (let i = 0; i < 10; i += 1) {
    const baseCap = experience.agrStarCaps[i] ?? 0;
    const techCap = experience.agrStarCapsWithTechPark[i] ?? 0;
    if (techCap < baseCap) {
      collector.add(
        `experience.agrStarCapsWithTechPark[${String(i)}]`,
        'CONSTRAINT',
        '含科技园农业星级上限不得低于基础农业星级上限',
      );
    }
  }
}

function checkProgressionTables(config: BalanceConfig, collector: ValidationCollector): void {
  const { money, experience } = config;
  checkStrictlyIncreasing(
    money.referenceDailyMaintenance,
    'money.referenceDailyMaintenance',
    '参考日维护费',
    collector,
  );
  for (let i = 0; i < 10; i += 1) {
    const refMaint = money.referenceDailyMaintenance[i] ?? 0;
    const redline = money.bankruptcyRedlines[i] ?? 0;
    if (redline !== -(refMaint * money.bankruptcyRedlineDays)) {
      collector.add(
        `money.bankruptcyRedlines[${String(i)}]`,
        'CONSTRAINT',
        '破产红线必须等于 -(参考日维护费 × 破产红线天数)',
      );
    }
  }
  if (money.levelUpRewards[0] !== 0) {
    collector.add('money.levelUpRewards[0]', 'CONSTRAINT', '1 级升级奖励必须为 0');
  }
  checkStrictlyIncreasing(money.levelUpRewards, 'money.levelUpRewards', '升级奖励', collector);
  checkStrictlyIncreasing(
    money.videoMoneyFloors,
    'money.videoMoneyFloors',
    '视频资金保底',
    collector,
  );
  if (experience.levelThresholds[0] !== 0) {
    collector.add('experience.levelThresholds[0]', 'CONSTRAINT', '1 级经验门槛必须为 0');
  }
  checkStrictlyIncreasing(
    experience.levelThresholds,
    'experience.levelThresholds',
    '经验门槛',
    collector,
  );
  checkStarCapsMonotonic(config, collector);
}

function checkPolicyAndProgression(config: BalanceConfig, collector: ValidationCollector): void {
  const { money, growth } = config;
  checkTieredStrictNormal(money.taxRateMultipliersBps, 'money.taxRateMultipliersBps', collector);
  checkTieredStrictNormal(
    money.budgetMaintMultipliersBps,
    'money.budgetMaintMultipliersBps',
    collector,
  );
  checkTieredStrictNormal(
    money.budgetSatisfactionMultipliersBps,
    'money.budgetSatisfactionMultipliersBps',
    collector,
  );
  const { transportInfra } = money;
  if (transportInfra.busStop.buildCost !== 0 || transportInfra.busLine.buildCost !== 0) {
    collector.add('money.transportInfra', 'CONSTRAINT', '公交站与公交线建造价必须严格等于 0');
  }
  if (transportInfra.metroStation.buildCost <= 0 || transportInfra.metroLine.buildCost <= 0) {
    collector.add('money.transportInfra', 'CONSTRAINT', '地铁站与地铁线建造价必须严格大于 0');
  }
  const agrTileTax =
    growth.lowDensityBasePerTile.agricultureOutputPerDay * money.agrBaseTaxPerUnitStarPerDay;
  const indTileTax = growth.lowDensityBasePerTile.industrialJobs * money.indBaseTaxPerJobStarPerDay;
  if (agrTileTax >= indTileTax) {
    collector.add(
      'money.agrBaseTaxPerUnitStarPerDay',
      'CONSTRAINT',
      '1★ 农田每格日税必须严格低于低密度 1★ 工业每格日税',
    );
  }
  checkUpgradeCostMonotonicity(config, collector);
  checkProgressionTables(config, collector);
}

function checkMatrixRowsSumToBps(
  matrix: readonly (readonly number[])[],
  path: string,
  collector: ValidationCollector,
): void {
  for (let i = 0; i < matrix.length; i += 1) {
    const row = matrix[i];
    if (!row) {
      continue;
    }
    let sum = 0;
    for (const cell of row) {
      sum += cell;
    }
    if (sum !== BPS_SCALE) {
      collector.add(
        `${path}[${String(i)}]`,
        'CONSTRAINT',
        `比例矩阵第 ${String(i)} 行之和必须等于 ${String(BPS_SCALE)}，当前为 ${String(sum)}`,
      );
    }
  }
}

function checkEducationConstraints(config: BalanceConfig, collector: ValidationCollector): void {
  const { growth } = config;
  if (growth.educationCapBps.middleWithLibrary <= growth.educationCapBps.middle) {
    collector.add(
      'growth.educationCapBps.middleWithLibrary',
      'CONSTRAINT',
      '图书馆中学升学上限必须高于基础中学上限',
    );
  }
  if (growth.educationAdvanceRateBps.middleWithLibrary <= growth.educationAdvanceRateBps.middle) {
    collector.add(
      'growth.educationAdvanceRateBps.middleWithLibrary',
      'CONSTRAINT',
      '图书馆中学升学率必须高于基础中学升学率',
    );
  }
  const shift = growth.talentCenterShiftBps;
  if (shift.toMiddle + shift.toUniversity !== shift.totalShift) {
    collector.add(
      'growth.talentCenterShiftBps',
      'CONSTRAINT',
      '人才中心学历上移必须满足 toMiddle + toUniversity === totalShift',
    );
  }
}

function checkGrowthAndSatisfaction(config: BalanceConfig, collector: ValidationCollector): void {
  const { growth, experience } = config;
  checkMatrixRowsSumToBps(
    growth.jobStarDistributionBps,
    'growth.jobStarDistributionBps',
    collector,
  );
  checkMatrixRowsSumToBps(
    growth.newResidentEducationBps,
    'growth.newResidentEducationBps',
    collector,
  );
  const { baseScore, thresholds, minScore, maxScore } = growth.satisfaction;
  if (baseScore < minScore || baseScore > maxScore) {
    collector.add(
      'growth.satisfaction.baseScore',
      'CONSTRAINT',
      '满意度基础分必须位于 [minScore, maxScore] 范围内',
    );
  }
  checkStrictlyIncreasing(
    thresholds,
    'growth.satisfaction.thresholds',
    '满意度档位门槛',
    collector,
  );
  if (thresholds[0] <= minScore || thresholds[3] >= maxScore) {
    collector.add(
      'growth.satisfaction.thresholds',
      'CONSTRAINT',
      '满意度门槛必须严格位于最低分与最高分之间',
    );
  }
  checkStrictlyIncreasing(
    growth.environment.envIncomeStarThresholds,
    'growth.environment.envIncomeStarThresholds',
    '环境收入星级门槛',
    collector,
  );
  checkSatisfactionMonotonic(
    experience.satisfactionXpMultipliersBps,
    'experience.satisfactionXpMultipliersBps',
    collector,
  );
  checkSatisfactionMonotonic(growth.moveInRateBySatBps, 'growth.moveInRateBySatBps', collector);
  checkEducationConstraints(config, collector);
}

function checkTrafficConstraints(config: BalanceConfig, collector: ValidationCollector): void {
  const { congestion } = config.traffic;
  if (congestion.minBps > congestion.maxBps) {
    collector.add('traffic.congestion.maxBps', 'CONSTRAINT', '拥堵系数上限不得低于下限');
  }
  if (congestion.clientTransitMinBps > congestion.clientTransitMaxBps) {
    collector.add(
      'traffic.congestion.clientTransitMaxBps',
      'CONSTRAINT',
      '客户端穿城拥堵系数上限不得低于下限',
    );
  }
}

function checkLotBoundsAndDepth(
  lot: LotDimensionRange,
  maxBrushDepth: number,
  path: string,
  collector: ValidationCollector,
): void {
  if (lot.width.min > lot.width.max || lot.depth.min > lot.depth.max) {
    collector.add(path, 'CONSTRAINT', '地块尺寸范围必须满足 min <= max');
  }
  if (lot.depth.max > maxBrushDepth) {
    collector.add(`${path}.depth.max`, 'CONSTRAINT', '地块最大深度不得超过对应分区刷子深度');
  }
}

/** 计算偏向最大寸的典型占地面积（单位：1/9 格，避免浮点）。 */
function typicalLotAreaNinths(lot: LotDimensionRange): number {
  return (lot.width.min + lot.width.max * 2) * (lot.depth.min + lot.depth.max * 2);
}

function checkTerrainConstraints(config: BalanceConfig, collector: ValidationCollector): void {
  const { terrain } = config.map;
  if (terrain.navigableRiverWidth > terrain.navigableRiverBendMaxWidth) {
    collector.add(
      'map.terrain.navigableRiverBendMaxWidth',
      'CONSTRAINT',
      '通航河弯道最宽处不得小于基础通航河宽',
    );
  }
  if (terrain.maxBridgeSpan < terrain.navigableRiverBendMaxWidth + 2) {
    collector.add(
      'map.terrain.maxBridgeSpan',
      'CONSTRAINT',
      '桥最大跨度必须 ≥ 通航河弯道最宽处 + 2',
    );
  }
  if (terrain.minSharedEdgeBuildableSpan < 24) {
    collector.add(
      'map.terrain.minSharedEdgeBuildableSpan',
      'CONSTRAINT',
      '共享边连续可建地段保底必须 ≥ 24 格',
    );
  }
  if (terrain.minBuildableRatioBps < 6_000) {
    collector.add(
      'map.terrain.minBuildableRatioBps',
      'CONSTRAINT',
      '可建纯平地保底必须 ≥ 6000 bps（60%）',
    );
  }
  if (terrain.maxBridgeableGap > 32) {
    collector.add('map.terrain.maxBridgeableGap', 'CONSTRAINT', '可架桥位置最大间隔不得超过 32 格');
  }
}

function checkFullCityBuildingCap(config: BalanceConfig, collector: ValidationCollector): void {
  const { mapSize } = config.map.terrain;
  const { lotSizes } = config.growth;
  const zonedTiles = intDiv(mapSize * mapSize * ZONED_LAND_RATIO_BPS, BPS_SCALE);
  const tiers: readonly (readonly [string, readonly LotDimensionRange[]])[] = [
    [
      'low',
      [lotSizes.residential.low, lotSizes.mall.low, lotSizes.office.low, lotSizes.industrial.low],
    ],
    [
      'medium',
      [
        lotSizes.residential.medium,
        lotSizes.mall.medium,
        lotSizes.office.medium,
        lotSizes.industrial.medium,
      ],
    ],
    [
      'high',
      [
        lotSizes.residential.high,
        lotSizes.mall.high,
        lotSizes.office.high,
        lotSizes.industrial.high,
      ],
    ],
  ];
  for (const [tierName, tierLots] of tiers) {
    let sumNinths = 0;
    for (const lot of tierLots) {
      sumNinths += typicalLotAreaNinths(lot);
    }
    const avgNinths = intDiv(sumNinths, tierLots.length);
    if (avgNinths <= 0 || intDiv(zonedTiles * 9, avgNinths) > MAX_FULL_CITY_BUILDINGS) {
      collector.add(
        'growth.lotSizes',
        'CONSTRAINT',
        `按 45% 分区估算 ${tierName} 密度满城楼栋数超过 ${String(MAX_FULL_CITY_BUILDINGS)} 栋上限`,
      );
    }
  }
}

function checkMapAndLots(config: BalanceConfig, collector: ValidationCollector): void {
  checkTerrainConstraints(config, collector);
  const { lotSizes, brushDepth } = config.growth;
  const lotEntries: readonly (readonly [LotDimensionRange, number, string])[] = [
    [lotSizes.residential.low, brushDepth.residential, 'growth.lotSizes.residential.low'],
    [lotSizes.residential.medium, brushDepth.residential, 'growth.lotSizes.residential.medium'],
    [lotSizes.residential.high, brushDepth.residential, 'growth.lotSizes.residential.high'],
    [lotSizes.mall.low, brushDepth.commercial, 'growth.lotSizes.mall.low'],
    [lotSizes.mall.medium, brushDepth.commercial, 'growth.lotSizes.mall.medium'],
    [lotSizes.mall.high, brushDepth.commercial, 'growth.lotSizes.mall.high'],
    [lotSizes.office.low, brushDepth.commercial, 'growth.lotSizes.office.low'],
    [lotSizes.office.medium, brushDepth.commercial, 'growth.lotSizes.office.medium'],
    [lotSizes.office.high, brushDepth.commercial, 'growth.lotSizes.office.high'],
    [lotSizes.industrial.low, brushDepth.industrial, 'growth.lotSizes.industrial.low'],
    [lotSizes.industrial.medium, brushDepth.industrial, 'growth.lotSizes.industrial.medium'],
    [lotSizes.industrial.high, brushDepth.industrial, 'growth.lotSizes.industrial.high'],
    [lotSizes.agriculture, brushDepth.agriculture, 'growth.lotSizes.agriculture'],
  ];
  for (const [lot, maxDepth, path] of lotEntries) {
    checkLotBoundsAndDepth(lot, maxDepth, path, collector);
  }
  checkFullCityBuildingCap(config, collector);
}

function checkRewardClimateDistribution(
  buildings: readonly RewardBuildingConfig[],
  collector: ValidationCollector,
): void {
  for (const climate of PLAYABLE_CLIMATES) {
    const available = buildings.filter((b) => b.climate === 'all' || b.climate === climate);
    if (available.length !== 26) {
      collector.add(
        'map.rewardBuildings',
        'CONSTRAINT',
        `气候 "${climate}" 可建奖励建筑必须恰好为 26 座，当前为 ${String(available.length)} 座`,
      );
    }
    for (let level = 1; level <= 10; level += 1) {
      const expected = level === 1 ? 0 : level === 2 ? 2 : 3;
      const actual = available.filter((b) => b.unlockLevel === level).length;
      if (actual !== expected) {
        collector.add(
          'map.rewardBuildings',
          'CONSTRAINT',
          `气候 "${climate}" 第 ${String(level)} 级可建奖励建筑应为 ${String(expected)} 座，当前为 ${String(actual)} 座`,
        );
      }
    }
  }
}

interface RewardModifierExpectation {
  readonly buildingId: string;
  readonly modifierType: RewardModifierType;
  readonly target: string;
  readonly expectedValue: number;
  readonly label: string;
}

function buildRewardModifierExpectations(
  config: BalanceConfig,
): readonly RewardModifierExpectation[] {
  const { growth } = config;
  return [
    {
      buildingId: 'agri_tech_park',
      modifierType: 'multiply',
      target: 'agri_output',
      expectedValue: growth.lowDensityBasePerTile.agricultureTechParkOutputMultiplierBps,
      label: '农业科技园产量倍率',
    },
    {
      buildingId: 'library',
      modifierType: 'add',
      target: 'middle_edu_cap_bps',
      expectedValue: growth.educationCapBps.middleWithLibrary - growth.educationCapBps.middle,
      label: '图书馆中学升学上限增量',
    },
    {
      buildingId: 'library',
      modifierType: 'add',
      target: 'middle_edu_rate_bps',
      expectedValue:
        growth.educationAdvanceRateBps.middleWithLibrary - growth.educationAdvanceRateBps.middle,
      label: '图书馆中学升学率增量',
    },
    {
      buildingId: 'talent_center',
      modifierType: 'add',
      target: 'new_resident_high_edu_bps',
      expectedValue: growth.talentCenterShiftBps.totalShift,
      label: '人才中心高学历转移比例',
    },
    {
      buildingId: 'convention_center',
      modifierType: 'multiply',
      target: 'office_edu_requirement',
      expectedValue: BPS_SCALE - growth.conventionCenterOfficeEduRelaxBps,
      label: '会展中心办公学历倍率',
    },
    {
      buildingId: 'tech_park',
      modifierType: 'multiply',
      target: 'hightech_growth_weight',
      expectedValue: growth.categoryScoreMultipliersBps.techParkForHighTech,
      label: '科技园高科技权重倍率',
    },
    {
      buildingId: 'museum',
      modifierType: 'add',
      target: 'env_income_threshold_relax',
      expectedValue: growth.environment.museumEnvThresholdRelax,
      label: '博物馆环境收入门槛放宽值',
    },
  ];
}

function checkCivicServiceModifier(
  buildings: readonly RewardBuildingConfig[],
  collector: ValidationCollector,
): void {
  const civicIdx = buildings.findIndex((b) => b.id === 'civic_service_center');
  const civicMod = buildings[civicIdx]?.modifiers.find(
    (m) => m.modifierType === 'multiply' && m.target === 'city_regular_maintenance',
  );
  if (civicIdx < 0 || !civicMod || civicMod.value <= 0 || civicMod.value > BPS_SCALE) {
    collector.add(
      civicIdx >= 0 ? `map.rewardBuildings[${String(civicIdx)}]` : 'map.rewardBuildings',
      'CONSTRAINT',
      '市政服务中心 city_regular_maintenance 倍率必须存在且位于 (0, 10000] bps',
    );
  }
}

function checkRewardModifierConsistency(
  config: BalanceConfig,
  collector: ValidationCollector,
): void {
  const buildings = config.map.rewardBuildings;
  checkCivicServiceModifier(buildings, collector);
  for (const exp of buildRewardModifierExpectations(config)) {
    const idx = buildings.findIndex((b) => b.id === exp.buildingId);
    const matched = buildings[idx]?.modifiers.find(
      (m) => m.modifierType === exp.modifierType && m.target === exp.target,
    );
    if (idx < 0 || matched?.value !== exp.expectedValue) {
      collector.add(
        idx >= 0 ? `map.rewardBuildings[${String(idx)}]` : 'map.rewardBuildings',
        'CONSTRAINT',
        `${exp.label}与 growth 分组对应配置值不一致`,
      );
    }
  }
}

function checkRewardBuildingIntegrity(config: BalanceConfig, collector: ValidationCollector): void {
  const buildings = config.map.rewardBuildings;
  if (buildings.length !== 30) {
    collector.add(
      'map.rewardBuildings',
      'CONSTRAINT',
      `奖励建筑总数必须恰好为 30 座，当前为 ${String(buildings.length)} 座`,
    );
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < buildings.length; i += 1) {
    const item = buildings[i];
    if (!item) {
      continue;
    }
    if (seenIds.has(item.id)) {
      collector.add(
        `map.rewardBuildings[${String(i)}].id`,
        'CONSTRAINT',
        `奖励建筑 ID ${formatSafePreview(item.id)} 重复`,
      );
    }
    seenIds.add(item.id);
  }
  checkRewardClimateDistribution(buildings, collector);
  for (const targetId of LOW_MAINT_REWARD_IDS) {
    const idx = buildings.findIndex((b) => b.id === targetId);
    const target = buildings[idx];
    if (idx < 0 || !target) {
      collector.add('map.rewardBuildings', 'CONSTRAINT', `缺少必需奖励建筑 "${targetId}"`);
      continue;
    }
    const peers = buildings.filter(
      (b) => b.unlockLevel === target.unlockLevel && b.id !== target.id,
    );
    if (peers.some((peer) => target.dailyMaintenance >= peer.dailyMaintenance)) {
      collector.add(
        `map.rewardBuildings[${String(idx)}].dailyMaintenance`,
        'CONSTRAINT',
        `奖励建筑 "${targetId}" 日维护费必须低于同级其他直接增收建筑`,
      );
    }
  }
  checkRewardModifierConsistency(config, collector);
}

function sumTieredCost(
  counts: Tuple3<number>,
  items: Tuple3<CostAndMaintenance>,
  field: 'buildCost' | 'dailyMaintenance',
): number {
  return counts[0] * items[0][field] + counts[1] * items[1][field] + counts[2] * items[2][field];
}

function sumReferenceFacilityCost(
  config: BalanceConfig,
  p: ReferenceLevelProfile,
  field: 'buildCost' | 'dailyMaintenance',
): number {
  const { transportInfra: ti, zoning, utilities: u, publicServices: ps, hubs } = config.money;
  const svcField = field === 'buildCost' ? 'buildCost' : 'fixedDailyMaintenance';
  return (
    p.twoLane * ti.twoLaneRoad[field] +
    p.fourLane * ti.fourLaneRoad[field] +
    p.hwGround * ti.highwayGround[field] +
    p.hwElevated * ti.highwayElevated[field] +
    p.ramps * ti.ramp[field] +
    p.interchanges * ti.interchange[field] +
    p.railTrack * ti.railTrack[field] +
    p.railFreight * ti.railFreightStation[field] +
    p.railPassenger * ti.railPassengerStation[field] +
    p.busStops * ti.busStop[field] +
    p.busLines * ti.busLine[field] +
    p.metroStations * ti.metroStation[field] +
    p.metroLines * ti.metroLine[field] +
    p.parks * zoning.park[field] +
    p.wasteTiles * zoning.wasteLand[field] +
    sumTieredCost(p.waterTiers, u.waterPlant, field) +
    sumTieredCost(p.coalTiers, u.thermalPowerPlant, field) +
    sumTieredCost(p.windTiers, u.windPowerPlant, field) +
    sumTieredCost(p.gasTiers, u.gasPlant, field) +
    p.police * ps.policeStation[svcField] +
    p.fire * ps.fireStation[svcField] +
    p.hospital * ps.hospital[svcField] +
    p.elementary * ps.elementarySchool[svcField] +
    p.middle * ps.middleSchool[svcField] +
    p.riverPorts * hubs.riverPort[field] +
    p.domesticAirports * hubs.domesticAirport[field] +
    p.internationalAirports * hubs.internationalAirport[field] +
    p.internationalPorts * hubs.internationalPort[field]
  );
}

function computeRegularDailyMaint(config: BalanceConfig, p: ReferenceLevelProfile): number {
  const { publicServices: ps } = config.money;
  const coveredPop = intDiv(p.population * SERVICE_COVERAGE_RATIO_BPS, BPS_SCALE);
  const perPopCents =
    (p.police > 0 ? ps.policeStation.perCoveredPopDailyMaintenance : 0) +
    (p.fire > 0 ? ps.fireStation.perCoveredPopDailyMaintenance : 0) +
    (p.hospital > 0 ? ps.hospital.perCoveredPopDailyMaintenance : 0) +
    (p.elementary > 0 ? ps.elementarySchool.perCoveredPopDailyMaintenance : 0) +
    (p.middle > 0 ? ps.middleSchool.perCoveredPopDailyMaintenance : 0);
  return sumReferenceFacilityCost(config, p, 'dailyMaintenance') + coveredPop * perPopCents;
}

function computeFacilityCapex(config: BalanceConfig, p: ReferenceLevelProfile): number {
  const { zoning } = config.money;
  const avgLowZone = intDiv(
    zoning.residentialBuildCost.low * 2 +
      zoning.commercialBuildCost.low * 2 +
      zoning.industrialBuildCost.low,
    5,
  );
  const avgMedZone = intDiv(
    zoning.residentialBuildCost.medium * 2 +
      zoning.commercialBuildCost.medium * 2 +
      zoning.industrialBuildCost.medium,
    5,
  );
  const avgHighZone = intDiv(
    zoning.residentialBuildCost.high * 2 +
      zoning.commercialBuildCost.high * 2 +
      zoning.industrialBuildCost.high,
    5,
  );
  return (
    sumReferenceFacilityCost(config, p, 'buildCost') +
    p.lowZoneTiles * avgLowZone +
    p.medZoneTiles * avgMedZone +
    p.highZoneTiles * avgHighZone
  );
}

function computeReferenceDailyTax(
  config: BalanceConfig,
  p: ReferenceLevelProfile,
  starBps: number,
): number {
  const { money } = config;
  const employed = intDiv(p.population * p.employmentRateBps, BPS_SCALE);
  const avgJobTax = intDiv(money.comBaseTaxPerJobStarPerDay + money.indBaseTaxPerJobStarPerDay, 2);
  const unitTax = money.resBaseTaxPerPersonStarPerDay + avgJobTax;
  const starScaled = employed * starBps;
  const baseTax =
    intDiv(starScaled, BPS_SCALE) * unitTax + intDiv((starScaled % BPS_SCALE) * unitTax, BPS_SCALE);
  return intDiv(baseTax * money.taxRateMultipliersBps.normal, BPS_SCALE);
}

function getCivicMaintMultiplierBps(config: BalanceConfig): number {
  for (const building of config.map.rewardBuildings) {
    for (const modifier of building.modifiers) {
      if (modifier.modifierType === 'multiply' && modifier.target === 'city_regular_maintenance') {
        return modifier.value;
      }
    }
  }
  return BPS_SCALE;
}

function sumClimateRewardsUpTo(
  config: BalanceConfig,
  climate: (typeof PLAYABLE_CLIMATES)[number],
  maxLevel: number,
): number {
  let total = 0;
  for (const b of config.map.rewardBuildings) {
    if (b.unlockLevel <= maxLevel && (b.climate === 'all' || b.climate === climate)) {
      total += b.dailyMaintenance;
    }
  }
  return total;
}

function maxClimateRewardMaintUpTo(config: BalanceConfig, maxLevel: number): number {
  let maxMaint = 0;
  for (const climate of PLAYABLE_CLIMATES) {
    const maint = sumClimateRewardsUpTo(config, climate, maxLevel);
    if (maint > maxMaint) {
      maxMaint = maint;
    }
  }
  return maxMaint;
}

function computeLevelRewardCapex(config: BalanceConfig, level: number): number {
  const tiers = config.money.rewardPriceTiers;
  let maxCost = 0;
  for (const climate of PLAYABLE_CLIMATES) {
    let sum = 0;
    for (const b of config.map.rewardBuildings) {
      if (b.unlockLevel === level && (b.climate === 'all' || b.climate === climate)) {
        sum += tiers[b.priceTier];
      }
    }
    if (sum > maxCost) {
      maxCost = sum;
    }
  }
  return maxCost;
}

function computeHourlyXp(
  config: BalanceConfig,
  population: number,
  dailyTaxCents: number,
  satTier: ReferenceSatTier,
): number {
  const hoursPerDay = Math.max(1, config.time.calendar.gameHoursPerDay);
  const satMult = config.experience.satisfactionXpMultipliersBps[satTier];
  const popXp = intDiv(integerSqrt(population) * satMult, BPS_SCALE);
  const hourlyTaxCents = intDiv(dailyTaxCents, hoursPerDay);
  const incomeXp = intDiv(
    hourlyTaxCents * config.experience.incomeXpRatePerYuanBps,
    BPS_SCALE * CURRENCY_SUBUNIT_PER_YUAN,
  );
  return popXp + incomeXp;
}

function checkLevel1OpeningPace(
  config: BalanceConfig,
  lv1Tax: number,
  collector: ValidationCollector,
): void {
  const lv1 = REFERENCE_PROFILES[0];
  const lv1Pop = lv1?.population ?? 140;
  const lv1Sat = lv1?.satTier ?? 'neutral';
  const xpPerGh = computeHourlyXp(config, lv1Pop, lv1Tax, lv1Sat);
  const ghIn10Min = intDiv(600, Math.max(1, config.time.calendar.secPerGameHour));
  const lv2Threshold = config.experience.levelThresholds[1];
  if (xpPerGh * ghIn10Min < lv2Threshold) {
    collector.add(
      'experience.levelThresholds[1]',
      'CONSTRAINT',
      `1 级首开 10 分钟预计获得 ${String(xpPerGh * ghIn10Min)} XP，不足以达到 2 级门槛 ${String(lv2Threshold)}`,
    );
  }
  if (xpPerGh >= lv2Threshold) {
    collector.add(
      'experience.levelThresholds[1]',
      'CONSTRAINT',
      '2 级经验门槛过低，开局第 1 分钟即直接升级',
    );
  }
}

function checkSingleRewardMaintCaps(
  config: BalanceConfig,
  dailyTaxes: readonly number[],
  collector: ValidationCollector,
): void {
  const buildings = config.map.rewardBuildings;
  for (let i = 0; i < buildings.length; i += 1) {
    const building = buildings[i];
    if (!building || building.unlockLevel < 2 || building.unlockLevel > 10) {
      continue;
    }
    const currTax = dailyTaxes[building.unlockLevel - 1] ?? 0;
    const prevTax = dailyTaxes[building.unlockLevel - 2] ?? 0;
    const addedTax = currTax - prevTax;
    if (building.dailyMaintenance > addedTax) {
      collector.add(
        `map.rewardBuildings[${String(i)}].dailyMaintenance`,
        'CONSTRAINT',
        `奖励建筑 ${formatSafePreview(building.id)} 日维护费 ${String(building.dailyMaintenance)} 超过第 ${String(building.unlockLevel)} 级新增日税 ${String(addedTax)}`,
      );
    }
  }
}

function evaluateReferenceLevel(
  config: BalanceConfig,
  profile: ReferenceLevelProfile,
  index: number,
  civicMult: number,
  collector: ValidationCollector,
): readonly [dailyTax: number, totalMaint: number] {
  const dailyTax = computeReferenceDailyTax(config, profile, profile.avgStarBps);
  const rawRegMaint = computeRegularDailyMaint(config, profile);
  const regMaint = profile.level === 10 ? intDiv(rawRegMaint * civicMult, BPS_SCALE) : rawRegMaint;
  const totalMaint = regMaint + maxClimateRewardMaintUpTo(config, profile.level);
  const [minBps, maxBps] = profile.level <= 4 ? [4_000, 6_000] : [2_000, 3_000];
  const ratioBps = dailyTax > 0 ? intDiv(totalMaint * BPS_SCALE, dailyTax) : BPS_SCALE + 1;
  if (ratioBps < minBps || ratioBps > maxBps) {
    collector.add(
      `money.maintenanceRatio[${String(index)}]`,
      'CONSTRAINT',
      `第 ${String(profile.level)} 级维护费占日税比 ${String(ratioBps)} bps 超出 [${String(minBps)}, ${String(maxBps)}]`,
    );
  }
  const refMaint = config.money.referenceDailyMaintenance[index] ?? 0;
  if (Math.abs(refMaint - totalMaint) * BPS_SCALE > totalMaint * REF_MAINT_TOLERANCE_BPS) {
    collector.add(
      `money.referenceDailyMaintenance[${String(index)}]`,
      'CONSTRAINT',
      `第 ${String(profile.level)} 级参考日维护费 ${String(refMaint)} 与实算总维护费 ${String(totalMaint)} 偏差超过 5%`,
    );
  }
  const waterwayTax = computeReferenceDailyTax(config, profile, profile.waterwayStarBps);
  if (waterwayTax - totalMaint <= 0) {
    collector.add(
      'money.freight.waterwayDiscountBps',
      'CONSTRAINT',
      `第 ${String(profile.level)} 级仅水运保底日净现金流非正（${String(waterwayTax - totalMaint)}）`,
    );
  }
  return [dailyTax, totalMaint];
}

function checkLevel10FullRewards(
  config: BalanceConfig,
  lv10Tax: number,
  collector: ValidationCollector,
): void {
  const lv10Profile = REFERENCE_PROFILES[9];
  if (!lv10Profile) {
    return;
  }
  const discountedReg = intDiv(
    computeRegularDailyMaint(config, lv10Profile) * getCivicMaintMultiplierBps(config),
    BPS_SCALE,
  );
  for (const climate of PLAYABLE_CLIMATES) {
    const fullRewardMaint = sumClimateRewardsUpTo(config, climate, 10);
    if (lv10Tax - (discountedReg + fullRewardMaint) <= 0) {
      collector.add(
        'map.rewardBuildings',
        'CONSTRAINT',
        `10 级气候 "${climate}" 造齐全部 26 座奖励建筑后日净现金流非正`,
      );
    }
  }
}

function checkSecondCityCashflow(
  config: BalanceConfig,
  dailyTaxes: readonly number[],
  totalMaints: readonly number[],
  collector: ValidationCollector,
): void {
  let cash = config.money.startingMoney;
  let prevCapex = 0;
  const hoursPerDay = Math.max(1, config.time.calendar.gameHoursPerDay);
  for (let i = 0; i < REFERENCE_PROFILES.length; i += 1) {
    const profile = REFERENCE_PROFILES[i];
    if (!profile) {
      continue;
    }
    const tax = dailyTaxes[i] ?? 0;
    const maint = totalMaints[i] ?? 0;
    const curCapex = computeFacilityCapex(config, profile);
    const deltaCapex =
      Math.max(0, curCapex - prevCapex) + computeLevelRewardCapex(config, profile.level);
    prevCapex = curCapex;
    const xpPerGh = Math.max(1, computeHourlyXp(config, profile.population, tax, profile.satTier));
    const nextThreshold = config.experience.levelThresholds[i + 1];
    const curThreshold = config.experience.levelThresholds[i] ?? 0;
    const ghSpent =
      nextThreshold !== undefined
        ? Math.max(1, intDiv(nextThreshold - curThreshold + xpPerGh - 1, xpPerGh))
        : hoursPerDay;
    cash = cash + intDiv((tax - maint) * ghSpent, hoursPerDay) - deltaCapex;
    if (cash <= 0) {
      collector.add(
        'money.startingMoney',
        'CONSTRAINT',
        `第二座城（无升级奖励、零视频）第 ${String(profile.level)} 级累计结余非正（${String(cash)}）`,
      );
      return;
    }
  }
}

function checkEconomyHardConstraints(config: BalanceConfig, collector: ValidationCollector): void {
  const dailyTaxes: number[] = [];
  const totalMaints: number[] = [];
  const civicMult = getCivicMaintMultiplierBps(config);
  for (let i = 0; i < REFERENCE_PROFILES.length; i += 1) {
    const profile = REFERENCE_PROFILES[i];
    if (!profile) {
      continue;
    }
    const [tax, maint] = evaluateReferenceLevel(config, profile, i, civicMult, collector);
    dailyTaxes.push(tax);
    totalMaints.push(maint);
  }
  const islandTax = computeReferenceDailyTax(
    config,
    ISLAND_CITY_PROFILE,
    ISLAND_CITY_PROFILE.avgStarBps,
  );
  const islandMaint = computeRegularDailyMaint(config, ISLAND_CITY_PROFILE);
  if (islandTax - islandMaint <= 0) {
    collector.add(
      'money',
      'CONSTRAINT',
      `3000 人纯本市 1★ 孤岛城日净现金流非正（税 ${String(islandTax)}，维护 ${String(islandMaint)}）`,
    );
  }
  checkLevel1OpeningPace(config, dailyTaxes[0] ?? 0, collector);
  checkSingleRewardMaintCaps(config, dailyTaxes, collector);
  checkLevel10FullRewards(config, dailyTaxes[9] ?? 0, collector);
  checkSecondCityCashflow(config, dailyTaxes, totalMaints, collector);
}

/**
 * 校验已通过 Schema 校验的 BalanceConfig 是否满足全部跨字段不变量与 Q-006 设计硬约束。
 * 纯整数与万分比运算，保证跨引擎结果完全确定。
 */
export function validateBalanceConstraints(config: BalanceConfig): ValidationResult {
  const collector = new ValidationCollector();
  checkTimeInvariants(config, collector);
  checkFreightConstraints(config, collector);
  checkPolicyAndProgression(config, collector);
  checkGrowthAndSatisfaction(config, collector);
  checkTrafficConstraints(config, collector);
  checkMapAndLots(config, collector);
  checkRewardBuildingIntegrity(config, collector);
  checkEconomyHardConstraints(config, collector);
  return collector.toResult();
}
