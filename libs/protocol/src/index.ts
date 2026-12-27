import { z } from 'zod';
import {
  creditSourceSchema,
  edgeDirectionSchema,
  legacyStubKindSchema,
  maintenanceStatusSchema,
  MAX_REQUEST_STRING_LENGTH,
  pendingCreditSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  sha256HexSchema,
  type CreditSource,
  type EdgeDirection,
  type LegacyStubKind,
  type MaintenanceStatus,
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
import { cityNeighborsRequestSchema } from './neighbors';
import { notifySubscribeRequestSchema } from './notify';
import { citySyncRequestSchema, creditListRequestSchema, taxRateByClassSchema } from './sync';

export {
  creditSourceSchema,
  edgeDirectionSchema,
  legacyStubKindSchema,
  maintenanceStatusSchema,
  pendingCreditSchema,
  requestEnvelopeSchema,
  sha256HexSchema,
  type CreditSource,
  type EdgeDirection,
  type LegacyStubKind,
  type MaintenanceStatus,
  type PendingCredit,
};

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
  countGraphemes,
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
  adGrantPurposeSchema,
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
  type AdGrantPurpose,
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
export const PROTOCOL_VERSION = 11;
export const MIN_PROTOCOL_VERSION = 10;

/** 判断请求协议版本是否位于服务端兼容窗口 [MIN_PROTOCOL_VERSION, PROTOCOL_VERSION] 内。 */
export function isSupportedProtocolVersion(version: number): boolean {
  return (
    Number.isInteger(version) && version >= MIN_PROTOCOL_VERSION && version <= PROTOCOL_VERSION
  );
}

/** 当前生效的隐私保护指引版本，条款更新时递增。 */
export const REQUIRED_PRIVACY_VERSION = 1;

export const errorCodeSchema = z.enum([
  'BAD_REQUEST',
  'CLIENT_OUTDATED',
  'CONFIG_OUTDATED',
  'UNAUTHORIZED',
  'SESSION_EXPIRED',
  'CITY_ENDED',
  'SYNC_CONFLICT',
  'NAME_REJECTED',
  'SLOT_TAKEN',
  'WORLD_PREPARING',
  'NEW_PLAYER_PAUSED',
  'ACCOUNT_RESTRICTED',
  'NOT_FOUND',
  'RATE_LIMITED',
  'INTERNAL',
  'MAINTENANCE',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** 客户端只对这些错误自动重试，其余错误重试也不会成功。 */
export const RETRYABLE_ERRORS: readonly ErrorCode[] = [
  'INTERNAL',
  'SYNC_CONFLICT',
  'WORLD_PREPARING',
  'RATE_LIMITED',
  'MAINTENANCE',
];

export const climateSchema = z.enum(['cold', 'temperate', 'hot']);
export type Climate = z.infer<typeof climateSchema>;

export const nameStatusSchema = z.enum(['pending', 'approved', 'default']);
export type NameStatus = z.infer<typeof nameStatusSchema>;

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
});
export type ActiveCityBootstrap = z.infer<typeof activeCityBootstrapSchema>;

export const endedCitySummarySchema = z.object({
  cityId: z.string().min(1),
  name: z.string().min(1),
  endReason: z.string().min(1),
  endedAt: z.number().int().nonnegative(),
});
export type EndedCitySummary = z.infer<typeof endedCitySummarySchema>;

export const enterStateSchema = z.enum(['new', 'active_city', 'city_ended', 'account_restricted']);
export type EnterState = z.infer<typeof enterStateSchema>;

export const slotFlagsSchema = z.object({
  coastal: z.boolean(),
  gateway: z.boolean(),
  confluence: z.boolean(),
  inland: z.boolean(),
});
export type SlotFlags = z.infer<typeof slotFlagsSchema>;

/** 位置边界上由前任或相邻城市留下的高速/铁路线头。 */
export const legacyStubSchema = z.object({
  edge: edgeDirectionSchema,
  cell: z.number().int().min(0).max(255),
  kind: legacyStubKindSchema,
  neighborAvatarId: z.number().int().min(1).max(12),
  neighborName: z.string().min(1),
});
export type LegacyStub = z.infer<typeof legacyStubSchema>;

/** 单个开局预览位置的完整元数据与留位信息。 */
export const slotPreviewItemSchema = z.object({
  offerId: z.string().min(1),
  slotId: z.string().min(1),
  regionId: z.string().min(1),
  regionName: z.string().min(1),
  countryId: z.string().min(1),
  countryName: z.string().min(1),
  slotX: z.number().int().min(0).max(3),
  slotY: z.number().int().min(0).max(3),
  climate: climateSchema,
  flags: slotFlagsSchema,
  hasMountain: z.boolean(),
  hasForest: z.boolean(),
  hasNavigableRiver: z.boolean(),
  terrainScore: z.number().int().nonnegative(),
  terrainFileId: z.string().min(1),
  terrainCacheKey: z.string().min(1),
  terrainVersion: z.number().int().positive(),
  heldUntil: z.number().int().nonnegative(),
  legacyStubs: z.array(legacyStubSchema),
});
export type SlotPreviewItem = z.infer<typeof slotPreviewItemSchema>;

/** A1b 底部“最近看过”留位卡片摘要。 */
export const recentOfferSummarySchema = z.object({
  offerId: z.string().min(1),
  slotId: z.string().min(1),
  regionName: z.string().min(1),
  slotX: z.number().int().min(0).max(3),
  slotY: z.number().int().min(0).max(3),
  climate: climateSchema,
  flags: slotFlagsSchema,
  heldUntil: z.number().int().nonnegative(),
});
export type RecentOfferSummary = z.infer<typeof recentOfferSummarySchema>;

export const regionMiniCellStatusSchema = z.enum(['empty', 'occupied', 'held', 'current']);
export type RegionMiniCellStatus = z.infer<typeof regionMiniCellStatusSchema>;

export const regionMiniCellSchema = z.object({
  slotId: z.string().min(1),
  x: z.number().int().min(0).max(3),
  y: z.number().int().min(0).max(3),
  status: regionMiniCellStatusSchema,
  coastal: z.boolean(),
  gateway: z.boolean(),
  hasRiver: z.boolean(),
  riverEdges: z.array(edgeDirectionSchema),
});
export type RegionMiniCell = z.infer<typeof regionMiniCellSchema>;

/** 本地区 4×4 缩略图数据，标示占用态、河网简线与当前位置。 */
export const regionMiniMapSchema = z.object({
  regionId: z.string().min(1),
  regionName: z.string().min(1),
  countryName: z.string().min(1),
  climate: climateSchema,
  currentX: z.number().int().min(0).max(3),
  currentY: z.number().int().min(0).max(3),
  cells: z.array(regionMiniCellSchema).length(16),
});
export type RegionMiniMap = z.infer<typeof regionMiniMapSchema>;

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
  endedCity: endedCitySummarySchema.optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  maintenance: maintenanceStatusSchema.optional(),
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

/** 获取或分配开局位置预览与 30 分钟留位。 */
export const slotPreviewRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('slot.preview'),
});
export type SlotPreviewRequest = z.infer<typeof slotPreviewRequestSchema>;
export const slotPreviewResultSchema = z.object({
  serverTime: z.number(),
  previousSlotTaken: z.boolean(),
  previousCityName: z.string().nullable(),
  current: slotPreviewItemSchema,
  recentOffers: z.array(recentOfferSummarySchema).max(3),
  regionMini: regionMiniMapSchema,
});
export type SlotPreviewResult = z.infer<typeof slotPreviewResultSchema>;

/** 免费切回最近看过的有效留位，响应复用 slot.preview 结构。 */
export const slotSelectRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('slot.select'),
  slotId: requestIdSchema,
});
export type SlotSelectRequest = z.infer<typeof slotSelectRequestSchema>;
export const slotSelectResultSchema = slotPreviewResultSchema;
export type SlotSelectResult = SlotPreviewResult;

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
export const sessionResumeResultSchema = z.object({
  serverTime: z.number(),
  sessionId: z.string().min(1),
  city: activeCityBootstrapSchema.optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  maintenance: maintenanceStatusSchema.optional(),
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
