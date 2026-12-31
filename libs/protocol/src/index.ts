import { z } from 'zod';
import {
  adBeginRequestSchema,
  adCompleteRequestSchema,
  adFreeClaimRequestSchema,
  adStatusRequestSchema,
} from './ad';
import {
  adGrantPurposeSchema,
  adModeSchema,
  adRuntimeSchema,
  climateSchema,
  creditSourceSchema,
  edgeDirectionSchema,
  errorCodeSchema,
  legacyStubKindSchema,
  maintenanceStatusSchema,
  MAX_REQUEST_STRING_LENGTH,
  MAX_VISIT_FILE_LENGTH,
  nameStatusSchema,
  nonNegIntSchema,
  pendingCreditSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  RETRYABLE_ERRORS,
  sha256HexSchema,
  type AdGrantPurpose,
  type AdMode,
  type AdRuntime,
  type Climate,
  type CreditSource,
  type EdgeDirection,
  type ErrorCode,
  type LegacyStubKind,
  type MaintenanceStatus,
  type NameStatus,
  type PendingCredit,
} from './base';
import {
  borderCheckEdgeRequestSchema,
  borderListRequestSchema,
  runningPortRefSchema,
} from './border';
import {
  levelUpRequestSchema,
  mailClaimRewardRequestSchema,
  mailListRequestSchema,
  mailMarkReadRequestSchema,
} from './level-mail';
import {
  accountDeleteRequestSchema,
  accountUpdateProfileRequestSchema,
  cityDeleteHistoryRequestSchema,
  cityListRequestSchema,
  cityRegisterVisitRequestSchema,
  cityRenameRequestSchema,
} from './my-city';
import { cityNeighborsRequestSchema } from './neighbors';
import { notifySubscribeRequestSchema } from './notify';
import { offlineCollectRequestSchema } from './offline';
import { slotPreviewRequestSchema, slotSelectRequestSchema } from './slot';
import {
  citySyncRequestSchema,
  creditListRequestSchema,
  offlineClaimSummarySchema,
  taxRateByClassSchema,
} from './sync';

export {
  adGrantPurposeSchema,
  adModeSchema,
  adRuntimeSchema,
  climateSchema,
  creditSourceSchema,
  edgeDirectionSchema,
  errorCodeSchema,
  legacyStubKindSchema,
  maintenanceStatusSchema,
  MAX_VISIT_FILE_LENGTH,
  nameStatusSchema,
  pendingCreditSchema,
  requestEnvelopeSchema,
  RETRYABLE_ERRORS,
  sha256HexSchema,
  type AdGrantPurpose,
  type AdMode,
  type AdRuntime,
  type Climate,
  type CreditSource,
  type EdgeDirection,
  type ErrorCode,
  type LegacyStubKind,
  type MaintenanceStatus,
  type NameStatus,
  type PendingCredit,
};

export {
  adBeginRequestSchema,
  adBeginResultSchema,
  adCompleteRequestSchema,
  adCompleteResultSchema,
  adCompleteStatusSchema,
  adFreeClaimRequestSchema,
  adFreeClaimResultSchema,
  adGrantStatusSchema,
  adStatusRequestSchema,
  adStatusResultSchema,
  type AdBeginRequest,
  type AdBeginResult,
  type AdCompleteRequest,
  type AdCompleteResult,
  type AdCompleteStatus,
  type AdFreeClaimRequest,
  type AdFreeClaimResult,
  type AdGrantStatus,
  type AdStatusRequest,
  type AdStatusResult,
} from './ad';

export {
  legacyStubSchema,
  recentOfferSummarySchema,
  regionMiniCellSchema,
  regionMiniCellStatusSchema,
  regionMiniMapSchema,
  slotFlagsSchema,
  slotPreviewItemSchema,
  slotPreviewRequestSchema,
  slotPreviewResultSchema,
  slotSelectRequestSchema,
  slotSelectResultSchema,
  type LegacyStub,
  type RecentOfferSummary,
  type RegionMiniCell,
  type RegionMiniCellStatus,
  type RegionMiniMap,
  type SlotFlags,
  type SlotPreviewItem,
  type SlotPreviewRequest,
  type SlotPreviewResult,
  type SlotSelectRequest,
  type SlotSelectResult,
} from './slot';

