import type {
  RewardClimate,
  RewardModifierType,
  RewardPriceTier,
  RewardSideEffect,
  RewardTerrainCondition,
  ValidationResult,
} from './types';
import {
  asRecord,
  checkBoolean,
  checkBoundedArray,
  checkCostAndMaint,
  checkDensityLotSizes,
  checkDensityValues,
  checkEnumValue,
  checkFixedArray,
  checkFootprint,
  checkIntFields,
  checkIntMatrix,
  checkIntRange,
  checkIntTuple,
  checkKeyedObjects,
  checkLotDimensionRange,
  checkNonEmptyString,
  checkSatisfactionTiers,
  checkStringArray,
  checkSubRecord,
  checkTieredPolicy,
  checkUniformIntRecord,
  getOwn,
  joinPath,
  MAX_MONEY,
  ValidationCollector,
  type IntBounds,
  type IntFieldSpec,
} from './validate-helpers';

const BPS_BOUNDS: IntBounds = [0, 10_000];
const WIDE_BPS_BOUNDS: IntBounds = [0, 100_000];
const POSITIVE_BPS_BOUNDS: IntBounds = [1, 100_000];
const MONEY_BOUNDS: IntBounds = [0, MAX_MONEY];
const STAR_BOUNDS: IntBounds = [1, 4];

const UTILITY_KEYS = [
  'waterPlant',
  'groundwaterPlant',
  'thermalPowerPlant',
  'windPowerPlant',
  'solarPowerPlant',
  'gasPlant',
] as const;

const PUBLIC_SERVICE_KEYS = [
  'policeStation',
  'fireStation',
  'hospital',
  'elementarySchool',
  'middleSchool',
] as const;

const TRANSPORT_INFRA_KEYS = [
  'twoLaneRoad',
  'fourLaneRoad',
  'highwayGround',
  'highwayElevated',
  'ramp',
  'interchange',
  'railTrack',
  'railFreightStation',
  'railPassengerStation',
  'busStop',
  'busLine',
  'metroStation',
  'metroLine',
] as const;

const HUB_KEYS = [
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
] as const;

const CARGO_KEYS = [
  'agriculture',
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
] as const;

const SUPPLY_KEYS = [
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
  'businessService',
  'fintech',
] as const;

const FOREIGN_CAP_KEYS = [
  'consumerGood',
  'highTech',
  'officeService',
  'industrialGood',
  'agriculture',
  'buildingMaterial',
  'mineral',
] as const;

const ENV_SOURCE_KEYS = [
  'park',
  'waterEdge',
  'forest',
  'heavyIndustrialPollution',
  'mediumIndustrialPollution',
  'lightIndustrialPollution',
  'wasteLandPollution',
  'highwayNoise',
  'railNoise',
  'airportNoise',
  'stadiumNoise',
  'logisticsParkNoise',
  'amusementParkNoise',
  'zooOdor',
  'congestionExhaustMax',
  'metroUnderground',
] as const;

const TRANSPORT_FOOTPRINT_KEYS = [
  'railFreightStation',
  'railPassengerStation',
  'metroStation',
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
] as const;

const ROAD_SEGMENT_KEYS = ['twoLane', 'fourLane', 'highway', 'ramp'] as const;

const INTERSECTION_KEYS = [
  'twoLaneSignal',
  'fourLaneSignal',
  'roundabout',
  'rampJunction',
  'interchange',
] as const;

const EDUCATION_RATE_KEYS = ['elementary', 'middle', 'middleWithLibrary', 'university'] as const;

const REWARD_CLIMATES: readonly RewardClimate[] = ['all', 'cold', 'temperate', 'hot'];
const REWARD_PRICE_TIERS: readonly RewardPriceTier[] = ['small', 'medium', 'large', 'xlarge'];
const REWARD_TERRAIN_CONDITIONS: readonly RewardTerrainCondition[] = [
  'none',
  'empty_land_no_expropriate',
  'adjacent_river_or_lake',
  'adjacent_river_lake_or_mountain',
  'at_least_6_mountain_tiles',
  'adjacent_lake',
  'adjacent_sea_or_large_lake',
];
const REWARD_MODIFIER_TYPES: readonly RewardModifierType[] = [
  'unlock',
  'multiply',
  'add',
  'zero_radius',
];
const REWARD_SIDE_EFFECTS: readonly RewardSideEffect[] = [
  'traffic',
  'noise',
  'freight_noise',
  'odor',
];

const REWARD_MODIFIER_VALUE_BOUNDS: Readonly<Record<RewardModifierType, IntBounds>> = {
  unlock: [1, 1],
  multiply: [1, 100_000],
  zero_radius: [1, 128],
  add: [-100_000, 1_000_000],
};

const MONEY_SCALAR_SPECS: readonly IntFieldSpec[] = [
  ['startingMoney', 0, MAX_MONEY],
  ['clearForestPerTile', 0, MAX_MONEY],
  ['renameCityFee', 0, MAX_MONEY],
  ['resBaseTaxPerPersonStarPerDay', 1, 1_000_000],
  ['comBaseTaxPerJobStarPerDay', 1, 1_000_000],
  ['indBaseTaxPerJobStarPerDay', 1, 1_000_000],
  ['agrBaseTaxPerUnitStarPerDay', 1, 1_000_000],
  ['mineralFloorBuyoutBps', 0, 20_000],
  ['highTaxDowngradeDays', 1, 365],
  ['taxEmaHalfLifeGameHours', 1, 10_000],
  ['videoMoneyGameHours', 1, 10_000],
  ['bankruptcyRedlineDays', 1, 365],
];

