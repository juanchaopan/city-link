/**
 * 城市模拟定长类型数组列式状态框架（CitySimState）。
 *
 * 对象层为唯一持久化真相；派生网格层与路网图不进存档，在读档或标脏后重建。
 * 全整数运算、零平台依赖，保证客户端与服务端确定性一致。
 */

import type {
  BudgetByService,
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
  ZonePatch,
} from '@city-link/protocol';
import { createEmptyXpLevelAt } from './codec-economy';
import type { HourlyLedgerEntry } from './codec-economy';
import type { LocalMailItem } from './codec-local-mail';
import {
  createDefaultBudgetByService,
  createDefaultServiceGrace,
  decodeDensityTier,
  decodeIntersectionKind,
  decodeObjectStatus,
  decodeRoadGrade,
  decodeZoneType,
  encodeDensityTier,
  encodeIntersectionKind,
  encodeObjectStatus,
  encodeRoadGrade,
  encodeZoneType,
  SERVICE_GRACE_KEYS,
  SERVICE_GRACE_UNLOCK_LEVEL,
} from './codec-sections';
import type {
  BuildingRuntimeState,
  ClearedForestRun,
  IntersectionKind,
  JobAssignmentRow,
  PendingFacilityUpgrade,
  ServiceGraceMap,
  TaxRateByClass,
} from './codec-sections';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { dropIntersectionWorks } from './intersection-works';
import type { IntersectionWorks } from './intersection-works';
import { createEmptyTrafficState } from './traffic-state';
import type { TrafficState } from './traffic-state';
import { createEmptyTradeDeliveredState } from './trade-smoothing';
import type { TradeDeliveredState } from './trade-smoothing';
import type { WorkLedger } from './work-ledger';

export {
  createDefaultBudgetByService,
  createDefaultServiceGrace,
  SERVICE_GRACE_KEYS,
  SERVICE_GRACE_UNLOCK_LEVEL,
};
export type {
  BudgetByService,
  BuildingRuntimeState,
  JobAssignmentRow,
  PendingFacilityUpgrade,
  ServiceGraceEntry,
  ServiceGraceKey,
  ServiceGraceMap,
  TaxRateByClass,
} from './codec-sections';

/** 城市地图边长（单位：格）。 */
export const SIM_MAP_SIZE = 256;

/** 城市地图总格数（256 × 256）。 */
export const SIM_TILE_COUNT = SIM_MAP_SIZE * SIM_MAP_SIZE;

/** 已清森林位图字节数（65,536 / 8）。 */
export const CLEARED_FOREST_BITS_BYTES = SIM_TILE_COUNT >> 3;

/** 道路段列式存储定长上限。 */
export const MAX_ROAD_SEGMENTS = 16_384;

/** 路口列式存储定长上限。 */
export const MAX_INTERSECTIONS = 16_384;

/** 道路共享平坦格池定长容量（支持池满时原地紧缩复用）。 */
export const MAX_ROAD_TILE_POOL = 262_144;

const MAX_UINT32 = 0xffff_ffff;
const MAX_UINT16 = 0xffff;

/** 道路等级列式整数编码。 */
export const ROAD_GRADE_CODE = {
  TWO_LANE: 0,
  FOUR_LANE: 1,
  HIGHWAY: 2,
} as const;

/** 路网图边上匝道/立交连接段的扩展等级编码。 */
export const ROAD_EDGE_GRADE_RAMP = 3;

/** 对象生命周期状态列式整数编码。 */
export const OBJECT_STATUS_CODE = {
  CONSTRUCTING: 0,
  ACTIVE: 1,
  UPGRADING: 2,
  REBUILDING: 3,
  VACATING: 4,
  DEMOLISHING: 5,
} as const;

/** 路口控制类型列式整数编码。 */
export const INTERSECTION_KIND_CODE = {
  SIGNAL: 0,
  ROUNDABOUT: 1,
} as const;

/** 路网图节点类型整数编码。 */
export const ROAD_NODE_KIND = {
  ENDPOINT: 0,
  INTERSECTION: 1,
  RAMP_JUNCTION: 2,
  INTERCHANGE: 3,
} as const;

/** 路网图节点所属通行层整数编码。 */
export const ROAD_LAYER_KIND = {
  GROUND_NORMAL: 0,
  GROUND_HIGHWAY: 1,
  ELEVATED_HIGHWAY: 2,
  FACILITY_BRIDGE: 3,
} as const;

/** 格子级公共服务覆盖位掩码（写入 `serviceCoverageGrid`）。 */
export const SERVICE_COVERAGE_BIT = {
  POLICE: 1 << 0,
  FIRE: 1 << 1,
  HOSPITAL: 1 << 2,
  ELEMENTARY: 1 << 3,
  MIDDLE: 1 << 4,
} as const;

/** 单栋楼精确服务与公用事业状态位掩码（写入 `buildingServiceFlags`）。 */
export const BUILDING_SERVICE_FLAG = {
  WATER: 1 << 0,
  POWER: 1 << 1,
  GAS: 1 << 2,
  POLICE: 1 << 3,
  FIRE: 1 << 4,
  HOSPITAL: 1 << 5,
  ELEMENTARY: 1 << 6,
  MIDDLE: 1 << 7,
  NEARBY_MALL: 1 << 8,
} as const;

/** 各类高税连续游戏日数统计。 */
export interface TaxHighDays {
  residential: number;
  commercial: number;
  industrial: number;
  agricultural: number;
}

/** 道路段定长列式存储（含共享格索引池与 ID→槽位映射）。 */
export interface RoadSegmentColumns {
  count: number;
  readonly capacity: number;
  readonly id: Uint32Array;
  readonly grade: Uint8Array;
  readonly elevated: Uint8Array;
  readonly status: Uint8Array;
  readonly tileOffset: Uint32Array;
  readonly tileCount: Uint16Array;
  readonly length: Uint16Array;
  readonly tilePool: Uint16Array;
  tilePoolUsed: number;
  readonly idToSlot: Map<number, number>;
}

/** 路口定长列式存储（由路网重建生成，覆写由 `intersectionOverrides` 持久化）。 */
export interface IntersectionColumns {
  count: number;
  readonly capacity: number;
  readonly id: Uint32Array;
  readonly tileIndex: Uint16Array;
  readonly kind: Uint8Array;
  readonly userOverride: Uint8Array;
  readonly legCount: Uint8Array;
  readonly capacityPcu: Uint16Array;
  readonly idToSlot: Map<number, number>;
  readonly tileToSlot: Map<number, number>;
}

/** 从对象层全量重建的列式路网图与 CSR 邻接结构。 */
export interface RoadGraph {
  readonly nodeCount: number;
  readonly nodeTile: Uint16Array;
  readonly nodeKind: Uint8Array;
  readonly nodeLayer: Uint8Array;
  readonly nodeComponent: Int32Array;
  readonly componentCount: number;
  readonly edgeCount: number;
  readonly edgeFrom: Uint32Array;
  readonly edgeTo: Uint32Array;
  readonly edgeSegmentId: Uint32Array;
  readonly edgeLength: Uint16Array;
  readonly edgeGrade: Uint8Array;
  readonly edgeLanes: Uint8Array;
  readonly edgeBaseTravelTime: Uint32Array;
  readonly edgeCurrentTravelTime: Uint32Array;
  readonly adjOffset: Uint32Array;
  readonly adjEdgeIndex: Uint32Array;
  readonly adjNeighborNode: Uint32Array;
  readonly segmentComponent: Map<number, number>;
}

