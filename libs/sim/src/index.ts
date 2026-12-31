import { DEFAULT_BALANCE_CONFIG } from './config/index';

export * from './config/index';
export {
  cloneServiceGraceMap,
  createDefaultBudgetByService,
  createDefaultServiceGrace,
  decodeBuildingRuntimeSection,
  decodeDensityTier,
  decodeJobAssignmentsSection,
  decodeObjectStatus,
  decodePolicyTier,
  decodeRoadGrade,
  decodeServiceStateSection,
  decodeZoneType,
  encodeBuildingRuntimeSection,
  encodeDensityTier,
  encodeJobAssignmentsSection,
  encodePolicyTier,
  encodeServiceStateSection,
  encodeZoneType,
  getLowEffectiveStarDays,
  getMallLowSaleDays,
  packLowPerfDays,
  SERVICE_GRACE_KEYS,
  SERVICE_GRACE_UNLOCK_LEVEL,
} from './codec-sections';
export {
  BUILDING_CATEGORIES,
  BUILDING_CATEGORY_MAP,
  deriveBuildingSeed,
  FOOD_FACTORY_VARIETY_NAMES,
  formatExportSupplyKey,
  getBuildingCategorySpec,
  getBuildingVarietyName,
  getCategoryMarketKey,
  getCategoryMaxStars,
  getCategoryMinStars,
  getCategoryPollutionLevel,
  getVarietiesForBuilding,
  isCategoryForBuildingType,
  isFoodFactoryVariety,
  isMallCategory,
  isOfficeCategory,
  isValidBuildingCategory,
  listCategoriesByBuildingType,
  mixSeed32,
  pickBuildingVariantAndStyle,
  RESIDENTIAL_VARIETIES,
} from './building-catalog';
export type {
  AgriculturalCategory,
  BuildingCategory,
  BuildingCategorySpec,
  CommercialCategory,
  IndustrialCategory,
  MallCategory,
  MarketCommodityKey,
  OfficeCategory,
  PickBuildingVariantInput,
  PickedBuildingVariant,
  PollutionLevel,
  PreferredTransportMode,
  ResidentialCategory,
  ResidentialVarietyTable,
  TerrainPreferenceTag,
} from './building-catalog';
export { crc32, sha256Hex } from './crypto';
export { decodeUtf8, encodeUtf8 } from './binary-io';
export {
  ceilDiv,
  clampInt,
  decayByHalfLife,
  floorDiv,
  mulDivCeil,
  mulDivFloor,
} from './fixed-math';
export {
  createDefaultEconomyProgress,
  createEmptyXpLevelAt,
  decodeEconomyProgressSection,
  encodeEconomyProgressSection,
  MAX_HOURLY_LEDGER_ENTRIES,
  XP_LEVEL_MILESTONE_COUNT,
} from './codec-economy';
export type { EconomyProgressSectionData, HourlyLedgerEntry } from './codec-economy';
export {
  decodeLocalMailSection,
  encodeLocalMailSection,
  MAX_LOCAL_MAILS,
} from './codec-local-mail';
export type { LocalMailItem, LocalMailKind } from './codec-local-mail';
export {
  applyOfflineRedlineFloor,
  canAffordCityAction,
  evaluateBankruptcyTransition,
  getBankruptcyRedline,
} from './bankruptcy';
export type {
  BankruptcyTransitionEvent,
  BankruptcyTransitionInput,
  BankruptcyTransitionResult,
} from './bankruptcy';
export {
  addLocalMail,
  appendHourlyLedgerEntry,
  areTaxRatesUniform,
  buildHourlyLedgerEntry,
  buildMaintenanceCategoriesFromBreakdown,
  classifyFacilityMaintenanceCategory,
  computeBuildingHourlyTaxContributions,
  computeDailyTollCap,
  computeMaintenanceByCategory,
  computeOfflineExtendHours,
  computeOfflineExtendTax,
  computeVideoMoneyAmount,
  getDefaultFreeGrantLimits,
  getHourlyLedgerEntryExpense,
  getHourlyLedgerEntryIncome,
  getHourlyLedgerEntryNet,
  getVideoMoneyFloor,
  hasActiveCityHall,
  listMaintenanceObjectContributions,
  MAINTENANCE_CATEGORIES,
  normalizeTaxRateByClass,
  pruneExpiredLocalMails,
  setTaxRateByClass,
  summarizeHourlyLedger,
} from './economy';
export type {
  BuildingTaxContribution,
  CityMaintenanceCategoryReport,
  HourlyLedgerSummary,
  LimitedAdGrantPurpose,
  MaintenanceCategory,
  MaintenanceCategoryBreakdown,
  MaintenanceObjectContribution,
  OfflineExtendTaxResult,
} from './economy';
export {
  canCityLevelUp,
  capDisplayXp,
  computeEligibleXpMoney,
  computeHourlyXpGain,
  getStarCapForCity,
  getUnlockRequirement,
  LEVEL_UNLOCK_CATALOG,
  listUnlocksAtLevel,
  updateXpLevelMilestones,
} from './level-unlocks';
export type {
  HourlyXpGain,
  HourlyXpGainInput,
  LevelUnlockItem,
  LevelUnlockKind,
  ListUnlocksOptions,
  SatisfactionTierInput,
  SatisfactionTierName,
  XpMoneySource,
} from './level-unlocks';
export { computeCreditXp } from './credit-xp';
export {
  computeSaveHash,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
  MIN_SUPPORTED_SAVE_SCHEMA_VERSION,
  restoreCitySimState,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
  snapshotCitySimState,
} from './save-codec';
export type {
  BuildingRuntimeState,
  CitySaveData,
  CitySaveHeader,
  CitySaveLocalState,
  ClearedForestRun,
  EncodedCitySave,
  InitialCitySaveOptions,
  IntersectionKind,
  JobAssignmentRow,
  PendingFacilityUpgrade,
  SavedIntersectionOverride,
  ServiceGraceEntry,
  ServiceGraceKey,
  ServiceGraceMap,
  ServiceStateSectionData,
  TaxHighDays,
} from './save-codec';
export {
  canPassTileInDirection,
  canTurnOnTile,
  decodeTerrainMineral,
  decodeTerrainWater,
  encodeTerrainSurfaceByte,
  getTileCorners,
  getTileShape,
  getTileSlopeVector,
  hasForestAt,
  isClearedForestBit,
  isCoastalTerrain,
  isCutAndFillSlope,
  isFlatTile,
  isInTerrainBounds,
  isLakeOrSeaAt,
  isLakeOrSeaSurface,
  isNavigableRiverAt,
  isRiverAt,
  isRiverSurface,
  isSaddleTile,
  isSeaAt,
  isSeaSurface,
  isSlopeTile,
  isTerrainSurfaceForest,
  isWaterAt,
  isWaterSurface,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  TILE_SHAPE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from './terrain-view';
export type { SimTerrainView, SlopeVector, TileCorners, TileShapeKind } from './terrain-view';
export {
  addRoadSegment,
  allocateObjectId,
  applyClearedForestRuns,
  buildDeltaZonePatches,
  BUILDING_SERVICE_FLAG,
  CLEARED_FOREST_BITS_BYTES,
  clearIntersectionOverride,
  completeRailSegment,
  createCitySimState,
  createDefaultBuildingRuntime,
  createDefaultTaxRateByClass,
  createEmptyLocalMarketSnapshot,
  createEmptyRoadGraph,
  exportClearedForestRuns,
  findConstructionByObjectId,
  getIntersectionAtTile,
  getIntersectionOverride,
  getRailSegment,
  getRoadSegment,
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  isForestCleared,
  isTileReservedByPendingUpgrade,
  isZoneForestPaid,
  listRailSegments,
  listRoadSegments,
  markBuildingMetaDirty,
  markSeenNewTag,
  MAX_INTERSECTIONS,
  MAX_ROAD_SEGMENTS,
  MAX_ROAD_TILE_POOL,
  OBJECT_STATUS_CODE,
  rebuildZoneGrids,
  removeBuilding,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  removeTransitLine,
  ROAD_EDGE_GRADE_RAMP,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  ROAD_NODE_KIND,
  SERVICE_COVERAGE_BIT,
  setForestCleared,
  setIntersectionOverride,
  setRoadSegmentStatus,
  setZoneForestPaid,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  syncServiceGraceForCityLevel,
  syncZonePatchesFromGrids,
  updateRoadSegment,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
export type {
  AddRoadSegmentInput,
  CitySimState,
  CreateCitySimStateOptions,
  FacilityConstructionForestMeta,
  IntersectionColumns,
  IntersectionView,
  LocalMarketSnapshot,
  PendingZoneDemolition,
  RoadConstructionForestMeta,
  RoadGraph,
  RoadSegmentColumns,
  RoadSegmentView,
  SavedVacatingBaseline,
  UpdateRoadSegmentPatch,
} from './sim-state';
export {
  cloneTrafficState,
  createEmptyTrafficState,
  TRAFFIC_ZONE_COUNT,
  TRAFFIC_ZONE_PAIR_COUNT,
  TRAFFIC_ZONES_PER_SIDE,
  UNREACHABLE_ZONE_TIME,
} from './traffic-state';
export type {
  DirectCommute,
  DoorTrips,
  IntersectionLoads,
  LinkKeys,
  LinkLoads,
  TrafficDayProgress,
  TrafficPublication,
  TrafficState,
} from './traffic-state';
export { TrafficAssigner } from './traffic-assigner';
export { ensureTrafficExhaustFresh } from './traffic-exhaust';
export type { ExternalTrip } from './traffic-inputs';
export { findBuildingDoorTile } from './traffic-places';
export {
  getFlowTier,
  getTrafficLoadView,
  getTransitUsageView,
  listHomeCommutes,
} from './traffic-views';
export type {
  FlowTier,
  HomeCommuteView,
  TrafficIntersectionView,
  TrafficLinkView,
  TrafficLoadView,
  TransitLineUsage,
  TransitStopUsage,
  TransitUsageView,
} from './traffic-views';
export { MAX_FLOW_LINES, TrafficFlowQuery } from './traffic-flow-query';
export type { TrafficFlowLine } from './traffic-flow-query';
export type { TrafficFlowTarget } from './traffic-road-selection';
export {
  classifyParkVariant,
  classifyWasteSiteVariant,
  createFacilityTerrainBatchCache,
  getFacilitySpec,
  getPublicServiceBudgetGroup,
  getTransportHubUniqueGroup,
  getUtilityResourceCategory,
  hasCentralParkEmptyLand,
  isFacilityClimateAllowed,
  isMountainTile,
  isRectCenterCoveredByCircle,
  isTileCenterCoveredByCircle,
  listCatalogFacilities,
  listRewardBuildingsForClimate,
  measureConnectedLakeArea,
  normalizeFacilitySubtype,
  normalizePublicServiceSubtype,
  normalizeTransportHubSubtype,
  normalizeUtilityPlantSubtype,
  PUBLIC_SERVICE_SUBTYPE_MAP,
  TRANSPORT_HUB_SUBTYPE_MAP,
  UTILITY_PLANT_SUBTYPE_MAP,
  validateFacilityTerrain,
} from './facility-catalog';
export type {
  CentralParkOccupancyView,
  FacilityFootprintRect,
  FacilitySpec,
  FacilityTerrainBatchCache,
  FacilityTerrainCheckResult,
  FacilityTerrainErrorCode,
  FacilityTerrainRule,
  ParkVariant,
  PublicServiceKey,
  TransportHubKey,
  TransportHubUniqueGroup,
  UtilityPlantKey,
  UtilityResourceCategory,
  WasteSiteVariant,
} from './facility-catalog';
export {
  cancelFacilityConstruction,
  commitFacilityBrush,
  commitFacilityDemolish,
  commitPlaceFacility,
  estimateFacilityDemolishImpact,
  findExistingHubInGroup,
  previewFacilityBrush,
  previewFacilityDemolish,
  previewPlaceFacility,
  setPublicServiceBudget,
  undoFacilityAction,
} from './facility-actions';
export type {
  CancelFacilityConstructionResult,
  CancelFacilityConstructionSuccess,
  CommitFacilityBrushResult,
  CommitFacilityBrushSuccess,
  CommitFacilityDemolishResult,
  CommitFacilityDemolishSuccess,
  CommitPlaceFacilityResult,
  CommitPlaceFacilitySuccess,
  FacilityActionErrorCode,
  FacilityActionFailure,
  FacilityBrushInput,
  FacilityBrushPreview,
  FacilityDemolishImpact,
  FacilityDemolishPreview,
  FacilitySyncDelta,
  FacilityUndoRecord,
  FacilityUndoSnapshot,
  PlaceFacilityErrorCode,
  PlaceFacilityInput,
  PlaceFacilityMode,
  PlaceFacilityPreview,
  PlannedFacilityBrushRect,
  PublicServiceBudgetGroup,
  SetPublicServiceBudgetResult,
  UndoFacilityActionResult,
  UndoFacilityActionSuccess,
} from './facility-actions';
export { JUNCTION_MIN_LEGS, rebuildRoadGridAndGraph } from './road-graph';
export {
  buildSnappedPolyline,
  classifyRoadPath,
  collectOperationalNormalRoadTiles,
  computeRoadBaseDurationSec,
  computeRoadTileUnitCost,
  concatRoadSegments,
  countBuildingPopulation,
  createRoadOccupancyFromState,
  decodeRoadLevelCode,
  encodeRoadLevelCode,
  getRoadTileTerrainMultBps,
  getRoadUnlockLevel,
  hasNormalRoadAdjacentToRect,
  isRoadGradeUnlocked,
  resolveRoadTileTerrainKind,
  snapToEightDirections,
} from './road-geometry';
export type {
  BridgeSpanInfo,
  ClassifiedRoadPath,
  ClassifiedRoadTile,
  ClassifyRoadPathInput,
  GridPoint,
  RoadOccupancyLookup,
  RoadPathErrorCode,
  RoadTileTerrainKind,
  SnapDirectionResult,
  SnappedPolylineResult,
  TileExistingRoadInfo,
} from './road-geometry';
export { chebyshevTileDistance, detectAutoInterchanges, detectAutoRamps } from './road-templates';
export type {
  InterchangeTemplateKind,
  PlannedInterchangeItem,
  PlannedRampItem,
  RampTemplateKind,
  TemplateErrorCode,
} from './road-templates';
export { analyzePlannedIntersections, previewRoundaboutSite } from './road-intersections';
export type {
  IntersectionAnalysisOptions,
  IntersectionErrorCode,
  PlannedIntersectionAnalysis,
  PlannedIntersectionItem,
} from './road-intersections';
export type { RoundaboutSite, RoundaboutSiteReason } from './roundabout-site';
export { listLinkedClearings } from './roundabout-forest';
export {
  findRoundaboutCovering,
  hasRoundaboutOnTiles,
  isRoundaboutCenter,
  listRoundaboutBuildings,
  listRoundaboutTiles,
  ROUNDABOUT_RADIUS,
} from './roundabout-footprint';
export {
  getIntersectionConversionCost,
  previewIntersectionConversion,
} from './intersection-actions';
export type { IntersectionConversionPreview } from './intersection-actions';
export { isIntersectionConversion, listTilesOfIntersectionWork } from './intersection-works';
export type { IntersectionWork, IntersectionWorks } from './intersection-works';
export { previewClearForest, previewDemolish, previewRoadPlan } from './road-planner';
export { collectClearanceTargets, computeShortfall, sumPopulationByIds } from './plan-helpers';
export type {
  ClearForestPreview,
  DemolishPreview,
  DemolishSelectionInput,
  PlannedRoadTile,
  PlannedRoadTileAction,
  RoadPlanErrorCode,
  RoadPlanInput,
  RoadPlanPreview,
  TileRectInput,
} from './road-planner';
export type { RailSection } from './demolish-planner';
export {
  cancelConstruction,
  commitClearForest,
  commitDemolish,
  commitRoadPlan,
  computeRefundableCost,
  prorateCancelRefund,
  toggleIntersectionKind,
  undoLastAction,
} from './road-actions';
export type {
  ActionFailure,
  BuildingStatusSnapshot,
  CancelConstructionResult,
  CancelConstructionSuccess,
  CommitActionResult,
  CommitActionSuccess,
  FacilityStatusSnapshot,
  KeptTileCharge,
  KeptTileLayer,
  RoadUndoSnapshot,
  SimSyncDelta,
  ToggleIntersectionResult,
  ToggleIntersectionSuccess,
  UndoRecord,
  UndoResult,
  UndoSuccess,
} from './road-actions';
export type { RailUndoSnapshot, TransitLineUndoSnapshot } from './action-types';
export { splitIntoSections } from './line-sections';
export type { LineSection } from './line-sections';
export { findRailComponentAtTile, getRailNetwork } from './rail-network';
export type { RailLayout, RailNetwork, RailNetworkComponent } from './rail-network';
export { previewRailPlan, RAIL_UNLOCK_LEVEL } from './rail-planner';
export type {
  PlannedRailRun,
  PlannedRailTile,
  RailPlanErrorCode,
  RailPlanInput,
  RailPlanPreview,
} from './rail-planner';
export { previewRailStation } from './rail-station-planner';
export type {
  RailStationErrorCode,
  RailStationInput,
  RailStationPreview,
} from './rail-station-planner';
export { findRailStationsOnTiles, isRailStationFacility } from './rail-station-rules';
export type { RailStationKind } from './rail-station-rules';
export { commitRailPlan, commitRailStation } from './rail-actions';
export type {
  CommitRailPlanResult,
  CommitRailPlanSuccess,
  CommitRailStationResult,
} from './rail-actions';
export {
  computeTransitMaintenance,
  findMetroStationAtStop,
  findMetroStationCovering,
  getNextTransitLineNumber,
  getOperatingTransitLine,
  getTransitLineColorIndex,
  isMetroStationFacility,
  listOperatingTransitLines,
  listTransitLines,
  TRANSIT_LINE_COLOR_COUNT,
  TRANSIT_MODE_RULES,
} from './transit-lines';
export type { TransitLineShape, TransitMaintenance, TransitMode } from './transit-lines';
export type {
  InvalidTransitStop,
  TransitLinePlan,
  TransitPlanErrorCode,
  TransitStopErrorCode,
} from './transit-plan';
export { previewBusLine } from './bus-line-planner';
export type { BusLineInput, BusLinePreview } from './bus-line-planner';
export { previewMetroLine } from './metro-line-planner';
export type { MetroLineInput, MetroLinePreview, PlannedMetroStation } from './metro-line-planner';
export { commitTransitLine } from './transit-actions';
export type { CommitTransitLineResult, CommitTransitLineSuccess } from './transit-actions';
export type { TransitLineChange } from './transit-lifecycle';
export {
  applyZoneBrush,
  applyZoneOrBuildingDemolish,
  countBuildingAffectedPeople,
  diagnoseEmptyZoneTile,
  getZoneBrushDepth,
  getZoneBrushUnlockLevel,
  previewZoneBrush,
  previewZoneOrBuildingDemolish,
  undoZoneAction,
  undoZoneOrBuildingDemolish,
} from './zone-actions';
export type {
  ApplyZoneBrushResult,
  ApplyZoneBrushSuccess,
  ApplyZoneDemolishResult,
  ApplyZoneDemolishSuccess,
  BrushZoneType,
  EmptyZoneTileDiagnosis,
  EmptyZoneTileReason,
  ExpropriatedBuildingSummary,
  PreviewZoneTile,
  UndoZoneActionResult,
  UndoZoneActionSuccess,
  UndoZoneDemolishResult,
  UndoZoneDemolishSuccess,
  ZoneActionFailure,
  ZoneBrushInput,
  ZoneBrushPreview,
  ZoneBuildingUndoSnapshot,
  ZoneDemolishUndoHandle,
  ZoneOrBuildingDemolishInput,
  ZoneOrBuildingDemolishPreview,
  ZoneSyncDelta,
  ZoneTileBrushAction,
  ZoneTileUndoSnapshot,
  ZoneUndoHandle,
} from './zone-actions';
export { mergeAndSortJobAssignments } from './job-rows';
export {
  applyVacatingProgress,
  apportionLargestRemainder,
  clearVacatingBaseline,
  computeBuildingJobsByStars,
  computeBuildingTotalJobCapacity,
  computeBuildingUtilityUsage,
  computeResidentialCapacity,
  ensureBuildingRuntime,
  getConnectedRewardBuildings,
  getNonActiveBuildingsCache,
  getStateRewardMultiplyBps,
  getVacatingRemainingBps,
  hasStateRewardBuilding,
  isFacilityConnectedToRoad,
  sumStateRewardAddBonus,
} from './sim-helpers';
export {
  analyzeParkClusters,
  analyzeWasteClusters,
  BUILDING_SERVICE_FLAG_PUBLIC_MASK,
  computeCityMaintenanceBreakdown,
  computeCoveredPopulationByService,
  computeRewardAttractionSummary,
  computeWasteStatus,
  ensureServiceCoverageFresh,
  getDisconnectedFacilityIds,
  getFacilityEffectiveDailyMaintenance,
  getFreightRouteCostMultiplierBps,
  getIntersectionCapacityMultiplierBps,
  getPublicServiceFacilityStats,
  getResidentialSchoolStatus,
  PUBLIC_SERVICE_KEYS_ORDERED,
  recomputeServiceCoverage,
} from './service-coverage';
export type {
  CityMaintenanceBreakdown,
  CityWasteStatus,
  ParkClusterInfo,
  PublicServiceFacilityStats,
  PublicServiceMaintenanceItem,
  ResidentialSchoolStatus,
  RewardAttractionSummary,
  ServiceCoverageSummary,
  WasteClusterInfo,
  WasteClusterStatus,
} from './service-coverage';
export {
  ensureEnvDynamicFresh,
  ensureEnvTerrainFresh,
  ensureNearbyMallFresh,
  ensureUtilitiesFresh,
  getResidentialEnvIncomeStarCap,
  getResidentialEnvIncomeStarCapForState,
  getUtilityPlantUsage,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeUtilities,
  setCongestionExhaustSources,
} from './city-utilities-env';
export type {
  CongestionExhaustSource,
  NearbyMallSummary,
  UtilitiesSummary,
  UtilityPlantUsageInfo,
} from './city-utilities-env';
export {
  advanceServiceGraceOnlineHour,
  computeCitySatisfactionBreakdown,
  getCityAverageSatisfaction,
  getSatisfactionTier,
  getServiceGracePenaltyWeightBps,
  recomputeResidentialSatisfaction,
  recomputeResidentialSatisfactionSlice,
  SATISFACTION_FACTOR_KEYS,
  scaleServiceGracePenalty,
} from './satisfaction-sim';
export type {
  CityAverageSatisfaction,
  CitySatisfactionBreakdown,
  SatisfactionArrowStrength,
  SatisfactionFactorDirection,
  SatisfactionFactorKey,
  SatisfactionFactorSummary,
  SatisfactionTier,
  SatisfactionUpdateSummary,
} from './satisfaction-sim';
export {
  computeLocalMarket,
  detectCityChannels,
  getBuildingMissingChannel,
  MARKET_COMMODITY_KEYS,
} from './local-market';
export type {
  CityChannelAvailability,
  ExternalTierSaleRates,
  ExternalVisitorsInput,
  HourlyLocalMarketTaxSummary,
  LocalMarketExternalInput,
  LocalMarketResult,
  MissingChannelKind,
} from './local-market';
export {
  computeCityPopulationSummary,
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatching,
  stepPopulationMoveInOut,
} from './population-sim';
export type {
  CityPopulationSummary,
  DailyJobSwitchSummary,
  EducationAdvanceSummary,
  JobMatchingSummary,
  MoveInOutSummary,
  StarLaborBreakdown,
} from './population-sim';
export {
  computeDemandBars,
  stepBuildingGrowth,
  stepDailyBuildingEvaluation,
} from './building-growth';
export type {
  BuildingGrowthContext,
  BuildingGrowthResult,
  DailyBuildingEvalContext,
  DailyBuildingEvalResult,
} from './building-growth';
export { registerHourlySimPipeline, runFullHourlyTick } from './hourly-pipeline';
export type {
  FullHourlyTickResult,
  HourlySimPipelineDeps,
  HourlySimStepDefinition,
} from './hourly-pipeline';
export { OfflineCatchUp } from './offline-catch-up';
export type { CatchUpBuildingChanges, OfflineCatchUpTarget } from './offline-catch-up';
export {
  catchUpProgressPercent,
  estimateCatchUpTotalMs,
  planOfflineCatchUp,
  shortenCatchUpDetail,
} from './offline-catch-up-plan';
export type { CatchUpDone, CatchUpPlan } from './offline-catch-up-plan';
export { EXPECTED_SIM_GOLDEN_HASH } from './golden-expected';
export { createGoldenTestTerrain, runSimGoldenSuite } from './golden-suite';
export type { GoldenCaseResult, SimGoldenSuiteResult } from './golden-suite';
export { DEFAULT_FRAME_BUDGET_MS, SimScheduler } from './scheduler';
export type {
  BuildingCompletedEvent,
  ConstructionCompletedEvent,
  ConversionCancelledEvent,
  DemolitionFinalizedEvent,
  RoadGraphRebuiltEvent,
  SimSchedulerEvent,
  SimSchedulerOptions,
  SimSlicedTask,
  SimStepHandler,
  SimTaskContext,
  SimTickResult,
  TransitLinesChangedEvent,
  VacatingRemovedEvent,
  ZoneDemolitionFinalizedEvent,
} from './scheduler';
export {
  createEmptyVerifiedState,
  decodeVerifiedState,
  deriveMaxSaleCapsFromHistory,
  encodeVerifiedState,
  recordRegionResultIntoSaleCapHistory,
  VERIFIED_DATA_VERSION,
  VERIFIED_HEADER_BYTES,
} from './verified-codec';
export type {
  VerifiedCityState,
  VerifiedFacilityUpgradeRollback,
  VerifiedPort,
  VerifiedPortSide,
  VerifiedSaleCapHistoryEntry,
  VerifiedSaleCaps,
  VerifiedTotals,
  VerifiedZoneTileCounts,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';
export {
  applyZonePatches,
  computeHourlyMaintenanceFloor,
  computeVerifiedTotals,
  estimateChangesBuildCostFloor,
  getEffectiveSegmentLength,
  getFacilityBuildCost,
  getFacilityConstructionSec,
  getFacilityDailyMaintenance,
  getRoadCostConfig,
  getZoneTileBuildCost,
  hasActiveAgriTechPark,
  hasActiveRewardBuilding,
  isKnownFacility,
  isObjectOperational,
  MAX_INCOMING_ZONE_PATCH_TILES,
} from './sync-costs';
export type { AppliedZoneChanges, BudgetByService, PolicyTier } from './sync-costs';
export {
  computeBuildingDailySupply,
  computeMaxLocalDemandByCategory,
  computeMinExportSupply,
  computeVerifiedSupply,
} from './verified-supply';
export {
  classifyFacilityMutation,
  computeFacilityMutationCost,
  computeFacilityMutationDurationSec,
  computeUtilityUpgradeMinDurationSec,
  MAX_INCOMING_FACILITY_BRUSH_TILES,
  validateFacilityUpsertAllowed,
} from './sync-facility-verify';
export type {
  FacilityClipSink,
  FacilityMutationKind,
  FacilityVerifyClipReason,
  FacilityVerifyContext,
} from './sync-facility-verify';
export { verifyXpDelta } from './sync-money-verify';
export {
  calculateOfflineClaim,
  computeOfflinePopulationXp,
  resolveSyncWindow,
  settleOfflineGap,
} from './offline-settlement';
export type {
  CalculateOfflineClaimInput,
  CalculateOfflineClaimResult,
  OfflineGapSettlement,
  SettleOfflineGapInput,
  SyncWindow,
  SyncWindowInput,
} from './offline-settlement';
export {
  buildBaselineChangesFromSave,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
export type {
  CityMetaForVerify,
  SyncAuditClip,
  SyncClipReason,
  TaxRateByClass,
  VerifyBaselineRebuildInput,
  VerifyBaselineRebuildResult,
  VerifySyncBatchInput,
  VerifySyncBatchResult,
} from './sync-verify';

export {
  BORDER_CHECK_DEPTH,
  BORDER_CHECK_HALF_WIDTH,
  BORDER_DRAG_TRIGGER_DIST,
  BORDER_TRUNK_BUFFER,
  collectTrunkTilesFromSegments,
  computeAllowedBorderCellRanges,
  computeCooldownDaysLeft,
  computeProtectionDaysLeft,
  computeRemainingDaysCeil,
  evaluateBuildBorderPrecheck,
  evaluateEdgeLevelBorderBlock,
  extractOrthogonalBorderEntries,
  extractOrthogonalBorderEntriesFromTiles,
  getBorderClearanceRect,
  getBorderInwardTileCoord,
  getBorderInwardTileIndex,
  getBorderTileCoord,
  getBorderTileIndex,
  isCellInBorderRanges,
  isNeighborBorderCellClear,
  isOrthogonalBorderEntry,
  isValidBorderCell,
  MAX_BORDER_CELL,
  MIN_BORDER_CELL,
  oppositeEdge,
} from './border-rules';
export type {
  AllowedBorderCellRangesInput,
  BorderEdgeBlockCheckInput,
  BuildBorderPrecheckInput,
  NeighborBorderClearanceInput,
  OrthogonalBorderEntry,
  TypedOrthogonalBorderEntry,
} from './border-rules';
export {
  evaluateBorderPortMatch,
  evaluateSplitStrikes,
  findMainRoadComponents,
  findMainRoadComponentsFromState,
  forEachFacilityContactTile,
  isBorderUpgradeNotDemolish,
} from './border-connectivity';
export type {
  BorderBuildingInput,
  BorderFacilityInput,
  BorderPortConnectivityQuery,
  BorderPortMatchItem,
  BorderPortMatchReason,
  BorderRailSegmentInput,
  BorderRoadSegmentInput,
  EvaluateBorderPortMatchInput,
  EvaluateBorderPortMatchResult,
  MainRoadComponentsInput,
  MainRoadComponentsResult,
  SplitStrikesInput,
  SplitStrikesResult,
} from './border-connectivity';
export {
  checkConnectBorderAllowed,
  computeDeadlineStartAt,
  computeFreezeState,
  computeInitialDeadline,
  computeNextDueAtForPair,
  computeNextDueAtForPort,
  computeSavedRemainingOnConnect,
  computeUnfreezeDeadline,
  getRequiredConnectLevel,
  isConnectHeadAllowedForNeighbor,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  resolveCancelStubAction,
} from './border-deadline';
export type {
  BorderPairDueInput,
  BorderPairKindDueInput,
  BorderPortDueInput,
  CancelStubResolution,
  DeadlineStartInput,
  DeadlineStartResult,
  FreezeStateInput,
  FreezeStateResult,
  InitialDeadlineInput,
  InitialDeadlineResult,
  NeighborRequestInput,
} from './border-deadline';

export {
  decodeSaleCapHistorySection,
  decodeTradeDeliveredSection,
  encodeSaleCapHistorySection,
  encodeTradeDeliveredSection,
} from './codec-trade';
export type { DerivedSaleCaps } from './codec-trade';
export {
  computeClientThroughRouteCongestion,
  computeVerifiedThroughRoutes,
  formatBorderPortKey,
  formatHubPortKey,
} from './through-routes';
export type {
  ThroughRouteBorderPort,
  VerifiedStateForThroughRoutes,
  VerifiedThroughRouteEntry,
  VerifiedThroughRoutesResult,
} from './through-routes';
export {
  createFreightRoutingContext,
  findBestExportPath,
  findBestRegionalPath,
  listDirectLandNeighborIds,
  listWaterwayConnectedPairs,
  partitionRegionalComponents,
} from './trade-routing';
export type { FreightRoutingContext } from './trade-routing';
export {
  aggregateNationalDemand,
  computeDefaultForeignMarket,
  settleRegionTrade,
} from './trade-settlement';
export type {
  DefaultForeignMarketResult,
  ForeignMarketCategoryCap,
  NationalTargetRegionInfo,
  RegionDemandAllocation,
  RegionNationalSummaryInput,
  RegionSettlementInput,
  RegionSettlementLinks,
  RegionSettlementResult,
  ResolvedFreightPath,
  RouteEndpointPort,
  RouteTransitHop,
  SettledCityResult,
  SettlementBorderPairInput,
  SettlementCityInput,
  SettlementHubFacility,
  SettlementHubSubtype,
  SettlementRewardAttraction,
  SettlementRiverSlotEntry,
  SettlementThroughRoute,
} from './trade-settlement';
export {
  applyDeliveredRegionResult,
  cloneTradeDeliveredState,
  computeSmoothedExternalSaleRates,
  createEmptyTradeDeliveredState,
  getDeliveredVisitors,
  hasDeliveredTradeRates,
} from './trade-smoothing';
export type { TradeDeliveredHistoryEntry, TradeDeliveredState } from './trade-smoothing';
export { buildTradeFreightExternalTrips } from './trade-traffic';
export type { BorderPortTileLookup } from './trade-traffic';

export {
  buildVisitSnapshotFromSave,
  decodeVisitSnapshot,
  encodeVisitSnapshot,
  VISIT_SNAPSHOT_GRID_SIZE,
  VISIT_SNAPSHOT_HEADER_BYTES,
  VISIT_SNAPSHOT_VERSION,
} from './visit-snapshot';
export type {
  VisitAreaKind,
  VisitAreaRecord,
  VisitBuildingRecord,
  VisitFacilityRecord,
  VisitFarmRecord,
  VisitJunctionRecord,
  VisitRailRecord,
  VisitRoadRecord,
  VisitSnapshotData,
  VisitSnapshotMeta,
} from './visit-snapshot';

/** 客户端同步操作日志的周期（毫秒）。 */
export const SYNC_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.syncIntervalSec * 1_000;

/** 同一座城市两次地区结算的间隔（毫秒）。 */
export const SETTLEMENT_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.settlementIntervalSec * 1_000;