const GROWTH_SCALAR_SPECS: readonly IntFieldSpec[] = [
  ['minDemandFactorBps', 0, 10_000],
  ['agricultureDemandScaleBps', 0, 10_000],
  ['solidStarThresholdBps', 0, 10_000],
  ['mallUpgradeSurplusBps', 0, 10_000],
  ['lowPerformanceDowngradeDays', 1, 365],
  ['lowEffectiveStarThresholdBps', 0, 10_000],
  ['visualStarSmoothDays', 1, 365],
  ['visualStarHoldDays', 0, 365],
  ['nearbyMallMaxRoadDistance', 1, 256],
  ['moveOutRateVeryPoorBps', 0, 10_000],
  ['maxEmployersPerResidential', 1, 100],
  ['existingGroupDistanceMultiplierBps', 10_000, 100_000],
  ['dailyJobSwitchUnderemployedBps', 0, 10_000],
  ['dailyJobSwitchLongCommuteBps', 0, 10_000],
  ['longCommuteThresholdMinutes', 1, 600],
  ['conventionCenterOfficeEduRelaxBps', 0, 10_000],
];

const SATISFACTION_FACTOR_SPECS: readonly IntFieldSpec[] = [
  ['missingWaterPenalty', -1_000, 0],
  ['missingPowerPenalty', -1_000, 0],
  ['gasSatisfiedBonus', 0, 1_000],
  ['missingGasPenalty', -1_000, 0],
  ['wasteSatisfiedBonus', 0, 1_000],
  ['missingWasteMaxPenalty', -1_000, 0],
  ['policeSatisfiedBonus', 0, 1_000],
  ['missingPolicePenalty', -1_000, 0],
  ['fireSatisfiedBonus', 0, 1_000],
  ['missingFirePenalty', -1_000, 0],
  ['hospitalSatisfiedBonus', 0, 1_000],
  ['missingHospitalPenalty', -1_000, 0],
  ['elementaryOnlyBonus', 0, 1_000],
  ['elementaryAndMiddleBonus', 0, 1_000],
  ['missingAllSchoolsPenalty', -1_000, 0],
  ['missingMiddleSchoolPenalty', -1_000, 0],
  ['nearbyMallBonus', 0, 1_000],
  ['missingNearbyMallPenalty', -1_000, 0],
  ['commutePenaltyPer10Min', -1_000, 0],
  ['commuteMaxPenalty', -1_000, 0],
  ['unemployedPenalty', -1_000, 0],
  ['underemployedBy2PlusPenalty', -1_000, 0],
  ['envPositivePer10', 0, 1_000],
  ['envPositiveCap', 0, 1_000],
  ['envNegativePer10', -1_000, 0],
];

const TERRAIN_INT_SPECS: readonly IntFieldSpec[] = [
  ['mapSize', 64, 1_024],
  ['regionGridSize', 1, 16],
  ['heightLevels', 1, 16],
  ['slopeRunTiles', 1, 8],
  ['navigableRiverWidth', 1, 32],
  ['navigableRiverBendMaxWidth', 1, 32],
  ['maxBridgeSpan', 1, 64],
  ['maxBridgeableGap', 1, 256],
  ['minBuildableRatioBps', 0, 10_000],
  ['minSharedEdgeBuildableSpan', 1, 256],
  ['minSharedEdgeInwardDepth', 1, 64],
  ['largeLakeMinTiles', 1, 65_536],
  ['regionBatchGenerateSize', 1, 64],
  ['regionPregenerateRemainingSlots', 0, 64],
];

const CONSTRUCTION_SEC_SPECS: readonly IntFieldSpec[] = [
  ['twoLaneRoad', 1, 864_000],
  ['park', 1, 864_000],
  ['busStop', 1, 864_000],
  ['busLine', 1, 864_000],
  ['clearForestPerTile', 1, 864_000],
  ['fourLaneRoad', 1, 864_000],
  ['ramp', 1, 864_000],
  ['wasteLand', 1, 864_000],
  ['utilityTier1', 1, 864_000],
  ['policeStation', 1, 864_000],
  ['fireStation', 1, 864_000],
  ['elementarySchool', 1, 864_000],
  ['hospital', 1, 864_000],
  ['middleSchool', 1, 864_000],
  ['utilityTier2', 1, 864_000],
  ['riverPort', 1, 864_000],
  ['linearInfraTilesPerChunk', 1, 256],
  ['linearInfraSecPerChunk', 1, 864_000],
  ['linearInfraMinSec', 1, 864_000],
  ['elevatedExtraSec', 0, 864_000],
  ['railFreightStation', 1, 864_000],
  ['railPassengerStation', 1, 864_000],
  ['metroStation', 1, 864_000],
  ['utilityTier3', 1, 864_000],
  ['interchange', 1, 864_000],
  ['domesticAirport', 1, 864_000],
  ['internationalAirport', 1, 864_000],
  ['internationalPort', 1, 864_000],
  ['rewardLevel2To4', 1, 864_000],
  ['rewardLevel5To7', 1, 864_000],
  ['rewardLevel8To10', 1, 864_000],
  ['buildingNewGrowth', 1, 864_000],
  ['expropriateOrDisconnectVacate', 1, 864_000],
];

