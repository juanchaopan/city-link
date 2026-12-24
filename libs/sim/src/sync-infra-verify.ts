/** 服务端核对并写入道路和铁轨改动：先拆后建，算出新建造价和要清的森林，结算已完工的改建。 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import type { TileCharge } from './line-billing';
import { isSamePath } from './line-path';
import { encodeRoadLevelCode } from './road-geometry';
import { deleteSettledRoadUpgradesForRoad } from './sync-construction-settle';
import { OverpassLedger } from './sync-overpass';
import { applyRailChanges } from './sync-rail-verify';
import {
  collectNewRoadForestTiles,
  isSameRoadLayer,
  markRemovedRoadForestCleared,
  MutableRoadOccupancy,
  recordRemovedRoadTileCredits,
  verifySingleRoadUpsert,
} from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import {
  addCostById,
  deleteConstructionsForObjects,
  MS_PER_SEC,
  sortedValuesById,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import { coversSameTiles } from './sync-work-ledger';
import type { WorkLedgerBook } from './sync-work-ledger';
import type { SimTerrainView } from './terrain-view';
import { sumLedgerCost } from './work-ledger';
import type { WorkLedger } from './work-ledger';

const MAX_ROADS_PER_CITY = 65_536;

/** 核对一批道路和铁轨改动所需的城市状态。 */
export interface InfraApplyParams {
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  constructionsMap: Map<number, SyncConstruction>;
  ledgers: WorkLedgerBook;
  changes: SyncChanges;
  cityLevel: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  terrain: SimTerrainView | undefined;
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
  initialRemovedRoadCredits: RemovedRoadTileCreditMap;
  config: BalanceConfig;
}

/** 一批道路和铁轨改动核对后的结果。 */
export interface InfraApplyResult {
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  occupancy: MutableRoadOccupancy | undefined;
  overpasses: OverpassLedger;
  infraBuildCostFloor: number;
  infraBuildCostById: Map<number, number>;
  /** 每段路或铁轨要清的森林格数。 */
  infraUncoveredForestById: Map<number, number>;
}

function isRoadGeometryOrSpecChanged(prev: SyncRoadSegment, next: SyncRoadSegment): boolean {
  return (
    prev.grade !== next.grade ||
    prev.elevated !== next.elevated ||
    prev.length !== next.length ||
    !isSamePath(prev.tiles, next.tiles)
  );
}

function findPendingRoadUpgradeConstruction(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  road: SyncRoadSegment,
  prev: SyncRoadSegment,
): SyncConstruction | undefined {
  if (road.grade === prev.grade && road.elevated === prev.elevated) return undefined;
  const targetLevel = encodeRoadLevelCode(road.grade, road.elevated);
  let matched: SyncConstruction | undefined;
  for (const item of constructionsMap.values()) {
    if (item.objectId === road.id && item.kind === 'upgrade' && item.toLevel === targetLevel) {
      if (!matched || item.startedAt >= matched.startedAt) matched = item;
    }
  }
  return matched;
}

function isRoadUpgradeDone(
  { id, startedAt, finishAt }: SyncConstruction,
  { serverNow, adSpeedups }: Pick<InfraApplyParams, 'serverNow' | 'adSpeedups'>,
): boolean {
  const speedupSec = Object.hasOwn(adSpeedups, id) ? (adSpeedups[id] ?? 0) : 0;
  return Math.max(startedAt, finishAt - speedupSec * MS_PER_SEC) <= serverNow;
}

/** 上报的路，和这次上报完成的改建工程；工程还没到完工时刻时，路按原来的等级核对。 */
function resolveReportedRoad(
  reported: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  params: InfraApplyParams,
  clips: ClipCollector,
): { readonly road: SyncRoadSegment; readonly completed: SyncConstruction | undefined } {
  const upgrade =
    prev && findPendingRoadUpgradeConstruction(params.constructionsMap, reported, prev);
  if (!prev || !upgrade || isRoadUpgradeDone(upgrade, params)) {
    return { road: reported, completed: upgrade };
  }
  clips.add('PREMATURE_COMPLETION');
  const { grade, elevated } = prev;
  return { road: { ...reported, grade, elevated }, completed: undefined };
}

