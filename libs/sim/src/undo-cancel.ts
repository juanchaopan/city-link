/** 10 秒全额撤销，以及在建工程按剩余工期比例退款取消。 */

import type { SyncConstruction, SyncFacilityObject } from '@city-link/protocol';
import { createEmptySyncDelta, toSyncRoad } from './action-types';
import type {
  CancelConstructionResult,
  MutableSyncDelta,
  RailUndoSnapshot,
  RoadUndoSnapshot,
  UndoRecord,
  UndoResult,
} from './action-types';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, mulDivFloor } from './fixed-math';
import { decodeRoadLevelCode } from './road-geometry';
import { restoreBuildingUndoSnapshots } from './sim-helpers';
import {
  addRoadSegment,
  clearIntersectionOverride,
  getRailSegment,
  getRoadSegment,
  getRoadSegmentTiles,
  markFacilityDerivedDirty,
  markRoadDerivedDirty,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  setForestCleared,
  setIntersectionOverride,
  setRoadSegmentStatus,
  updateRoadSegment,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';
import type { CitySimState } from './sim-state';
import {
  canUndoTransitLines,
  restoreTransitLineSnapshots,
  revertTransitConstruction,
} from './transit-lifecycle';

function restoreRoadSnapshots(
  state: CitySimState,
  snapshots: readonly RoadUndoSnapshot[],
  syncDelta: MutableSyncDelta,
): void {
  for (const snap of snapshots) {
    if (!snap.existed) {
      if (removeRoadSegment(state, snap.id)) syncDelta.roadsRemove.push(snap.id);
      continue;
    }
    if (!snap.previous) continue;
    const updated = updateRoadSegment(state, snap.id, {
      grade: snap.previous.grade,
      elevated: snap.previous.elevated,
      status: snap.previous.status,
      tiles: snap.previous.tiles,
      length: snap.previous.length,
    });
    if (!updated) {
      addRoadSegment(state, {
        id: snap.previous.id,
        grade: snap.previous.grade,
        elevated: snap.previous.elevated,
        tiles: snap.previous.tiles,
        length: snap.previous.length,
        status: snap.previous.status,
      });
    }
    syncDelta.roadsUpsert.push(toSyncRoad(snap.previous));
  }
}

function restoreRailSnapshots(
  state: CitySimState,
  snapshots: readonly RailUndoSnapshot[],
  syncDelta: MutableSyncDelta,
): void {
  for (const { id, previous } of snapshots) {
    if (previous) {
      upsertRailSegment(state, previous);
      syncDelta.railsUpsert.push({ ...previous, tiles: [...previous.tiles] });
    } else if (removeRailSegment(state, id)) {
      syncDelta.railsRemove.push(id);
    }
  }
}

function restoreFacilityAndBuildingSnapshots(
  state: CitySimState,
  undoRecord: UndoRecord,
  syncDelta: MutableSyncDelta,
): void {
  for (const snap of undoRecord.facilitySnapshots) {
    if (!snap.existed) {
      if (removeFacility(state, snap.id)) syncDelta.objectsRemove.push(snap.id);
      continue;
    }
    const fac = state.facilities.get(snap.id);
    if (fac && snap.previousStatus) {
      fac.status = snap.previousStatus;
      markFacilityDerivedDirty(state);
      syncDelta.objectsUpsert.push({ ...fac });
    }
  }
  syncDelta.buildingsUpsert.push(
    ...restoreBuildingUndoSnapshots(state, undoRecord.buildingSnapshots),
  );
}

/**
 * 工程和切出来的道路、铁轨段都还在，新建的地铁站也没被别的线用上，才能撤销；
 * 后来的拆除或换等级可能已经把同一截再切开。
 */
function isUndoApplicable(state: CitySimState, undoRecord: UndoRecord): boolean {
  return (
    undoRecord.createdConstructionIds.every((id) => state.constructions.has(id)) &&
    undoRecord.roadSnapshots.every(
      ({ id, existed }) => existed || getRoadSegment(state, id) !== undefined,
    ) &&
    undoRecord.railSnapshots.every(
      ({ id, previous }) => previous !== undefined || getRailSegment(state, id) !== undefined,
    ) &&
    canUndoTransitLines(state, undoRecord)
  );
}

/**
 * 10 秒全额撤销：`nowMs <= undoRecord.undoUntil` 通过并原样恢复状态，`nowMs > undoUntil` 拒绝。
 */
export function undoLastAction(
  state: CitySimState,
  undoRecord: UndoRecord,
  nowMs: number,
): UndoResult {
  if (nowMs > undoRecord.undoUntil) {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (!isUndoApplicable(state, undoRecord)) {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }

  const syncDelta = createEmptySyncDelta();
  state.money += undoRecord.paid;
  syncDelta.moneyDelta = undoRecord.paid;

  for (const cId of undoRecord.createdConstructionIds) {
    if (removeConstruction(state, cId)) {
      syncDelta.cancelledConstructionIds.push(cId);
    }
  }
  restoreRoadSnapshots(state, undoRecord.roadSnapshots, syncDelta);
  restoreRailSnapshots(state, undoRecord.railSnapshots, syncDelta);
  restoreTransitLineSnapshots(state, undoRecord.transitLineSnapshots, syncDelta);
  restoreFacilityAndBuildingSnapshots(state, undoRecord, syncDelta);
  let rolledBackForestTiles = 0;
  for (const tile of undoRecord.clearedForestTiles) {
    if (setForestCleared(state, tile, false)) {
      rolledBackForestTiles += 1;
    }
  }
  syncDelta.rolledBackForestTiles = rolledBackForestTiles;
  for (const snap of undoRecord.intersectionSnapshots) {
    if (snap.previousKind !== undefined) {
      setIntersectionOverride(state, snap.tileIndex, snap.previousKind);
    } else {
      clearIntersectionOverride(state, snap.tileIndex);
    }
  }
  markRoadDerivedDirty(state);
  return { ok: true, refunded: undoRecord.paid, syncDelta };
}

function collectOccupiedTiles(state: CitySimState, candidateSet: ReadonlySet<number>): Set<number> {
  const occupied = new Set<number>();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const segTiles = getRoadSegmentTiles(state, slot);
    for (const tile of segTiles) {
      if (candidateSet.has(tile)) occupied.add(tile);
    }
  }
  for (const tile of candidateSet) {
    if ((state.facilityGrid[tile] ?? 0) > 0 || (state.railGrid[tile] ?? 0) > 0) occupied.add(tile);
  }
  return occupied;
}

function restoreUnoccupiedForestTiles(
  state: CitySimState,
  candidateTiles: readonly number[],
  maxRollback: number,
): number {
  if (candidateTiles.length === 0 || maxRollback <= 0) return 0;
  const occupied = collectOccupiedTiles(state, new Set(candidateTiles));
  let rolled = 0;
  for (const tile of candidateTiles) {
    if (occupied.has(tile)) continue;
    if (setForestCleared(state, tile, false)) {
      rolled += 1;
      if (rolled >= maxRollback) break;
    }
  }
  return rolled;
}

function rollbackIndependentClearForestTiles(
  state: CitySimState,
  constructionId: number,
  refunded: number,
  config: BalanceConfig,
): number {
  const tiles = state.clearForestConstructionTiles.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (!tiles || tiles.length === 0 || perTile <= 0 || refunded <= 0) {
    return 0;
  }
  const maxRollback = Math.min(tiles.length, ceilDiv(refunded, perTile));
  return restoreUnoccupiedForestTiles(state, tiles, maxRollback);
}

function rollbackBuildClearedForestTiles(
  state: CitySimState,
  constructionId: number,
  refunded: number,
  config: BalanceConfig,
): number {
  const meta = state.roadConstructionForestMeta.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (
    !meta ||
    meta.clearedTiles.length === 0 ||
    perTile <= 0 ||
    refunded <= meta.roadOnlyCostFloor
  ) {
    return 0;
  }
  const maxRollback = Math.min(
    meta.clearedTiles.length,
    ceilDiv(refunded - meta.roadOnlyCostFloor, perTile),
  );
  return restoreUnoccupiedForestTiles(state, meta.clearedTiles, maxRollback);
}

/** 移除被取消的在建对象并登记到同步增量；找不到对象时返回 false。 */
function removeCancelledBuildTarget(
  state: CitySimState,
  objectId: number,
  syncDelta: MutableSyncDelta,
): boolean {
  if (removeRoadSegment(state, objectId)) syncDelta.roadsRemove.push(objectId);
  else if (removeRailSegment(state, objectId)) syncDelta.railsRemove.push(objectId);
  else if (removeFacility(state, objectId)) syncDelta.objectsRemove.push(objectId);
  else return false;
  return true;
}

function applyBuildCancelCleanup(
  state: CitySimState,
  c: SyncConstruction,
  refunded: number,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  if (c.fromLevel === 0 && c.toLevel === 0) {
    return rollbackIndependentClearForestTiles(state, c.id, refunded, config);
  }
  return removeCancelledBuildTarget(state, c.objectId, syncDelta)
    ? rollbackBuildClearedForestTiles(state, c.id, refunded, config)
    : 0;
}

function restoreCancelledUpgradeTarget(
  state: CitySimState,
  c: SyncConstruction,
  syncDelta: MutableSyncDelta,
): void {
  const fac = state.facilities.get(c.objectId);
  if (fac) {
    const pending = state.pendingFacilityUpgrades.get(c.id);
    const restoredFac: SyncFacilityObject = pending
      ? {
          ...fac,
          subtype: pending.fromSubtype,
          level: pending.fromLevel,
          anchorX: pending.fromAnchorX,
          anchorY: pending.fromAnchorY,
          width: pending.fromWidth,
          depth: pending.fromDepth,
          status: 'active',
        }
      : { ...fac, status: 'active' };
    upsertFacility(state, restoredFac);
    syncDelta.objectsUpsert.push(restoredFac);
    return;
  }
  const decoded = decodeRoadLevelCode(c.fromLevel);
  if (decoded) {
    updateRoadSegment(state, c.objectId, {
      grade: decoded.grade,
      elevated: decoded.elevated,
      status: 'active',
    });
  } else {
    setRoadSegmentStatus(state, c.objectId, 'active');
  }
  const restored = getRoadSegment(state, c.objectId);
  if (restored) syncDelta.roadsUpsert.push(toSyncRoad(restored));
}

/** 把工程对象恢复到开工前，填好同步增量里的退款和森林，返回退款额。 */
function revertCancelledTarget(
  state: CitySimState,
  c: SyncConstruction,
  refundOf: (paid: number) => number,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  if (state.transitLines.has(c.objectId)) {
    const keptCost = revertTransitConstruction(state, c, syncDelta, config);
    const refunded = refundOf(c.paid - keptCost);
    syncDelta.rolledBackForestTiles = rollbackBuildClearedForestTiles(
      state,
      c.id,
      refunded + keptCost,
      config,
    );
    return refunded;
  }
  const refunded = refundOf(c.paid);
  if (c.kind === 'build') {
    syncDelta.rolledBackForestTiles = applyBuildCancelCleanup(
      state,
      c,
      refunded,
      syncDelta,
      config,
    );
  } else {
    syncDelta.rolledBackForestTiles = 0;
    restoreCancelledUpgradeTarget(state, c, syncDelta);
  }
  return refunded;
}

/**
 * 取消在建或换等级中的工程：10 秒内全额退，超过 10 秒按剩余工期比例向下取整退还。
 *
 * 地铁线建的站已经有别的线要用时，站继续建，这一座的钱不退。
 */
export function cancelConstruction(
  state: CitySimState,
  constructionId: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CancelConstructionResult {
  const c = state.constructions.get(constructionId);
  if (!c) return { ok: false, errorCode: 'CONSTRUCTION_NOT_FOUND' };
  if (c.kind === 'demolish') return { ok: false, errorCode: 'CANNOT_CANCEL_DEMOLISH' };
  if (nowMs > c.undoUntil && nowMs >= c.finishAt) {
    return { ok: false, errorCode: 'CONSTRUCTION_ALREADY_FINISHED' };
  }

  const fullRefund = nowMs <= c.undoUntil;
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const remainMs = Math.max(0, c.finishAt - nowMs);
  const refundOf = (paid: number): number =>
    fullRefund ? paid : mulDivFloor(paid, remainMs, totalMs);

  const syncDelta = createEmptySyncDelta();
  const refunded = revertCancelledTarget(state, c, refundOf, syncDelta, config);
  state.money += refunded;
  syncDelta.moneyDelta = refunded;
  syncDelta.cancelledConstructionIds.push(c.id);
  removeConstruction(state, c.id);

  return {
    ok: true,
    constructionId: c.id,
    objectId: c.objectId,
    refunded,
    fullRefund,
    syncDelta,
  };
}