const TIME_SCALAR_SPECS: readonly IntFieldSpec[] = [
  ['syncIntervalSec', 1, 10_000_000],
  ['settlementIntervalSec', 1, 10_000_000],
  ['offlineThresholdHumanSec', 1, 10_000_000],
  ['offlineThresholdBotSec', 1, 10_000_000],
  ['sessionResumeThresholdSec', 1, 10_000_000],
  ['inMarketWindowSec', 1, 10_000_000],
  ['offlineCapGameHours', 1, 100_000],
  ['offlineExtendGameHours', 1, 100_000],
  ['offlineSimMaxGameDays', 1, 100_000],
  ['offlineDetailGameHours', 1, 100_000],
  ['offlineDetailDegradedGameHours', 1, 100_000],
  ['newCityProtectionDays', 0, 3_650],
  ['borderStubDeadlineDays', 1, 3_650],
  ['borderStubGraceSec', 0, 10_000_000],
  ['borderFreezeGraceSec', 0, 10_000_000],
  ['bankruptcyProtectionSec', 1, 10_000_000],
  ['bankruptcyOfflineOnlineBufferSec', 0, 10_000_000],
  ['slotHoldTtlSec', 1, 10_000_000],
  ['inviteCardTtlSec', 1, 10_000_000],
  ['freeRenameCooldownDays', 0, 3_650],
  ['friendRejectCooldownDays', 0, 3_650],
  ['tollPayoutMergeIntervalSec', 1, 10_000_000],
];

function checkPublicServiceCost(
  value: unknown,
  path: string,
  collector: ValidationCollector,
): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkIntFields(
    rec,
    [
      ['buildCost', 0, MAX_MONEY],
      ['fixedDailyMaintenance', 0, MAX_MONEY],
      ['perCoveredPopDailyMaintenance', 0, 1_000_000],
    ],
    path,
    collector,
  );
}

function checkFreightMoney(money: Record<string, unknown>, collector: ValidationCollector): void {
  const freight = checkSubRecord(money, 'freight', 'money', collector);
  if (!freight) {
    return;
  }
  checkUniformIntRecord(
    freight,
    ['waterwayDiscountBps', 'airportDiscountBps', 'portDiscountBps', 'dailyTollCapOfTaxBps'],
    BPS_BOUNDS,
    'money.freight',
    collector,
  );
  checkUniformIntRecord(
    getOwn(freight, 'tollRateBps'),
    ['road', 'rail', 'waterway', 'exportGateway'],
    BPS_BOUNDS,
    'money.freight.tollRateBps',
    collector,
  );
  checkKeyedObjects(
    getOwn(freight, 'unitCargoValue'),
    CARGO_KEYS,
    'money.freight.unitCargoValue',
    (item, itemPath, col) => {
      checkIntTuple(item, 4, [0, 10_000_000], itemPath, col);
    },
    collector,
  );
}

function checkMoneyZoning(money: Record<string, unknown>, collector: ValidationCollector): void {
  const zoning = checkSubRecord(money, 'zoning', 'money', collector);
  if (!zoning) {
    return;
  }
  checkDensityValues(
    getOwn(zoning, 'residentialBuildCost'),
    'money.zoning.residentialBuildCost',
    MONEY_BOUNDS,
    collector,
  );
  checkDensityValues(
    getOwn(zoning, 'commercialBuildCost'),
    'money.zoning.commercialBuildCost',
    MONEY_BOUNDS,
    collector,
  );
  checkDensityValues(
    getOwn(zoning, 'industrialBuildCost'),
    'money.zoning.industrialBuildCost',
    MONEY_BOUNDS,
    collector,
  );
  checkIntRange(
    getOwn(zoning, 'agricultureBuildCost'),
    0,
    MAX_MONEY,
    'money.zoning.agricultureBuildCost',
    collector,
  );
  checkCostAndMaint(getOwn(zoning, 'park'), 'money.zoning.park', collector);
  checkCostAndMaint(getOwn(zoning, 'wasteLand'), 'money.zoning.wasteLand', collector);
}

function checkMoneyInfraAndFacilities(
  money: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkKeyedObjects(
    getOwn(money, 'transportInfra'),
    TRANSPORT_INFRA_KEYS,
    'money.transportInfra',
    checkCostAndMaint,
    collector,
  );
  checkMoneyZoning(money, collector);
  checkKeyedObjects(
    getOwn(money, 'utilities'),
    UTILITY_KEYS,
    'money.utilities',
    (item, itemPath, col) => {
      checkFixedArray(item, 3, itemPath, checkCostAndMaint, col);
    },
    collector,
  );
  checkKeyedObjects(
    getOwn(money, 'publicServices'),
    PUBLIC_SERVICE_KEYS,
    'money.publicServices',
    checkPublicServiceCost,
    collector,
  );
  checkKeyedObjects(getOwn(money, 'hubs'), HUB_KEYS, 'money.hubs', checkCostAndMaint, collector);
}

function checkMoneyPoliciesAndLimits(
  money: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkTieredPolicy(
    getOwn(money, 'taxRateMultipliersBps'),
    'money.taxRateMultipliersBps',
    POSITIVE_BPS_BOUNDS,
    collector,
  );
  checkTieredPolicy(
    getOwn(money, 'budgetMaintMultipliersBps'),
    'money.budgetMaintMultipliersBps',
    POSITIVE_BPS_BOUNDS,
    collector,
  );
  checkTieredPolicy(
    getOwn(money, 'budgetSatisfactionMultipliersBps'),
    'money.budgetSatisfactionMultipliersBps',
    POSITIVE_BPS_BOUNDS,
    collector,
  );
  checkUniformIntRecord(
    getOwn(money, 'terrainCostMultipliersBps'),
    ['flat', 'slope', 'bridge'],
    POSITIVE_BPS_BOUNDS,
    'money.terrainCostMultipliersBps',
    collector,
  );
  checkUniformIntRecord(
    getOwn(money, 'rewardPriceTiers'),
    ['small', 'medium', 'large', 'xlarge'],
    MONEY_BOUNDS,
    'money.rewardPriceTiers',
    collector,
  );
}

function validateMoneyGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const money = checkSubRecord(root, 'money', '', collector);
  if (!money) {
    return;
  }
  checkIntFields(money, MONEY_SCALAR_SPECS, 'money', collector);
  checkMoneyPoliciesAndLimits(money, collector);
  checkMoneyInfraAndFacilities(money, collector);
  checkFreightMoney(money, collector);
  checkUniformIntRecord(
    getOwn(money, 'freeGrantDailyLimits'),
    [
      'videoMoney',
      'speedUpConstruction',
      'rerollSlot',
      'doubleOffline',
      'extendOffline',
      'doubleLevelUpReward',
    ],
    [0, 1_000],
    'money.freeGrantDailyLimits',
    collector,
  );
  checkIntTuple(
    getOwn(money, 'levelUpRewards'),
    10,
    MONEY_BOUNDS,
    'money.levelUpRewards',
    collector,
  );
  checkIntTuple(
    getOwn(money, 'videoMoneyFloors'),
    10,
    MONEY_BOUNDS,
    'money.videoMoneyFloors',
    collector,
  );
  checkIntTuple(
    getOwn(money, 'referenceDailyMaintenance'),
    10,
    [1, MAX_MONEY],
    'money.referenceDailyMaintenance',
    collector,
  );
  checkIntTuple(
    getOwn(money, 'bankruptcyRedlines'),
    10,
    [-MAX_MONEY, 0],
    'money.bankruptcyRedlines',
    collector,
  );
}

function validateExperienceGroup(
  root: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const exp = checkSubRecord(root, 'experience', '', collector);
  if (!exp) {
    return;
  }
  checkIntRange(
    getOwn(exp, 'incomeXpRatePerYuanBps'),
    0,
    10_000,
    'experience.incomeXpRatePerYuanBps',
    collector,
  );
  checkSatisfactionTiers(
    getOwn(exp, 'satisfactionXpMultipliersBps'),
    'experience.satisfactionXpMultipliersBps',
    WIDE_BPS_BOUNDS,
    collector,
  );
  checkIntTuple(
    getOwn(exp, 'levelThresholds'),
    10,
    MONEY_BOUNDS,
    'experience.levelThresholds',
    collector,
  );
  checkIntTuple(
    getOwn(exp, 'resComStarCaps'),
    10,
    STAR_BOUNDS,
    'experience.resComStarCaps',
    collector,
  );
  checkIntTuple(getOwn(exp, 'indStarCaps'), 10, STAR_BOUNDS, 'experience.indStarCaps', collector);
  checkIntTuple(getOwn(exp, 'agrStarCaps'), 10, STAR_BOUNDS, 'experience.agrStarCaps', collector);
  checkIntTuple(
    getOwn(exp, 'agrStarCapsWithTechPark'),
    10,
    STAR_BOUNDS,
    'experience.agrStarCapsWithTechPark',
    collector,
  );
}

function checkGrowthZoningAndLots(
  growth: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkDensityValues(
    getOwn(growth, 'densityMultipliers'),
    'growth.densityMultipliers',
    [1, 100],
    collector,
  );
  checkUniformIntRecord(
    getOwn(growth, 'brushDepth'),
    ['residential', 'commercial', 'industrial', 'agriculture'],
    [1, 32],
    'growth.brushDepth',
    collector,
  );
  const lotSizes = checkSubRecord(growth, 'lotSizes', 'growth', collector);
  if (lotSizes) {
    checkKeyedObjects(
      lotSizes,
      ['residential', 'mall', 'office', 'industrial'],
      'growth.lotSizes',
      checkDensityLotSizes,
      collector,
    );
    checkLotDimensionRange(
      getOwn(lotSizes, 'agriculture'),
      'growth.lotSizes.agriculture',
      collector,
    );
  }
  const lowBase = checkSubRecord(growth, 'lowDensityBasePerTile', 'growth', collector);
  if (lowBase) {
    checkIntFields(
      lowBase,
      [
        ['residentialResidents', 1, 10_000],
        ['mallJobs', 1, 10_000],
        ['mallServiceCapacityPerDay', 1, 10_000],
        ['officeJobs', 1, 10_000],
        ['industrialJobs', 1, 10_000],
        ['agricultureJobsBps', 1, 100_000],
        ['agricultureOutputPerDay', 1, 10_000],
        ['agricultureTechParkOutputMultiplierBps', 1, 100_000],
      ],
      'growth.lowDensityBasePerTile',
      collector,
    );
  }
}

