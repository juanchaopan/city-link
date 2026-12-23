import { listTransitLines } from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createTransportCity,
  draftBusLine,
  draftMetroLine,
  type TransportCity,
} from '../gallery/transport-city';
import { createZoneShowcaseTerrain } from '../gallery/zone-showcase';
import type { UiLayoutMetrics } from '../ui/screens/types';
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

describe('选中一条线', () => {
  it('地铁线被选中时露出地下，取消或换成公交线时盖回去', () => {
    const city = createCityWithLines();
    const layers = new TransportLayers(TERRAIN, new Container());
    layers.setFrozenTime(0);
    layers.setSnapshot(city.session.getRenderSnapshot());
    const [busId] = lineIdsOf(city, 'bus');
    const [metroId] = lineIdsOf(city, 'metro');
    expect(layers.groundCover.visible).toBe(false);
    layers.transit.setSelectedLine(metroId ?? null);
    expect(layers.groundCover.visible).toBe(true);
    layers.transit.setSelectedLine(busId ?? null);
    expect(layers.groundCover.visible).toBe(false);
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
