import { z } from 'zod';

// 微信禁止动态生成代码，zod 默认用 new Function 加速校验，在小游戏里会直接报错。
z.config({ jitless: true });

/** 请求体中标识与城市名等字符串字段的统一最大长度上限。 */
export const MAX_REQUEST_STRING_LENGTH = 128;

export const requestIdSchema = z.string().min(1).max(MAX_REQUEST_STRING_LENGTH);

/** 纯 TS SHA-256 输出的 64 位小写十六进制哈希串。 */
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** 每个请求都有的部分。先检查它，过旧的客户端才能收到更新提示，而不是格式错误。 */
export const requestEnvelopeSchema = z.object({
  protocolVersion: z.number().int().nonnegative(),
});

export const edgeDirectionSchema = z.enum(['N', 'E', 'S', 'W']);
export type EdgeDirection = z.infer<typeof edgeDirectionSchema>;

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
  cityId: z.string().min(1).optional(),
  seq: z.number().int().positive(),
  source: creditSourceSchema,
  sourceId: z.string().min(1),
  amount: z.number().int(),
  gameDate: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type PendingCredit = z.infer<typeof pendingCreditSchema>;

/** 运营维护开关状态，用于客户端展示顶部维护条与预计结束时间（HH:MM）。 */
export const maintenanceStatusSchema = z.object({
  active: z.boolean(),
  until: z.string().max(32).optional(),
});
export type MaintenanceStatus = z.infer<typeof maintenanceStatusSchema>;
