import { REWARD_BUILDINGS_V1 } from './reward-buildings';
import type {
  BalanceConfig,
  CostAndMaintenance,
  DensityLotSizesConfig,
  EnvironmentSourceConfig,
  Footprint,
  LotDimensionRange,
  PublicServiceCostConfig,
  PublicServiceCoverageConfig,
  Tuple3,
  UtilityTierCapacityConfig,
} from './types';
import { deepFreeze } from './validate-helpers';

/** 万分比整数基准（10_000 表示 100% / 1.0）。 */
export const BPS_SCALE = 10_000;

/** 货币子单位换算基准（100 分 = ¥1）。 */
export const CURRENCY_SUBUNIT_PER_YUAN = 100;

/** 当前默认数值配置版本号。 */
export const CONFIG_VERSION = 1;

function cm(buildCost: number, dailyMaintenance: number): CostAndMaintenance {
  return { buildCost, dailyMaintenance };
}

function fp(width: number, depth: number): Footprint {
  return { width, depth };
}

function lot(minW: number, maxW: number, minD: number, maxD: number): LotDimensionRange {
  return { width: { min: minW, max: maxW }, depth: { min: minD, max: maxD } };
}

function svcCost(
  buildCost: number,
  fixedDailyMaintenance: number,
  perCoveredPopDailyMaintenance: number,
): PublicServiceCostConfig {
  return { buildCost, fixedDailyMaintenance, perCoveredPopDailyMaintenance };
}

function svcCov(radius: number, width: number, depth: number): PublicServiceCoverageConfig {
  return { radius, footprint: fp(width, depth) };
}

function envSrc(radius: number, centerScore: number): EnvironmentSourceConfig {
  return { radius, centerScore };
}

function utilTier(capacity: number, width: number, depth: number): UtilityTierCapacityConfig {
  return { capacity, footprint: fp(width, depth) };
}

function makeStandardUtilityCapacity(): Tuple3<UtilityTierCapacityConfig> {
  return [utilTier(300, 2, 2), utilTier(1_200, 3, 3), utilTier(4_800, 4, 4)];
}

function makeRenewablePowerCosts(): Tuple3<CostAndMaintenance> {
  return [cm(800_000, 78_000), cm(4_200_000, 240_000), cm(15_000_000, 960_000)];
}

function makeCommercialLotSizes(): DensityLotSizesConfig {
  return {
    low: lot(1, 2, 2, 3),
    medium: lot(2, 3, 2, 3),
    high: lot(3, 4, 3, 3),
  };
}

