/**
 * 服务端同步与基线重建共用的道路等级解锁、地形合法性核验与造价下限计算。
 *
 * 直接复用 `road-geometry.ts` 的 `classifyRoadPath` 与 `computeRoadTileUnitCost`，
 * 保证服务端权威下限与客户端 `road-planner.ts` 口径逐格一致。
 */

import type { SyncRoadSegment } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import {
  classifyRoadPath,
  computeRoadTileUnitCost,
  getRoadUnlockLevel,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import type {
  ClassifiedRoadTile,
  RoadOccupancyLookup,
  TileExistingRoadInfo,
} from './road-geometry';
import { getEffectiveSegmentLength } from './sync-costs';
import { isSlopeTile, isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

const EMPTY_EXISTING_INFO: TileExistingRoadInfo = {
  hasGroundNormal: false,
  hasGroundHighway: false,
  hasElevatedHighway: false,
};

interface TileLayerCounts {
  groundNormal: number;
  groundHighway: number;
  elevatedHighway: number;
}

/** 支持按路段增删的轻量路网分层占位计数器，用于单批多段道路顺序核验跨线桥。 */
export class MutableRoadOccupancy {
  private readonly tiles = new Map<number, TileLayerCounts>();

  constructor(initialSegments: Iterable<SyncRoadSegment>) {
    for (const seg of initialSegments) {
      this.addSegment(seg);
    }
  }

  addSegment(seg: SyncRoadSegment): void {
    const isHighway = seg.grade === 'highway';
    const isElevated = isHighway && seg.elevated;
    for (const tile of seg.tiles) {
      let counts = this.tiles.get(tile);
      if (!counts) {
        counts = { groundNormal: 0, groundHighway: 0, elevatedHighway: 0 };
        this.tiles.set(tile, counts);
      }
      if (!isHighway) {
        counts.groundNormal += 1;
      } else if (isElevated) {
        counts.elevatedHighway += 1;
      } else {
        counts.groundHighway += 1;
      }
    }
  }

  removeSegment(seg: SyncRoadSegment): void {
    const isHighway = seg.grade === 'highway';
    const isElevated = isHighway && seg.elevated;
    for (const tile of seg.tiles) {
      const counts = this.tiles.get(tile);
      if (!counts) continue;
      if (!isHighway) {
        counts.groundNormal = Math.max(0, counts.groundNormal - 1);
      } else if (isElevated) {
        counts.elevatedHighway = Math.max(0, counts.elevatedHighway - 1);
      } else {
        counts.groundHighway = Math.max(0, counts.groundHighway - 1);
      }
      if (counts.groundNormal === 0 && counts.groundHighway === 0 && counts.elevatedHighway === 0) {
        this.tiles.delete(tile);
      }
    }
  }

  readonly lookup: RoadOccupancyLookup = (tileIndex: number): TileExistingRoadInfo => {
    const counts = this.tiles.get(tileIndex);
    if (!counts) return EMPTY_EXISTING_INFO;
    return {
      hasGroundNormal: counts.groundNormal > 0,
      hasGroundHighway: counts.groundHighway > 0,
      hasElevatedHighway: counts.elevatedHighway > 0,
    };
  };
}

/** 校验道路等级是否满足当前城市解锁等级；已有路段保持同级不变时放行。 */
export function isRoadUpsertLevelAllowed(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  cityLevel: number,
): boolean {
  if (prev?.grade === road.grade) {
    return true;
  }
  return cityLevel >= getRoadUnlockLevel(road.grade);
}

function computeFlatRoadDeltaCost(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  nextLen: number,
  config: BalanceConfig,
): number {
  const nextUnit = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  if (!prev) {
    return nextLen * nextUnit;
  }
  const prevLen = getEffectiveSegmentLength(prev);
  const prevUnit = computeRoadTileUnitCost(prev.grade, prev.elevated, 'flat', config);
  const commonLen = Math.min(prevLen, nextLen);
  const addedLen = Math.max(0, nextLen - prevLen);
  return commonLen * Math.max(0, nextUnit - prevUnit) + addedLen * nextUnit;
}

function resolveBaseTerrainKind(
  tile: ClassifiedRoadTile,
  terrain: SimTerrainView,
): 'flat' | 'slope' | 'bridge' {
  if (tile.isBridge) return 'bridge';
  return isSlopeTile(terrain, tile.x, tile.y) ? 'slope' : 'flat';
}

function computeExtraLengthDeltaCost(
  road: SyncRoadSegment,
  prev: SyncRoadSegment | undefined,
  nextLen: number,
  config: BalanceConfig,
): number {
  const nextExtra = Math.max(0, nextLen - road.tiles.length);
  const nextFlat = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  if (!prev) {
    return nextExtra * nextFlat;
  }
  const prevExtra = Math.max(0, getEffectiveSegmentLength(prev) - prev.tiles.length);
  const prevFlat = computeRoadTileUnitCost(prev.grade, prev.elevated, 'flat', config);
  const commonExtra = Math.min(prevExtra, nextExtra);
  const addedExtra = Math.max(0, nextExtra - prevExtra);
  return commonExtra * Math.max(0, nextFlat - prevFlat) + addedExtra * nextFlat;
}

function computeTerrainTilesDeltaCost(params: {
  classifiedTiles: readonly ClassifiedRoadTile[];
  prev: SyncRoadSegment | undefined;
  terrain: SimTerrainView;
  existingRoads: RoadOccupancyLookup;
  config: BalanceConfig;
}): number {
  const { classifiedTiles, prev, terrain, existingRoads, config } = params;
  if (!prev) {
    let sum = 0;
    for (const ct of classifiedTiles) {
      sum += ct.unitCost;
    }
    return sum;
  }
  const prevTileSet = new Set<number>(prev.tiles);
  let sum = 0;
  for (const ct of classifiedTiles) {
    if (!prevTileSet.has(ct.tileIndex)) {
      sum += ct.unitCost;
      continue;
    }
    const baseKind = resolveBaseTerrainKind(ct, terrain);
    const oldKind = resolveRoadTileTerrainKind(
      baseKind,
      prev.grade,
      prev.elevated,
      existingRoads(ct.tileIndex),
    );
    const oldUnitCost = computeRoadTileUnitCost(prev.grade, prev.elevated, oldKind, config);
    sum += Math.max(0, ct.unitCost - oldUnitCost);
  }
  return sum;
}

/** 单条 `roadsUpsert` 核验结果。 */
export type VerifyRoadUpsertResult =
  | { readonly accepted: true; readonly road: SyncRoadSegment; readonly costFloor: number }
  | { readonly accepted: false };

/**
 * 核验单条 `roadsUpsert` 的等级解锁、地形合法性，并计算权威造价下限。
 *
 * 当传入 `terrain` 与 `occupancy` 时执行完整地形与跨线桥校验并维护占位计数；
 * 未传 `terrain` 时执行等级解锁校验并回退平地基准造价差价。
 */
export function verifySingleRoadUpsert(params: {
  road: SyncRoadSegment;
  prev: SyncRoadSegment | undefined;
  cityLevel: number;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  config: BalanceConfig;
}): VerifyRoadUpsertResult {
  const { road, prev, cityLevel, terrain, occupancy, config } = params;
  if (!isRoadUpsertLevelAllowed(road, prev, cityLevel)) {
    return { accepted: false };
  }
  const nextLen = getEffectiveSegmentLength(road);
  if (!terrain || !occupancy) {
    return {
      accepted: true,
      road: { ...road, length: nextLen },
      costFloor: computeFlatRoadDeltaCost(road, prev, nextLen, config),
    };
  }
  if (prev) {
    occupancy.removeSegment(prev);
  }
  const classified = classifyRoadPath(
    {
      tiles: road.tiles,
      grade: road.grade,
      elevated: road.elevated,
      terrain,
      existingRoads: occupancy.lookup,
    },
    config,
  );
  if (!classified.valid) {
    if (prev) occupancy.addSegment(prev);
    return { accepted: false };
  }
  const tilesCost = computeTerrainTilesDeltaCost({
    classifiedTiles: classified.tiles,
    prev,
    terrain,
    existingRoads: occupancy.lookup,
    config,
  });
  const extraCost = computeExtraLengthDeltaCost(road, prev, nextLen, config);
  const verifiedRoad: SyncRoadSegment = { ...road, length: nextLen };
  occupancy.addSegment(verifiedRoad);
  return { accepted: true, road: verifiedRoad, costFloor: tilesCost + extraCost };
}

/** 统计地形中的原生森林总格数，用于夹紧 `clearedForestTiles` 上界。 */
export function countTerrainForestTiles(terrain: SimTerrainView): number {
  let count = 0;
  for (const surfaceByte of terrain.surface) {
    if (isTerrainSurfaceForest(surfaceByte)) {
      count += 1;
    }
  }
  return count;
}

/** 计算本批清森林费用下限；传入地形时夹紧至地形森林总格数上限。 */
export function computeClearForestCostFloor(
  clearedForestTiles: number,
  terrain: SimTerrainView | undefined,
  config: BalanceConfig,
): number {
  if (clearedForestTiles <= 0) return 0;
  const effectiveTiles =
    terrain !== undefined
      ? Math.min(clearedForestTiles, countTerrainForestTiles(terrain))
      : clearedForestTiles;
  return effectiveTiles * config.money.clearForestPerTile;
}
