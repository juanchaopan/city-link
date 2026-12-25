import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { ExternalTrip } from './traffic-inputs';
import {
  addBuilding,
  addCommute,
  loadAt,
  runTraffic,
  runTrafficDay,
  ZONED_CONFIG,
} from './traffic-test-kit';
import { getTrafficLoadView } from './traffic-views';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point } from './transit-test-kit';

/** 从第几栋住宅去第几个公司上班，多少人。 */
type Commute = readonly [home: number, work: number, count: number];

interface TownPlan {
  readonly homes?: readonly Point[];
  readonly works?: readonly Point[];
  readonly commutes?: readonly Commute[];
  readonly externalTrips?: readonly ExternalTrip[];
}

/** 一条横穿三个大区的路，挂着十条竖路；没有环，任意两处之间只有一条路可走。 */
function createTreeTown({ homes = [], works = [], commutes = [] }: TownPlan): CitySimState {
  const city = createTransitTestCity();
  const { state } = city;
  layRoad(city, [
    [4, 20],
    [90, 20],
  ]);
  for (const x of [9, 14, 20, 26, 38, 46, 54, 60, 72, 80]) {
    layRoad(city, [
      [x, 20],
      [x, 28],
    ]);
  }
  const homeIds = homes.map((at) => addBuilding(state, { at, people: 1_000 }));
  const workIds = works.map((at) => addBuilding(state, { at, type: 'industrial', people: 1_000 }));
  for (const [home, work, count] of commutes) {
    addCommute(state, homeIds[home] ?? 0, workIds[work] ?? 0, count);
  }
  return state;
}

function runTown(plan: TownPlan, config: BalanceConfig): CitySimState {
  const state = createTreeTown(plan);
  runTrafficDay(state, 0, plan.externalTrips, config);
  return state;
}

/** 每段路两个方向的负荷。 */
const linkLoads = (state: CitySimState): readonly (readonly [number, number])[] =>
  getTrafficLoadView(state, BALANCE_CONFIG_V1).links.map(({ forward, backward }) => [
    forward,
    backward,
  ]);

const MIXED_TOWN: TownPlan = {
  homes: [
    [6, 21],
    [23, 21],
    [27, 26],
  ],
  works: [
    [42, 21],
    [57, 21],
    [73, 26],
  ],
  commutes: [
    [0, 0, 50],
    [0, 2, 31],
    [1, 1, 40],
    [2, 0, 17],
    [2, 2, 60],
  ],
};

describe('小城逐户找路', () => {
  it('每段路的负荷就是经过它的来回车次', () => {
    const state = runTown(MIXED_TOWN, BALANCE_CONFIG_V1);
    const roundTripsAt = (point: Point): number => loadAt(state, point) / 2;
    expect(roundTripsAt([12, 20])).toBe(50 + 31);
    expect(roundTripsAt([17, 20])).toBe(50 + 31);
    expect(roundTripsAt([24, 20])).toBe(50 + 31 + 40);
    expect(roundTripsAt([26, 23])).toBe(17 + 60);
    expect(roundTripsAt([32, 20])).toBe(50 + 31 + 40 + 17 + 60);
    expect(roundTripsAt([50, 20])).toBe(31 + 40 + 60);
    expect(roundTripsAt([66, 20])).toBe(31 + 60);
    expect(roundTripsAt([76, 20])).toBe(0);
  });
});

