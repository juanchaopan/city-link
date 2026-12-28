/**
 * 服务端核对取消和撤销工程：按时刻核算退款，把工程对象、清掉的森林和划区恢复到开工前。
 *
 * 退款不超过这个工程自己付过、并且随取消一起消失的部分。对象随取消消失以后，指向它的其他工程
 * 一起了结，不能再退。
 */

import type {
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { encodeZoneType } from './codec-sections';
import { getTransportHubUniqueGroup, normalizeTransportHubSubtype } from './facility-catalog';
import type { FacilityFootprintRect } from './facility-catalog';
import { ceilDiv, mulDivFloor } from './fixed-math';
import { isIntersectionConversion } from './intersection-works';
import { decodeRoadLevelCode, encodeRoadLevelCode, getRoadUnlockLevel } from './road-geometry';
import type { WaivedTileLookup } from './shared-charges';
import {
  computeZoneTileTransitionCost,
  getFacilityBuildCost,
  isObjectOperational,
} from './sync-costs';
import type { AppliedZoneChanges } from './sync-costs';
import { collectFacilityClearedForestTiles, rollbackClearedForest } from './sync-forest-rollback';
import { cancelIntersectionConversion } from './sync-intersection-verify';
import type { StandingMaps } from './sync-standing-tiles';
import { refundCancelledTrack, refundCancelledUpgrade } from './sync-track-cancel';
import type { CancelledTrack, RefundOf, TrackCancelContext } from './sync-track-cancel';
import { cancelLineConstruction, deductRemovedStation } from './sync-transit-construction';
import type { LineCancelContext } from './sync-transit-construction';
import { MAP_TILE_COUNT } from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { isTerrainSurfaceForest } from './terrain-view';
import type {
  VerifiedFacilityUpgradeRollback,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';

const BRUSH_ZONE_CODES: ReadonlySet<number> = new Set([
  encodeZoneType('residential'),
  encodeZoneType('commercial'),
  encodeZoneType('industrial'),
  encodeZoneType('agricultural'),
]);

/** 撤销升密度后一格允许的最高密度。 */
export interface RolledBackMaxDensity {
  readonly zone: number;
  readonly maxDensity: number;
}

/** 取消工程要读写的已核数据。 */
export interface ConstructionsCancelContext
  extends TrackCancelContext, LineCancelContext, StandingMaps {
  /** 拿掉和替换路、铁轨、设施都经过它，每一格上还剩什么才对得上。 */
  readonly standing: TrackCancelContext['standing'];
  readonly objectsMap: Map<number, SyncFacilityObject>;
  readonly constructionsMap: Map<number, SyncConstruction>;
  readonly zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  readonly upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  readonly cancelledIdSet: ReadonlySet<number>;
  readonly cityLevel: number;
  readonly serverCancelledIds: ReadonlySet<number> | undefined;
  readonly paidForestCredit: { value: number };
  readonly zoneResult: AppliedZoneChanges;
  readonly consumedUndoTiles: Set<number>;
  readonly rolledBackCreatedZoneByTile: Map<number, number>;
  readonly rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  readonly waivedRezoneCost: { value: number };
}

/** 一起取消的工程退款以前查好的情况。 */
interface CancelSurvey {
  /** 按工程编号记下的、已经拿掉的路和铁轨。 */
  readonly tracks: ReadonlyMap<number, CancelledTrack>;
  /** 留下来的改建里，有没有靠别人付的钱换等级的格子。 */
  readonly isWaivedTile: WaivedTileLookup;
}

function computeCancelRefund(prev: SyncConstruction, ctx: ConstructionsCancelContext): number {
  const { serverNow } = ctx;
  if (canStillUndo(prev, ctx)) return prev.paid;
  if (prev.finishAt <= prev.startedAt || serverNow >= prev.finishAt) return 0;
  const totalMs = prev.finishAt - prev.startedAt;
  const remainingMs = prev.finishAt - serverNow;
  return mulDivFloor(prev.paid, Math.min(remainingMs, totalMs), totalMs);
}

/** 还在撤销窗口里，或者由服务端取消：不管完没完工都能退回原样、全额退款。 */
function canStillUndo(
  { id, undoUntil }: Pick<SyncConstruction, 'id' | 'undoUntil'>,
  { serverNow, serverCancelledIds }: ConstructionsCancelContext,
): boolean {
  return serverNow <= undoUntil || (serverCancelledIds?.has(id) ?? false);
}

function cancelRoadUpgradeConstruction(
  work: SyncConstruction,
  road: SyncRoadSegment,
  isWaivedTile: WaivedTileLookup,
  ctx: ConstructionsCancelContext,
  refundOf: RefundOf,
): number {
  if (encodeRoadLevelCode(road.grade, road.elevated) !== work.toLevel) {
    return refundCancelledUpgrade({ work, road, isReverted: false, isWaivedTile }, ctx, refundOf);
  }
  const fromSpec = decodeRoadLevelCode(work.fromLevel);
  if (!canStillUndo(work, ctx) || !fromSpec || ctx.cityLevel < getRoadUnlockLevel(fromSpec.grade)) {
    return 0;
  }
  ctx.standing.changeRoadSpec(road, { ...road, ...fromSpec });
  return refundCancelledUpgrade({ work, road, isReverted: true, isWaivedTile }, ctx, refundOf);
}

function doesRectOverlapOtherFacility(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  facilityId: number,
  rect: FacilityFootprintRect,
): boolean {
  for (const other of objectsMap.values()) {
    if (other.id === facilityId) continue;
    const overlapX =
      rect.anchorX < other.anchorX + other.width && rect.anchorX + rect.width > other.anchorX;
    const overlapY =
      rect.anchorY < other.anchorY + other.depth && rect.anchorY + rect.depth > other.anchorY;
    if (overlapX && overlapY) return true;
  }
  return false;
}

function computeUpgradeMaxForestRollback(
  tileCount: number,
  prev: SyncConstruction,
  refund: number,
  ctx: ConstructionsCancelContext,
): number {
  if (canStillUndo(prev, ctx)) {
    return tileCount;
  }
  const perTile = ctx.config.money.clearForestPerTile;
  const facilityOnlyCostFloor = Math.max(0, prev.paid - tileCount * perTile);
  if (perTile <= 0 || refund <= facilityOnlyCostFloor) {
    return 0;
  }
  return Math.min(tileCount, ceilDiv(refund - facilityOnlyCostFloor, perTile));
}

function rollbackUpgradeClearedForestTiles(
  rollback: VerifiedFacilityUpgradeRollback | undefined,
  prev: SyncConstruction,
  refund: number,
  ctx: ConstructionsCancelContext,
): void {
  if (!rollback || rollback.clearedForestTiles.length === 0) return;
  const maxRollback = computeUpgradeMaxForestRollback(
    rollback.clearedForestTiles.length,
    prev,
    refund,
    ctx,
  );
  rollbackClearedForest(rollback.clearedForestTiles, maxRollback, ctx);
}

function canRollbackCompletedPlantUpgrade(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  rollback: VerifiedFacilityUpgradeRollback | undefined,
  ctx: ConstructionsCancelContext,
): rollback is VerifiedFacilityUpgradeRollback {
  if (rollback?.facilityId !== obj.id) return false;
  const isRollbackableKind =
    obj.kind === 'utility_plant' ||
    (obj.kind === 'transport_facility' &&
      normalizeTransportHubSubtype(rollback.fromSubtype, rollback.fromLevel) === 'domesticAirport');
  if (obj.status !== 'active' || !isRollbackableKind) return false;
  if (!canStillUndo(prev, ctx)) return false;
  if (obj.level !== prev.toLevel) return false;
  return !doesRectOverlapOtherFacility(ctx.objectsMap, obj.id, {
    anchorX: rollback.fromAnchorX,
    anchorY: rollback.fromAnchorY,
    width: rollback.fromWidth,
    depth: rollback.fromDepth,
  });
}

function cancelFacilityUpgradeConstruction(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const rollback = ctx.upgradeRollbacksMap.get(prev.id);
  ctx.upgradeRollbacksMap.delete(prev.id);
  if (obj.status === 'upgrading') {
    ctx.objectsMap.set(prev.objectId, { ...obj, status: 'active' });
    rollbackUpgradeClearedForestTiles(rollback, prev, refund, ctx);
    return refund;
  }
  if (!canRollbackCompletedPlantUpgrade(prev, obj, rollback, ctx)) {
    return 0;
  }
  ctx.standing.replaceObject(obj, {
    ...obj,
    status: 'active',
    subtype: rollback.fromSubtype,
    level: rollback.fromLevel,
    anchorX: rollback.fromAnchorX,
    anchorY: rollback.fromAnchorY,
    width: rollback.fromWidth,
    depth: rollback.fromDepth,
  });
  rollbackUpgradeClearedForestTiles(rollback, prev, refund, ctx);
  return refund;
}

/** 取消换等级；换路口没有自己的对象，按时刻退，换环岛的还要收回清林额度。 */
function cancelUpgradeConstruction(
  prev: SyncConstruction,
  isWaivedTile: WaivedTileLookup,
  ctx: ConstructionsCancelContext,
  refundOf: RefundOf,
): number {
  if (isIntersectionConversion(prev)) {
    return cancelIntersectionConversion(
      prev,
      refundOf(prev.paid),
      ctx.paidForestCredit,
      ctx.config,
    );
  }
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    return cancelFacilityUpgradeConstruction(prev, obj, ctx, refundOf(prev.paid));
  }
  const road = ctx.roadsMap.get(prev.objectId);
  return road ? cancelRoadUpgradeConstruction(prev, road, isWaivedTile, ctx, refundOf) : 0;
}

/** 判断工程是否为单独清林。 */
export function isClearForestConstruction(
  item: Pick<SyncConstruction, 'kind' | 'fromLevel' | 'toLevel'>,
): boolean {
  return item.kind === 'build' && item.fromLevel === 0 && item.toLevel === 0;
}

/** 判断工程是否为划区的撤销窗口：编号指向自己，而且不是任何路、铁轨或设施。 */
export function isZoneUndoWindowConstruction(
  item: Pick<SyncConstruction, 'id' | 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  entityMaps: {
    objectsMap: ReadonlyMap<number, SyncFacilityObject>;
    roadsMap: ReadonlyMap<number, SyncRoadSegment>;
    railsMap: ReadonlyMap<number, SyncRailSegment>;
  },
): boolean {
  return (
    item.kind === 'build' &&
    item.fromLevel === 0 &&
    item.toLevel === 1 &&
    item.id === item.objectId &&
    !entityMaps.objectsMap.has(item.objectId) &&
    !entityMaps.roadsMap.has(item.objectId) &&
    !entityMaps.railsMap.has(item.objectId)
  );
}

function cancelClearForestConstruction(ctx: ConstructionsCancelContext, refund: number): number {
  const perTile = ctx.config.money.clearForestPerTile;
  if (perTile <= 0 || refund <= 0) return 0;
  const maxRefundable = ctx.paidForestCredit.value * perTile;
  const effectiveRefund = Math.min(refund, maxRefundable);
  if (effectiveRefund > 0) {
    const deductedTiles = Math.min(ctx.paidForestCredit.value, ceilDiv(effectiveRefund, perTile));
    ctx.paidForestCredit.value -= deductedTiles;
  }
  return effectiveRefund;
}

/** 取消新建工程会不会拿掉这座设施；已经启用的只有服务端能取消。 */
function isFacilityRemovable(
  { id }: Pick<SyncConstruction, 'id'>,
  { status }: SyncFacilityObject,
  { serverCancelledIds }: ConstructionsCancelContext,
): boolean {
  return !isObjectOperational(status) || (serverCancelledIds?.has(id) ?? false);
}

/** 取消新建的设施；退款超出造价的部分是清林费，按这部分折算要恢复的森林格数。 */
function cancelFacilityBuildConstruction(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  if (!isFacilityRemovable(prev, obj, ctx)) return 0;
  deductRemovedStation(obj.id, ctx);
  ctx.standing.removeObject(obj);
  ctx.deletedObjectIds.add(obj.id);
  const perTile = ctx.config.money.clearForestPerTile;
  const refundedForest = refund - getFacilityBuildCost(obj, ctx.config);
  if (perTile > 0 && refundedForest > 0) {
    rollbackClearedForest(
      collectFacilityClearedForestTiles(obj, ctx),
      ceilDiv(refundedForest, perTile),
      ctx,
    );
  }
  return refund;
}

function isExactRevertedUndoTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  zoneResult: AppliedZoneChanges,
): boolean {
  return (
    (zoneResult.prevZoneGrid[tile] ?? 0) === run.newZone &&
    (zoneResult.prevDensityGrid[tile] ?? 0) === run.newDensity &&
    (zoneResult.zoneGrid[tile] ?? 0) === run.prevZone &&
    (zoneResult.densityGrid[tile] ?? 0) === run.prevDensity
  );
}

function isUndoRevertedPrepaidForestTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
): boolean {
  return (
    !BRUSH_ZONE_CODES.has(run.prevZone) &&
    BRUSH_ZONE_CODES.has(run.newZone) &&
    ctx.terrain !== undefined &&
    isTerrainSurfaceForest(ctx.terrain.surface[tile] ?? 0) &&
    !ctx.clearedForestSet.has(tile)
  );
}

function recordRolledBackZoneTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
): void {
  if (run.newZone !== run.prevZone && run.newZone !== 0) {
    ctx.rolledBackCreatedZoneByTile.set(tile, run.newZone);
    return;
  }
  if (run.newZone === run.prevZone && run.newZone !== 0 && run.newDensity > run.prevDensity) {
    const existing = ctx.rolledBackMaxDensityByTile.get(tile);
    if (!existing || run.prevDensity < existing.maxDensity) {
      ctx.rolledBackMaxDensityByTile.set(tile, { zone: run.newZone, maxDensity: run.prevDensity });
    }
  }
}

function accumulateZoneUndoRunRollback(
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
  acc: { waiver: number; origZoneCost: number; forestTiles: number },
): void {
  const end = Math.min(MAP_TILE_COUNT, run.start + run.count);
  const revertTileCost = computeZoneTileTransitionCost(
    run.newZone,
    run.newDensity,
    run.prevZone,
    run.prevDensity,
    ctx.config,
  );
  const origTileCost = computeZoneTileTransitionCost(
    run.prevZone,
    run.prevDensity,
    run.newZone,
    run.newDensity,
    ctx.config,
  );
  for (let tile = run.start; tile < end; tile++) {
    if (ctx.consumedUndoTiles.has(tile)) continue;
    if (!isExactRevertedUndoTile(tile, run, ctx.zoneResult)) continue;
    ctx.consumedUndoTiles.add(tile);
    recordRolledBackZoneTile(tile, run, ctx);
    acc.waiver += revertTileCost;
    acc.origZoneCost += origTileCost;
    if (isUndoRevertedPrepaidForestTile(tile, run, ctx)) acc.forestTiles += 1;
  }
}

function cancelZoneUndoConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
): number {
  const win = ctx.zoneUndoWindowsMap.get(prev.id);
  ctx.zoneUndoWindowsMap.delete(prev.id);
  if (!win || !canStillUndo({ id: prev.id, undoUntil: win.undoUntil }, ctx)) return 0;
  const acc = { waiver: 0, origZoneCost: 0, forestTiles: 0 };
  for (const run of win.runs) {
    accumulateZoneUndoRunRollback(run, ctx, acc);
  }
  ctx.waivedRezoneCost.value += acc.waiver;
  const perTile = ctx.config.money.clearForestPerTile;
  const refundedForestTiles =
    perTile > 0 ? Math.min(acc.forestTiles, win.forestTilesPaid, ctx.paidForestCredit.value) : 0;
  ctx.paidForestCredit.value -= refundedForestTiles;
  return Math.min(win.paid, acc.origZoneCost + refundedForestTiles * perTile);
}

/** 工程新建的设施；工程不是建设施时没有。 */
function findBuiltFacility(
  work: SyncConstruction,
  { objectsMap, linesMap, zoneUndoWindowsMap }: ConstructionsCancelContext,
): SyncFacilityObject | undefined {
  const isBuildWork = work.kind === 'build' && !isClearForestConstruction(work);
  if (!isBuildWork || linesMap.has(work.objectId) || zoneUndoWindowsMap.has(work.id)) {
    return undefined;
  }
  return objectsMap.get(work.objectId);
}

function cancelBuildConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  if (isClearForestConstruction(prev)) return cancelClearForestConstruction(ctx, refund);
  const obj = findBuiltFacility(prev, ctx);
  return obj
    ? cancelFacilityBuildConstruction(prev, obj, ctx, refund)
    : cancelZoneUndoConstruction(prev, ctx);
}

function hasOtherHubInSameGroup(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  obj: SyncFacilityObject,
): boolean {
  if (obj.kind !== 'transport_facility') return false;
  const key = normalizeTransportHubSubtype(obj.subtype, obj.level);
  if (!key) return false;
  const group = getTransportHubUniqueGroup(key);
  for (const other of objectsMap.values()) {
    if (other.id === obj.id || other.kind !== 'transport_facility') continue;
    const otherKey = normalizeTransportHubSubtype(other.subtype, other.level);
    if (otherKey && getTransportHubUniqueGroup(otherKey) === group) {
      return true;
    }
  }
  return false;
}

function undoFacilityDemolishConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
): void {
  if (!canStillUndo(prev, ctx)) return;
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj?.status !== 'demolishing') return;
  if (hasOtherHubInSameGroup(ctx.objectsMap, obj)) return;
  ctx.objectsMap.set(obj.id, { ...obj, status: 'active' });
}

function cancelSingleConstruction(
  prev: SyncConstruction,
  { tracks, isWaivedTile }: CancelSurvey,
  ctx: ConstructionsCancelContext,
): number {
  if (prev.kind === 'demolish') {
    undoFacilityDemolishConstruction(prev, ctx);
    return 0;
  }
  const refundOf = (paid: number): number => computeCancelRefund({ ...prev, paid }, ctx);
  const line = ctx.linesMap.get(prev.objectId);
  if (line) return cancelLineConstruction(prev, line, ctx, refundOf);
  const track = tracks.get(prev.id);
  if (track) return refundCancelledTrack(prev, track, isWaivedTile, ctx, refundOf);
  if (prev.kind === 'upgrade') return cancelUpgradeConstruction(prev, isWaivedTile, ctx, refundOf);
  return cancelBuildConstruction(prev, ctx, refundOf(prev.paid));
}

