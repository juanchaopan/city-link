import { describe, expect, it } from 'vitest';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { cancel, demolish, drawRail, placeFreightStation, undo } from './sync-ops-test-kit';
import { connectServer, elapse, rebuildVerified, syncCity } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import {
  advance,
  createTransitTestCity,
  layRoad,
  lineOf,
  planBus,
  planMetro,
  startLine,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const hourlyMaintenanceOf = ({ state }: TransitTestCity): number =>
  computeCityMaintenanceBreakdown(state).totalHourlyMaintenance;

/**
 * 同步一次，服务端不能有任何纠偏，留下的数据和客户端一样。
 * 和上次同步在同一时刻时没有维护费，造价和退款要一分不差。
 */
function syncAccepted(
  city: TransitTestCity,
  server: ServerCity,
  cancelledIds: readonly number[] = [],
): void {
  const { money: moneyBefore, lastSyncAt } = server;
  const result = syncCity(city, server, cancelledIds);
  expect(result.audit.reasons).toEqual([]);
  expect(result.nextMoney).toBe(city.state.money);
  if (lastSyncAt === city.now) {
    expect(result.minExpense).toBe(moneyBefore - city.state.money);
  }
  const { rails, objects, transitLines = [], totals } = result.nextVerifiedState;
  const { reported } = server;
  expect(rails).toEqual(reported.rails);
  expect(objects.map(({ id }) => id)).toEqual(reported.objects.map(({ id }) => id));
  expect(transitLines.map(({ id }) => id)).toEqual(
    (reported.transitLines ?? []).map(({ id }) => id),
  );
  expect(totals.hourlyMaintenanceFloor).toBeLessThanOrEqual(hourlyMaintenanceOf(city));
}

/** 隔几分钟同步一次，免得算成离线。 */
function advanceSynced(city: TransitTestCity, server: ServerCity, seconds: number): void {
  for (let left = seconds; left > 0; left -= 300) {
    elapse(city, Math.min(left, 300));
    syncAccepted(city, server);
  }
}

describe('铁轨和火车站从动工到拆除，服务端都不纠偏', () => {
  it('铺轨、接长后合并、放站、铺两条交叉的、拆掉中间一段', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    drawRail(city, [10, 10], [30, 10]);
    syncAccepted(city, server);
    advanceSynced(city, server, 400);

    drawRail(city, [30, 10], [50, 10]);
    syncAccepted(city, server);
    advanceSynced(city, server, 400);
    expect(server.verified.rails).toHaveLength(1);

    placeFreightStation(city, [12, 10]);
    syncAccepted(city, server);
    advanceSynced(city, server, 700);
    expect(server.verified.totals.hourlyMaintenanceFloor).toBe(hourlyMaintenanceOf(city));

    for (const x of [32, 38]) drawRail(city, [x, 5], [x, 15]);
    syncAccepted(city, server);
    advanceSynced(city, server, 400);
    demolish(city, { railTiles: [tileIndexOf(35, 10)] });
    syncAccepted(city, server);
    advanceSynced(city, server, 30);
    expect(server.verified.rails.some(({ tiles }) => tiles.includes(tileIndexOf(35, 10)))).toBe(
      false,
    );
  });

  it('坡、桥、森林、平交道口和跨线桥的价钱两边一致', () => {
    const city = createTransitTestCity();
    const { heights, surface } = city.terrain;
    for (let y = 0; y <= 256; y++) {
      for (let x = 21; x <= 256; x++) heights[y * 257 + x] = 2;
    }
    surface[tileIndexOf(14, 10)] = TERRAIN_SURFACE.RIVER;
    for (const x of [16, 17, 18]) surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    layRoad(city, [
      [25, 5],
      [25, 15],
    ]);
    layRoad(
      city,
      [
        [35, 5],
        [35, 15],
      ],
      'highway',
    );
    advance(city, 1);
    const server = connectServer(city);
    drawRail(city, [10, 10], [40, 10]);
    syncAccepted(city, server);
    advanceSynced(city, server, 600);
  });

  it('撤销铺轨全额退，中途取消按剩余工期退，清掉的森林恢复', () => {
    const city = createTransitTestCity();
    for (const x of [16, 17, 18]) city.terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    const server = connectServer(city);
    const startMoney = city.state.money;
    const drawn = drawRail(city, [10, 10], [30, 10]);
    syncAccepted(city, server);
    elapse(city, 5);
    syncAccepted(city, server, undo(city, drawn.undoRecord));
    expect(server.money).toBe(startMoney);
    expect(server.verified.clearedForestRuns).toEqual([]);

    const again = drawRail(city, [10, 10], [30, 10]);
    syncAccepted(city, server);
    advanceSynced(city, server, 60);
    syncAccepted(city, server, cancel(city, again.createdConstructionIds[0]));
  });
});

