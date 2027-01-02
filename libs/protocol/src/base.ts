import { z } from 'zod';

// 微信禁止动态生成代码，zod 默认用 new Function 加速校验，在小游戏里会直接报错。
z.config({ jitless: true });

/** 当前协议版本。服务端兼容当前和上一版，更旧的客户端要提示更新。 */
export const PROTOCOL_VERSION = 17;
export const MIN_PROTOCOL_VERSION = 16;

/** 判断请求协议版本是否位于服务端兼容窗口 [MIN_PROTOCOL_VERSION, PROTOCOL_VERSION] 内。 */
export function isSupportedProtocolVersion(version: number): boolean {
  return (
    Number.isInteger(version) && version >= MIN_PROTOCOL_VERSION && version <= PROTOCOL_VERSION
  );
}

/** 请求体中标识与城市名等字符串字段的统一最大长度上限。 */
export const MAX_REQUEST_STRING_LENGTH = 128;

/** 字典键与短枚举文本的统一最大长度上限。 */
export const MAX_SHORT_TEXT_LENGTH = 64;

/** 参观快照与存档云存储文件路径最大长度上限。 */
export const MAX_VISIT_FILE_LENGTH = 256;

export const nameStatusSchema = z.enum(['pending', 'approved', 'default', 'violated']);
export type NameStatus = z.infer<typeof nameStatusSchema>;

export const requestIdSchema = z.string().min(1).max(MAX_REQUEST_STRING_LENGTH);

export const nonNegIntSchema = z.number().int().nonnegative();

export const shortTextSchema = z.string().min(1).max(MAX_SHORT_TEXT_LENGTH);

/** 纯 TS SHA-256 输出的 64 位小写十六进制哈希串。 */
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** 每个请求都有的部分。先检查它，过旧的客户端才能收到更新提示，而不是格式错误。 */
export const requestEnvelopeSchema = z.object({
  protocolVersion: nonNegIntSchema,
});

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
  'AD_DISABLED',
  'AD_LIMIT_REACHED',
  'AD_GRANT_NOT_FOUND',
  'AD_ALREADY_CONSUMED',
  'NO_ALTERNATIVE_SLOT',
  'HOLD_LIMIT_REACHED',
  'SLOT_UNAVAILABLE',
  'NO_ADJACENT_FREE_SLOT',
  'FRIEND_REQUEST_COOLDOWN',
  'FORBIDDEN',
  'INVITE_DISABLED',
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

export const edgeDirectionSchema = z.enum(['N', 'E', 'S', 'W']);
export type EdgeDirection = z.infer<typeof edgeDirectionSchema>;

export const legacyStubKindSchema = z.enum(['highway', 'rail']);
export type LegacyStubKind = z.infer<typeof legacyStubKindSchema>;

/** 玩家之间的好友关系状态，供邻居摘要、地区地图气泡与参观界面统一使用。 */
export const friendRelationStatusSchema = z.enum([
  'none',
  'pending_sent',
  'pending_received',
  'accepted',
  'cooldown',
]);
export type FriendRelationStatus = z.infer<typeof friendRelationStatusSchema>;

/** 好友申请拒绝后 7 天冷却剩余天数（向上取整，最少 1 天）。 */
export const cooldownDaysLeftSchema = z.number().int().positive();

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
  cityId: z.string().min(1).optional(),
  seq: z.number().int().positive(),
  source: creditSourceSchema,
  sourceId: z.string().min(1),
  amount: z.number().int(),
  gameDate: nonNegIntSchema,
  createdAt: nonNegIntSchema,
});
export type PendingCredit = z.infer<typeof pendingCreditSchema>;

/** 运营维护开关状态，用于客户端展示顶部维护条与预计结束时间（HH:MM）。 */
export const maintenanceStatusSchema = z.object({
  active: z.boolean(),
  until: z.string().max(32).optional(),
});
export type MaintenanceStatus = z.infer<typeof maintenanceStatusSchema>;

/** 全部七种激励视频用途。 */
export const adGrantPurposeSchema = z.enum([
  'reroll_slot',
  'video_money',
  'speed_up_construction',
  'double_offline',
  'extend_offline',
  'double_level_reward',
  'end_city',
]);
export type AdGrantPurpose = z.infer<typeof adGrantPurposeSchema>;

/** 激励视频服务端确认模式：fallback（退路按天限次）或 ssv（微信服务端回调）。 */
export const adModeSchema = z.enum(['fallback', 'ssv']);
export type AdMode = z.infer<typeof adModeSchema>;

/** 服务端随入口、同步与选址下发的激励视频运行时配置与当日配额。 */
export const adRuntimeSchema = z.object({
  adMode: adModeSchema,
  freeGrantEnabled: z.boolean(),
  freeGrantRemaining: z.record(shortTextSchema, nonNegIntSchema),
  freeGrantLimits: z.record(shortTextSchema, nonNegIntSchema),
  videoMoneyAmount: nonNegIntSchema.optional(),
  disabledPurposes: z.array(adGrantPurposeSchema),
});
export type AdRuntime = z.infer<typeof adRuntimeSchema>;