export {
  borderCellRangeSchema,
  borderCheckEdgeBlockReasonSchema,
  borderCheckEdgeRequestSchema,
  borderCheckEdgeResultSchema,
  borderListRequestSchema,
  borderListResultSchema,
  borderPairViewSchema,
  borderPortSideViewSchema,
  borderPortStateSchema,
  borderPortViewSchema,
  borderPortWaitingReasonSchema,
  borderSideSchema,
  MAX_BORDER_CELL_RANGES,
  MAX_BORDER_PAIRS,
  runningPortRefSchema,
  type BorderCellRange,
  type BorderCheckEdgeBlockReason,
  type BorderCheckEdgeRequest,
  type BorderCheckEdgeResult,
  type BorderListRequest,
  type BorderListResult,
  type BorderPairView,
  type BorderPortSideView,
  type BorderPortState,
  type BorderPortView,
  type BorderPortWaitingReason,
  type BorderSide,
  type RunningPortRef,
} from './border';

export {
  levelUpRequestSchema,
  levelUpResultSchema,
  mailCategorySchema,
  mailClaimRewardRequestSchema,
  mailClaimRewardResultSchema,
  mailItemSchema,
  mailKindSchema,
  mailListRequestSchema,
  mailListResultSchema,
  mailMarkReadRequestSchema,
  mailMarkReadResultSchema,
  mailPayloadSchema,
  mailPayloadValueSchema,
  MAX_MAIL_LIST_LIMIT,
  MAX_MAIL_MARK_READ_IDS,
  MAX_MAIL_PAYLOAD_KEY_LENGTH,
  MAX_MAIL_PAYLOAD_KEYS,
  MAX_MAIL_PAYLOAD_STRING_LENGTH,
  type LevelUpRequest,
  type LevelUpResult,
  type MailCategory,
  type MailClaimRewardRequest,
  type MailClaimRewardResult,
  type MailItem,
  type MailKind,
  type MailListRequest,
  type MailListResult,
  type MailMarkReadRequest,
  type MailMarkReadResult,
  type MailPayload,
  type MailPayloadValue,
} from './level-mail';

export {
  cityNeighborsRequestSchema,
  cityNeighborsResultSchema,
  MAX_NEIGHBOR_TRUNK_LINES,
  MAX_NEIGHBOR_TRUNK_POINTS,
  MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
  neighborCitySummarySchema,
  neighborOverviewSchema,
  neighborSlotStatusSchema,
  neighborTrunkLineSchema,
  neighborTrunkPointSchema,
  type CityNeighborsRequest,
  type CityNeighborsResult,
  type NeighborCitySummary,
  type NeighborOverview,
  type NeighborSlotStatus,
  type NeighborTrunkLine,
  type NeighborTrunkPoint,
} from './neighbors';

export {
  buildFallbackCityName,
  buildViolatedCityDisplayName,
  buildViolatedNicknameDisplayName,
  countGraphemes,
  getSystemAvatarById,
  MAX_CITY_NAME_CODE_UNITS,
  MAX_CITY_NAME_LENGTH,
  MAX_GRAPHEME_CODE_POINTS,
  pickDefaultAvatarId,
  RANDOM_CITY_NAMES,
  splitGraphemes,
  SYSTEM_AVATARS,
  validateCityName,
  type CityNameInvalidReason,
  type CityNameValidationResult,
  type FallbackCityNameInput,
  type SystemAvatar,
} from './name';

export {
  accountDeleteRequestSchema,
  accountDeleteResultSchema,
  accountUpdateProfileRequestSchema,
  accountUpdateProfileResultSchema,
  cityDeleteHistoryRequestSchema,
  cityDeleteHistoryResultSchema,
  cityEndReasonSchema,
  cityListRequestSchema,
  cityListResultSchema,
  cityRegisterVisitRequestSchema,
  cityRegisterVisitResultSchema,
  cityRenameRequestSchema,
  cityRenameResultSchema,
  historyCitySummarySchema,
  myCitySummarySchema,
  type AccountDeleteRequest,
  type AccountDeleteResult,
  type AccountUpdateProfileRequest,
  type AccountUpdateProfileResult,
  type CityDeleteHistoryRequest,
  type CityDeleteHistoryResult,
  type CityEndReason,
  type CityListRequest,
  type CityListResult,
  type CityRegisterVisitRequest,
  type CityRegisterVisitResult,
  type CityRenameRequest,
  type CityRenameResult,
  type HistoryCitySummary,
  type MyCitySummary,
} from './my-city';