describe('起点数目的界线', () => {
  const LIMIT = BALANCE_CONFIG_V1.traffic.doorToDoorMaxOrigins;
  const HOMES_PER_SIDE = 128;

  /** 连着路、有人住的住宅共 `homes` 栋，另有一栋没人住的和一栋不挨着路的。 */
  function isDoorToDoor(homes: number, externalTrips: readonly ExternalTrip[] = []): boolean {
    const city = createTransitTestCity();
    const { state } = city;
    const sides = [19, 21, 29, 31, 39, 41];
    for (const y of [20, 30, 40]) {
      layRoad(city, [
        [4, y],
        [140, y],
      ]);
    }
    for (let i = 0; i < homes; i++) {
      const y = sides[Math.trunc(i / HOMES_PER_SIDE)] ?? 0;
      addBuilding(state, { at: [4 + (i % HOMES_PER_SIDE), y], people: 4 });
    }
    addBuilding(state, { at: [138, 21] });
    addBuilding(state, { at: [100, 100], people: 4 });
    runTraffic(state, 0, externalTrips);
    if (!state.traffic.day) throw new Error('当天的分配没有开始');
    return state.traffic.day.isDoorToDoor;
  }

  it('512 栋逐户找路，513 栋按大区汇总；没人住的和不挨着路的不算', () => {
    expect(LIMIT).toBe(512);
    expect(isDoorToDoor(LIMIT)).toBe(true);
    expect(isDoorToDoor(LIMIT + 1)).toBe(false);
  });

  it('外来车的起点也算，同一格出发的只算一个', () => {
    const trips = [20, 30].map((y) => ({
      fromTile: tileIndexOf(4, 20),
      toTile: tileIndexOf(140, y),
      trips: 10,
    }));
    expect(isDoorToDoor(LIMIT - 1, trips)).toBe(true);
    expect(isDoorToDoor(LIMIT, trips)).toBe(false);
  });
});

describe('按大区汇总时抵消来回走的部分', () => {
  const cases: readonly (TownPlan & { readonly name: string })[] = [
    { name: '门口都在代表节点外侧', homes: [[6, 21]], works: [[57, 21]], commutes: [[0, 0, 50]] },
    { name: '门口都在代表节点之间', homes: [[23, 21]], works: [[42, 21]], commutes: [[0, 0, 50]] },
    { name: '门口在岔路上', homes: [[27, 26]], works: [[39, 26]], commutes: [[0, 0, 50]] },
    {
      name: '只有单程的外来车',
      externalTrips: [{ fromTile: tileIndexOf(23, 20), toTile: tileIndexOf(42, 20), trips: 50 }],
    },
  ];

  it.each(cases)('$name：每段路的负荷和逐户找路一样', (plan) => {
    const zoned = runTown(plan, ZONED_CONFIG);
    expect(zoned.traffic.published.routedTrips).toBeGreaterThan(0);
    expect(linkLoads(zoned)).toEqual(linkLoads(runTown(plan, BALANCE_CONFIG_V1)));
  });

  it('门口分布在两侧时按比例估计，和逐户找路最多差一成，两个方向仍相等', () => {
    const exact = linkLoads(runTown(MIXED_TOWN, BALANCE_CONFIG_V1));
    const zoned = linkLoads(runTown(MIXED_TOWN, ZONED_CONFIG));
    expect(zoned).toHaveLength(exact.length);
    zoned.forEach(([forward, backward], i) => {
      const expected = exact[i]?.[0] ?? 0;
      expect(backward).toBe(forward);
      expect(Math.abs(forward - expected)).toBeLessThanOrEqual(expected / 10);
    });
  });

  it('住处和公司在同一段路上、分属两个大区时直接开过去', () => {
    const city = createTransitTestCity();
    const { state } = city;
    layRoad(city, [
      [10, 20],
      [50, 20],
    ]);
    const home = addBuilding(state, { at: [30, 21], people: 20 });
    const work = addBuilding(state, { at: [34, 21], type: 'industrial', people: 6 });
    addCommute(state, home, work, 6);
    runTrafficDay(state, 0, [], ZONED_CONFIG);
    expect(loadAt(state, [32, 20])).toBe(12);
    expect(state.traffic.published.routedTrips).toBe(12);
    // 门口之间 4 格，每格 0.8 分钟
    expect(state.jobAssignments[0]?.commuteMinutes).toBe(3);
  });
});
