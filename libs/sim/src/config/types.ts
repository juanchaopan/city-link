/**
 * 数值配置核心类型与校验结果类型。
 *
 * 所有资金字段统一使用整数分（100 分 = ¥1），所有比例、倍率、费率与折扣
 * 统一使用万分比整数（bps，10_000 表示 100%），禁止浮点数，保证客户端预测与服务端结算完全一致。
 */

/** 万分比整数（10_000 表示 100% / 1.0）。 */
export type Bps = number;

/** 三元只读元组（例如 1/2/3 级）。 */
export type Tuple3<T> = readonly [T, T, T];

/** 四元只读元组（例如 1★–4★、四档阈值或四档学历）。 */
export type Tuple4<T> = readonly [T, T, T, T];

/** 十元只读元组（对应城市 1–10 级）。 */
export type Tuple10<T> = readonly [T, T, T, T, T, T, T, T, T, T];

/** 校验错误码。 */
export type ValidationErrorCode = 'TYPE' | 'RANGE' | 'ENUM' | 'LENGTH' | 'CONSTRAINT' | 'VERSION';

/** 单条配置校验问题。 */
export interface ValidationIssue {
  readonly path: string;
  readonly code: ValidationErrorCode;
  readonly message: string;
}

/** 配置校验结果。 */
export interface ValidationResult {
  readonly ok: boolean;
  readonly issues: readonly ValidationIssue[];
}

/** 建筑占地尺寸（单位：格）。 */
export interface Footprint {
  readonly width: number;
  readonly depth: number;
}

/** 闭区间整数范围。 */
export interface IntRange {
  readonly min: number;
  readonly max: number;
}

/** 地块宽深尺寸范围（单位：格）。 */
export interface LotDimensionRange {
  readonly width: IntRange;
  readonly depth: IntRange;
}

/** 通用建造成本与日维护费（单位：分、分/游戏日）。 */
export interface CostAndMaintenance {
  readonly buildCost: number;
  readonly dailyMaintenance: number;
}

/** 低/正常/高三档政策万分比倍率。 */
export interface TieredPolicyBps {
  readonly low: Bps;
  readonly normal: Bps;
  readonly high: Bps;
}

/** 低/中/高三档密度整数值。 */
export interface DensityTierValues {
  readonly low: number;
  readonly medium: number;
  readonly high: number;
}

/** 满意度五档数值（很差 / 差 / 一般 / 好 / 很好）。 */
export interface SatisfactionTierValues {
  readonly veryPoor: number;
  readonly poor: number;
  readonly neutral: number;
  readonly good: number;
  readonly veryGood: number;
}

/** 公共服务建造成本与两段式维护费（单位：分、分/游戏日、分/人·游戏日）。 */
export interface PublicServiceCostConfig {
  readonly buildCost: number;
  readonly fixedDailyMaintenance: number;
  /** 按覆盖人口计的日维护费（整数分/人·游戏日）。 */
  readonly perCoveredPopDailyMaintenance: number;
}

/** 奖励建筑价格档位。 */
export type RewardPriceTier = 'small' | 'medium' | 'large' | 'xlarge';

/** 奖励建筑适用气候。 */
export type RewardClimate = 'all' | 'cold' | 'temperate' | 'hot';

/** 奖励建筑地形前置条件。 */
export type RewardTerrainCondition =
  | 'none'
  | 'empty_land_no_expropriate'
  | 'adjacent_river_or_lake'
  | 'adjacent_river_lake_or_mountain'
  | 'at_least_6_mountain_tiles'
  | 'adjacent_lake'
  | 'adjacent_sea_or_large_lake';

/** 奖励建筑修正类型。 */
export type RewardModifierType = 'unlock' | 'multiply' | 'add' | 'zero_radius';

/** 奖励建筑单条结构化修正。 */
export interface RewardModifier {
  readonly modifierType: RewardModifierType;
  readonly target: string;
  readonly value: number;
}

/** 奖励建筑伴生副作用标识。 */
export type RewardSideEffect = 'traffic' | 'noise' | 'freight_noise' | 'odor';

