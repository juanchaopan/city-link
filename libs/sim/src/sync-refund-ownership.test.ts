import type { SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  cancelIds,
  createTamperedCity,
  makeFreeBus,
  makeMetro,
  makeRail,
  makeRoad,
  makeStation,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import type { Point } from './transit-test-kit';

const { metroStation, metroLine, railTrack, highwayGround, twoLaneRoad, fourLaneRoad } =
  BALANCE_CONFIG_V1.money.transportInfra;
const LINE_ENDS = [
  [10, 20],
  [109, 20],
] as const satisfies readonly Point[];
const STUB = [
  [10, 20],
  [11, 20],
] as const satisfies readonly Point[];
const ONE_TILE = [[10, 20]] as const satisfies readonly Point[];

const objectsOf = ({ server }: TamperedCity) => server.verified.objects;
const worksOf = ({ server }: TamperedCity): readonly SyncConstruction[] =>
  server.verified.constructions;

describe('取消线路时留下的站只带着真正从原工程扣下来的钱', () => {
  it('站有自己的工程时，免费公交线的工程不能给它再立一个付过钱的', () => {
    const tampered = createTamperedCity();
    const stations = Array.from({ length: 5 }, (_, i) =>
      makeStation(tampered, 101 + i * 10, [20 + i * 4, 40]),
    );
    const ids = stations.map(({ id }) => id);
    report(tampered, {
      objectsUpsert: stations,
      transitLinesUpsert: ids.map((id, i) => makeFreeBus(tampered, id + 2, i + 1)),
      constructionsUpsert: ids.flatMap((id) => [
        makeWork(tampered, id + 3, id),
        makeWork(tampered, id + 1, id + 2),
      ]),
    });
    expect(tampered.net).toBe(-5 * metroStation.buildCost);
    report(tampered, {
      ...cancelIds(...ids.map((id) => id + 1)),
      constructionsUpsert: ids.map((id) => makeWork(tampered, id + 4, id)),
    });
    report(tampered, {
      ...cancelIds(...ids.map((id) => id + 3)),
      transitLinesUpsert: ids.map((id, i) => makeFreeBus(tampered, id, i + 10)),
    });
    report(tampered, cancelIds(...ids.map((id) => id + 4)));
    expect(tampered.net).toBeLessThanOrEqual(0);
  });

  it('工程没付过站的钱时，留下的站另立的工程也没付过', () => {
    const tampered = createTamperedCity();
    report(tampered, { objectsUpsert: [makeStation(tampered, 101, [20, 40])] });
    report(tampered, {
      transitLinesUpsert: [makeFreeBus(tampered, 103, 1)],
      constructionsUpsert: [makeWork(tampered, 102, 103)],
    });
    report(tampered, {
      ...cancelIds(102),
      constructionsUpsert: [makeWork(tampered, 104, 101)],
    });
    expect(worksOf(tampered).every(({ paid }) => paid === 0)).toBe(true);
  });

  it('取消工程删掉站以后，指向它的其他工程一起了结', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      objectsUpsert: [makeStation(tampered, 101, [20, 40])],
      constructionsUpsert: [
        makeWork(tampered, 102, 101, { paid: 1_000_000 }),
        makeWork(tampered, 103, 101),
      ],
    });
    expect(worksOf(tampered)).toHaveLength(2);
    report(tampered, cancelIds(102));
    expect(objectsOf(tampered)).toEqual([]);
    expect(worksOf(tampered)).toEqual([]);
  });
});

