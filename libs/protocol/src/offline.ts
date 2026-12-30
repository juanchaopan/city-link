import { z } from 'zod';
import { nonNegIntSchema, requestEnvelopeSchema, requestIdSchema } from './base';

/** 收下一张离线收益记录的请求。 */
export const offlineCollectRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('offline.collect'),
  cityId: requestIdSchema,
  offlineClaimId: requestIdSchema,
});
export type OfflineCollectRequest = z.infer<typeof offlineCollectRequestSchema>;

/** 收下离线收益记录的响应；重复收下、收下旧的记录也返回同样的成功结果。 */
export const offlineCollectResultSchema = z.object({
  serverTime: nonNegIntSchema,
  collected: z.literal(true),
});
export type OfflineCollectResult = z.infer<typeof offlineCollectResultSchema>;
