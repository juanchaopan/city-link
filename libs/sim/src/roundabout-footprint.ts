/**
 * 环岛占住的 5×5 格。
 *
 * 玩家选定的环岛从确认那一刻起就占住这些格，占地上的楼搬空以前、换法完工以前也一样；
 * 各处判断能不能修路、放设施、设站和长楼，都用这里的查询。
 */

import type { IntersectionWork } from './intersection-works';
import { getIntersectionAtTile, markRoadDerivedDirty, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';

/** 从中心格到占地边上的格数。 */
export const ROUNDABOUT_RADIUS = 2;

const ROUNDABOUT_SPAN = 2 * ROUNDABOUT_RADIUS + 1;

/** 环岛占地的格数。 */
export const ROUNDABOUT_TILE_COUNT = ROUNDABOUT_SPAN * ROUNDABOUT_SPAN;

/** 最后定下一个路口类型的工程记录。 */
function getLastWork(
  { intersectionWorks }: CitySimState,
  tile: number,
): IntersectionWork | undefined {
  if (intersectionWorks.size === 0) return undefined;
  const chain = intersectionWorks.get(tile);
  return chain?.[chain.length - 1];
}

/** 指定格是不是一个占住占地的环岛的中心；正在换成环岛、还没完工的也算。 */
export function isRoundaboutCenter(state: CitySimState, tile: number): boolean {
  return (
    state.intersectionOverrides.get(tile) === 'roundabout' ||
    getLastWork(state, tile)?.toKind === 'roundabout'
  );
}

/** 环岛刚换回红绿灯、还能撤销的路口。 */
function isRestorableRoundabout(state: CitySimState, tile: number): boolean {
  const last = getLastWork(state, tile);
  return last?.fromKind === 'roundabout' && last.toKind === 'signal';
}

/** 已经建成的环岛的中心格，升序；按最近一次重建的路网图算，还在等楼搬空的不算。 */
export function listBuiltRoundabouts(state: CitySimState): number[] {
  if (state.intersectionOverrides.size === 0) return [];
  return [...state.intersectionOverrides.keys()]
    .filter((center) => getIntersectionAtTile(state, center)?.kind === 'roundabout')
    .sort((a, b) => a - b);
}

function hasNoRoundabouts({ intersectionOverrides, intersectionWorks }: CitySimState): boolean {
  return intersectionOverrides.size === 0 && intersectionWorks.size === 0;
}

/** 以一格为中心、`radius` 格以内的格子，按行排列，超出城市的略去。 */
export function listSquareTiles(center: number, radius: number): number[] {
  const x = tileXOf(center);
  const y = tileYOf(center);
  const max = SIM_MAP_SIZE - 1;
  const tiles: number[] = [];
  for (let ny = Math.max(0, y - radius); ny <= Math.min(max, y + radius); ny++) {
    for (let nx = Math.max(0, x - radius); nx <= Math.min(max, x + radius); nx++) {
      tiles.push(tileIndexOf(nx, ny));
    }
  }
  return tiles;
}

/** 环岛占地的格子；中心离城市边缘不到 2 格时少于 25 格。 */
export function listRoundaboutTiles(center: number): number[] {
  return listSquareTiles(center, ROUNDABOUT_RADIUS);
}

/** 离指定格 `radius` 格以内的环岛中心，升序。 */
export function listRoundaboutsNear(state: CitySimState, tile: number, radius: number): number[] {
  if (hasNoRoundabouts(state)) return [];
  return listSquareTiles(tile, radius).filter((center) => isRoundaboutCenter(state, center));
}

/**
 * 占地盖住指定格、又符合条件的第一个中心格。
 *
 * 长楼选址会对全城每格查一次，所以直接按坐标找，不为每格建数组。
 */
function findCenterAround(
  state: CitySimState,
  tile: number,
  isCenter: (state: CitySimState, center: number) => boolean,
): number | undefined {
  if (hasNoRoundabouts(state)) return undefined;
  const x = tileXOf(tile);
  const y = tileYOf(tile);
  const max = SIM_MAP_SIZE - 1;
  const lastX = Math.min(max, x + ROUNDABOUT_RADIUS);
  const lastY = Math.min(max, y + ROUNDABOUT_RADIUS);
  for (let cy = Math.max(0, y - ROUNDABOUT_RADIUS); cy <= lastY; cy++) {
    for (let cx = Math.max(0, x - ROUNDABOUT_RADIUS); cx <= lastX; cx++) {
      const center = tileIndexOf(cx, cy);
      if (isCenter(state, center)) return center;
    }
  }
  return undefined;
}

/** 占着指定格的环岛的中心；占地互不重叠，最多只有一个。 */
export function findRoundaboutCovering(state: CitySimState, tile: number): number | undefined {
  return findCenterAround(state, tile, isRoundaboutCenter);
}

function isHoldingGrowth(state: CitySimState, center: number): boolean {
  return isRoundaboutCenter(state, center) || isRestorableRoundabout(state, center);
}

/**
 * 指定格要给环岛留着，不长楼。
 *
 * 比 `findRoundaboutCovering` 多算刚换回红绿灯、还能撤销的：楼是自己长出来的，不能让它挡住撤销；
 * 玩家自己要在上面修路、放设施不受限制。
 */
export function isHeldForRoundabout(state: CitySimState, tile: number): boolean {
  return findCenterAround(state, tile, isHoldingGrowth) !== undefined;
}

/** 这些格里有没有被环岛占着的。 */
export function hasRoundaboutOnTiles(state: CitySimState, tiles: Iterable<number>): boolean {
  if (hasNoRoundabouts(state)) return false;
  for (const tile of tiles) {
    if (findRoundaboutCovering(state, tile) !== undefined) return true;
  }
  return false;
}

/** 占地上的楼和农田的编号，升序。 */
export function listRoundaboutBuildings(state: CitySimState, center: number): number[] {
  const ids = new Set(listRoundaboutTiles(center).map((tile) => state.buildingGrid[tile] ?? 0));
  ids.delete(0);
  return [...ids].sort((a, b) => a - b);
}

/** 有楼拆掉以后调用：定下的环岛占地上没有楼了，就标脏路网图，重建时从红绿灯变成环岛。 */
export function refreshWaitingRoundabouts(state: CitySimState): void {
  for (const [center, kind] of state.intersectionOverrides) {
    const isWaiting =
      kind === 'roundabout' && getIntersectionAtTile(state, center)?.kind === 'signal';
    if (isWaiting && listRoundaboutBuildings(state, center).length === 0) {
      markRoadDerivedDirty(state);
      return;
    }
  }
}