function checkGrowthEducationAndScoring(
  growth: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkUniformIntRecord(
    getOwn(growth, 'siteScoreWeightsBps'),
    ['sameKindAdjacency', 'environment'],
    BPS_BOUNDS,
    'growth.siteScoreWeightsBps',
    collector,
  );
  checkUniformIntRecord(
    getOwn(growth, 'categoryScoreMultipliersBps'),
    [
      'base',
      'terrainMatch',
      'climateMatch',
      'surroundingSameKind',
      'relatedAgriculture',
      'techParkForHighTech',
      'metroDowntownForFintech',
    ],
    POSITIVE_BPS_BOUNDS,
    'growth.categoryScoreMultipliersBps',
    collector,
  );
  checkUniformIntRecord(
    getOwn(growth, 'educationAdvanceRateBps'),
    EDUCATION_RATE_KEYS,
    BPS_BOUNDS,
    'growth.educationAdvanceRateBps',
    collector,
  );
  checkUniformIntRecord(
    getOwn(growth, 'educationCapBps'),
    EDUCATION_RATE_KEYS,
    BPS_BOUNDS,
    'growth.educationCapBps',
    collector,
  );
  checkUniformIntRecord(
    getOwn(growth, 'talentCenterShiftBps'),
    ['totalShift', 'toMiddle', 'toUniversity'],
    BPS_BOUNDS,
    'growth.talentCenterShiftBps',
    collector,
  );
}

function checkGrowthSatisfaction(
  growth: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const sat = checkSubRecord(growth, 'satisfaction', 'growth', collector);
  if (!sat) {
    return;
  }
  checkIntFields(
    sat,
    [
      ['baseScore', 0, 10_000],
      ['minScore', 0, 10_000],
      ['maxScore', 0, 10_000],
      ['hourlyMoveRatioBps', 1, 10_000],
      ['newServiceGraceGameHours', 0, 10_000],
      ['newServiceRampGameHours', 0, 10_000],
      ['maxCitywideRewardBonus', 0, 10_000],
    ],
    'growth.satisfaction',
    collector,
  );
  checkIntTuple(
    getOwn(sat, 'thresholds'),
    4,
    [0, 10_000],
    'growth.satisfaction.thresholds',
    collector,
  );
  const factors = checkSubRecord(sat, 'factors', 'growth.satisfaction', collector);
  if (factors) {
    checkIntFields(factors, SATISFACTION_FACTOR_SPECS, 'growth.satisfaction.factors', collector);
    checkTieredPolicy(
      getOwn(factors, 'residentialTaxDelta'),
      'growth.satisfaction.factors.residentialTaxDelta',
      [-1_000, 1_000],
      collector,
    );
  }
}

function checkGrowthSatisfactionAndEnv(
  growth: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkGrowthSatisfaction(growth, collector);
  const env = checkSubRecord(growth, 'environment', 'growth', collector);
  if (!env) {
    return;
  }
  checkIntFields(
    env,
    [
      ['maxCitywideRewardBonus', 0, 1_000],
      ['museumEnvThresholdRelax', -1_000, 0],
    ],
    'growth.environment',
    collector,
  );
  checkIntTuple(
    getOwn(env, 'envIncomeStarThresholds'),
    4,
    [-10_000, 10_000],
    'growth.environment.envIncomeStarThresholds',
    collector,
  );
  checkKeyedObjects(
    getOwn(env, 'sources'),
    ENV_SOURCE_KEYS,
    'growth.environment.sources',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntFields(
          rec,
          [
            ['radius', 0, 128],
            ['centerScore', -1_000, 1_000],
          ],
          itemPath,
          col,
        );
      }
    },
    collector,
  );
}

function validateGrowthGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const growth = checkSubRecord(root, 'growth', '', collector);
  if (!growth) {
    return;
  }
  checkGrowthZoningAndLots(growth, collector);
  checkIntFields(growth, GROWTH_SCALAR_SPECS, 'growth', collector);
  checkTieredPolicy(
    getOwn(growth, 'taxDemandMultipliersBps'),
    'growth.taxDemandMultipliersBps',
    WIDE_BPS_BOUNDS,
    collector,
  );
  checkIntTuple(
    getOwn(growth, 'residentialBaseDemandByLevel'),
    10,
    [0, 1_000_000],
    'growth.residentialBaseDemandByLevel',
    collector,
  );
  checkIntTuple(
    getOwn(growth, 'demandBarSmoothConstantByLevel'),
    10,
    [1, 1_000_000],
    'growth.demandBarSmoothConstantByLevel',
    collector,
  );
  checkIntTuple(
    getOwn(growth, 'maxNewBuildingsPerCategoryPerHourByLevel'),
    10,
    [1, 10_000],
    'growth.maxNewBuildingsPerCategoryPerHourByLevel',
    collector,
  );
  checkIntMatrix(
    getOwn(growth, 'jobStarDistributionBps'),
    [4, 4],
    BPS_BOUNDS,
    'growth.jobStarDistributionBps',
    collector,
  );
  checkSatisfactionTiers(
    getOwn(growth, 'moveInRateBySatBps'),
    'growth.moveInRateBySatBps',
    BPS_BOUNDS,
    collector,
  );
  checkIntMatrix(
    getOwn(growth, 'newResidentEducationBps'),
    [10, 4],
    BPS_BOUNDS,
    'growth.newResidentEducationBps',
    collector,
  );
  checkGrowthEducationAndScoring(growth, collector);
  checkGrowthSatisfactionAndEnv(growth, collector);
}

function isRewardModifierType(value: unknown): value is RewardModifierType {
  return typeof value === 'string' && (REWARD_MODIFIER_TYPES as readonly string[]).includes(value);
}