function createBusTown(): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [10, 10],
    [40, 10],
  ]);
  layRoad(city, [
    [40, 10],
    [40, 30],
  ]);
  advance(city, 1);
  return city;
}

const BUS_STOPS: readonly Point[] = [
  [12, 10],
  [40, 20],
];

describe('公交线从开线到拆线，服务端都不纠偏', () => {
  it('开线、改站、拆路暂停、拆线', () => {
    const city = createBusTown();
    const server = connectServer(city);
    const { lineId } = startLine(city, planBus(city, BUS_STOPS));
    syncAccepted(city, server);
    advanceSynced(city, server, 600);
    expect(server.verified.transitLines?.[0]?.status).toBe('active');
    expect(server.verified.totals.hourlyMaintenanceFloor).toBe(hourlyMaintenanceOf(city));

    const longer: Point[] = [
      [12, 10],
      [30, 10],
      [40, 28],
    ];
    startLine(city, planBus(city, longer, { lineId }));
    syncAccepted(city, server);
    advanceSynced(city, server, 600);
    expect(server.verified.transitLines?.[0]?.stops).toHaveLength(3);

    demolish(city, { tiles: [tileIndexOf(40, 18)] });
    advanceSynced(city, server, 600);
    expect(lineOf(city, lineId).suspended).toBe(true);
    expect(server.verified.transitLines?.[0]?.suspended).toBe(true);

    demolish(city, { transitLineIds: [lineId] });
    syncAccepted(city, server);
    advanceSynced(city, server, 30);
    expect(server.verified.transitLines).toBeUndefined();
  });

  it('撤销开线、撤销改线、撤销拆线', () => {
    const city = createBusTown();
    const server = connectServer(city);
    const first = startLine(city, planBus(city, BUS_STOPS));
    syncAccepted(city, server);
    elapse(city, 2);
    syncAccepted(city, server, undo(city, first.undoRecord));

    const { lineId } = startLine(city, planBus(city, BUS_STOPS));
    advanceSynced(city, server, 60);
    const edited = startLine(city, planBus(city, [...BUS_STOPS, [40, 28]], { lineId }));
    syncAccepted(city, server);
    advanceSynced(city, server, 7);
    syncAccepted(city, server, undo(city, edited.undoRecord));
    expect(server.verified.transitLines?.[0]?.stops).toHaveLength(2);

    const removed = demolish(city, { transitLineIds: [lineId] });
    syncAccepted(city, server);
    elapse(city, 3);
    syncAccepted(city, server, undo(city, removed));
    expect(server.verified.transitLines?.[0]?.status).toBe('active');
  });
});

const WEST_EAST: readonly Point[] = [
  [50, 100],
  [80, 100],
];
const LONGER: readonly Point[] = [...WEST_EAST, [95, 115]];

