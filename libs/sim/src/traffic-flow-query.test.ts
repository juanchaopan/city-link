import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { MAX_FLOW_LINES, TrafficFlowQuery } from './traffic-flow-query';
import type { TrafficFlowLine, TrafficFlowTarget } from './traffic-flow-query';
import { addBuilding, addCommute, createCorridorCity, runTrafficDay } from './traffic-test-kit';
import { getFlowTier } from './traffic-views';
import { createTransitTestCity, layRoad } from './transit-test-kit';

function findFlows(
  state: CitySimState,
  target: TrafficFlowTarget,
  hasTime: () => boolean = () => true,
): readonly TrafficFlowLine[] {
  const query = new TrafficFlowQuery(state, target, BALANCE_CONFIG_V1);
  while (!query.run(hasTime));
  return query.getLines();
}

const roadAt = (x: number, y: number): TrafficFlowTarget => ({
  kind: 'road',
  tile: tileIndexOf(x, y),
});

describe('车流去向', () => {
  it('选中公司时画出从公司到住宅的一条线，沿路连续', () => {
    const { state, homeId, workId } = createCorridorCity(30);
    runTrafficDay(state);
    const [line, ...others] = findFlows(state, { kind: 'object', objectId: workId });
    expect(others).toEqual([]);
    expect(line?.trips).toBe(60);
    expect(line?.tiles).toEqual(Array.from({ length: 48 }, (_, i) => tileIndexOf(55 - i, 20)));
    const [back] = findFlows(state, { kind: 'object', objectId: homeId });
    expect(back?.tiles).toEqual(line?.tiles.toReversed());
  });

  it('选中路段或路口时只画经过它的车', () => {
    const { state } = createCorridorCity(30);
    runTrafficDay(state);
    const middle = findFlows(state, roadAt(30, 20));
    expect(middle.map(({ trips }) => trips)).toEqual([60]);
    expect(middle[0]?.tiles).toContain(tileIndexOf(30, 20));
    // 路口 (14, 20) 上有到门口的一段和去另一个大区的一段，竖路上没有车
    const crossing = findFlows(state, roadAt(14, 20));
    expect(crossing.length).toBeGreaterThan(0);
    expect(crossing.every(({ tiles }) => tiles.includes(tileIndexOf(14, 20)))).toBe(true);
    expect(findFlows(state, roadAt(14, 26))).toEqual([]);
  });

  it('分很多次做和一次做完相同，还没开始分配时没有线', () => {
    const { state } = createCorridorCity(30);
    expect(findFlows(state, roadAt(30, 20))).toEqual([]);
    runTrafficDay(state);
    const whole = findFlows(state, roadAt(30, 20));
    expect(findFlows(state, roadAt(30, 20), () => false)).toEqual(whole);
  });

  it('最多画 64 条，留下最粗的，并和最粗的一条比出三档', () => {
    const city = createTransitTestCity();
    const { state } = city;
    layRoad(city, [
      [2, 20],
      [170, 20],
    ]);
    const work = addBuilding(state, { at: [168, 21], type: 'industrial', people: 5_000 });
    const homeCount = MAX_FLOW_LINES + 10;
    for (let i = 0; i < homeCount; i++) {
      const x = 4 + i * 2;
      layRoad(city, [
        [x, 20],
        [x, 24],
      ]);
      const home = addBuilding(state, { at: [x + 1, 24], people: 200 });
      addCommute(state, home, work, i + 1);
    }
    runTrafficDay(state);
    const lines = findFlows(state, { kind: 'object', objectId: work });
    expect(lines.map(({ trips }) => trips)).toEqual(
      Array.from({ length: MAX_FLOW_LINES }, (_, i) => (homeCount - i) * 2),
    );
    expect(new Set(lines.map(({ tier }) => tier))).toEqual(new Set([0, 1, 2]));
  });

  it('粗细按三分之一和三分之二分档', () => {
    expect([33, 34, 66, 67, 100].map((value) => getFlowTier(value, 100))).toEqual([0, 1, 1, 2, 2]);
  });
});
