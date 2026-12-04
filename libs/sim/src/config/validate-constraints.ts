import { BPS_SCALE } from './balance-v1';
import type {
  BalanceConfig,
  LotDimensionRange,
  RewardBuildingConfig,
  SatisfactionTierValues,
  TieredPolicyBps,
  Tuple3,
  ValidationResult,
} from './types';
import { intDiv, integerSqrt, ValidationCollector } from './validate-helpers';

const PLAYABLE_CLIMATES = ['cold', 'temperate', 'hot'] as const;
const LOW_MAINT_REWARD_IDS = ['city_hall', 'library', 'vocational_college'] as const;
const MAX_FULL_CITY_BUILDINGS = 10_000;
const ZONED_LAND_RATIO_BPS = 4_500;

interface ReferenceLevelProfile {
  readonly level: number;
  readonly population: number;
  readonly avgStarBps: number;
  readonly waterwayStarBps: number;
  readonly employmentRateBps: number;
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
  readonly powerTiers: Tuple3<number>;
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

/** 1–10 级参照玩家设施规模快照（用于配置驱动的收支与约束核算）。 */
const REFERENCE_PROFILES: readonly ReferenceLevelProfile[] = [
  {
    level: 1,
    population: 140,
    avgStarBps: 10_000,
    waterwayStarBps: 10_000,
    employmentRateBps: 8_500,
    twoLane: 60,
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
    waterTiers: [1, 0, 0],
    powerTiers: [1, 0, 0],
    gasTiers: [0, 0, 0],
    police: 0,
    fire: 0,
    hospital: 0,
    elementary: 0,
    middle: 0,
    riverPorts: 0,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 100,
    medZoneTiles: 0,
    highZoneTiles: 0,
  },
  {
    level: 2,
    population: 520,
    avgStarBps: 10_000,
    waterwayStarBps: 10_000,
    employmentRateBps: 8_800,
    twoLane: 130,
    fourLane: 25,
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
    parks: 15,
    wasteTiles: 6,
    waterTiers: [1, 0, 0],
    powerTiers: [1, 0, 0],
    gasTiers: [0, 0, 0],
    police: 1,
    fire: 1,
    hospital: 0,
    elementary: 1,
    middle: 0,
    riverPorts: 0,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 200,
    medZoneTiles: 0,
    highZoneTiles: 0,
  },
  {
    level: 3,
    population: 1_500,
    avgStarBps: 15_000,
    waterwayStarBps: 12_500,
    employmentRateBps: 9_000,
    twoLane: 260,
    fourLane: 100,
    hwGround: 0,
    hwElevated: 0,
    ramps: 0,
    interchanges: 0,
    railTrack: 50,
    railFreight: 1,
    railPassenger: 1,
    busStops: 0,
    busLines: 0,
    metroStations: 0,
    metroLines: 0,
    parks: 60,
    wasteTiles: 15,
    waterTiers: [0, 1, 0],
    powerTiers: [0, 1, 0],
    gasTiers: [0, 0, 0],
    police: 2,
    fire: 2,
    hospital: 1,
    elementary: 2,
    middle: 1,
    riverPorts: 1,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 400,
    medZoneTiles: 150,
    highZoneTiles: 0,
  },
  {
    level: 4,
    population: 3_600,
    avgStarBps: 18_000,
    waterwayStarBps: 14_500,
    employmentRateBps: 9_000,
    twoLane: 450,
    fourLane: 220,
    hwGround: 0,
    hwElevated: 0,
    ramps: 0,
    interchanges: 0,
    railTrack: 100,
    railFreight: 1,
    railPassenger: 1,
    busStops: 20,
    busLines: 140,
    metroStations: 0,
    metroLines: 0,
    parks: 180,
    wasteTiles: 36,
    waterTiers: [0, 2, 0],
    powerTiers: [0, 2, 0],
    gasTiers: [0, 1, 0],
    police: 4,
    fire: 4,
    hospital: 2,
    elementary: 4,
    middle: 2,
    riverPorts: 1,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 550,
    medZoneTiles: 450,
    highZoneTiles: 0,
  },
  {
    level: 5,
    population: 7_800,
    avgStarBps: 23_000,
    waterwayStarBps: 17_500,
    employmentRateBps: 9_000,
    twoLane: 650,
    fourLane: 380,
    hwGround: 0,
    hwElevated: 0,
    ramps: 0,
    interchanges: 0,
    railTrack: 150,
    railFreight: 2,
    railPassenger: 1,
    busStops: 36,
    busLines: 260,
    metroStations: 0,
    metroLines: 0,
    parks: 350,
    wasteTiles: 78,
    waterTiers: [0, 3, 0],
    powerTiers: [0, 3, 0],
    gasTiers: [0, 2, 0],
    police: 6,
    fire: 6,
    hospital: 3,
    elementary: 6,
    middle: 4,
    riverPorts: 1,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 650,
    medZoneTiles: 850,
    highZoneTiles: 200,
  },
  {
    level: 6,
    population: 16_000,
    avgStarBps: 26_000,
    waterwayStarBps: 19_000,
    employmentRateBps: 9_000,
    twoLane: 900,
    fourLane: 600,
    hwGround: 0,
    hwElevated: 0,
    ramps: 0,
    interchanges: 0,
    railTrack: 200,
    railFreight: 2,
    railPassenger: 2,
    busStops: 60,
    busLines: 440,
    metroStations: 8,
    metroLines: 180,
    parks: 600,
    wasteTiles: 160,
    waterTiers: [0, 0, 2],
    powerTiers: [0, 0, 2],
    gasTiers: [0, 0, 1],
    police: 10,
    fire: 10,
    hospital: 5,
    elementary: 10,
    middle: 6,
    riverPorts: 1,
    domesticAirports: 0,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 750,
    medZoneTiles: 1_300,
    highZoneTiles: 600,
  },
  {
    level: 7,
    population: 30_000,
    avgStarBps: 28_500,
    waterwayStarBps: 20_000,
    employmentRateBps: 9_000,
    twoLane: 1_200,
    fourLane: 900,
    hwGround: 140,
    hwElevated: 30,
    ramps: 10,
    interchanges: 2,
    railTrack: 280,
    railFreight: 3,
    railPassenger: 2,
    busStops: 95,
    busLines: 720,
    metroStations: 16,
    metroLines: 380,
    parks: 1_000,
    wasteTiles: 300,
    waterTiers: [0, 0, 4],
    powerTiers: [0, 0, 4],
    gasTiers: [0, 0, 3],
    police: 15,
    fire: 15,
    hospital: 10,
    elementary: 15,
    middle: 10,
    riverPorts: 2,
    domesticAirports: 1,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 800,
    medZoneTiles: 1_900,
    highZoneTiles: 1_400,
  },
  {
    level: 8,
    population: 52_000,
    avgStarBps: 31_500,
    waterwayStarBps: 21_000,
    employmentRateBps: 9_000,
    twoLane: 1_600,
    fourLane: 1_350,
    hwGround: 220,
    hwElevated: 70,
    ramps: 16,
    interchanges: 3,
    railTrack: 380,
    railFreight: 5,
    railPassenger: 4,
    busStops: 150,
    busLines: 1_100,
    metroStations: 30,
    metroLines: 750,
    parks: 1_500,
    wasteTiles: 520,
    waterTiers: [0, 0, 6],
    powerTiers: [0, 0, 6],
    gasTiers: [0, 0, 5],
    police: 25,
    fire: 25,
    hospital: 17,
    elementary: 25,
    middle: 17,
    riverPorts: 2,
    domesticAirports: 1,
    internationalAirports: 0,
    internationalPorts: 0,
    lowZoneTiles: 800,
    medZoneTiles: 2_600,
    highZoneTiles: 2_600,
  },
  {
    level: 9,
    population: 80_000,
    avgStarBps: 35_500,
    waterwayStarBps: 22_000,
    employmentRateBps: 9_000,
    twoLane: 2_000,
    fourLane: 1_850,
    hwGround: 320,
    hwElevated: 120,
    ramps: 24,
    interchanges: 4,
    railTrack: 500,
    railFreight: 6,
    railPassenger: 5,
    busStops: 210,
    busLines: 1_650,
    metroStations: 48,
    metroLines: 1_250,
    parks: 2_200,
    wasteTiles: 800,
    waterTiers: [0, 0, 9],
    powerTiers: [0, 0, 9],
    gasTiers: [0, 0, 7],
    police: 36,
    fire: 36,
    hospital: 25,
    elementary: 36,
    middle: 25,
    riverPorts: 2,
    domesticAirports: 0,
    internationalAirports: 1,
    internationalPorts: 0,
    lowZoneTiles: 800,
    medZoneTiles: 3_200,
    highZoneTiles: 4_200,
  },
  {
    level: 10,
    population: 115_000,
    avgStarBps: 38_000,
    waterwayStarBps: 22_500,
    employmentRateBps: 9_000,
    twoLane: 2_700,
    fourLane: 2_500,
    hwGround: 480,
    hwElevated: 200,
    ramps: 36,
    interchanges: 7,
    railTrack: 680,
    railFreight: 8,
    railPassenger: 7,
    busStops: 300,
    busLines: 2_300,
    metroStations: 72,
    metroLines: 2_000,
    parks: 3_000,
    wasteTiles: 1_150,
    waterTiers: [0, 0, 15],
    powerTiers: [0, 0, 15],
    gasTiers: [0, 0, 12],
    police: 54,
    fire: 54,
    hospital: 40,
    elementary: 54,
    middle: 40,
    riverPorts: 2,
    domesticAirports: 0,
    internationalAirports: 1,
    internationalPorts: 1,
    lowZoneTiles: 800,
    medZoneTiles: 3_600,
    highZoneTiles: 6_200,
  },
];

/** 3,000 人纯本市 1★、无外部通道与码头的孤岛城快照。 */
const ISLAND_CITY_PROFILE: ReferenceLevelProfile = {
  level: 4,
  population: 3_000,
  avgStarBps: 10_000,
  waterwayStarBps: 10_000,
  employmentRateBps: 9_000,
  twoLane: 500,
  fourLane: 200,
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
  parks: 100,
  wasteTiles: 30,
  waterTiers: [0, 1, 0],
  powerTiers: [0, 1, 0],
  gasTiers: [0, 1, 0],
  police: 3,
  fire: 3,
  hospital: 2,
  elementary: 3,
  middle: 2,
  riverPorts: 0,
  domesticAirports: 0,
  internationalAirports: 0,
  internationalPorts: 0,
  lowZoneTiles: 750,
  medZoneTiles: 0,
  highZoneTiles: 0,
};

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
  const validPortOrder =
    freight.portDiscountBps > 0 &&
    freight.portDiscountBps < freight.airportDiscountBps &&
    freight.airportDiscountBps < BPS_SCALE;
  if (!validPortOrder) {
    collector.add(
      'money.freight.portDiscountBps',
      'CONSTRAINT',
      '出口折扣必须满足 0 < 港口折扣 < 机场折扣 < 10000',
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
}

function checkPolicyAndProgression(config: BalanceConfig, collector: ValidationCollector): void {
  const { money } = config;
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
  const { thresholds, minScore, maxScore } = growth.satisfaction;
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
  checkSatisfactionMonotonic(
    experience.satisfactionXpMultipliersBps,
    'experience.satisfactionXpMultipliersBps',
    collector,
  );
  checkSatisfactionMonotonic(growth.moveInRateBySatBps, 'growth.moveInRateBySatBps', collector);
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
        `growth.lotSizes.${tierName}`,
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
        `奖励建筑 ID "${item.id}" 重复`,
      );
    }
    seenIds.add(item.id);
  }
  checkRewardClimateDistribution(buildings, collector);
  for (const targetId of LOW_MAINT_REWARD_IDS) {
    const target = buildings.find((b) => b.id === targetId);
    if (!target) {
      collector.add('map.rewardBuildings', 'CONSTRAINT', `缺少必需奖励建筑 "${targetId}"`);
      continue;
    }
    const peers = buildings.filter(
      (b) => b.unlockLevel === target.unlockLevel && b.id !== target.id,
    );
    if (peers.some((peer) => target.dailyMaintenance >= peer.dailyMaintenance)) {
      collector.add(
        `map.rewardBuildings.${targetId}`,
        'CONSTRAINT',
        `奖励建筑 "${targetId}" 日维护费必须低于同级其他直接增收建筑`,
      );
    }
  }
}