describe('地铁线从开线到拆线，服务端都不纠偏', () => {
  it('开线、交叉共用站、延长、缩短、拆线', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const { lineId } = startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    advanceSynced(city, server, 900);
    expect(server.verified.transitLines?.[0]?.status).toBe('active');

    const crossing = planMetro(city, [
      [65, 90],
      [65, 115],
    ]);
    const crossingId = startLine(city, crossing).lineId;
    syncAccepted(city, server);
    advanceSynced(city, server, 900);
    expect(server.verified.transitLines?.[0]?.stops).toEqual(lineOf(city, lineId).stops);
    expect(server.verified.totals.hourlyMaintenanceFloor).toBe(hourlyMaintenanceOf(city));

    startLine(city, planMetro(city, LONGER, [], lineId));
    syncAccepted(city, server);
    expect(server.verified.transitLines?.[0]?.path).toHaveLength(31);
    advanceSynced(city, server, 900);
    expect(server.verified.transitLines?.[0]?.path).toEqual(lineOf(city, lineId).path);

    startLine(city, planMetro(city, WEST_EAST, [], lineId));
    syncAccepted(city, server);
    advanceSynced(city, server, 900);

    demolish(city, { transitLineIds: [crossingId] });
    syncAccepted(city, server);
    advanceSynced(city, server, 30);
    expect(server.verified.transitLines).toHaveLength(1);
  });

  it('开线和改线都隔几分钟才第一次报上去', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const { lineId } = startLine(city, planMetro(city, WEST_EAST));
    advanceSynced(city, server, 900);
    startLine(city, planMetro(city, LONGER, [], lineId));
    advanceSynced(city, server, 900);
    expect(server.verified.transitLines?.[0]?.path).toEqual(lineOf(city, lineId).path);
  });

  it('撤销开线和改线、中途取消，占森林的站退钱后恢复森林', () => {
    const city = createTransitTestCity();
    for (const x of [79, 80, 81]) {
      city.terrain.surface[tileIndexOf(x, 100)] = TERRAIN_SURFACE.FOREST;
    }
    const server = connectServer(city);
    const startMoney = city.state.money;
    const first = startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    elapse(city, 5);
    syncAccepted(city, server, undo(city, first.undoRecord));
    expect(server.money).toBe(startMoney);
    expect(server.verified.objects).toEqual([]);
    expect(server.verified.clearedForestRuns).toEqual([]);

    const { lineId } = startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    advanceSynced(city, server, 900);
    const edited = startLine(city, planMetro(city, LONGER, [], lineId));
    syncAccepted(city, server);
    advanceSynced(city, server, 5);
    syncAccepted(city, server, undo(city, edited.undoRecord));

    const again = startLine(city, planMetro(city, LONGER, [], lineId));
    syncAccepted(city, server);
    advanceSynced(city, server, 100);
    syncAccepted(city, server, cancel(city, again.createdConstructionIds[0]));
    expect(server.verified.transitLines?.[0]?.status).toBe('active');
  });

  it('取消时别的线已经在用的在建站继续建，这一座不退钱', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const first = startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    advanceSynced(city, server, 20);
    startLine(
      city,
      planMetro(city, [
        [80, 100],
        [80, 130],
      ]),
    );
    syncAccepted(city, server);
    advanceSynced(city, server, 20);
    syncAccepted(city, server, cancel(city, first.createdConstructionIds[0]));
    expect(server.verified.objects).toHaveLength(2);
    advanceSynced(city, server, 900);
  });

  it('拆掉一座站，停靠它的线暂停', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    advanceSynced(city, server, 900);
    demolish(city, { facilityIds: [server.verified.objects[0]?.id ?? 0] });
    syncAccepted(city, server);
    advanceSynced(city, server, 30);
    expect(server.verified.transitLines?.[0]?.suspended).toBe(true);
    advanceSynced(city, server, 600);
  });
});

describe('从完整存档重建服务端数据', () => {
  it('在建、改线中和暂停的线都能重建，和一路同步过来的一致', () => {
    const city = createBusTown();
    const server = connectServer(city);
    startLine(city, planBus(city, BUS_STOPS));
    const { lineId } = startLine(city, planMetro(city, WEST_EAST));
    syncAccepted(city, server);
    advanceSynced(city, server, 900);
    demolish(city, { tiles: [tileIndexOf(40, 14)] });
    startLine(city, planMetro(city, LONGER, [], lineId));
    syncAccepted(city, server);
    advanceSynced(city, server, 30);
    startLine(
      city,
      planMetro(city, [
        [120, 100],
        [120, 130],
      ]),
    );
    syncAccepted(city, server);

    const rebuilt = rebuildVerified(city);
    expect(rebuilt.transitLines).toEqual(server.verified.transitLines);
    expect(rebuilt.totals).toEqual(server.verified.totals);
  });
});
