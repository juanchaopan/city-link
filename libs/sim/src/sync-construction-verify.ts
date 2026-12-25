/** 服务端核对上报的工程：对象是否存在、付了多少钱、最早和最晚什么时候完工。 */

import type {
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { ceilDiv, clampInt, mulDivCeil } from './fixed-math';
import { isIntersectionConversion } from './intersection-works';
import { countWorkTiles, sumCharges } from './line-billing';
import {
  computeRoadBaseDurationSec,
  decodeRoadLevelCode,
  encodeRoadLevelCode,
  getRoadUnlockLevel,
} from './road-geometry';
import {
  isClearForestConstruction,
  isZoneUndoWindowConstruction,
} from './sync-construction-cancel';
import { isSettledRoadUpgrade, listSettledRoadUpgrades } from './sync-construction-settle';
import { getFacilityConstructionSec } from './sync-costs';
import type { VerifiedFacilityUpgradeMeta } from './sync-facility-apply';
import {
  computeBaselineUtilityUpgradeMaxCost,
  computeUtilityUpgradeMinDurationSec,
  isUtilityUpgradeTargetLevelUnlocked,
} from './sync-facility-verify';
import {
  getMaxIntersectionConversionMs,
  isValidIntersectionConversion,
} from './sync-intersection-verify';
import { isGroundHighway } from './sync-overpass';
import type { OverpassLedger } from './sync-overpass';
import { toRoadShape } from './sync-rail-verify';
import { computeRoadUpgradeCosts } from './sync-road-verify';
import type { MutableRoadOccupancy, RoadUpgradeCosts } from './sync-road-verify';
import {
  countLineTiles,
  countPaidTrackTiles,
  listStationsFundedBy,
  resolveLineWorkDuration,
} from './sync-transit-construction';
import type { KeptStationWork, LineWorkDuration } from './sync-transit-construction';
import type { LineApplyResult } from './sync-transit-verify';
import {
  addCostById,
  computeMinFinishAt,
  MS_PER_SEC,
  resolveVerifiedStartedAt,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import type { WorkLedgerBook } from './sync-work-ledger';
import type { SimTerrainView } from './terrain-view';
import type {
  VerifiedFacilityUpgradeRollback,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';

const MAX_CONSTRUCTIONS_PER_CITY = 16_384;
const MAX_ZONE_UNDO_WINDOWS = 256;
const MAX_FACILITY_UPGRADE_ROLLBACKS = 1_024;

/** 本批划区改动里可以撤销的部分。 */
export interface BatchZoneUndoDiff {
  readonly runs: VerifiedZoneUndoRun[];
  readonly forestTilesPaid: number;
  /** 这一批开的撤销窗口的编号；一批最多开一个，还没开时没有。 */
  openedWindowId: number | undefined;
}

/** 核对一批工程所需的城市状态和还没分出去的造价。 */
export interface ConstructionsUpsertContext {
  constructionsMap: Map<number, SyncConstruction>;
  ledgers: WorkLedgerBook;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  batchZoneUndoDiff: BatchZoneUndoDiff;
  isBaselineRebuild: boolean;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  linesMap: ReadonlyMap<number, SyncTransitLine>;
  buildingsMap: Map<number, SyncBuilding>;
  vacatingBuildings: readonly SyncBuilding[];
  cancelledIdSet: ReadonlySet<number>;
  /** 线路工程取消后继续建的站，造价和时刻沿用原来的工程。 */
  keptStationWork: Map<number, KeptStationWork>;
  remainingBuildCostByObjectId: Map<number, number>;
  remainingUpgradeCostByObjectId: Map<number, number>;
  remainingBuildForestCost: { value: number };
  remainingBuildForestCostById: Map<number, number>;
  remainingIndependentClearForestCost: { value: number };
  remainingZoneBuildCost: { value: number };
  roadUpgradeCostFloor: { value: number };
  /** 本批换路口一共至少要花的钱。 */
  intersectionCostFloor: { value: number };
  effectiveClearedForestTiles: number;
  infraUncoveredForestById: ReadonlyMap<number, number>;
  facilityUncoveredForestById: ReadonlyMap<number, number>;
  facilityUpgradeMetaById: ReadonlyMap<number, VerifiedFacilityUpgradeMeta>;
  /** 本批动工的线路要新挖的格数和要等的在建站。 */
  lines: Pick<LineApplyResult, 'newTileCountById' | 'stationWaitById'>;
  cityLevel: number;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  overpasses: OverpassLedger;
  windowStart: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  config: BalanceConfig;
}

function doesPathOverlapVacating(
  tiles: readonly number[],
  vacating: readonly SyncBuilding[],
): boolean {
  if (vacating.length === 0) return false;
  for (const tile of tiles) {
    const x = tile & 255;
    const y = tile >> 8;
    for (const b of vacating) {
      if (x >= b.anchorX && x < b.anchorX + b.width && y >= b.anchorY && y < b.anchorY + b.depth) {
        return true;
      }
    }
  }
  return false;
}

function doesFacilityOverlapVacating(
  rect: FacilityFootprintRect,
  vacating: readonly SyncBuilding[],
): boolean {
  for (const b of vacating) {
    const overlapX = rect.anchorX < b.anchorX + b.width && rect.anchorX + rect.width > b.anchorX;
    const overlapY = rect.anchorY < b.anchorY + b.depth && rect.anchorY + rect.depth > b.anchorY;
    if (overlapX && overlapY) return true;
  }
  return false;
}

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

/** 一个道路改建工程单独算的全价和差价。 */
function computeUpgradeWorkCosts(
  constructionId: number,
  road: SyncRoadSegment,
  target: RoadSpec,
  ctx: ConstructionsUpsertContext,
): RoadUpgradeCosts {
  return computeRoadUpgradeCosts({
    road,
    targetGrade: target.grade,
    targetElevated: target.elevated,
    terrain: ctx.terrain,
    occupancy: ctx.occupancy,
    crossedRails: isGroundHighway(target)
      ? ctx.overpasses.listRailsBeforeUpgrade({
          id: constructionId,
          isVerified: ctx.constructionsMap.has(constructionId),
        })
      : undefined,
    config: ctx.config,
  });
}

/**
 * 几条路都经过的格子换等级只付一次钱：上报的钱不够全部差价时，别的路已经修到这个等级的格子，
 * 和同一批别的改建付过的格子不再收。
 */
function waiveSharedTiles(
  { toLevel, paid }: Pick<SyncConstruction, 'toLevel' | 'paid'>,
  costs: RoadUpgradeCosts,
  ledgers: WorkLedgerBook,
): RoadUpgradeCosts {
  if (paid >= costs.deltaCost) return costs;
  const charges = costs.charges.map((charge) =>
    costs.laidTiles.has(charge.tile) || ledgers.isUpgradePaid(toLevel, charge.tile)
      ? { ...charge, amount: 0 }
      : charge,
  );
  return { ...costs, charges, deltaCost: costs.extraCost + sumCharges(charges) };
}

function resolveRoadConstructionDurationSec(
  item: Pick<SyncConstruction, 'id' | 'kind' | 'toLevel'>,
  road: SyncRoadSegment,
  ctx: ConstructionsUpsertContext,
): number {
  const target: RoadSpec =
    item.kind === 'upgrade' ? (decodeRoadLevelCode(item.toLevel) ?? road) : road;
  const baseSec = computeRoadBaseDurationSec(
    target.grade,
    target.elevated,
    countWorkTiles(road),
    ctx.config,
  );
  let roadSec = baseSec;
  if (item.kind === 'upgrade') {
    const costs = computeUpgradeWorkCosts(item.id, road, target, ctx);
    if (costs.deltaCost > 0 && costs.fullCost > 0) {
      roadSec = Math.max(1, mulDivCeil(baseSec, costs.deltaCost, costs.fullCost));
    }
  }
  if (doesPathOverlapVacating(road.tiles, ctx.vacatingBuildings)) {
    return Math.max(roadSec, ctx.config.time.constructionSec.expropriateOrDisconnectVacate);
  }
  return roadSec;
}

function resolveFacilityConstructionBaseSec(
  item: Pick<SyncConstruction, 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  config: BalanceConfig,
): number {
  if (item.kind === 'upgrade' && item.toLevel > 0) {
    if (obj.kind === 'utility_plant' && item.toLevel > item.fromLevel && item.fromLevel >= 1) {
      return computeUtilityUpgradeMinDurationSec(obj, item.fromLevel, item.toLevel, config);
    }
    return getFacilityConstructionSec({ ...obj, level: item.toLevel }, config);
  }
  return getFacilityConstructionSec(obj, config);
}

function resolveFacilityConstructionDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  ctx: ConstructionsUpsertContext,
): number {
  const upgradeMeta =
    item.kind === 'upgrade' ? ctx.facilityUpgradeMetaById.get(item.objectId) : undefined;
  const footprintRect = upgradeMeta?.targetRect ?? obj;
  const baseSec = upgradeMeta
    ? upgradeMeta.durationSec
    : resolveFacilityConstructionBaseSec(item, obj, ctx.config);
  const sec = doesFacilityOverlapVacating(footprintRect, ctx.vacatingBuildings)
    ? Math.max(baseSec, ctx.config.time.constructionSec.expropriateOrDisconnectVacate)
    : baseSec;
  return sec * MS_PER_SEC;
}

type ConstructionShape = Pick<
  SyncConstruction,
  'id' | 'objectId' | 'kind' | 'fromLevel' | 'toLevel' | 'paid'
>;

function resolveLineDuration(
  item: ConstructionShape,
  ctx: ConstructionsUpsertContext,
): LineWorkDuration | undefined {
  const line = ctx.linesMap.get(item.objectId);
  if (!line) return undefined;
  const newTileCount =
    item.kind === 'build' ? countLineTiles(line) : (ctx.lines.newTileCountById.get(line.id) ?? 0);
  return resolveLineWorkDuration(item, line, newTileCount, ctx);
}

/** 清林工程付的钱够清几格，就要清多久。 */
function resolveClearingMs(
  { paid }: Pick<SyncConstruction, 'paid'>,
  { money, time }: BalanceConfig,
): number {
  const perTileCost = money.clearForestPerTile;
  const tiles = perTileCost > 0 ? Math.floor(paid / perTileCost) : 0;
  return tiles * time.constructionSec.clearForestPerTile * MS_PER_SEC;
}

function resolveConstructionDurationMs(
  item: ConstructionShape,
  ctx: ConstructionsUpsertContext,
): number {
  if (item.kind === 'demolish') return 0;
  if (isClearForestConstruction(item)) return resolveClearingMs(item, ctx.config);
  const lineWork = resolveLineDuration(item, ctx);
  if (lineWork) return lineWork.minSec * MS_PER_SEC;
  const obj = ctx.objectsMap.get(item.objectId);
  if (obj) return resolveFacilityConstructionDurationMs(item, obj, ctx);
  const rail = ctx.railsMap.get(item.objectId);
  const road = ctx.roadsMap.get(item.objectId) ?? (rail && toRoadShape(rail));
  if (road) return resolveRoadConstructionDurationSec(item, road, ctx) * MS_PER_SEC;
  if (isZoneUndoWindowConstruction(item, ctx)) {
    return ctx.config.time.operation.undoWindowSec * MS_PER_SEC;
  }
  return 0;
}

function shouldClampSplitUpgradeDuration(
  itemKind: SyncConstruction['kind'],
  obj: SyncFacilityObject,
  hasUpgradeMeta: boolean,
  isBaselineRebuild: boolean,
): boolean {
  return (
    itemKind === 'upgrade' &&
    !hasUpgradeMeta &&
    !isBaselineRebuild &&
    obj.status === 'upgrading' &&
    obj.finishAt >= obj.startedAt
  );
}

function resolveFacilityMaxDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  durationMs: number,
  ctx: ConstructionsUpsertContext,
): number {
  const upgradeMeta =
    item.kind === 'upgrade' ? ctx.facilityUpgradeMetaById.get(item.objectId) : undefined;
  const facForestTiles = ctx.facilityUncoveredForestById.get(item.objectId) ?? 0;
  const forestExtraMs =
    facForestTiles * ctx.config.time.constructionSec.clearForestPerTile * MS_PER_SEC;
  const verifiedToLevel = upgradeMeta ? upgradeMeta.toLevel : item.toLevel;
  const fullSec =
    item.kind === 'upgrade' && verifiedToLevel > 0
      ? getFacilityConstructionSec({ ...obj, level: verifiedToLevel }, ctx.config)
      : 0;
  let maxMs = Math.max(durationMs, fullSec * MS_PER_SEC) + forestExtraMs;
  if (doesFacilityOverlapVacating(upgradeMeta?.targetRect ?? obj, ctx.vacatingBuildings)) {
    maxMs = Math.max(
      maxMs,
      ctx.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC,
    );
  }
  if (
    shouldClampSplitUpgradeDuration(
      item.kind,
      obj,
      upgradeMeta !== undefined,
      ctx.isBaselineRebuild,
    )
  ) {
    maxMs = Math.min(maxMs, Math.max(durationMs, obj.finishAt - obj.startedAt));
  }
  return maxMs;
}

function hasRoadOrRail(objectId: number, ctx: ConstructionsUpsertContext): boolean {
  return ctx.roadsMap.has(objectId) || ctx.railsMap.has(objectId);
}

/**
 * 清林最多可以等多久才开始：修路时选的环岛，占地里的林接在同时动工的路和别的环岛后面清，
 * 所以最多等它们一个接一个做完。没有同时动工的路就是单独清林，马上开始。
 *
 * 重建基线时那些工程可能已经完工、不在存档里了，等了多久以存档为准。
 */
function resolveMaxClearingWaitMs(
  { id }: Pick<SyncConstruction, 'id'>,
  startedAt: number,
  { constructionsMap, roadsMap, isBaselineRebuild }: ConstructionsUpsertContext,
): number {
  if (isBaselineRebuild) return Number.MAX_SAFE_INTEGER;
  const works = [...constructionsMap.values()].filter(
    (work) => work.id !== id && work.startedAt === startedAt && work.kind !== 'demolish',
  );
  const hasRoadWork = works.some(
    (work) => roadsMap.has(work.objectId) && !isClearForestConstruction(work),
  );
  if (!hasRoadWork) return 0;
  return works.reduce((waitMs, work) => waitMs + work.finishAt - work.startedAt, 0);
}

function resolveMaxConstructionDurationMs(
  item: ConstructionShape,
  startedAt: number,
  durationMs: number,
  ctx: ConstructionsUpsertContext,
): number {
  if (isClearForestConstruction(item)) {
    return durationMs + resolveMaxClearingWaitMs(item, startedAt, ctx);
  }
  const lineWork = resolveLineDuration(item, ctx);
  if (lineWork) return lineWork.maxSec * MS_PER_SEC;
  if (item.kind === 'build' && hasRoadOrRail(item.objectId, ctx)) {
    const forestTiles = ctx.infraUncoveredForestById.get(item.objectId) ?? 0;
    const forestExtraMs =
      forestTiles * ctx.config.time.constructionSec.clearForestPerTile * MS_PER_SEC;
    return durationMs + forestExtraMs;
  }
  const obj = ctx.objectsMap.get(item.objectId);
  if (obj) {
    return resolveFacilityMaxDurationMs(item, obj, durationMs, ctx);
  }
  return durationMs;
}

/** 这个工程看广告一共缩短了多久。 */
function getAdSpeedupMs(constructionId: number, ctx: ConstructionsUpsertContext): number {
  if (!Object.hasOwn(ctx.adSpeedups, constructionId)) return 0;
  return (ctx.adSpeedups[constructionId] ?? 0) * MS_PER_SEC;
}

/** 工程最早和最晚的完工时刻。 */
interface FinishWindow {
  readonly minAt: number;
  readonly maxAt: number;
}

/** 工程自己要花的时间定出的完工时刻；没有工期的当场完工。 */
function resolveOwnFinishWindow(
  item: ConstructionShape,
  startedAt: number,
  ctx: ConstructionsUpsertContext,
): FinishWindow {
  if (isIntersectionConversion(item)) {
    const maxMs = getMaxIntersectionConversionMs(item.paid, ctx.config);
    return { minAt: startedAt, maxAt: startedAt + maxMs };
  }
  const durationMs = resolveConstructionDurationMs(item, ctx);
  if (durationMs === 0) return { minAt: startedAt, maxAt: startedAt };
  const speedupMs = isZoneUndoWindowConstruction(item, ctx) ? 0 : getAdSpeedupMs(item.id, ctx);
  const maxDurationMs = resolveMaxConstructionDurationMs(item, startedAt, durationMs, ctx);
  return {
    minAt: computeMinFinishAt(startedAt, durationMs, speedupMs),
    maxAt: startedAt + Math.max(0, maxDurationMs - speedupMs),
  };
}

/** 线路工程还不能早于它要等的站建好；工期按整秒算，零头进一。 */
function resolveFinishWindow(
  item: ConstructionShape,
  startedAt: number,
  ctx: ConstructionsUpsertContext,
): FinishWindow {
  const own = resolveOwnFinishWindow(item, startedAt, ctx);
  const wait = item.kind === 'demolish' ? undefined : ctx.lines.stationWaitById.get(item.objectId);
  if (!wait) return own;
  const waitSec = ceilDiv(Math.max(0, wait.latestAt - startedAt), MS_PER_SEC);
  return {
    minAt: Math.max(own.minAt, wait.earliestAt),
    maxAt: Math.max(own.maxAt, startedAt + waitSec * MS_PER_SEC),
  };
}

function clampConstructionFinishAt(
  item: ConstructionShape,
  startedAt: number,
  reportedFinishAt: number,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  const { minAt, maxAt } = resolveFinishWindow(item, startedAt, ctx);
  const clamped = clampInt(reportedFinishAt, minAt, maxAt);
  if (clamped !== reportedFinishAt) {
    clips.add('FINISH_AT_CLAMPED');
  }
  return clamped;
}

/** 已核的工程只能靠看广告提前完工，不能早于自己的最短工期 `minDurationMs`。 */
function clampVerifiedFinishAt(
  prev: SyncConstruction,
  minDurationMs: number,
  reportedFinishAt: number,
  ctx: ConstructionsUpsertContext,
): number {
  const minFinishAt = computeMinFinishAt(
    prev.startedAt,
    minDurationMs,
    getAdSpeedupMs(prev.id, ctx),
  );
  return clampInt(reportedFinishAt, Math.min(prev.finishAt, minFinishAt), prev.finishAt);
}

/** 线路动工以后，原走向已经不在手里，改线新挖了多少格从已付的挖线路钱倒推。 */
function resolveVerifiedLineMs(
  prev: SyncConstruction,
  line: SyncTransitLine,
  ctx: ConstructionsUpsertContext,
): number {
  const newTileCount =
    prev.kind === 'build'
      ? countLineTiles(line)
      : countPaidTrackTiles(prev, ctx.objectsMap, ctx.config);
  return resolveLineWorkDuration(prev, line, newTileCount, ctx).minSec * MS_PER_SEC;
}

/** 已核工程的新完工时刻；清林接在哪些工程后面在收下时已经定了，那些工程了结以后不重算。 */
function resolveUpdatedFinishAt(
  prev: SyncConstruction,
  reportedFinishAt: number,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  const line = ctx.linesMap.get(prev.objectId);
  if (line) {
    return clampVerifiedFinishAt(
      prev,
      resolveVerifiedLineMs(prev, line, ctx),
      reportedFinishAt,
      ctx,
    );
  }
  if (isClearForestConstruction(prev)) {
    return clampVerifiedFinishAt(prev, resolveClearingMs(prev, ctx.config), reportedFinishAt, ctx);
  }
  return clampConstructionFinishAt(prev, prev.startedAt, reportedFinishAt, ctx, clips);
}

function updateExistingConstruction(
  prev: SyncConstruction,
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  if (isSettledRoadUpgrade(prev, ctx.roadsMap)) {
    return;
  }
  const nextFinishAt = Math.min(
    prev.finishAt,
    resolveUpdatedFinishAt(prev, raw.finishAt, ctx, clips),
  );
  if (nextFinishAt !== raw.finishAt) {
    clips.add('FINISH_AT_CLAMPED');
  }
  ctx.constructionsMap.set(prev.id, { ...prev, finishAt: nextFinishAt });
}

function canAcceptZoneUndoWindowConstruction(ctx: ConstructionsUpsertContext): boolean {
  return (
    !ctx.isBaselineRebuild &&
    ctx.batchZoneUndoDiff.openedWindowId === undefined &&
    ctx.batchZoneUndoDiff.runs.length > 0 &&
    ctx.zoneUndoWindowsMap.size < MAX_ZONE_UNDO_WINDOWS
  );
}

function hasConstructionTarget(raw: SyncConstruction, ctx: ConstructionsUpsertContext): boolean {
  if (isClearForestConstruction(raw)) {
    return ctx.effectiveClearedForestTiles > 0;
  }
  if (raw.kind === 'demolish' && ctx.buildingsMap.has(raw.objectId)) {
    return true;
  }
  if (
    ctx.linesMap.has(raw.objectId) ||
    ctx.objectsMap.has(raw.objectId) ||
    hasRoadOrRail(raw.objectId, ctx)
  ) {
    return true;
  }
  return isZoneUndoWindowConstruction(raw, ctx) && canAcceptZoneUndoWindowConstruction(ctx);
}

function consumeFromCostMap(map: Map<number, number>, id: number, requested: number): number {
  const avail = map.get(id) ?? 0;
  const taken = Math.min(requested, avail);
  map.set(id, avail - taken);
  return taken;
}

function consumeBuildForestCostForObject(
  objectId: number,
  needed: number,
  ctx: ConstructionsUpsertContext,
): number {
  if (needed <= 0) return 0;
  const ownAvail = ctx.remainingBuildForestCostById.get(objectId) ?? 0;
  const fromForest = Math.min(needed, ctx.remainingBuildForestCost.value, ownAvail);
  if (fromForest > 0) {
    ctx.remainingBuildForestCostById.set(objectId, ownAvail - fromForest);
    ctx.remainingBuildForestCost.value -= fromForest;
  }
  return fromForest;
}

function allocateBuildConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): number {
  let paid = consumeFromCostMap(ctx.remainingBuildCostByObjectId, raw.objectId, raw.paid);
  if (paid < raw.paid && (hasRoadOrRail(raw.objectId, ctx) || ctx.objectsMap.has(raw.objectId))) {
    paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
  }
  return paid;
}

