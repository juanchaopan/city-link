import type { TrafficLoadView } from '@city-link/sim';
import { Graphics } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { ParticleAtlas } from './particle-atlas';
import { tileWorldOf } from './path-geometry';
import { createFlatTerrain, type Point, snapshotRoads, star, tileAt } from './road-test-kit';
import { TRAFFIC_LEVEL_COLOR, TrafficOverlay } from './traffic-overlay';

const TERRAIN = createFlatTerrain();
const CENTER: Point = [64, 64];
const CENTER_TILE = tileAt(...CENTER);
const ORIGIN = tileWorldOf(TERRAIN, CENTER_TILE);
const CAPACITY = 1_000;
const JAMMED_LOAD = CAPACITY * 2;

/** 四条进路都畅通、路口拥堵的十字路口。 */
function createSnapshot(isRoundabout: boolean): ReadonlyRoadRenderSnapshot {
  const snapshot = snapshotRoads(star([0, 2, 4, 6]), CENTER, isRoundabout ? [[0, 0]] : []);
  const { transport } = snapshot;
  const loads: TrafficLoadView = {
    ...transport.getTrafficLoads(),
    links: transport.lists.roads.map(({ tiles }) => ({
      tiles: Uint16Array.from(tiles),
      forward: 10,
      backward: 10,
      capacity: CAPACITY,
      congestionBps: 0,
    })),
    intersections: [
      { tile: CENTER_TILE, load: JAMMED_LOAD, capacity: CAPACITY, congestionBps: 20_000 },
    ],
  };
  return { ...snapshot, transport: { ...transport, getTrafficLoads: () => loads } };
}

function layerOf(overlay: TrafficOverlay, label: string): Graphics {
  const found = overlay.view.children.find((child) => child.label === label);
  if (!(found instanceof Graphics)) throw new Error(`没有图层 ${label}`);
  return found;
}

/** 图层里每一笔的颜色。 */
function listColors({ context }: Graphics): number[] {
  return context.instructions.flatMap(({ action, data }) =>
    action === 'stroke' || action === 'fill' ? [(data.style as { color: number }).color] : [],
  );
}

function openOverlay(isRoundabout: boolean): TrafficOverlay {
  const overlay = new TrafficOverlay(TERRAIN, new ParticleAtlas());
  overlay.setSnapshot(createSnapshot(isRoundabout));
  overlay.setLoadsVisible(true);
  return overlay;
}

describe('交通视图里的环岛', () => {
  it('环道整圈是路口负荷的颜色，进路还是自己的颜色', () => {
    const overlay = openOverlay(true);
    const jammed = layerOf(overlay, 'traffic-jammed-loads');
    expect(listColors(jammed)).toEqual([TRAFFIC_LEVEL_COLOR.jammed]);
    const { minX, maxX, minY, maxY } = jammed.getLocalBounds();
    expect((minX + maxX) / 2).toBeCloseTo(ORIGIN.x, 0);
    expect((minY + maxY) / 2).toBeCloseTo(ORIGIN.y, 0);
    expect(maxX - minX).toBeGreaterThan(50);
    expect(jammed.containsPoint(ORIGIN)).toBe(false);
    expect(listColors(layerOf(overlay, 'traffic-calm-loads'))).toEqual([
      TRAFFIC_LEVEL_COLOR.smooth,
    ]);
    overlay.destroy();
  });

  it('红绿灯路口在中间画一个圆点', () => {
    const overlay = openOverlay(false);
    const jammed = layerOf(overlay, 'traffic-jammed-loads');
    const { minX, maxX } = jammed.getLocalBounds();
    expect(maxX - minX).toBeLessThan(20);
    expect(jammed.containsPoint(ORIGIN)).toBe(true);
    overlay.destroy();
  });

  it('路口换成环岛以后，负荷和选中的车流线都绕开绿岛', () => {
    const overlay = openOverlay(false);
    const flow = layerOf(overlay, 'traffic-flow-lines');
    const tiles = Array.from({ length: 9 }, (_, i) => tileAt(60 + i, 64));
    overlay.setFlowLines([{ tiles, trips: 10, tier: 1 }]);
    expect(flow.containsPoint(ORIGIN)).toBe(true);
    overlay.setSnapshot(createSnapshot(true));
    expect(flow.containsPoint(ORIGIN)).toBe(false);
    expect(layerOf(overlay, 'traffic-jammed-loads').getLocalBounds().width).toBeGreaterThan(50);
    overlay.destroy();
  });
});
