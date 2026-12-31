import { z } from 'zod';
import {
  adGrantPurposeSchema,
  adRuntimeSchema,
  legacyStubKindSchema,
  maintenanceStatusSchema,
  MAX_REQUEST_STRING_LENGTH,
  MAX_SHORT_TEXT_LENGTH,
  nameStatusSchema,
  nonNegIntSchema,
  pendingCreditSchema,
  requestEnvelopeSchema,
  requestIdSchema,
  sha256HexSchema,
  shortTextSchema,
  type AdGrantPurpose,
} from './base';

export { adGrantPurposeSchema, type AdGrantPurpose };

/** 客户端单次 city.sync 序列化请求体上限（256 KB，离线超出按分批发送）。 */
export const MAX_SYNC_REQUEST_BYTES = 256 * 1024;

/** 服务端单次回包软上限（512 KB，远低于云函数 1 MB 硬上限）。 */
export const MAX_SYNC_RESPONSE_BYTES = 512 * 1024;

/** 单次 credit.list 最多返回的入账记录条数。 */
export const MAX_CREDIT_LIST_LIMIT = 100;

/** 单条公交或地铁线的最多站数。 */
export const MAX_TRANSIT_STOPS_PER_LINE = 32;

/** 单条公交或地铁线走向的最多格数。 */
export const MAX_TRANSIT_PATH_TILES = 4_096;

/** 公交和地铁线路编号的上限。 */
export const MAX_TRANSIT_LINE_NUMBER = 99;

/** 单次同步最多携带的线路条数，等于全城公交与地铁线路数上限之和。 */
export const MAX_TRANSIT_LINES_PER_BATCH = 48;

/** 地区结算摘要中分档售出率与本地区均值的最大条目数。 */
export const MAX_REGION_RESULT_TIER_KEYS = 64;

/** 地区结算摘要中按口/设施统计的最大条目数。 */
export const MAX_REGION_RESULT_PORTS = 32;

/** 地区结算摘要中过境货流明细的最大条目数。 */
export const MAX_REGION_RESULT_TRANSIT_FLOWS = 64;

/** 地区结算摘要中按货类记录主要去向的最大条目数。 */
export const MAX_REGION_RESULT_MAIN_DESTINATIONS = 16;

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_BUILDING_FOOTPRINT_DIM = 16;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_TILES_PER_SEGMENT = 4_096;
const MAX_ZONE_PATCHES_PER_BATCH = 2_048;
const MAX_BUILDINGS_PER_BATCH = 2_000;
const MAX_ROADS_PER_BATCH = 2_000;
const MAX_RAILS_PER_BATCH = 2_000;
const MAX_OBJECTS_PER_BATCH = 1_000;
const MAX_CONSTRUCTIONS_PER_BATCH = 500;
const MAX_IMMEDIATE_OPS_PER_BATCH = 16;
const MAX_UNMET_DEMAND_KEYS = 64;
const MAX_EXPORT_SUPPLY_KEYS = 64;
const MAX_THROUGH_ROUTE_CONGESTION = 64;
const MIN_TRANSIT_STOPS_PER_LINE = 2;
const MIN_TRANSIT_STOPS_PER_LOOP = 3;
const MAX_UINT32 = 0xffffffff;
const MAX_UINT16 = 0xffff;
const MAX_SAVE_FILE_LENGTH = 256;
const MIN_CONGESTION_MILLI = 1000;
const MAX_CONGESTION_MILLI = 100_000;
const UNMET_DEMAND_KEY_PATTERN = /^[a-z0-9_:-]{1,64}$/i;
const EXPORT_SUPPLY_KEY_PATTERN = /^[a-zA-Z0-9_]+:[1-4]$/;

const coordSchema = z
  .number()
  .int()
  .min(0)
  .max(MAP_GRID_SIZE - 1);
const tileIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(MAP_TILE_COUNT - 1);
const facilityDimSchema = z.number().int().min(1).max(MAX_FACILITY_FOOTPRINT_DIM);
const buildingDimSchema = z.number().int().min(1).max(MAX_BUILDING_FOOTPRINT_DIM);
const objectIdSchema = z.number().int().min(1).max(MAX_UINT32);
const saleRateMilliSchema = z.number().int().min(0).max(1000);
const timestampMsSchema = nonNegIntSchema;
const unmetDemandKeySchema = z.string().regex(UNMET_DEMAND_KEY_PATTERN);
export const exportSupplyKeySchema = z
  .string()
  .max(MAX_SHORT_TEXT_LENGTH)
  .regex(EXPORT_SUPPLY_KEY_PATTERN);

export const zoneTypeSchema = z.enum([
  'none',
  'residential',
  'commercial',
  'industrial',
  'agricultural',
  'waste',
  'park',
]);
export type ZoneType = z.infer<typeof zoneTypeSchema>;

export const densityTierSchema = z.enum(['low', 'medium', 'high']);
export type DensityTier = z.infer<typeof densityTierSchema>;

export const buildingTypeSchema = z.enum([
  'residential',
  'commercial',
  'industrial',
  'agricultural',
]);
export type BuildingType = z.infer<typeof buildingTypeSchema>;

export const objectStatusSchema = z.enum([
  'constructing',
  'active',
  'upgrading',
  'rebuilding',
  'vacating',
  'demolishing',
]);
export type ObjectStatus = z.infer<typeof objectStatusSchema>;

export const roadGradeSchema = z.enum(['two_lane', 'four_lane', 'highway']);
export type RoadGrade = z.infer<typeof roadGradeSchema>;

export const facilityKindSchema = z.enum([
  'public_service',
  'utility_plant',
  'waste_site',
  'park',
  'metro_station',
  'transport_facility',
  'reward_building',
]);
export type FacilityKind = z.infer<typeof facilityKindSchema>;

export const constructionKindSchema = z.enum(['build', 'upgrade', 'demolish']);
export type ConstructionKind = z.infer<typeof constructionKindSchema>;

export const borderPortKindSchema = legacyStubKindSchema;
export type BorderPortKind = z.infer<typeof borderPortKindSchema>;

/** 边界接口单侧的在用线头类型（含无头态 none）。 */
export const borderPortHeadSchema = z.enum(['highway', 'rail', 'ramp', 'freight_station', 'none']);
export type BorderPortHead = z.infer<typeof borderPortHeadSchema>;

/** 当场确认操作上报的边界线头类型（非空）。 */
export const borderPortActiveHeadSchema = z.enum(['highway', 'rail', 'ramp', 'freight_station']);
export type BorderPortActiveHead = z.infer<typeof borderPortActiveHeadSchema>;

export const immediateOpTypeSchema = z.enum([
  'build_border',
  'connect_border',
  'demolish_border',
  'cancel_stub',
]);
export type ImmediateOpType = z.infer<typeof immediateOpTypeSchema>;

export const immediateOpStatusSchema = z.enum(['accepted', 'rejected', 'cancelled']);
export type ImmediateOpStatus = z.infer<typeof immediateOpStatusSchema>;

export const immediateOpReasonCodeSchema = z.enum([
  'TAKEN_BY_NEIGHBOR',
  'NEIGHBOR_PROTECTED',
  'NOT_CONNECTED_MAIN_NET',
  'CELL_UNBUILDABLE',
  'TOO_CLOSE',
  'COOLDOWN',
  'ALREADY_EXISTS',
  'OFFLINE_REQUIRED',
  'EMPTY_SLOT',
  'QUEUED_CANNOT_CONNECT',
  'LEVEL_REQUIRED',
]);
export type ImmediateOpReasonCode = z.infer<typeof immediateOpReasonCodeSchema>;

/** 低 / 正常 / 高三档政策（税率与公共服务预算通用）。 */
export const policyTierSchema = z.enum(['low', 'normal', 'high']);
export type PolicyTier = z.infer<typeof policyTierSchema>;