/** 单条道路段的结构化只读视图。 */
export interface RoadSegmentView {
  readonly id: number;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly status: ObjectStatus;
  readonly tiles: number[];
  readonly length: number;
}

/** 单个路口的结构化只读视图。 */
export interface IntersectionView {
  readonly id: number;
  readonly tileIndex: number;
  readonly kind: IntersectionKind;
  readonly userOverride: boolean;
  readonly legCount: number;
  readonly capacityPcu: number;
}

/** 新建道路段参数。 */
export interface AddRoadSegmentInput {
  readonly id?: number;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly tiles: readonly number[];
  readonly length?: number;
  readonly status?: ObjectStatus;
}

/** 更新既有道路段的可选字段。 */
export interface UpdateRoadSegmentPatch {
  readonly grade?: RoadGrade;
  readonly elevated?: boolean;
  readonly tiles?: readonly number[];
  readonly length?: number;
  readonly status?: ObjectStatus;
}

/** 构造空城市模拟状态的可选参数。 */
export interface CreateCitySimStateOptions {
  readonly configVersion?: number;
  readonly saveSeq?: number;
  readonly simTime?: number;
  readonly money?: number;
  readonly level?: number;
  readonly xp?: number;
  readonly xpTotal?: number;
  readonly creditsApplied?: number;
  readonly flags?: number;
  readonly nextObjectId?: number;
}

/** 设施、线路工程实际新清除的森林格与不含清林费的造价下限（用于 D8 取消对称恢复位图）。 */
export interface RoadConstructionForestMeta {
  readonly clearedTiles: readonly number[];
  readonly roadOnlyCostFloor: number;
}

/** 设施工程实际新清除的森林格与纯设施造价下限（用于 D8 取消对称恢复位图）。 */
export interface FacilityConstructionForestMeta {
  readonly clearedTiles: readonly number[];
  readonly facilityOnlyCostFloor: number;
}

/** 推土机拆除“分区 + 楼”在 10 秒撤销期内的待生效批次（满 10 秒由调度器清理，随 CTSV v3 持久化）。 */
export interface PendingZoneDemolition {
  readonly batchId: number;
  readonly undoUntil: number;
  zoneTiles: number[];
  readonly buildingIds: readonly number[];
}

/** 搬空中建筑的初始人数/岗位基线（随 CTSV v3 持久化，防读档二次腰斩）。 */
export interface SavedVacatingBaseline {
  readonly buildingId: number;
  readonly statusSince: number;
  readonly residentsByEdu: [number, number, number, number];
  readonly jobsByStars: [number, number, number, number];
}

/** 本城市场最近一次每小时结算快照（运行态，不进存档）。 */
export interface LocalMarketSnapshot {
  /** 本城买卖后剩余可出口供应（键格式 `category:star`）。 */
  exportSupply: Record<string, number>;
  /** 本城剩余未满足需求（按 7 类市场键）。 */
  unmetDemand: Record<string, number>;
  /** 每栋建筑的计税星级（bps，10_000 = 1.0★）。 */
  buildingEffectiveStarBps: Map<number, number>;
  /** 每栋建筑的最高实心星级（0..4）。 */
  buildingSolidStars: Map<number, number>;
  /** 商场各收入星级（1★..4★）剩余消费比例（bps）。 */
  mallSurplusByStarBps: [number, number, number, number];
  /** 各类别最近一次本城/地区售出率（bps，0..10_000）。 */
  categorySaleRateBps: Record<string, number>;
}

/** 城市模拟核心状态（列式对象层 + 派生网格层 + 路网图）。 */
export interface CitySimState {
  configVersion: number;
  saveSeq: number;
  /** 自建城起累计经过的模拟秒数（每 60 秒 = 1 游戏小时）。 */
  simTime: number;
  /** 城市逻辑资金（安全整数分，允许为负）。 */
  money: number;
  level: number;
  xp: number;
  xpTotal: number;
  /** 1–10 级经验首次达标时刻表（固定长度 10，0 表示未达标）。 */
  xpLevelAt: number[];
  /** 进入破产保护时刻（毫秒，未进入时为 null）。 */
  bankruptSince: number | null;
  /** 破产保护 12 小时到期时刻（毫秒，未进入时为 null）。 */
  bankruptDeadline: number | null;
  /** 离线跨过破产到期后剩余的在线缓冲秒数（null 表示未进入在线缓冲）。 */
  bankruptOnlineLeftSec: number | null;
  /** 最近最多 24 个游戏小时的收支环形账本（随 CTSV v6 段 18 持久化）。 */
  recentHourlyLedger: HourlyLedgerEntry[];
  /** 仅存手机的本城通知信（最多 64 条，随 CTSV v6 段 19 持久化）。 */
  localMails: LocalMailItem[];
  /** 最近地区结算 3 次平滑窗口与下发摘要（随 CTSV v7 段 20 持久化）。 */
  tradeDelivered: TradeDeliveredState;
  creditsApplied: number;
  flags: number;
  localNetSinceAck: number;
  tutorialStep: number;
  firstTaxReported: boolean;
  readonly seenNewTags: Set<string>;
  readonly taxHighDays: TaxHighDays;
  readonly taxByClass: TaxRateByClass;
  readonly budgetByService: BudgetByService;
  readonly serviceGrace: ServiceGraceMap;
  simHourCount: number;
  recentBuildSpend: [number, number, number];
  demandBars: [number, number, number, number];
  localMarketSnapshot: LocalMarketSnapshot;
  clearedForestTiles: number;
  nextObjectId: number;

