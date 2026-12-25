/** 查看车流去向时选中的那一段路或那个路口，以及一条路是否经过它。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { u32At, u8At } from './sim-helpers';
import { ROAD_LAYER_KIND } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import { getLinkTiles, trafficZoneOfTile } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

/** 选中的对象。 */
export type TrafficFlowTarget =
  /** 楼、奖励建筑，或者匝道和立交。 */
  | { readonly kind: 'object'; readonly objectId: number }
  /** 路段或路口上的任意一格；高架和高速要写明层（`ROAD_LAYER_KIND`），不写是地面普通道路。 */
  | { readonly kind: 'road'; readonly tile: number; readonly layer?: number };

/** 选中的路：路口是一格，其余是若干段路。 */
export interface RoadSelection {
  readonly links: ReadonlySet<number>;
  /** 选中的路所在的大区。 */
  readonly zones: ReadonlySet<number>;
  /** 选中的是路口时的那一格，否则为 -1。 */
  readonly intersectionTile: number;
}

function isTileInside(tile: number, rect: SyncFacilityObject): boolean {
  const x = tileXOf(tile) - rect.anchorX;
  const y = tileYOf(tile) - rect.anchorY;
  return x >= 0 && x < rect.width && y >= 0 && y < rect.depth;
}

function* selectLinks(
  network: TrafficNetwork,
  intersectionTile: number,
  accepts: (link: number, tiles: Uint16Array) => boolean,
): TrafficSteps<RoadSelection> {
  const links = new Set<number>();
  const zones = new Set<number>();
  yield* forEachInSteps(network.linkCount, (link) => {
    const tiles = getLinkTiles(network, link);
    if (!accepts(link, tiles)) return;
    links.add(link);
    for (const tile of tiles) zones.add(trafficZoneOfTile(tile));
  });
  return { links, zones, intersectionTile };
}

/** 逐步找出选中的是哪几段路；选中的不是路、匝道或立交时返回 undefined。 */
export function* selectRoad(
  state: CitySimState,
  network: TrafficNetwork,
  target: TrafficFlowTarget,
): TrafficSteps<RoadSelection | undefined> {
  if (target.kind === 'object') {
    const facility = state.facilities.get(target.objectId);
    if (facility?.kind !== 'transport_facility') return undefined;
    return yield* selectLinks(network, -1, (_, tiles) =>
      tiles.some((tile) => isTileInside(tile, facility)),
    );
  }
  const { tile, layer = ROAD_LAYER_KIND.GROUND_NORMAL } = target;
  const { nodeTile, nodeLayer } = network.graph;
  const isIntersection = nodeTile.some(
    (candidate, node) =>
      candidate === tile &&
      u8At(nodeLayer, node) === layer &&
      u32At(network.nodeCapacity, node) > 0,
  );
  return yield* selectLinks(
    network,
    isIntersection ? tile : -1,
    (link, tiles) => u8At(network.keys.layer, link) === layer && tiles.includes(tile),
  );
}

/** 把一串路段展开成格子，两头截到起点和终点为止。 */
export function traceTiles(
  network: TrafficNetwork,
  arcCodes: readonly number[],
  fromTile: number,
  toTile: number,
): number[] {
  const tiles: number[] = [];
  for (const arcCode of arcCodes) {
    const linkTiles = [...getLinkTiles(network, arcCode >> 1)];
    if ((arcCode & 1) !== 0) linkTiles.reverse();
    // 相邻两段共用路口那一格
    if (linkTiles[0] === tiles[tiles.length - 1]) linkTiles.shift();
    tiles.push(...linkTiles);
  }
  const start = Math.max(0, tiles.indexOf(fromTile));
  const end = tiles.lastIndexOf(toTile);
  return tiles.slice(start, end < start ? tiles.length : end + 1);
}

/** 一条路经过选中的路时，列出属于选中部分的路段；没有经过时为空。 */
export function listSelectedArcs(
  { links, intersectionTile }: RoadSelection,
  arcCodes: readonly number[],
  trace: () => readonly number[],
): readonly number[] {
  const selected = arcCodes.filter((arcCode) => links.has(arcCode >> 1));
  if (selected.length === 0 || intersectionTile < 0) return selected;
  return trace().includes(intersectionTile) ? selected : [];
}
