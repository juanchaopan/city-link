import { z } from 'zod';
import {
  adRuntimeSchema,
  climateSchema,
  edgeDirectionSchema,
  legacyStubKindSchema,
  requestEnvelopeSchema,
  requestIdSchema,
} from './base';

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
  adRuntime: adRuntimeSchema.optional(),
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