/** 单座奖励建筑配置。 */
export interface RewardBuildingConfig {
  readonly id: string;
  readonly name: string;
  readonly unlockLevel: number;
  readonly climate: RewardClimate;
  readonly priceTier: RewardPriceTier;
  readonly dailyMaintenance: number;
  readonly footprint: Footprint;
  readonly terrainCondition: RewardTerrainCondition;
  readonly modifiers: readonly RewardModifier[];
  readonly sideEffects: readonly RewardSideEffect[];
  /** 服务端地区结算或同步防作弊校验是否读取该建筑。 */
  readonly usedByServer: boolean;
}

/** 坡道与桥梁造价万分比倍率。 */
export interface TerrainCostMultipliersBps {
  readonly flat: Bps;
  readonly slope: Bps;
  readonly bridge: Bps;
}

/** 交通基础设施造价与日维护费。 */
export interface TransportInfraCostConfig {
  readonly twoLaneRoad: CostAndMaintenance;
  readonly fourLaneRoad: CostAndMaintenance;
  readonly highwayGround: CostAndMaintenance;
  readonly highwayElevated: CostAndMaintenance;
  readonly ramp: CostAndMaintenance;
  /** 把建成的路口从红绿灯换成环岛（每个）。 */
  readonly roundaboutConversion: CostAndMaintenance;
  /** 把环岛换回红绿灯（每个）。 */
  readonly signalConversion: CostAndMaintenance;
  readonly interchange: CostAndMaintenance;
  readonly railTrack: CostAndMaintenance;
  readonly railFreightStation: CostAndMaintenance;
  readonly railPassengerStation: CostAndMaintenance;
  readonly busStop: CostAndMaintenance;
  readonly busLine: CostAndMaintenance;
  readonly metroStation: CostAndMaintenance;
  readonly metroLine: CostAndMaintenance;
}

/** 分区、公园与垃圾处理用地造价与维护费。 */
export interface ZoningCostConfig {
  readonly residentialBuildCost: DensityTierValues;
  readonly commercialBuildCost: DensityTierValues;
  readonly industrialBuildCost: DensityTierValues;
  readonly agricultureBuildCost: number;
  readonly park: CostAndMaintenance;
  readonly wasteLand: CostAndMaintenance;
}

/** 公用事业 1–3 级造价与维护费。 */
export interface UtilitiesCostConfig {
  readonly waterPlant: Tuple3<CostAndMaintenance>;
  readonly groundwaterPlant: Tuple3<CostAndMaintenance>;
  readonly thermalPowerPlant: Tuple3<CostAndMaintenance>;
  readonly windPowerPlant: Tuple3<CostAndMaintenance>;
  readonly solarPowerPlant: Tuple3<CostAndMaintenance>;
  readonly gasPlant: Tuple3<CostAndMaintenance>;
}

/** 公共服务设施造价与维护费。 */
export interface PublicServicesCostConfig {
  readonly policeStation: PublicServiceCostConfig;
  readonly fireStation: PublicServiceCostConfig;
  readonly hospital: PublicServiceCostConfig;
  readonly elementarySchool: PublicServiceCostConfig;
  readonly middleSchool: PublicServiceCostConfig;
}

/** 交通枢纽造价与维护费。 */
export interface HubsCostConfig {
  readonly riverPort: CostAndMaintenance;
  readonly domesticAirport: CostAndMaintenance;
  readonly internationalAirport: CostAndMaintenance;
  readonly internationalPort: CostAndMaintenance;
}

/** 奖励建筑四档建造价（单位：分）。 */
export interface RewardPriceTiersConfig {
  readonly small: number;
  readonly medium: number;
  readonly large: number;
  readonly xlarge: number;
}

/** 四类通道过路费率（bps）。 */
export interface FreightTollRateBpsConfig {
  readonly road: Bps;
  readonly rail: Bps;
  readonly waterway: Bps;
  readonly exportGateway: Bps;
}

/** 各类实体货物 1★–4★ 单位货值（分/单位，不存在的星级为 0）。 */
export interface UnitCargoValueConfig {
  readonly agriculture: Tuple4<number>;
  readonly mineral: Tuple4<number>;
  readonly buildingMaterial: Tuple4<number>;
  readonly industrialGood: Tuple4<number>;
  readonly consumerGood: Tuple4<number>;
  readonly highTech: Tuple4<number>;
}

/** 货运折扣、过路费与货值配置。 */
export interface FreightMoneyConfig {
  readonly waterwayDiscountBps: Bps;
  readonly airportDiscountBps: Bps;
  readonly portDiscountBps: Bps;
  readonly tollRateBps: FreightTollRateBpsConfig;
  readonly dailyTollCapOfTaxBps: Bps;
  readonly unitCargoValue: UnitCargoValueConfig;
}

