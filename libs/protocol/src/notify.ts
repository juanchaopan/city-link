import { z } from 'zod';
import { requestEnvelopeSchema } from './base';

/** 单次 notify.subscribe 最多上报的已同意订阅模板项数。 */
export const MAX_NOTIFY_SUBSCRIBE_TEMPLATES = 8;

const nonNegIntSchema = z.number().int().nonnegative();

/** 微信订阅消息模板种类：线头期限与破产保护。 */
export const notifyTemplateSchema = z.enum(['border_deadline', 'bankrupt_deadline']);
export type NotifyTemplate = z.infer<typeof notifyTemplateSchema>;

/** 玩家各订阅模板的剩余可发送次数配额。 */
export const notifyQuotasSchema = z.object({
  borderDeadline: nonNegIntSchema,
  bankruptDeadline: nonNegIntSchema,
});
export type NotifyQuotas = z.infer<typeof notifyQuotasSchema>;

/** 上报微信订阅消息授权结果并累加服务通知额度的请求。 */
export const notifySubscribeRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('notify.subscribe'),
  acceptedTemplates: z.array(notifyTemplateSchema).min(1).max(MAX_NOTIFY_SUBSCRIBE_TEMPLATES),
});
export type NotifySubscribeRequest = z.infer<typeof notifySubscribeRequestSchema>;

/** 订阅授权额度累加后的响应。 */
export const notifySubscribeResultSchema = z.object({
  serverTime: nonNegIntSchema,
  quotas: notifyQuotasSchema,
});
export type NotifySubscribeResult = z.infer<typeof notifySubscribeResultSchema>;
