import { z } from 'zod';
import { pendingCreditSchema, requestEnvelopeSchema, requestIdSchema } from './base';

/** 单次 mail.list 最多返回的站内信条数。 */
export const MAX_MAIL_LIST_LIMIT = 100;

/** 单次 mail.markRead 最多标记的站内信数量。 */
export const MAX_MAIL_MARK_READ_IDS = 50;

/** 单封站内信附加数据最多包含的键数量，防止过大负载。 */
export const MAX_MAIL_PAYLOAD_KEYS = 32;

/** 站内信附加数据键名的最大长度。 */
export const MAX_MAIL_PAYLOAD_KEY_LENGTH = 64;

/** 站内信附加数据单个字符串值的最大长度（容纳系统公告正文并防超大包）。 */
export const MAX_MAIL_PAYLOAD_STRING_LENGTH = 2_000;

const nonNegIntSchema = z.number().int().nonnegative();
const cityLevelSchema = z.number().int().min(1).max(10);

/** 站内信两栏分类：待处理（pending）与通知（notice）。 */
export const mailCategorySchema = z.enum(['pending', 'notice']);
export type MailCategory = z.infer<typeof mailCategorySchema>;

/** 服务端站内信类型：前 3 种归属待处理，后 7 种归属通知。 */
export const mailKindSchema = z.enum([
  'level_reward',
  'border_stub',
  'friend_request',
  'neighbor_connected',
  'neighbor_removed',
  'neighbor_ended',
  'neighbor_moved_in',
  'legacy_stub_started',
  'protection_ending',
  'announcement',
]);
export type MailKind = z.infer<typeof mailKindSchema>;

const PENDING_MAIL_KINDS: ReadonlySet<MailKind> = new Set([
  'level_reward',
  'border_stub',
  'friend_request',
]);

/** 站内信附加数据的标量取值，禁止嵌套大对象或非有限数值。 */
export const mailPayloadValueSchema = z.union([
  z.string().max(MAX_MAIL_PAYLOAD_STRING_LENGTH),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type MailPayloadValue = z.infer<typeof mailPayloadValueSchema>;

/** 站内信受限附加数据字典，约束键数、键长与值长度。 */
export const mailPayloadSchema = z
  .record(z.string().min(1).max(MAX_MAIL_PAYLOAD_KEY_LENGTH), mailPayloadValueSchema)
  .refine((payload) => Object.keys(payload).length <= MAX_MAIL_PAYLOAD_KEYS, {
    error: '站内信附加数据字段数不能超过上限',
  });
export type MailPayload = z.infer<typeof mailPayloadSchema>;

/** 单封服务端站内信记录；升级奖励信附带 rewardClaimed 标明领取状态。 */
export const mailItemSchema = z
  .object({
    id: requestIdSchema,
    category: mailCategorySchema,
    kind: mailKindSchema,
    payload: mailPayloadSchema,
    createdAt: nonNegIntSchema,
    readAt: nonNegIntSchema.nullable(),
    resolvedAt: nonNegIntSchema.nullable(),
    expiresAt: nonNegIntSchema.nullable(),
    rewardClaimed: z.boolean().optional(),
  })
  .refine(
    (item) => {
      const isPendingKind = PENDING_MAIL_KINDS.has(item.kind);
      return item.category === 'pending' ? isPendingKind : !isPendingKind;
    },
    { error: '站内信分类与类型不匹配' },
  );
export type MailItem = z.infer<typeof mailItemSchema>;

/** 联网确认升级请求。 */
export const levelUpRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('level.up'),
  cityId: requestIdSchema,
  sessionId: requestIdSchema,
});
export type LevelUpRequest = z.infer<typeof levelUpRequestSchema>;

/** 联网确认升级响应，含是否发放一次性升级奖励与站内信版本号。 */
export const levelUpResultSchema = z
  .object({
    serverTime: nonNegIntSchema,
    level: cityLevelSchema,
    xp: nonNegIntSchema,
    xpTotal: nonNegIntSchema,
    rewardGranted: z.boolean(),
    rewardMoney: nonNegIntSchema,
    rewardMailId: requestIdSchema.nullable(),
    mailVersion: nonNegIntSchema,
  })
  .refine(
    (res) =>
      res.rewardGranted
        ? res.rewardMailId !== null
        : res.rewardMoney === 0 && res.rewardMailId === null,
    { error: '升级奖励发放标志与奖励金额、站内信编号不一致' },
  );
export type LevelUpResult = z.infer<typeof levelUpResultSchema>;

/** 拉取玩家服务端站内信列表请求。 */
export const mailListRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('mail.list'),
  category: mailCategorySchema.optional(),
  limit: z.number().int().min(1).max(MAX_MAIL_LIST_LIMIT).optional(),
});
export type MailListRequest = z.infer<typeof mailListRequestSchema>;

/** 拉取玩家服务端站内信列表响应。 */
export const mailListResultSchema = z.object({
  serverTime: nonNegIntSchema,
  items: z.array(mailItemSchema).max(MAX_MAIL_LIST_LIMIT),
  pendingCount: nonNegIntSchema,
  unreadNoticeCount: nonNegIntSchema,
  mailVersion: nonNegIntSchema,
});
export type MailListResult = z.infer<typeof mailListResultSchema>;

/** 批量标记站内信已读请求。 */
export const mailMarkReadRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('mail.markRead'),
  mailIds: z.array(requestIdSchema).min(1).max(MAX_MAIL_MARK_READ_IDS),
});
export type MailMarkReadRequest = z.infer<typeof mailMarkReadRequestSchema>;

/** 批量标记站内信已读响应。 */
export const mailMarkReadResultSchema = z.object({
  serverTime: nonNegIntSchema,
  updatedIds: z.array(requestIdSchema).max(MAX_MAIL_MARK_READ_IDS),
  mailVersion: nonNegIntSchema,
});
export type MailMarkReadResult = z.infer<typeof mailMarkReadResultSchema>;

/** 领取升级奖励站内信请求。 */
export const mailClaimRewardRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('mail.claimReward'),
  mailId: requestIdSchema,
});
export type MailClaimRewardRequest = z.infer<typeof mailClaimRewardRequestSchema>;

/** 领取升级奖励站内信响应（支持幂等重放）。 */
export const mailClaimRewardResultSchema = z.object({
  serverTime: nonNegIntSchema,
  alreadyClaimed: z.boolean(),
  credit: pendingCreditSchema,
  mail: mailItemSchema,
  mailVersion: nonNegIntSchema,
});
export type MailClaimRewardResult = z.infer<typeof mailClaimRewardResultSchema>;