/** 警察、消防、医院、学校四类公共服务独立预算档位。 */
export const budgetByServiceSchema = z.object({
  police: policyTierSchema,
  fire: policyTierSchema,
  hospital: policyTierSchema,
  school: policyTierSchema,
});
export type BudgetByService = z.infer<typeof budgetByServiceSchema>;

/** 住宅、商业、工业、农业四类税率档位（低 / 正常 / 高）。 */
export const taxRateByClassSchema = z.object({
  residential: policyTierSchema,
  commercial: policyTierSchema,
  industrial: policyTierSchema,
  agricultural: policyTierSchema,
});
export type TaxRateByClass = z.infer<typeof taxRateByClassSchema>;

/** 住宅、商业、工业、农业四类税收（单位：整数分）。 */
export const taxByClassSchema = z.object({
  residential: nonNegIntSchema,
  commercial: nonNegIntSchema,
  industrial: nonNegIntSchema,
  agricultural: nonNegIntSchema,
});
export type TaxByClass = z.infer<typeof taxByClassSchema>;

/** 连续格分区与密度上限变更段（按行主序索引 0..65535）。 */
export const zonePatchSchema = z
  .object({
    start: tileIndexSchema,
    count: z.number().int().min(1).max(MAP_TILE_COUNT),
    zone: zoneTypeSchema,
    densityCap: densityTierSchema,
  })
  .refine((patch) => patch.start + patch.count <= MAP_TILE_COUNT, {
    error: '分区连续段超出 256×256 网格范围',
  });
export type ZonePatch = z.infer<typeof zonePatchSchema>;

/** 同步上报的单栋建筑（含住宅、商业、工业、农业）增量快照。 */
export const syncBuildingSchema = z
  .object({
    id: objectIdSchema,
    type: buildingTypeSchema,
    anchorX: coordSchema,
    anchorY: coordSchema,
    width: buildingDimSchema,
    depth: buildingDimSchema,
    doorRoadId: z.number().int().min(0).max(MAX_UINT32),
    category: shortTextSchema,
    variant: z.number().int().min(0).max(MAX_UINT16),
    styleSeed: z.number().int().min(0).max(MAX_UINT32),
    growthCount: z.number().int().min(0).max(MAX_UINT16),
    density: densityTierSchema,
    stars: z.number().int().min(1).max(4),
    residentsByEdu: z.tuple([nonNegIntSchema, nonNegIntSchema, nonNegIntSchema, nonNegIntSchema]),
    jobsByStars: z.tuple([nonNegIntSchema, nonNegIntSchema, nonNegIntSchema, nonNegIntSchema]),
    status: objectStatusSchema,
    statusSince: timestampMsSchema,
  })
  .refine((b) => b.anchorX + b.width <= MAP_GRID_SIZE && b.anchorY + b.depth <= MAP_GRID_SIZE, {
    error: '建筑占地超出 256×256 地图范围',
  });
export type SyncBuilding = z.infer<typeof syncBuildingSchema>;

/** 同步上报的道路段（road_segment）。 */
export const syncRoadSegmentSchema = z.object({
  id: objectIdSchema,
  grade: roadGradeSchema,
  elevated: z.boolean(),
  tiles: z.array(tileIndexSchema).min(1).max(MAX_TILES_PER_SEGMENT),
  length: z.number().int().positive(),
});
export type SyncRoadSegment = z.infer<typeof syncRoadSegmentSchema>;

/** 同步上报的铁路段（rail_segment）。 */
export const syncRailSegmentSchema = z.object({
  id: objectIdSchema,
  tiles: z.array(tileIndexSchema).min(1).max(MAX_TILES_PER_SEGMENT),
  length: z.number().int().positive(),
});
export type SyncRailSegment = z.infer<typeof syncRailSegmentSchema>;

export const transitModeSchema = z.enum(['bus', 'metro']);
export type TransitMode = z.infer<typeof transitModeSchema>;

