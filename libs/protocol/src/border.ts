import { z } from 'zod';
import { edgeDirectionSchema, requestEnvelopeSchema, requestIdSchema } from './base';
import { borderPortHeadSchema, borderPortKindSchema, immediateOpReasonCodeSchema } from './sync';

const MAP_GRID_MAX_COORD = 255;
const MAX_UINT32 = 0xffffffff;

/** 单条边界最多拆出的非连续可建格区间数（256 格交替可建上限为 128 段）。 */
export const MAX_BORDER_CELL_RANGES = 128;

/** 单城最多关联的边界接口对数量（N/E/S/W 至多 4 边）。 */
export const MAX_BORDER_PAIRS = 4;

const nonNegIntSchema = z.number().int().nonnegative();
const timestampMsSchema = nonNegIntSchema;
const borderCellSchema = z.number().int().min(0).max(MAP_GRID_MAX_COORD);
const constructionIdSchema = z.number().int().min(1).max(MAX_UINT32);

/** 边界接口对中的一侧标识（按 slotId 字典序排列）。 */
export const borderSideSchema = z.enum(['a', 'b']);
export type BorderSide = z.infer<typeof borderSideSchema>;

/** 边界接口单侧期限状态机取值。 */
export const borderPortStateSchema = z.enum([
  'none',
  'waiting',
  'queued',
  'running',
  'frozen',
  'connected',
]);
export type BorderPortState = z.infer<typeof borderPortStateSchema>;

/** 期限尚未开始或排队等待时的界面展示原因。 */
export const borderPortWaitingReasonSchema = z.enum([
  'protection',
  'level_3',
  'level_7',
  'queued',
  'stub_constructing',
]);
export type BorderPortWaitingReason = z.infer<typeof borderPortWaitingReasonSchema>;

/** 城市当前唯一在走或冻结中的边界接口引用。 */
export const runningPortRefSchema = z.object({
  pairId: requestIdSchema,
  kind: borderPortKindSchema,
  side: borderSideSchema,
});
export type RunningPortRef = z.infer<typeof runningPortRefSchema>;

/** 边界接口单侧视图（含线头类型、连通态、期限、冻结进度、取消退款工程与冷却期）。 */
export const borderPortSideViewSchema = z.object({
  head: borderPortHeadSchema,
  headSince: timestampMsSchema.nullable(),
  matched: z.boolean(),
  since: timestampMsSchema.nullable(),
  lastMatchedAt: timestampMsSchema.nullable(),
  state: borderPortStateSchema,
  waitingReason: borderPortWaitingReasonSchema.nullable().optional(),
  deadline: timestampMsSchema.nullable(),
  freezeUntil: timestampMsSchema.nullable(),
  remaining: nonNegIntSchema.nullable(),
  connectConstruction: constructionIdSchema.nullable(),
  connectFinish: timestampMsSchema.nullable(),
  cancelledConstruction: constructionIdSchema.nullable(),
  cooldownUntil: timestampMsSchema.nullable(),
});
export type BorderPortSideView = z.infer<typeof borderPortSideViewSchema>;

/** 单种边界接口（高速或铁路）的双侧聚合视图。 */
export const borderPortViewSchema = z.object({
  cell: borderCellSchema,
  everConnected: z.boolean(),
  ourSide: borderPortSideViewSchema,
  neighborSide: borderPortSideViewSchema,
  dailyFreight: nonNegIntSchema,
  dailyToll: nonNegIntSchema,
});
export type BorderPortView = z.infer<typeof borderPortViewSchema>;

/** 本城与单个相邻位置之间的边界接口对视图（含跨地区口岸与邻居摘要）。 */
export const borderPairViewSchema = z.object({
  pairId: requestIdSchema,
  edge: edgeDirectionSchema,
  ourSide: borderSideSchema,
  neighborSlotId: requestIdSchema,
  neighborCityId: requestIdSchema.nullable(),
  neighborName: z.string().min(1).nullable(),
  neighborAvatarId: z.number().int().min(1).max(12).nullable(),
  neighborProtectedUntil: timestampMsSchema.nullable(),
  gatewayId: requestIdSchema.nullable(),
  neighborRegionId: requestIdSchema.nullable(),
  neighborRegionName: z.string().min(1).nullable(),
  version: nonNegIntSchema,
  ports: z.object({
    highway: borderPortViewSchema.optional(),
    rail: borderPortViewSchema.optional(),
  }),
});
export type BorderPairView = z.infer<typeof borderPairViewSchema>;

/** 按城市拉取全部关联边界接口视图的只读请求。 */
export const borderListRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('border.list'),
  cityId: requestIdSchema,
});
export type BorderListRequest = z.infer<typeof borderListRequestSchema>;

/** 城市边界接口列表响应。 */
export const borderListResultSchema = z.object({
  serverTime: timestampMsSchema,
  portsVersion: nonNegIntSchema,
  runningPort: runningPortRefSchema.nullable(),
  pairs: z.array(borderPairViewSchema).max(MAX_BORDER_PAIRS),
});
export type BorderListResult = z.infer<typeof borderListResultSchema>;

/** 边界单边可建格闭区间（start <= end，均落在 0..255）。 */
export const borderCellRangeSchema = z
  .object({
    start: borderCellSchema,
    end: borderCellSchema,
  })
  .refine((range) => range.start <= range.end, {
    error: '可建格区间起点不能大于终点',
  });
export type BorderCellRange = z.infer<typeof borderCellRangeSchema>;

/** 单边可建性检查的整边拒绝原因（涵盖全部当场确认错误码及无相邻口岸）。 */
export const borderCheckEdgeBlockReasonSchema = z.enum([
  ...immediateOpReasonCodeSchema.options,
  'NO_NEIGHBOR',
]);
export type BorderCheckEdgeBlockReason = z.infer<typeof borderCheckEdgeBlockReasonSchema>;

/** 拖动高速或铁路虚影靠近边界时的只读单边可建性检查请求。 */
export const borderCheckEdgeRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('border.checkEdge'),
  cityId: requestIdSchema,
  edge: edgeDirectionSchema,
  kind: borderPortKindSchema,
});
export type BorderCheckEdgeRequest = z.infer<typeof borderCheckEdgeRequestSchema>;

/** 单边可建性检查响应（含整边拒绝原因、冷却剩余天数、已有格号与可建格区间）。 */
export const borderCheckEdgeResultSchema = z.object({
  serverTime: timestampMsSchema,
  edge: edgeDirectionSchema,
  kind: borderPortKindSchema,
  pairId: requestIdSchema.nullable(),
  allowed: z.boolean(),
  blockReason: borderCheckEdgeBlockReasonSchema.optional(),
  cooldownDaysLeft: nonNegIntSchema.optional(),
  existingCell: borderCellSchema.optional(),
  neighborProtectedUntil: timestampMsSchema.nullable().optional(),
  allowedCellRanges: z.array(borderCellRangeSchema).max(MAX_BORDER_CELL_RANGES),
});
export type BorderCheckEdgeResult = z.infer<typeof borderCheckEdgeResultSchema>;
