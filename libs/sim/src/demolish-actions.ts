/** 执行拆除：选中对象进入 10 秒撤销窗口，窗口过后由调度器正式移除。 */

import type { SyncRailSegment, SyncTransitLine } from '@city-link/protocol';
import { beginPaidAction, changeBuildingsStatus, recordConstruction } from './action-helpers';
import type { ActionContext } from './action-helpers';
import { createEmptyUndoRecord } from './action-types';
import type {
  CommitActionResult,
  FacilityStatusSnapshot,
  RailUndoSnapshot,
  RoadUndoSnapshot,
  TransitLineUndoSnapshot,
} from './action-types';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { DemolishPreview, RailSection } from './demolish-planner';
import {
  allocateObjectId,
  getRoadSegment,
  markFacilityDerivedDirty,
  removeRailSegment,
  setRoadSegmentStatus,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
import type { CitySimState } from './sim-state';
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

function demolishRoads(ctx: ActionContext, roadIds: readonly number[]): RoadUndoSnapshot[] {
  const snapshots: RoadUndoSnapshot[] = [];
  for (const id of roadIds) {
    const previous = getRoadSegment(ctx.state, id);
    if (!previous) continue;
    snapshots.push({ id, existed: true, previous });
    setRoadSegmentStatus(ctx.state, id, 'demolishing');
    recordDemolition(ctx, id);
  }
  return snapshots;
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

interface RailPiece {
  readonly tiles: number[];
  readonly demolished: boolean;
}

/** 把一段铁轨切成要拆的和留下的几截，相邻两截共用交汇点那一格。 */
function cutRailPieces(rail: SyncRailSegment, sections: readonly RailSection[]): RailPiece[] {
  const pieces: RailPiece[] = [];
  let keptFrom = 0;
  for (const { startIndex, endIndex } of sections) {
    if (startIndex > keptFrom) {
      pieces.push({ tiles: rail.tiles.slice(keptFrom, startIndex + 1), demolished: false });
    }
    pieces.push({ tiles: rail.tiles.slice(startIndex, endIndex + 1), demolished: true });
    keptFrom = endIndex;
  }
  if (keptFrom < rail.tiles.length - 1) {
    pieces.push({ tiles: rail.tiles.slice(keptFrom), demolished: false });
  }
  return pieces;
}

function demolishRailSections(
  ctx: ActionContext,
  rail: SyncRailSegment,
  sections: readonly RailSection[],
): RailUndoSnapshot[] {
  const pieces = cutRailPieces(rail, sections);
  if (pieces.length === 1) {
    recordDemolition(ctx, rail.id);
    return [];
  }
  const snapshots: RailUndoSnapshot[] = [{ id: rail.id, previous: rail }];
  removeRailSegment(ctx.state, rail.id);
  ctx.syncDelta.railsRemove.push(rail.id);
  for (const { tiles, demolished } of pieces) {
    const piece: SyncRailSegment = {
      id: allocateObjectId(ctx.state),
      tiles,
      length: tiles.length,
    };
    upsertRailSegment(ctx.state, piece);
    ctx.syncDelta.railsUpsert.push(piece);
    snapshots.push({ id: piece.id });
    if (demolished) recordDemolition(ctx, piece.id);
  }
  return snapshots;
}

function demolishRails(ctx: ActionContext, sections: readonly RailSection[]): RailUndoSnapshot[] {
  const sectionsByRail = new Map<number, RailSection[]>();
  for (const section of sections) {
    const group = sectionsByRail.get(section.railId);
    if (group) group.push(section);
    else sectionsByRail.set(section.railId, [section]);
  }
  const snapshots: RailUndoSnapshot[] = [];
  for (const [railId, group] of sectionsByRail) {
    const rail = ctx.state.rails.get(railId);
    if (rail) snapshots.push(...demolishRailSections(ctx, rail, group));
  }
  return snapshots;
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
  const roadSnapshots = demolishRoads(ctx, preview.roadSegmentIds);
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