/** Q-006 v1 完整不可变数值配置表（客户端与服务端共用，全部资金单位为整数分）。 */
export const BALANCE_CONFIG_V1: BalanceConfig = deepFreeze({
  version: CONFIG_VERSION,

  money: {
    startingMoney: 3_500_000,
    clearForestPerTile: 1_500,
    renameCityFee: 500_000,
    taxRateMultipliersBps: { low: 7_500, normal: 10_000, high: 12_500 },
    resBaseTaxPerPersonStarPerDay: 1_200,
    comBaseTaxPerJobStarPerDay: 1_200,
    indBaseTaxPerJobStarPerDay: 1_200,
    agrBaseTaxPerUnitStarPerDay: 72,
    mineralFloorBuyoutBps: 10_000,
    budgetMaintMultipliersBps: { low: 7_000, normal: 10_000, high: 13_000 },
    budgetSatisfactionMultipliersBps: { low: 7_000, normal: 10_000, high: 12_500 },
    highTaxDowngradeDays: 3,
    terrainCostMultipliersBps: { flat: 10_000, slope: 15_000, bridge: 25_000 },
    transportInfra: {
      twoLaneRoad: cm(4_000, 500),
      fourLaneRoad: cm(10_000, 1_200),
      highwayGround: cm(35_000, 4_800),
      highwayElevated: cm(85_000, 9_600),
      ramp: cm(60_000, 6_000),
      roundaboutConversion: cm(60_000, 0),
      signalConversion: cm(10_000, 0),
      interchange: cm(4_500_000, 360_000),
      railTrack: cm(22_000, 2_000),
      railFreightStation: cm(1_500_000, 144_000),
      railPassengerStation: cm(2_200_000, 192_000),
      busStop: cm(0, 12_000),
      busLine: cm(0, 1_000),
      metroStation: cm(3_000_000, 480_000),
      metroLine: cm(45_000, 6_000),
    },
    zoning: {
      residentialBuildCost: { low: 2_500, medium: 7_000, high: 18_000 },
      commercialBuildCost: { low: 3_000, medium: 8_500, high: 22_000 },
      industrialBuildCost: { low: 2_500, medium: 7_500, high: 20_000 },
      agricultureBuildCost: 1_500,
      park: cm(2_000, 200),
      wasteLand: cm(6_000, 1_200),
    },
    utilities: {
      waterPlant: [cm(250_000, 54_000), cm(1_800_000, 156_000), cm(7_500_000, 660_000)],
      groundwaterPlant: [cm(450_000, 78_000), cm(3_000_000, 228_000), cm(12_000_000, 900_000)],
      thermalPowerPlant: [cm(300_000, 60_000), cm(2_000_000, 180_000), cm(8_000_000, 720_000)],
      windPowerPlant: makeRenewablePowerCosts(),
      solarPowerPlant: makeRenewablePowerCosts(),
      gasPlant: [cm(1_200_000, 132_000), cm(4_500_000, 300_000), cm(14_000_000, 1_080_000)],
    },
    publicServices: {
      policeStation: svcCost(600_000, 48_000, 85),
      fireStation: svcCost(800_000, 60_000, 85),
      hospital: svcCost(2_200_000, 144_000, 155),
      elementarySchool: svcCost(500_000, 48_000, 75),
      middleSchool: svcCost(1_400_000, 96_000, 100),
    },
    hubs: {
      riverPort: cm(1_200_000, 96_000),
      domesticAirport: cm(18_000_000, 2_400_000),
      internationalAirport: cm(48_000_000, 6_000_000),
      internationalPort: cm(55_000_000, 7_200_000),
    },
    rewardPriceTiers: {
      small: 800_000,
      medium: 4_500_000,
      large: 16_000_000,
      xlarge: 45_000_000,
    },
    freight: {
      waterwayDiscountBps: 3_500,
      airportDiscountBps: 2_000,
      portDiscountBps: 1_000,
      tollRateBps: { road: 800, rail: 600, waterway: 500, exportGateway: 600 },
      dailyTollCapOfTaxBps: 1_000,
      unitCargoValue: {
        agriculture: [1_000, 1_800, 3_000, 0],
        mineral: [1_200, 2_200, 0, 0],
        buildingMaterial: [1_500, 2_600, 0, 0],
        industrialGood: [0, 2_800, 4_800, 0],
        consumerGood: [1_600, 3_000, 5_200, 8_500],
        highTech: [0, 0, 7_000, 12_000],
      },
    },
    taxEmaHalfLifeGameHours: 72,
    videoMoneyGameHours: 48,
    bankruptcyRedlineDays: 3,
    freeGrantDailyLimits: {
      videoMoney: 5,
      speedUpConstruction: 5,
      rerollSlot: 3,
      doubleOffline: 2,
      extendOffline: 2,
      doubleLevelUpReward: 2,
    },
    levelUpRewards: [
      0, 1_500_000, 3_500_000, 8_000_000, 18_000_000, 40_000_000, 80_000_000, 150_000_000,
      280_000_000, 500_000_000,
    ],
    videoMoneyFloors: [
      1_200_000, 2_500_000, 6_000_000, 14_000_000, 32_000_000, 65_000_000, 120_000_000, 200_000_000,
      300_000_000, 400_000_000,
    ],
    referenceDailyMaintenance: [
      144_000, 600_000, 2_420_000, 6_300_000, 11_400_000, 25_700_000, 52_400_000, 89_200_000,
      146_000_000, 192_000_000,
    ],
    bankruptcyRedlines: [
      -432_000, -1_800_000, -7_260_000, -18_900_000, -34_200_000, -77_100_000, -157_200_000,
      -267_600_000, -438_000_000, -576_000_000,
    ],
  },

  experience: {
    incomeXpRatePerYuanBps: 30,
    satisfactionXpMultipliersBps: {
      veryPoor: 0,
      poor: 5_000,
      neutral: 10_000,
      good: 12_500,
      veryGood: 15_000,
    },
    levelThresholds: [
      0, 110, 2_600, 75_000, 260_000, 730_000, 2_580_000, 5_640_000, 15_600_000, 38_600_000,
    ],
    resComStarCaps: [1, 1, 2, 2, 3, 3, 3, 4, 4, 4],
    indStarCaps: [1, 1, 2, 2, 3, 3, 3, 3, 4, 4],
    agrStarCaps: [1, 1, 2, 2, 2, 2, 2, 2, 2, 2],
    agrStarCapsWithTechPark: [1, 1, 2, 2, 3, 3, 3, 3, 3, 3],
  },

  growth: {
    densityMultipliers: { low: 1, medium: 2, high: 4 },
    brushDepth: { residential: 3, commercial: 3, industrial: 4, agriculture: 8 },
    lotSizes: {
      residential: { low: lot(1, 2, 2, 3), medium: lot(2, 3, 2, 3), high: lot(2, 4, 3, 3) },
      mall: makeCommercialLotSizes(),
      office: makeCommercialLotSizes(),
      industrial: { low: lot(2, 3, 2, 3), medium: lot(2, 4, 3, 4), high: lot(3, 6, 4, 4) },
      agriculture: lot(4, 8, 4, 8),
    },
    lowDensityBasePerTile: {
      residentialResidents: 4,
      mallJobs: 3,
      mallServiceCapacityPerDay: 18,
      officeJobs: 3,
      industrialJobs: 3,
      agricultureJobsBps: 2_500,
      agricultureOutputPerDay: 12,
      agricultureTechParkOutputMultiplierBps: 13_500,
    },
    minDemandFactorBps: 1_000,
    taxDemandMultipliersBps: { low: 12_000, normal: 10_000, high: 6_500 },
    agricultureDemandScaleBps: 2_500,
    residentialBaseDemandByLevel: [160, 260, 420, 700, 1_100, 1_700, 2_500, 3_600, 5_000, 6_800],
    demandBarSmoothConstantByLevel: [40, 70, 120, 200, 320, 500, 750, 1_100, 1_500, 2_000],
    maxNewBuildingsPerCategoryPerHourByLevel: [4, 6, 8, 12, 16, 22, 28, 36, 45, 56],
    siteScoreWeightsBps: { sameKindAdjacency: 6_000, environment: 4_000 },
    categoryScoreMultipliersBps: {
      base: 10_000,
      terrainMatch: 15_000,
      climateMatch: 13_000,
      surroundingSameKind: 12_500,
      relatedAgriculture: 14_000,
      techParkForHighTech: 20_000,
      metroDowntownForFintech: 16_000,
    },
    solidStarThresholdBps: 2_000,
    mallUpgradeSurplusBps: 1_500,
    lowPerformanceDowngradeDays: 3,
    lowEffectiveStarThresholdBps: 5_000,
    visualStarSmoothDays: 3,
    visualStarHoldDays: 1,
    nearbyMallMaxRoadDistance: 16,
    jobStarDistributionBps: [
      [10_000, 0, 0, 0],
      [5_000, 5_000, 0, 0],
      [3_000, 3_000, 4_000, 0],
      [2_000, 2_500, 2_500, 3_000],
    ],
    moveInRateBySatBps: { veryPoor: 0, poor: 400, neutral: 1_200, good: 2_000, veryGood: 2_800 },
    moveOutRateVeryPoorBps: 800,
    maxEmployersPerResidential: 8,
    existingGroupDistanceMultiplierBps: 15_000,
    dailyJobSwitchUnderemployedBps: 1_500,
    dailyJobSwitchLongCommuteBps: 2_000,
    longCommuteThresholdMinutes: 45,
    educationAdvanceRateBps: {
      elementary: 380,
      middle: 100,
      middleWithLibrary: 130,
      university: 32,
    },
    educationCapBps: {
      elementary: 10_000,
      middle: 7_000,
      middleWithLibrary: 7_500,
      university: 2_000,
    },
    conventionCenterOfficeEduRelaxBps: 2_000,
    newResidentEducationBps: [
      [7_500, 2_500, 0, 0],
      [6_000, 3_500, 500, 0],
      [4_500, 4_000, 1_500, 0],
      [3_500, 4_000, 2_500, 0],
      [2_500, 4_000, 3_200, 300],
      [2_000, 3_500, 3_800, 700],
      [1_500, 3_200, 4_100, 1_200],
      [1_200, 2_800, 4_400, 1_600],
      [1_000, 2_500, 4_600, 1_900],
      [800, 2_200, 4_800, 2_200],
    ],
    talentCenterShiftBps: { totalShift: 500, toMiddle: 300, toUniversity: 200 },
    satisfaction: {
      baseScore: 500,
      minScore: 0,
      maxScore: 1_000,
      hourlyMoveRatioBps: 3_000,
      thresholds: [250, 420, 580, 760],
      newServiceGraceGameHours: 72,
      newServiceRampGameHours: 24,
      maxCitywideRewardBonus: 120,
      factors: {
        missingWaterPenalty: -180,
        missingPowerPenalty: -180,
        gasSatisfiedBonus: 20,
        missingGasPenalty: -45,
        wasteSatisfiedBonus: 20,
        missingWasteMaxPenalty: -90,
        policeSatisfiedBonus: 35,
        missingPolicePenalty: -40,
        fireSatisfiedBonus: 35,
        missingFirePenalty: -40,
        hospitalSatisfiedBonus: 45,
        missingHospitalPenalty: -50,
        elementaryOnlyBonus: 25,
        elementaryAndMiddleBonus: 55,
        missingAllSchoolsPenalty: -45,
        missingMiddleSchoolPenalty: -20,
        nearbyMallBonus: 25,
        missingNearbyMallPenalty: -20,
        commutePenaltyPer10Min: -15,
        commuteMaxPenalty: -70,
        unemployedPenalty: -80,
        underemployedBy2PlusPenalty: -30,
        residentialTaxDelta: { low: 45, normal: 0, high: -70 },
        envPositivePer10: 8,
        envPositiveCap: 120,
        envNegativePer10: -10,
      },
    },
    environment: {
      maxCitywideRewardBonus: 80,
      envIncomeStarThresholds: [-999, 0, 45, 95],
      museumEnvThresholdRelax: -25,
      sources: {
        park: envSrc(8, 25),
        waterEdge: envSrc(6, 20),
        forest: envSrc(4, 10),
        heavyIndustrialPollution: envSrc(12, -60),
        mediumIndustrialPollution: envSrc(8, -35),
        lightIndustrialPollution: envSrc(4, -15),
        wasteLandPollution: envSrc(10, -45),
        highwayNoise: envSrc(8, -30),
        railNoise: envSrc(6, -20),
        airportNoise: envSrc(18, -55),
        stadiumNoise: envSrc(10, -25),
        logisticsParkNoise: envSrc(10, -30),
        amusementParkNoise: envSrc(12, -35),
        zooOdor: envSrc(8, -20),
        congestionExhaustMax: envSrc(4, -25),
        metroUnderground: envSrc(0, -15),
      },
    },
  },

  map: {
    terrain: {
      mapSize: 256,
      regionGridSize: 4,
      heightLevels: 5,
      slopeRunTiles: 1,
      navigableRiverWidth: 5,
      navigableRiverBendMaxWidth: 6,
      maxBridgeSpan: 8,
      maxBridgeableGap: 24,
      minBuildableRatioBps: 6_000,
      minSharedEdgeBuildableSpan: 24,
      minSharedEdgeInwardDepth: 6,
      waterfrontFlatLotSize: fp(6, 6),
      largeLakeMinTiles: 1_200,
      riverPortMinWaterfrontFootprint: fp(3, 2),
      internationalPortMinWaterfrontFootprint: fp(4, 4),
      regionBatchGenerateSize: 4,
      regionPregenerateRemainingSlots: 4,
    },
    publicServices: {
      policeStation: svcCov(28, 2, 2),
      fireStation: svcCov(28, 2, 2),
      hospital: svcCov(36, 3, 3),
      elementarySchool: svcCov(26, 3, 2),
      middleSchool: svcCov(34, 3, 3),
    },
    utilities: {
      waterPlant: makeStandardUtilityCapacity(),
      groundwaterPlant: makeStandardUtilityCapacity(),
      thermalPowerPlant: makeStandardUtilityCapacity(),
      windPowerPlant: [utilTier(300, 2, 2), utilTier(1_200, 3, 3), utilTier(4_800, 3, 3)],
      solarPowerPlant: [utilTier(300, 3, 3), utilTier(1_200, 4, 4), utilTier(4_800, 5, 5)],
      gasPlant: [utilTier(400, 2, 2), utilTier(1_600, 3, 3), utilTier(6_400, 4, 4)],
    },
    wastePopulationPerTile: 100,
    transportFootprints: {
      railFreightStation: fp(4, 2),
      railPassengerStation: fp(4, 2),
      metroStation: fp(2, 2),
      riverPort: fp(3, 2),
      domesticAirport: fp(8, 6),
      internationalAirport: fp(10, 8),
      internationalPort: fp(4, 4),
    },
    worldRules: {
      rerollCandidatePoolSize: 4,
      maxRecentPreviewSlots: 3,
      maxSlotHoldsPerPlayer: 3,
      minBorderPortSpacing: 8,
      borderStubCooldownDays: 3,
      borderReconnectGraceDays: 1,
      mainComponentSwitchRatioBps: 2_000,
      mainComponentSwitchConsecutiveSyncs: 2,
    },
    rewardBuildings: REWARD_BUILDINGS_V1,
  },

  demand: {
    supplyPerWorkerDayBps: {
      mineral: [12_000, 15_000, 0, 0],
      buildingMaterial: [10_000, 13_000, 0, 0],
      industrialGood: [0, 11_000, 14_000, 0],
      consumerGood: [12_000, 15_000, 18_000, 22_000],
      highTech: [0, 0, 12_000, 16_000],
      businessService: [10_000, 12_000, 15_000, 18_000],
      fintech: [0, 0, 15_000, 20_000],
    },
    residentDemandPerDayBps: {
      consumerGoodByStar: [4_000, 6_000, 8_500, 12_000],
      agricultureAllStars: 3_500,
      highTechByStar: [0, 0, 2_500, 5_000],
      mallConsumptionByStar: [4_500, 7_000, 10_000, 14_000],
      buildingMaterialPerResident: 500,
    },
    officeHighTechDemandPerJobBps: 3_000,
    buildingMaterialSpendWindowDays: 3,
    buildingMaterialSpendUnitPrice: 15_000,
    factoryMaterialConsumptionPerJobBps: {
      mineral: 4_500,
      industrialGood: 4_000,
      agriculture: 4_500,
    },
    officeServiceDemandPerNonOfficeJobBps: 2_500,
    saleRateSmoothWindow: 3,
    foreignMarketCaps: {
      consumerGood: { baseCap: 12_000, perGatewayCityCap: 4_000 },
      highTech: { baseCap: 8_000, perGatewayCityCap: 3_200 },
      officeService: { baseCap: 6_000, perGatewayCityCap: 2_400 },
      industrialGood: { baseCap: 5_000, perGatewayCityCap: 1_600 },
      agriculture: { baseCap: 4_000, perGatewayCityCap: 1_200 },
      buildingMaterial: { baseCap: 3_000, perGatewayCityCap: 1_000 },
      mineral: { baseCap: 3_000, perGatewayCityCap: 1_000 },
    },
    foreignDestinationNames: [
      '海蓝联邦',
      '银帆共和国',
      '星港联盟',
      '琥珀群岛',
      '青岚合众国',
      '白鸥自由港',
    ],
    visitors: {
      touristBaseConnectivityBps: 2_500,
      perConnectedNeighborConnectivityBps: 2_500,
      maxConnectedNeighborsCounted: 4,
      railPassengerStationConnectivityBps: 4_000,
      domesticAirportConnectivityBps: 5_000,
      internationalAirportConnectivityBps: 9_000,
      shopperNeighborPopRateBps: 400,
      shopperMaxMallCapacityShareBps: 3_500,
      shopperAbsoluteDailyCap: 25_000,
      dailySpendBps: { shortTourist: 9_000, longTourist: 16_000, shopper: 8_000 },
    },
  },

  traffic: {
    trafficZoneSize: 32,
    doorToDoorMaxOrigins: 512,
    dailyAssignmentIterations: 3,
    pcuConversion: {
      commuteCarTripsPerWorker: 2,
      shoppingCarTripsPerResidentByStarBps: [4_000, 6_000, 8_000, 10_000],
      visitorsPerCarTrip: 4,
      cargoUnitsPerTruck: 10,
      truckPcu: 2,
      busPassengerCapacity: 40,
      busPcu: 10,
    },
    rewardBuildingDailyTrips: {
      stadium: 800,
      university: 1_200,
      convention_center: 2_400,
    },
    congestion: {
      minBps: 10_000,
      maxBps: 50_000,
      loadSquareFactorBps: 15_000,
      clientTransitMinBps: 10_000,
      clientTransitMaxBps: 50_000,
    },
    roadSegments: {
      twoLane: { lanes: 2, laneDailyCapacityPcu: 600, baseTravelTimeCentiMinPerTile: 80 },
      fourLane: { lanes: 4, laneDailyCapacityPcu: 900, baseTravelTimeCentiMinPerTile: 60 },
      highway: { lanes: 4, laneDailyCapacityPcu: 2_000, baseTravelTimeCentiMinPerTile: 25 },
      ramp: { lanes: 2, laneDailyCapacityPcu: 1_000, baseTravelTimeCentiMinPerTile: 40 },
    },
    intersections: {
      twoLaneSignal: { baseCapacityPcu: 1_200, baseDelayCentiMin: 150 },
      fourLaneSignal: { baseCapacityPcu: 2_800, baseDelayCentiMin: 120 },
      roundabout: { baseCapacityPcu: 3_600, baseDelayCentiMin: 80 },
      rampJunction: { baseCapacityPcu: 3_200, baseDelayCentiMin: 50 },
      interchange: { baseCapacityPcu: 10_000, baseDelayCentiMin: 20 },
    },
    transit: {
      busWalkRadiusTiles: 8,
      metroWalkRadiusTiles: 10,
      walkTimeCentiMinPerTile: 250,
      busWaitTimeCentiMin: 500,
      metroWaitTimeCentiMin: 250,
      transferPenaltyCentiMin: 350,
      metroTravelTimeCentiMinPerTile: 20,
      virtualCost: {
        fuelPerTile: 5,
        parkingFeeByDensity: { low: 10, medium: 30, high: 60 },
        busFare: 15,
        metroFare: 25,
      },
      costToTimeByIncomeStarBps: [12_000, 8_000, 5_000, 3_000],
      dailyModeShareStepBps: 2_500,
    },
  },

  time: {
    calendar: {
      secPerGameHour: 60,
      gameHoursPerDay: 24,
      gameDaysPerMonth: 30,
      gameMonthsPerYear: 12,
    },
    constructionSec: {
      twoLaneRoad: 5,
      park: 10,
      busStop: 5,
      busLine: 5,
      clearForestPerTile: 3,
      fourLaneRoad: 30,
      ramp: 30,
      wasteLand: 30,
      utilityTier1: 30,
      policeStation: 30,
      fireStation: 30,
      elementarySchool: 30,
      hospital: 180,
      middleSchool: 180,
      utilityTier2: 300,
      riverPort: 300,
      linearInfraTilesPerChunk: 8,
      linearInfraSecPerChunk: 60,
      linearInfraMinSec: 60,
      elevatedExtraSec: 600,
      railFreightStation: 600,
      railPassengerStation: 600,
      metroStation: 600,
      utilityTier3: 1_200,
      interchange: 1_800,
      domesticAirport: 7_200,
      internationalAirport: 14_400,
      internationalPort: 14_400,
      rewardLevel2To4: 600,
      rewardLevel5To7: 3_600,
      rewardLevel8To10: 10_800,
      buildingNewGrowth: 60,
      buildingRebuildByDensity: { low: 60, medium: 180, high: 360 },
      expropriateOrDisconnectVacate: 120,
    },
    operation: {
      undoWindowSec: 10,
      completionMailThresholdSec: 600,
      videoSpeedUpReductionSec: 1_800,
    },
    syncIntervalSec: 120,
    settlementIntervalSec: 1_440,
    offlineThresholdHumanSec: 600,
    offlineThresholdBotSec: 3_600,
    sessionResumeThresholdSec: 300,
    inMarketWindowSec: 28_800,
    offlineCapGameHours: 480,
    offlineExtendGameHours: 240,
    offlineSimMaxGameDays: 30,
    offlineDetailGameHours: 24,
    offlineDetailDegradedGameHours: 6,
    newCityProtectionDays: 3,
    borderStubDeadlineDays: 7,
    borderStubGraceSec: 3_600,
    borderFreezeGraceSec: 3_600,
    bankruptcyProtectionSec: 43_200,
    bankruptcyOfflineOnlineBufferSec: 1_440,
    slotHoldTtlSec: 1_800,
    inviteCardTtlSec: 259_200,
    freeRenameCooldownDays: 30,
    friendRejectCooldownDays: 7,
    tollPayoutMergeIntervalSec: 3_600,
    retentionDays: {
      inactiveCityEnd: 30,
      historyCityCleanup: 180,
      mail: 30,
      credit: 7,
      regionResult: 3,
    },
  },
});