function areTilesAdjacentInOrder(tiles: readonly number[]): boolean {
  for (let i = 1; i < tiles.length; i++) {
    const prev = tiles[i - 1] ?? 0;
    const cur = tiles[i] ?? 0;
    const dx = Math.abs((cur % MAP_GRID_SIZE) - (prev % MAP_GRID_SIZE));
    const dy = Math.abs(Math.floor(cur / MAP_GRID_SIZE) - Math.floor(prev / MAP_GRID_SIZE));
    if (Math.max(dx, dy) !== 1) return false;
  }
  return true;
}

function visitsStopsInOrder(path: readonly number[], stops: readonly number[]): boolean {
  let next = 0;
  for (const tile of path) {
    if (tile === stops[next]) next += 1;
  }
  return next === stops.length;
}

/**
 * 同步上报的公交或地铁线（transit_line）。
 *
 * 公交的站是路面格，走向必须逐站经过；地铁的站是 2×2 地铁站的锚点格，走向可以从站内任一格穿过，
 * 要对照已核的地铁站才能判断，所以这里只查公交。
 */
export const syncTransitLineSchema = z
  .object({
    id: objectIdSchema,
    mode: transitModeSchema,
    number: z.number().int().min(1).max(MAX_TRANSIT_LINE_NUMBER),
    loop: z.boolean(),
    stops: z.array(tileIndexSchema).min(MIN_TRANSIT_STOPS_PER_LINE).max(MAX_TRANSIT_STOPS_PER_LINE),
    path: z.array(tileIndexSchema).max(MAX_TRANSIT_PATH_TILES),
    suspended: z.boolean(),
    status: objectStatusSchema,
    startedAt: timestampMsSchema,
    finishAt: timestampMsSchema,
  })
  .refine((line) => line.finishAt >= line.startedAt, {
    error: '线路完工时刻不能早于开工时刻',
  })
  .refine((line) => !line.loop || line.stops.length >= MIN_TRANSIT_STOPS_PER_LOOP, {
    error: '环线至少要有 3 站',
  })
  .refine((line) => new Set(line.stops).size === line.stops.length, {
    error: '同一条线上的站不能重复',
  })
  .refine((line) => (line.path.length === 0) === (line.mode === 'bus' && line.suspended), {
    error: '只有暂停的公交线走向为空',
  })
  .refine((line) => areTilesAdjacentInOrder(line.path), {
    error: '线路走向的格子必须依次相邻',
  })
  .refine(
    (line) =>
      line.mode !== 'bus' || line.path.length === 0 || visitsStopsInOrder(line.path, line.stops),
    { error: '公交线走向必须依次经过每一站' },
  );
export type SyncTransitLine = z.infer<typeof syncTransitLineSchema>;

/** 同步上报的城市设施对象（公共服务、公用事业、交通枢纽、奖励建筑等）。 */
export const syncFacilityObjectSchema = z
  .object({
    id: objectIdSchema,
    kind: facilityKindSchema,
    subtype: shortTextSchema,
    level: z.number().int().min(1).max(10),
    anchorX: coordSchema,
    anchorY: coordSchema,
    width: facilityDimSchema,
    depth: facilityDimSchema,
    status: objectStatusSchema,
    startedAt: timestampMsSchema,
    finishAt: timestampMsSchema,
  })
  .refine(
    (obj) => obj.anchorX + obj.width <= MAP_GRID_SIZE && obj.anchorY + obj.depth <= MAP_GRID_SIZE,
    {
      error: '设施占地超出 256×256 地图范围',
    },
  )
  .refine((obj) => obj.finishAt >= obj.startedAt, {
    error: '设施完工时刻不能早于开工时刻',
  });
export type SyncFacilityObject = z.infer<typeof syncFacilityObjectSchema>;