/** 本批道路逐段核对时共用的数据。 */
interface RoadBatchContext {
  readonly occupancy: MutableRoadOccupancy | undefined;
  readonly removedCredits: RemovedRoadTileCreditMap;
  readonly overpasses: OverpassLedger;
  readonly infraBuildCostById: Map<number, number>;
  readonly infraUncoveredForestById: Map<number, number>;
}

/** 完工的路按格子算的造价。 */
interface CompletedRoadCost {
  readonly road: SyncRoadSegment;
  readonly costFloor: number;
  readonly charges: readonly TileCharge[];
}

/** 完工时还要补的差价：动工时付过的抵掉，账上记 0 的格子由别的改建付过，不再收。 */
function computeCompletionCost(
  { paid }: SyncConstruction,
  ledger: WorkLedger | undefined,
  { costFloor, charges }: CompletedRoadCost,
): number {
  if (!ledger) return Math.max(0, costFloor - paid);
  const paidByOthers = charges.reduce(
    (sum, { tile, amount }) => (ledger.tiles.get(tile)?.amount === 0 ? sum + amount : sum),
    0,
  );
  const ownCost = Math.max(paid, sumLedgerCost(ledger));
  return Math.max(0, costFloor - paidByOthers - ownCost);
}

/**
 * 改建完工，返回还要补的差价；修好的格子由别的改建付过钱时，钱跟着修好的路走。
 *
 * 过了撤销窗口，或者走向和付钱时不一样，工程就了结。
 */
function settleCompletedUpgrade(
  completed: SyncConstruction,
  cost: CompletedRoadCost,
  { constructionsMap, ledgers, serverNow }: InfraApplyParams,
): number {
  const { road } = cost;
  const ledger = ledgers.get(completed.id);
  const unpaidCost = computeCompletionCost(completed, ledger, cost);
  ledgers.takeSharedPayments(completed.id, road.tiles);
  if (serverNow > completed.undoUntil || !coversSameTiles(ledger, road)) {
    constructionsMap.delete(completed.id);
  }
  return unpaidCost;
}

function recordRoadForest(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  { terrain, preExistingCovered, requiredForestOut }: InfraApplyParams,
  uncoveredForestById: Map<number, number>,
): void {
  if (!terrain || !preExistingCovered || !requiredForestOut) return;
  const countBefore = requiredForestOut.size;
  collectNewRoadForestTiles(road, prev, preExistingCovered, terrain, requiredForestOut);
  addCostById(uncoveredForestById, road.id, requiredForestOut.size - countBefore);
}

/** 核对并写入一条路，返回造价下限；不合规则时返回 undefined。 */
function processSingleRoadUpsert(
  reported: SyncRoadSegment,
  params: InfraApplyParams,
  ctx: RoadBatchContext,
  clips: ClipCollector,
): number | undefined {
  const { roadsMap, constructionsMap, ledgers } = params;
  const prev = roadsMap.get(reported.id);
  if (!prev && roadsMap.size >= MAX_ROADS_PER_CITY) return undefined;
  const { road: resolved, completed } = resolveReportedRoad(reported, prev, params, clips);
  const verified = verifySingleRoadUpsert({
    road: resolved,
    prev,
    cityLevel: params.cityLevel,
    terrain: params.terrain,
    occupancy: ctx.occupancy,
    removedCredits: ctx.removedCredits,
    crossedRails: ctx.overpasses.listRailsBefore(resolved),
    config: params.config,
  });
  if (!verified.accepted) return undefined;
  const { road, costFloor, extraCost, charges } = verified;
  if (prev && isRoadGeometryOrSpecChanged(prev, road)) {
    deleteSettledRoadUpgradesForRoad(constructionsMap, prev);
  }
  if (prev && !isSameRoadLayer(prev, road)) {
    const nextTiles = new Set(road.tiles);
    const movedTiles = prev.tiles.filter((tile) => nextTiles.has(tile));
    ledgers.moveOffLayer(prev, movedTiles, ctx.infraBuildCostById);
  }
  recordRoadForest(road, prev, params, ctx.infraUncoveredForestById);
  roadsMap.set(road.id, road);
  if (completed) return settleCompletedUpgrade(completed, { road, costFloor, charges }, params);
  addCostById(ctx.infraBuildCostById, road.id, costFloor);
  const level = encodeRoadLevelCode(road.grade, road.elevated);
  ledgers.recordBuild(road.id, { level, extraCost, charges }, ctx.infraBuildCostById);
  return costFloor;
}