function checkRewardModifier(value: unknown, path: string, collector: ValidationCollector): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  const modType = getOwn(rec, 'modifierType');
  checkEnumValue(modType, REWARD_MODIFIER_TYPES, joinPath(path, 'modifierType'), collector);
  checkNonEmptyString(getOwn(rec, 'target'), joinPath(path, 'target'), collector);
  const [minVal, maxVal] = isRewardModifierType(modType)
    ? REWARD_MODIFIER_VALUE_BOUNDS[modType]
    : REWARD_MODIFIER_VALUE_BOUNDS.add;
  checkIntRange(getOwn(rec, 'value'), minVal, maxVal, joinPath(path, 'value'), collector);
}

function checkRewardBuilding(value: unknown, path: string, collector: ValidationCollector): void {
  const rec = asRecord(value, path, collector);
  if (!rec) {
    return;
  }
  checkNonEmptyString(getOwn(rec, 'id'), joinPath(path, 'id'), collector);
  checkNonEmptyString(getOwn(rec, 'name'), joinPath(path, 'name'), collector);
  checkIntRange(getOwn(rec, 'unlockLevel'), 1, 10, joinPath(path, 'unlockLevel'), collector);
  checkEnumValue(getOwn(rec, 'climate'), REWARD_CLIMATES, joinPath(path, 'climate'), collector);
  checkEnumValue(
    getOwn(rec, 'priceTier'),
    REWARD_PRICE_TIERS,
    joinPath(path, 'priceTier'),
    collector,
  );
  checkIntRange(
    getOwn(rec, 'dailyMaintenance'),
    0,
    MAX_MONEY,
    joinPath(path, 'dailyMaintenance'),
    collector,
  );
  checkFootprint(getOwn(rec, 'footprint'), joinPath(path, 'footprint'), collector);
  checkEnumValue(
    getOwn(rec, 'terrainCondition'),
    REWARD_TERRAIN_CONDITIONS,
    joinPath(path, 'terrainCondition'),
    collector,
  );
  checkBoolean(getOwn(rec, 'usedByServer'), joinPath(path, 'usedByServer'), collector);
  checkBoundedArray(
    getOwn(rec, 'modifiers'),
    [1, 16],
    joinPath(path, 'modifiers'),
    checkRewardModifier,
    collector,
  );
  checkBoundedArray(
    getOwn(rec, 'sideEffects'),
    [0, 16],
    joinPath(path, 'sideEffects'),
    (item, itemPath, col) => {
      checkEnumValue(item, REWARD_SIDE_EFFECTS, itemPath, col);
    },
    collector,
  );
}

function checkMapTerrainAndFacilities(
  map: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const terrain = checkSubRecord(map, 'terrain', 'map', collector);
  if (terrain) {
    checkIntFields(terrain, TERRAIN_INT_SPECS, 'map.terrain', collector);
    checkFootprint(
      getOwn(terrain, 'waterfrontFlatLotSize'),
      'map.terrain.waterfrontFlatLotSize',
      collector,
    );
    checkFootprint(
      getOwn(terrain, 'riverPortMinWaterfrontFootprint'),
      'map.terrain.riverPortMinWaterfrontFootprint',
      collector,
    );
    checkFootprint(
      getOwn(terrain, 'internationalPortMinWaterfrontFootprint'),
      'map.terrain.internationalPortMinWaterfrontFootprint',
      collector,
    );
  }
  checkKeyedObjects(
    getOwn(map, 'publicServices'),
    PUBLIC_SERVICE_KEYS,
    'map.publicServices',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntRange(getOwn(rec, 'radius'), 1, 256, joinPath(itemPath, 'radius'), col);
        checkFootprint(getOwn(rec, 'footprint'), joinPath(itemPath, 'footprint'), col);
      }
    },
    collector,
  );
  checkKeyedObjects(
    getOwn(map, 'utilities'),
    UTILITY_KEYS,
    'map.utilities',
    (item, itemPath, col) => {
      checkFixedArray(
        item,
        3,
        itemPath,
        (tier, tierPath, c) => {
          const rec = asRecord(tier, tierPath, c);
          if (rec) {
            checkIntRange(getOwn(rec, 'capacity'), 1, 1_000_000, joinPath(tierPath, 'capacity'), c);
            checkFootprint(getOwn(rec, 'footprint'), joinPath(tierPath, 'footprint'), c);
          }
        },
        col,
      );
    },
    collector,
  );
}

function validateMapGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const map = checkSubRecord(root, 'map', '', collector);
  if (!map) {
    return;
  }
  checkMapTerrainAndFacilities(map, collector);
  checkIntRange(
    getOwn(map, 'wastePopulationPerTile'),
    1,
    100_000,
    'map.wastePopulationPerTile',
    collector,
  );
  checkKeyedObjects(
    getOwn(map, 'transportFootprints'),
    TRANSPORT_FOOTPRINT_KEYS,
    'map.transportFootprints',
    checkFootprint,
    collector,
  );
  const rules = checkSubRecord(map, 'worldRules', 'map', collector);
  if (rules) {
    checkIntFields(
      rules,
      [
        ['rerollCandidatePoolSize', 1, 64],
        ['maxRecentPreviewSlots', 0, 64],
        ['maxSlotHoldsPerPlayer', 1, 64],
        ['minBorderPortSpacing', 1, 128],
        ['borderStubCooldownDays', 0, 365],
        ['borderReconnectGraceDays', 0, 365],
        ['mainComponentSwitchRatioBps', 0, 10_000],
        ['mainComponentSwitchConsecutiveSyncs', 1, 100],
      ],
      'map.worldRules',
      collector,
    );
  }
  checkBoundedArray(
    getOwn(map, 'rewardBuildings'),
    [1, 64],
    'map.rewardBuildings',
    checkRewardBuilding,
    collector,
  );
}