/** 同步上报的工程记录（新造、换等级、拆除）。 */
export const syncConstructionSchema = z
  .object({
    id: objectIdSchema,
    objectId: objectIdSchema,
    kind: constructionKindSchema,
    fromLevel: z.number().int().min(0).max(10),
    toLevel: z.number().int().min(0).max(10),
    paid: nonNegIntSchema,
    startedAt: timestampMsSchema,
    finishAt: timestampMsSchema,
    undoUntil: timestampMsSchema,
    borderPortRef: requestIdSchema.optional(),
  })
  .refine((c) => c.finishAt >= c.startedAt, {
    error: '工程完工时刻不能早于开工时刻',
  });
export type SyncConstruction = z.infer<typeof syncConstructionSchema>;

/** 同步上报的工程取消清单（区分普通取消与已冲减的边界取消工程）。 */
export const syncConstructionsCancelSchema = z.object({
  cancelledIds: z.array(objectIdSchema).max(MAX_CONSTRUCTIONS_PER_BATCH),
  clientCancelledBorderConstructionIds: z.array(objectIdSchema).max(MAX_CONSTRUCTIONS_PER_BATCH),
});
export type SyncConstructionsCancel = z.infer<typeof syncConstructionsCancelSchema>;

/** 单次同步批次携带的城内增量变更负载；协议 v7 客户端不带线路字段。 */
export const syncChangesSchema = z.object({
  zonePatches: z.array(zonePatchSchema).max(MAX_ZONE_PATCHES_PER_BATCH),
  buildingsUpsert: z.array(syncBuildingSchema).max(MAX_BUILDINGS_PER_BATCH),
  buildingsRemove: z.array(objectIdSchema).max(MAX_BUILDINGS_PER_BATCH),
  roadsUpsert: z.array(syncRoadSegmentSchema).max(MAX_ROADS_PER_BATCH),
  roadsRemove: z.array(objectIdSchema).max(MAX_ROADS_PER_BATCH),
  railsUpsert: z.array(syncRailSegmentSchema).max(MAX_RAILS_PER_BATCH),
  railsRemove: z.array(objectIdSchema).max(MAX_RAILS_PER_BATCH),
  transitLinesUpsert: z.array(syncTransitLineSchema).max(MAX_TRANSIT_LINES_PER_BATCH).optional(),
  transitLinesRemove: z.array(objectIdSchema).max(MAX_TRANSIT_LINES_PER_BATCH).optional(),
  objectsUpsert: z.array(syncFacilityObjectSchema).max(MAX_OBJECTS_PER_BATCH),
  objectsRemove: z.array(objectIdSchema).max(MAX_OBJECTS_PER_BATCH),
  constructionsUpsert: z.array(syncConstructionSchema).max(MAX_CONSTRUCTIONS_PER_BATCH),
  constructionsCancel: syncConstructionsCancelSchema,
  clearedForestTiles: z.number().int().min(0).max(MAP_TILE_COUNT),
  opLogCount: nonNegIntSchema,
  opLogDigest: z.string().max(MAX_REQUEST_STRING_LENGTH),
});
export type SyncChanges = z.infer<typeof syncChangesSchema>;

/** 单条穿城路线的拥堵系数上报项（千分比整数，1000 表示不堵）。 */
export const throughRouteCongestionItemSchema = z.object({
  fromPairId: requestIdSchema,
  fromKind: borderPortKindSchema,
  toPairId: requestIdSchema,
  toKind: borderPortKindSchema,
  factorMilli: z.number().int().min(MIN_CONGESTION_MILLI).max(MAX_CONGESTION_MILLI),
});
export type ThroughRouteCongestionItem = z.infer<typeof throughRouteCongestionItemSchema>;

/** 城市摘要上报中采信客户端并由服务端夹紧的原始指标。 */
export const syncSummaryReportSchema = z.object({
  unmetDemand: z
    .record(unmetDemandKeySchema, nonNegIntSchema)
    .refine((rec) => Object.keys(rec).length <= MAX_UNMET_DEMAND_KEYS, {
      error: '未满足需求类别数不能超过上限',
    }),
  exportSupply: z
    .record(exportSupplyKeySchema, nonNegIntSchema)
    .refine((rec) => Object.keys(rec).length <= MAX_EXPORT_SUPPLY_KEYS, {
      error: '对外供应类别数不能超过上限',
    })
    .optional(),
  throughRouteCongestion: z
    .array(throughRouteCongestionItemSchema)
    .max(MAX_THROUGH_ROUTE_CONGESTION),
});
export type SyncSummaryReport = z.infer<typeof syncSummaryReportSchema>;