/** 线路工程的钱：先算挖线路的，再算它出钱建的每座站和站占地上的清林费。 */
function allocateLineConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): number {
  const trackCosts =
    raw.kind === 'upgrade' ? ctx.remainingUpgradeCostByObjectId : ctx.remainingBuildCostByObjectId;
  let paid = consumeFromCostMap(trackCosts, raw.objectId, raw.paid);
  for (const { id } of listStationsFundedBy(raw.id, ctx.objectsMap)) {
    paid += consumeFromCostMap(ctx.remainingBuildCostByObjectId, id, raw.paid - paid);
    paid += consumeBuildForestCostForObject(id, raw.paid - paid, ctx);
  }
  return paid;
}

function allocateObjectConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): number {
  if (hasRoadOrRail(raw.objectId, ctx) && !ctx.ledgers.claim(raw)) return 0;
  if (raw.kind !== 'upgrade') return allocateBuildConstructionPaid(raw, ctx);
  let paid = consumeFromCostMap(ctx.remainingUpgradeCostByObjectId, raw.objectId, raw.paid);
  if (paid < raw.paid && ctx.objectsMap.has(raw.objectId)) {
    paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
  }
  return paid;
}

function allocateConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  let paid: number;
  if (raw.kind === 'demolish') {
    paid = 0;
  } else if (isIntersectionConversion(raw)) {
    paid = raw.paid;
    ctx.intersectionCostFloor.value += paid;
  } else if (isClearForestConstruction(raw)) {
    paid = Math.min(raw.paid, ctx.remainingIndependentClearForestCost.value);
    ctx.remainingIndependentClearForestCost.value -= paid;
  } else if (ctx.linesMap.has(raw.objectId)) {
    paid = allocateLineConstructionPaid(raw, ctx);
  } else if (isZoneUndoWindowConstruction(raw, ctx)) {
    paid = Math.min(raw.paid, ctx.remainingZoneBuildCost.value);
    ctx.remainingZoneBuildCost.value -= paid;
  } else {
    paid = allocateObjectConstructionPaid(raw, ctx);
  }
  if (paid !== raw.paid) {
    clips.add('CONSTRUCTION_PAID_CLAMPED');
  }
  return paid;
}

