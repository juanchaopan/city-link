/** 服务端核对并写入道路和铁轨改动：先拆后建，算出新建造价和要清的森林，结算已完工的改建。 */

import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { encodeRoadLevelCode } from './road-geometry';
import { deleteSettledRoadUpgradesForRoad } from './sync-construction-settle';
import {
  applyRailChanges,
  captureRailBaseline,
  collectStandingRailTiles,
  computeOverRailExtraCost,
} from './sync-rail-verify';
import {
  collectNewRoadForestTiles,
  markRemovedRoadForestCleared,
  MutableRoadOccupancy,
  recordRemovedRoadTileCredits,
  verifySingleRoadUpsert,
} from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import {
  addCostById,
  deleteConstructionsForObject,
  MS_PER_SEC,
  sortedValuesById,
} from './sync-verify-types';
import type { ClipCollector } from './sync-verify-types';
import type { SimTerrainView } from './terrain-view';

const MAX_ROADS_PER_CITY = 65_536;

/** 核对一批道路和铁轨改动所需的城市状态。 */
export interface InfraApplyParams {
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  objectsMap: ReadonlyMap<number, SyncFacilityObject>;
  constructionsMap: Map<number, SyncConstruction>;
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
  infraBuildCostFloor: number;
  infraBuildCostById: Map<number, number>;
  /** 每段路或铁轨要清的森林格数。 */
  infraUncoveredForestById: Map<number, number>;
}

