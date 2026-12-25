import { REWARD_BUILDINGS_V1 } from '@city-link/sim';
import { Graphics } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import type {
  ReadonlyBuildingRenderItem,
  ReadonlyFacilityRenderItem,
} from '../game/city-sim-bridge';
import { BUILDING_REACH, BuildingChunks, indexBuildings } from './building-chunks';
import { drawDetailedBuilding } from './building-draw';
import { type ChunkReach, computeVisibleChunks, createScreenTest } from './chunk-bounds';
import { drawDetailedFacility } from './facility-draw';
import { CHUNK_TILES, CHUNKS_PER_AXIS, tileToWorld, type WorldPoint } from './map-camera';
import { ROAD_REACH, RoadLayer } from './road-layer';
import { createFlatTerrain, type Point, sketch, snapshotRoads } from './road-test-kit';

const TERRAIN = createFlatTerrain();
const CHUNK: Point = [4, 5];
const CHUNK_INDEX = CHUNK[1] * CHUNKS_PER_AXIS + CHUNK[0];
const FIRST_TILE: Point = [CHUNK[0] * CHUNK_TILES, CHUNK[1] * CHUNK_TILES];
/** 最北的一格上楼顶伸得最高，最南的一格上占地伸进隔壁分块最远。 */
const CORNER_TILES: readonly Point[] = [
  FIRST_TILE,
  [FIRST_TILE[0] + CHUNK_TILES - 1, FIRST_TILE[1] + CHUNK_TILES - 1],
];
const EVERYWHERE = { minX: -5000, maxX: 5000, minY: -500, maxY: 5000 };

function createBuilding(
  type: ReadonlyBuildingRenderItem['type'],
  styleSeed: number,
): ReadonlyBuildingRenderItem {
  const looks = { density: 'high', stars: 3, solidStars: 3, visualStars: 3 } as const;
  const item = { ...looks, id: 1, type, category: type, styleSeed, variant: 0, status: 'active' };
  return { ...item, width: 4, depth: 4 } as unknown as ReadonlyBuildingRenderItem;
}

const REWARDS: ReadonlyFacilityRenderItem[] = REWARD_BUILDINGS_V1.map(
  ({ id: subtype, footprint }, i) => {
    const place = { anchorX: FIRST_TILE[0], anchorY: FIRST_TILE[1], ...footprint };
    return { ...place, id: i + 1, kind: 'reward_building', subtype, level: 1, status: 'active' };
  },
);

/** 屏幕只有一个像素大时，分块算不算在屏幕上。 */
function isSeenAt({ x, y }: WorldPoint, reach: ChunkReach): boolean {
  return createScreenTest({ minX: x, maxX: x, minY: y, maxY: y })(CHUNK_INDEX, reach);
}

/** 画出来的东西上下左右最远的四点，左右两点取在占地的高度。 */
function listExtremes<T extends { readonly width: number; readonly depth: number }>(
  item: T,
  [x, y]: Point,
  draw: (g: Graphics, placed: T) => void,
): WorldPoint[] {
  const { width, depth } = item;
  const g = new Graphics();
  draw(g, { ...item, anchorX: x, anchorY: y });
  const { minX, maxX, minY, maxY } = g.getLocalBounds();
  g.destroy();
  const middle = tileToWorld(x + width / 2, y + depth / 2, 0);
  return [
    { x: middle.x, y: minY },
    { x: middle.x, y: maxY },
    { x: minX, y: tileToWorld(x, y + depth, 0).y },
    { x: maxX, y: tileToWorld(x + width, y, 0).y },
  ];
}