/** 广告不可用时每日直接领取/执行次数上限。 */
export interface FreeGrantDailyLimitsConfig {
  readonly videoMoney: number;
  readonly speedUpConstruction: number;
  readonly rerollSlot: number;
  readonly doubleOffline: number;
  readonly extendOffline: number;
  readonly doubleLevelUpReward: number;
}

/** 1. 钱分组配置。 */
export interface MoneyBalanceConfig {
  readonly startingMoney: number;
  readonly clearForestPerTile: number;
  readonly renameCityFee: number;
  readonly taxRateMultipliersBps: TieredPolicyBps;
  readonly resBaseTaxPerPersonStarPerDay: number;
  readonly comBaseTaxPerJobStarPerDay: number;
  readonly indBaseTaxPerJobStarPerDay: number;
  readonly agrBaseTaxPerUnitStarPerDay: number;
  readonly mineralFloorBuyoutBps: Bps;
  readonly budgetMaintMultipliersBps: TieredPolicyBps;
  readonly budgetSatisfactionMultipliersBps: TieredPolicyBps;
  readonly highTaxDowngradeDays: number;
  readonly terrainCostMultipliersBps: TerrainCostMultipliersBps;
  readonly transportInfra: TransportInfraCostConfig;
  readonly zoning: ZoningCostConfig;
  readonly utilities: UtilitiesCostConfig;
  readonly publicServices: PublicServicesCostConfig;
  readonly hubs: HubsCostConfig;
  readonly rewardPriceTiers: RewardPriceTiersConfig;
  readonly freight: FreightMoneyConfig;
  readonly taxEmaHalfLifeGameHours: number;
  readonly videoMoneyGameHours: number;
  readonly bankruptcyRedlineDays: number;
  readonly freeGrantDailyLimits: FreeGrantDailyLimitsConfig;
  readonly levelUpRewards: Tuple10<number>;
  readonly videoMoneyFloors: Tuple10<number>;
  readonly referenceDailyMaintenance: Tuple10<number>;
  readonly bankruptcyRedlines: Tuple10<number>;
}

/** 2. 经验与等级分组配置。 */
export interface ExperienceBalanceConfig {
  /** 每元符合条件进账换算经验的万分比（分值计算须同时除以 BPS_SCALE * CURRENCY_SUBUNIT_PER_YUAN）。 */
  readonly incomeXpRatePerYuanBps: Bps;
  readonly satisfactionXpMultipliersBps: SatisfactionTierValues;
  readonly levelThresholds: Tuple10<number>;
  readonly resComStarCaps: Tuple10<number>;
  readonly indStarCaps: Tuple10<number>;
  readonly agrStarCaps: Tuple10<number>;
  readonly agrStarCapsWithTechPark: Tuple10<number>;
}

/** 分区刷子深度（单位：格）。 */
export interface ZoneBrushDepthConfig {
  readonly residential: number;
  readonly commercial: number;
  readonly industrial: number;
  readonly agriculture: number;
}

/** 按低/中/高密度区分的建筑尺寸表。 */
export interface DensityLotSizesConfig {
  readonly low: LotDimensionRange;
  readonly medium: LotDimensionRange;
  readonly high: LotDimensionRange;
}

/** 五类建筑尺寸表。 */
export interface LotSizesConfig {
  readonly residential: DensityLotSizesConfig;
  readonly mall: DensityLotSizesConfig;
  readonly office: DensityLotSizesConfig;
  readonly industrial: DensityLotSizesConfig;
  readonly agriculture: LotDimensionRange;
}

/** 每格低密度基准人口/岗位/容量/产量。 */
export interface LowDensityBasePerTileConfig {
  readonly residentialResidents: number;
  readonly mallJobs: number;
  readonly mallServiceCapacityPerDay: number;
  readonly officeJobs: number;
  readonly industrialJobs: number;
  readonly agricultureJobsBps: Bps;
  readonly agricultureOutputPerDay: number;
  readonly agricultureTechParkOutputMultiplierBps: Bps;
}

/** 选址打分权重（bps）。 */
export interface SiteScoreWeightsBpsConfig {
  readonly sameKindAdjacency: Bps;
  readonly environment: Bps;
}