function checkDemandVisitors(
  demand: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  const visitors = checkSubRecord(demand, 'visitors', 'demand', collector);
  if (!visitors) {
    return;
  }
  checkIntFields(
    visitors,
    [
      ['touristBaseConnectivityBps', 0, 100_000],
      ['perConnectedNeighborConnectivityBps', 0, 100_000],
      ['maxConnectedNeighborsCounted', 1, 16],
      ['railPassengerStationConnectivityBps', 0, 100_000],
      ['domesticAirportConnectivityBps', 0, 100_000],
      ['internationalAirportConnectivityBps', 0, 100_000],
      ['shopperNeighborPopRateBps', 0, 10_000],
      ['shopperMaxMallCapacityShareBps', 0, 10_000],
      ['shopperAbsoluteDailyCap', 0, 10_000_000],
    ],
    'demand.visitors',
    collector,
  );
  checkUniformIntRecord(
    getOwn(visitors, 'dailySpendBps'),
    ['shortTourist', 'longTourist', 'shopper'],
    WIDE_BPS_BOUNDS,
    'demand.visitors.dailySpendBps',
    collector,
  );
}

function checkDemandSupplyAndResident(
  demand: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkKeyedObjects(
    getOwn(demand, 'supplyPerWorkerDayBps'),
    SUPPLY_KEYS,
    'demand.supplyPerWorkerDayBps',
    (item, itemPath, col) => {
      checkIntTuple(item, 4, WIDE_BPS_BOUNDS, itemPath, col);
    },
    collector,
  );
  const resDemand = checkSubRecord(demand, 'residentDemandPerDayBps', 'demand', collector);
  if (!resDemand) {
    return;
  }
  checkIntTuple(
    getOwn(resDemand, 'consumerGoodByStar'),
    4,
    WIDE_BPS_BOUNDS,
    'demand.residentDemandPerDayBps.consumerGoodByStar',
    collector,
  );
  checkIntTuple(
    getOwn(resDemand, 'highTechByStar'),
    4,
    WIDE_BPS_BOUNDS,
    'demand.residentDemandPerDayBps.highTechByStar',
    collector,
  );
  checkIntTuple(
    getOwn(resDemand, 'mallConsumptionByStar'),
    4,
    WIDE_BPS_BOUNDS,
    'demand.residentDemandPerDayBps.mallConsumptionByStar',
    collector,
  );
  checkUniformIntRecord(
    resDemand,
    ['agricultureAllStars', 'buildingMaterialPerResident'],
    WIDE_BPS_BOUNDS,
    'demand.residentDemandPerDayBps',
    collector,
  );
}

function validateDemandGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const demand = checkSubRecord(root, 'demand', '', collector);
  if (!demand) {
    return;
  }
  checkDemandSupplyAndResident(demand, collector);
  checkIntFields(
    demand,
    [
      ['officeHighTechDemandPerJobBps', 0, 100_000],
      ['buildingMaterialSpendWindowDays', 1, 365],
      ['buildingMaterialSpendUnitPrice', 1, 10_000_000],
      ['officeServiceDemandPerNonOfficeJobBps', 0, 100_000],
      ['saleRateSmoothWindow', 1, 365],
    ],
    'demand',
    collector,
  );
  checkUniformIntRecord(
    getOwn(demand, 'factoryMaterialConsumptionPerJobBps'),
    ['mineral', 'industrialGood', 'agriculture'],
    WIDE_BPS_BOUNDS,
    'demand.factoryMaterialConsumptionPerJobBps',
    collector,
  );
  checkKeyedObjects(
    getOwn(demand, 'foreignMarketCaps'),
    FOREIGN_CAP_KEYS,
    'demand.foreignMarketCaps',
    (item, itemPath, col) => {
      checkUniformIntRecord(item, ['baseCap', 'perGatewayCityCap'], [0, 10_000_000], itemPath, col);
    },
    collector,
  );
  checkStringArray(
    getOwn(demand, 'foreignDestinationNames'),
    [1, 64],
    'demand.foreignDestinationNames',
    collector,
  );
  checkDemandVisitors(demand, collector);
}

function checkTrafficRoadsAndIntersections(
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkKeyedObjects(
    getOwn(traffic, 'roadSegments'),
    ROAD_SEGMENT_KEYS,
    'traffic.roadSegments',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntFields(
          rec,
          [
            ['lanes', 1, 16],
            ['laneDailyCapacityPcu', 1, 100_000],
            ['baseTravelTimeCentiMinPerTile', 1, 10_000],
          ],
          itemPath,
          col,
        );
      }
    },
    collector,
  );
  checkKeyedObjects(
    getOwn(traffic, 'intersections'),
    INTERSECTION_KEYS,
    'traffic.intersections',
    (item, itemPath, col) => {
      const rec = asRecord(item, itemPath, col);
      if (rec) {
        checkIntFields(
          rec,
          [
            ['baseCapacityPcu', 1, 1_000_000],
            ['baseDelayCentiMin', 0, 10_000],
          ],
          itemPath,
          col,
        );
      }
    },
    collector,
  );
}

