/** 执行拆除：选中对象进入 10 秒撤销窗口，窗口过后由调度器正式移除。 */

import type { SyncRailSegment, SyncTransitLine } from '@city-link/protocol';
import { beginPaidAction, changeBuildingsStatus, recordConstruction } from './action-helpers';
import type { ActionContext } from './action-helpers';
import { createEmptyUndoRecord, toSyncRoad } from './action-types';
import type {
  CommitActionResult,
  FacilityStatusSnapshot,
  RailUndoSnapshot,
  RoadUndoSnapshot,
  TransitLineUndoSnapshot,
} from './action-types';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { DemolishPreview, RailSection, RoadSection } from './demolish-planner';
import type { LineCut } from './line-sections';
import { planRailCuts } from './rail-sections';
import { planRoadCuts } from './road-sections';
import {
  addRoadSegment,
  allocateObjectId,
  getRoadSegment,
  markFacilityDerivedDirty,
  removeRailSegment,
  removeRoadSegment,
  setRoadSegmentStatus,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
import type { CitySimState, RoadSegmentView } from './sim-state';
import { settleTransitLine } from './transit-lifecycle';

function recordDemolition(ctx: ActionContext, objectId: number): void {
  recordConstruction(ctx, {
    objectId,
    kind: 'demolish',
    fromLevel: 1,
    toLevel: 0,
    paid: 0,
    durationSec: 0,
  });
}

/** 把一条路换成切开后的几截，要拆的几截进入撤销窗口。 */
function splitRoad(
  ctx: ActionContext,
  { line, pieces }: LineCut<RoadSegmentView>,
): RoadUndoSnapshot[] {
  removeRoadSegment(ctx.state, line.id);
  ctx.syncDelta.roadsRemove.push(line.id);
  const pieceSnapshots = pieces.map(({ tiles, removed }): RoadUndoSnapshot => {
    const id = addRoadSegment(ctx.state, {
      grade: line.grade,
      elevated: line.elevated,
      tiles,
      status: removed ? 'demolishing' : 'active',
    });
    const piece = getRoadSegment(ctx.state, id);
    if (piece) ctx.syncDelta.roadsUpsert.push(toSyncRoad(piece));
    if (removed) recordDemolition(ctx, id);
    return { id, existed: false };
  });
  return [{ id: line.id, existed: true, previous: line }, ...pieceSnapshots];
}

function demolishRoads(ctx: ActionContext, sections: readonly RoadSection[]): RoadUndoSnapshot[] {
  return planRoadCuts(ctx.state, sections).flatMap((cut) => {
    if (cut.pieces.length > 1) return splitRoad(ctx, cut);
    const { line } = cut;
    setRoadSegmentStatus(ctx.state, line.id, 'demolishing');
    recordDemolition(ctx, line.id);
    return [{ id: line.id, existed: true, previous: line }];
  });
}

function demolishFacilities(
  ctx: ActionContext,
  facilityIds: readonly number[],
): FacilityStatusSnapshot[] {
  const snapshots: FacilityStatusSnapshot[] = [];
  for (const id of facilityIds) {
    const facility = ctx.state.facilities.get(id);
    if (!facility) continue;
    snapshots.push({ id, existed: true, previousStatus: facility.status });
    facility.status = 'demolishing';
    markFacilityDerivedDirty(ctx.state);
    recordDemolition(ctx, id);
    ctx.syncDelta.objectsUpsert.push({ ...facility });
  }
  return snapshots;
}

/** 线路在撤销窗口内照常运营，所以只改状态，走向和站都留着。 */
function demolishTransitLines(
  ctx: ActionContext,
  lineIds: readonly number[],
): TransitLineUndoSnapshot[] {
  const snapshots: TransitLineUndoSnapshot[] = [];
  for (const id of lineIds) {
    const line = ctx.state.transitLines.get(id);
    if (!line) continue;
    settleTransitLine(ctx.state, id);
    const demolishing: SyncTransitLine = { ...line, status: 'demolishing' };
    upsertTransitLine(ctx.state, demolishing);
    ctx.syncDelta.transitLinesUpsert.push(demolishing);
    snapshots.push({ id, existed: true });
    recordDemolition(ctx, id);
  }
  return snapshots;
}

/** 把一条铁轨换成切开后的几截，要拆的几截进入撤销窗口。 */
function splitRail(
  ctx: ActionContext,
  { line, pieces }: LineCut<SyncRailSegment>,
): RailUndoSnapshot[] {
  removeRailSegment(ctx.state, line.id);
  ctx.syncDelta.railsRemove.push(line.id);
  const pieceSnapshots = pieces.map(({ tiles, removed }): RailUndoSnapshot => {
    const piece = { id: allocateObjectId(ctx.state), tiles: [...tiles], length: tiles.length };
    upsertRailSegment(ctx.state, piece);
    ctx.syncDelta.railsUpsert.push(piece);
    if (removed) recordDemolition(ctx, piece.id);
    return { id: piece.id };
  });
  return [{ id: line.id, previous: line }, ...pieceSnapshots];
}

/** 整条拆的铁轨也留快照：撤销时要按它重画铁轨占的格子。 */
function demolishRails(ctx: ActionContext, sections: readonly RailSection[]): RailUndoSnapshot[] {
  return planRailCuts(ctx.state, sections).flatMap((cut) => {
    if (cut.pieces.length > 1) return splitRail(ctx, cut);
    const { line } = cut;
    recordDemolition(ctx, line.id);
    return [{ id: line.id, previous: line }];
  });
}

/**
 * 执行拆除（免费且负资金可用）：选中对象 10 秒内保持生效并支持一键撤销。
 */
export function commitDemolish(
  state: CitySimState,
  preview: DemolishPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitActionResult {
  if (!preview.valid) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const { batchId, ...ctx } = beginPaidAction(state, 0, nowMs, config);
  const roadSnapshots = demolishRoads(ctx, preview.roadSections ?? []);
  const railSnapshots = demolishRails(ctx, preview.railSections ?? []);
  const transitLineSnapshots = demolishTransitLines(ctx, preview.transitLineIds ?? []);
  const facilitySnapshots = demolishFacilities(ctx, preview.facilityIds);
  const buildingSnapshots = changeBuildingsStatus(ctx, preview.buildingIds, 'demolishing');
  for (const { id } of buildingSnapshots) recordDemolition(ctx, id);

  return {
    ok: true,
    batchId,
    createdConstructionIds: ctx.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    undoRecord: {
      ...createEmptyUndoRecord(
        batchId,
        'demolish',
        { startedAt: nowMs, undoUntil: ctx.undoUntil, paid: 0 },
        ctx.createdConstructionIds,
      ),
      roadSnapshots,
      railSnapshots,
      transitLineSnapshots,
      facilitySnapshots,
      buildingSnapshots,
    },
    syncDelta: ctx.syncDelta,
  };
}
