import { z } from 'zod';
import {
  climateSchema,
  MAX_REQUEST_STRING_LENGTH,
  MAX_VISIT_FILE_LENGTH,
  nameStatusSchema,
  nonNegIntSchema,
  requestEnvelopeSchema,
  requestIdSchema,
} from './base';

/** 城市结束的四种标准原因。 */
export const cityEndReasonSchema = z.enum([
  'inactive',
  'border_deadline',
  'bankrupt',
  'player_ended',
]);
export type CityEndReason = z.infer<typeof cityEndReasonSchema>;

const visitFileSchema = z.string().min(1).max(MAX_VISIT_FILE_LENGTH);
const avatarIdSchema = z.number().int().min(1).max(12);
const cityLevelSchema = z.number().int().min(1).max(10);

/** “我的城市”中在用城市的摘要信息。 */
export const myCitySummarySchema = z.object({
  cityId: z.string().min(1),
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  nameChangedAt: nonNegIntSchema.nullable(),
  level: cityLevelSchema,
  population: nonNegIntSchema,
  regionName: z.string().min(1),
  climate: climateSchema,
  visitFile: visitFileSchema.optional(),
  terrainFileId: z.string().min(1),
  terrainCacheKey: z.string().min(1),
  terrainVersion: z.number().int().positive(),
});
export type MyCitySummary = z.infer<typeof myCitySummarySchema>;

/** “我的城市”中历史城市的摘要信息（含结束时间与结束原因）。 */
export const historyCitySummarySchema = myCitySummarySchema.extend({
  endedAt: nonNegIntSchema,
  endReason: cityEndReasonSchema,
});
export type HistoryCitySummary = z.infer<typeof historyCitySummarySchema>;

/** 拉取玩家在用城市与全部历史城市列表。 */
export const cityListRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.list'),
});
export type CityListRequest = z.infer<typeof cityListRequestSchema>;

export const cityListResultSchema = z.object({
  serverTime: nonNegIntSchema,
  activeCity: myCitySummarySchema.nullable(),
  historyCities: z.array(historyCitySummarySchema),
});
export type CityListResult = z.infer<typeof cityListResultSchema>;

/** 城市改名请求（支持首次免费、满 30 天免费、违规强制免费与 30 天内付费改名）。 */
export const cityRenameRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.rename'),
  cityId: requestIdSchema,
  name: z.string().min(1).max(MAX_REQUEST_STRING_LENGTH),
});
export type CityRenameRequest = z.infer<typeof cityRenameRequestSchema>;

export const cityRenameResultSchema = z.object({
  serverTime: nonNegIntSchema,
  cityId: z.string().min(1),
  name: z.string().min(1),
  nameStatus: nameStatusSchema,
  nameChangedAt: nonNegIntSchema.nullable(),
  feeCharged: nonNegIntSchema,
  money: z.number().int(),
});
export type CityRenameResult = z.infer<typeof cityRenameResultSchema>;

/** 永久删除一座历史城市及其参观快照。 */
export const cityDeleteHistoryRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.deleteHistory'),
  cityId: requestIdSchema,
});
export type CityDeleteHistoryRequest = z.infer<typeof cityDeleteHistoryRequestSchema>;

export const cityDeleteHistoryResultSchema = z.object({
  serverTime: nonNegIntSchema,
  cityId: z.string().min(1),
  deleted: z.literal(true),
});
export type CityDeleteHistoryResult = z.infer<typeof cityDeleteHistoryResultSchema>;

/** 登记客户端已上传的 CTVS v1 参观快照文件路径与序号。 */
export const cityRegisterVisitRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.registerVisit'),
  cityId: requestIdSchema,
  visitFile: visitFileSchema,
  syncSeq: nonNegIntSchema,
});
export type CityRegisterVisitRequest = z.infer<typeof cityRegisterVisitRequestSchema>;

export const cityRegisterVisitResultSchema = z.object({
  serverTime: nonNegIntSchema,
  cityId: z.string().min(1),
  visitFile: visitFileSchema,
  updated: z.boolean(),
});
export type CityRegisterVisitResult = z.infer<typeof cityRegisterVisitResultSchema>;

/** 修改玩家昵称或系统动物头像（至少提供其中一项）。 */
export const accountUpdateProfileRequestSchema = requestEnvelopeSchema
  .extend({
    action: z.literal('account.updateProfile'),
    nickname: z.string().min(1).max(MAX_REQUEST_STRING_LENGTH).optional(),
    avatarId: avatarIdSchema.optional(),
  })
  .refine((req) => req.nickname !== undefined || req.avatarId !== undefined, {
    error: '至少需要提供昵称或头像之一',
  });
export type AccountUpdateProfileRequest = z.infer<typeof accountUpdateProfileRequestSchema>;

export const accountUpdateProfileResultSchema = z.object({
  serverTime: nonNegIntSchema,
  nickname: z.string().nullable(),
  nameStatus: nameStatusSchema,
  avatarId: avatarIdSchema,
});
export type AccountUpdateProfileResult = z.infer<typeof accountUpdateProfileResultSchema>;

/** 确认立即注销账号（无撤回期）。 */
export const accountDeleteRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('account.delete'),
  confirm: z.literal(true),
});
export type AccountDeleteRequest = z.infer<typeof accountDeleteRequestSchema>;

export const accountDeleteResultSchema = z.object({
  serverTime: nonNegIntSchema,
  deleted: z.literal(true),
});
export type AccountDeleteResult = z.infer<typeof accountDeleteResultSchema>;

/** 标记玩家已完成首次“去接上”一步引导（按账号持久化，跨设备与开新城不重复）。 */
export const accountCompleteConnectGuideRequestSchema = requestEnvelopeSchema
  .extend({
    action: z.literal('account.completeConnectGuide'),
  })
  .strict();
export type AccountCompleteConnectGuideRequest = z.infer<
  typeof accountCompleteConnectGuideRequestSchema
>;

export const accountCompleteConnectGuideResultSchema = z.object({
  serverTime: z.number(),
  guideConnectDone: z.literal(true),
});
export type AccountCompleteConnectGuideResult = z.infer<
  typeof accountCompleteConnectGuideResultSchema
>;
