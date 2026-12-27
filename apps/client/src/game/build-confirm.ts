/** 确认建造：把当前草稿提交给模拟层，留下撤销记录并上报。 */

import {
  type ActionFailure,
  applyZoneBrush,
  type BalanceConfig,
  type CitySimState,
  collectClearanceTargets,
  commitClearForest,
  commitFacilityBrush,
  commitPlaceFacility,
  commitRailPlan,
  commitRailStation,
  commitRoadPlan,
  type CommitActionSuccess,
  commitTransitLine,
  computeShortfall,
  type FacilityFootprintRect,
  type FacilitySyncDelta,
  type FacilityUndoRecord,
  type PlannedRampItem,
  type RoadPlanPreview,
  type SimTerrainView,
  sumPopulationByIds,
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
import { collectTilesForRect } from './city-building-changes';

/** 能直接提交的草稿：提交前收集要重画的格子，再执行。 */
interface PendingCommit {
  readonly dirtyTiles: number[];
  readonly hubKind?: 'rail_freight_station';
  readonly run: () => CommitActionSuccess | ActionFailure;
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
    run: () =>
      commitTransitLine(state, rt.session.getTerrainView(), plan, nowMs, rt.session.getConfig()),
  };
}

function mergeSortedUniqueNumbers(a: readonly number[], b: readonly number[]): number[] {
  return Array.from(new Set([...a, ...b])).sort((x, y) => x - y);
}

function buildStubRampItem(params: {
  readonly preview: RoadPlanPreview;
  readonly stubRamp: { readonly borderTile: number; readonly rect: FacilityFootprintRect };
  readonly expropriatedBuildingIds: readonly number[];
  readonly config: BalanceConfig;
}): PlannedRampItem {
  const rampSpec = params.config.money.transportInfra.ramp;
  return {
    template: 'perpendicular_ground',
    status: 'valid',
    roadEndpointTile: params.preview.pathTiles.at(-1) ?? params.stubRamp.borderTile,
    highwayTile: params.stubRamp.borderTile,
    highwayElevated: false,
    ...params.stubRamp.rect,
    buildCost: rampSpec.buildCost,
    dailyMaintenance: rampSpec.dailyMaintenance,
    durationSec: params.config.time.constructionSec.ramp,
    expropriatedBuildingIds: [...params.expropriatedBuildingIds],
  };
}

/** D4b 接邻居高速线头时将规划出的 2×2 边界自动匝道合入 `RoadPlanPreview`，确保同批落盘路段与匝道。 */
function attachBorderStubRampToRoadPreview(params: {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly preview: RoadPlanPreview;
  readonly stubRamp: { readonly borderTile: number; readonly rect: FacilityFootprintRect };
  readonly config: BalanceConfig;
}): RoadPlanPreview {
  const { state, terrain, preview, stubRamp, config } = params;
  const rampClearance = collectClearanceTargets(
    state,
    terrain,
    collectTilesForRect(stubRamp.rect),
    [],
  );
  const stubRampItem = buildStubRampItem({
    preview,
    stubRamp,
    expropriatedBuildingIds: rampClearance.expropriatedBuildingIds,
    config,
  });
  const clearedForestTiles = mergeSortedUniqueNumbers(
    preview.clearedForestTiles,
    rampClearance.clearedForestTiles,
  );
  const expropriatedBuildingIds = mergeSortedUniqueNumbers(
    preview.expropriatedBuildingIds,
    rampClearance.expropriatedBuildingIds,
  );
  const forestCost = clearedForestTiles.length * config.money.clearForestPerTile;
  const rampCost = preview.rampCost + stubRampItem.buildCost;
  const totalCost = preview.roadCost + rampCost + preview.interchangeCost + forestCost;
  const shortfall = computeShortfall(state.money, totalCost);
  const errorCodes = preview.errorCodes.filter((code) => code !== 'NO_CHANGES');
  const valid = errorCodes.length === 0;
  const buildDurationSec = Math.max(preview.buildDurationSec, stubRampItem.durationSec);
  const effectiveDurationSec =
    expropriatedBuildingIds.length > 0
      ? Math.max(buildDurationSec, config.time.constructionSec.expropriateOrDisconnectVacate)
      : buildDurationSec;

  return {
    ...preview,
    valid,
    canAfford: shortfall === 0,
    canConfirm: valid && shortfall === 0,
    ramps: [...preview.ramps, stubRampItem],
    clearedForestTiles,
    expropriatedBuildingIds,
    expropriatedBuildingCount: expropriatedBuildingIds.length,
    expropriatedPopulation: sumPopulationByIds(state, expropriatedBuildingIds),
    forestCost,
    rampCost,
    totalCost,
    shortfall,
    dailyMaintenanceDelta: preview.dailyMaintenanceDelta + stubRampItem.dailyMaintenance,
    buildDurationSec,
    effectiveDurationSec,
    errorCodes,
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
    const stubRamp = rt.activeTool === 'two_lane' ? rt.borderConstraints?.stubRampOverride : null;
    const effectiveRoadPreview = stubRamp
      ? attachBorderStubRampToRoadPreview({
          state,
          terrain,
          preview: roadPreview,
          stubRamp,
          config,
        })
      : roadPreview;
    const dirtyTiles = stubRamp
      ? [
          ...collectRoadPlanTiles(state, effectiveRoadPreview),
          ...collectTilesForRect(stubRamp.rect),
        ]
      : collectRoadPlanTiles(state, effectiveRoadPreview);
    return {
      dirtyTiles,
      run: () => commitRoadPlan(state, terrain, effectiveRoadPreview, nowMs, config),
    };
  }
  if (railPreview) {
    return {
      dirtyTiles: collectRailPlanTiles(state, railPreview),
      run: () => commitRailPlan(state, terrain, railPreview, nowMs, config),
    };
  }
  if (railStationPreview) {
    return {
      dirtyTiles: collectRailStationTiles(state, railStationPreview),
      ...(railStationPreview.kind === 'rail_freight_station'
        ? { hubKind: 'rail_freight_station' as const }
        : {}),
      run: () => commitRailStation(state, terrain, railStationPreview, nowMs, config),
    };
  }
  if (clearForestPreview) {
    return {
      dirtyTiles: [...clearForestPreview.forestTiles],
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

function confirmZoneBrush(rt: BuildRuntime, nowMs: number): BuildConfirmResult | null {
  const input = buildZoneBrushInput(rt);
  if (!input) return null;
  const { session } = rt;
  const state = session.getState();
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
  if (input.subtype === 'river_port' || input.subtype === 'riverPort') {
    rt.onTransportHubBuilt?.('river_port');
  }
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
  const result = commit.run();
  if (!result.ok) {
    rt.publish(nowMs);
    return result;
  }
  finishCommittedAction(rt, result, commit.dirtyTiles, nowMs);
  if (commit.hubKind) {
    rt.onTransportHubBuilt?.(commit.hubKind);
  }
  return result;
}