describe('在建的路和铁轨换了编号还在，取消原来的工程就不退这部分', () => {
  const COST = 100 * railTrack.buildCost;

  it('铁轨换编号再缩短，取消只退真正消失的格子', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      railsUpsert: [makeRail(500, ...LINE_ENDS)],
      constructionsUpsert: [makeWork(tampered, 501, 500)],
    });
    report(tampered, { railsUpsert: [makeRail(600, ...LINE_ENDS), makeRail(500, ...ONE_TILE)] });
    report(tampered, cancelIds(501));
    expect(tampered.server.verified.rails.map(({ id }) => id)).toEqual([600]);
    expect(tampered.net).toBe(-COST);
  });

  it('只靠交叉的短轨盖住每一格，取消以后重铺，这些格子的钱照样留着', () => {
    const tampered = createTamperedCity();
    const crossings = Array.from({ length: 100 }, (_, i) =>
      makeRail(1_000 + i, [10 + i, 20], [10 + i, 21]),
    );
    report(tampered, {
      railsUpsert: [makeRail(500, ...LINE_ENDS)],
      constructionsUpsert: [makeWork(tampered, 501, 500)],
    });
    report(tampered, {
      railsUpsert: crossings,
      constructionsUpsert: crossings.map(({ id }) => makeWork(tampered, id + 1_000, id)),
    });
    report(tampered, cancelIds(501));
    report(tampered, { railsUpsert: [makeRail(600, ...LINE_ENDS)] });
    report(tampered, cancelIds(...crossings.map(({ id }) => id + 1_000)));
    expect(tampered.server.verified.rails.map(({ id }) => id)).toEqual([600]);
    expect(tampered.net).toBeLessThanOrEqual(-COST);
  });

  it.each([
    { name: '只换编号', shrinkTo: LINE_ENDS },
    { name: '换编号再缩成两格', shrinkTo: STUB },
    { name: '换编号再缩成一格', shrinkTo: ONE_TILE },
  ])('高速$name', ({ shrinkTo }) => {
    const tampered = createTamperedCity();
    report(tampered, {
      roadsUpsert: [makeRoad(500, 'highway', ...LINE_ENDS)],
      constructionsUpsert: [makeWork(tampered, 501, 500)],
    });
    report(tampered, {
      roadsUpsert: [makeRoad(600, 'highway', ...LINE_ENDS), makeRoad(500, 'highway', ...shrinkTo)],
    });
    report(tampered, cancelIds(501));
    expect(tampered.server.verified.roads.map(({ id }) => id)).toEqual([600]);
    expect(tampered.net).toBe(-100 * highwayGround.buildCost);
  });

  it('换了编号的高速再改成两车道，两车道的钱也不能退出来', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      roadsUpsert: [makeRoad(500, 'highway', ...LINE_ENDS)],
      constructionsUpsert: [makeWork(tampered, 501, 500)],
    });
    report(tampered, { roadsUpsert: [makeRoad(600, 'highway', ...LINE_ENDS)] });
    report(tampered, { roadsUpsert: [makeRoad(600, 'two_lane', ...LINE_ENDS)] });
    report(tampered, cancelIds(501));
    expect(tampered.net).toBeLessThanOrEqual(-100 * twoLaneRoad.buildCost);
  });
});

