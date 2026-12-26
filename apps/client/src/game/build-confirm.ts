/** 确认建造：把当前草稿提交给模拟层，留下撤销记录并上报。 */

import {
  type ActionFailure,
  applyZoneBrush,
  canAffordCityAction,
  type CitySimState,
  commitClearForest,
  commitFacilityBrush,
  commitPlaceFacility,
  commitRailPlan,
  commitRailStation,
  commitRoadPlan,
  type CommitActionSuccess,
  commitTransitLine,
  type FacilitySyncDelta,
  type FacilityUndoRecord,
} from '@city-link/sim';
import {
  buildFacilityBrushInput,
  buildFacilityPlaceInput,
  buildZoneBrushInput,
  recomputeAreaPreviews,
} from './build-area-draft';
import {
  collectRailPlanTiles,
  collectRailStationTiles,
  collectRoadPlanTiles,
  collectTransitPlanTiles,
} from './build-dirty-tiles';
import {
  collectFacilityBrushDirtyTiles,
  collectFacilityPlaceDirtyTiles,
  facilitySyncDeltaToBatchInput,
} from './build-facility-helpers';
import { toActionFailure } from './build-failure';
import { recomputePathPreview } from './build-path-draft';
import {
  type BuildRuntime,
  clearDraftState,
  dispatchSyncBatch,
  dispatchSyncDelta,
  finalizeMutation,
} from './build-runtime';
import { recomputeBusPreview } from './build-transit-draft';
import type { BuildConfirmResult } from './build-types';
import { collectZoneAndBuildingDirtyTiles } from './build-zone-helpers';

/** 能直接提交的草稿：提交前收集要重画的格子、核验费用，再执行。 */
interface PendingCommit {
  readonly dirtyTiles: number[];
  readonly totalCost: number;
  readonly run: () => CommitActionSuccess | ActionFailure;
}

function checkAffordability(money: number, cost: number): ActionFailure | null {
  if (canAffordCityAction(money, cost)) return null;
  return {
    ok: false,
    errorCode: 'INSUFFICIENT_FUNDS',
    requiredMoney: cost,
    shortfall: cost - money,
  };
}

function planTransitCommit(
  rt: BuildRuntime,
  state: CitySimState,
  nowMs: number,
): PendingCommit | null {
  const plan = rt.busPreview ?? rt.metroPreview;
  if (!plan) return null;
  return {
    dirtyTiles: collectTransitPlanTiles(state, plan),
    totalCost: plan.totalCost,
    run: () =>
      commitTransitLine(state, rt.session.getTerrainView(), plan, nowMs, rt.session.getConfig()),
  };
}

/** 按最新的城市重算草稿，再取出对应的提交；没有草稿时返回 null。 */
function planCommit(rt: BuildRuntime, nowMs: number): PendingCommit | null {
  const state = rt.session.getState();
  const terrain = rt.session.getTerrainView();
  const config = rt.session.getConfig();
  recomputePathPreview(rt);
  recomputeBusPreview(rt);
  recomputeAreaPreviews(rt);
  const { roadPreview, railPreview, railStationPreview, clearForestPreview } = rt;
  if (roadPreview) {
    return {
      dirtyTiles: collectRoadPlanTiles(state, roadPreview),
      totalCost: roadPreview.totalCost,
      run: () => commitRoadPlan(state, terrain, roadPreview, nowMs, config),
    };
  }
  if (railPreview) {
    return {
      dirtyTiles: collectRailPlanTiles(state, railPreview),
      totalCost: railPreview.totalCost,
      run: () => commitRailPlan(state, terrain, railPreview, nowMs, config),
    };
  }
  if (railStationPreview) {
    return {
      dirtyTiles: collectRailStationTiles(state, railStationPreview),
      totalCost: railStationPreview.totalCost,
      run: () => commitRailStation(state, terrain, railStationPreview, nowMs, config),
    };
  }
  if (clearForestPreview) {
    return {
      dirtyTiles: [...clearForestPreview.forestTiles],
      totalCost: clearForestPreview.totalCost,
      run: () => commitClearForest(state, terrain, clearForestPreview, nowMs, config),
    };
  }
  return planTransitCommit(rt, state, nowMs);
}

/**
 * 完成一次由 `UndoRecord` 撤销的操作：记下撤销、清草稿、重画并上报。
 *
 * 路口可能当场换好，绿岛的树算进环境分，所以换路口后马上重算环境。
 */
export function finishCommittedAction(
  rt: BuildRuntime,
  result: CommitActionSuccess,
  dirtyTiles: readonly number[],
  nowMs: number,
): void {
  const { undoRecord, syncDelta } = result;
  rt.activeUndo = { kind: 'action', record: undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, {
    refreshDerived: undoRecord.actionKind === 'intersection',
  });
  dispatchSyncDelta(rt, syncDelta);
}