function computeRegularDailyMaint(config: BalanceConfig, p: ReferenceLevelProfile): number {
  const { transportInfra: ti, zoning, utilities: u, publicServices: ps, hubs } = config.money;
  const infraMaint =
    p.twoLane * ti.twoLaneRoad.dailyMaintenance +
    p.fourLane * ti.fourLaneRoad.dailyMaintenance +
    p.hwGround * ti.highwayGround.dailyMaintenance +
    p.hwElevated * ti.highwayElevated.dailyMaintenance +
    p.ramps * ti.ramp.dailyMaintenance +
    p.interchanges * ti.interchange.dailyMaintenance +
    p.railTrack * ti.railTrack.dailyMaintenance +
    p.railFreight * ti.railFreightStation.dailyMaintenance +
    p.railPassenger * ti.railPassengerStation.dailyMaintenance +
    p.busStops * ti.busStop.dailyMaintenance +
    p.busLines * ti.busLine.dailyMaintenance +
    p.metroStations * ti.metroStation.dailyMaintenance +
    p.metroLines * ti.metroLine.dailyMaintenance +
    p.parks * zoning.park.dailyMaintenance +
    p.wasteTiles * zoning.wasteLand.dailyMaintenance;
  const utilMaint =
    p.waterTiers[0] * u.waterPlant[0].dailyMaintenance +
    p.waterTiers[1] * u.waterPlant[1].dailyMaintenance +
    p.waterTiers[2] * u.waterPlant[2].dailyMaintenance +
    p.powerTiers[0] * u.thermalPowerPlant[0].dailyMaintenance +
    p.powerTiers[1] * u.thermalPowerPlant[1].dailyMaintenance +
    p.powerTiers[2] * u.thermalPowerPlant[2].dailyMaintenance +
    p.gasTiers[0] * u.gasPlant[0].dailyMaintenance +
    p.gasTiers[1] * u.gasPlant[1].dailyMaintenance +
    p.gasTiers[2] * u.gasPlant[2].dailyMaintenance;
  const serviceFixed =
    p.police * ps.policeStation.fixedDailyMaintenance +
    p.fire * ps.fireStation.fixedDailyMaintenance +
    p.hospital * ps.hospital.fixedDailyMaintenance +
    p.elementary * ps.elementarySchool.fixedDailyMaintenance +
    p.middle * ps.middleSchool.fixedDailyMaintenance;
  const perPopBps =
    (p.police > 0 ? ps.policeStation.perPopDailyMaintenanceBps : 0) +
    (p.fire > 0 ? ps.fireStation.perPopDailyMaintenanceBps : 0) +
    (p.hospital > 0 ? ps.hospital.perPopDailyMaintenanceBps : 0) +
    (p.elementary > 0 ? ps.elementarySchool.perPopDailyMaintenanceBps : 0) +
    (p.middle > 0 ? ps.middleSchool.perPopDailyMaintenanceBps : 0);
  const servicePerPop = intDiv(p.population * perPopBps, BPS_SCALE);
  const hubMaint =
    p.riverPorts * hubs.riverPort.dailyMaintenance +
    p.domesticAirports * hubs.domesticAirport.dailyMaintenance +
    p.internationalAirports * hubs.internationalAirport.dailyMaintenance +
    p.internationalPorts * hubs.internationalPort.dailyMaintenance;
  return infraMaint + utilMaint + serviceFixed + servicePerPop + hubMaint;
}

