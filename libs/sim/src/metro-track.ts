/** 地铁线的几何规则：自己交叉、和别的线交叉的位置、站和线的位置关系。 */

import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { buildRailLayout, crossingDiagonal, forEachPathEdge, tileEdgeKey } from './rail-network';
import type { RailLayout } from './rail-network';
import { SIM_MAP_SIZE } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import { listRectTiles } from './transit-lines';

/** 以指定格子为锚点的地铁站占地。 */
export function getMetroStationRect(
  anchorTile: number,
  config: BalanceConfig,
): FacilityFootprintRect {
  return {
    anchorX: tileXOf(anchorTile),
    anchorY: tileYOf(anchorTile),
    ...config.map.transportFootprints.metroStation,
  };
}

/** 线路是否和自己交叉或重叠；环线首尾相接的那一格不算。 */
export function isSelfCrossing(path: readonly number[], loop: boolean): boolean {
  const { junctionTiles } = buildRailLayout([path]);
  return [...junctionTiles].some((tile) => !loop || tile !== path[0]);
}

/** 两条线是否在站的占地里相交，乘客因此能在这一站换乘。 */
export function doTracksMeetInStation(
  a: RailLayout,
  b: RailLayout,
  stationTiles: readonly number[],
): boolean {
  const tiles = new Set(stationTiles);
  return stationTiles.some((tile) => {
    if (a.dirMasks.has(tile) && b.dirMasks.has(tile)) return true;
    const below = tile + SIM_MAP_SIZE + 1;
    if (!tiles.has(below) || !tiles.has(tile + 1)) return false;
    const falling = tileEdgeKey(tile, below);
    const rising = tileEdgeKey(tile + 1, tile + SIM_MAP_SIZE);
    return (
      (a.edges.has(falling) && b.edges.has(rising)) || (a.edges.has(rising) && b.edges.has(falling))
    );
  });
}

/**
 * 一条线和另一条线的各处交叉，按走向排列，每处给出涉及的格子。
 *
 * 连着重叠的几格算一处；两条斜线在四格中间交叉时给出这四格。
 */
export function findTrackCrossings(path: readonly number[], other: RailLayout): number[][] {
  const crossings: number[][] = [];
  let run: number[] | undefined;
  const visitTile = (tile: number): void => {
    if (!other.dirMasks.has(tile)) {
      run = undefined;
    } else if (run) {
      run.push(tile);
    } else {
      run = [tile];
      crossings.push(run);
    }
  };
  visitTile(path[0] ?? -1);
  forEachPathEdge(path, (from, to) => {
    const diagonal = crossingDiagonal(from, to);
    if (diagonal && other.edges.has(tileEdgeKey(diagonal[0], diagonal[1]))) {
      crossings.push([from, to, ...diagonal].sort((a, b) => a - b));
    }
    visitTile(to);
  });
  return crossings;
}

/** 把站按线路经过的先后排好；线路不经过的站排在最后。 */
export function sortStopsAlongPath(
  stops: Iterable<number>,
  path: readonly number[],
  config: BalanceConfig,
): number[] {
  const positions = new Map<number, number>();
  path.forEach((tile, index) => {
    if (!positions.has(tile)) positions.set(tile, index);
  });
  const positionOf = (stop: number): number =>
    listRectTiles(getMetroStationRect(stop, config)).reduce(
      (first, tile) => Math.min(first, positions.get(tile) ?? path.length),
      path.length,
    );
  return [...stops]
    .map((stop) => ({ stop, position: positionOf(stop) }))
    .sort((a, b) => a.position - b.position || a.stop - b.stop)
    .map(({ stop }) => stop);
}
