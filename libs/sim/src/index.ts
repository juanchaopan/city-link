import { DEFAULT_BALANCE_CONFIG } from './config/index';

export * from './config/index';
export { decodeObjectStatus, decodeRoadGrade } from './codec-sections';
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
  computeSaveHash,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
  MIN_SUPPORTED_SAVE_SCHEMA_VERSION,
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
} from './save-codec';
export type {
  CitySaveData,
  CitySaveHeader,
  CitySaveLocalState,
  ClearedForestRun,
  EncodedCitySave,
  InitialCitySaveOptions,
  IntersectionKind,
  SavedIntersectionOverride,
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
  isCutAndFillSlope,
  isFlatTile,
  isInTerrainBounds,
  isLakeOrSeaAt,
  isLakeOrSeaSurface,
  isRiverAt,
  isRiverSurface,
  isSaddleTile,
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
  CLEARED_FOREST_BITS_BYTES,
  clearIntersectionOverride,
  createCitySimState,
  createEmptyRoadGraph,
  exportClearedForestRuns,
  findConstructionByObjectId,
  getIntersectionAtTile,
  getIntersectionOverride,
  getRoadSegment,
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  isForestCleared,
  listRoadSegments,
  markSeenNewTag,
  MAX_INTERSECTIONS,
  MAX_ROAD_SEGMENTS,
  MAX_ROAD_TILE_POOL,
  OBJECT_STATUS_CODE,
  removeBuilding,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  ROAD_EDGE_GRADE_RAMP,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  ROAD_NODE_KIND,
  setForestCleared,
  setIntersectionOverride,
  setRoadSegmentStatus,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  updateRoadSegment,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';
export type {
  AddRoadSegmentInput,
  CitySimState,
  CreateCitySimStateOptions,
  IntersectionColumns,
  IntersectionView,
  RoadConstructionForestMeta,
  RoadGraph,
  RoadSegmentColumns,
  RoadSegmentView,
  UpdateRoadSegmentPatch,
} from './sim-state';
export { rebuildRoadGridAndGraph } from './road-graph';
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
export {
  analyzePlannedIntersections,
  chebyshevTileDistance,
  detectAutoInterchanges,
  detectAutoRamps,
} from './road-templates';
export type {
  InterchangeTemplateKind,
  PlannedInterchangeItem,
  PlannedIntersectionAnalysis,
  PlannedIntersectionItem,
  PlannedRampItem,
  RampTemplateKind,
  TemplateErrorCode,
} from './road-templates';
export { previewClearForest, previewDemolish, previewRoadPlan } from './road-planner';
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
export {
  cancelConstruction,
  commitClearForest,
  commitDemolish,
  commitRoadPlan,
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
  IntersectionOverrideSnapshot,
  RoadUndoSnapshot,
  SimSyncDelta,
  ToggleIntersectionResult,
  ToggleIntersectionSuccess,
  UndoRecord,
  UndoResult,
  UndoSuccess,
} from './road-actions';
export {
  createGoldenTestTerrain,
  EXPECTED_SIM_GOLDEN_HASH,
  runSimGoldenSuite,
} from './golden-suite';
export type { GoldenCaseResult, SimGoldenSuiteResult } from './golden-suite';
export { DEFAULT_FRAME_BUDGET_MS, SimScheduler } from './scheduler';
export type {
  ConstructionCompletedEvent,
  DemolitionFinalizedEvent,
  RoadGraphRebuiltEvent,
  SimSchedulerEvent,
  SimSchedulerOptions,
  SimStepHandler,
  SimTaskContext,
  SimTickResult,
  VacatingRemovedEvent,
} from './scheduler';
export {
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
  VERIFIED_DATA_VERSION,
  VERIFIED_HEADER_BYTES,
} from './verified-codec';
export type {
  VerifiedCityState,
  VerifiedPort,
  VerifiedPortSide,
  VerifiedSaleCaps,
  VerifiedTotals,
  VerifiedZoneTileCounts,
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
  buildBaselineChangesFromSave,
  calculateOfflineClaim,
  verifyBaselineRebuild,
  verifySyncBatch,
} from './sync-verify';
export type {
  CalculateOfflineClaimInput,
  CalculateOfflineClaimResult,
  CityMetaForVerify,
  SyncAuditClip,
  SyncClipReason,
  TaxRateByClass,
  VerifyBaselineRebuildInput,
  VerifyBaselineRebuildResult,
  VerifySyncBatchInput,
  VerifySyncBatchResult,
} from './sync-verify';

/** 客户端同步操作日志的周期（毫秒）。 */
export const SYNC_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.syncIntervalSec * 1_000;

/** 同一座城市两次地区结算的间隔（毫秒）。 */
export const SETTLEMENT_INTERVAL_MS = DEFAULT_BALANCE_CONFIG.time.settlementIntervalSec * 1_000;
