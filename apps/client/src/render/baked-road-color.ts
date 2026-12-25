/** 缩小时预画图上的道路颜色和环岛。 */

import { listRoundaboutTiles } from '@city-link/sim';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';
import { ROAD_COLOR } from './road-spec';

/** 预画图上一格路只有几个像素，两车道露出的人行道多，颜色浅一些。 */
export const BAKED_ROAD_COLOR = {
  twoLane: 0x737a84,
  fourLane: ROAD_COLOR.deck,
  highwayGround: 0x353f48,
  highwayElevated: 0x4b5c6b,
  constructing: 0xd9b24c,
  demolishing: 0xc94a3e,
} as const;

function resolveBakedRoadRgb({ status, grade, elevated }: ReadonlyRoadRenderItem): number {
  if (status === 'demolishing') return BAKED_ROAD_COLOR.demolishing;
  if (status === 'constructing' || status === 'upgrading') return BAKED_ROAD_COLOR.constructing;
  if (grade === 'highway') {
    return elevated ? BAKED_ROAD_COLOR.highwayElevated : BAKED_ROAD_COLOR.highwayGround;
  }
  return grade === 'four_lane' ? BAKED_ROAD_COLOR.fourLane : BAKED_ROAD_COLOR.twoLane;
}

/** 根据已建道路快照构造 O(1) 预画图集道路颜色查询表（供 `ChunkAtlasMap` 使用）。 */
export function buildBakedRoadColorLookup(
  snapshot: ReadonlyRoadRenderSnapshot | null,
): (tileIndex: number) => number {
  if (!snapshot || snapshot.roads.length === 0) return () => -1;
  const byTile = new Map<number, number>();
  for (const road of snapshot.roads) {
    const rgb = resolveBakedRoadRgb(road);
    for (const tile of road.tiles) {
      if (!byTile.has(tile) || road.elevated || road.grade === 'highway') byTile.set(tile, rgb);
    }
  }
  return (tileIndex) => byTile.get(tileIndex) ?? -1;
}

/** 环岛盖住的地面。 */
export interface RoundaboutCover {
  /** 每个环岛中心格和它占的 25 格。 */
  readonly footprints: ReadonlyMap<number, readonly number[]>;
  /** 被环岛占着、不画树的格子。 */
  readonly clearedTiles: ReadonlySet<number>;
  /** 预画图上整格涂满的颜色：中间一格是绿岛，外面一圈是环道。 */
  readonly bakedColors: ReadonlyMap<number, number>;
}

function isBesideCenter(tile: number, center: number): boolean {
  const dx = (tile % MAP_SIZE) - (center % MAP_SIZE);
  const dy = Math.floor(tile / MAP_SIZE) - Math.floor(center / MAP_SIZE);
  return Math.max(Math.abs(dx), Math.abs(dy)) === 1;
}

export function buildRoundaboutCover(
  intersections: readonly Pick<ReadonlyIntersectionRenderItem, 'kind' | 'tileIndex'>[],
): RoundaboutCover {
  const footprints = new Map<number, readonly number[]>();
  const bakedColors = new Map<number, number>();
  for (const { kind, tileIndex: center } of intersections) {
    if (kind !== 'roundabout') continue;
    const tiles = listRoundaboutTiles(center);
    footprints.set(center, tiles);
    for (const tile of tiles) {
      if (isBesideCenter(tile, center)) bakedColors.set(tile, ROAD_COLOR.deck);
    }
    bakedColors.set(center, ROAD_COLOR.island);
  }
  return { footprints, clearedTiles: new Set([...footprints.values()].flat()), bakedColors };
}

/** 新出现和消失的环岛占的格子，这些格子的地面要重画。 */
export function listChangedRoundaboutTiles(
  before: RoundaboutCover | undefined,
  after: RoundaboutCover | undefined,
): number[] {
  const listMissing = (from?: RoundaboutCover, other?: RoundaboutCover): number[] =>
    [...(from?.footprints ?? [])]
      .filter(([center]) => !other?.footprints.has(center))
      .flatMap(([, tiles]) => tiles);
  return [...listMissing(before, after), ...listMissing(after, before)];
}
