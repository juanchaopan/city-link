import { z } from 'zod';
import {
  adGrantPurposeSchema,
  adModeSchema,
  adRuntimeSchema,
  MAX_REQUEST_STRING_LENGTH,
  nonNegIntSchema,
  pendingCreditSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  shortTextSchema,
  type AdGrantPurpose,
  type AdMode,
  type AdRuntime,
} from './base';
import { mailItemSchema } from './level-mail';
import { slotPreviewResultSchema } from './slot';

export {
  adGrantPurposeSchema,
  adModeSchema,
  adRuntimeSchema,
  type AdGrantPurpose,
  type AdMode,
  type AdRuntime,
};

const adTargetResultSchema = z.string().max(MAX_REQUEST_STRING_LENGTH);

/** `ad.complete` 响应状态：退路模式下立即执行或 SSV 模式下尚未收到回调。 */
export const adCompleteStatusSchema = z.enum(['executed', 'pending']);
export type AdCompleteStatus = z.infer<typeof adCompleteStatusSchema>;

/** `ad.status` 响应状态：待确认、已执行或已过期/作废。 */
export const adGrantStatusSchema = z.enum(['pending', 'executed', 'expired']);
export type AdGrantStatus = z.infer<typeof adGrantStatusSchema>;

const adExecutionResultBaseSchema = z.object({
  serverTime: nonNegIntSchema,
  purpose: adGrantPurposeSchema,
  targetId: adTargetResultSchema,
  credit: pendingCreditSchema.optional(),
  extraCredit: pendingCreditSchema.optional(),
  speedupSec: z.number().int().positive().optional(),
  slotPreview: slotPreviewResultSchema.optional(),
  mail: mailItemSchema.optional(),
  mailVersion: nonNegIntSchema.optional(),
  offlineDoubled: z.boolean().optional(),
  offlineExtended: z.boolean().optional(),
  cityEndEnqueued: z.boolean().optional(),
  adRuntime: adRuntimeSchema,
});

/** 发起一次激励视频播放并创建 pending 态 `ad_grant` 记录。 */
export const adBeginRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('ad.begin'),
  purpose: adGrantPurposeSchema,
  cityId: requestIdSchema.optional(),
  targetId: requestIdSchema.optional(),
});
export type AdBeginRequest = z.infer<typeof adBeginRequestSchema>;

/** `ad.begin` 响应：返回待确认凭据、当前确认模式、视频资金预览额与当日剩余次数。 */
export const adBeginResultSchema = z.object({
  serverTime: nonNegIntSchema,
  adGrantId: requestIdSchema,
  purpose: adGrantPurposeSchema,
  targetId: adTargetResultSchema,
  adMode: adModeSchema,
  videoMoneyAmount: nonNegIntSchema.optional(),
  freeGrantRemaining: z.record(shortTextSchema, nonNegIntSchema),
});
export type AdBeginResult = z.infer<typeof adBeginResultSchema>;

/** 玩家看完激励视频后的完成上报（fallback 下按天限次执行，ssv 下仅查已回调结果）。 */
export const adCompleteRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('ad.complete'),
  adGrantId: requestIdSchema,
});
export type AdCompleteRequest = z.infer<typeof adCompleteRequestSchema>;

/** `ad.complete` 响应：携带执行状态、各用途对应产出与最新 `adRuntime`。 */
export const adCompleteResultSchema = adExecutionResultBaseSchema.extend({
  status: adCompleteStatusSchema,
  adGrantId: requestIdSchema,
});
export type AdCompleteResult = z.infer<typeof adCompleteResultSchema>;

/** 广告不可用时的每日限次直接领取或直接执行请求。 */
export const adFreeClaimRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('ad.freeClaim'),
  purpose: adGrantPurposeSchema,
  cityId: requestIdSchema.optional(),
  targetId: requestIdSchema.optional(),
});
export type AdFreeClaimRequest = z.infer<typeof adFreeClaimRequestSchema>;

/** `ad.freeClaim` 响应：携带直接领取凭据、各用途对应产出与最新 `adRuntime`。 */
export const adFreeClaimResultSchema = adExecutionResultBaseSchema.extend({
  freeGrantId: requestIdSchema,
});
export type AdFreeClaimResult = z.infer<typeof adFreeClaimResultSchema>;

/** SSV 模式下轻量查询指定 `adGrantId` 状态，若已回调确认则当场执行并返回结果。 */
export const adStatusRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('ad.status'),
  adGrantId: requestIdSchema,
});
export type AdStatusRequest = z.infer<typeof adStatusRequestSchema>;

/** `ad.status` 响应：携带查询状态、各用途对应产出与最新 `adRuntime`。 */
export const adStatusResultSchema = adExecutionResultBaseSchema.extend({
  status: adGrantStatusSchema,
  adGrantId: requestIdSchema,
});
export type AdStatusResult = z.infer<typeof adStatusResultSchema>;
