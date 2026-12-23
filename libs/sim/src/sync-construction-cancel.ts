/** 服务端核对取消和撤销工程：按时刻核算退款，把工程对象、清掉的森林和划区恢复到开工前。 */

import type {
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { encodeZoneType } from './codec-sections';
import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { ceilDiv, mulDivFloor } from './fixed-math';
import { withOverpassTiles } from './rail-crossing';
import {
  computeRoadTileUnitCost,
  decodeRoadLevelCode,
  EMPTY_TILE_ROAD_INFO,
  encodeRoadLevelCode,
  getRoadUnlockLevel,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import type { RoadOccupancyLookup } from './road-geometry';
import {
  computeZoneTileTransitionCost,
  getEffectiveSegmentLength,
  getFacilityBuildCost,
  isObjectOperational,
} from './sync-costs';
import type { AppliedZoneChanges } from './sync-costs';
import {
  collectFacilityClearedForestTiles,
  collectPathClearedForestTiles,
  rollbackClearedForest,
} from './sync-forest-rollback';
import { findPaidOverpassTiles, isGroundHighway, listTracksBefore } from './sync-overpass';
import { computeRailCancelBasis, resolveGroundBaseKind } from './sync-rail-verify';
import { MutableRoadOccupancy, recordCancelledBuildRoadTileCredits } from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import { cancelLineConstruction } from './sync-transit-construction';
import type { KeptStationWork } from './sync-transit-construction';
import { MAP_TILE_COUNT } from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import type {
  VerifiedFacilityUpgradeRollback,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';

function computeCancelRefund(
  prev: SyncConstruction,
  serverNow: number,
  serverCancelledIds?: ReadonlySet<number>,
): number {
  if (prev.kind === 'demolish') {
    return 0;
  }
  if (serverCancelledIds?.has(prev.id)) {
    return prev.paid;
  }
  if (serverNow <= prev.undoUntil) {
    return prev.paid;
  }
  if (prev.finishAt <= prev.startedAt || serverNow >= prev.finishAt) {
    return 0;
  }
  const totalMs = prev.finishAt - prev.startedAt;
  const remainingMs = prev.finishAt - serverNow;
  return mulDivFloor(prev.paid, Math.min(remainingMs, totalMs), totalMs);
}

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
export interface ConstructionsCancelContext {
  constructionsMap: Map<number, SyncConstruction>;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  linesMap: Map<number, SyncTransitLine>;
  cancelledIdSet: ReadonlySet<number>;
  /** 同批上报移除的设施。 */
  removedObjectIds: ReadonlySet<number>;
  keptStationWork: Map<number, KeptStationWork>;
  cityLevel: number;
  serverNow: number;
  serverCancelledIds: ReadonlySet<number> | undefined;
  terrain: SimTerrainView | undefined;
  clearedForestSet: Set<number>;
  paidForestCredit: { value: number };
  cancelledRoadCredits: RemovedRoadTileCreditMap;
  zoneResult: AppliedZoneChanges;
  consumedUndoTiles: Set<number>;
  rolledBackCreatedZoneByTile: Map<number, number>;
  rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  waivedRezoneCost: { value: number };
  config: BalanceConfig;
}

function cancelRoadUpgradeConstruction(
  prev: SyncConstruction,
  road: SyncRoadSegment,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const currentLevel = encodeRoadLevelCode(road.grade, road.elevated);
  if (currentLevel !== prev.toLevel) {
    return refund;
  }
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > prev.undoUntil && !isServerCancelled) {
    return 0;
  }
  const fromSpec = decodeRoadLevelCode(prev.fromLevel);
  if (!fromSpec || ctx.cityLevel < getRoadUnlockLevel(fromSpec.grade)) {
    return 0;
  }
  ctx.roadsMap.set(prev.objectId, {
    ...road,
    grade: fromSpec.grade,
    elevated: fromSpec.elevated,
  });
  return refund;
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
  if (ctx.serverNow <= prev.undoUntil || (ctx.serverCancelledIds?.has(prev.id) ?? false)) {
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
  rollbackClearedForest(rollback.clearedForestTiles, ctx, maxRollback, ctx.clearedForestSet);
}

function canRollbackCompletedPlantUpgrade(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  rollback: VerifiedFacilityUpgradeRollback | undefined,
  ctx: ConstructionsCancelContext,
): rollback is VerifiedFacilityUpgradeRollback {
  if (rollback?.facilityId !== obj.id) return false;
  if (obj.status !== 'active' || obj.kind !== 'utility_plant') return false;
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > prev.undoUntil && !isServerCancelled) return false;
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
  ctx.objectsMap.set(prev.objectId, {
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

function cancelUpgradeConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    return cancelFacilityUpgradeConstruction(prev, obj, ctx, refund);
  }
  const road = ctx.roadsMap.get(prev.objectId);
  if (road) {
    return cancelRoadUpgradeConstruction(prev, road, ctx, refund);
  }
  return 0;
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

function buildLocalRoadOccupancy(
  tiles: readonly number[],
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
): MutableRoadOccupancy | undefined {
  if (roadsMap.size === 0 || tiles.length === 0) {
    return undefined;
  }
  const tileSet = new Set<number>(tiles);
  const overlapping: SyncRoadSegment[] = [];
  for (const other of roadsMap.values()) {
    if (other.tiles.some((t) => tileSet.has(t))) {
      overlapping.push(other);
    }
  }
  return overlapping.length > 0 ? new MutableRoadOccupancy(overlapping) : undefined;
}

function computeExistingSameLayerStaticUnitCost(
  occupancy: MutableRoadOccupancy | undefined,
  road: SyncRoadSegment,
  tileIdx: number,
  baseKind: 'flat' | 'slope' | 'bridge',
  config: BalanceConfig,
): number {
  const existingSpec = occupancy?.getMaxExistingSameLayerSpec(road, tileIdx, config);
  if (!existingSpec) return 0;
  const oldKind = resolveRoadTileTerrainKind(
    baseKind,
    existingSpec.grade,
    existingSpec.elevated,
    EMPTY_TILE_ROAD_INFO,
  );
  return computeRoadTileUnitCost(existingSpec.grade, existingSpec.elevated, oldKind, config);
}

/** 取消的路经过的各格原有什么路；它自己付过钱的跨铁路桥也算上，比它后修的铁轨不算。 */
function createCancelledRoadLookup(
  road: SyncRoadSegment,
  occupancy: MutableRoadOccupancy | undefined,
  { railsMap, config }: Pick<ConstructionsCancelContext, 'railsMap' | 'config'>,
): RoadOccupancyLookup {
  const lookup = occupancy?.lookup ?? (() => EMPTY_TILE_ROAD_INFO);
  if (!isGroundHighway(road)) return lookup;
  const laidTiles = new Set(
    road.tiles.filter((_, i) => occupancy?.getMaxExistingSameLayerSpec(road, i, config)),
  );
  const crossed = listTracksBefore(railsMap.values(), road.id);
  return withOverpassTiles(
    lookup,
    findPaidOverpassTiles(road.tiles, crossed, (tile) => laidTiles.has(tile)),
  );
}

/** 取消的路自己的造价，不含清林；它已经从 `roadsMap` 里移除。 */
function computeRoadOnlyCostFloor(
  road: SyncRoadSegment,
  ctx: Pick<ConstructionsCancelContext, 'roadsMap' | 'railsMap' | 'terrain' | 'config'>,
): number {
  const { terrain, config } = ctx;
  const flatUnit = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  const occupancy = buildLocalRoadOccupancy(road.tiles, ctx.roadsMap);
  const lookup = createCancelledRoadLookup(road, occupancy, ctx);
  let sum = Math.max(0, getEffectiveSegmentLength(road) - road.tiles.length) * flatUnit;
  for (const [i, tile] of road.tiles.entries()) {
    const baseKind = terrain ? resolveGroundBaseKind(terrain, tile) : 'flat';
    const terrainKind = terrain
      ? resolveRoadTileTerrainKind(baseKind, road.grade, road.elevated, lookup(tile))
      : 'flat';
    const newUnit = computeRoadTileUnitCost(road.grade, road.elevated, terrainKind, config);
    const existingUnit = computeExistingSameLayerStaticUnitCost(
      occupancy,
      road,
      i,
      baseKind,
      config,
    );
    sum += Math.max(0, newUnit - existingUnit);
  }
  return sum;
}

/** 退款超出工程本身造价的部分是清林费，按这部分折算要恢复的森林格数。 */
function rollbackRefundedForest(
  candidates: readonly number[],
  refundedForestCost: number,
  ctx: ConstructionsCancelContext,
): void {
  const perTile = ctx.config.money.clearForestPerTile;
  if (refundedForestCost <= 0 || perTile <= 0) return;
  rollbackClearedForest(
    candidates,
    ctx,
    ceilDiv(refundedForestCost, perTile),
    ctx.clearedForestSet,
  );
}

function cancelFacilityBuildConstruction(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (isObjectOperational(obj.status) && !isServerCancelled) {
    return 0;
  }
  ctx.objectsMap.delete(prev.objectId);
  rollbackRefundedForest(
    collectFacilityClearedForestTiles(obj, ctx.clearedForestSet, ctx.terrain),
    refund - getFacilityBuildCost(obj, ctx.config),
    ctx,
  );
  return refund;
}

function cancelRoadBuildConstruction(
  prev: SyncConstruction,
  road: SyncRoadSegment,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  ctx.roadsMap.delete(prev.objectId);
  const roadOnlyCostFloor = computeRoadOnlyCostFloor(road, ctx);
  const unrefundedPriorCredit = Math.max(0, roadOnlyCostFloor - prev.paid);
  if (unrefundedPriorCredit > 0) {
    recordCancelledBuildRoadTileCredits(road, unrefundedPriorCredit, ctx.cancelledRoadCredits);
  }
  rollbackRefundedForest(
    collectPathClearedForestTiles(road.tiles, ctx.clearedForestSet, ctx.terrain),
    refund - roadOnlyCostFloor,
    ctx,
  );
  return refund;
}

function cancelRailBuildConstruction(
  prev: SyncConstruction,
  rail: SyncRailSegment,
  ctx: ConstructionsCancelContext,
): number {
  ctx.railsMap.delete(prev.objectId);
  const { duplicatedCost, trackCost } = computeRailCancelBasis(
    rail,
    [...ctx.railsMap.values()],
    ctx.roadsMap.values(),
    ctx.terrain,
    ctx.config,
  );
  const refund = computeCancelRefund(
    { ...prev, paid: Math.max(0, prev.paid - duplicatedCost) },
    ctx.serverNow,
    ctx.serverCancelledIds,
  );
  rollbackRefundedForest(
    collectPathClearedForestTiles(rail.tiles, ctx.clearedForestSet, ctx.terrain),
    refund - trackCost,
    ctx,
  );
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
  if (!win) return 0;
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > win.undoUntil && !isServerCancelled) return 0;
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

function cancelBuildConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  if (isClearForestConstruction(prev)) {
    return cancelClearForestConstruction(ctx, refund);
  }
  if (ctx.zoneUndoWindowsMap.has(prev.id)) {
    return cancelZoneUndoConstruction(prev, ctx);
  }
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    return cancelFacilityBuildConstruction(prev, obj, ctx, refund);
  }
  const road = ctx.roadsMap.get(prev.objectId);
  if (road) {
    return cancelRoadBuildConstruction(prev, road, ctx, refund);
  }
  const rail = ctx.railsMap.get(prev.objectId);
  if (rail) {
    return cancelRailBuildConstruction(prev, rail, ctx);
  }
  if (isZoneUndoWindowConstruction(prev, ctx)) {
    return cancelZoneUndoConstruction(prev, ctx);
  }
  return 0;
}

function applySingleConstructionCancel(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
): number {
  if (prev.kind === 'demolish') {
    return 0;
  }
  const refundOf = (paid: number): number =>
    computeCancelRefund({ ...prev, paid }, ctx.serverNow, ctx.serverCancelledIds);
  const line = ctx.linesMap.get(prev.objectId);
  if (line) {
    return cancelLineConstruction(prev, line, ctx, refundOf);
  }
  const refund = refundOf(prev.paid);
  if (prev.kind === 'upgrade') {
    return cancelUpgradeConstruction(prev, ctx, refund);
  }
  return cancelBuildConstruction(prev, ctx, refund);
}

/** 逐个取消上报的工程，返回一共可以退的钱。 */
export function applyConstructionsCancel(
  ctx: ConstructionsCancelContext,
  clips: ClipCollector,
): number {
  let validCancelRefund = 0;
  for (const cancelId of ctx.cancelledIdSet) {
    const prev = ctx.constructionsMap.get(cancelId);
    if (!prev) {
      clips.add('UNKNOWN_CANCELLED_CONSTRUCTION');
      continue;
    }
    validCancelRefund += applySingleConstructionCancel(prev, ctx);
    ctx.constructionsMap.delete(cancelId);
  }
  return validCancelRefund;
}