describe('分块在不在屏幕上', () => {
  it.each(['residential', 'commercial', 'industrial', 'agricultural'] as const)(
    '最高最大的楼露出一点就算：%s',
    (type) => {
      const extremes = [0, 1, 2, 3].flatMap((styleSeed) =>
        CORNER_TILES.flatMap((tile) =>
          listExtremes(createBuilding(type, styleSeed), tile, (g, placed) => {
            drawDetailedBuilding(g, TERRAIN, placed, 'temperate');
          }),
        ),
      );
      expect(extremes.filter((point) => !isSeenAt(point, BUILDING_REACH))).toEqual([]);
    },
  );

  it('占地不超过四格的奖励建筑露出一点就算', () => {
    const items = REWARDS.filter(({ width, depth }) => Math.max(width, depth) <= 4);
    expect(items.length).toBeGreaterThan(0);
    const extremes = items.flatMap((item) =>
      CORNER_TILES.flatMap((tile) =>
        listExtremes(item, tile, (g, placed) => {
          drawDetailedFacility(g, TERRAIN, placed);
        }),
      ),
    );
    expect(extremes.filter((point) => !isSeenAt(point, BUILDING_REACH))).toEqual([]);
  });

  it('楼顶比地面高出很多，只按地面算就会漏掉', () => {
    const [top] = listExtremes(createBuilding('commercial', 3), FIRST_TILE, (g, placed) => {
      drawDetailedBuilding(g, TERRAIN, placed, 'temperate');
    });
    expect(top && isSeenAt(top, { ...BUILDING_REACH, rise: 0 })).toBe(false);
  });

  it('包围盒的角上是空的，不算', () => {
    const [cx, cy] = CHUNK;
    const west = tileToWorld(cx * CHUNK_TILES, (cy + 1) * CHUNK_TILES, 0);
    const south = tileToWorld((cx + 1) * CHUNK_TILES, (cy + 1) * CHUNK_TILES, 0);
    expect(isSeenAt(west, ROAD_REACH)).toBe(true);
    expect(isSeenAt({ x: west.x + 20, y: south.y - 10 }, ROAD_REACH)).toBe(false);
  });
});

describe('屏幕外的分块', () => {
  it('路面先只画屏幕上的，之后每次画好一块，也不显示', () => {
    const layer = new RoadLayer(TERRAIN);
    layer.setSnapshot(snapshotRoads([sketch('two_lane', [-40, 0], [40, 0])], [72, 88]));
    const total = layer.getStats().dirtyChunkCount;
    const chunks = computeVisibleChunks(EVERYWHERE, 0);
    layer.update(chunks, 'detailed', (chunkIdx) => chunkIdx === CHUNK_INDEX);
    expect(layer.getStats()).toMatchObject({
      activeChunkGraphicsCount: 1,
      visibleChunkGraphicsCount: 1,
      dirtyChunkCount: total - 1,
    });
    expect(layer.prepareNext()).toBe(true);
    expect(layer.getStats().dirtyChunkCount).toBe(total - 2);
    while (layer.prepareNext());
    expect(layer.getStats().dirtyChunkCount).toBe(0);
    const surfaces = layer.view.children[1]?.children.flatMap(({ children }) => children) ?? [];
    const shown = surfaces.filter(({ visible }) => visible);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(surfaces.length);

    layer.update(chunks, 'detailed');
    expect(surfaces.every(({ visible }) => visible)).toBe(true);
    layer.destroy();
  });

  it('伸得比四格还远的设施，挨着屏幕就画出来', () => {
    const everywhere = computeVisibleChunks(EVERYWHERE, 0);
    const countShown = (item: ReadonlyFacilityRenderItem | undefined): number => {
      const chunks = new BuildingChunks(TERRAIN);
      const facilities = item ? [item] : [];
      chunks.setIndex(
        indexBuildings({ ...snapshotRoads([], FIRST_TILE), buildings: [], facilities }),
      );
      chunks.markAllDirty();
      chunks.show(everywhere, () => false);
      const { visible } = chunks.stats;
      chunks.destroy();
      return visible;
    };
    const isWide = ({ width, depth }: ReadonlyFacilityRenderItem): boolean =>
      Math.max(width, depth) > 4;
    expect(countShown(REWARDS.find(isWide))).toBe(1);
    expect(countShown(REWARDS.find((item) => !isWide(item)))).toBe(0);
  });
});
