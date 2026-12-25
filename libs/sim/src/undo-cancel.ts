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
import { prorateCancelRefund } from './cancel-refund';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv } from './fixed-math';
import { canRevertIntersectionWork, revertIntersectionWork } from './intersection-work-state';
import { isIntersectionConversion } from './intersection-works';
import { decodeRoadLevelCode } from './road-geometry';
import { listLinkedClearings } from './roundabout-forest';
import { restoreBuildingUndoSnapshots } from './sim-helpers';
import {
  addRoadSegment,
  getRailSegment,
  getRoadSegment,
  getRoadSegmentTiles,
  isForestCleared,
  markFacilityDerivedDirty,
  markRoadDerivedDirty,
  removeConstruction,
  removeFacility,
  removeRailSegment,
  removeRoadSegment,
  setForestCleared,
  setRoadSegmentStatus,
  updateRoadSegment,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { settleTrackWork } from './track-work-state';
import {
  canUndoTransitLines,
  computeSharedStationCost,
  restoreTransitLineSnapshots,
  revertTransitConstruction,
} from './transit-lifecycle';
import { listRectTiles } from './transit-lines';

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
 * 工程和切出来的道路、铁轨段都还在，新建的地铁站也没被别的线用上，要变回环岛的路口也还放得下，
 * 才能撤销；后来的拆除或换等级可能已经把同一截再切开，后来修的东西可能占了环岛的地。
 */
function isUndoApplicable(state: CitySimState, undoRecord: UndoRecord): boolean {
  return (
    undoRecord.createdConstructionIds.every(
      (id) => state.constructions.has(id) && canRevertIntersectionWork(state, id),
    ) &&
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
    restoreConvertedForest(state, cId);
    revertIntersectionWork(state, cId);
    if (removeConstruction(state, cId)) {
      syncDelta.cancelledConstructionIds.push(cId);
    }
  }
  restoreRoadSnapshots(state, undoRecord.roadSnapshots, syncDelta);
  restoreRailSnapshots(state, undoRecord.railSnapshots, syncDelta);
  restoreTransitLineSnapshots(state, undoRecord.transitLineSnapshots, syncDelta);
  restoreFacilityAndBuildingSnapshots(state, undoRecord, syncDelta);
  syncDelta.rolledBackForestTiles = restoreForestTiles(state, undoRecord.clearedForestTiles);
  markRoadDerivedDirty(state);
  return { ok: true, refunded: undoRecord.paid, syncDelta };
}

/** 把这些格子恢复成森林，返回实际恢复的格数。 */
function restoreForestTiles(state: CitySimState, tiles: readonly number[]): number {
  return tiles.filter((tile) => setForestCleared(state, tile, false)).length;
}

/**
 * 撤销或取消换环岛时，恢复它完工时清掉的森林；别的工程不管。在工程记录去掉以前调用。
 *
 * 换环岛清的林没有计进上报的清林格数，所以恢复了几格也不用上报。
 */
function restoreConvertedForest(state: CitySimState, constructionId: number): void {
  const work = state.constructions.get(constructionId);
  if (!work || !isIntersectionConversion(work)) return;
  restoreForestTiles(state, state.clearForestConstructionTiles.get(constructionId) ?? []);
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

/** 按顺序把候选格里没被占着的恢复成森林，最多 `maxRollback` 格，返回恢复的格数。 */
function restoreUnoccupiedForestTiles(
  state: CitySimState,
  candidateTiles: readonly number[],
  maxRollback: number,
): number {
  if (candidateTiles.length === 0 || maxRollback <= 0) return 0;
  const occupied = collectOccupiedTiles(state, new Set(candidateTiles));
  const vacant = candidateTiles.filter((tile) => !occupied.has(tile));
  return restoreForestTiles(state, vacant.slice(0, maxRollback));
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

/**
 * 工程退了清林费时，恢复它拿掉的设施占地里的森林。
 *
 * 候选格按行从占地里找，和服务端的顺序一样，两端恢复的才是同一批格子。
 */
function rollbackFacilityForestTiles(
  state: CitySimState,
  constructionId: number,
  removed: readonly SyncFacilityObject[],
  refunded: number,
  config: BalanceConfig,
): number {
  const meta = state.roadConstructionForestMeta.get(constructionId);
  const perTile = config.money.clearForestPerTile;
  if (!meta || perTile <= 0 || refunded <= meta.roadOnlyCostFloor) return 0;
  return restoreUnoccupiedForestTiles(
    state,
    removed.flatMap(listRectTiles).filter((tile) => isForestCleared(state, tile)),
    ceilDiv(refunded - meta.roadOnlyCostFloor, perTile),
  );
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
  const facility = state.facilities.get(c.objectId);
  if (!facility || !removeFacility(state, c.objectId)) return 0;
  syncDelta.objectsRemove.push(c.objectId);
  return rollbackFacilityForestTiles(state, c.id, [facility], refunded, config);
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

/** 按剩余工期折算退款。 */
type RefundOf = (paid: number) => number;

function revertTransitTarget(
  state: CitySimState,
  c: SyncConstruction,
  refundOf: RefundOf,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  const facilities = new Map(state.facilities);
  const keptCost = revertTransitConstruction(state, c, syncDelta, config);
  const refunded = refundOf(c.paid - keptCost);
  // 服务端从工程编号往前数站，后建的站排在前面
  const removed = [...syncDelta.objectsRemove]
    .reverse()
    .flatMap((stationId) => facilities.get(stationId) ?? []);
  syncDelta.rolledBackForestTiles = rollbackFacilityForestTiles(
    state,
    c.id,
    removed,
    refunded + keptCost,
    config,
  );
  return refunded;
}

/** 取消路、铁轨和道路改建；工程的对象不是路或铁轨时返回 undefined。 */
function revertTrackTarget(
  state: CitySimState,
  c: SyncConstruction,
  refundOf: RefundOf,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number | undefined {
  const settlement = settleTrackWork(state, c, config);
  if (!settlement) return undefined;
  const refunded = refundOf(settlement.refundableCost);
  const restoredForest = settlement.listRestoredForest(refunded);
  if (c.kind === 'upgrade') restoreCancelledUpgradeTarget(state, c, syncDelta);
  else if (removeRoadSegment(state, c.objectId)) syncDelta.roadsRemove.push(c.objectId);
  else if (removeRailSegment(state, c.objectId)) syncDelta.railsRemove.push(c.objectId);
  syncDelta.keptCharges = settlement.keptCharges;
  syncDelta.rolledBackForestTiles = restoreForestTiles(state, restoredForest);
  return refunded;
}

/** 把工程对象恢复到开工前，填好同步增量里的退款和森林，返回退款额。 */
function revertCancelledTarget(
  state: CitySimState,
  c: SyncConstruction,
  refundOf: RefundOf,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  if (isIntersectionConversion(c)) {
    // 换路口没有自己的对象，付的钱全部按剩余工期退
    restoreConvertedForest(state, c.id);
    return refundOf(c.paid);
  }
  if (state.transitLines.has(c.objectId)) {
    return revertTransitTarget(state, c, refundOf, syncDelta, config);
  }
  const trackRefund = revertTrackTarget(state, c, refundOf, syncDelta, config);
  if (trackRefund !== undefined) return trackRefund;
  const refunded = refundOf(c.paid);
  if (c.kind === 'build') {
    const rolledBack = applyBuildCancelCleanup(state, c, refunded, syncDelta, config);
    syncDelta.rolledBackForestTiles = rolledBack;
  } else {
    syncDelta.rolledBackForestTiles = 0;
    restoreCancelledUpgradeTarget(state, c, syncDelta);
  }
  return refunded;
}

/** 取消跟着修路一起消失的环岛的清林工程，返回退款额；已经清完的不退，森林也不恢复。 */
function cancelLinkedClearing(
  state: CitySimState,
  work: SyncConstruction,
  nowMs: number,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  const refunded = prorateCancelRefund(work, work.paid, nowMs);
  if (refunded <= 0) return 0;
  const restored = rollbackIndependentClearForestTiles(state, work.id, refunded, config);
  syncDelta.rolledBackForestTiles = (syncDelta.rolledBackForestTiles ?? 0) + restored;
  syncDelta.cancelledConstructionIds.push(work.id);
  removeConstruction(state, work.id);
  return refunded;
}

/**
 * 取消这个工程能退的钱，还没按剩余工期折算；别的线还在用的部分不算在内。
 *
 * 一起取消的环岛清林工程（见 `listLinkedClearings`）有自己的工期，要另外折算。
 */
export function computeRefundableCost(
  state: CitySimState,
  c: SyncConstruction,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (c.kind === 'demolish') return 0;
  if (state.transitLines.has(c.objectId)) {
    return c.paid - computeSharedStationCost(state, c, config);
  }
  return settleTrackWork(state, c, config)?.refundableCost ?? c.paid;
}

/** 工程已经完工又过了撤销窗口，或者要变回环岛的路口已经放不下环岛。 */
function isPastCancelling(state: CitySimState, c: SyncConstruction, nowMs: number): boolean {
  const isSettled = nowMs > c.undoUntil && nowMs >= c.finishAt;
  return isSettled || !canRevertIntersectionWork(state, c.id);
}

/**
 * 取消在建或换等级中的工程：10 秒内全额退，超过 10 秒按剩余工期比例向下取整退还。
 *
 * 别的线还在用的格子、地铁站和清过的林不退；地铁线建的站已经有别的线要用时，站继续建。
 * 工程定下过路口类型的，路口变回原来的类型；已经在搬的楼照样搬走。环岛跟着消失时，它占地的
 * 清林工程一起取消，按自己的剩余工期退。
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
  if (isPastCancelling(state, c, nowMs)) {
    return { ok: false, errorCode: 'CONSTRUCTION_ALREADY_FINISHED' };
  }

  const syncDelta = createEmptySyncDelta();
  const refundOf: RefundOf = (paid) => prorateCancelRefund(c, paid, nowMs);
  const linkedClearings = listLinkedClearings(state, c);
  let refunded = revertCancelledTarget(state, c, refundOf, syncDelta, config);
  syncDelta.cancelledConstructionIds.push(c.id);
  revertIntersectionWork(state, c.id);
  removeConstruction(state, c.id);
  for (const work of linkedClearings) {
    refunded += cancelLinkedClearing(state, work, nowMs, syncDelta, config);
  }
  state.money += refunded;
  syncDelta.moneyDelta = refunded;

  return {
    ok: true,
    constructionId: c.id,
    objectId: c.objectId,
    refunded,
    fullRefund: nowMs <= c.undoUntil,
    syncDelta,
  };
}