  readonly roads: RoadSegmentColumns;
  readonly intersections: IntersectionColumns;
  readonly intersectionOverrides: Map<number, IntersectionKind>;
  /** 还没了结的工程各自定下了哪些路口的类型（按路口中心格索引，随 CTSV v5 段 16 持久化）。 */
  readonly intersectionWorks: IntersectionWorks;
  /** 已完工的铁路段（含拆除撤销期内的）；维护费、噪音和铁路通道只看这里。 */
  readonly rails: Map<number, SyncRailSegment>;
  /** 在建的铁路段，完工后移进 `rails`；存档里两者合在一起，读档时按工程记录分开。 */
  readonly pendingRails: Map<number, SyncRailSegment>;
  /** 公交线和地铁线；正在改线的线路存新走向。 */
  readonly transitLines: Map<number, SyncTransitLine>;
  /** 改线期间的原线路（按线路编号），完工前按它运营，取消和撤销时按它还原。 */
  readonly transitLineOriginals: Map<number, SyncTransitLine>;
  /** 交通分配已发布的结果和当天的计算进度。 */
  traffic: TrafficState;
  readonly buildings: Map<number, SyncBuilding>;
  readonly buildingRuntime: Map<number, BuildingRuntimeState>;
  jobAssignments: JobAssignmentRow[];
  readonly facilities: Map<number, SyncFacilityObject>;
  readonly constructions: Map<number, SyncConstruction>;
  /**
   * 在建的路、铁轨和道路改建逐格付了多少钱（按 constructionId 索引，随 CTSV v5 段 15 持久化）。
   *
   * 几条线交叉的格子由先动工的付钱，事后从线的走向看不出是谁付的，所以动工时记下来。
   */
  readonly workLedgers: Map<number, WorkLedger>;
  /** 换等级 / 换种类在建期间的设施替换元数据（按 constructionId 索引，随 CTSV v4 段 12 持久化）。 */
  readonly pendingFacilityUpgrades: Map<number, PendingFacilityUpgrade>;
  /** 清林工程和换环岛工程清掉的格子（按 constructionId 索引，随 CTSV v5 段 17 持久化），撤销和取消时据此恢复位图。 */
  readonly clearForestConstructionTiles: Map<number, readonly number[]>;
  /** 匝道、立交、车站和线路工程关联的新清森林格与不含清林费的造价下限（用于 D8 取消对称恢复位图，随 CTSV v5 段 17 持久化）。 */
  readonly roadConstructionForestMeta: Map<number, RoadConstructionForestMeta>;
  /** 设施建造/升级工程关联的新清森林格与纯设施造价下限（用于 D8 取消对称恢复位图，随 CTSV v5 段 17 持久化）。 */
  readonly facilityConstructionForestMeta: Map<number, FacilityConstructionForestMeta>;
  /** 推土机 10 秒撤销期内的待落地“分区 + 楼”拆除批次（随 CTSV v3 持久化）。 */
  readonly pendingZoneDemolitions: Map<number, PendingZoneDemolition>;
  zonePatches: ZonePatch[];

  /** 派生网格层（读档时全量重建，不进存档）。 */
  readonly zoneGrid: Uint8Array;
  readonly densityGrid: Uint8Array;
  readonly envScoreGrid: Int16Array;
  readonly envGreenGrid: Int16Array;
  readonly envNoiseGrid: Int16Array;
  readonly envPollutionGrid: Int16Array;
  readonly envExhaustGrid: Int16Array;
  readonly waterMask: Uint8Array;
  readonly powerMask: Uint8Array;
  readonly gasMask: Uint8Array;
  readonly serviceCoverageGrid: Uint8Array;
  readonly nearbyMallMask: Uint8Array;
  readonly buildingServiceFlags: Map<number, number>;
  readonly groundRoadGrid: Uint32Array;
  readonly elevatedRoadGrid: Uint32Array;
  /** 每格上的铁路段编号（含在建）；几段共用一格时记编号最大的。 */
  readonly railGrid: Uint32Array;
  readonly intersectionGrid: Uint32Array;
  readonly buildingGrid: Uint32Array;
  readonly facilityGrid: Uint32Array;
  readonly clearedForestBits: Uint8Array;
  /** 划区时已预收清林费但尚未砍树的格子位图（防长楼或同步二次扣费）。 */
  readonly paidZoneForestBits: Uint8Array;

  roadGraph: RoadGraph;
  roadGraphDirty: boolean;
  utilitiesDirty: boolean;
  serviceCoverageDirty: boolean;
  envTerrainDirty: boolean;
  envDynamicDirty: boolean;
  nearbyMallDirty: boolean;
  zoneCandidatesDirty: boolean;
  buildingsVersion: number;
  buildingStatusVersion: number;
  buildingMetaVersion: number;
  facilitiesVersion: number;
  jobAssignmentsVersion: number;
  /** 铁路段增删改或完工时加一，铁路网分片缓存据此判断是否过期。 */
  railsVersion: number;
  /** 线路增删改时加一。 */
  transitLinesVersion: number;
  /** 交通结果发布时加一，道路负荷画面、通勤和尾气据此判断是否刷新。 */
  trafficVersion: number;
}

/** 构造空的列式路网图实例。 */
export function createEmptyRoadGraph(): RoadGraph {
  return {
    nodeCount: 0,
    nodeTile: new Uint16Array(0),
    nodeKind: new Uint8Array(0),
    nodeLayer: new Uint8Array(0),
    nodeComponent: new Int32Array(0),
    componentCount: 0,
    edgeCount: 0,
    edgeFrom: new Uint32Array(0),
    edgeTo: new Uint32Array(0),
    edgeSegmentId: new Uint32Array(0),
    edgeLength: new Uint16Array(0),
    edgeGrade: new Uint8Array(0),
    edgeLanes: new Uint8Array(0),
    edgeBaseTravelTime: new Uint32Array(0),
    edgeCurrentTravelTime: new Uint32Array(0),
    adjOffset: new Uint32Array(1),
    adjEdgeIndex: new Uint32Array(0),
    adjNeighborNode: new Uint32Array(0),
    segmentComponent: new Map<number, number>(),
  };
}

function createRoadSegmentColumns(): RoadSegmentColumns {
  return {
    count: 0,
    capacity: MAX_ROAD_SEGMENTS,
    id: new Uint32Array(MAX_ROAD_SEGMENTS),
    grade: new Uint8Array(MAX_ROAD_SEGMENTS),
    elevated: new Uint8Array(MAX_ROAD_SEGMENTS),
    status: new Uint8Array(MAX_ROAD_SEGMENTS),
    tileOffset: new Uint32Array(MAX_ROAD_SEGMENTS),
    tileCount: new Uint16Array(MAX_ROAD_SEGMENTS),
    length: new Uint16Array(MAX_ROAD_SEGMENTS),
    tilePool: new Uint16Array(MAX_ROAD_TILE_POOL),
    tilePoolUsed: 0,
    idToSlot: new Map<number, number>(),
  };
}

function createIntersectionColumns(): IntersectionColumns {
  return {
    count: 0,
    capacity: MAX_INTERSECTIONS,
    id: new Uint32Array(MAX_INTERSECTIONS),
    tileIndex: new Uint16Array(MAX_INTERSECTIONS),
    kind: new Uint8Array(MAX_INTERSECTIONS),
    userOverride: new Uint8Array(MAX_INTERSECTIONS),
    legCount: new Uint8Array(MAX_INTERSECTIONS),
    capacityPcu: new Uint16Array(MAX_INTERSECTIONS),
    idToSlot: new Map<number, number>(),
    tileToSlot: new Map<number, number>(),
  };
}

function resolveInitialHeader(options: CreateCitySimStateOptions): {
  configVersion: number;
  saveSeq: number;
  simTime: number;
  money: number;
  level: number;
  xp: number;
  creditsApplied: number;
  flags: number;
  nextObjectId: number;
} {
  return {
    configVersion: options.configVersion ?? CONFIG_VERSION,
    saveSeq: options.saveSeq ?? 0,
    simTime: options.simTime ?? 0,
    money: options.money ?? BALANCE_CONFIG_V1.money.startingMoney,
    level: options.level ?? 1,
    xp: options.xp ?? 0,
    creditsApplied: options.creditsApplied ?? 0,
    flags: options.flags ?? 0,
    nextObjectId: Math.max(1, options.nextObjectId ?? 1),
  };
}

