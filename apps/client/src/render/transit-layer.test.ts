import { Graphics } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { ReadonlyTransitLineItem } from '../game/transport-view';
import { tileWorldOf } from './path-geometry';
import { createFlatTerrain, type Point, snapshotRoads, star, tileAt } from './road-test-kit';
import { TransitLayer } from './transit-layer';

const TERRAIN = createFlatTerrain();
const CENTER: Point = [64, 64];
const ORIGIN = tileWorldOf(TERRAIN, tileAt(...CENTER));

/** 一条公交线从西到东直着过路口。 */
const PATH = Array.from({ length: 9 }, (_, i) => tileAt(60 + i, 64));
const LINE: ReadonlyTransitLineItem = {
  id: 7,
  mode: 'bus',
  number: 1,
  colorIndex: 0,
  suspended: false,
  status: 'active',
  loop: false,
  stops: [PATH[0] ?? 0, PATH.at(-1) ?? 0],
  path: PATH,
};

function createSnapshot(isRoundabout: boolean): ReadonlyRoadRenderSnapshot {
  const snapshot = snapshotRoads(star([0, 2, 4, 6]), CENTER, isRoundabout ? [[0, 0]] : []);
  const { transport } = snapshot;
  return {
    ...snapshot,
    transport: { ...transport, lists: { ...transport.lists, transitLines: [LINE] } },
  };
}

function coversIsland({ surfaceView }: TransitLayer): boolean {
  return surfaceView.children.some(
    (child) => child instanceof Graphics && child.containsPoint(ORIGIN),
  );
}

describe('公交线经过环岛', () => {
  const show: readonly (readonly [string, (layer: TransitLayer) => void])[] = [
    [
      '公交视图里',
      (layer) => {
        layer.setBusLineDisplay('routes');
      },
    ],
    [
      '选中这条线时',
      (layer) => {
        layer.setSelectedLine(LINE.id);
      },
    ],
  ];

  it.each(show)('%s：红绿灯直着过，换成环岛后绕开绿岛', (_, open) => {
    const layer = new TransitLayer(TERRAIN, () => undefined);
    layer.setSnapshot(createSnapshot(false));
    open(layer);
    expect(coversIsland(layer)).toBe(true);
    layer.setSnapshot(createSnapshot(true));
    expect(coversIsland(layer)).toBe(false);
    layer.destroy();
  });
});
