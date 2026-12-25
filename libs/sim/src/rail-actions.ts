/** 执行铺轨和建火车站：扣款、开工、清林、征收，并生成 10 秒撤销记录。 */

import type { SyncFacilityObject, SyncRailSegment } from '@city-link/protocol';
import {
  applyClearance,
  beginPaidAction,
  checkActionFunds,
  recordBuildConstruction,
  recordTrackConstruction,
} from './action-helpers';
import type { ActionContext } from './action-helpers';
import { createEmptyUndoRecord } from './action-types';
import type { ActionFailure, CommitActionSuccess, UndoRecord } from './action-types';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { RailPlanPreview } from './rail-planner';
import type { RailStationPreview } from './rail-station-planner';
import { allocateObjectId, upsertFacility, upsertRailSegment } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { RAIL_LEVEL_CODE } from './work-ledger';

/** 铺轨成功返回类型。 */
export interface CommitRailPlanSuccess extends CommitActionSuccess {
  readonly createdRailIds: readonly number[];
}

export type CommitRailPlanResult = CommitRailPlanSuccess | ActionFailure;

export type CommitRailStationResult = CommitActionSuccess | ActionFailure;

function checkPreview(
  state: CitySimState,
  preview: RailPlanPreview | RailStationPreview,
): ActionFailure | undefined {
  if (state.level < preview.requiredLevel) return { ok: false, errorCode: 'LEVEL_LOCKED' };
  if (!preview.valid) {
    return { ok: false, errorCode: 'INVALID_PLAN', planErrorCodes: preview.errorCodes };
  }
  return checkActionFunds(state, preview.totalCost);
}

/** 清林、征收，并组装撤销记录和返回值。 */
function finishBuild(
  ctx: ActionContext & { readonly batchId: number },
  terrain: SimTerrainView,
  preview: RailPlanPreview | RailStationPreview,
  record: Pick<UndoRecord, 'actionKind'> &
    Partial<Pick<UndoRecord, 'railSnapshots' | 'facilitySnapshots'>>,
): CommitActionSuccess {
  const { actionKind, ...snapshots } = record;
  const clearance = applyClearance(ctx, terrain, preview);
  return {
    ok: true,
    batchId: ctx.batchId,
    createdConstructionIds: ctx.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: (snapshots.facilitySnapshots ?? []).map(({ id }) => id),
    undoRecord: {
      ...createEmptyUndoRecord(
        ctx.batchId,
        actionKind,
        { startedAt: ctx.nowMs, undoUntil: ctx.undoUntil, paid: preview.totalCost },
        ctx.createdConstructionIds,
      ),
      ...snapshots,
      ...clearance,
    },
    syncDelta: ctx.syncDelta,
  };
}

/** 执行铺轨预览：每段新铁轨各成一个铁轨段和一个工地。 */
export function commitRailPlan(
  state: CitySimState,
  terrain: SimTerrainView,
  preview: RailPlanPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitRailPlanResult {
  const failure = checkPreview(state, preview);
  if (failure) return failure;

  const ctx = beginPaidAction(state, preview.totalCost, nowMs, config);
  const createdRailIds: number[] = [];
  for (const { tiles, charges, clearedForestTiles, durationSec } of preview.runs) {
    const rail: SyncRailSegment = {
      id: allocateObjectId(state),
      tiles: [...tiles],
      length: tiles.length,
    };
    upsertRailSegment(state, rail, true);
    createdRailIds.push(rail.id);
    ctx.syncDelta.railsUpsert.push(rail);
    recordTrackConstruction(
      ctx,
      { objectId: rail.id, toLevel: 1, clearedForestTiles, durationSec },
      { level: RAIL_LEVEL_CODE, charges },
    );
  }
  const result = finishBuild(ctx, terrain, preview, {
    actionKind: 'rail_plan',
    railSnapshots: createdRailIds.map((id) => ({ id })),
  });
  return { ...result, createdRailIds };
}

/** 执行放置车站预览。 */
export function commitRailStation(
  state: CitySimState,
  terrain: SimTerrainView,
  preview: RailStationPreview,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitRailStationResult {
  const failure = checkPreview(state, preview);
  if (failure) return failure;

  const ctx = beginPaidAction(state, preview.totalCost, nowMs, config);
  const facility: SyncFacilityObject = {
    id: allocateObjectId(state),
    kind: 'transport_facility',
    subtype: preview.kind,
    level: 1,
    ...preview.rect,
    status: 'constructing',
    startedAt: nowMs,
    finishAt: nowMs + preview.durationSec * 1_000,
  };
  upsertFacility(state, facility);
  ctx.syncDelta.objectsUpsert.push(facility);
  recordBuildConstruction(ctx, {
    objectId: facility.id,
    toLevel: 1,
    buildCost: preview.buildCost,
    clearedForestTiles: preview.clearedForestTiles,
    durationSec: preview.durationSec,
  });
  return finishBuild(ctx, terrain, preview, {
    actionKind: 'rail_station',
    facilitySnapshots: [{ id: facility.id, existed: false }],
  });
}
