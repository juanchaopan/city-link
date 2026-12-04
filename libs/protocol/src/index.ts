import { z } from 'zod';

// 微信禁止动态生成代码，zod 默认用 new Function 加速校验，在小游戏里会直接报错。
z.config({ jitless: true });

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

/** 当前协议版本。服务端兼容当前和上一版，更旧的客户端要提示更新。 */
export const PROTOCOL_VERSION = 3;
export const MIN_PROTOCOL_VERSION = 2;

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
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** 客户端只对这些错误自动重试，其余错误重试也不会成功。 */
export const RETRYABLE_ERRORS: readonly ErrorCode[] = [
  'INTERNAL',
  'SYNC_CONFLICT',
  'WORLD_PREPARING',
  'RATE_LIMITED',
];

export const climateSchema = z.enum(['cold', 'temperate', 'hot']);
export type Climate = z.infer<typeof climateSchema>;

export const edgeDirectionSchema = z.enum(['N', 'E', 'S', 'W']);
export type EdgeDirection = z.infer<typeof edgeDirectionSchema>;

export const nameStatusSchema = z.enum(['pending', 'approved', 'default']);
export type NameStatus = z.infer<typeof nameStatusSchema>;

export const legacyStubKindSchema = z.enum(['highway', 'rail']);
export type LegacyStubKind = z.infer<typeof legacyStubKindSchema>;

export const creditSourceSchema = z.enum([
  'opening',
  'toll',
  'ad_money',
  'free_grant',
  'level_reward',
  'level_reward_double',
  'offline',
  'offline_double',
  'offline_extend',
]);
export type CreditSource = z.infer<typeof creditSourceSchema>;

/** 尚未计入本地资金的入账记录，新建城包含 seq=1 的开局资金。 */
export const pendingCreditSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().positive(),
  source: creditSourceSchema,
  sourceId: z.string().min(1),
  amount: z.number().int(),
  gameDate: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type PendingCredit = z.infer<typeof pendingCreditSchema>;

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

/** 每个请求都有的部分。先检查它，过旧的客户端才能收到更新提示，而不是格式错误。 */
export const requestEnvelopeSchema = z.object({
  protocolVersion: z.number().int().nonnegative(),
});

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

/** 请求体中标识与城市名等字符串字段的统一最大长度上限。 */
const MAX_REQUEST_STRING_LENGTH = 128;

const requestIdSchema = z.string().min(1).max(MAX_REQUEST_STRING_LENGTH);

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
]);
export type GameRequest = z.infer<typeof gameRequestSchema>;

export const gameResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown(), requestId: z.string() }),
  z.object({ ok: z.literal(false), code: errorCodeSchema, requestId: z.string() }),
]);
export type GameResponse = z.infer<typeof gameResponseSchema>;
