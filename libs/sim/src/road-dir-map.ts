/** 地面普通路每一格通往哪几个方向，修路预览和环岛占地判断共用。 */

import { getAdjacentDir8Bit } from './road-geometry';
import { ROAD_DIR8_BIT_SE, ROAD_DIR8_BIT_SW } from './road-graph';
import { getRoadSegmentTiles, ROAD_GRADE_CODE, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';

/** 格索引到八方向位掩码；没有路的格子不在里面。 */
export type RoadDirMap = Map<number, number>;

/** 接了这么多条路才算路口。 */
export const JUNCTION_MIN_LEGS = 3;

/** 一格接了几条路。 */
export function countRoadLegs(mask: number): number {
  let count = 0;
  for (let rest = mask & 0xff; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

function connectTiles(dirMap: RoadDirMap, a: number, b: number): void {
  const forward = getAdjacentDir8Bit(a, b);
  if (forward === 0) return;
  dirMap.set(a, (dirMap.get(a) ?? 0) | forward);
  dirMap.set(b, (dirMap.get(b) ?? 0) | getAdjacentDir8Bit(b, a));
}

/** 把一条路径的走向加进去。 */
export function addPathToDirMap(dirMap: RoadDirMap, tiles: ArrayLike<number>): void {
  for (let i = 0; i + 1 < tiles.length; i++) {
    connectTiles(dirMap, tiles[i] ?? -1, tiles[i + 1] ?? -1);
  }
}

/** 路段的一头和它朝外的方向；只有一格的路段没有方向。 */
interface RoadEnd {
  readonly slot: number;
  readonly tile: number;
  readonly dx: number;
  readonly dy: number;
}

function listRoadEnds(slot: number, tiles: Uint16Array): RoadEnd[] {
  const last = tiles.length - 1;
  if (last === 0) return [{ slot, tile: tiles[0] ?? 0, dx: 0, dy: 0 }];
  return [
    { tile: tiles[0] ?? 0, inner: tiles[1] ?? 0 },
    { tile: tiles[last] ?? 0, inner: tiles[last - 1] ?? 0 },
  ].map(({ tile, inner }) => ({
    slot,
    tile,
    dx: tileXOf(tile) - tileXOf(inner),
    dy: tileYOf(tile) - tileYOf(inner),
  }));
}

function groupEndsByTile(ends: readonly RoadEnd[]): Map<number, RoadEnd[]> {
  const endsByTile = new Map<number, RoadEnd[]>();
  for (const end of ends) {
    const list = endsByTile.get(end.tile);
    if (list) list.push(end);
    else endsByTile.set(end.tile, [end]);
  }
  return endsByTile;
}

function areFacing(a: RoadEnd, b: RoadEnd): boolean {
  const isSingleTile = b.dx === 0 && b.dy === 0;
  return a.slot !== b.slot && (isSingleTile || (b.dx === -a.dx && b.dy === -a.dy));
}

/** 换过等级的路会切成几段，相邻两段的端点挨着、方向相对，和路网图一样算作连通。 */
function connectAbuttingEnds(dirMap: RoadDirMap, ends: readonly RoadEnd[]): void {
  const endsByTile = groupEndsByTile(ends);
  for (const end of ends) {
    if (end.dx === 0 && end.dy === 0) continue;
    const x = tileXOf(end.tile) + end.dx;
    const y = tileYOf(end.tile) + end.dy;
    if (Math.min(x, y) < 0 || Math.max(x, y) >= SIM_MAP_SIZE) continue;
    const next = tileIndexOf(x, y);
    const isLinked = endsByTile.get(next)?.some((other) => areFacing(end, other));
    if (isLinked) connectTiles(dirMap, end.tile, next);
  }
}

/** 全部已有的地面普通路，包括在建和拆除撤销期内的。 */
export function buildNormalRoadDirMap(state: CitySimState): RoadDirMap {
  const dirMap: RoadDirMap = new Map();
  const ends: RoadEnd[] = [];
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if (roads.grade[slot] === ROAD_GRADE_CODE.HIGHWAY || roads.elevated[slot] !== 0) continue;
    const tiles = getRoadSegmentTiles(state, slot);
    addPathToDirMap(dirMap, tiles);
    ends.push(...listRoadEnds(slot, tiles));
  }
  connectAbuttingEnds(dirMap, ends);
  return dirMap;
}

/** 两条斜路在 `left` 的右下角交叉；路口记在 `left` 和它右边一格。 */
export function hasDiagonalCrossAt(dirMap: ReadonlyMap<number, number>, left: number): boolean {
  return (
    tileXOf(left) < SIM_MAP_SIZE - 1 &&
    ((dirMap.get(left) ?? 0) & ROAD_DIR8_BIT_SE) !== 0 &&
    ((dirMap.get(left + 1) ?? 0) & ROAD_DIR8_BIT_SW) !== 0
  );
}

/** 指定格是不是斜路在格角交叉的路口占的两格之一。 */
export function isDiagonalCrossTile(dirMap: ReadonlyMap<number, number>, tile: number): boolean {
  return hasDiagonalCrossAt(dirMap, tile) || hasDiagonalCrossAt(dirMap, tile - 1);
}