function checkAreaPreviewFunds(
  rt: BuildRuntime,
  preview: { readonly totalCost: number } | null,
  nowMs: number,
): ActionFailure | null {
  if (!preview) return null;
  const failure = checkAffordability(rt.session.getState().money, preview.totalCost);
  if (failure) rt.publish(nowMs);
  return failure;
}

function confirmZoneBrush(rt: BuildRuntime, nowMs: number): BuildConfirmResult | null {
  const input = buildZoneBrushInput(rt);
  if (!input) return null;
  const { session } = rt;
  const state = session.getState();
  recomputeAreaPreviews(rt);
  const fundsFailure = checkAreaPreviewFunds(rt, rt.zonePreview, nowMs);
  if (fundsFailure) return fundsFailure;
  const result = applyZoneBrush(state, session.getTerrainView(), input, nowMs, session.getConfig());
  if (!result.ok) {
    recomputeAreaPreviews(rt);
    rt.publish(nowMs);
    return toActionFailure(result);
  }
  const { preview, undoHandle, syncDelta } = result;
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(
    state,
    preview.tileIndices,
    preview.expropriatedBuildingIds,
  );
  rt.activeUndo = { kind: 'zone', handle: undoHandle };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { zoneChanged: true });
  dispatchSyncDelta(rt, syncDelta);
  return {
    ok: true,
    batchId: undoHandle.batchId,
    kind: 'zone',
    createdConstructionIds: [],
    createdRoadIds: [],
    createdFacilityIds: [],
    preview,
    syncDelta,
  };
}

/** 完成一次由 `FacilityUndoRecord` 撤销的操作。 */
export function finishFacilityAction(
  rt: BuildRuntime,
  result: { readonly undoRecord: FacilityUndoRecord; readonly syncDelta: FacilitySyncDelta },
  dirtyTiles: readonly number[],
  nowMs: number,
): void {
  rt.activeUndo = { kind: 'facility', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta));
}

function confirmPlaceFacility(rt: BuildRuntime, nowMs: number): BuildConfirmResult | null {
  const input = buildFacilityPlaceInput(rt);
  if (!input) return null;
  const { session } = rt;
  const state = session.getState();
  recomputeAreaPreviews(rt);
  const fundsFailure = checkAreaPreviewFunds(rt, rt.facilityPlacePreview, nowMs);
  if (fundsFailure) return fundsFailure;
  const result = commitPlaceFacility(
    state,
    session.getTerrainView(),
    input,
    nowMs,
    session.getConfig(),
  );
  if (!result.ok) {
    recomputeAreaPreviews(rt);
    rt.publish(nowMs);
    return toActionFailure(result);
  }
  const { preview, syncDelta, undoRecord } = result;
  finishFacilityAction(rt, result, collectFacilityPlaceDirtyTiles(state, preview), nowMs);
  return {
    ok: true,
    batchId: undoRecord.batchId,
    kind: 'facility_place',
    createdConstructionIds: [result.constructionId],
    createdRoadIds: [],
    createdFacilityIds: [result.facilityId],
    preview,
    syncDelta,
  };
}

function confirmFacilityBrush(rt: BuildRuntime, nowMs: number): BuildConfirmResult | null {
  const input = buildFacilityBrushInput(rt);
  if (!input) return null;
  const { session } = rt;
  const state = session.getState();
  recomputeAreaPreviews(rt);
  const fundsFailure = checkAreaPreviewFunds(rt, rt.facilityBrushPreview, nowMs);
  if (fundsFailure) return fundsFailure;
  const result = commitFacilityBrush(
    state,
    session.getTerrainView(),
    input,
    nowMs,
    session.getConfig(),
  );
  if (!result.ok) {
    recomputeAreaPreviews(rt);
    rt.publish(nowMs);
    return toActionFailure(result);
  }
  const { preview, syncDelta, undoRecord } = result;
  finishFacilityAction(rt, result, collectFacilityBrushDirtyTiles(state, preview), nowMs);
  return {
    ok: true,
    batchId: undoRecord.batchId,
    kind: 'facility_brush',
    createdConstructionIds: result.constructionIds,
    createdRoadIds: [],
    createdFacilityIds: result.facilityIds,
    preview,
    syncDelta,
  };
}

/** 确认当前建造工具的草稿；拆除由 `confirmDemolish` 处理。 */
export function confirmBuildDraft(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const areaResult =
    confirmZoneBrush(rt, nowMs) ??
    confirmPlaceFacility(rt, nowMs) ??
    confirmFacilityBrush(rt, nowMs);
  if (areaResult) return areaResult;
  const commit = planCommit(rt, nowMs);
  if (!commit) return { ok: false, errorCode: 'INVALID_PLAN' };
  const fundsFailure = checkAffordability(rt.session.getState().money, commit.totalCost);
  if (fundsFailure) {
    rt.publish(nowMs);
    return fundsFailure;
  }
  const result = commit.run();
  if (!result.ok) {
    rt.publish(nowMs);
    return result;
  }
  finishCommittedAction(rt, result, commit.dirtyTiles, nowMs);
  return result;
}
