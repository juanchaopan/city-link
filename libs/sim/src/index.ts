import { DEFAULT_BALANCE_CONFIG } from './config/index';

export * from './config/index';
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
  SAVE_HEADER_BYTES,
  SAVE_SCHEMA_VERSION,
} from './save-codec';
export type {
  CitySaveData,
  CitySaveHeader,
  CitySaveLocalState,
  EncodedCitySave,
  InitialCitySaveOptions,
  TaxHighDays,
} from './save-codec';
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