/** 客户端上传完整存档后上报的存档头信息，用于服务端登记与重建基线核对。 */
export const saveHeaderSchema = z.object({
  saveSeq: nonNegIntSchema,
  saveFile: z.string().min(1).max(MAX_SAVE_FILE_LENGTH),
  saveHash: sha256HexSchema,
  saveMoney: z.number().int(),
  creditsApplied: nonNegIntSchema.optional(),
  schemaVersion: z.number().int().positive(),
  configVersion: z.number().int().positive(),
});
export type SaveHeader = z.infer<typeof saveHeaderSchema>;

/** 换设备恢复或已核基线落后时提交的全量重建基线负载。 */
export const baselineRebuildSchema = z.object({
  saveHash: sha256HexSchema,
  fullChanges: syncChangesSchema,
  creditsApplied: nonNegIntSchema,
});
export type BaselineRebuild = z.infer<typeof baselineRebuildSchema>;

/** 需服务端当场确认的边界接口操作请求项。 */
export const immediateOpSchema = z.object({
  opId: requestIdSchema,
  type: immediateOpTypeSchema,
  pairId: requestIdSchema,
  kind: borderPortKindSchema,
  head: borderPortActiveHeadSchema.optional(),
  cell: coordSchema.optional(),
  constructionId: objectIdSchema.optional(),
  schemeCost: nonNegIntSchema.optional(),
  schemeFinishAt: timestampMsSchema.optional(),
});
export type ImmediateOp = z.infer<typeof immediateOpSchema>;

/** 服务端对每项当场确认操作的逐项判定结果。 */
export const immediateOpResultSchema = z.object({
  opId: requestIdSchema,
  type: immediateOpTypeSchema,
  pairId: requestIdSchema,
  kind: borderPortKindSchema,
  status: immediateOpStatusSchema,
  reasonCode: immediateOpReasonCodeSchema.optional(),
  freezesDeadline: z.boolean().optional(),
  cancelledRefund: nonNegIntSchema.optional(),
});
export type ImmediateOpResult = z.infer<typeof immediateOpResultSchema>;

/** 城市信箱轻量状态，用于客户端判断是否有新入账、接口变更、站内信或资金调整。 */
export const cityInboxSchema = z.object({
  creditSeq: nonNegIntSchema,
  portsVersion: nonNegIntSchema,
  mailVersion: nonNegIntSchema,
  adjustFlag: z.boolean(),
  tollPending: nonNegIntSchema,
});
export type CityInbox = z.infer<typeof cityInboxSchema>;

/**
 * 一张离线收益记录。
 *
 * `maintenance` 是真正从资金里扣掉的离线维护费；`extraHours` 是已经延长了的游戏小时数，
 * 没延长是 0，还能延长多少由两端按离开的时长另算。
 */
export const offlineClaimSummarySchema = z
  .object({
    id: requestIdSchema,
    fromTime: timestampMsSchema,
    toTime: timestampMsSchema,
    capHours: nonNegIntSchema,
    extraHours: nonNegIntSchema,
    taxByClass: taxByClassSchema,
    maintenance: nonNegIntSchema,
    tollsShown: nonNegIntSchema,
    doubled: z.boolean(),
    extended: z.boolean(),
  })
  .refine((claim) => claim.toTime >= claim.fromTime, {
    error: '离线收益结束时刻不能早于起始时刻',
  });
export type OfflineClaimSummary = z.infer<typeof offlineClaimSummarySchema>;

/** 单类单星级商品在三阶市场的售出率（千分比整数 0..1000，已计入运输与出口折扣）。 */
export const tierSaleRateEntrySchema = z.object({
  regionalMilli: saleRateMilliSchema,
  nationalMilli: saleRateMilliSchema,
  foreignMilli: saleRateMilliSchema,
});
export type TierSaleRateEntry = z.infer<typeof tierSaleRateEntrySchema>;