describe('改建道路的差价跟着付过钱的格子走', () => {
  const AD_SPEEDUPS = { adSpeedups: { 501: 1_800 } };

  /** 一条两车道，正在改成四车道。 */
  function startUpgrade(): TamperedCity {
    const tampered = createTamperedCity();
    report(tampered, { roadsUpsert: [makeRoad(500, 'two_lane', ...STUB)] });
    report(tampered, {
      constructionsUpsert: [
        makeWork(tampered, 501, 500, { kind: 'upgrade', fromLevel: 1, toLevel: 2 }),
      ],
    });
    expect(tampered.net).toBe(-2 * fourLaneRoad.buildCost);
    return tampered;
  }

  it('看广告提前完工后换编号，撤销改建不退还留在新编号上的差价', () => {
    const tampered = startUpgrade();
    const upgraded = [500, 600].map((id) => makeRoad(id, 'four_lane', ...STUB));
    report(tampered, { roadsUpsert: upgraded }, AD_SPEEDUPS);
    expect(worksOf(tampered)).toHaveLength(1);
    report(tampered, cancelIds(501), AD_SPEEDUPS);
    expect(tampered.net).toBe(-2 * fourLaneRoad.buildCost);
  });

  it('看广告提前完工后马上撤销，差价全退', () => {
    const tampered = startUpgrade();
    report(tampered, { roadsUpsert: [makeRoad(500, 'four_lane', ...STUB)] }, AD_SPEEDUPS);
    report(tampered, cancelIds(501), AD_SPEEDUPS);
    expect(tampered.server.verified.roads).toEqual([makeRoad(500, 'two_lane', ...STUB)]);
    expect(tampered.net).toBe(-2 * twoLaneRoad.buildCost);
  });

  it('还没到完工时刻就报改好了，还顺便接长：等级不变，接长的格子照样收钱', () => {
    const tampered = startUpgrade();
    const { audit } = report(tampered, { roadsUpsert: [makeRoad(500, 'four_lane', ...LINE_ENDS)] });
    expect(audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(tampered.server.verified.roads).toEqual([makeRoad(500, 'two_lane', ...LINE_ENDS)]);
    expect(tampered.net).toBe(-2 * fourLaneRoad.buildCost - 98 * twoLaneRoad.buildCost);
  });
});

describe('一座站的钱只归一个工程', () => {
  const STATIONS: readonly Point[] = [
    [20, 40],
    [40, 40],
    [60, 40],
    [80, 40],
  ];
  const ENDS: readonly Point[] = [
    [20, 40],
    [80, 40],
  ];

  it('线路工程出钱建的站，不能再挂一个自己的工程单独取消', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      objectsUpsert: STATIONS.map((point, i) => makeStation(tampered, 101 + i, point)),
      transitLinesUpsert: [makeMetro(tampered, 100, ENDS, STATIONS)],
      constructionsUpsert: [makeWork(tampered, 105, 100)],
    });
    expect(tampered.net).toBe(-4 * metroStation.buildCost - 61 * metroLine.buildCost);
    report(tampered, { constructionsUpsert: [makeWork(tampered, 106, 104)] });
    report(tampered, cancelIds(106, 105));
    expect(tampered.net).toBeLessThanOrEqual(-objectsOf(tampered).length * metroStation.buildCost);
  });

  it('同一批里先报站的工程、再报线路工程，也一样', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      objectsUpsert: STATIONS.map((point, i) => makeStation(tampered, 101 + i, point)),
      transitLinesUpsert: [makeMetro(tampered, 100, ENDS, STATIONS)],
      constructionsUpsert: [
        makeWork(tampered, 106, 104, { paid: 0 }),
        makeWork(tampered, 105, 100),
      ],
    });
    report(tampered, cancelIds(106, 105));
    expect(tampered.net).toBeLessThanOrEqual(-objectsOf(tampered).length * metroStation.buildCost);
  });

  it('线路工程的编号和后面一座站相同，也扣得到', () => {
    const tampered = createTamperedCity();
    report(tampered, { objectsUpsert: [makeStation(tampered, 104, [80, 40])] });
    report(tampered, {
      objectsUpsert: STATIONS.slice(0, 3).map((point, i) => makeStation(tampered, 101 + i, point)),
      transitLinesUpsert: [makeFreeBus(tampered, 100, 1)],
      constructionsUpsert: [
        makeWork(tampered, 106, 103, { paid: 0 }),
        makeWork(tampered, 104, 100),
      ],
    });
    report(tampered, cancelIds(106, 104));
    expect(tampered.net).toBeLessThanOrEqual(-objectsOf(tampered).length * metroStation.buildCost);
  });
});

