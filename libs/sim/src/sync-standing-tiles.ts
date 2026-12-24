/**
 * 取消工程时每一格上还有什么：路、铁轨和设施各有几个。
 *
 * 一批只统计一次全城，取消时只增减变化的格子，所以一次取消很多工程也不会反复扫描全城。
 */

import type { SyncFacilityObject, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { MutableRoadOccupancy } from './sync-road-verify';
import { MAP_TILE_COUNT } from './sync-verify-types';
import type { TrackOccupancy } from './track-refund';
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

  /** 结算退款时查每一格上还剩什么。 */
  toOccupancy(config: BalanceConfig): TrackOccupancy {
    return {
      isOccupied: this.isOccupied,
      hasRail: (tile) => (this.counts.rails[tile] ?? 0) > 0,
      getTopSameLayerSpec: (spec, tile) =>
        this.counts.roads.getTopSameLayerSpec(spec, tile, config),
    };
  }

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
}