/** 行业类别打分倍率（bps）。 */
export interface CategoryScoreMultipliersBpsConfig {
  readonly base: Bps;
  readonly terrainMatch: Bps;
  readonly climateMatch: Bps;
  readonly surroundingSameKind: Bps;
  readonly relatedAgriculture: Bps;
  readonly techParkForHighTech: Bps;
  readonly metroDowntownForFintech: Bps;
}

/** 每小时升学比例与全城升学上限（bps）。 */
export interface EducationRatesBpsConfig {
  readonly elementary: Bps;
  readonly middle: Bps;
  readonly middleWithLibrary: Bps;
  readonly university: Bps;
}

/** 人才中心对新居民学历的上移比例（bps）。 */
export interface TalentCenterShiftBpsConfig {
  readonly totalShift: Bps;
  readonly toMiddle: Bps;
  readonly toUniversity: Bps;
}

/** 满意度各分项加扣分配置。 */
export interface SatisfactionFactorsConfig {
  readonly missingWaterPenalty: number;
  readonly missingPowerPenalty: number;
  readonly gasSatisfiedBonus: number;
  readonly missingGasPenalty: number;
  readonly wasteSatisfiedBonus: number;
  readonly missingWasteMaxPenalty: number;
  readonly policeSatisfiedBonus: number;
  readonly missingPolicePenalty: number;
  readonly fireSatisfiedBonus: number;
  readonly missingFirePenalty: number;
  readonly hospitalSatisfiedBonus: number;
  readonly missingHospitalPenalty: number;
  readonly elementaryOnlyBonus: number;
  readonly elementaryAndMiddleBonus: number;
  readonly missingAllSchoolsPenalty: number;
  readonly missingMiddleSchoolPenalty: number;
  readonly nearbyMallBonus: number;
  readonly missingNearbyMallPenalty: number;
  readonly commutePenaltyPer10Min: number;
  readonly commuteMaxPenalty: number;
  readonly unemployedPenalty: number;
  readonly underemployedBy2PlusPenalty: number;
  readonly residentialTaxDelta: TieredPolicyBps;
  readonly envPositivePer10: number;
  readonly envPositiveCap: number;
  readonly envNegativePer10: number;
}

/** 满意度系统配置。 */
export interface SatisfactionConfig {
  readonly baseScore: number;
  readonly minScore: number;
  readonly maxScore: number;
  readonly hourlyMoveRatioBps: Bps;
  readonly thresholds: Tuple4<number>;
  readonly newServiceGraceGameHours: number;
  readonly newServiceRampGameHours: number;
  readonly maxCitywideRewardBonus: number;
  readonly factors: SatisfactionFactorsConfig;
}

/** 单个环境源半径与中心分值。 */
export interface EnvironmentSourceConfig {
  readonly radius: number;
  readonly centerScore: number;
}

/** 全部环境源配置。 */
export interface EnvironmentSourcesConfig {
  readonly park: EnvironmentSourceConfig;
  readonly waterEdge: EnvironmentSourceConfig;
  readonly forest: EnvironmentSourceConfig;
  readonly heavyIndustrialPollution: EnvironmentSourceConfig;
  readonly mediumIndustrialPollution: EnvironmentSourceConfig;
  readonly lightIndustrialPollution: EnvironmentSourceConfig;
  readonly wasteLandPollution: EnvironmentSourceConfig;
  readonly highwayNoise: EnvironmentSourceConfig;
  readonly railNoise: EnvironmentSourceConfig;
  readonly airportNoise: EnvironmentSourceConfig;
  readonly stadiumNoise: EnvironmentSourceConfig;
  readonly logisticsParkNoise: EnvironmentSourceConfig;
  readonly amusementParkNoise: EnvironmentSourceConfig;
  readonly zooOdor: EnvironmentSourceConfig;
  readonly congestionExhaustMax: EnvironmentSourceConfig;
  readonly metroUnderground: EnvironmentSourceConfig;
}

/** 环境与收入星级门槛配置。 */
export interface EnvironmentConfig {
  readonly maxCitywideRewardBonus: number;
  readonly envIncomeStarThresholds: Tuple4<number>;
  readonly museumEnvThresholdRelax: number;
  readonly sources: EnvironmentSourcesConfig;
}

