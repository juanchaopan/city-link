import { describe, expect, it } from 'vitest';
import type { WorldPoint } from './map-camera';
import { tileWorldOf } from './path-geometry';
import { collectRingCenters, NO_RINGS, tilesToRoadPath, traceRingLap } from './ring-routing';
import { RING_SPEC } from './road-spec';
import { createFlatTerrain, tileAt } from './road-test-kit';

const TERRAIN = createFlatTerrain();
const CENTER = { x: 64, y: 64 };
const CENTER_TILE = tileAt(CENTER.x, CENTER.y);
const RINGS = new Set([CENTER_TILE]);
const ORIGIN = tileWorldOf(TERRAIN, CENTER_TILE);
/** 从东开始顺时针的八条进路。 */
const ARMS = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
] as const;
const DIRECTIONS = ARMS.map((_, direction) => direction);
const PAIRS = DIRECTIONS.flatMap((from) => DIRECTIONS.map((to) => [from, to] as const));

/** 世界坐标换回以环岛中心为原点的格子坐标。 */
function toPlane({ x, y }: WorldPoint): WorldPoint {
  const across = (x - ORIGIN.x) / 16;
  const down = (y - ORIGIN.y) / 8;
  return { x: (across + down) / 2, y: (down - across) / 2 };
}

function armTiles(direction: number): number[] {
  const [dx, dy] = ARMS[direction] ?? [0, 0];
  return [4, 3, 2, 1].map((step) => tileAt(CENTER.x + dx * step, CENTER.y + dy * step));
}

function traceTrip(from: number, to: number): WorldPoint[] {
  const tiles = [...armTiles(from), CENTER_TILE, ...armTiles(to).reverse()];
  return tilesToRoadPath(TERRAIN, tiles, () => 0, RINGS).map(toPlane);
}

/** 折线离中心最近多远；线段中间也算，不只看拐点。 */
function closestToCenter(points: readonly WorldPoint[]): number {
  let closest = Infinity;
  points.slice(1).forEach((end, i) => {
    const start = points[i] ?? end;
    for (let step = 0; step <= 20; step += 1) {
      const t = step / 20;
      const x = start.x + (end.x - start.x) * t;
      const y = start.y + (end.y - start.y) * t;
      closest = Math.min(closest, Math.hypot(x, y));
    }
  });
  return closest;
}

/** 绕着中心一共转了多少度；格子的 y 朝下，逆时针是负的。 */
function turnedDegrees(points: readonly WorldPoint[]): number {
  let turned = 0;
  points.slice(1).forEach((end, i) => {
    const start = points[i] ?? end;
    const cross = start.x * end.y - start.y * end.x;
    turned += Math.atan2(cross, start.x * end.x + start.y * end.y);
  });
  return (turned * 180) / Math.PI;
}

describe('沿路的线经过环岛', () => {
  it.each(PAIRS)('从第 %i 条进路到第 %i 条：不穿绿岛，逆时针绕到出口', (from, to) => {
    const points = traceTrip(from, to);
    expect(closestToCenter(points)).toBeGreaterThan(RING_SPEC.islandRadius);
    const steps = (from - to + 8) % 8 || 8;
    expect(turnedDegrees(points)).toBeCloseTo(steps * -45, 4);
  });

  it('线的一头在路口上时，停在环道边上', () => {
    const points = tilesToRoadPath(TERRAIN, [...armTiles(4), CENTER_TILE], () => 0, RINGS);
    const last = toPlane(points.at(-1) ?? ORIGIN);
    expect(last.x).toBeCloseTo(-RING_SPEC.laneRadius, 5);
    expect(last.y).toBeCloseTo(0, 5);
  });

  it('红绿灯路口照常从中心直着过', () => {
    const tiles = [...armTiles(0), CENTER_TILE, ...armTiles(4).reverse()];
    const points = tilesToRoadPath(TERRAIN, tiles, () => 0, NO_RINGS);
    expect(points).toEqual(tiles.map((tile) => tileWorldOf(TERRAIN, tile)));
  });

  it('环道的一整圈首尾相接，处处在车道中间', () => {
    const lap = traceRingLap(TERRAIN, CENTER_TILE).map(toPlane);
    for (const { x, y } of lap) expect(Math.hypot(x, y)).toBeCloseTo(RING_SPEC.laneRadius, 5);
    expect(Math.abs(turnedDegrees(lap))).toBeCloseTo(360, 4);
  });

  it('只有环岛算环道', () => {
    const at = { x: 0, y: 0, mergedTiles: [] };
    const rings = collectRingCenters([
      { ...at, tileIndex: 5, kind: 'roundabout' },
      { ...at, tileIndex: 6, kind: 'signal' },
    ] as unknown as Parameters<typeof collectRingCenters>[0]);
    expect([...rings]).toEqual([5]);
  });
});
