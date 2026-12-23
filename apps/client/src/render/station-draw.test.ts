import { isMetroStationFacility, tileIndexOf } from '@city-link/sim';
import { Graphics } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { createTransportCity, draftMetroLine } from '../gallery/transport-city';
import { createZoneShowcaseTerrain } from '../gallery/zone-showcase';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildBakedBuildingColorLookup, BuildingLayer } from './building-layer';
import { CHUNK_TILES, CHUNKS_PER_AXIS } from './map-camera';
import { drawStation } from './station-draw';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};
const TERRAIN = createZoneShowcaseTerrain();

interface MetroScene {
  readonly snapshot: ReadonlyRoadRenderSnapshot;
  readonly station: ReadonlyFacilityRenderItem;
}

/** 造好一条地铁线，快照里只留一座指定状态的站。 */
function createMetroScene(status: ReadonlyFacilityRenderItem['status']): MetroScene {
  const city = createTransportCity({ metrics: METRICS });
  draftMetroLine(city, [
    [22, 58],
    [38, 58],
  ]);
  city.commitAndFinish();
  const snapshot = city.session.getRenderSnapshot();
  const built = snapshot.facilities.find(isMetroStationFacility);
  if (built?.status !== 'active') throw new Error('地铁站没有建成');
  const station = { ...built, status };
  return { snapshot: { ...snapshot, buildings: [], facilities: [station] }, station };
}

/** 记下画的过程中填过的颜色和透明度。 */
function recordFills(draw: () => void): unknown[] {
  const fillSpy = vi.spyOn(Graphics.prototype, 'fill');
  draw();
  const fills = fillSpy.mock.calls.map(([style]) => style);
  fillSpy.mockRestore();
  return fills;
}

function drawOnMap({ snapshot, station }: MetroScene): unknown[] {
  const layer = new BuildingLayer(TERRAIN);
  layer.setSnapshot(snapshot);
  const cx = Math.floor(station.anchorX / CHUNK_TILES);
  const cy = Math.floor(station.anchorY / CHUNK_TILES);
  const fills = recordFills(() => {
    layer.update([{ cx, cy, index: cy * CHUNKS_PER_AXIS + cx }], 'detailed');
  });
  layer.destroy();
  return fills;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('地图上的地铁站', () => {
  it.each(['active', 'demolishing'] as const)('状态是 %s 时，近处画的站口和预览一样', (status) => {
    const scene = createMetroScene(status);
    const g = new Graphics();
    const previewFills = recordFills(() => {
      drawStation(g, TERRAIN, scene.station);
    });
    g.destroy();
    expect(previewFills.length).toBeGreaterThan(3);
    expect(drawOnMap(scene)).toEqual(previewFills);
  });

  it('远处的预画图上，站占的四格都有颜色，在建时没有', () => {
    const bakedColorsOf = ({ snapshot, station }: MetroScene): number[] => {
      const colorOf = buildBakedBuildingColorLookup(snapshot);
      return [0, 1].flatMap((dy) =>
        [0, 1].map((dx) => colorOf(tileIndexOf(station.anchorX + dx, station.anchorY + dy))),
      );
    };
    expect(bakedColorsOf(createMetroScene('active')).every((color) => color >= 0)).toBe(true);
    expect(bakedColorsOf(createMetroScene('constructing')).every((color) => color < 0)).toBe(true);
  });
});