/** 构造默认的四类正常税率档位对象。 */
export function createDefaultTaxRateByClass(): TaxRateByClass {
  return {
    residential: 'normal',
    commercial: 'normal',
    industrial: 'normal',
    agricultural: 'normal',
  };
}

/** 构造空的本城市场运行态快照。 */
export function createEmptyLocalMarketSnapshot(): LocalMarketSnapshot {
  return {
    exportSupply: {},
    unmetDemand: {},
    buildingEffectiveStarBps: new Map<number, number>(),
    buildingSolidStars: new Map<number, number>(),
    mallSurplusByStarBps: [0, 0, 0, 0],
    categorySaleRateBps: {},
  };
}

/** 为单栋建筑构造安全的默认扩展运行态（读旧 v1/v2 存档或新长楼初始化使用）。 */
export function createDefaultBuildingRuntime(
  building: Pick<SyncBuilding, 'id' | 'stars'>,
  simTimeSec = 0,
): BuildingRuntimeState {
  const starMilli = building.stars * 1_000;
  const safeSince = simTimeSec >= 0 ? simTimeSec >>> 0 : 0;
  return {
    buildingId: building.id,
    doorDir: 0,
    visualStars: building.stars,
    lowPerfDays: 0,
    flags: 0,
    densitySince: safeSince,
    starsSince: safeSince,
    visualStarSince: safeSince,
    incomeDayRing: [starMilli, starMilli, starMilli],
    satisfaction: BALANCE_CONFIG_V1.growth.satisfaction.baseScore,
    envAvg: 0,
  };
}

function createDerivedGrids() {
  return {
    zoneGrid: new Uint8Array(SIM_TILE_COUNT),
    densityGrid: new Uint8Array(SIM_TILE_COUNT),
    envScoreGrid: new Int16Array(SIM_TILE_COUNT),
    envGreenGrid: new Int16Array(SIM_TILE_COUNT),
    envNoiseGrid: new Int16Array(SIM_TILE_COUNT),
    envPollutionGrid: new Int16Array(SIM_TILE_COUNT),
    envExhaustGrid: new Int16Array(SIM_TILE_COUNT),
    waterMask: new Uint8Array(SIM_TILE_COUNT),
    powerMask: new Uint8Array(SIM_TILE_COUNT),
    gasMask: new Uint8Array(SIM_TILE_COUNT),
    serviceCoverageGrid: new Uint8Array(SIM_TILE_COUNT),
    nearbyMallMask: new Uint8Array(SIM_TILE_COUNT),
    buildingServiceFlags: new Map<number, number>(),
    groundRoadGrid: new Uint32Array(SIM_TILE_COUNT),
    elevatedRoadGrid: new Uint32Array(SIM_TILE_COUNT),
    railGrid: new Uint32Array(SIM_TILE_COUNT),
    intersectionGrid: new Uint32Array(SIM_TILE_COUNT),
    buildingGrid: new Uint32Array(SIM_TILE_COUNT),
    facilityGrid: new Uint32Array(SIM_TILE_COUNT),
    clearedForestBits: new Uint8Array(CLEARED_FOREST_BITS_BYTES),
    paidZoneForestBits: new Uint8Array(CLEARED_FOREST_BITS_BYTES),
  };
}

function createObjectCollections() {
  return {
    roads: createRoadSegmentColumns(),
    intersections: createIntersectionColumns(),
    intersectionOverrides: new Map<number, IntersectionKind>(),
    intersectionWorks: new Map() as IntersectionWorks,
    rails: new Map<number, SyncRailSegment>(),
    pendingRails: new Map<number, SyncRailSegment>(),
    transitLines: new Map<number, SyncTransitLine>(),
    transitLineOriginals: new Map<number, SyncTransitLine>(),
    traffic: createEmptyTrafficState(),
    buildings: new Map<number, SyncBuilding>(),
    buildingRuntime: new Map<number, BuildingRuntimeState>(),
    jobAssignments: [],
    facilities: new Map<number, SyncFacilityObject>(),
    constructions: new Map<number, SyncConstruction>(),
    workLedgers: new Map<number, WorkLedger>(),
    pendingFacilityUpgrades: new Map<number, PendingFacilityUpgrade>(),
    clearForestConstructionTiles: new Map<number, readonly number[]>(),
    roadConstructionForestMeta: new Map<number, RoadConstructionForestMeta>(),
    facilityConstructionForestMeta: new Map<number, FacilityConstructionForestMeta>(),
    pendingZoneDemolitions: new Map<number, PendingZoneDemolition>(),
    zonePatches: [],
  };
}

/** 创建全新的定长列式城市模拟状态。 */
export function createCitySimState(options: CreateCitySimStateOptions = {}): CitySimState {
  const header = resolveInitialHeader(options);
  return {
    ...header,
    xpTotal: options.xpTotal ?? header.xp,
    xpLevelAt: createEmptyXpLevelAt(),
    bankruptSince: null,
    bankruptDeadline: null,
    bankruptOnlineLeftSec: null,
    recentHourlyLedger: [],
    localMails: [],
    tradeDelivered: createEmptyTradeDeliveredState(),
    localNetSinceAck: 0,
    tutorialStep: 0,
    firstTaxReported: false,
    seenNewTags: new Set<string>(),
    taxHighDays: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    taxByClass: createDefaultTaxRateByClass(),
    budgetByService: createDefaultBudgetByService(),
    serviceGrace: createDefaultServiceGrace(header.level),
    simHourCount: 0,
    recentBuildSpend: [0, 0, 0],
    demandBars: [0, 0, 0, 0],
    localMarketSnapshot: createEmptyLocalMarketSnapshot(),
    clearedForestTiles: 0,

    ...createObjectCollections(),
    ...createDerivedGrids(),

    roadGraph: createEmptyRoadGraph(),
    roadGraphDirty: false,
    utilitiesDirty: true,
    serviceCoverageDirty: true,
    envTerrainDirty: true,
    envDynamicDirty: true,
    nearbyMallDirty: true,
    zoneCandidatesDirty: true,
    buildingsVersion: 0,
    buildingStatusVersion: 0,
    buildingMetaVersion: 0,
    facilitiesVersion: 0,
    jobAssignmentsVersion: 0,
    railsVersion: 0,
    transitLinesVersion: 0,
    trafficVersion: 0,
  };
}

/** 标记就业分配表已变更，失效相关列式聚合缓存。 */
export function markJobAssignmentsDirty(state: CitySimState): void {
  state.jobAssignmentsVersion += 1;
}

function isPollutingBuilding(building: Pick<SyncBuilding, 'type' | 'category'>): boolean {
  return building.type === 'industrial' || building.category === 'livestock';
}

/** 标记与道路拓扑关联的派生缓存脏位（路网图、水电、公共服务覆盖、动态环境、就近商场、长楼候选格）。 */
export function markRoadDerivedDirty(state: CitySimState): void {
  state.roadGraphDirty = true;
  state.utilitiesDirty = true;
  state.serviceCoverageDirty = true;
  state.envDynamicDirty = true;
  state.nearbyMallDirty = true;
  state.zoneCandidatesDirty = true;
}

