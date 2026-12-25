import { listTransitLines } from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createTransportCity,
  draftBusLine,
  draftMetroLine,
  MAIN_ROAD_Y,
  runTraffic,
  type TransportCity,
} from '../gallery/transport-city';
import { createZoneShowcaseTerrain } from '../gallery/zone-showcase';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { MapCamera, tileToWorld } from './map-camera';
import { planSnapshot } from './road-test-kit';
import { TransitLayer } from './transit-layer';
import { TransportLayers } from './transport-layers';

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

function createCityWithLines(): TransportCity {
  const city = createTransportCity({ metrics: METRICS });
  draftBusLine(city, [
    [20, 54],
    [38, 54],
  ]);
  city.commitAndFinish();
  for (const y of [58, 64]) {
    draftMetroLine(city, [
      [22, y],
      [38, y],
    ]);
    city.commitAndFinish();
  }
  return city;
}

function lineIdsOf(city: TransportCity, mode: 'bus' | 'metro'): number[] {
  return listTransitLines(city.state)
    .filter((line) => line.mode === mode)
    .map(({ id }) => id);
}

function createLayers(city: TransportCity): TransportLayers {
  const layers = new TransportLayers(TERRAIN, new Container());
  const snapshot = city.session.getRenderSnapshot();
  layers.setSnapshot(snapshot, planSnapshot(snapshot, TERRAIN));
  return layers;
}

/** 对着主干道的街道档镜头。 */
function createStreetCamera(): MapCamera {
  const camera = new MapCamera({ width: METRICS.width, height: METRICS.height });
  const center = tileToWorld(30, MAIN_ROAD_Y);
  camera.setInstant(center.x, center.y, 1);
  return camera;
}

describe('选中一条线', () => {
  it('地铁线被选中时露出地下，取消或换成公交线时盖回去', () => {
    const city = createCityWithLines();
    const layers = createLayers(city);
    layers.setFrozenTime(0);
    const [busId] = lineIdsOf(city, 'bus');
    const [metroId] = lineIdsOf(city, 'metro');
    expect(layers.groundCover.visible).toBe(false);
    layers.transit.setSelectedLine(metroId ?? null);
    expect(layers.groundCover.visible).toBe(true);
    layers.transit.setSelectedLine(busId ?? null);
    expect(layers.groundCover.visible).toBe(false);
    layers.destroy();
  });

  it('镜头不动时，选中地铁线路上的车立刻隐藏，取消选中立刻出现', () => {
    const city = createCityWithLines();
    runTraffic(city);
    const [metroId] = lineIdsOf(city, 'metro');
    const layers = createLayers(city);
    layers.updateView(createStreetCamera());
    expect(layers.getStats().vehicleCount).toBeGreaterThan(0);
    expect(layers.vehicles.view.visible).toBe(true);
    layers.transit.setSelectedLine(metroId ?? null);
    expect(layers.getStats().vehicleCount).toBe(0);
    expect(layers.vehicles.view.visible).toBe(false);
    layers.transit.setSelectedLine(null);
    expect(layers.getStats().vehicleCount).toBeGreaterThan(0);
    expect(layers.vehicles.view.visible).toBe(true);
    layers.destroy();
  });

  it('其他线画淡，取消选中后恢复', () => {
    const city = createCityWithLines();
    const layer = new TransitLayer(TERRAIN, () => undefined);
    layer.setSnapshot(city.session.getRenderSnapshot());
    const strokeSpy = vi.spyOn(Graphics.prototype, 'stroke');
    const redrawWith = (lineId: number | null): Set<number> => {
      strokeSpy.mockClear();
      layer.setSelectedLine(lineId);
      const alphas = strokeSpy.mock.calls.map(([style]) =>
        typeof style === 'object' && 'alpha' in style ? (style.alpha ?? 1) : 1,
      );
      return new Set(alphas);
    };
    const [metroId] = lineIdsOf(city, 'metro');
    expect(Math.min(...redrawWith(metroId ?? null))).toBeLessThan(0.5);
    expect(Math.min(...redrawWith(null))).toBeGreaterThan(0.5);
    strokeSpy.mockRestore();
  });
});
