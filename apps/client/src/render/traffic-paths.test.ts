import { SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import type { WorldBounds } from './map-camera';
import { buildTrafficLanes, type TrafficLinkPath } from './traffic-paths';
import { VehicleFleet } from './vehicle-fleet';

const EVERYWHERE: WorldBounds = { minX: -9_999, maxX: 9_999, minY: -9_999, maxY: 9_999 };

type Point = readonly [x: number, y: number];

/** 一段两个方向都有车的路，画面坐标取格坐标的 20 倍。 */
function createLink(route: readonly Point[]): TrafficLinkPath {
  return {
    tiles: Uint16Array.from(route.map(([x, y]) => tileIndexOf(x, y, SIM_MAP_SIZE))),
    points: route.map(([x, y]) => ({ x: x * 20, y: y * 20 })),
    level: 'smooth',
    forward: 500,
    backward: 500,
    capacity: 1_000,
  };
}

function row(x0: number, x1: number, y: number): Point[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => [x0 + i, y]);
}

function column(x: number, y0: number, y1: number): Point[] {
  return Array.from({ length: y1 - y0 + 1 }, (_, i) => [x, y0 + i]);
}

/** 开一分钟，记下每辆车换车道时从哪条开到哪条。 */
function recordTurns(links: readonly TrafficLinkPath[]): (readonly [string, string])[] {
  const fleet = new VehicleFleet();
  fleet.setNetwork(buildTrafficLanes(links, [], SIM_MAP_SIZE), new Set());
  fleet.setBounds(EVERYWHERE);
  fleet.refill();
  const turns: (readonly [string, string])[] = [];
  for (let elapsed = 0; elapsed < 60_000; elapsed += 50) {
    const before = new Map(fleet.vehicles.map((vehicle) => [vehicle, vehicle.lane.key]));
    fleet.step(50);
    for (const vehicle of fleet.vehicles) {
      const from = before.get(vehicle);
      if (from !== undefined && from !== vehicle.lane.key) turns.push([from, vehicle.lane.key]);
    }
  }
  return turns;
}

describe('车开到一段路的尽头', () => {
  /** 先往东、再往南的弯路：两头走向不同。 */
  const bend = createLink([...row(10, 20, 10), ...column(20, 11, 20)]);

  it('弯路的尽头没有别的路时，车不掉头', () => {
    expect(recordTurns([bend])).toEqual([]);
  });

  it('弯路接着别的路时，车都开进别的路', () => {
    const next = createLink(column(20, 20, 30));
    const [bendOut, bendBack] = buildTrafficLanes([bend], [], SIM_MAP_SIZE);
    const turns = recordTurns([bend, next]);
    expect(turns.length).toBeGreaterThan(0);
    expect(turns).not.toContainEqual([bendOut?.key, bendBack?.key]);
    expect(turns).not.toContainEqual([bendBack?.key, bendOut?.key]);
  });

  it('同样两个路口之间有另一条路时，可以从那条路开回去', () => {
    const detour = createLink([[10, 10], ...column(9, 11, 19), ...row(10, 19, 20), [20, 20]]);
    const detourKeys = new Set(buildTrafficLanes([detour], [], SIM_MAP_SIZE).map(({ key }) => key));
    const turns = recordTurns([bend, detour]);
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.every(([from, to]) => detourKeys.has(from) !== detourKeys.has(to))).toBe(true);
  });
});