/** 3. 生长、教育、满意度与环境分组配置。 */
export interface GrowthBalanceConfig {
  readonly densityMultipliers: DensityTierValues;
  readonly brushDepth: ZoneBrushDepthConfig;
  readonly lotSizes: LotSizesConfig;
  readonly lowDensityBasePerTile: LowDensityBasePerTileConfig;
  readonly minDemandFactorBps: Bps;
  readonly taxDemandMultipliersBps: TieredPolicyBps;
  readonly agricultureDemandScaleBps: Bps;
  readonly residentialBaseDemandByLevel: Tuple10<number>;
  readonly demandBarSmoothConstantByLevel: Tuple10<number>;
  readonly maxNewBuildingsPerCategoryPerHourByLevel: Tuple10<number>;
  readonly siteScoreWeightsBps: SiteScoreWeightsBpsConfig;
  readonly categoryScoreMultipliersBps: CategoryScoreMultipliersBpsConfig;
  readonly solidStarThresholdBps: Bps;
  readonly mallUpgradeSurplusBps: Bps;
  readonly lowPerformanceDowngradeDays: number;
  readonly lowEffectiveStarThresholdBps: Bps;
  readonly visualStarSmoothDays: number;
  readonly visualStarHoldDays: number;
  readonly nearbyMallMaxRoadDistance: number;
  /** 公司 1★–4★ 岗位在 1★–4★ 学历档位上的分配比例（每行之和为 10_000）。 */
  readonly jobStarDistributionBps: Tuple4<Tuple4<Bps>>;
  readonly moveInRateBySatBps: SatisfactionTierValues;
  readonly moveOutRateVeryPoorBps: Bps;
  readonly maxEmployersPerResidential: number;
  readonly existingGroupDistanceMultiplierBps: Bps;
  readonly dailyJobSwitchUnderemployedBps: Bps;
  readonly dailyJobSwitchLongCommuteBps: Bps;
  readonly longCommuteThresholdMinutes: number;
  readonly educationAdvanceRateBps: EducationRatesBpsConfig;
  readonly educationCapBps: EducationRatesBpsConfig;
  readonly conventionCenterOfficeEduRelaxBps: Bps;
  /** 1–10 级新居民自带学历比例 [无, 小学, 中学, 大学]（每行之和为 10_000）。 */
  readonly newResidentEducationBps: Tuple10<Tuple4<Bps>>;
  readonly talentCenterShiftBps: TalentCenterShiftBpsConfig;
  readonly satisfaction: SatisfactionConfig;
  readonly environment: EnvironmentConfig;
}

/** #23 定型地形与地区生成参数。 */
export interface TerrainMapConfig {
  readonly mapSize: number;
  readonly regionGridSize: number;
  readonly heightLevels: number;
  readonly slopeRunTiles: number;
  readonly navigableRiverWidth: number;
  readonly navigableRiverBendMaxWidth: number;
  readonly maxBridgeSpan: number;
  readonly maxBridgeableGap: number;
  readonly minBuildableRatioBps: Bps;
  readonly minSharedEdgeBuildableSpan: number;
  readonly minSharedEdgeInwardDepth: number;
  readonly waterfrontFlatLotSize: Footprint;
  readonly largeLakeMinTiles: number;
  readonly riverPortMinWaterfrontFootprint: Footprint;
  readonly internationalPortMinWaterfrontFootprint: Footprint;
  readonly regionBatchGenerateSize: number;
  readonly regionPregenerateRemainingSlots: number;
}

/** 公共服务覆盖半径与占地。 */
export interface PublicServiceCoverageConfig {
  readonly radius: number;
  readonly footprint: Footprint;
}

/** 公共服务空间配置集合。 */
export interface PublicServicesCoverageConfig {
  readonly policeStation: PublicServiceCoverageConfig;
  readonly fireStation: PublicServiceCoverageConfig;
  readonly hospital: PublicServiceCoverageConfig;
  readonly elementarySchool: PublicServiceCoverageConfig;
  readonly middleSchool: PublicServiceCoverageConfig;
}

/** 单级公用事业容量与占地。 */
export interface UtilityTierCapacityConfig {
  readonly capacity: number;
  readonly footprint: Footprint;
}