/** 标记建筑增删或状态/密度变更触发的派生缓存脏位。 */
export function markBuildingDerivedDirty(
  state: CitySimState,
  building?: Pick<SyncBuilding, 'type' | 'category'>,
): void {
  state.buildingStatusVersion += 1;
  state.utilitiesDirty = true;
  state.serviceCoverageDirty = true;
  state.nearbyMallDirty = true;
  state.zoneCandidatesDirty = true;
  if (!building || isPollutingBuilding(building)) {
    state.envDynamicDirty = true;
  }
}

/** 标记建筑星级、密度或岗位分布等元信息已变更，失效建筑索引与就业缓存。 */
export function markBuildingMetaDirty(state: CitySimState): void {
  state.buildingMetaVersion += 1;
}

/** 标记设施增删或状态变更触发的派生缓存脏位。 */
export function markFacilityDerivedDirty(state: CitySimState): void {
  state.utilitiesDirty = true;
  state.serviceCoverageDirty = true;
  state.envDynamicDirty = true;
  state.zoneCandidatesDirty = true;
  state.facilitiesVersion += 1;
}

/** 城市升级或读旧档校准等级后，激活达到解锁等级的新服务在线等待期（已解锁项保持原进度）。 */
export function syncServiceGraceForCityLevel(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  cityLevel?: number,
): void {
  const level = cityLevel ?? state.level;
  const graceHours = config.growth.satisfaction.newServiceGraceGameHours;
  for (const key of SERVICE_GRACE_KEYS) {
    const entry = state.serviceGrace[key];
    if (!entry.unlocked && level >= SERVICE_GRACE_UNLOCK_LEVEL[key]) {
      entry.unlocked = true;
      entry.remainingOnlineHours = graceHours;
      entry.rampHours = 0;
    }
  }
}

/** 分配下一个 32 位单调递增对象编号。 */
export function allocateObjectId(state: CitySimState): number {
  const id = state.nextObjectId;
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_UINT32) {
    throw new RangeError(`Object ID allocator exhausted or invalid: ${String(id)}`);
  }
  state.nextObjectId = id + 1;
  return id;
}

function advanceObjectIdPast(state: CitySimState, id: number): void {
  if (id >= state.nextObjectId && id < MAX_UINT32) {
    state.nextObjectId = id + 1;
  }
}

function validateTileIndex(tileIndex: number): void {
  if (!Number.isSafeInteger(tileIndex) || tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) {
    throw new RangeError(`Tile index out of 256x256 bounds: ${String(tileIndex)}`);
  }
}

function validateRoadTiles(tiles: readonly number[]): void {
  if (tiles.length < 1 || tiles.length > MAX_UINT16) {
    throw new RangeError(`Road segment tile count out of range: ${String(tiles.length)}`);
  }
  for (const tile of tiles) {
    validateTileIndex(tile);
  }
}

function compactRoadTilePool(roads: RoadSegmentColumns): void {
  const scratch = new Uint16Array(roads.tilePool.length);
  let cursor = 0;
  for (let slot = 0; slot < roads.count; slot++) {
    const off = roads.tileOffset[slot] ?? 0;
    const cnt = roads.tileCount[slot] ?? 0;
    scratch.set(roads.tilePool.subarray(off, off + cnt), cursor);
    roads.tileOffset[slot] = cursor;
    cursor += cnt;
  }
  roads.tilePool.set(scratch.subarray(0, cursor), 0);
  roads.tilePoolUsed = cursor;
}

function allocRoadTilesInPool(roads: RoadSegmentColumns, tiles: readonly number[]): number {
  const needed = tiles.length;
  if (roads.tilePoolUsed + needed > roads.tilePool.length) {
    compactRoadTilePool(roads);
  }
  if (roads.tilePoolUsed + needed > roads.tilePool.length) {
    throw new RangeError(
      `Road tile pool capacity exceeded: used=${String(roads.tilePoolUsed)}, needed=${String(needed)}`,
    );
  }
  const offset = roads.tilePoolUsed;
  for (let i = 0; i < needed; i++) {
    roads.tilePool[offset + i] = tiles[i] ?? 0;
  }
  roads.tilePoolUsed += needed;
  return offset;
}

/** 向列式存储新增一条道路段并标脏路网图，返回该路段对象编号。 */
export function addRoadSegment(state: CitySimState, input: AddRoadSegmentInput): number {
  const { roads } = state;
  if (roads.count >= roads.capacity) {
    throw new RangeError(`Road segment capacity exceeded: max ${String(roads.capacity)}`);
  }
  validateRoadTiles(input.tiles);
  const id = input.id ?? allocateObjectId(state);
  if (roads.idToSlot.has(id)) {
    throw new Error(`Duplicate road segment ID: ${String(id)}`);
  }
  advanceObjectIdPast(state, id);

  const slot = roads.count;
  const offset = allocRoadTilesInPool(roads, input.tiles);
  roads.id[slot] = id;
  roads.grade[slot] = encodeRoadGrade(input.grade);
  roads.elevated[slot] = input.elevated ? 1 : 0;
  roads.status[slot] = encodeObjectStatus(input.status ?? 'active');
  roads.tileOffset[slot] = offset;
  roads.tileCount[slot] = input.tiles.length;
  roads.length[slot] = Math.min(MAX_UINT16, Math.max(1, input.length ?? input.tiles.length));
  roads.count = slot + 1;
  roads.idToSlot.set(id, slot);
  markRoadDerivedDirty(state);
  return id;
}

/** 更新既有道路段的等级、高架标志、状态或格序列并标脏路网图。 */
export function updateRoadSegment(
  state: CitySimState,
  id: number,
  patch: UpdateRoadSegmentPatch,
): boolean {
  const { roads } = state;
  const slot = roads.idToSlot.get(id);
  if (slot === undefined) return false;
  if (patch.grade !== undefined) {
    roads.grade[slot] = encodeRoadGrade(patch.grade);
  }
  if (patch.elevated !== undefined) {
    roads.elevated[slot] = patch.elevated ? 1 : 0;
  }
  if (patch.status !== undefined) {
    roads.status[slot] = encodeObjectStatus(patch.status);
  }
  if (patch.tiles !== undefined) {
    validateRoadTiles(patch.tiles);
    roads.tileOffset[slot] = allocRoadTilesInPool(roads, patch.tiles);
    roads.tileCount[slot] = patch.tiles.length;
    roads.length[slot] = Math.min(MAX_UINT16, Math.max(1, patch.length ?? patch.tiles.length));
  } else if (patch.length !== undefined) {
    roads.length[slot] = Math.min(MAX_UINT16, Math.max(1, patch.length));
  }
  markRoadDerivedDirty(state);
  return true;
}

/** 更新既有道路段的生命周期状态并标脏路网图。 */
export function setRoadSegmentStatus(
  state: CitySimState,
  id: number,
  status: ObjectStatus,
): boolean {
  return updateRoadSegment(state, id, { status });
}