const tierSaleRateMapSchema = z
  .record(exportSupplyKeySchema, tierSaleRateEntrySchema)
  .refine((rec) => Object.keys(rec).length <= MAX_REGION_RESULT_TIER_KEYS, {
    error: '分档售出率条目数不能超过上限',
  });

/** 地区结算按口或枢纽设施统计的通道类型。 */
export const regionResultPortKindSchema = z.enum([
  'highway',
  'rail',
  'riverPort',
  'domesticAirport',
  'internationalAirport',
  'internationalPort',
]);
export type RegionResultPortKind = z.infer<typeof regionResultPortKindSchema>;

/** 单个边界接口或交通枢纽的每日进出货量、过境货量与过路费统计。 */
export const regionResultPortMetricSchema = z.object({
  portKey: shortTextSchema,
  kind: regionResultPortKindSchema,
  pairId: requestIdSchema.optional(),
  facilityId: objectIdSchema.optional(),
  outboundUnits: nonNegIntSchema,
  inboundUnits: nonNegIntSchema,
  transitUnits: nonNegIntSchema,
  tollAmount: nonNegIntSchema,
});
export type RegionResultPortMetric = z.infer<typeof regionResultPortMetricSchema>;

/** 穿过本城的过境货流运输方式。 */
export const regionResultTransitModeSchema = z.enum(['highway', 'rail', 'waterway', 'air']);
export type RegionResultTransitMode = z.infer<typeof regionResultTransitModeSchema>;

/** 单条穿过本城的过境货流明细。 */
export const regionResultTransitFlowSchema = z.object({
  fromPortKey: shortTextSchema,
  toPortKey: shortTextSchema,
  mode: regionResultTransitModeSchema,
  cargoUnits: nonNegIntSchema,
  tollAmount: nonNegIntSchema,
});
export type RegionResultTransitFlow = z.infer<typeof regionResultTransitFlowSchema>;

/** 同步响应随带的最新地区结算单城结果摘要（售出率用千分比整数）。 */
export const regionResultSummarySchema = z.object({
  regionId: requestIdSchema,
  gameDate: nonNegIntSchema,
  saleRates: z.record(shortTextSchema, saleRateMilliSchema),
  visitorsShort: nonNegIntSchema,
  visitorsLong: nonNegIntSchema,
  shoppers: nonNegIntSchema,
  tierSaleRates: tierSaleRateMapSchema.optional(),
  tierAverage: tierSaleRateMapSchema.optional(),
  byPort: z.array(regionResultPortMetricSchema).max(MAX_REGION_RESULT_PORTS).optional(),
  transitFlows: z
    .array(regionResultTransitFlowSchema)
    .max(MAX_REGION_RESULT_TRANSIT_FLOWS)
    .optional(),
  mainDestinations: z
    .record(unmetDemandKeySchema, shortTextSchema)
    .refine((rec) => Object.keys(rec).length <= MAX_REGION_RESULT_MAIN_DESTINATIONS, {
      error: '主要去向类别数不能超过上限',
    })
    .optional(),
});
export type RegionResultSummary = z.infer<typeof regionResultSummarySchema>;

/** 同步响应带回的已执行激励视频结果。 */
export const executedAdResultSchema = z.object({
  adGrantId: requestIdSchema,
  purpose: adGrantPurposeSchema,
  targetId: z.string().max(MAX_REQUEST_STRING_LENGTH),
  speedupSec: z.number().int().positive().optional(),
  creditSeq: z.number().int().positive().optional(),
});
export type ExecutedAdResult = z.infer<typeof executedAdResultSchema>;

/**
 * 城市增量同步与当场确认操作请求。
 *
 * `maintenanceReported` 是 `expenseReported` 里的每小时维护费；协议 v12 客户端不带，按 0 算。
 */