/** 公用事业 1–3 级容量与占地集合。 */
export interface UtilitiesCapacityConfig {
  readonly waterPlant: Tuple3<UtilityTierCapacityConfig>;
  readonly groundwaterPlant: Tuple3<UtilityTierCapacityConfig>;
  readonly thermalPowerPlant: Tuple3<UtilityTierCapacityConfig>;
  readonly windPowerPlant: Tuple3<UtilityTierCapacityConfig>;
  readonly solarPowerPlant: Tuple3<UtilityTierCapacityConfig>;
  readonly gasPlant: Tuple3<UtilityTierCapacityConfig>;
}

/** 交通设施占地集合。 */
export interface TransportFootprintsConfig {
  readonly railFreightStation: Footprint;
  readonly railPassengerStation: Footprint;
  readonly metroStation: Footprint;
  readonly riverPort: Footprint;
  readonly domesticAirport: Footprint;
  readonly internationalAirport: Footprint;
  readonly internationalPort: Footprint;
}

/** 位置预览、留位与边界接口约束。 */
export interface WorldAndBorderRulesConfig {
  readonly rerollCandidatePoolSize: number;
  readonly maxRecentPreviewSlots: number;
  readonly maxSlotHoldsPerPlayer: number;
  readonly minBorderPortSpacing: number;
  readonly borderStubCooldownDays: number;
  readonly borderReconnectGraceDays: number;
  readonly mainComponentSwitchRatioBps: Bps;
  readonly mainComponentSwitchConsecutiveSyncs: number;
}

/** 4. 覆盖、地形与地图分组配置。 */
export interface MapBalanceConfig {
  readonly terrain: TerrainMapConfig;
  readonly publicServices: PublicServicesCoverageConfig;
  readonly utilities: UtilitiesCapacityConfig;
  readonly wastePopulationPerTile: number;
  readonly transportFootprints: TransportFootprintsConfig;
  readonly worldRules: WorldAndBorderRulesConfig;
  readonly rewardBuildings: readonly RewardBuildingConfig[];
}

/** 每在岗人每日产量系数（bps，1★–4★，不存在的星级为 0）。 */
export interface SupplyPerWorkerDayBpsConfig {
  readonly mineral: Tuple4<Bps>;
  readonly buildingMaterial: Tuple4<Bps>;
  readonly industrialGood: Tuple4<Bps>;
  readonly consumerGood: Tuple4<Bps>;
  readonly highTech: Tuple4<Bps>;
  readonly businessService: Tuple4<Bps>;
  readonly fintech: Tuple4<Bps>;
}

/** 居民每日各类需求系数（bps）。 */
export interface ResidentDemandPerDayBpsConfig {
  readonly consumerGoodByStar: Tuple4<Bps>;
  readonly agricultureAllStars: Bps;
  readonly highTechByStar: Tuple4<Bps>;
  readonly mallConsumptionByStar: Tuple4<Bps>;
  readonly buildingMaterialPerResident: Bps;
}

/** 下游工厂每岗每日原料消耗系数（bps）。 */
export interface FactoryMaterialConsumptionBpsConfig {
  readonly mineral: Bps;
  readonly industrialGood: Bps;
  readonly agriculture: Bps;
}

/** 单类货外国市场每日需求上限公式参数。 */
export interface ForeignMarketCapRule {
  readonly baseCap: number;
  readonly perGatewayCityCap: number;
}

/** 全部类别外国市场需求上限参数。 */
export interface ForeignMarketCapsConfig {
  readonly consumerGood: ForeignMarketCapRule;
  readonly highTech: ForeignMarketCapRule;
  readonly officeService: ForeignMarketCapRule;
  readonly industrialGood: ForeignMarketCapRule;
  readonly agriculture: ForeignMarketCapRule;
  readonly buildingMaterial: ForeignMarketCapRule;
  readonly mineral: ForeignMarketCapRule;
}

/** 外地客人单客日消费量（bps）。 */
export interface VisitorDailySpendBpsConfig {
  readonly shortTourist: Bps;
  readonly longTourist: Bps;
  readonly shopper: Bps;
}

/** 游客与购物客配置。 */
export interface VisitorsConfig {
  readonly touristBaseConnectivityBps: Bps;
  readonly perConnectedNeighborConnectivityBps: Bps;
  readonly maxConnectedNeighborsCounted: number;
  readonly railPassengerStationConnectivityBps: Bps;
  readonly domesticAirportConnectivityBps: Bps;
  readonly internationalAirportConnectivityBps: Bps;
  readonly shopperNeighborPopRateBps: Bps;
  readonly shopperMaxMallCapacityShareBps: Bps;
  readonly shopperAbsoluteDailyCap: number;
  readonly dailySpendBps: VisitorDailySpendBpsConfig;
}

