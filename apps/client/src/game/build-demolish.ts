/** 推土机：选中路、铁轨、设施、楼和分区，预览影响并拆除（D9）；以及整条拆线（E9）。 */

import {
  applyZoneOrBuildingDemolish,
  type CitySimState,
  commitDemolish,
  commitFacilityDemolish,
  type DemolishPreview,
  type DemolishSelectionInput,
  type FacilityDemolishPreview,
  isMetroStationFacility,
  isRailStationFacility,
  previewDemolish,
  previewFacilityDemolish,
  previewZoneOrBuildingDemolish,
  SIM_MAP_SIZE,
  tileIndexOf,
  type TileRectInput,
  tileXOf,
  tileYOf,
  undoLastAction,
  type ZoneOrBuildingDemolishInput,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import { finishCommittedAction, finishFacilityAction } from './build-confirm';
import { collectDemolishTiles } from './build-dirty-tiles';
import { wrapFacilityDemolishAsDemolishPreview } from './build-facility-helpers';
import { toActionFailure } from './build-failure';
import {
  type BuildRuntime,
  clampCoord,
  clearDraftState,
  dispatchSyncBatch,
  dispatchSyncDelta,
  finalizeMutation,
} from './build-runtime';
import { mergeDemolishSyncBatchInput } from './build-sync-input';
import type { BuildConfirmResult } from './build-types';
import {
  collectZoneAndBuildingDirtyTiles,
  wrapZoneDemolishAsDemolishPreview,
} from './build-zone-helpers';
import { collectTilesForRect } from './city-building-changes';

const INVALID_PLAN = { ok: false, errorCode: 'INVALID_PLAN' } as const;

function pushLineTiles(out: number[], x0: number, y0: number, x1: number, y1: number): void {
  const steps = Math.max(1, Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let i = 1; i <= steps; i += 1) {
    const x = Math.round(x0 + ((x1 - x0) * i) / steps);
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
    if (out[out.length - 1] !== idx) out.push(idx);
  }
}

function hasRoadOrRail(state: CitySimState, tile: number): boolean {
  return [state.groundRoadGrid, state.elevatedRoadGrid, state.railGrid].some(
    (grid) => (grid[tile] ?? 0) > 0,
  );
}

function isSingleTileInput({ tileIndex, rect }: ZoneOrBuildingDemolishInput): boolean {
  if (tileIndex !== undefined) return true;
  return rect !== undefined && rect.x0 === rect.x1 && rect.y0 === rect.y1;
}

/** 选中的不只是楼和分区：有路、铁轨、设施、线路，或被车站压着的铁轨。 */
function hasInfrastructureTarget(preview: DemolishPreview): boolean {
  return [
    preview.roadSegmentIds,
    preview.facilityIds,
    preview.railSections,
    preview.blockingStationIds,
    preview.transitLineIds,
  ].some((targets) => targets !== undefined && targets.length > 0);
}

/** 只选中一座普通设施时返回它的编号；火车站和地铁站牵连线路，按常规拆除处理。 */
function findSingleFacility(state: CitySimState, preview: DemolishPreview): number | null {
  const [facilityId, ...others] = preview.facilityIds;
  const facility = state.facilities.get(facilityId ?? 0);
  if (!facility || others.length > 0) return null;
  if (hasInfrastructureTarget({ ...preview, facilityIds: [] })) return null;
  return isRailStationFacility(facility) || isMetroStationFacility(facility) ? null : facility.id;
}

function trySelectSingleFacility(
  rt: BuildRuntime,
  basePreview: DemolishPreview,
  zoneInput: ZoneOrBuildingDemolishInput,
  zonePreview: ZoneOrBuildingDemolishPreview,
): DemolishPreview | null {
  const state = rt.session.getState();
  const facilityId = findSingleFacility(state, basePreview);
  if (facilityId === null) return null;
  if (!isSingleTileInput(zoneInput) && zonePreview.valid) return null;
  const facilityPreview = previewFacilityDemolish(state, facilityId, rt.session.getConfig());
  if (!facilityPreview.valid) return null;
  rt.facilityDemolishPreview = facilityPreview;
  rt.zoneDemolishPreview = null;
  rt.demolishPreview = wrapFacilityDemolishAsDemolishPreview(facilityPreview);
  return rt.demolishPreview;
}

function refreshSelection(
  rt: BuildRuntime,
  selection: DemolishSelectionInput,
  zoneInput: ZoneOrBuildingDemolishInput,
): DemolishPreview {
  const state = rt.session.getState();
  const config = rt.session.getConfig();
  const basePreview = previewDemolish(state, selection, config);
  const zonePreview = previewZoneOrBuildingDemolish(state, zoneInput, config);

  rt.facilityDemolishPreview = null;
  rt.zoneDemolishPreview = zonePreview.valid ? zonePreview : null;

  const singleFacility = trySelectSingleFacility(rt, basePreview, zoneInput, zonePreview);
  if (singleFacility) return singleFacility;

  rt.demolishPreview =
    !hasInfrastructureTarget(basePreview) && zonePreview.valid
      ? wrapZoneDemolishAsDemolishPreview(zonePreview)
      : basePreview;
  return rt.demolishPreview;
}

/** 按下时选中一格；从路或铁轨上开始就沿线刷，否则拉框。 */
export function beginDemolishStroke(rt: BuildRuntime, x: number, y: number): void {
  const state = rt.session.getState();
  const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
  const isOccupied = (state.buildingGrid[idx] ?? 0) > 0 || (state.facilityGrid[idx] ?? 0) > 0;
  rt.isDrawingStroke = true;
  rt.demolishDragMode = hasRoadOrRail(state, idx) && !isOccupied ? 'path' : 'box';
  rt.demolishDragTiles = [idx];
  rt.demolishRect = { x0: x, y0: y, x1: x, y1: y };
  refreshSelection(rt, { tiles: [idx] }, { tileIndex: idx });
  rt.publish();
}

/** 按住拖动时扩大选中的范围。 */
export function updateDemolishStroke(rt: BuildRuntime, x: number, y: number): void {
  const targetIdx = tileIndexOf(x, y, SIM_MAP_SIZE);
  const prevTile = rt.demolishDragTiles[rt.demolishDragTiles.length - 1] ?? targetIdx;
  const rect = rt.demolishRect ?? { x0: x, y0: y, x1: x, y1: y };
  if (prevTile === targetIdx && rect.x1 === x && rect.y1 === y) return;
  const prevX = tileXOf(prevTile, SIM_MAP_SIZE);
  const prevY = tileYOf(prevTile, SIM_MAP_SIZE);
  pushLineTiles(rt.demolishDragTiles, prevX, prevY, x, y);
  rt.demolishRect = { x0: rect.x0, y0: rect.y0, x1: x, y1: y };

  if (rt.demolishDragMode === 'path') {
    rt.zoneDemolishPreview = null;
    rt.demolishPreview = previewDemolish(
      rt.session.getState(),
      { tiles: rt.demolishDragTiles },
      rt.session.getConfig(),
    );
  } else {
    refreshSelection(rt, { rect: rt.demolishRect }, { rect: rt.demolishRect });
  }
  rt.publish();
}

/** 点一格选中。 */
export function tapDemolishTile(rt: BuildRuntime, tileX: number, tileY: number): DemolishPreview {
  const idx = tileIndexOf(clampCoord(tileX), clampCoord(tileY), SIM_MAP_SIZE);
  rt.isDrawingStroke = false;
  rt.demolishRect = null;
  rt.demolishDragTiles = [idx];
  const preview = refreshSelection(rt, { tiles: [idx] }, { tileIndex: idx });
  rt.publish();
  return preview;
}

/** 框选。 */
export function selectDemolishRect(rt: BuildRuntime, rect: TileRectInput): DemolishPreview {
  rt.isDrawingStroke = false;
  rt.demolishRect = {
    x0: clampCoord(rect.x0),
    y0: clampCoord(rect.y0),
    x1: clampCoord(rect.x1),
    y1: clampCoord(rect.y1),
  };
  const preview = refreshSelection(rt, { rect: rt.demolishRect }, { rect: rt.demolishRect });
  rt.publish();
  return preview;
}

/** 按编号或格子直接选中，气泡里的“拆除”用。 */
export function selectDemolishTargets(
  rt: BuildRuntime,
  input: DemolishSelectionInput,
): DemolishPreview {
  rt.isDrawingStroke = false;
  rt.demolishRect = input.rect ? { ...input.rect } : null;
  rt.zoneDemolishPreview = null;
  rt.demolishPreview = previewDemolish(rt.session.getState(), input, rt.session.getConfig());
  rt.publish();
  return rt.demolishPreview;
}

/** 只选中楼和分区。 */
export function selectZoneDemolish(
  rt: BuildRuntime,
  input: ZoneOrBuildingDemolishInput,
): ZoneOrBuildingDemolishPreview {
  rt.isDrawingStroke = false;
  rt.demolishRect = input.rect ? { ...input.rect } : null;
  rt.demolishDragTiles = input.tileIndex !== undefined ? [input.tileIndex] : [];
  const preview = previewZoneOrBuildingDemolish(
    rt.session.getState(),
    input,
    rt.session.getConfig(),
  );
  rt.zoneDemolishPreview = preview.valid ? preview : null;
  rt.demolishPreview = preview.valid ? wrapZoneDemolishAsDemolishPreview(preview) : null;
  rt.publish();
  return preview;
}

function buildZoneInputFromDraft(rt: BuildRuntime): ZoneOrBuildingDemolishInput | null {
  if (rt.demolishRect) return { rect: rt.demolishRect };
  const [tileIndex] = rt.demolishDragTiles;
  if (tileIndex !== undefined) return { tileIndex };
  const buildingId = rt.zoneDemolishPreview?.buildingIds[0];
  return buildingId === undefined ? null : { buildingId };
}

function demolishZone(
  rt: BuildRuntime,
  zonePreview: ZoneOrBuildingDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const input = buildZoneInputFromDraft(rt);
  if (!input) return INVALID_PLAN;
  const state = rt.session.getState();
  const { zoneTiles, buildingIds } = zonePreview;
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(state, zoneTiles, buildingIds);
  const result = applyZoneOrBuildingDemolish(state, input, nowMs, rt.session.getConfig());
  if (!result.ok) return toActionFailure(result);
  rt.activeUndo = { kind: 'zone_demolish', handle: result.undoHandle };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return {
    ok: true,
    batchId: result.batchId,
    kind: 'zone_demolish',
    createdConstructionIds: result.undoHandle.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    buildingIds: result.buildingIds,
    zoneTiles: result.zoneTiles,
    syncDelta: result.syncDelta,
  };
}

function demolishMixed(
  rt: BuildRuntime,
  preview: DemolishPreview,
  zonePreview: ZoneOrBuildingDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const input = buildZoneInputFromDraft(rt);
  if (!input) return INVALID_PLAN;
  const state = rt.session.getState();
  const config = rt.session.getConfig();
  const infrastructure: DemolishPreview = { ...preview, buildingIds: [] };
  const { zoneTiles, buildingIds } = zonePreview;
  const dirtyTiles = [
    ...collectDemolishTiles(state, infrastructure),
    ...collectZoneAndBuildingDirtyTiles(state, zoneTiles, buildingIds),
  ];
  const actionResult = commitDemolish(state, infrastructure, nowMs, config);
  if (!actionResult.ok) return actionResult;
  const zoneResult = applyZoneOrBuildingDemolish(state, input, nowMs, config);
  if (!zoneResult.ok) {
    undoLastAction(state, actionResult.undoRecord, nowMs);
    return toActionFailure(zoneResult);
  }
  rt.activeUndo = {
    kind: 'mixed_demolish',
    actionRecord: actionResult.undoRecord,
    zoneHandle: zoneResult.undoHandle,
  };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncBatch(rt, mergeDemolishSyncBatchInput(actionResult.syncDelta, zoneResult.syncDelta));
  return actionResult;
}

function demolishInfrastructure(
  rt: BuildRuntime,
  preview: DemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  if (!preview.valid) return INVALID_PLAN;
  const state = rt.session.getState();
  const dirtyTiles = collectDemolishTiles(state, preview);
  const result = commitDemolish(state, preview, nowMs, rt.session.getConfig());
  if (result.ok) finishCommittedAction(rt, result, dirtyTiles, nowMs);
  return result;
}

function demolishSingleFacility(
  rt: BuildRuntime,
  { facility }: FacilityDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  if (!facility) return INVALID_PLAN;
  const dirtyTiles = collectTilesForRect(facility);
  const result = commitFacilityDemolish(
    rt.session.getState(),
    facility.id,
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) return toActionFailure(result);
  finishFacilityAction(rt, result, dirtyTiles, nowMs);
  return {
    ok: true,
    batchId: result.undoRecord.batchId,
    kind: 'facility_demolish',
    createdConstructionIds: [result.constructionId],
    createdRoadIds: [],
    createdFacilityIds: [],
    facilityId: result.facilityId,
    syncDelta: result.syncDelta,
  };
}

/** 拆除当前选中的对象；草稿里留着的分区和设施预览都是能拆的。 */
export function confirmDemolish(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const { demolishPreview: preview, facilityDemolishPreview, zoneDemolishPreview } = rt;
  if (facilityDemolishPreview) return demolishSingleFacility(rt, facilityDemolishPreview, nowMs);
  if (!preview || !hasInfrastructureTarget(preview)) {
    return zoneDemolishPreview ? demolishZone(rt, zoneDemolishPreview, nowMs) : INVALID_PLAN;
  }
  const hasZone = zoneDemolishPreview !== null && zoneDemolishPreview.zoneTiles.length > 0;
  return preview.valid && hasZone
    ? demolishMixed(rt, preview, zoneDemolishPreview, nowMs)
    : demolishInfrastructure(rt, preview, nowMs);
}

/** 拆掉整条公交线或地铁线，只属于它的地铁站一起拆。 */
export function demolishTransitLine(
  rt: BuildRuntime,
  lineId: number,
  nowMs: number,
): BuildConfirmResult {
  const selection = { transitLineIds: [lineId] };
  const preview = previewDemolish(rt.session.getState(), selection, rt.session.getConfig());
  return demolishInfrastructure(rt, preview, nowMs);
}
