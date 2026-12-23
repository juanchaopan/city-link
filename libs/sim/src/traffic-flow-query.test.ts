import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { MAX_FLOW_LINES, TrafficFlowQuery } from './traffic-flow-query';
import type { TrafficFlowLine } from './traffic-flow-query';
import type { ExternalTrip } from './traffic-inputs';
import type { TrafficFlowTarget } from './traffic-road-selection';
import {
  addBuilding,
  addCommute,
  createCorridorCity,
  loadAt,
  runTrafficDay,
  ZONED_CONFIG,
} from './traffic-test-kit';
import { getFlowTier } from './traffic-views';
import { createTransitTestCity, layRoad } from './transit-test-kit';

const roadAt = (x: number, y: number): TrafficFlowTarget => ({
  kind: 'road',
  tile: tileIndexOf(x, y),
});

const totalTrips = (lines: readonly TrafficFlowLine[]): number =>
  lines.reduce((sum, { trips }) => sum + trips, 0);

describe.each([
  { mode: '逐户找路', config: BALANCE_CONFIG_V1 },
  { mode: '按大区汇总', config: ZONED_CONFIG },
])('车流去向（$mode）', ({ config }) => {
  function findFlows(
    state: CitySimState,
    target: TrafficFlowTarget,
    externalTrips: readonly ExternalTrip[] = [],
    hasTime: () => boolean = () => true,
  ): readonly TrafficFlowLine[] {
    const query = new TrafficFlowQuery(state, target, config, externalTrips);
    while (!query.run(hasTime));
    return query.getLines();
  }

  it('选中公司时画出从公司到住宅的一条线，沿路连续', () => {
    const { state, homeId, workId } = createCorridorCity(30);
    runTrafficDay(state, 0, [], config);
    const [line, ...others] = findFlows(state, { kind: 'object', objectId: workId });
    expect(others).toEqual([]);
    expect(line?.trips).toBe(60);
    expect(line?.tiles).toEqual(Array.from({ length: 48 }, (_, i) => tileIndexOf(55 - i, 20)));
    const [back] = findFlows(state, { kind: 'object', objectId: homeId });
    expect(back?.tiles).toEqual(line?.tiles.toReversed());
  });

  it('选中路段或路口时只画经过它的车', () => {
    const { state } = createCorridorCity(30);
    runTrafficDay(state, 0, [], config);
    const middle = findFlows(state, roadAt(30, 20));
    expect(middle.map(({ trips }) => trips)).toEqual([60]);
    expect(middle[0]?.tiles).toContain(tileIndexOf(30, 20));
    const crossing = findFlows(state, roadAt(14, 20));
    expect(crossing.length).toBeGreaterThan(0);
    expect(crossing.every(({ tiles }) => tiles.includes(tileIndexOf(14, 20)))).toBe(true);
    expect(findFlows(state, roadAt(14, 26))).toEqual([]);
  });

  it('经过一段路的各条线加起来等于这段路的负荷，外来车也在内', () => {
    const { state, homeId } = createCorridorCity(30);
    // 和另一个公司一样在路口外侧，按大区汇总时干道中间的负荷也准确
    const otherWork = addBuilding(state, { at: [50, 21], type: 'industrial', people: 9 });
    addCommute(state, homeId, otherWork, 9);
    const externalTrips = [
      { fromTile: tileIndexOf(4, 20), toTile: tileIndexOf(60, 20), trips: 71 },
    ];
    runTrafficDay(state, 0, externalTrips, config);
    const load = loadAt(state, [30, 20]);
    expect(load).toBe(30 * 2 + 9 * 2 + 71);
    expect(totalTrips(findFlows(state, roadAt(30, 20), externalTrips))).toBe(load);
  });

  it('分很多次做和一次做完相同，还没开始分配时没有线', () => {
    const { state } = createCorridorCity(30);
    expect(findFlows(state, roadAt(30, 20))).toEqual([]);
    runTrafficDay(state, 0, [], config);
    const whole = findFlows(state, roadAt(30, 20));
    expect(whole).not.toEqual([]);
    expect(findFlows(state, roadAt(30, 20), [], () => false)).toEqual(whole);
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
    runTrafficDay(state, 0, [], config);
    const lines = findFlows(state, { kind: 'object', objectId: work });
    expect(lines.map(({ trips }) => trips)).toEqual(
      Array.from({ length: MAX_FLOW_LINES }, (_, i) => (homeCount - i) * 2),
    );
    expect(new Set(lines.map(({ tier }) => tier))).toEqual(new Set([0, 1, 2]));
  });
});

describe('车流粗细', () => {
  it('按三分之一和三分之二分档', () => {
    expect([33, 34, 66, 67, 100].map((value) => getFlowTier(value, 100))).toEqual([0, 1, 1, 2, 2]);
  });
});