/** 5. 需求、供需系数与外地客人分组配置。 */
export interface DemandBalanceConfig {
  readonly supplyPerWorkerDayBps: SupplyPerWorkerDayBpsConfig;
  readonly residentDemandPerDayBps: ResidentDemandPerDayBpsConfig;
  readonly officeHighTechDemandPerJobBps: Bps;
  readonly buildingMaterialSpendWindowDays: number;
  readonly buildingMaterialSpendUnitPrice: number;
  readonly factoryMaterialConsumptionPerJobBps: FactoryMaterialConsumptionBpsConfig;
  readonly officeServiceDemandPerNonOfficeJobBps: Bps;
  readonly saleRateSmoothWindow: number;
  readonly foreignMarketCaps: ForeignMarketCapsConfig;
  readonly foreignDestinationNames: readonly string[];
  readonly visitors: VisitorsConfig;
}

/** 车次与标准小车（PCU）折算参数。 */
export interface PcuConversionConfig {
  readonly commuteCarTripsPerWorker: number;
  readonly shoppingCarTripsPerResidentByStarBps: Tuple4<Bps>;
  readonly visitorsPerCarTrip: number;
  readonly cargoUnitsPerTruck: number;
  readonly truckPcu: number;
  readonly busPassengerCapacity: number;
  readonly busPcu: number;
}

/** 拥堵系数参数（bps）。 */
export interface CongestionConfig {
  readonly minBps: Bps;
  readonly maxBps: Bps;
  readonly loadSquareFactorBps: Bps;
  readonly clientTransitMinBps: Bps;
  readonly clientTransitMaxBps: Bps;
}

/** 单类路段容量与通行时间（单位：0.01 游戏分/格）。 */
export interface RoadSegmentSpec {
  readonly lanes: number;
  readonly laneDailyCapacityPcu: number;
  readonly baseTravelTimeCentiMinPerTile: number;
}

/** 四类路段参数。 */
export interface RoadSegmentsConfig {
  readonly twoLane: RoadSegmentSpec;
  readonly fourLane: RoadSegmentSpec;
  readonly highway: RoadSegmentSpec;
  readonly ramp: RoadSegmentSpec;
}

/** 单类路口容量与基础延误（单位：0.01 游戏分）。 */
export interface IntersectionSpec {
  readonly baseCapacityPcu: number;
  readonly baseDelayCentiMin: number;
}

/** 五类路口参数。 */
export interface IntersectionsConfig {
  readonly twoLaneSignal: IntersectionSpec;
  readonly fourLaneSignal: IntersectionSpec;
  readonly roundabout: IntersectionSpec;
  readonly rampJunction: IntersectionSpec;
  readonly interchange: IntersectionSpec;
}

/** 出行方式比较用虚拟花费（非玩家收入）。 */
export interface TransitVirtualCostConfig {
  readonly fuelPerTile: number;
  readonly parkingFeeByDensity: DensityTierValues;
  readonly busFare: number;
  readonly metroFare: number;
}

/** 公交、地铁与出行方式选择参数。 */
export interface TransitChoiceConfig {
  readonly busWalkRadiusTiles: number;
  readonly metroWalkRadiusTiles: number;
  readonly walkTimeCentiMinPerTile: number;
  readonly busWaitTimeCentiMin: number;
  readonly metroWaitTimeCentiMin: number;
  readonly transferPenaltyCentiMin: number;
  readonly metroTravelTimeCentiMinPerTile: number;
  readonly virtualCost: TransitVirtualCostConfig;
  readonly costToTimeByIncomeStarBps: Tuple4<Bps>;
  readonly dailyModeShareStepBps: Bps;
}

/** 6. 交通与公交地铁分组配置。 */
export interface TrafficBalanceConfig {
  /** 跨区出行汇总用的大区边长（格）。 */
  readonly trafficZoneSize: number;
  /** 有人住的住宅加上外来车流的起点不超过这么多个时，全城的出行都从门口到门口找路。 */
  readonly doorToDoorMaxOrigins: number;
  readonly dailyAssignmentIterations: number;
  readonly pcuConversion: PcuConversionConfig;
  /** 副作用带车流的奖励建筑每天的附加车次（往返合计），键是奖励建筑编号。 */
  readonly rewardBuildingDailyTrips: Readonly<Record<string, number>>;
  readonly congestion: CongestionConfig;
  readonly roadSegments: RoadSegmentsConfig;
  readonly intersections: IntersectionsConfig;
  readonly transit: TransitChoiceConfig;
}