/** 拆掉本批移除的路，返回可以抵给新路的旧格子。 */
function removeRoads({
  roadsMap,
  constructionsMap,
  changes,
  terrain,
  clearedForestSet,
  initialRemovedRoadCredits,
}: InfraApplyParams): RemovedRoadTileCreditMap {
  const removedCredits: RemovedRoadTileCreditMap = new Map();
  for (const [key, specs] of initialRemovedRoadCredits) {
    removedCredits.set(key, [...specs]);
  }
  for (const id of changes.roadsRemove) {
    const removed = roadsMap.get(id);
    if (!removed) continue;
    recordRemovedRoadTileCredits(removed, removedCredits);
    markRemovedRoadForestCleared(removed, terrain, clearedForestSet);
    roadsMap.delete(id);
  }
  deleteConstructionsForObjects(constructionsMap, changes.roadsRemove);
  return removedCredits;
}

function applyRoadChanges(
  params: InfraApplyParams,
  shared: Omit<RoadBatchContext, 'occupancy' | 'removedCredits'>,
  clips: ClipCollector,
): { roadCostFloor: number; occupancy: MutableRoadOccupancy | undefined } {
  const { roadsMap, changes, terrain } = params;
  const removedCredits = removeRoads(params);
  const needOccupancy =
    changes.roadsUpsert.length > 0 ||
    (terrain !== undefined && changes.constructionsUpsert.length > 0);
  const occupancy = needOccupancy ? new MutableRoadOccupancy(roadsMap.values()) : undefined;
  const ctx: RoadBatchContext = { ...shared, occupancy, removedCredits };
  let roadCostFloor = 0;
  for (const road of changes.roadsUpsert) {
    const costFloor = processSingleRoadUpsert(road, params, ctx, clips);
    if (costFloor === undefined) clips.add('ROAD_REJECTED');
    roadCostFloor += costFloor ?? 0;
  }
  return { roadCostFloor, occupancy };
}

/** 先核对道路，再按道路改动后的样子核对铁轨，写入通过的部分。 */
export function applyRoadAndRailChanges(
  params: InfraApplyParams,
  clips: ClipCollector,
): InfraApplyResult {
  const { roadsMap, railsMap } = params;
  const infraBuildCostById = new Map<number, number>();
  const infraUncoveredForestById = new Map<number, number>();
  const overpasses = new OverpassLedger(params);
  const { roadCostFloor, occupancy } = applyRoadChanges(
    params,
    { overpasses, infraBuildCostById, infraUncoveredForestById },
    clips,
  );
  const railCostFloor = applyRailChanges(
    params,
    overpasses,
    { buildCostById: infraBuildCostById, uncoveredForestById: infraUncoveredForestById },
    clips,
  );
  return {
    roads: sortedValuesById(roadsMap),
    rails: sortedValuesById(railsMap),
    roadsMap,
    railsMap,
    occupancy,
    overpasses,
    infraBuildCostFloor: roadCostFloor + railCostFloor,
    infraBuildCostById,
    infraUncoveredForestById,
  };
}