/** 工程新修的路或铁轨；工程不是修路铺轨时没有。 */
function findBuiltTrack(
  { id, objectId, ...work }: SyncConstruction,
  ctx: ConstructionsCancelContext,
): CancelledTrack | undefined {
  const isTrackWork = work.kind === 'build' && !isClearForestConstruction(work);
  const belongsToOther =
    ctx.zoneUndoWindowsMap.has(id) || ctx.objectsMap.has(objectId) || ctx.linesMap.has(objectId);
  if (!isTrackWork || belongsToOther) return undefined;
  const road = ctx.roadsMap.get(objectId);
  if (road) return { kind: 'road', line: road };
  const rail = ctx.railsMap.get(objectId);
  return rail && { kind: 'rail', line: rail };
}

/**
 * 空出全部要取消的路、铁轨和设施占的格子，返回按工程编号记下的路和铁轨；同一条线有几个工程时
 * 只记第一个。
 */
function vacateCancelledTiles(
  works: readonly SyncConstruction[],
  ctx: ConstructionsCancelContext,
): Map<number, CancelledTrack> {
  const tracks = new Map<number, CancelledTrack>();
  for (const work of works) {
    const facility = findBuiltFacility(work, ctx);
    if (facility && isFacilityRemovable(work, facility, ctx)) ctx.standing.vacateObject(facility);
    const track = findBuiltTrack(work, ctx);
    if (!track) continue;
    if (track.kind === 'road') ctx.standing.removeRoad(track.line);
    else ctx.standing.removeRail(track.line);
    ctx.deletedObjectIds.add(track.line.id);
    tracks.set(work.id, track);
  }
  return tracks;
}

/**
 * 取消上报的工程，返回一共可以退的钱。
 *
 * 一起取消的几段路和设施共用的格子都会空出来，不能互相当成还占着，所以先空出格子再逐个退款。
 * 路和铁轨先退：它们的清林费按还没恢复的森林格核对，设施只恢复剩下的格子。
 */
export function applyConstructionsCancel(
  ctx: ConstructionsCancelContext,
  clips: ClipCollector,
): number {
  const works = [...ctx.cancelledIdSet].flatMap((id) => ctx.constructionsMap.get(id) ?? []);
  if (works.length < ctx.cancelledIdSet.size) clips.add('UNKNOWN_CANCELLED_CONSTRUCTION');
  const tracks = vacateCancelledTiles(works, ctx);
  const isWaivedTile = ctx.ledgers.createWaivedTileLookup(ctx.cancelledIdSet, ctx.deletedObjectIds);
  const ordered = [
    ...works.filter(({ id }) => tracks.has(id)),
    ...works.filter(({ id }) => !tracks.has(id)),
  ];
  let validCancelRefund = 0;
  for (const { id } of ordered) {
    const work = ctx.constructionsMap.get(id);
    if (!work) continue;
    validCancelRefund += cancelSingleConstruction(work, { tracks, isWaivedTile }, ctx);
    ctx.constructionsMap.delete(id);
  }
  for (const { id, objectId } of ctx.constructionsMap.values()) {
    if (ctx.deletedObjectIds.has(objectId)) ctx.constructionsMap.delete(id);
  }
  return validCancelRefund;
}