function hasPendingRoadUpgrade(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  roadId: number,
  currentLevel: number,
): boolean {
  for (const c of constructionsMap.values()) {
    if (c.objectId === roadId && c.kind === 'upgrade' && c.toLevel !== currentLevel) {
      return true;
    }
  }
  return false;
}

function hasPendingFacilityUpgrade(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  objectId: number,
): boolean {
  for (const c of constructionsMap.values()) {
    if (c.objectId === objectId && c.kind === 'upgrade') {
      return true;
    }
  }
  return false;
}

function prepareRoadUpgradeConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): { accepted: true; fromLevel: number } | { accepted: false } {
  if (raw.kind !== 'upgrade') return { accepted: true, fromLevel: raw.fromLevel };
  const road = ctx.roadsMap.get(raw.objectId);
  if (!road) return { accepted: true, fromLevel: raw.fromLevel };
  const authoritativeFromLevel = encodeRoadLevelCode(road.grade, road.elevated);
  const target = decodeRoadLevelCode(raw.toLevel);
  if (
    !target ||
    raw.toLevel === authoritativeFromLevel ||
    ctx.cityLevel < getRoadUnlockLevel(target.grade) ||
    hasPendingRoadUpgrade(ctx.constructionsMap, road.id, authoritativeFromLevel)
  ) {
    return { accepted: false };
  }
  for (const { id } of listSettledRoadUpgrades(ctx.constructionsMap, road)) {
    ctx.constructionsMap.delete(id);
  }
  const fullCosts = computeUpgradeWorkCosts(raw.id, road, target, ctx);
  const { deltaCost, extraCost, charges } = waiveSharedTiles(raw, fullCosts, ctx.ledgers);
  ctx.roadUpgradeCostFloor.value += deltaCost;
  addCostById(ctx.remainingUpgradeCostByObjectId, road.id, deltaCost);
  ctx.ledgers.recordUpgrade(road.id, { level: raw.toLevel, extraCost, charges });
  return { accepted: true, fromLevel: authoritativeFromLevel };
}

function prepareFacilityUpgradeConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): { accepted: true; fromLevel: number; toLevel: number } | { accepted: false } {
  if (raw.kind !== 'upgrade') {
    return { accepted: true, fromLevel: raw.fromLevel, toLevel: raw.toLevel };
  }
  const obj = ctx.objectsMap.get(raw.objectId);
  if (!obj) {
    return { accepted: true, fromLevel: raw.fromLevel, toLevel: raw.toLevel };
  }
  if (hasPendingFacilityUpgrade(ctx.constructionsMap, obj.id)) {
    return { accepted: false };
  }
  const verifiedMeta = ctx.facilityUpgradeMetaById.get(obj.id);
  if (verifiedMeta) {
    return { accepted: true, fromLevel: verifiedMeta.fromLevel, toLevel: verifiedMeta.toLevel };
  }
  if (
    obj.status !== 'upgrading' ||
    !isUtilityUpgradeTargetLevelUnlocked(obj, raw.toLevel, ctx.cityLevel, ctx.config)
  ) {
    return { accepted: false };
  }
  if (ctx.isBaselineRebuild) {
    const { maxUpgradeCost, maxExpansionTiles } = computeBaselineUtilityUpgradeMaxCost(
      obj,
      raw.toLevel,
      ctx.cityLevel,
      ctx.config,
    );
    const forestAllowance =
      Math.min(maxExpansionTiles, ctx.effectiveClearedForestTiles) *
      ctx.config.money.clearForestPerTile;
    addCostById(ctx.remainingUpgradeCostByObjectId, obj.id, maxUpgradeCost + forestAllowance);
  }
  return { accepted: true, fromLevel: obj.level, toLevel: raw.toLevel };
}