describe('改线完工以后，改线的钱不能再退', () => {
  const WEST: Point = [20, 60];
  const EAST: Point = [30, 60];
  const FAR: Point = [30, 200];

  function openMetro(): TamperedCity {
    const tampered = createTamperedCity();
    report(tampered, {
      objectsUpsert: [WEST, EAST].map((point, i) => makeStation(tampered, 101 + i, point)),
      transitLinesUpsert: [makeMetro(tampered, 100, [WEST, EAST], [WEST, EAST])],
      constructionsUpsert: [makeWork(tampered, 103, 100)],
    });
    for (let i = 0; i < 12; i++) {
      wait(tampered, 300);
      report(tampered, {});
    }
    return tampered;
  }

  const edit = (
    tampered: TamperedCity,
    status: 'upgrading' | 'active',
    ...points: readonly Point[]
  ) => ({ ...makeMetro(tampered, 100, points, [WEST, EAST]), status });

  const editWork = (tampered: TamperedCity, id: number) =>
    makeWork(tampered, id, 100, { kind: 'upgrade', fromLevel: 1 });

  it('短改线拖着不报完工，不能顶替后面长改线的工期，取消也退不回长改线的钱', () => {
    const tampered = openMetro();
    report(tampered, {
      transitLinesUpsert: [edit(tampered, 'upgrading', WEST, EAST, [30, 61])],
      constructionsUpsert: [editWork(tampered, 200)],
    });
    for (let i = 0; i < 6; i++) {
      wait(tampered, 300);
      report(tampered, {});
    }
    const before = tampered.net;
    report(tampered, {
      transitLinesUpsert: [edit(tampered, 'upgrading', WEST, EAST, FAR)],
      constructionsUpsert: [editWork(tampered, 300)],
    });
    report(tampered, { transitLinesUpsert: [edit(tampered, 'active', WEST, EAST, FAR)] });
    expect(tampered.server.verified.transitLines?.[0]?.path).toHaveLength(11);
    report(tampered, {
      transitLinesUpsert: [edit(tampered, 'upgrading', WEST, EAST, [30, 201])],
      constructionsUpsert: [editWork(tampered, 400)],
    });
    report(tampered, cancelIds(300));
    const dug = (tampered.server.verified.transitLines?.[0]?.path.length ?? 0) - 11;
    expect(tampered.net - before).toBeLessThanOrEqual(-dug * metroLine.buildCost);
  });

  it('完工时一起新报的工程，分不到已经用在新走向上的钱', () => {
    const tampered = openMetro();
    const before = tampered.net;
    report(tampered, {
      transitLinesUpsert: [edit(tampered, 'active', WEST, EAST, FAR)],
      constructionsUpsert: [editWork(tampered, 300)],
    });
    report(tampered, cancelIds(300));
    const dug = (tampered.server.verified.transitLines?.[0]?.path.length ?? 0) - 11;
    expect(tampered.net - before).toBeLessThanOrEqual(-dug * metroLine.buildCost);
  });
});

describe('一个编号只能属于一种对象', () => {
  it('在建铁轨不能再配一段同编号的路去顶替它取消', () => {
    const tampered = createTamperedCity();
    report(tampered, {
      railsUpsert: [makeRail(500, ...LINE_ENDS)],
      constructionsUpsert: [makeWork(tampered, 501, 500)],
    });
    const result = report(tampered, { roadsUpsert: [makeRoad(500, 'two_lane', [50, 80])] });
    expect(result.audit.reasons).toContain('ROAD_REJECTED');
    report(tampered, cancelIds(501));
    expect(tampered.server.verified.rails).toEqual([]);
    expect(tampered.net).toBe(0);
  });

  it('同一批里几种对象用同一个编号，只收第一个', () => {
    const tampered = createTamperedCity();
    const result = report(tampered, {
      roadsUpsert: [makeRoad(500, 'two_lane', [50, 80])],
      railsUpsert: [makeRail(500, ...STUB)],
      objectsUpsert: [makeStation(tampered, 500, [90, 90])],
      transitLinesUpsert: [makeFreeBus(tampered, 500, 1)],
    });
    expect(result.audit.reasons).toEqual(
      expect.arrayContaining(['RAIL_REJECTED', 'FACILITY_REJECTED', 'TRANSIT_LINE_REJECTED']),
    );
    const { roads, rails, objects, transitLines } = tampered.server.verified;
    expect([roads.length, rails.length, objects.length, transitLines]).toEqual([
      1,
      0,
      0,
      undefined,
    ]);
  });
});

describe('全城铁轨的格数有上限', () => {
  it('重叠的铁轨不收钱，但格数照样算；到了上限就不收，拆掉一些还能再铺', () => {
    const tampered = createTamperedCity();
    const cap = 262_144;
    const lineTiles = 128;
    const makeCopy = (id: number) => makeRail(id, [10, 20], [9 + lineTiles, 20]);
    tampered.server.verified.rails = Array.from({ length: cap / lineTiles }, (_, i) =>
      makeCopy(i + 1),
    );
    const rejected = report(tampered, { railsUpsert: [makeCopy(9_000)] });
    expect(rejected.audit.reasons).toContain('RAIL_REJECTED');
    expect(tampered.server.verified.rails).toHaveLength(cap / lineTiles);
    const accepted = report(tampered, { railsRemove: [1], railsUpsert: [makeCopy(9_000)] });
    expect(accepted.audit.reasons).not.toContain('RAIL_REJECTED');
  });
});
