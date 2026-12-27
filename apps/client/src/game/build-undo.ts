/** 10 秒内撤销上一次操作，以及取消施工中的工程。 */

import {
  type ActionFailure,
  cancelConstruction,
  type CancelConstructionResult,
  cancelFacilityConstruction,
  type CitySimState,
  type FacilityUndoRecord,
  isMetroStationFacility,
  undoFacilityAction,
  undoLastAction,
  type UndoRecord,
  undoZoneAction,
  undoZoneOrBuildingDemolish,
  type ZoneDemolishUndoHandle,
  type ZoneUndoHandle,
} from '@city-link/sim';
import { collectConstructionTiles, collectUndoTiles } from './build-dirty-tiles';
import {
  collectFacilityUndoDirtyTiles,
  facilitySyncDeltaToBatchInput,
} from './build-facility-helpers';
import { toActionFailure } from './build-failure';
import {
  type BuildRuntime,
  dispatchSyncBatch,
  dispatchSyncDelta,
  finalizeMutation,
  type StoredUndoEntry,
} from './build-runtime';
import { mergeDemolishSyncBatchInput } from './build-sync-input';
import type { BuildUndoResult } from './build-types';
import { collectZoneAndBuildingDirtyTiles } from './build-zone-helpers';

const FLUSH = { flushImmediately: true } as const;

/** 撤销失败；已经过了时限就把撤销按钮收起来。 */
function failUndo(rt: BuildRuntime, failure: ActionFailure, nowMs: number): ActionFailure {
  if (failure.errorCode === 'UNDO_EXPIRED') {
    rt.activeUndo = null;
    rt.publish(nowMs);
  }
  return failure;
}

/** 撤销换路口时绿岛的树跟着没了，环境马上重算。 */
function undoAction(rt: BuildRuntime, record: UndoRecord, nowMs: number): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectUndoTiles(state, record);
  const result = undoLastAction(state, record, nowMs);
  if (!result.ok) return failUndo(rt, result, nowMs);
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs, {
    refreshDerived: record.actionKind === 'intersection',
  });
  dispatchSyncDelta(rt, result.syncDelta, FLUSH);
  return result;
}

function undoZone(rt: BuildRuntime, handle: ZoneUndoHandle, nowMs: number): BuildUndoResult {
  const state = rt.session.getState();
  const tiles = handle.tileSnapshots.map((snap) => snap.tileIndex);
  const buildingIds = new Set([
    ...handle.buildingSnapshots.map((snap) => snap.id),
    ...tiles.map((tile) => state.buildingGrid[tile] ?? 0),
  ]);
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(state, tiles, buildingIds);
  const result = undoZoneAction(state, handle, nowMs);
  if (!result.ok) return failUndo(rt, toActionFailure(result), nowMs);
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs, { zoneChanged: true });
  dispatchSyncDelta(rt, result.syncDelta, FLUSH);
  return { ok: true, kind: 'zone', refunded: result.refunded, syncDelta: result.syncDelta };
}

function collectZoneDemolishTiles(state: CitySimState, handle: ZoneDemolishUndoHandle): number[] {
  const buildingIds = handle.buildingSnapshots.map((snap) => snap.id);
  return collectZoneAndBuildingDirtyTiles(state, handle.zoneTiles, buildingIds);
}

function undoZoneDemolish(
  rt: BuildRuntime,
  handle: ZoneDemolishUndoHandle,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectZoneDemolishTiles(state, handle);
  const result = undoZoneOrBuildingDemolish(state, handle, nowMs);
  if (!result.ok) return failUndo(rt, toActionFailure(result), nowMs);
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta, FLUSH);
  return { ok: true, kind: 'zone_demolish', refunded: 0, syncDelta: result.syncDelta };
}

