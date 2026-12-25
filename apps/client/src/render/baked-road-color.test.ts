import { encodeSurfaceByte, MINERAL_NONE, WATER_NONE } from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { buildRoundaboutCover } from './baked-road-color';
import { ChunkAtlasMap, rasterizeDetailedChunk } from './chunk-atlas';
import { ROAD_COLOR } from './road-spec';
import { createFlatTerrain, tileAt } from './road-test-kit';

const roundaboutAt = (x: number, y: number): ReturnType<typeof buildRoundaboutCover> =>
  buildRoundaboutCover([{ kind: 'roundabout', tileIndex: tileAt(x, y) }]);

describe('buildRoundaboutCover', () => {
  it('占 25 格，预画图上中间是绿岛、外面 8 格是环道；红绿灯什么都不占', () => {
    const { clearedTiles, bakedColors } = roundaboutAt(40, 40);
    expect(clearedTiles.size).toBe(25);
    expect(clearedTiles.has(tileAt(38, 42))).toBe(true);
    expect(clearedTiles.has(tileAt(37, 40))).toBe(false);
    expect(bakedColors.get(tileAt(40, 40))).toBe(ROAD_COLOR.island);
    expect([...bakedColors.values()].filter((rgb) => rgb === ROAD_COLOR.deck)).toHaveLength(8);
    const signal = buildRoundaboutCover([{ kind: 'signal', tileIndex: tileAt(40, 40) }]);
    expect(signal.clearedTiles.size).toBe(0);
  });
});

describe('环岛盖住的地面', () => {
  it('占着的森林不画，没有环岛时又画出来', () => {
    const terrain = createFlatTerrain();
    const forested = createFlatTerrain();
    forested.surface.fill(encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE));
    const mixed = createFlatTerrain();
    mixed.surface.fill(encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE));
    const cover = roundaboutAt(40, 40);
    for (const tile of cover.clearedTiles) mixed.surface[tile] = terrain.surface[tile] ?? 0;
    expect(rasterizeDetailedChunk(forested, 2, 2, { roundabouts: cover })).toEqual(
      rasterizeDetailedChunk(mixed, 2, 2),
    );
    expect(rasterizeDetailedChunk(forested, 2, 2, {})).toEqual(
      rasterizeDetailedChunk(forested, 2, 2),
    );
  });

  it('环岛出现和消失时，占地碰到的分块都重画；没变时不重画', () => {
    const map = new ChunkAtlasMap(createFlatTerrain());
    const drain = (): number => {
      const { pendingDirtyCount } = map.getStats();
      while (map.flushDirty());
      return pendingDirtyCount;
    };
    // (48, 48) 是分块的左上角，占地伸进左、上和左上的分块
    map.setOverlay({ roundabouts: roundaboutAt(48, 48) });
    expect(drain()).toBe(4);
    map.setOverlay({ roundabouts: roundaboutAt(48, 48) });
    expect(drain()).toBe(0);
    map.setOverlay({});
    expect(drain()).toBe(4);
    map.destroy();
  });
});