function checkTrafficRoadsAndTransit(
  traffic: Record<string, unknown>,
  collector: ValidationCollector,
): void {
  checkTrafficRoadsAndIntersections(traffic, collector);
  const transit = checkSubRecord(traffic, 'transit', 'traffic', collector);
  if (!transit) {
    return;
  }
  checkIntFields(
    transit,
    [
      ['busWalkRadiusTiles', 1, 128],
      ['metroWalkRadiusTiles', 1, 128],
      ['walkTimeCentiMinPerTile', 0, 10_000],
      ['busWaitTimeCentiMin', 0, 10_000],
      ['metroWaitTimeCentiMin', 0, 10_000],
      ['transferPenaltyCentiMin', 0, 10_000],
      ['metroTravelTimeCentiMinPerTile', 1, 10_000],
      ['dailyModeShareStepBps', 1, 10_000],
    ],
    'traffic.transit',
    collector,
  );
  const vCost = checkSubRecord(transit, 'virtualCost', 'traffic.transit', collector);
  if (vCost) {
    checkUniformIntRecord(
      vCost,
      ['fuelPerTile', 'busFare', 'metroFare'],
      [0, 10_000],
      'traffic.transit.virtualCost',
      collector,
    );
    checkDensityValues(
      getOwn(vCost, 'parkingFeeByDensity'),
      'traffic.transit.virtualCost.parkingFeeByDensity',
      [0, 10_000],
      collector,
    );
  }
  checkIntTuple(
    getOwn(transit, 'costToTimeByIncomeStarBps'),
    4,
    WIDE_BPS_BOUNDS,
    'traffic.transit.costToTimeByIncomeStarBps',
    collector,
  );
}

function validateTrafficGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const traffic = checkSubRecord(root, 'traffic', '', collector);
  if (!traffic) {
    return;
  }
  checkIntFields(
    traffic,
    [
      ['trafficZoneSize', 1, 256],
      ['dailyAssignmentIterations', 1, 100],
    ],
    'traffic',
    collector,
  );
  const pcu = checkSubRecord(traffic, 'pcuConversion', 'traffic', collector);
  if (pcu) {
    checkIntFields(
      pcu,
      [
        ['commuteCarTripsPerWorker', 1, 100],
        ['visitorsPerCarTrip', 1, 100],
        ['cargoUnitsPerTruck', 1, 1_000],
        ['truckPcu', 1, 100],
        ['busPassengerCapacity', 1, 1_000],
        ['busPcu', 1, 100],
      ],
      'traffic.pcuConversion',
      collector,
    );
    checkIntTuple(
      getOwn(pcu, 'shoppingCarTripsPerResidentByStarBps'),
      4,
      WIDE_BPS_BOUNDS,
      'traffic.pcuConversion.shoppingCarTripsPerResidentByStarBps',
      collector,
    );
  }
  checkUniformIntRecord(
    getOwn(traffic, 'congestion'),
    ['minBps', 'maxBps', 'loadSquareFactorBps', 'clientTransitMinBps', 'clientTransitMaxBps'],
    [1, 500_000],
    'traffic.congestion',
    collector,
  );
  checkTrafficRoadsAndTransit(traffic, collector);
}

function validateTimeGroup(root: Record<string, unknown>, collector: ValidationCollector): void {
  const time = checkSubRecord(root, 'time', '', collector);
  if (!time) {
    return;
  }
  const calendar = checkSubRecord(time, 'calendar', 'time', collector);
  if (calendar) {
    checkIntFields(
      calendar,
      [
        ['secPerGameHour', 1, 3_600],
        ['gameHoursPerDay', 1, 168],
        ['gameDaysPerMonth', 1, 365],
        ['gameMonthsPerYear', 1, 24],
      ],
      'time.calendar',
      collector,
    );
  }
  const construction = checkSubRecord(time, 'constructionSec', 'time', collector);
  if (construction) {
    checkIntFields(construction, CONSTRUCTION_SEC_SPECS, 'time.constructionSec', collector);
    checkDensityValues(
      getOwn(construction, 'buildingRebuildByDensity'),
      'time.constructionSec.buildingRebuildByDensity',
      [1, 864_000],
      collector,
    );
  }
  checkUniformIntRecord(
    getOwn(time, 'operation'),
    ['undoWindowSec', 'completionMailThresholdSec', 'videoSpeedUpReductionSec'],
    [0, 86_400],
    'time.operation',
    collector,
  );
  checkIntFields(time, TIME_SCALAR_SPECS, 'time', collector);
  checkUniformIntRecord(
    getOwn(time, 'retentionDays'),
    ['inactiveCityEnd', 'historyCityCleanup', 'mail', 'credit', 'regionResult'],
    [1, 3_650],
    'time.retentionDays',
    collector,
  );
}

/**
 * 校验未知输入是否完整符合 BalanceConfig 的 Schema（字段存在性、类型、枚举、数组长度与合理上下界）。
 * 纯 TypeScript 实现，无任何外部依赖或平台 API。
 */
export function validateBalanceConfig(config: unknown): ValidationResult {
  const collector = new ValidationCollector();
  const root = asRecord(config, '', collector);
  if (!root) {
    return collector.toResult();
  }
  const version = getOwn(root, 'version');
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    collector.add('version', 'VERSION', '版本号必须为正整数');
  }
  validateMoneyGroup(root, collector);
  validateExperienceGroup(root, collector);
  validateGrowthGroup(root, collector);
  validateMapGroup(root, collector);
  validateDemandGroup(root, collector);
  validateTrafficGroup(root, collector);
  validateTimeGroup(root, collector);
  return collector.toResult();
}
