/** 建造、拆除、撤销和取消动作共用的结果、同步增量与撤销记录结构。 */

import type {
  ObjectStatus,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { IntersectionKind, JobAssignmentRow } from './codec-sections';
import type { KeptTileCharge } from './kept-charges';
import type { RailPlanErrorCode } from './rail-planner';
import type { RailStationErrorCode } from './rail-station-planner';
import type { RoadPlanErrorCode } from './road-planner';
import type { RoundaboutSiteReason } from './roundabout-site';
import type { RoadSegmentView } from './sim-state';
import type { TransitPlanErrorCode } from './transit-plan';

export type { KeptTileCharge, KeptTileLayer } from './kept-charges';

/** 单次操作产出的同步增量包（字段与 `SyncChanges` 对齐，可直接喂给离线同步队列）。 */
export interface SimSyncDelta {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  readonly roadsUpsert: SyncRoadSegment[];
  readonly roadsRemove: number[];
  /** 没有动到铁轨的操作可以不带。 */
  readonly railsUpsert?: SyncRailSegment[];
  readonly railsRemove?: number[];
  /** 没有动到公交线和地铁线的操作可以不带。 */
  readonly transitLinesUpsert?: SyncTransitLine[];
  readonly transitLinesRemove?: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly constructionsUpsert: SyncConstruction[];
  readonly cancelledConstructionIds: number[];
  readonly clearedForestTiles: number;
  /** 本次撤销/取消实际回滚恢复的森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  readonly rolledBackForestTiles?: number;
  /** 本次取消没有退的钱留在哪些格子上（仅本地未发队列合并使用，不发往服务端）。 */
  readonly keptCharges?: readonly KeptTileCharge[];
}

/** 执行动作过程中逐步填写的同步增量包。 */
export type MutableSyncDelta = {
  -readonly [K in keyof SimSyncDelta]: SimSyncDelta[K];
} & {
  railsUpsert: SyncRailSegment[];
  railsRemove: number[];
  transitLinesUpsert: SyncTransitLine[];
  transitLinesRemove: number[];
};

/** 道路段撤销快照。 */
export interface RoadUndoSnapshot {
  readonly id: number;
  readonly existed: boolean;
  readonly previous?: RoadSegmentView;
}

/** 铁轨段撤销快照；没有 `previous` 的是本次操作产生的铁轨段。 */
export interface RailUndoSnapshot {
  readonly id: number;
  readonly previous?: SyncRailSegment;
}

/** 线路撤销快照；原走向在改线期间由城市状态保存，这里只区分是新造的还是原来就有的。 */
export interface TransitLineUndoSnapshot {
  readonly id: number;
  readonly existed: boolean;
}

/** 建筑状态撤销快照。 */
export interface BuildingStatusSnapshot {
  readonly id: number;
  readonly previousStatus: ObjectStatus;
  readonly previousStatusSince: number;
  readonly previousResidentsByEdu?: [number, number, number, number];
  readonly previousJobsByStars?: [number, number, number, number];
  readonly previousJobAssignments?: JobAssignmentRow[];
}

/** 设施状态撤销快照。 */
export interface FacilityStatusSnapshot {
  readonly id: number;
  readonly existed: boolean;
  readonly previousStatus?: ObjectStatus;
}

/** 可在 10 秒窗口内 100% 恢复的完整撤销记录；路口原来的类型记在城市状态的 `intersectionWorks` 里。 */
export interface UndoRecord {
  readonly batchId: number;
  readonly actionKind:
    | 'road_plan'
    | 'rail_plan'
    | 'rail_station'
    | 'transit_line'
    | 'clear_forest'
    | 'intersection'
    | 'demolish';
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly createdConstructionIds: readonly number[];
  readonly roadSnapshots: readonly RoadUndoSnapshot[];
  readonly railSnapshots: readonly RailUndoSnapshot[];
  readonly transitLineSnapshots: readonly TransitLineUndoSnapshot[];
  readonly facilitySnapshots: readonly FacilityStatusSnapshot[];
  readonly buildingSnapshots: readonly BuildingStatusSnapshot[];
  readonly clearedForestTiles: readonly number[];
}

/** 执行动作失败返回类型。 */
export interface ActionFailure {
  readonly ok: false;
  readonly errorCode:
    | 'INVALID_PLAN'
    | 'LEVEL_LOCKED'
    | 'INSUFFICIENT_FUNDS'
    | 'UNDO_EXPIRED'
    | 'UNDO_NOT_APPLICABLE'
    | 'CONSTRUCTION_NOT_FOUND'
    | 'CANNOT_CANCEL_DEMOLISH'
    | 'CONSTRUCTION_ALREADY_FINISHED'
    | 'INTERSECTION_NOT_FOUND'
    | 'INTERSECTION_BUSY'
    | 'ROUNDABOUT_BLOCKED';
  readonly requiredMoney?: number;
  readonly shortfall?: number;
  readonly planErrorCodes?: readonly (
    RoadPlanErrorCode | RailPlanErrorCode | RailStationErrorCode | TransitPlanErrorCode
  )[];
  /** `ROUNDABOUT_BLOCKED` 时放不下环岛的原因。 */
  readonly siteReason?: RoundaboutSiteReason;
}

/** 提交建造/清森林/拆除成功返回类型。 */
export interface CommitActionSuccess {
  readonly ok: true;
  readonly batchId: number;
  readonly createdConstructionIds: readonly number[];
  readonly createdRoadIds: readonly number[];
  readonly createdFacilityIds: readonly number[];
  readonly undoRecord: UndoRecord;
  readonly syncDelta: SimSyncDelta;
}

export type CommitActionResult = CommitActionSuccess | ActionFailure;

/** 10 秒撤销成功返回类型。 */
export interface UndoSuccess {
  readonly ok: true;
  readonly refunded: number;
  readonly syncDelta: SimSyncDelta;
}

export type UndoResult = UndoSuccess | ActionFailure;

/** 工地取消成功返回类型。 */
export interface CancelConstructionSuccess {
  readonly ok: true;
  readonly constructionId: number;
  readonly objectId: number;
  readonly refunded: number;
  readonly fullRefund: boolean;
  readonly syncDelta: SimSyncDelta;
}

export type CancelConstructionResult = CancelConstructionSuccess | ActionFailure;

/** E8 换路口开工成功返回类型。 */
export interface ToggleIntersectionSuccess extends CommitActionSuccess {
  /** 路口的中心格。 */
  readonly tileIndex: number;
  readonly previousKind: IntersectionKind;
  readonly nextKind: IntersectionKind;
  readonly cost: number;
  /** 换好的时刻；占地上没有楼时就是开工的时刻。 */
  readonly finishAt: number;
}

export type ToggleIntersectionResult = ToggleIntersectionSuccess | ActionFailure;

/** 创建空的同步增量包。 */
export function createEmptySyncDelta(): MutableSyncDelta {
  return {
    moneyDelta: 0,
    expenseReported: 0,
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    transitLinesUpsert: [],
    transitLinesRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    cancelledConstructionIds: [],
    clearedForestTiles: 0,
  };
}

/** 创建没有任何快照的撤销记录。 */
export function createEmptyUndoRecord(
  batchId: number,
  actionKind: UndoRecord['actionKind'],
  timing: { startedAt: number; undoUntil: number; paid: number },
  createdConstructionIds: readonly number[],
): UndoRecord {
  return {
    batchId,
    actionKind,
    startedAt: timing.startedAt,
    undoUntil: timing.undoUntil,
    paid: timing.paid,
    createdConstructionIds,
    roadSnapshots: [],
    railSnapshots: [],
    transitLineSnapshots: [],
    facilitySnapshots: [],
    buildingSnapshots: [],
    clearedForestTiles: [],
  };
}

/** 把道路段视图转换为同步上报结构。 */
export function toSyncRoad(seg: RoadSegmentView): SyncRoadSegment {
  return {
    id: seg.id,
    grade: seg.grade,
    elevated: seg.elevated,
    tiles: [...seg.tiles],
    length: seg.length,
  };
}