export const citySyncRequestSchema = requestEnvelopeSchema
  .extend({
    action: z.literal('city.sync'),
    cityId: requestIdSchema,
    batchId: requestIdSchema,
    partIndex: z.number().int().positive(),
    partCount: z.number().int().positive(),
    sessionId: requestIdSchema,
    syncSeq: nonNegIntSchema,
    configVersion: z.number().int().positive(),
    clientSentAt: timestampMsSchema,
    moneyDelta: z.number().int(),
    taxReportedByClass: taxByClassSchema,
    expenseReported: nonNegIntSchema,
    maintenanceReported: nonNegIntSchema.optional(),
    xpDelta: nonNegIntSchema,
    creditsApplied: nonNegIntSchema,
    changes: syncChangesSchema,
    summaryReport: syncSummaryReportSchema,
    budgetByService: budgetByServiceSchema.optional(),
    taxByClass: taxRateByClassSchema.optional(),
    saveHeader: saveHeaderSchema.optional(),
    baselineRebuild: baselineRebuildSchema.optional(),
    immediateOps: z.array(immediateOpSchema).max(MAX_IMMEDIATE_OPS_PER_BATCH).optional(),
  })
  .refine((req) => req.partIndex <= req.partCount, {
    error: '分批序号 partIndex 不能大于总批数 partCount',
  })
  .refine((req) => (req.maintenanceReported ?? 0) <= req.expenseReported, {
    error: '维护费 maintenanceReported 不能大于总支出 expenseReported',
  });
export type CitySyncRequest = z.infer<typeof citySyncRequestSchema>;

/** 城市增量同步响应；带 `offlineClaim` 时一定带 `xpTotal`，手机按它对齐总经验。 */
export const citySyncResultSchema = z.object({
  serverTime: timestampMsSchema,
  syncSeq: nonNegIntSchema,
  adjustDelta: z.number().int(),
  adjustPending: z.number().int(),
  cityInbox: cityInboxSchema,
  newCredits: z.array(pendingCreditSchema),
  offlineClaim: offlineClaimSummarySchema.optional(),
  regionResult: regionResultSummarySchema.optional(),
  adResults: z.array(executedAdResultSchema),
  freeGrantRemaining: z.record(shortTextSchema, nonNegIntSchema),
  gameDate: nonNegIntSchema,
  immediateOpResults: z.array(immediateOpResultSchema),
  syncIntervalSec: z.number().int().positive(),
  maintenance: maintenanceStatusSchema.optional(),
  level: z.number().int().min(1).max(10).optional(),
  xp: nonNegIntSchema.optional(),
  xpTotal: nonNegIntSchema.optional(),
  taxByClass: taxRateByClassSchema.optional(),
  bankruptSince: timestampMsSchema.nullable().optional(),
  bankruptDeadline: timestampMsSchema.nullable().optional(),
  bankruptOnlineLeftSec: nonNegIntSchema.nullable().optional(),
  adRuntime: adRuntimeSchema.optional(),
  cityName: z.string().min(1).optional(),
  cityNameStatus: nameStatusSchema.optional(),
  playerNickname: z.string().nullable().optional(),
  playerNameStatus: nameStatusSchema.optional(),
});
export type CitySyncResult = z.infer<typeof citySyncResultSchema>;

/** 按序号增量拉取未计入入账记录的请求。 */
export const creditListRequestSchema = requestEnvelopeSchema.extend({
  action: z.literal('credit.list'),
  cityId: requestIdSchema,
  afterSeq: nonNegIntSchema,
});
export type CreditListRequest = z.infer<typeof creditListRequestSchema>;

/** 按序号升序返回的入账记录列表响应（单次最多 100 条）。 */
export const creditListResultSchema = z.object({
  serverTime: timestampMsSchema,
  credits: z.array(pendingCreditSchema).max(MAX_CREDIT_LIST_LIMIT),
  latestSeq: nonNegIntSchema,
});
export type CreditListResult = z.infer<typeof creditListResultSchema>;
