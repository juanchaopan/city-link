/** 换过等级或拆过的路会切成几段，找出哪些段的端点挨着、方向相对，画的时候要连起来。 */

import type { ReadonlyRoadRenderItem } from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';

/** 一段路的某个端点和它要连过去的格子。 */
export interface RoadEndpointLink {
  readonly endpointIdx: number;
  readonly neighborTile: number;
}

interface RoadEndpoint {
  readonly roadId: number;
  readonly endpointIdx: number;
  readonly tile: number;
  readonly layer: number;
  /** 朝外的方向；只有一格的路段没有方向。 */
  readonly dx: number;
  readonly dy: number;
}

const MAP_TILE_COUNT = MAP_SIZE * MAP_SIZE;

function layerOf({ grade, elevated }: ReadonlyRoadRenderItem): number {
  if (grade !== 'highway') return 0;
  return elevated ? 2 : 1;
}

const layeredKey = (layer: number, tile: number): number => layer * MAP_TILE_COUNT + tile;
const isSingleTile = ({ dx, dy }: RoadEndpoint): boolean => dx === 0 && dy === 0;

function listEndpoints(road: ReadonlyRoadRenderItem): RoadEndpoint[] {
  const { id: roadId, tiles } = road;
  const last = tiles.length - 1;
  const indexes = last > 0 ? [0, last] : last === 0 ? [0] : [];
  return indexes.map((endpointIdx) => {
    const tile = tiles[endpointIdx] ?? 0;
    const inner = tiles[endpointIdx === 0 ? Math.min(1, last) : last - 1] ?? tile;
    return {
      roadId,
      endpointIdx,
      tile,
      layer: layerOf(road),
      dx: (tile % MAP_SIZE) - (inner % MAP_SIZE),
      dy: Math.floor(tile / MAP_SIZE) - Math.floor(inner / MAP_SIZE),
    };
  });
}

function areFacing(a: RoadEndpoint, b: RoadEndpoint): boolean {
  return a.roadId !== b.roadId && (isSingleTile(b) || (b.dx === -a.dx && b.dy === -a.dy));
}

function addLink(
  links: Map<number, RoadEndpointLink[]>,
  { roadId, endpointIdx }: RoadEndpoint,
  neighborTile: number,
): void {
  const list = links.get(roadId) ?? [];
  links.set(roadId, list);
  const isKnown = list.some(
    (link) => link.endpointIdx === endpointIdx && link.neighborTile === neighborTile,
  );
  if (!isKnown) list.push({ endpointIdx, neighborTile });
}

/** 按路段编号列出要连起来的端点；只连同一层、方向相对的，平行挨着的路不连。 */
export function linkRoadEndpoints(
  roads: readonly ReadonlyRoadRenderItem[],
): ReadonlyMap<number, readonly RoadEndpointLink[]> {
  const endpoints = roads.flatMap(listEndpoints);
  const byTile = new Map<number, RoadEndpoint[]>();
  for (const endpoint of endpoints) {
    const key = layeredKey(endpoint.layer, endpoint.tile);
    const list = byTile.get(key);
    if (list) list.push(endpoint);
    else byTile.set(key, [endpoint]);
  }
  const links = new Map<number, RoadEndpointLink[]>();
  for (const end of endpoints) {
    if (isSingleTile(end)) continue;
    const x = (end.tile % MAP_SIZE) + end.dx;
    const y = Math.floor(end.tile / MAP_SIZE) + end.dy;
    if (Math.min(x, y) < 0 || Math.max(x, y) >= MAP_SIZE) continue;
    for (const other of byTile.get(layeredKey(end.layer, y * MAP_SIZE + x)) ?? []) {
      if (!areFacing(end, other)) continue;
      addLink(links, end, other.tile);
      addLink(links, other, end.tile);
    }
  }
  return links;
}
