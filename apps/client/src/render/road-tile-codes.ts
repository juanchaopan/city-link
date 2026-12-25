/** 把全城的普通路压成每格一个数，前后两次对比就知道哪些格子的路变了。 */

import { MAP_SIZE } from './map-camera';
import { isNormalRoad, type RoadNetworkInput } from './road-network';
import type { RoadKind } from './road-spec';

/**
 * 每格一个数：最低两位是这一格上最宽的路，往上每两位是往东、东南、南、西南的一段路。
 *
 * 每段路只记在编号小的那一格上，所以四个方向就够了。
 */
export type RoadTileCodes = Uint16Array;

const TILE_COUNT = MAP_SIZE * MAP_SIZE;
const FIELD_BITS = 2;
const FIELD_MASK = (1 << FIELD_BITS) - 1;
/** 两条路重叠时取大的，也就是宽的。 */
const KIND_CODE: Readonly<Record<RoadKind, number>> = { two_lane: 1, four_lane: 2 };
const KINDS: readonly (RoadKind | null)[] = [null, 'two_lane', 'four_lane'];
/** 往东、东南、南、西南走一格，编号加多少。 */
const FORWARD_STEPS: readonly number[] = [1, MAP_SIZE + 1, MAP_SIZE, MAP_SIZE - 1];
const FORWARD_COUNT = FORWARD_STEPS.length;
/** 往八个方向走一格，编号加多少；次序和腿的方向编号一样。 */
export const DIRECTION_STEPS: readonly number[] = [
  ...FORWARD_STEPS,
  ...FORWARD_STEPS.map((step) => -step),
];

export function createRoadTileCodes(): RoadTileCodes {
  return new Uint16Array(TILE_COUNT);
}

function widen(codes: RoadTileCodes, tile: number, field: number, kind: RoadKind): void {
  const shift = field * FIELD_BITS;
  const code = codes[tile] ?? 0;
  const known = (code >> shift) & FIELD_MASK;
  if (KIND_CODE[kind] > known) codes[tile] = code + ((KIND_CODE[kind] - known) << shift);
}

function addStep(codes: RoadTileCodes, a: number, b: number, kind: RoadKind): void {
  const direction = FORWARD_STEPS.indexOf(Math.abs(b - a));
  if (direction >= 0) widen(codes, Math.min(a, b), direction + 1, kind);
}

function readKind(codes: RoadTileCodes, tile: number, field: number): RoadKind | null {
  return KINDS[((codes[tile] ?? 0) >> (field * FIELD_BITS)) & FIELD_MASK] ?? null;
}

/** 这一格上最宽的路；没有路时为 null。 */
export function roadKindAt(codes: RoadTileCodes, tile: number): RoadKind | null {
  return readKind(codes, tile, 0);
}

/** 从一格往八个方向之一的那段路有多宽；没有路时为 null。 */
export function stepKindAt(codes: RoadTileCodes, tile: number, direction: number): RoadKind | null {
  if (direction < FORWARD_COUNT) return readKind(codes, tile, direction + 1);
  const neighbor = tile + (DIRECTION_STEPS[direction] ?? 0);
  return readKind(codes, neighbor, direction - FORWARD_COUNT + 1);
}

export function encodeRoadTiles({
  roads,
  endpointLinks,
}: Pick<RoadNetworkInput, 'roads' | 'endpointLinks'>): RoadTileCodes {
  const codes = createRoadTileCodes();
  const normalRoads = roads.filter(isNormalRoad);
  for (const { grade, tiles } of normalRoads) {
    let previous: number | null = null;
    for (const tile of tiles) {
      widen(codes, tile, 0, grade);
      if (previous !== null) addStep(codes, previous, tile, grade);
      previous = tile;
    }
  }
  for (const { id, tiles } of normalRoads) {
    for (const { endpointIdx, neighborTile } of endpointLinks.get(id) ?? []) {
      const tile = tiles[endpointIdx] ?? neighborTile;
      const isWide = [tile, neighborTile].some((t) => roadKindAt(codes, t) === 'four_lane');
      addStep(codes, tile, neighborTile, isWide ? 'four_lane' : 'two_lane');
    }
  }
  return codes;
}