/** 游戏历法换算参数。 */
export interface GameCalendarConfig {
  readonly secPerGameHour: number;
  readonly gameHoursPerDay: number;
  readonly gameDaysPerMonth: number;
  readonly gameMonthsPerYear: number;
}

/** 建造与建筑自生长工期（单位：现实秒）。 */
export interface ConstructionDurationSecConfig {
  readonly twoLaneRoad: number;
  readonly park: number;
  readonly busStop: number;
  readonly busLine: number;
  readonly clearForestPerTile: number;
  readonly fourLaneRoad: number;
  readonly ramp: number;
  readonly wasteLand: number;
  readonly utilityTier1: number;
  readonly policeStation: number;
  readonly fireStation: number;
  readonly elementarySchool: number;
  readonly hospital: number;
  readonly middleSchool: number;
  readonly utilityTier2: number;
  readonly riverPort: number;
  readonly linearInfraTilesPerChunk: number;
  readonly linearInfraSecPerChunk: number;
  readonly linearInfraMinSec: number;
  readonly elevatedExtraSec: number;
  readonly railFreightStation: number;
  readonly railPassengerStation: number;
  readonly metroStation: number;
  readonly utilityTier3: number;
  readonly interchange: number;
  readonly domesticAirport: number;
  readonly internationalAirport: number;
  readonly internationalPort: number;
  readonly rewardLevel2To4: number;
  readonly rewardLevel5To7: number;
  readonly rewardLevel8To10: number;
  readonly buildingNewGrowth: number;
  readonly buildingRebuildByDensity: DensityTierValues;
  readonly expropriateOrDisconnectVacate: number;
}

/** 操作时效与视频加速减免（单位：现实秒）。 */
export interface OperationTimingSecConfig {
  readonly undoWindowSec: number;
  readonly completionMailThresholdSec: number;
  readonly videoSpeedUpReductionSec: number;
}

/** 数据保留与不活跃清理天数（单位：现实天）。 */
export interface DataRetentionDaysConfig {
  readonly inactiveCityEnd: number;
  readonly historyCityCleanup: number;
  readonly mail: number;
  readonly credit: number;
  readonly regionResult: number;
}

/** 7. 时间、工期、同步与离线分组配置。 */
export interface TimeBalanceConfig {
  readonly calendar: GameCalendarConfig;
  readonly constructionSec: ConstructionDurationSecConfig;
  readonly operation: OperationTimingSecConfig;
  readonly syncIntervalSec: number;
  readonly settlementIntervalSec: number;
  readonly offlineThresholdHumanSec: number;
  readonly offlineThresholdBotSec: number;
  readonly sessionResumeThresholdSec: number;
  readonly inMarketWindowSec: number;
  readonly offlineCapGameHours: number;
  readonly offlineExtendGameHours: number;
  readonly offlineSimMaxGameDays: number;
  readonly offlineDetailGameHours: number;
  readonly offlineDetailDegradedGameHours: number;
  readonly newCityProtectionDays: number;
  readonly borderStubDeadlineDays: number;
  readonly borderStubGraceSec: number;
  readonly borderFreezeGraceSec: number;
  readonly bankruptcyProtectionSec: number;
  readonly bankruptcyOfflineOnlineBufferSec: number;
  readonly slotHoldTtlSec: number;
  readonly inviteCardTtlSec: number;
  readonly freeRenameCooldownDays: number;
  readonly friendRejectCooldownDays: number;
  readonly tollPayoutMergeIntervalSec: number;
  readonly retentionDays: DataRetentionDaysConfig;
}

/** 完整版本化数值配置。 */
export interface BalanceConfig {
  readonly version: number;
  readonly money: MoneyBalanceConfig;
  readonly experience: ExperienceBalanceConfig;
  readonly growth: GrowthBalanceConfig;
  readonly map: MapBalanceConfig;
  readonly demand: DemandBalanceConfig;
  readonly traffic: TrafficBalanceConfig;
  readonly time: TimeBalanceConfig;
}
