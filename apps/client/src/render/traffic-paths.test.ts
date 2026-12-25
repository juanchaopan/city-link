import {
  BALANCE_CONFIG_V1,
  SIM_MAP_SIZE,
  tileIndexOf,
  type TransitUsageView,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import type { ReadonlyTransitLineItem } from '../game/transport-view';
import {
  buildTrafficLanes,
  countBusTrips,
  listBusServices,
  type TrafficLane,
  type TrafficLinkPath,
} from './traffic-paths';

function rowTiles(x0: number, x1: number): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => tileIndexOf(x0 + i, 10, SIM_MAP_SIZE));
}

/** 从左到右的一段路，画面坐标取格坐标的 20 倍。 */
function createLink(forward: number, backward: number): TrafficLinkPath {
  return {
    tiles: Uint16Array.from(rowTiles(10, 20)),
    points: Array.from({ length: 11 }, (_, i) => ({ x: (10 + i) * 20, y: 200 })),
    level: 'smooth',
    forward,
    backward,
    capacity: 1_000,
  };
}

function createLanePair(): readonly [out: TrafficLane, back: TrafficLane] {
  const [out, back] = buildTrafficLanes([createLink(300, 200)]);
  if (!out || !back) throw new Error('应该有两条车道');
  return [out, back];
}

describe('高速和匝道上的车道', () => {
  it('两个方向各一条，名字和两头互相对得上', () => {
    const [out, back] = createLanePair();
    expect(out).toMatchObject({ load: 300, capacity: 500, reverseKey: back.key });
    expect(back).toMatchObject({ load: 200, capacity: 500, reverseKey: out.key });
    expect([out.startTile, out.endTile]).toEqual([back.endTile, back.startTile]);
  });

  it('靠右行驶：画面的 y 朝下，往右开的在下面', () => {
    const [out, back] = createLanePair();
    expect(out.path.points[0]?.y).toBeGreaterThan(200);
    expect(back.path.points[0]?.y).toBeLessThan(200);
  });

  it('没有车的方向不出车道', () => {
    const lanes = buildTrafficLanes([createLink(300, 0)]);
    expect(lanes.map(({ load }) => load)).toEqual([300]);
  });
});

describe('公交车次', () => {
  it('按最挤一段的人数算，只算在整段都走过的路上', () => {
    const { busPassengerCapacity } = BALANCE_CONFIG_V1.traffic.pcuConversion;
    const usage = {
      lines: [{ lineId: 7, peakSectionRiders: busPassengerCapacity * 2 + 1 }],
    } as unknown as TransitUsageView;
    const countTrips = (mode: 'bus' | 'metro', path: readonly number[]): number => {
      const line = { id: 7, mode, path } as unknown as ReadonlyTransitLineItem;
      return countBusTrips(rowTiles(10, 40), listBusServices([line], usage, busPassengerCapacity));
    };
    expect(countTrips('bus', rowTiles(10, 40))).toBe(3);
    expect(countTrips('bus', rowTiles(10, 20))).toBe(0);
    expect(countTrips('metro', rowTiles(10, 40))).toBe(0);
  });
});