function undoMixedDemolish(
  rt: BuildRuntime,
  entry: Extract<StoredUndoEntry, { kind: 'mixed_demolish' }>,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = [
    ...collectUndoTiles(state, entry.actionRecord),
    ...collectZoneDemolishTiles(state, entry.zoneHandle),
  ];
  const zoneResult = undoZoneOrBuildingDemolish(state, entry.zoneHandle, nowMs);
  if (!zoneResult.ok) return failUndo(rt, toActionFailure(zoneResult), nowMs);
  const actionResult = undoLastAction(state, entry.actionRecord, nowMs);
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs);
  if (!actionResult.ok) {
    dispatchSyncDelta(rt, zoneResult.syncDelta, FLUSH);
    return actionResult;
  }
  dispatchSyncBatch(
    rt,
    mergeDemolishSyncBatchInput(actionResult.syncDelta, zoneResult.syncDelta, FLUSH),
  );
  return { ok: true, kind: 'mixed_demolish', refunded: 0, syncDelta: zoneResult.syncDelta };
}

function undoFacility(
  rt: BuildRuntime,
  record: FacilityUndoRecord,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectFacilityUndoDirtyTiles(state, record);
  const result = undoFacilityAction(state, record, nowMs);
  if (!result.ok) return failUndo(rt, toActionFailure(result), nowMs);
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta, FLUSH));
  return { ok: true, kind: 'facility', refunded: result.refunded, syncDelta: result.syncDelta };
}

/** 撤销上一次操作。 */
export function undoLast(rt: BuildRuntime, nowMs: number): BuildUndoResult {
  const entry = rt.activeUndo;
  if (!entry) return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  switch (entry.kind) {
    case 'action':
      return undoAction(rt, entry.record, nowMs);
    case 'zone':
      return undoZone(rt, entry.handle, nowMs);
    case 'zone_demolish':
      return undoZoneDemolish(rt, entry.handle, nowMs);
    case 'facility':
      return undoFacility(rt, entry.record, nowMs);
    case 'mixed_demolish':
      return undoMixedDemolish(rt, entry, nowMs);
  }
}

/** 普通设施有自己的取消流程；匝道、立交、火车站和地铁站跟着路线或线路走。 */
export function isFacilityActionConstruction(state: CitySimState, constructionId: number): boolean {
  if (
    state.pendingFacilityUpgrades.has(constructionId) ||
    state.facilityConstructionForestMeta.has(constructionId)
  ) {
    return true;
  }
  const facility = state.facilities.get(state.constructions.get(constructionId)?.objectId ?? 0);
  return Boolean(
    facility && facility.kind !== 'transport_facility' && !isMetroStationFacility(facility),
  );
}

/** 取消掉的工程正好能撤销时，撤销按钮一起收起来。 */
function dropUndoOf(rt: BuildRuntime, constructionId: number): void {
  const entry = rt.activeUndo;
  if (entry?.kind !== 'action' && entry?.kind !== 'facility') return;
  if (entry.record.createdConstructionIds.includes(constructionId)) rt.activeUndo = null;
}

function cancelFacility(
  rt: BuildRuntime,
  constructionId: number,
  nowMs: number,
  dirtyTiles: readonly number[],
): CancelConstructionResult {
  const result = cancelFacilityConstruction(
    rt.session.getState(),
    constructionId,
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) return toActionFailure(result);
  dropUndoOf(rt, constructionId);
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta, FLUSH));
  const { objectId, refunded, fullRefund, syncDelta } = result;
  return {
    ok: true,
    constructionId: result.constructionId,
    objectId,
    refunded,
    fullRefund,
    syncDelta: { ...syncDelta, roadsUpsert: [], roadsRemove: [] },
  };
}

/** 取消一个工程，按剩下的工期退钱。 */
export function cancelConstructionSite(
  rt: BuildRuntime,
  constructionId: number,
  nowMs: number,
): CancelConstructionResult {
  const state = rt.session.getState();
  const dirtyTiles = collectConstructionTiles(state, constructionId);
  if (isFacilityActionConstruction(state, constructionId)) {
    return cancelFacility(rt, constructionId, nowMs, dirtyTiles);
  }
  const result = cancelConstruction(state, constructionId, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  dropUndoOf(rt, constructionId);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta, FLUSH);
  return result;
}