function computeFacilityCapex(config: BalanceConfig, p: ReferenceLevelProfile): number {
  const { transportInfra: ti, zoning, utilities: u, publicServices: ps, hubs } = config.money;
  const avgLowZone = intDiv(
    zoning.residentialBuildCost.low * 2 +
      zoning.commercialBuildCost.low +
      zoning.industrialBuildCost.low,
    4,
  );
  const avgMedZone = intDiv(
    zoning.residentialBuildCost.medium * 2 +
      zoning.commercialBuildCost.medium +
      zoning.industrialBuildCost.medium,
    4,
  );
  const avgHighZone = intDiv(
    zoning.residentialBuildCost.high * 2 +
      zoning.commercialBuildCost.high +
      zoning.industrialBuildCost.high,
    4,
  );
  return (
    p.twoLane * ti.twoLaneRoad.buildCost +
    p.fourLane * ti.fourLaneRoad.buildCost +
    p.hwGround * ti.highwayGround.buildCost +
    p.hwElevated * ti.highwayElevated.buildCost +
    p.ramps * ti.ramp.buildCost +
    p.interchanges * ti.interchange.buildCost +
    p.railTrack * ti.railTrack.buildCost +
    p.railFreight * ti.railFreightStation.buildCost +
    p.railPassenger * ti.railPassengerStation.buildCost +
    p.busStops * ti.busStop.buildCost +
    p.busLines * ti.busLine.buildCost +
    p.metroStations * ti.metroStation.buildCost +
    p.metroLines * ti.metroLine.buildCost +
    p.parks * zoning.park.buildCost +
    p.wasteTiles * zoning.wasteLand.buildCost +
    p.waterTiers[0] * u.waterPlant[0].buildCost +
    p.waterTiers[1] * u.waterPlant[1].buildCost +
    p.waterTiers[2] * u.waterPlant[2].buildCost +
    p.powerTiers[0] * u.thermalPowerPlant[0].buildCost +
    p.powerTiers[1] * u.thermalPowerPlant[1].buildCost +
    p.powerTiers[2] * u.thermalPowerPlant[2].buildCost +
    p.gasTiers[0] * u.gasPlant[0].buildCost +
    p.gasTiers[1] * u.gasPlant[1].buildCost +
    p.gasTiers[2] * u.gasPlant[2].buildCost +
    p.police * ps.policeStation.buildCost +
    p.fire * ps.fireStation.buildCost +
    p.hospital * ps.hospital.buildCost +
    p.elementary * ps.elementarySchool.buildCost +
    p.middle * ps.middleSchool.buildCost +
    p.riverPorts * hubs.riverPort.buildCost +
    p.domesticAirports * hubs.domesticAirport.buildCost +
    p.internationalAirports * hubs.internationalAirport.buildCost +
    p.internationalPorts * hubs.internationalPort.buildCost +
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
  const personStars = intDiv(employed * starBps, BPS_SCALE);
  const avgJobTax = intDiv(money.comBaseTaxPerJobStarPerDay + money.indBaseTaxPerJobStarPerDay, 2);
  const baseTax = personStars * (money.resBaseTaxPerPersonStarPerDay + avgJobTax);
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
  const climateCost = (climate: (typeof PLAYABLE_CLIMATES)[number]): number => {
    const unlocked = config.map.rewardBuildings
      .filter((b) => b.unlockLevel === level && (b.climate === 'all' || b.climate === climate))
      .map((b) => tiers[b.priceTier])
      .sort((a, b) => a - b);
    if (level === 2) {
      return unlocked[0] ?? 0;
    }
    let sum = unlocked.reduce((acc, price) => acc + price, 0);
    if (level === 3) {
      const deferredLv2 = config.map.rewardBuildings
        .filter((b) => b.unlockLevel === 2 && (b.climate === 'all' || b.climate === climate))
        .map((b) => tiers[b.priceTier])
        .sort((a, b) => a - b)
        .slice(1);
      sum += deferredLv2.reduce((acc, price) => acc + price, 0);
    }
    return sum;
  };
  return Math.max(...PLAYABLE_CLIMATES.map(climateCost));
}

function computeHourlyXp(config: BalanceConfig, population: number, dailyTax: number): number {
  const hoursPerDay = Math.max(1, config.time.calendar.gameHoursPerDay);
  const popXp = intDiv(
    integerSqrt(population) * config.experience.satisfactionXpMultipliersBps.neutral,
    BPS_SCALE,
  );
  const incomeXp = intDiv(
    intDiv(dailyTax, hoursPerDay) * config.experience.incomeXpRateBps,
    BPS_SCALE,
  );
  return popXp + incomeXp;
}

function checkLevel1OpeningPace(
  config: BalanceConfig,
  lv1Tax: number,
  collector: ValidationCollector,
): void {
  const lv1Pop = REFERENCE_PROFILES[0]?.population ?? 140;
  const xpPerGh = computeHourlyXp(config, lv1Pop, lv1Tax);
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
  for (const building of config.map.rewardBuildings) {
    if (building.unlockLevel < 2 || building.unlockLevel > 10) {
      continue;
    }
    const currTax = dailyTaxes[building.unlockLevel - 1] ?? 0;
    const prevTax = dailyTaxes[building.unlockLevel - 2] ?? 0;
    const addedTax = currTax - prevTax;
    if (building.dailyMaintenance > addedTax) {
      collector.add(
        `map.rewardBuildings.${building.id}.dailyMaintenance`,
        'CONSTRAINT',
        `奖励建筑 "${building.id}" 日维护费 ${String(building.dailyMaintenance)} 超过第 ${String(building.unlockLevel)} 级新增日税 ${String(addedTax)}`,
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
      `money.referenceDailyMaintenance[${String(index)}]`,
      'CONSTRAINT',
      `第 ${String(profile.level)} 级维护费占日税比 ${String(ratioBps)} bps 超出 [${String(minBps)}, ${String(maxBps)}]`,
    );
  }
  const baseWaterwayTax = computeReferenceDailyTax(config, profile, profile.waterwayStarBps);
  const waterwayFactor = BPS_SCALE - intDiv(config.money.freight.waterwayDiscountBps, 4);
  const waterwayTax =
    profile.level <= 2 ? dailyTax : intDiv(baseWaterwayTax * waterwayFactor, BPS_SCALE);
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
    const xpPerGh = Math.max(1, computeHourlyXp(config, profile.population, tax));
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
  checkMapAndLots(config, collector);
  checkRewardBuildingIntegrity(config, collector);
  checkEconomyHardConstraints(config, collector);
  return collector.toResult();
}