/** 从列式存储 O(1) 交换删除指定道路段并标脏路网图。 */
export function removeRoadSegment(state: CitySimState, id: number): boolean {
  const { roads } = state;
  const slot = roads.idToSlot.get(id);
  if (slot === undefined) return false;

  const last = roads.count - 1;
  if (slot !== last) {
    const movedId = roads.id[last] ?? 0;
    roads.id[slot] = movedId;
    roads.grade[slot] = roads.grade[last] ?? 0;
    roads.elevated[slot] = roads.elevated[last] ?? 0;
    roads.status[slot] = roads.status[last] ?? 0;
    roads.tileOffset[slot] = roads.tileOffset[last] ?? 0;
    roads.tileCount[slot] = roads.tileCount[last] ?? 0;
    roads.length[slot] = roads.length[last] ?? 0;
    roads.idToSlot.set(movedId, slot);
  }
  roads.count = last;
  roads.idToSlot.delete(id);
  markRoadDerivedDirty(state);
  return true;
}

/** 零拷贝获取指定槽位道路段的格索引视图。 */
export function getRoadSegmentTiles(state: CitySimState, slot: number): Uint16Array {
  const { roads } = state;
  const off = roads.tileOffset[slot] ?? 0;
  const cnt = roads.tileCount[slot] ?? 0;
  return roads.tilePool.subarray(off, off + cnt);
}

/** 读取指定 ID 道路段的结构化视图。 */
export function getRoadSegment(state: CitySimState, id: number): RoadSegmentView | undefined {
  const { roads } = state;
  const slot = roads.idToSlot.get(id);
  if (slot === undefined) return undefined;
  const tileView = getRoadSegmentTiles(state, slot);
  return {
    id: roads.id[slot] ?? 0,
    grade: decodeRoadGrade(roads.grade[slot] ?? 0),
    elevated: (roads.elevated[slot] ?? 0) !== 0,
    status: decodeObjectStatus(roads.status[slot] ?? 1),
    tiles: Array.from(tileView),
    length: roads.length[slot] ?? tileView.length,
  };
}