export {
  MAX_NOTIFY_SUBSCRIBE_TEMPLATES,
  notifyQuotasSchema,
  notifySubscribeRequestSchema,
  notifySubscribeResultSchema,
  notifyTemplateSchema,
  type NotifyQuotas,
  type NotifySubscribeRequest,
  type NotifySubscribeResult,
  type NotifyTemplate,
} from './notify';

export {
  offlineCollectRequestSchema,
  offlineCollectResultSchema,
  type OfflineCollectRequest,
  type OfflineCollectResult,
} from './offline';

export {
  baselineRebuildSchema,
  borderPortActiveHeadSchema,
  borderPortHeadSchema,
  borderPortKindSchema,
  budgetByServiceSchema,
  buildingTypeSchema,
  cityInboxSchema,
  citySyncRequestSchema,
  citySyncResultSchema,
  constructionKindSchema,
  creditListRequestSchema,
  creditListResultSchema,
  densityTierSchema,
  executedAdResultSchema,
  exportSupplyKeySchema,
  facilityKindSchema,
  immediateOpReasonCodeSchema,
  immediateOpResultSchema,
  immediateOpSchema,
  immediateOpStatusSchema,
  immediateOpTypeSchema,
  MAX_CREDIT_LIST_LIMIT,
  MAX_REGION_RESULT_MAIN_DESTINATIONS,
  MAX_REGION_RESULT_PORTS,
  MAX_REGION_RESULT_TIER_KEYS,
  MAX_REGION_RESULT_TRANSIT_FLOWS,
  MAX_SYNC_REQUEST_BYTES,
  MAX_SYNC_RESPONSE_BYTES,
  MAX_TRANSIT_LINE_NUMBER,
  MAX_TRANSIT_LINES_PER_BATCH,
  MAX_TRANSIT_PATH_TILES,
  MAX_TRANSIT_STOPS_PER_LINE,
  objectStatusSchema,
  offlineClaimSummarySchema,
  policyTierSchema,
  regionResultPortKindSchema,
  regionResultPortMetricSchema,
  regionResultSummarySchema,
  regionResultTransitFlowSchema,
  regionResultTransitModeSchema,
  roadGradeSchema,
  saveHeaderSchema,
  syncBuildingSchema,
  syncChangesSchema,
  syncConstructionSchema,
  syncConstructionsCancelSchema,
  syncFacilityObjectSchema,
  syncRailSegmentSchema,
  syncRoadSegmentSchema,
  syncSummaryReportSchema,
  syncTransitLineSchema,
  taxByClassSchema,
  taxRateByClassSchema,
  throughRouteCongestionItemSchema,
  tierSaleRateEntrySchema,
  transitModeSchema,
  zonePatchSchema,
  zoneTypeSchema,
  type BaselineRebuild,
  type BorderPortActiveHead,
  type BorderPortHead,
  type BorderPortKind,
  type BudgetByService,
  type BuildingType,
  type CityInbox,
  type CitySyncRequest,
  type CitySyncResult,
  type ConstructionKind,
  type CreditListRequest,
  type CreditListResult,
  type DensityTier,
  type ExecutedAdResult,
  type FacilityKind,
  type ImmediateOp,
  type ImmediateOpReasonCode,
  type ImmediateOpResult,
  type ImmediateOpStatus,
  type ImmediateOpType,
  type ObjectStatus,
  type OfflineClaimSummary,
  type PolicyTier,
  type RegionResultPortKind,
  type RegionResultPortMetric,
  type RegionResultSummary,
  type RegionResultTransitFlow,
  type RegionResultTransitMode,
  type RoadGrade,
  type SaveHeader,
  type SyncBuilding,
  type SyncChanges,
  type SyncConstruction,
  type SyncConstructionsCancel,
  type SyncFacilityObject,
  type SyncRailSegment,
  type SyncRoadSegment,
  type SyncSummaryReport,
  type SyncTransitLine,
  type TaxByClass,
  type TaxRateByClass,
  type ThroughRouteCongestionItem,
  type TierSaleRateEntry,
  type TransitMode,
  type ZonePatch,
  type ZoneType,
} from './sync';

/** 当前协议版本。服务端兼容当前和上一版，更旧的客户端要提示更新。 */
export const PROTOCOL_VERSION = 14;
export const MIN_PROTOCOL_VERSION = 13;

