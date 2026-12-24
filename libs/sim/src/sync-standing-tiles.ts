/**
 * 取消工程时每一格上还有什么：路、铁轨和设施各有几个。
 *
 * 一批只统计一次全城，取消时只增减变化的格子，所以一次取消很多工程也不会反复扫描全城。
 */

import type { SyncFacilityObject, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { mulDivCeil } from './fixed-math';
import { computeRoadTileUnitCost, decodeRoadLevelCode } from './road-geometry';
import { MutableRoadOccupancy } from './sync-road-verify';
import { MAP_TILE_COUNT } from './sync-verify-types';
import type { LedgerTile, WorkLedger } from './sync-work-ledger';
import { listRectTiles } from './transit-lines';

/** 按编号存放的路、铁轨和设施；移除和替换都经过 `StandingTiles`，格子才对得上。 */
export interface StandingMaps {
  readonly roadsMap: Map<number, SyncRoadSegment>;
  readonly railsMap: Map<number, SyncRailSegment>;
  readonly objectsMap: Map<number, SyncFacilityObject>;
}

interface TileCounts {
  /** 路、铁轨和设施合在一起。 */
  readonly all: Uint32Array;
  readonly rails: Uint32Array;
  readonly roads: MutableRoadOccupancy;
}

function adjustCounts(counts: Uint32Array, tiles: readonly number[], delta: 1 | -1): void {
  for (const tile of tiles) counts[tile] = (counts[tile] ?? 0) + delta;
}

function countTiles({ roadsMap, railsMap, objectsMap }: StandingMaps): TileCounts {
  const all = new Uint32Array(MAP_TILE_COUNT);
  const rails = new Uint32Array(MAP_TILE_COUNT);
  for (const { tiles } of roadsMap.values()) adjustCounts(all, tiles, 1);
  for (const { tiles } of railsMap.values()) {
    adjustCounts(all, tiles, 1);
    adjustCounts(rails, tiles, 1);
  }
  for (const object of objectsMap.values()) adjustCounts(all, listRectTiles(object), 1);
  return { all, rails, roads: new MutableRoadOccupancy(roadsMap.values()) };
}

/** 一笔账现在能退和不能退的部分。 */
export interface LedgerSettlement {
  /** 造价的总额，不含清林费。 */
  readonly trackCost: number;
  /** 还留在别的线上、不能退的造价。 */
  readonly keptCost: number;
  /** 靠同批移除的旧线抵掉、随取消空出来的造价。 */
  readonly restorableCost: number;
}

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

/**
 * 一格上还有别的路时，付的造价里不能退的部分。
 *
 * 剩下的路不比付钱时的等级低，就是用着这笔钱；低一些时只用着和它造价相当的部分。原来就有别的路时，
 * 低等级的那部分是别人付的；高速的等级都一样，另付的钱和剩下的高速无关。
 */
function computeKeptRoadCost(
  { amount, wasHeld }: LedgerTile,
  paidSpec: RoadSpec,
  heldSpec: RoadSpec,
  config: BalanceConfig,
): number {
  if (paidSpec.grade === 'highway') return wasHeld ? 0 : amount;
  const flatCostOf = ({ grade, elevated }: RoadSpec): number =>
    computeRoadTileUnitCost(grade, elevated, 'flat', config);
  const paidUnit = flatCostOf(paidSpec);
  const heldUnit = flatCostOf(heldSpec);
  if (heldUnit >= paidUnit) return amount;
  return wasHeld ? 0 : mulDivCeil(amount, heldUnit, paidUnit);
}

/** 一批取消里，每一格上还剩什么。 */
export class StandingTiles {
  private readonly maps: StandingMaps;
  /** 占地已经空出来的设施，不会再减第二次。 */
  private readonly vacatedObjectIds = new Set<number>();
  private cached: TileCounts | undefined;

  constructor(maps: StandingMaps) {
    this.maps = maps;
  }

  private get counts(): TileCounts {
    return (this.cached ??= countTiles(this.maps));
  }

  readonly isOccupied = (tile: number): boolean => (this.counts.all[tile] ?? 0) > 0;

  removeRoad(road: SyncRoadSegment): void {
    this.counts.roads.removeSegment(road);
    adjustCounts(this.counts.all, road.tiles, -1);
    this.maps.roadsMap.delete(road.id);
  }

  /** 换成格子相同、等级不同的路。 */
  changeRoadSpec(road: SyncRoadSegment, next: SyncRoadSegment): void {
    this.counts.roads.removeSegment(road);
    this.counts.roads.addSegment(next);
    this.maps.roadsMap.set(next.id, next);
  }

  removeRail(rail: SyncRailSegment): void {
    adjustCounts(this.counts.all, rail.tiles, -1);
    adjustCounts(this.counts.rails, rail.tiles, -1);
    this.maps.railsMap.delete(rail.id);
  }

  /** 空出设施的占地，设施自己还留着，等 `removeObject` 拿掉。 */
  vacateObject(object: SyncFacilityObject): void {
    if (this.vacatedObjectIds.has(object.id)) return;
    adjustCounts(this.counts.all, listRectTiles(object), -1);
    this.vacatedObjectIds.add(object.id);
  }

  removeObject(object: SyncFacilityObject): void {
    this.vacateObject(object);
    this.maps.objectsMap.delete(object.id);
  }

  replaceObject(object: SyncFacilityObject, next: SyncFacilityObject): void {
    if (!this.vacatedObjectIds.has(object.id)) {
      adjustCounts(this.counts.all, listRectTiles(object), -1);
      adjustCounts(this.counts.all, listRectTiles(next), 1);
    }
    this.maps.objectsMap.set(next.id, next);
  }

  /** 工程的对象拿掉以后，账上每一格的钱还能不能退。 */
  settleLedger(ledger: WorkLedger, config: BalanceConfig): LedgerSettlement {
    const { rails, roads } = this.counts;
    const spec = decodeRoadLevelCode(ledger.level);
    let trackCost = ledger.extraCost;
    let keptCost = 0;
    let restorableCost = 0;
    for (const [tile, charge] of ledger.tiles) {
      const heldSpec = spec && roads.getTopSameLayerSpec(spec, tile, config);
      trackCost += charge.amount;
      if (spec && heldSpec) keptCost += computeKeptRoadCost(charge, spec, heldSpec, config);
      else if (!spec && (rails[tile] ?? 0) > 0) keptCost += charge.amount;
      else restorableCost += charge.restorable;
    }
    return { trackCost, keptCost, restorableCost };
  }
}