function recordVerifiedZoneUndoWindow(
  normalized: SyncConstruction,
  undoUntil: number,
  paid: number,
  ctx: ConstructionsUpsertContext,
): void {
  ctx.zoneUndoWindowsMap.set(normalized.id, {
    constructionId: normalized.id,
    undoUntil,
    paid,
    forestTilesPaid: ctx.batchZoneUndoDiff.forestTilesPaid,
    runs: ctx.batchZoneUndoDiff.runs,
  });
  ctx.batchZoneUndoDiff.openedWindowId = normalized.id;
}

function recordFacilityUpgradeRollback(
  construction: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): void {
  if (construction.kind !== 'upgrade' || ctx.isBaselineRebuild) return;
  const meta = ctx.facilityUpgradeMetaById.get(construction.objectId);
  if (!meta || ctx.upgradeRollbacksMap.size >= MAX_FACILITY_UPGRADE_ROLLBACKS) return;
  ctx.upgradeRollbacksMap.set(construction.id, {
    constructionId: construction.id,
    facilityId: construction.objectId,
    fromSubtype: meta.fromSubtype,
    fromLevel: meta.fromLevel,
    fromAnchorX: meta.fromAnchorX,
    fromAnchorY: meta.fromAnchorY,
    fromWidth: meta.fromWidth,
    fromDepth: meta.fromDepth,
    clearedForestTiles: [...meta.clearedForestTiles],
  });
}