function isRoadGeometryOrSpecChanged(prev: SyncRoadSegment, next: SyncRoadSegment): boolean {
  if (
    prev.grade !== next.grade ||
    prev.elevated !== next.elevated ||
    prev.length !== next.length ||
    prev.tiles.length !== next.tiles.length
  ) {
    return true;
  }
  for (let i = 0; i < prev.tiles.length; i++) {
    if (prev.tiles[i] !== next.tiles[i]) return true;
  }
  return false;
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

function resolveRoadUpgradeCompletion(
  params: {
    verifiedRoad: SyncRoadSegment;
    rawCostFloor: number;
    prev: SyncRoadSegment;
    activeUpgrade: SyncConstruction;
    serverNow: number;
    adSpeedups: Readonly<Record<number, number>>;
  },
  clips: ClipCollector,
): { road: SyncRoadSegment; costFloor: number; completed: boolean } {
  const speedupSec = Object.hasOwn(params.adSpeedups, params.activeUpgrade.id)
    ? (params.adSpeedups[params.activeUpgrade.id] ?? 0)
    : 0;
  const minFinishAt = Math.max(
    params.activeUpgrade.startedAt,
    params.activeUpgrade.finishAt - speedupSec * MS_PER_SEC,
  );
  if (minFinishAt > params.serverNow) {
    clips.add('PREMATURE_COMPLETION');
    return {
      road: { ...params.verifiedRoad, grade: params.prev.grade, elevated: params.prev.elevated },
      costFloor: 0,
      completed: false,
    };
  }
  return {
    road: params.verifiedRoad,
    costFloor: Math.max(0, params.rawCostFloor - params.activeUpgrade.paid),
    completed: true,
  };
}

function settleVerifiedRoadWithPendingUpgrade(
  params: InfraApplyParams,
  verified: { road: SyncRoadSegment; costFloor: number },
  prev: SyncRoadSegment | undefined,
  occupancy: MutableRoadOccupancy | undefined,
  clips: ClipCollector,
): { road: SyncRoadSegment; costFloor: number } {
  const activeUpgrade = prev
    ? findPendingRoadUpgradeConstruction(params.constructionsMap, verified.road, prev)
    : undefined;
  if (!prev || !activeUpgrade) {
    return verified;
  }
  const outcome = resolveRoadUpgradeCompletion(
    {
      verifiedRoad: verified.road,
      rawCostFloor: verified.costFloor,
      prev,
      activeUpgrade,
      serverNow: params.serverNow,
      adSpeedups: params.adSpeedups,
    },
    clips,
  );
  if (outcome.completed) {
    if (params.serverNow > activeUpgrade.undoUntil) {
      params.constructionsMap.delete(activeUpgrade.id);
    }
  } else if (occupancy) {
    occupancy.removeSegment(verified.road);
    occupancy.addSegment(outcome.road);
  }
  return { road: outcome.road, costFloor: outcome.costFloor };
}

/** 本批道路逐段核对时共用的数据。 */
interface RoadBatchContext {
  readonly occupancy: MutableRoadOccupancy | undefined;
  readonly removedCredits: RemovedRoadTileCreditMap;
  readonly infraBuildCostById: Map<number, number>;
  readonly infraUncoveredForestById: Map<number, number>;
  /** 地面高速新跨过已有铁轨时要补的架桥造价。 */
  readonly priceOverRail: (road: SyncRoadSegment, prev: SyncRoadSegment | undefined) => number;
}

function processSingleRoadUpsert(
  road: SyncRoadSegment,
  params: InfraApplyParams,
  ctx: RoadBatchContext,
  clips: ClipCollector,
): number {
  const prev = params.roadsMap.get(road.id);
  if (!prev && params.roadsMap.size >= MAX_ROADS_PER_CITY) {
    clips.add('ROAD_REJECTED');
    return 0;
  }
  const verified = verifySingleRoadUpsert({
    road,
    prev,
    cityLevel: params.cityLevel,
    terrain: params.terrain,
    occupancy: ctx.occupancy,
    removedCredits: ctx.removedCredits,
    config: params.config,
  });
  if (!verified.accepted) {
    clips.add('ROAD_REJECTED');
    return 0;
  }
  if (prev && isRoadGeometryOrSpecChanged(prev, verified.road)) {
    deleteSettledRoadUpgradesForRoad(params.constructionsMap, prev);
  }
  const settled = settleVerifiedRoadWithPendingUpgrade(
    params,
    verified,
    prev,
    ctx.occupancy,
    clips,
  );
  if (params.terrain && params.preExistingCovered && params.requiredForestOut) {
    const beforeCount = params.requiredForestOut.size;
    collectNewRoadForestTiles(
      settled.road,
      prev,
      params.preExistingCovered,
      params.terrain,
      params.requiredForestOut,
    );
    addCostById(
      ctx.infraUncoveredForestById,
      settled.road.id,
      params.requiredForestOut.size - beforeCount,
    );
  }
  const costFloor = settled.costFloor + ctx.priceOverRail(settled.road, prev);
  addCostById(ctx.infraBuildCostById, settled.road.id, costFloor);
  params.roadsMap.set(settled.road.id, settled.road);
  return costFloor;
}

/** 只有本批改动前后都在的铁轨才由后修的高速架桥；城里没有铁轨时不用统计高速。 */
function createOverRailPricer(
  params: InfraApplyParams,
  standingRailTiles: ReadonlySet<number>,
): RoadBatchContext['priceOverRail'] {
  const { terrain, config } = params;
  if (!terrain || standingRailTiles.size === 0) return () => 0;
  const paidHighwayTiles = new Set<number>();
  for (const { grade, elevated, tiles } of params.roadsMap.values()) {
    if (grade !== 'highway' || elevated) continue;
    for (const tile of tiles) paidHighwayTiles.add(tile);
  }
  return (road, prev) => {
    const cost = computeOverRailExtraCost(
      road,
      standingRailTiles,
      new Set([...paidHighwayTiles, ...(prev?.tiles ?? [])]),
      terrain,
      config,
    );
    for (const tile of road.tiles) paidHighwayTiles.add(tile);
    return cost;
  };
}

function applyRoadChanges(
  params: InfraApplyParams,
  infraBuildCostById: Map<number, number>,
  infraUncoveredForestById: Map<number, number>,
  priceOverRail: RoadBatchContext['priceOverRail'],
  clips: ClipCollector,
): { roadCostFloor: number; occupancy: MutableRoadOccupancy | undefined } {
  const { roadsMap, constructionsMap, changes, terrain } = params;
  const removedCredits: RemovedRoadTileCreditMap = new Map();
  for (const [key, specs] of params.initialRemovedRoadCredits) {
    removedCredits.set(key, [...specs]);
  }
  for (const id of changes.roadsRemove) {
    const removed = roadsMap.get(id);
    if (removed) {
      recordRemovedRoadTileCredits(removed, removedCredits);
      markRemovedRoadForestCleared(removed, terrain, params.clearedForestSet);
    }
    roadsMap.delete(id);
    deleteConstructionsForObject(constructionsMap, id);
  }
  const needOccupancy =
    changes.roadsUpsert.length > 0 ||
    (terrain !== undefined && changes.constructionsUpsert.length > 0);
  const occupancy = needOccupancy ? new MutableRoadOccupancy(roadsMap.values()) : undefined;
  let roadCostFloor = 0;
  for (const road of changes.roadsUpsert) {
    roadCostFloor += processSingleRoadUpsert(
      road,
      params,
      { occupancy, removedCredits, infraBuildCostById, infraUncoveredForestById, priceOverRail },
      clips,
    );
  }
  return { roadCostFloor, occupancy };
}

/** 先核对道路，再按道路改动后的样子核对铁轨，写入通过的部分。 */
export function applyRoadAndRailChanges(
  params: InfraApplyParams,
  clips: ClipCollector,
): InfraApplyResult {
  const { roadsMap, railsMap, changes } = params;
  const infraBuildCostById = new Map<number, number>();
  const infraUncoveredForestById = new Map<number, number>();
  const railBaseline = captureRailBaseline(railsMap.values());
  const priceOverRail = createOverRailPricer(
    params,
    collectStandingRailTiles(railBaseline, railsMap, changes),
  );
  const { roadCostFloor, occupancy } = applyRoadChanges(
    params,
    infraBuildCostById,
    infraUncoveredForestById,
    priceOverRail,
    clips,
  );
  const railCostFloor = applyRailChanges(
    params,
    railBaseline,
    { buildCostById: infraBuildCostById, uncoveredForestById: infraUncoveredForestById },
    clips,
  );
  return {
    roads: sortedValuesById(roadsMap),
    rails: sortedValuesById(railsMap),
    roadsMap,
    railsMap,
    occupancy,
    infraBuildCostFloor: roadCostFloor + railCostFloor,
    infraBuildCostById,
    infraUncoveredForestById,
  };
}