/** 按对象编号升序导出全部道路段（用于确定性存档与同步）。 */
export function listRoadSegments(state: CitySimState): SyncRoadSegment[] {
  const { roads } = state;
  const out: SyncRoadSegment[] = [];
  for (let slot = 0; slot < roads.count; slot++) {
    const tileView = getRoadSegmentTiles(state, slot);
    out.push({
      id: roads.id[slot] ?? 0,
      grade: decodeRoadGrade(roads.grade[slot] ?? 0),
      elevated: (roads.elevated[slot] ?? 0) !== 0,
      tiles: Array.from(tileView),
      length: roads.length[slot] ?? tileView.length,
    });
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

function fillFootprintGrid(
  grid: Uint32Array,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  value: number,
): void {
  const { anchorX, anchorY, width, depth } = rect;
  for (let dy = 0; dy < depth; dy++) {
    const row = (anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < width; dx++) {
      const idx = row + anchorX + dx;
      if (idx >= 0 && idx < SIM_TILE_COUNT) {
        grid[idx] = value;
      }
    }
  }
}

function markRailDerivedDirty(state: CitySimState): void {
  state.railsVersion += 1;
  state.zoneCandidatesDirty = true;
  state.envDynamicDirty = true;
}

function stampRailTiles(state: CitySimState, rail: SyncRailSegment): void {
  for (const tile of rail.tiles) {
    if ((state.railGrid[tile] ?? 0) < rail.id) state.railGrid[tile] = rail.id;
  }
}

/** 按编号查找铁路段（含在建）。 */
export function getRailSegment(state: CitySimState, id: number): SyncRailSegment | undefined {
  return state.rails.get(id) ?? state.pendingRails.get(id);
}

/** 按对象编号升序列出全部铁路段（含在建）。 */
export function listRailSegments(state: CitySimState): SyncRailSegment[] {
  return [...state.rails.values(), ...state.pendingRails.values()].sort((a, b) => a.id - b.id);
}

/** 移除铁路段并清理其派生格层占位；与其他段共用的格子改记其余段里编号最大的。 */
export function removeRailSegment(state: CitySimState, id: number): boolean {
  const prev = getRailSegment(state, id);
  if (!prev) return false;
  state.rails.delete(id);
  state.pendingRails.delete(id);
  for (const tile of prev.tiles) {
    if (state.railGrid[tile] === id) state.railGrid[tile] = 0;
  }
  for (const rail of state.rails.values()) stampRailTiles(state, rail);
  for (const rail of state.pendingRails.values()) stampRailTiles(state, rail);
  markRailDerivedDirty(state);
  return true;
}

/** 写入或更新铁路段对象，并同步刷新铁路派生格层；`underConstruction` 为真时记为在建。 */
export function upsertRailSegment(
  state: CitySimState,
  rail: SyncRailSegment,
  underConstruction = false,
): void {
  for (const tile of rail.tiles) {
    validateTileIndex(tile);
  }
  removeRailSegment(state, rail.id);
  const stored: SyncRailSegment = { ...rail, tiles: [...rail.tiles] };
  (underConstruction ? state.pendingRails : state.rails).set(rail.id, stored);
  advanceObjectIdPast(state, rail.id);
  stampRailTiles(state, stored);
  markRailDerivedDirty(state);
}

/** 在建铁路段完工并投入使用；编号不是在建铁路段时返回 false。 */
export function completeRailSegment(state: CitySimState, id: number): boolean {
  const rail = state.pendingRails.get(id);
  if (!rail) return false;
  state.pendingRails.delete(id);
  state.rails.set(id, rail);
  markRailDerivedDirty(state);
  return true;
}

/** 写入或更新一条公交线或地铁线。 */
export function upsertTransitLine(state: CitySimState, line: SyncTransitLine): void {
  state.transitLines.set(line.id, { ...line, stops: [...line.stops], path: [...line.path] });
  advanceObjectIdPast(state, line.id);
  state.transitLinesVersion += 1;
}

/** 移除一条线，连同改线期间留着的原线路。 */
export function removeTransitLine(state: CitySimState, id: number): boolean {
  if (!state.transitLines.delete(id)) return false;
  state.transitLineOriginals.delete(id);
  state.transitLinesVersion += 1;
  return true;
}

/** 写入或更新建筑对象，并同步维护建筑派生格层。 */
export function upsertBuilding(state: CitySimState, building: SyncBuilding): void {
  const prev = state.buildings.get(building.id);
  if (prev) {
    fillFootprintGrid(state.buildingGrid, prev, 0);
    if (isPollutingBuilding(prev)) state.envDynamicDirty = true;
  }
  state.buildings.set(building.id, {
    ...building,
    residentsByEdu: [...building.residentsByEdu],
    jobsByStars: [...building.jobsByStars],
  });
  advanceObjectIdPast(state, building.id);
  fillFootprintGrid(state.buildingGrid, building, building.id);
  state.buildingsVersion += 1;
  state.buildingMetaVersion += 1;
  markBuildingDerivedDirty(state, building);
}

/** 移除建筑对象并清理其派生格层占位、扩展运行态与关联就业分配记录。 */
export function removeBuilding(state: CitySimState, id: number): boolean {
  const prev = state.buildings.get(id);
  if (!prev) return false;
  fillFootprintGrid(state.buildingGrid, prev, 0);
  state.buildings.delete(id);
  state.buildingRuntime.delete(id);
  state.buildingServiceFlags.delete(id);
  if (state.jobAssignments.length > 0) {
    state.jobAssignments = state.jobAssignments.filter(
      (row) => row.residentialId !== id && row.employerId !== id,
    );
    state.jobAssignmentsVersion += 1;
  }
  state.buildingsVersion += 1;
  state.buildingMetaVersion += 1;
  markBuildingDerivedDirty(state, prev);
  return true;
}

function isRoadBridgingFacility(facility: SyncFacilityObject): boolean {
  return (
    facility.kind === 'transport_facility' &&
    (facility.subtype === 'ramp' || facility.subtype === 'interchange')
  );
}

/** 写入或更新设施对象，若涉及匝道/立交则标脏路网图。 */
export function upsertFacility(state: CitySimState, facility: SyncFacilityObject): void {
  const prev = state.facilities.get(facility.id);
  if (prev) {
    fillFootprintGrid(state.facilityGrid, prev, 0);
    if (isRoadBridgingFacility(prev)) state.roadGraphDirty = true;
  }
  state.facilities.set(facility.id, { ...facility });
  advanceObjectIdPast(state, facility.id);
  fillFootprintGrid(state.facilityGrid, facility, facility.id);
  if (isRoadBridgingFacility(facility)) {
    state.roadGraphDirty = true;
  }
  markFacilityDerivedDirty(state);
}

/** 移除设施对象并清理其派生格层占位与关联升级替换记录。 */
export function removeFacility(state: CitySimState, id: number): boolean {
  const prev = state.facilities.get(id);
  if (!prev) return false;
  fillFootprintGrid(state.facilityGrid, prev, 0);
  state.facilities.delete(id);
  for (const [cId, pending] of state.pendingFacilityUpgrades) {
    if (pending.facilityId === id) {
      state.pendingFacilityUpgrades.delete(cId);
    }
  }
  if (isRoadBridgingFacility(prev)) {
    state.roadGraphDirty = true;
  }
  markFacilityDerivedDirty(state);
  return true;
}

/** 写入或更新在建/拆除中工程记录。 */
export function upsertConstruction(state: CitySimState, construction: SyncConstruction): void {
  state.constructions.set(construction.id, { ...construction });
  advanceObjectIdPast(state, construction.id);
}

/**
 * 移除工程记录，连同按工程编号附带的账目、森林和路口类型记录。
 *
 * 给换厂工程和还能撤销的环岛留着的格子跟着放开，长楼候选格要重新找。
 */
export function removeConstruction(state: CitySimState, id: number): boolean {
  state.workLedgers.delete(id);
  state.clearForestConstructionTiles.delete(id);
  state.roadConstructionForestMeta.delete(id);
  state.facilityConstructionForestMeta.delete(id);
  const hasReleasedJunction = dropIntersectionWorks(state.intersectionWorks, id);
  const hasReleasedPlant = state.pendingFacilityUpgrades.delete(id);
  if (hasReleasedJunction || hasReleasedPlant) state.zoneCandidatesDirty = true;
  return state.constructions.delete(id);
}

/** 判断格 `(x, y)` 是否落入在建换等级/换种类水电燃气厂的目标预留占地内（无在建换厂时 O(1) 短路）。 */
export function isTileReservedByPendingUpgrade(state: CitySimState, x: number, y: number): boolean {
  if (state.pendingFacilityUpgrades.size === 0) return false;
  for (const pending of state.pendingFacilityUpgrades.values()) {
    if (
      x >= pending.toAnchorX &&
      x < pending.toAnchorX + pending.toWidth &&
      y >= pending.toAnchorY &&
      y < pending.toAnchorY + pending.toDepth
    ) {
      return true;
    }
  }
  return false;
}

/** 按目标对象编号查找当前关联的工程记录。 */
export function findConstructionByObjectId(
  state: CitySimState,
  objectId: number,
): SyncConstruction | undefined {
  for (const item of state.constructions.values()) {
    if (item.objectId === objectId) return item;
  }
  return undefined;
}

/** 查询指定格是否已被标记为已清除森林。 */
export function isForestCleared(state: CitySimState, tileIndex: number): boolean {
  if (tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) return false;
  return ((state.clearedForestBits[tileIndex >> 3] ?? 0) & (1 << (tileIndex & 7))) !== 0;
}

/** 设置或取消指定格的已清除森林标记，并同步维护计数；位实际变化时返回 true。 */
export function setForestCleared(state: CitySimState, tileIndex: number, cleared = true): boolean {
  validateTileIndex(tileIndex);
  const byteIdx = tileIndex >> 3;
  const bitMask = 1 << (tileIndex & 7);
  const prevByte = state.clearedForestBits[byteIdx] ?? 0;
  const wasCleared = (prevByte & bitMask) !== 0;
  if (wasCleared === cleared) return false;

  if (cleared) {
    state.clearedForestBits[byteIdx] = prevByte | bitMask;
    state.clearedForestTiles += 1;
  } else {
    state.clearedForestBits[byteIdx] = prevByte & ~bitMask;
    state.clearedForestTiles = Math.max(0, state.clearedForestTiles - 1);
  }
  state.envTerrainDirty = true;
  return true;
}

function isBitSet(bits: Uint8Array, tileIndex: number): boolean {
  return ((bits[tileIndex >> 3] ?? 0) & (1 << (tileIndex & 7))) !== 0;
}

/** 将 65,536 位已清森林位图压缩为升序非重叠 RLE 段（单段长度严格 ≤ 65535）。 */
export function exportClearedForestRuns(bits: Uint8Array): ClearedForestRun[] {
  const runs: ClearedForestRun[] = [];
  let tile = 0;
  while (tile < SIM_TILE_COUNT) {
    if (!isBitSet(bits, tile)) {
      tile += 1;
      continue;
    }
    const start = tile;
    let count = 0;
    while (tile < SIM_TILE_COUNT && count < MAX_UINT16 && isBitSet(bits, tile)) {
      tile += 1;
      count += 1;
    }
    runs.push({ start, count });
  }
  return runs;
}

/** 清空位图并将升序 RLE 段应用到已清森林位图，返回累计清除格数。 */
export function applyClearedForestRuns(
  state: CitySimState,
  runs: readonly ClearedForestRun[],
): number {
  state.clearedForestBits.fill(0);
  let total = 0;
  for (const run of runs) {
    const end = Math.min(SIM_TILE_COUNT, run.start + run.count);
    for (let tile = run.start; tile < end; tile++) {
      const byteIdx = tile >> 3;
      const bitMask = 1 << (tile & 7);
      const prevByte = state.clearedForestBits[byteIdx] ?? 0;
      if ((prevByte & bitMask) === 0) {
        state.clearedForestBits[byteIdx] = prevByte | bitMask;
        total += 1;
      }
    }
  }
  state.clearedForestTiles = total;
  state.envTerrainDirty = true;
  return total;
}

/** 设置玩家在指定格子的路口类型覆写，同步更新当前路口列并标脏路网图。 */
export function setIntersectionOverride(
  state: CitySimState,
  tileIndex: number,
  kind: IntersectionKind,
): void {
  validateTileIndex(tileIndex);
  state.intersectionOverrides.set(tileIndex, kind);
  const slot = state.intersections.tileToSlot.get(tileIndex);
  if (slot !== undefined) {
    state.intersections.kind[slot] = encodeIntersectionKind(kind);
    state.intersections.userOverride[slot] = 1;
  }
  markRoadDerivedDirty(state);
}

/** 移除指定格子的路口类型覆写并标脏路网图。 */
export function clearIntersectionOverride(state: CitySimState, tileIndex: number): boolean {
  const deleted = state.intersectionOverrides.delete(tileIndex);
  if (!deleted) return false;
  const slot = state.intersections.tileToSlot.get(tileIndex);
  if (slot !== undefined) {
    state.intersections.userOverride[slot] = 0;
  }
  markRoadDerivedDirty(state);
  return true;
}

/** 读取指定格子的路口类型覆写。 */
export function getIntersectionOverride(
  state: CitySimState,
  tileIndex: number,
): IntersectionKind | undefined {
  return state.intersectionOverrides.get(tileIndex);
}

/** 读取指定格子当前派生路口列中的路口视图。 */
export function getIntersectionAtTile(
  state: CitySimState,
  tileIndex: number,
): IntersectionView | undefined {
  const { intersections } = state;
  const slot = intersections.tileToSlot.get(tileIndex);
  if (slot === undefined) return undefined;
  return {
    id: intersections.id[slot] ?? 0,
    tileIndex: intersections.tileIndex[slot] ?? 0,
    kind: decodeIntersectionKind(intersections.kind[slot] ?? 0),
    userOverride: (intersections.userOverride[slot] ?? 0) !== 0,
    legCount: intersections.legCount[slot] ?? 0,
    capacityPcu: intersections.capacityPcu[slot] ?? 0,
  };
}

/** 从 `state.zonePatches` 全量重建派生网格 `zoneGrid` 与 `densityGrid`。 */
export function rebuildZoneGrids(state: CitySimState): void {
  state.zoneGrid.fill(0);
  state.densityGrid.fill(0);
  for (const patch of state.zonePatches) {
    const zCode = encodeZoneType(patch.zone);
    const dCode = encodeDensityTier(patch.densityCap);
    const start = Math.max(0, patch.start);
    const end = Math.min(SIM_TILE_COUNT, patch.start + patch.count);
    if (start < end) {
      state.zoneGrid.fill(zCode, start, end);
      state.densityGrid.fill(dCode, start, end);
    }
  }
  state.zoneCandidatesDirty = true;
  state.utilitiesDirty = true;
}

/** 将当前 `zoneGrid` 与 `densityGrid` 压缩为规范化 RLE 段并写回 `state.zonePatches`。 */
export function syncZonePatchesFromGrids(state: CitySimState): ZonePatch[] {
  const patches: ZonePatch[] = [];
  let i = 0;
  while (i < SIM_TILE_COUNT) {
    const zCode = state.zoneGrid[i] ?? 0;
    if (zCode === 0) {
      i += 1;
      continue;
    }
    const dCode = state.densityGrid[i] ?? 0;
    let end = i + 1;
    while (
      end < SIM_TILE_COUNT &&
      state.zoneGrid[end] === zCode &&
      state.densityGrid[end] === dCode
    ) {
      end += 1;
    }
    patches.push({
      start: i,
      count: end - i,
      zone: decodeZoneType(zCode),
      densityCap: decodeDensityTier(dCode),
    });
    i = end;
  }
  state.zonePatches = patches;
  state.zoneCandidatesDirty = true;
  state.utilitiesDirty = true;
  return patches;
}

function readNormalizedZoneDensity(
  state: CitySimState,
  tileIndex: number,
): { readonly zCode: number; readonly dCode: number } {
  const zCode = state.zoneGrid[tileIndex] ?? 0;
  return { zCode, dCode: zCode === 0 ? 0 : (state.densityGrid[tileIndex] ?? 0) };
}

function scanDeltaZonePatchRun(
  state: CitySimState,
  sorted: readonly number[],
  startCursor: number,
  startTile: number,
  target: { readonly zCode: number; readonly dCode: number },
): { readonly nextCursor: number; readonly lastTile: number } {
  let cursor = startCursor;
  let last = startTile;
  while (cursor < sorted.length) {
    const next = sorted[cursor] ?? -1;
    if (next === last) {
      cursor += 1;
      continue;
    }
    if (next !== last + 1 || next >= SIM_TILE_COUNT) break;
    const nd = readNormalizedZoneDensity(state, next);
    if (nd.zCode !== target.zCode || nd.dCode !== target.dCode) break;
    last = next;
    cursor += 1;
  }
  return { nextCursor: cursor, lastTile: last };
}

/** 按指定变更格索引集合生成最小增量 RLE 分区补丁（包含退回空地时的 `{ zone: 'none', densityCap: 'low' }` 段）。 */
export function buildDeltaZonePatches(
  state: CitySimState,
  tileIndices: readonly number[],
): ZonePatch[] {
  if (tileIndices.length === 0) return [];
  const sorted = [...tileIndices].sort((a, b) => a - b);
  const patches: ZonePatch[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i] ?? -1;
    i += 1;
    if (start < 0 || start >= SIM_TILE_COUNT) continue;
    const head = readNormalizedZoneDensity(state, start);
    const run = scanDeltaZonePatchRun(state, sorted, i, start, head);
    i = run.nextCursor;
    patches.push({
      start,
      count: run.lastTile - start + 1,
      zone: decodeZoneType(head.zCode),
      densityCap: decodeDensityTier(head.dCode),
    });
  }
  return patches;
}

/** 查询指定格是否已在划区时预付清森林费。 */
export function isZoneForestPaid(state: CitySimState, tileIndex: number): boolean {
  if (tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) return false;
  return ((state.paidZoneForestBits[tileIndex >> 3] ?? 0) & (1 << (tileIndex & 7))) !== 0;
}

/** 设置或取消指定格的划区预付清林费标记，位实际变化时返回 true。 */
export function setZoneForestPaid(state: CitySimState, tileIndex: number, paid = true): boolean {
  validateTileIndex(tileIndex);
  const byteIdx = tileIndex >> 3;
  const bitMask = 1 << (tileIndex & 7);
  const prevByte = state.paidZoneForestBits[byteIdx] ?? 0;
  const wasPaid = (prevByte & bitMask) !== 0;
  if (wasPaid === paid) return false;
  state.paidZoneForestBits[byteIdx] = paid ? prevByte | bitMask : prevByte & ~bitMask;
  return true;
}

/** 将工具标签标记为已查看（消除建造托盘“新”徽标）。 */
export function markSeenNewTag(state: CitySimState, tag: string): boolean {
  if (state.seenNewTags.has(tag)) return false;
  state.seenNewTags.add(tag);
  return true;
}
