import { describe, expect, it } from 'vitest';
import { ensureEnvDynamicFresh } from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { allocateObjectId, removeBuilding, removeRoadSegment, upsertFacility } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { ensureTrafficExhaustFresh } from './traffic-exhaust';
import {
  addBuilding,
  addCommute,
  congestionAt,
  createCorridorCity,
  loadAt,
  runTraffic,
  runTrafficDay,
  ZONED_CONFIG,
} from './traffic-test-kit';
import { getTrafficLoadView } from './traffic-views';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const MODES = [
  { mode: '逐户找路', config: BALANCE_CONFIG_V1 },
  { mode: '按大区汇总', config: ZONED_CONFIG },
];

/** 摆一座占 1 格、已经在用的奖励建筑。 */
function addReward(state: CitySimState, subtype: string, [anchorX, anchorY]: Point): void {
  upsertFacility(state, {
    id: allocateObjectId(state),
    kind: 'reward_building',
    subtype,
    level: 1,
    anchorX,
    anchorY,
    width: 1,
    depth: 1,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

/** 一座只有几条路、一栋住宅和一个公司的城，6 个人上班。 */
function createSmallCity(
  roads: readonly (readonly Point[])[],
  homeAt: Point,
  workAt: Point,
): CitySimState {
  const city = createTransitTestCity();
  for (const points of roads) layRoad(city, points);
  const home = addBuilding(city.state, { at: homeAt, people: 20 });
  const work = addBuilding(city.state, { at: workAt, type: 'industrial', people: 6 });
  addCommute(city.state, home, work, 6);
  return city.state;
}

function publishedTrips(state: CitySimState): readonly [routed: number, unrouted: number] {
  const { routedTrips, unroutedTrips } = state.traffic.published;
  return [routedTrips, unroutedTrips];
}

const placedAt = (state: CitySimState, point: Point): number =>
  loadAt(state, point, state.traffic.day?.placed);

describe('跨区车流', () => {
  it('每轮放三分之一，余数放最后一轮，第二天第 0 小时才发布', () => {
    const { state } = createCorridorCity(50);
    const placed = [7, 15, 23].map((hour) => {
      runTraffic(state, hour, [], ZONED_CONFIG);
      return placedAt(state, [30, 20]);
    });
    // 每天来回 100 个车次，两个方向各 50：每轮每个方向 16、16、18
    expect(placed).toEqual([32, 64, 100]);
    expect(loadAt(state, [30, 20])).toBe(0);

    runTraffic(state, 24, [], ZONED_CONFIG);
    expect(loadAt(state, [30, 20])).toBe(100);
    // 门口到代表节点的一段也有这些车
    expect(loadAt(state, [10, 20])).toBe(100);
    expect(publishedTrips(state)).toEqual([100, 0]);
  });

  it('修一条替代路线后，原路段的负荷下降，两条路加起来仍是全部的车', () => {
    const city = createCorridorCity(1_000);
    const { state } = city;
    runTrafficDay(state, 0, [], ZONED_CONFIG);
    runTrafficDay(state, 1, [], ZONED_CONFIG);
    const before = loadAt(state, [30, 20]);
    expect(before).toBe(2_000);

    layRoad(city, [
      [14, 24],
      [46, 24],
    ]);
    runTrafficDay(state, 2, [], ZONED_CONFIG);
    runTrafficDay(state, 3, [], ZONED_CONFIG);
    const after = loadAt(state, [30, 20]);
    expect(after).toBeLessThan(before);
    expect(loadAt(state, [30, 24])).toBe(before - after);
  });

  it('当天中途拆掉的公司，剩下的车次不再分配', () => {
    const { state, workId } = createCorridorCity(30);
    runTraffic(state, 7, [], ZONED_CONFIG);
    removeBuilding(state, workId);
    runTraffic(state, 23, [], ZONED_CONFIG);
    expect(placedAt(state, [30, 20])).toBe(20);
  });
});

describe('区内车流', () => {
  it('住处和公司的门口在同一段路上时，那段路有负荷', () => {
    const road: readonly Point[] = [
      [5, 10],
      [25, 10],
    ];
    const state = createSmallCity([road], [10, 11], [11, 11]);
    runTrafficDay(state);
    expect(loadAt(state, [10, 10])).toBe(12);
    expect(publishedTrips(state)).toEqual([12, 0]);
  });

  it('同一大区里不同的路段，只有经过的路段有负荷', () => {
    const across: readonly Point[] = [
      [5, 10],
      [28, 10],
    ];
    const down: readonly Point[] = [
      [15, 10],
      [15, 28],
    ];
    const state = createSmallCity([across, down], [8, 11], [16, 20]);
    runTrafficDay(state);
    expect(loadAt(state, [10, 10])).toBe(12);
    expect(loadAt(state, [15, 20])).toBe(12);
    expect(loadAt(state, [22, 10])).toBe(0);
  });

  it('本区里走不通时从别的大区绕过去', () => {
    const detour: readonly Point[] = [
      [20, 10],
      [40, 10],
      [40, 20],
      [20, 20],
    ];
    const state = createSmallCity([detour], [22, 11], [22, 19]);
    runTrafficDay(state);
    expect(loadAt(state, [40, 15])).toBe(12);
    expect(publishedTrips(state)).toEqual([12, 0]);
  });

  it('住宅和公司都有路但互不相通时，计入没有路可走的车次', () => {
    const west: readonly Point[] = [
      [5, 10],
      [12, 10],
    ];
    const east: readonly Point[] = [
      [15, 10],
      [25, 10],
    ];
    const state = createSmallCity([west, east], [8, 11], [20, 11]);
    runTrafficDay(state);
    expect(publishedTrips(state)).toEqual([0, 12]);
  });
});

describe.each(MODES)('车从哪来（$mode）', ({ config }) => {
  it('上下班、购物、奖励建筑和外来车加起来，等于放上路网和没有路可走的车次', () => {
    const city = createCorridorCity(30);
    const { state } = city;
    const homes = [20, 24].map((x) => addBuilding(state, { at: [x, 21], people: 33 }));
    addBuilding(state, { at: [25, 19], type: 'commercial', category: 'retail', people: 7 });
    addBuilding(state, { at: [50, 19], type: 'commercial', category: 'retail', people: 12 });
    addReward(state, 'university', [52, 21]);
    // 和其他地方都不通的一小段路
    layRoad(city, [
      [100, 100],
      [110, 100],
    ]);
    const island = addBuilding(state, { at: [102, 101], type: 'industrial', people: 5 });
    addCommute(state, homes[0] ?? 0, island, 5);
    const fromTile = tileIndexOf(4, 20);
    const externalTrips = [
      { fromTile, toTile: tileIndexOf(60, 20), trips: 71 },
      { fromTile, toTile: tileIndexOf(12, 20), trips: 13 },
      { fromTile, toTile: tileIndexOf(110, 100), trips: 9 },
    ];
    runTrafficDay(state, 0, externalTrips, config);

    // 一星住户每人每天 0.4 个购物车次：60 人 24 个，两栋 33 人各四舍五入成 14 个
    const shopping = 24 + 14 * 2;
    const [routed, unrouted] = publishedTrips(state);
    expect(unrouted).toBe(5 * 2 + 9);
    expect(routed + unrouted).toBe(30 * 2 + 5 * 2 + shopping + 1_200 + 71 + 13 + 9);
  });

  it('外来车只算单程', () => {
    const { state } = createCorridorCity(0);
    const trip = { fromTile: tileIndexOf(4, 20), toTile: tileIndexOf(60, 20), trips: 71 };
    runTrafficDay(state, 0, [trip], config);
    const link = getTrafficLoadView(state, config).links.find(({ tiles }) =>
      tiles.includes(tileIndexOf(30, 20)),
    );
    expect([link?.forward, link?.backward].sort()).toEqual([0, 71]);
  });

  it('通勤时间按发布的路程更新，堵车时更长', () => {
    const minutesFor = (commuters: number): number => {
      const { state } = createCorridorCity(commuters);
      // 逐户找路时，第二天才按第一天发布的负荷算时间
      runTrafficDay(state, 0, [], config);
      runTrafficDay(state, 1, [], config);
      return state.jobAssignments[0]?.commuteMinutes ?? 0;
    };
    const quiet = minutesFor(10);
    // 47 格双车道每格 0.8 分钟，两个路口各 1.5 分钟
    expect(quiet).toBe(40);
    expect(minutesFor(1_500)).toBeGreaterThan(quiet);
  });
});

describe('拥堵', () => {
  it('堵车的路段给周围加尾气，不堵时没有', () => {
    const exhaustFor = (commuters: number): number => {
      const { state, terrain } = createCorridorCity(commuters);
      runTrafficDay(state);
      ensureTrafficExhaustFresh(state, BALANCE_CONFIG_V1);
      ensureEnvDynamicFresh(state, terrain, BALANCE_CONFIG_V1);
      return state.envExhaustGrid.reduce((sum, value) => sum + value, 0);
    };
    expect(exhaustFor(0)).toBe(0);
    expect(exhaustFor(1_500)).not.toBe(0);
  });

  it('交通指挥中心让路口容量乘 1.15，路段容量不变', () => {
    const { state } = createCorridorCity(600);
    runTrafficDay(state);
    const before = getTrafficLoadView(state, BALANCE_CONFIG_V1);
    addReward(state, 'traffic_hq', [18, 21]);
    const after = getTrafficLoadView(state, BALANCE_CONFIG_V1);
    expect(before.intersections.map(({ capacity }) => capacity)).toEqual([1_200, 1_200]);
    expect(after.intersections.map(({ capacity }) => capacity)).toEqual([1_380, 1_380]);
    expect(after.intersections[0]?.congestionBps).toBeLessThan(
      before.intersections[0]?.congestionBps ?? 0,
    );
    expect(after.links).toEqual(before.links);
  });
});

describe.each(MODES)('当天改了路（$mode）', ({ config }) => {
  /** 干道中间多一个路口，做到上午时改路，返回当时和当天的负荷。 */
  function runWithChange(change: (city: TransitTestCity) => void): readonly number[] {
    const city = createCorridorCity(200);
    const { state } = city;
    layRoad(city, [
      [30, 20],
      [30, 28],
    ]);
    runTraffic(state, 9, [], config);
    change(city);
    const midday = placedAt(state, [25, 20]);
    runTraffic(state, 24, [], config);
    return [midday, loadAt(state, [25, 20]), loadAt(state, [35, 20])];
  }

  it('同样的格子换编号、换走向、拆成两条以后，负荷不变，也不影响当天的结果', () => {
    const untouched = runWithChange(() => undefined);
    const split = runWithChange((city) => {
      // 干道是第一条修的路
      removeRoadSegment(city.state, 1);
      layRoad(city, [
        [60, 20],
        [30, 20],
      ]);
      layRoad(city, [
        [4, 20],
        [30, 20],
      ]);
    });
    expect(untouched[0]).toBeGreaterThan(0);
    expect(split).toEqual(untouched);
  });

  it('只丢掉拆掉的路段上的车流，没变的路段保留，新路段从零开始', () => {
    const city = createCorridorCity(200);
    const { state } = city;
    const detour = layRoad(city, [
      [14, 24],
      [46, 24],
    ]);
    runTraffic(state, 9, [], config);
    const before = placedAt(state, [30, 20]);
    expect(before).toBeGreaterThan(0);

    removeRoadSegment(state, detour);
    layRoad(city, [
      [14, 26],
      [46, 26],
    ]);
    expect(placedAt(state, [30, 20])).toBe(before);
    expect(placedAt(state, [30, 26])).toBe(0);
    expect(congestionAt(state, [30, 26])).toBe(10_000);
  });
});