/** 判断请求协议版本是否位于服务端兼容窗口 [MIN_PROTOCOL_VERSION, PROTOCOL_VERSION] 内。 */
export function isSupportedProtocolVersion(version: number): boolean {
  return (
    Number.isInteger(version) && version >= MIN_PROTOCOL_VERSION && version <= PROTOCOL_VERSION
  );
}

/** 当前生效的隐私保护指引版本，条款更新时递增。 */
export const REQUIRED_PRIVACY_VERSION = 1;

/** 在用城市启动数据：客户端按 terrainFileId 下载地形，不经云函数响应下发二进制。 */
export const activeCityBootstrapSchema = z.object({
  cityId: z.string().min(1),
  slotId: z.string().min(1),
  regionId: z.string().min(1),
  regionName: z.string().min(1),
  countryId: z.string().min(1),
  countryName: z.string().min(1),
  climate: climateSchema,
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  level: z.number().int().positive(),
  xp: z.number().int().nonnegative(),
  money: z.number().int(),
  creditsApplied: z.number().int().nonnegative(),
  pendingCredits: z.array(pendingCreditSchema),
  protectedUntil: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  clockOrigin: z.number().int().nonnegative(),
  syncSeq: z.number().int().nonnegative(),
  terrainFileId: z.string().min(1),
  terrainCacheKey: z.string().min(1),
  terrainVersion: z.number().int().positive(),
  slotX: z.number().int().min(0).max(3),
  slotY: z.number().int().min(0).max(3),
  saveFile: z.string().min(1).optional(),
  saveSeq: z.number().int().nonnegative().optional(),
  saveHash: sha256HexSchema.optional(),
  saveMoney: z.number().int().optional(),
  adjustPending: z.number().int().optional(),
  needsBaselineRebuild: z.boolean().optional(),
  xpTotal: z.number().int().nonnegative().optional(),
  taxByClass: taxRateByClassSchema.optional(),
  bankruptSince: z.number().int().nonnegative().nullable().optional(),
  bankruptDeadline: z.number().int().nonnegative().nullable().optional(),
  bankruptOnlineLeftSec: z.number().int().nonnegative().nullable().optional(),
  mailVersion: z.number().int().nonnegative().optional(),
  portsVersion: z.number().int().nonnegative().optional(),
  runningPort: runningPortRefSchema.nullable().optional(),
  nameChangedAt: nonNegIntSchema.nullable().optional(),
  visitFile: z.string().min(1).max(MAX_VISIT_FILE_LENGTH).optional(),
  population: nonNegIntSchema.optional(),
});
export type ActiveCityBootstrap = z.infer<typeof activeCityBootstrapSchema>;

export const endedCitySummarySchema = z.object({
  cityId: z.string().min(1),
  name: z.string().min(1),
  endReason: z.string().min(1),
  endedAt: z.number().int().nonnegative(),
  level: z.number().int().min(1).max(10).optional(),
  population: nonNegIntSchema.optional(),
  regionName: z.string().min(1).optional(),
  climate: climateSchema.optional(),
  visitFile: z.string().min(1).max(MAX_VISIT_FILE_LENGTH).optional(),
  terrainFileId: z.string().min(1).optional(),
  terrainCacheKey: z.string().min(1).optional(),
  terrainVersion: z.number().int().positive().optional(),
});
export type EndedCitySummary = z.infer<typeof endedCitySummarySchema>;

export const enterStateSchema = z.enum(['new', 'active_city', 'city_ended', 'account_restricted']);
export type EnterState = z.infer<typeof enterStateSchema>;

export const pingRequestSchema = requestEnvelopeSchema.extend({ action: z.literal('ping') });
export type PingRequest = z.infer<typeof pingRequestSchema>;
export const pingResultSchema = z.object({ serverTime: z.number() });
export type PingResult = z.infer<typeof pingResultSchema>;