/** 取消线路后继续建的站另立工程：钱是从原工程扣下来的，时刻接着原来的算。 */
function insertKeptStationWork(raw: SyncConstruction, ctx: ConstructionsUpsertContext): boolean {
  const work = ctx.keptStationWork.get(raw.objectId);
  if (!work || raw.kind !== 'build' || !ctx.objectsMap.has(raw.objectId)) return false;
  ctx.keptStationWork.delete(raw.objectId);
  ctx.constructionsMap.set(raw.id, { ...raw, ...work, paid: Math.min(raw.paid, work.paid) });
  return true;
}

/** 核对工程的对象和改造前后的等级；返回 undefined 表示不收。 */
function normalizeNewConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): SyncConstruction | undefined {
  if (ctx.constructionsMap.size >= MAX_CONSTRUCTIONS_PER_CITY) return undefined;
  if (isIntersectionConversion(raw)) {
    const { roadsMap, railsMap, objectsMap, linesMap, buildingsMap, config } = ctx;
    const entityMaps = [roadsMap, railsMap, objectsMap, linesMap, buildingsMap];
    return isValidIntersectionConversion(raw, entityMaps, config) ? raw : undefined;
  }
  if (!hasConstructionTarget(raw, ctx)) return undefined;
  if (ctx.linesMap.has(raw.objectId)) return raw;
  const roadUpgrade = prepareRoadUpgradeConstruction(raw, ctx);
  if (!roadUpgrade.accepted) return undefined;
  const facUpgrade = prepareFacilityUpgradeConstruction(
    { ...raw, fromLevel: roadUpgrade.fromLevel },
    ctx,
  );
  if (!facUpgrade.accepted) return undefined;
  return { ...raw, fromLevel: facUpgrade.fromLevel, toLevel: facUpgrade.toLevel };
}

function insertNewConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  const normalized = normalizeNewConstruction(raw, ctx);
  if (!normalized) {
    clips.add('CONSTRUCTION_REJECTED');
    return;
  }
  if (insertKeptStationWork(normalized, ctx)) return;
  const startedAt = resolveVerifiedStartedAt(
    normalized.startedAt,
    undefined,
    ctx.windowStart,
    ctx.serverNow,
    clips,
  );
  const maxUndoUntil = startedAt + ctx.config.time.operation.undoWindowSec * MS_PER_SEC;
  const isZoneUndo =
    !ctx.linesMap.has(normalized.objectId) && isZoneUndoWindowConstruction(normalized, ctx);
  const undoUntil = isZoneUndo
    ? Math.max(0, Math.min(normalized.undoUntil, maxUndoUntil))
    : maxUndoUntil;
  const paid = allocateConstructionPaid(normalized, ctx, clips);
  if (isZoneUndo) {
    recordVerifiedZoneUndoWindow(normalized, undoUntil, paid, ctx);
  }
  const finishAt = clampConstructionFinishAt(
    { ...normalized, paid },
    startedAt,
    normalized.finishAt,
    ctx,
    clips,
  );
  const inserted: SyncConstruction = { ...normalized, paid, startedAt, finishAt, undoUntil };
  ctx.constructionsMap.set(normalized.id, inserted);
  recordFacilityUpgradeRollback(inserted, ctx);
}

/** 逐个核对上报的工程，写入通过的部分；本批取消的不再收。 */
export function applyConstructionsUpsert(
  upserts: readonly SyncConstruction[],
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  for (const raw of upserts) {
    if (ctx.cancelledIdSet.has(raw.id)) {
      clips.add('CONSTRUCTION_REJECTED');
      continue;
    }
    const prev = ctx.constructionsMap.get(raw.id);
    if (prev) {
      updateExistingConstruction(prev, raw, ctx, clips);
    } else {
      insertNewConstruction(raw, ctx, clips);
    }
  }
}
