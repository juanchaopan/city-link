import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { buildBakedRoadColorLookup, buildRoundaboutCover } from './baked-road-color';
import { buildBakedBuildingColorLookup } from './building-layer';
import type { ChunkTerrainOverlay } from './chunk-raster';
import { withBakedRailColors } from './rail-draw';

/** 从快照里取地形分块要盖上去的内容；`buildingColorTable` 是反复使用的逐格缓冲。 */
export function buildTerrainOverlay(
  snapshot: ReadonlyRoadRenderSnapshot,
  buildingColorTable: Int32Array,
): ChunkTerrainOverlay {
  return {
    clearedForestBits: snapshot.clearedForestBits,
    roundabouts: buildRoundaboutCover(snapshot.intersections),
    zoneGrid: snapshot.zoneGrid,
    densityGrid: snapshot.densityGrid,
    getBakedRoadColor: withBakedRailColors(snapshot, buildBakedRoadColorLookup(snapshot)),
    getBakedBuildingColor: buildBakedBuildingColorLookup(snapshot, buildingColorTable),
  };
}