/** 玩家登录并进入游戏的请求与返回结构，玩家身份由服务端从调用上下文解析。 */
export const enterRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('enter'),
  configVersion: z.number().int().positive().optional(),
});
export type EnterRequest = z.infer<typeof enterRequestSchema>;
/** `offlineClaim` 是最近一张还没收下的离线记录，没有就不带。 */
export const enterResultSchema = z.object({
  playerId: z.string().min(1),
  serverTime: z.number(),
  configVersion: z.number().int().positive(),
  requiredPrivacyVersion: z.number().int().positive(),
  privacyVersion: z.number().int().nonnegative(),
  avatarId: z.number().int().min(1).max(12),
  nickname: z.string().nullable(),
  newPlayerPaused: z.boolean(),
  state: enterStateSchema,
  sessionId: z.string().min(1).optional(),
  city: activeCityBootstrapSchema.optional(),
  offlineClaim: offlineClaimSummarySchema.optional(),
  endedCity: endedCitySummarySchema.optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  maintenance: maintenanceStatusSchema.optional(),
  adRuntime: adRuntimeSchema.optional(),
  playerNameStatus: nameStatusSchema.optional(),
  playerCityCount: nonNegIntSchema.optional(),
});
export type EnterResult = z.infer<typeof enterResultSchema>;

/** 记录玩家同意当前版本隐私保护指引与用户协议。 */
export const privacyAgreeRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('privacy.agree'),
  version: z.number().int().positive(),
});
export type PrivacyAgreeRequest = z.infer<typeof privacyAgreeRequestSchema>;
export const privacyAgreeResultSchema = z.object({
  privacyVersion: z.number().int().positive(),
  agreedAt: z.number().int().nonnegative(),
  serverTime: z.number(),
});
export type PrivacyAgreeResult = z.infer<typeof privacyAgreeResultSchema>;

/** 提交城市名并开新城。 */
export const cityCreateRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.create'),
  slotId: requestIdSchema,
  name: z.string().max(MAX_REQUEST_STRING_LENGTH),
});
export type CityCreateRequest = z.infer<typeof cityCreateRequestSchema>;
export const cityCreateResultSchema = z.object({
  serverTime: z.number(),
  sessionId: z.string().min(1),
  alreadyCreated: z.boolean(),
  usedDefaultName: z.boolean(),
  city: activeCityBootstrapSchema,
});
export type CityCreateResult = z.infer<typeof cityCreateResultSchema>;

/** 切后台返回重校会话，或在另一台设备接管当前城市会话。 */
export const sessionResumeRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('session.resume'),
  cityId: requestIdSchema,
  sessionId: requestIdSchema.optional(),
  forceTakeover: z.boolean(),
});
export type SessionResumeRequest = z.infer<typeof sessionResumeRequestSchema>;
/** `offlineClaim` 是最近一张还没收下的离线记录，没有就不带。 */
export const sessionResumeResultSchema = z.object({
  serverTime: z.number(),
  sessionId: z.string().min(1),
  city: activeCityBootstrapSchema.optional(),
  offlineClaim: offlineClaimSummarySchema.optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  maintenance: maintenanceStatusSchema.optional(),
  adRuntime: adRuntimeSchema.optional(),
  playerNameStatus: nameStatusSchema.optional(),
  playerCityCount: nonNegIntSchema.optional(),
});
export type SessionResumeResult = z.infer<typeof sessionResumeResultSchema>;

export const gameRequestSchema = z.discriminatedUnion('action', [
  pingRequestSchema,
  enterRequestSchema,
  privacyAgreeRequestSchema,
  slotPreviewRequestSchema,
  slotSelectRequestSchema,
  cityCreateRequestSchema,
  sessionResumeRequestSchema,
  citySyncRequestSchema,
  creditListRequestSchema,
  cityNeighborsRequestSchema,
  levelUpRequestSchema,
  mailListRequestSchema,
  mailMarkReadRequestSchema,
  mailClaimRewardRequestSchema,
  borderListRequestSchema,
  borderCheckEdgeRequestSchema,
  notifySubscribeRequestSchema,
  offlineCollectRequestSchema,
  adBeginRequestSchema,
  adCompleteRequestSchema,
  adFreeClaimRequestSchema,
  adStatusRequestSchema,
  cityListRequestSchema,
  cityRenameRequestSchema,
  cityDeleteHistoryRequestSchema,
  cityRegisterVisitRequestSchema,
  accountUpdateProfileRequestSchema,
  accountDeleteRequestSchema,
]);
export type GameRequest = z.infer<typeof gameRequestSchema>;

export const gameResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown(), requestId: z.string() }),
  z.object({
    ok: z.literal(false),
    code: errorCodeSchema,
    requestId: z.string(),
    maintenanceUntil: z.string().max(32).optional(),
  }),
]);
export type GameResponse = z.infer<typeof gameResponseSchema>;
