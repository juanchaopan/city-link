import { Graphics, type Texture } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReadonlyBuildingRenderItem } from '../game/city-sim-bridge';
import { BuildingChunks, indexBuildings, type StreetProp } from './building-chunks';
import { LampTextures, paintLampCell } from './lamp-textures';
import { CHUNKS_PER_AXIS } from './map-camera';
import {
  createFlatTerrain,
  planShape,
  planSnapshot,
  type Point,
  snapshotRoads,
  star,
} from './road-test-kit';
import { listChunksAround, SignalLamps } from './signal-lamps';
import { CENTER, shapeOf } from './street-test-kit';

const ALL_CHUNKS = Array.from({ length: CHUNKS_PER_AXIS ** 2 }, (_, i) => i);

const RED = new Set(['255,75,62']);
const YELLOW = new Set(['255,197,49']);
const GREEN = new Set(['62,224,122']);

/** 贴图里灯头那一格不透明的像素是什么颜色。 */
function readColors({ frame, source }: Texture): Set<string> {
  const pixels = source.resource as Uint8Array;
  const colors = new Set<string>();
  for (let y = frame.y; y < frame.y + frame.height; y += 1) {
    for (let x = frame.x; x < frame.x + frame.width; x += 1) {
      const at = (y * source.width + x) * 4;
      if ((pixels[at + 3] ?? 0) > 0) colors.add(pixels.slice(at, at + 3).join(','));
    }
  }
  return colors;
}

function chunkAt(x: number, y: number): { cx: number; cy: number; index: number } {
  const cx = Math.floor(x / 16);
  const cy = Math.floor(y / 16);
  return { cx, cy, index: cy * CHUNKS_PER_AXIS + cx };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('灯的颜色', () => {
  it('一格里只画一盏灯：红在上、黄在中、绿在下', () => {
    const rowOf = (color: 'red' | 'yellow' | 'green'): number => {
      const pixels = paintLampCell(color);
      const lit = Array.from({ length: pixels.length / 4 }, (_, i) => i).filter(
        (i) => pixels[i * 4 + 3] === 255,
      );
      const rows = lit.map((i) => Math.floor(i / 16));
      expect(Math.max(...rows) - Math.min(...rows)).toBeLessThan(12);
      return rows.reduce((sum, row) => sum + row, 0) / rows.length;
    };
    expect(rowOf('red')).toBeLessThan(rowOf('yellow'));
    expect(rowOf('yellow')).toBeLessThan(rowOf('green'));
  });

  it('时钟走动时正好亮一种颜色，放行时间不同的灯各亮各的', () => {
    const textures = new LampTextures();
    const east = textures.textureOf({ cycleMs: 14_000, startMs: 0 });
    const south = textures.textureOf({ cycleMs: 14_000, startMs: 7_000 });
    const colorsAt = (timeMs: number): Set<string>[] => {
      textures.setTime(timeMs);
      return [readColors(east), readColors(south)];
    };
    expect(colorsAt(0)).toEqual([GREEN, RED]);
    expect(colorsAt(4_000)).toEqual([YELLOW, RED]);
    expect(colorsAt(5_000)).toEqual([RED, RED]);
    expect(colorsAt(7_000)).toEqual([RED, GREEN]);
    textures.destroy();
  });

  it('同样放行时间的灯头共用一格，不变色时不重新上传', () => {
    const textures = new LampTextures();
    const texture = textures.textureOf({ cycleMs: 14_000, startMs: 0 });
    expect(textures.textureOf({ cycleMs: 14_000, startMs: 0 })).toBe(texture);
    const upload = vi.spyOn(texture.source, 'update');
    textures.setTime(1_000);
    textures.setTime(3_999);
    expect(upload).not.toHaveBeenCalled();
    textures.setTime(4_000);
    expect(upload).toHaveBeenCalledTimes(1);
    textures.destroy();
  });
});

describe('灯杆和楼一起画', () => {
  const terrain = createFlatTerrain();
  const BUILDING_CHUNK = chunkAt(20, 20);

  /** 20,20 起占 2×2 格的一座楼；灯杆立在 (x, y) 时，是不是在楼画完以后才画。 */
  function isDrawnOverBuilding(x: number, y: number): boolean {
    const order: string[] = [];
    const item = {
      id: 1,
      type: 'residential',
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      get status() {
        order.push('building');
        return 'constructing';
      },
    } as unknown as ReadonlyBuildingRenderItem;
    const chunks = new BuildingChunks(terrain);
    const byChunk = new Map([[BUILDING_CHUNK.index, [{ kind: 'building' as const, item }]]]);
    chunks.setIndex({ ...indexBuildings(null), byChunk });
    const prop: StreetProp = { x, y, draw: () => order.push('prop') };
    chunks.setProps({ listProps: (chunk) => (chunk === BUILDING_CHUNK.index ? [prop] : []) });
    chunks.markDirty(BUILDING_CHUNK.index);
    chunks.show([BUILDING_CHUNK]);
    chunks.destroy();
    expect(order.filter((name) => name === 'prop')).toHaveLength(1);
    return order.indexOf('prop') > order.indexOf('building');
  }

  it('楼后面的灯杆先画，被楼挡住；楼前面的后画，挡住楼', () => {
    expect(isDrawnOverBuilding(19, 21)).toBe(false);
    expect(isDrawnOverBuilding(21, 19)).toBe(false);
    expect(isDrawnOverBuilding(22, 20)).toBe(true);
    expect(isDrawnOverBuilding(20, 22)).toBe(true);
  });

  it('没有楼的分块也画灯杆，缩小到烘焙好的整张图时不画', () => {
    const lamps = new SignalLamps();
    lamps.setPlan(planShape(shapeOf('十字'), CENTER));
    const chunks = new BuildingChunks(terrain);
    chunks.setProps(lamps);
    const chunk = chunkAt(...CENTER);
    chunks.markDirty(chunk.index);
    chunks.show([chunk]);
    expect(chunks.stats).toEqual({ active: 1, visible: 1, dirty: 0 });
    chunks.hide();
    expect(chunks.view.visible).toBe(false);
    chunks.destroy();
    lamps.destroy();
  });

  it.each<{ center: Point }>([{ center: [63, 63] }, { center: [64, 64] }, { center: [64, 63] }])(
    '路口 $center 在分块边上，每根灯杆正好归它所在的分块',
    ({ center }) => {
      const lamps = new SignalLamps();
      lamps.setPlan(planSnapshot(snapshotRoads(star([0, 1, 2, 3, 4, 5, 6, 7]), center)));
      const placed = ALL_CHUNKS.flatMap((index) =>
        lamps.listProps(index).map(({ x, y }) => ({ index, x, y })),
      );
      expect(placed).toHaveLength(8);
      for (const { index, x, y } of placed) {
        expect(chunkAt(Math.round(x), Math.round(y)).index).toBe(index);
      }
      lamps.destroy();
    },
  );

  it('只有看得见正面的灯头贴灯的小图', () => {
    const lamps = new SignalLamps();
    lamps.setPlan(planShape(shapeOf('四车道十字'), CENTER));
    const lens = vi.spyOn(Graphics.prototype, 'texture');
    const g = new Graphics();
    for (const prop of ALL_CHUNKS.flatMap((index) => lamps.listProps(index))) prop.draw(g);
    expect(lens).toHaveBeenCalledTimes(4);
    g.destroy();
    lamps.destroy();
  });

  it('地图角上的分块，四周只算地图里的', () => {
    expect(listChunksAround(0)).toEqual([0, 1, 16, 17]);
    expect(listChunksAround(17)).toHaveLength(9);
  });
});
