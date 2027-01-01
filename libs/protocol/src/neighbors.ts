import { z } from 'zod';
import {
  cooldownDaysLeftSchema,
  edgeDirectionSchema,
  friendRelationStatusSchema,
  legacyStubKindSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  shortTextSchema,
} from './base';

const MAP_GRID_MAX_COORD = 255;

/** 邻居快照单城最多携带的高速/铁路干线条数，防止响应体过大。 */
export const MAX_NEIGHBOR_TRUNK_LINES = 128;

/** 单条邻居干线折线最多包含的格坐标点数。 */
export const MAX_NEIGHBOR_TRUNK_POINTS = 256;

/** 单城全部邻居干线折线的总点数上限，防止跨城 DoS 与响应体超限。 */
export const MAX_NEIGHBOR_TRUNK_TOTAL_POINTS = 1024;

const gridCoordSchema = z.number().int().min(0).max(MAP_GRID_MAX_COORD);
const slotAxisCoordSchema = z.number().int().min(0).max(3);

/** 邻居干线折线上的单个 256×256 网格点坐标。 */
export const neighborTrunkPointSchema = z.object({
  x: gridCoordSchema,
  y: gridCoordSchema,
});
export type NeighborTrunkPoint = z.infer<typeof neighborTrunkPointSchema>;

/** 邻居城市在灰色画面中叠加展示的高速公路或铁路干线折线。 */
export const neighborTrunkLineSchema = z.object({
  kind: legacyStubKindSchema,
  points: z.array(neighborTrunkPointSchema).min(2).max(MAX_NEIGHBOR_TRUNK_POINTS),
});
export type NeighborTrunkLine = z.infer<typeof neighborTrunkLineSchema>;

/** 相邻位置在用城市的公开摘要，不含资金、存档与玩家身份隐私字段。 */
export const neighborCitySummarySchema = z
  .object({
    cityId: z.string().min(1),
    name: z.string().min(1),
    level: z.number().int().positive(),
    avatarId: z.number().int().min(1).max(12),
    protectedUntil: z.number().int().nonnegative(),
    trunkLines: z.array(neighborTrunkLineSchema).max(MAX_NEIGHBOR_TRUNK_LINES),
    playerId: shortTextSchema.optional(),
    friendStatus: friendRelationStatusSchema.optional(),
    friendCooldownDaysLeft: cooldownDaysLeftSchema.optional(),
  })
  .refine(
    (summary) =>
      summary.trunkLines.reduce((total, line) => total + line.points.length, 0) <=
      MAX_NEIGHBOR_TRUNK_TOTAL_POINTS,
    {
      error: `单城干线总点数不能超过 ${String(MAX_NEIGHBOR_TRUNK_TOTAL_POINTS)}`,
    },
  );
export type NeighborCitySummary = z.infer<typeof neighborCitySummarySchema>;

export const neighborSlotStatusSchema = z.enum(['empty', 'occupied']);
export type NeighborSlotStatus = z.infer<typeof neighborSlotStatusSchema>;

/** 单个相邻位置（N/E/S/W，含同地区与跨地区口岸）的地形标识与占用摘要。 */
export const neighborOverviewSchema = z
  .object({
    edge: edgeDirectionSchema,
    slotId: z.string().min(1),
    slotX: slotAxisCoordSchema,
    slotY: slotAxisCoordSchema,
    terrainFileId: z.string().min(1),
    terrainCacheKey: z.string().min(1),
    terrainVersion: z.number().int().positive(),
    status: neighborSlotStatusSchema,
    city: neighborCitySummarySchema.optional(),
    gatewayId: z.string().min(1).optional(),
    regionId: z.string().min(1).optional(),
    regionName: z.string().min(1).optional(),
  })
  .refine(
    (item) => (item.status === 'occupied' ? item.city !== undefined : item.city === undefined),
    {
      error: '占用态邻居必须包含 city 摘要，空白态邻居不能携带 city 摘要',
    },
  );
export type NeighborOverview = z.infer<typeof neighborOverviewSchema>;

/** 查询本城四邻（含跨地区口岸邻居）公开概览的只读请求。 */
export const cityNeighborsRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('city.neighbors'),
  cityId: requestIdSchema,
});
export type CityNeighborsRequest = z.infer<typeof cityNeighborsRequestSchema>;

/** 本城四邻（含跨地区口岸邻居）公开概览响应（按 N/E/S/W 固定顺序，最多 4 项）。 */
export const cityNeighborsResultSchema = z.object({
  serverTime: z.number().int().nonnegative(),
  neighbors: z.array(neighborOverviewSchema).max(4),
});
export type CityNeighborsResult = z.infer<typeof cityNeighborsResultSchema>;
