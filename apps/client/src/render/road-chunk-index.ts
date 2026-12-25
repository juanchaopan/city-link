/** 按分块归好普通路面以上的东西：高速、铁轨、道口、匝道和立交。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type {
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import type { RailCrossingSite } from '../game/rail-crossing-sites';
import type { ReadonlyRailRenderItem } from '../game/transport-view';
import { CHUNK_TILES, CHUNKS_PER_AXIS } from './map-camera';
import {
  drawRailCrossing,
  drawRailInChunk,
  indexRailWorks,
  type RailWorkStatus,
} from './rail-draw';
import { drawBuiltFacility, drawHighwayInChunk } from './road-draw-built';
import { linkRoadEndpoints, type RoadEndpointLink } from './road-endpoint-links';
import { isNormalRoad } from './road-network';
import { chunkIndexOfTile } from './road-projection';

interface UpperChunk {
  readonly highways: ReadonlyRoadRenderItem[];
  readonly rails: ReadonlyRailRenderItem[];
  readonly railCrossings: RailCrossingSite[];
  readonly facilities: ReadonlyFacilityRenderItem[];
}

/** 一份快照按分块归好的结果。 */
export interface RoadChunkIndex {
  readonly byChunk: ReadonlyMap<number, UpperChunk>;
  readonly groundNormalTiles: ReadonlySet<number>;
  readonly endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>;
  readonly railWorks: ReadonlyMap<number, RailWorkStatus>;
}

function ensureChunk(byChunk: Map<number, UpperChunk>, chunkIdx: number): UpperChunk {
  const existing = byChunk.get(chunkIdx);
  if (existing) return existing;
  const created: UpperChunk = { highways: [], rails: [], railCrossings: [], facilities: [] };
  byChunk.set(chunkIdx, created);
  return created;
}

function isRoadLayerFacility({ kind, subtype }: ReadonlyFacilityRenderItem): boolean {
  return kind === 'transport_facility' && (subtype === 'ramp' || subtype === 'interchange');
}

/** 设施归到中心所在的分块；中心在地图外的没有分块。 */
function findFacilityChunk(fac: ReadonlyFacilityRenderItem): number | null {
  const cx = Math.floor((fac.anchorX + Math.floor(fac.width / 2)) / CHUNK_TILES);
  const cy = Math.floor((fac.anchorY + Math.floor(fac.depth / 2)) / CHUNK_TILES);
  const isInside = Math.min(cx, cy) >= 0 && Math.max(cx, cy) < CHUNKS_PER_AXIS;
  return isInside ? cy * CHUNKS_PER_AXIS + cx : null;
}

export function indexRoadChunks(snapshot: ReadonlyRoadRenderSnapshot | null): RoadChunkIndex {
  const byChunk = new Map<number, UpperChunk>();
  if (!snapshot) {
    return {
      byChunk,
      groundNormalTiles: new Set(),
      endpointLinks: new Map(),
      railWorks: new Map(),
    };
  }
  const { roads, facilities, transport } = snapshot;
  const chunksOf = (tiles: readonly number[]): Set<number> => new Set(tiles.map(chunkIndexOfTile));
  for (const road of roads) {
    if (isNormalRoad(road)) continue;
    for (const idx of chunksOf(road.tiles)) ensureChunk(byChunk, idx).highways.push(road);
  }
  for (const rail of transport.lists.rails) {
    for (const idx of chunksOf(rail.tiles)) ensureChunk(byChunk, idx).rails.push(rail);
  }
  for (const site of transport.lists.railCrossings) {
    const cx = Math.floor(site.x / CHUNK_TILES);
    const cy = Math.floor(site.y / CHUNK_TILES);
    ensureChunk(byChunk, cy * CHUNKS_PER_AXIS + cx).railCrossings.push(site);
  }
  for (const fac of facilities.filter(isRoadLayerFacility)) {
    const idx = findFacilityChunk(fac);
    if (idx !== null) ensureChunk(byChunk, idx).facilities.push(fac);
  }
  return {
    byChunk,
    groundNormalTiles: new Set(roads.filter(isNormalRoad).flatMap(({ tiles }) => tiles)),
    endpointLinks: linkRoadEndpoints(roads),
    railWorks: indexRailWorks(snapshot),
  };
}

/** 从下往上画：地面高速、铁轨、道口和跨线桥、高架高速、匝道和立交。 */
export function drawUpperChunk(
  g: Graphics,
  terrain: TerrainData,
  chunkIdx: number,
  { byChunk, groundNormalTiles, endpointLinks, railWorks }: RoadChunkIndex,
): void {
  const chunk = byChunk.get(chunkIdx);
  if (!chunk) return;
  const context = { g, terrain, chunkIdx, groundNormalTiles, endpointLinks };
  const drawHighways = (elevated: boolean): void => {
    for (const road of chunk.highways) {
      if (road.elevated === elevated) drawHighwayInChunk(context, road);
    }
  };
  drawHighways(false);
  for (const rail of chunk.rails) {
    drawRailInChunk(g, terrain, rail, chunkIdx, railWorks.get(rail.id));
  }
  for (const site of chunk.railCrossings) drawRailCrossing(g, terrain, site);
  drawHighways(true);
  for (const fac of chunk.facilities) drawBuiltFacility(g, terrain, fac);
}
