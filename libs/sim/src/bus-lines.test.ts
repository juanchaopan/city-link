import { describe, expect, it } from 'vitest';
import { buildBusRoadNetwork, getBusRoadNetwork, planBusRoute } from './bus-route';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { popMin, pushMin } from './int-heap';
import { cancelConstruction, commitDemolish, undoLastAction } from './road-actions';
import { previewDemolish } from './road-planner';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { removeRoadSegment, upsertTransitLine } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { commitTransitLine } from './transit-actions';
import { getOperatingTransitLine, getTransitLineColorIndex } from './transit-lines';
import { refreshTransitLines } from './transit-refresh';
import {
  advance,
  createTransitTestCity,
  layRoad,
  lineOf,
  openLine,
  planBus,
  startLine,
  traceTiles,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const { busLine, busStop } = BALANCE_CONFIG_V1.money.transportInfra;

/** 两条横路用两条竖路连成一圈；返回上面那条横路的编号。 */
function layRing(city: TransitTestCity): number {
  const top = layRoad(city, [
    [22, 20],
    [38, 20],
  ]);
  layRoad(city, [
    [22, 20],
    [20, 20],
    [20, 30],
    [40, 30],
    [40, 20],
    [38, 20],
  ]);
  return top;
}

/** 环路下边那条路上的一段线，从第 22 列到第 `x` 列。 */
function bottomStops(x: number): readonly Point[] {
  return [
    [22, 30],
    [x, 30],
  ];
}

const TOP_STOPS: readonly Point[] = [
  [24, 20],
  [36, 20],
];

function demolishRoads(city: TransitTestCity, selection: Parameters<typeof previewDemolish>[1]) {
  const preview = previewDemolish(city.state, selection);
  const result = commitDemolish(city.state, preview, city.now);
  if (!result.ok) throw new Error(result.errorCode);
  return preview;
}

describe('int-heap', () => {
  it('按从小到大取出，取空后返回 undefined', () => {
    const heap: number[] = [];
    for (const value of [9, 3, 7, 3, 1, 8, 2, 6]) pushMin(heap, value);
    const popped = Array.from({ length: 9 }, () => popMin(heap));
    expect(popped).toEqual([1, 2, 3, 3, 6, 7, 8, 9, undefined]);
  });
});

describe('公交走向', () => {
  it('按通行时间选路：绕行的四车道更快时走四车道', () => {
    const city = createTransitTestCity();
    layRoad(city, [
      [5, 10],
      [120, 10],
    ]);
    const fourLane: readonly Point[] = [
      [5, 12],
      [120, 12],
    ];
    layRoad(city, fourLane, 'four_lane');
    for (const x of [10, 110]) {
      layRoad(city, [
        [x, 10],
        [x, 12],
      ]);
    }
    const far = planBus(city, [
      [12, 10],
      [108, 10],
    ]);
    const near = planBus(city, [
      [12, 10],
      [30, 10],
    ]);
    expect(far.pathTiles).toContain(tileIndexOf(60, 12));
    expect(near.pathTiles).toEqual(traceTiles([12, 10], [30, 10]));
  });

  it('不走高速：两条路之间只有高速相连时走不通', () => {
    const city = createTransitTestCity();
    for (const x of [10, 30]) {
      layRoad(city, [
        [x, 10],
        [x, 20],
      ]);
    }
    const highway: readonly Point[] = [
      [10, 15],
      [30, 15],
    ];
    layRoad(city, highway, 'highway');
    const plan = planBus(city, [
      [10, 12],
      [30, 12],
    ]);
    expect(plan.errorCodes).toEqual(['NO_ROUTE']);
    expect(plan.brokenLegs).toEqual([0]);
  });

  it('首尾相邻的路段、四格中间交叉的斜路都能通过', () => {
    const city = createTransitTestCity();
    const roads: readonly (readonly Point[])[] = [
      [
        [10, 10],
        [20, 10],
      ],
      [
        [21, 10],
        [30, 10],
      ],
      [
        [50, 50],
        [60, 60],
      ],
      [
        [60, 51],
        [51, 60],
      ],
    ];
    for (const points of roads) layRoad(city, points);
    const network = getBusRoadNetwork(city.state, BALANCE_CONFIG_V1);
    const joined = planBusRoute(network, [tileIndexOf(12, 10), tileIndexOf(28, 10)], false);
    const crossed = planBusRoute(network, [tileIndexOf(51, 51), tileIndexOf(59, 52)], false);
    expect(joined).toEqual({ path: traceTiles([12, 10], [28, 10]), brokenLegs: [] });
    expect(crossed.path).toEqual(traceTiles([51, 51], [55, 55], [56, 55], [59, 52]));
  });

  it('同一张路网只算一次，路变了才重建', () => {
    const city = createTransitTestCity();
    layRing(city);
    const first = getBusRoadNetwork(city.state, BALANCE_CONFIG_V1);
    expect(getBusRoadNetwork(city.state, BALANCE_CONFIG_V1)).toBe(first);
    layRoad(city, [
      [30, 30],
      [30, 40],
    ]);
    expect(getBusRoadNetwork(city.state, BALANCE_CONFIG_V1)).not.toBe(first);
  });

  it('排除的路段当作已经拆掉', () => {
    const city = createTransitTestCity();
    const top = layRing(city);
    const network = buildBusRoadNetwork(city.state, BALANCE_CONFIG_V1, new Set([top]));
    const route = planBusRoute(network, [tileIndexOf(20, 25), tileIndexOf(40, 25)], false);
    expect(route.path).toEqual(traceTiles([20, 25], [20, 30], [40, 30], [40, 25]));
  });
});

describe('公交线预览', () => {
  it('站必须在平地的直路段上，不能放在路口、拐角、坡上或重复', () => {
    const city = createTransitTestCity();
    layRoad(city, [
      [10, 10],
      [40, 10],
      [40, 30],
    ]);
    layRoad(city, [
      [20, 5],
      [20, 15],
    ]);
    city.terrain.heights[10 * 257 + 30] = 2;
    const plan = planBus(city, [
      [10, 10],
      [12, 11],
      [20, 10],
      [40, 10],
      [30, 10],
      [10, 10],
      [40, 20],
    ]);
    expect(plan.invalidStops).toEqual([
      { tile: tileIndexOf(12, 11), errorCode: 'NOT_ON_ROAD' },
      { tile: tileIndexOf(20, 10), errorCode: 'NOT_STRAIGHT_ROAD' },
      { tile: tileIndexOf(40, 10), errorCode: 'NOT_STRAIGHT_ROAD' },
      { tile: tileIndexOf(30, 10), errorCode: 'NOT_FLAT' },
      { tile: tileIndexOf(10, 10), errorCode: 'DUPLICATE_STOP' },
    ]);
    expect(plan.errorCodes).toContain('STOP_INVALID');
    expect(plan.canConfirm).toBe(false);
  });

  it('环线回到第一站，至少 3 站；普通线至少 2 站，最多 32 站', () => {
    const city = createTransitTestCity();
    layRing(city);
    layRoad(city, [
      [5, 60],
      [60, 60],
    ]);
    const ringStops: readonly Point[] = [
      [30, 20],
      [40, 25],
      [30, 30],
    ];
    const loop = planBus(city, ringStops, { loop: true });
    expect(loop.valid).toBe(true);
    expect(loop.pathTiles[0]).toBe(loop.pathTiles.at(-1));
    expect(new Set(loop.pathTiles).size).toBe(loop.pathTiles.length - 1);
    expect(loop.pathTiles).toContain(tileIndexOf(20, 25));

    const row = Array.from({ length: 33 }, (_, i): Point => [10 + i, 60]);
    expect(planBus(city, row.slice(0, 2), { loop: true }).errorCodes).toEqual(['TOO_FEW_STOPS']);
    expect(planBus(city, row.slice(0, 1)).errorCodes).toEqual(['TOO_FEW_STOPS']);
    expect(planBus(city, row.slice(0, 32)).errorCodes).toEqual([]);
    expect(planBus(city, row).errorCodes).toEqual(['TOO_MANY_STOPS']);
  });

  it('4 级解锁，最多 32 条，编号取没被占用的最小号', () => {
    const early = createTransitTestCity(3);
    layRing(early);
    const locked = planBus(early, bottomStops(30));
    expect(locked.errorCodes).toEqual(['LEVEL_LOCKED']);
    expect(commitTransitLine(early.state, early.terrain, locked, 0)).toMatchObject({
      ok: false,
      errorCode: 'LEVEL_LOCKED',
    });

    const city = createTransitTestCity(4);
    layRing(city);
    const line = lineOf(city, openLine(city, planBus(city, bottomStops(30))));
    expect(line.number).toBe(1);
    const addNumber = (number: number): void => {
      upsertTransitLine(city.state, { ...line, id: 900 + number, number });
    };
    [2, 4].forEach(addNumber);
    expect(planBus(city, bottomStops(30)).number).toBe(3);
    for (let number = 5; number <= 33; number++) addNumber(number);
    expect(planBus(city, bottomStops(30)).errorCodes).toEqual(['LINE_LIMIT_REACHED']);
    expect([1, 12, 13].map(getTransitLineColorIndex)).toEqual([0, 11, 0]);
  });
});

describe('公交线施工', () => {
  it('免费，5 秒完工；维护费按线路格数和站数，完工才收', () => {
    const city = createTransitTestCity();
    layRing(city);
    city.state.money = -500;
    const plan = planBus(city, bottomStops(32));
    const daily = 11 * busLine.dailyMaintenance + 2 * busStop.dailyMaintenance;
    expect(plan).toMatchObject({ totalCost: 0, durationSec: 5, dailyMaintenanceDelta: daily });

    const { lineId, syncDelta } = startLine(city, plan);
    expect(syncDelta.transitLinesUpsert).toEqual([lineOf(city, lineId)]);
    expect(lineOf(city, lineId).status).toBe('constructing');
    advance(city, 4);
    expect(getOperatingTransitLine(city.state, lineId)).toBeUndefined();
    expect(computeCityMaintenanceBreakdown(city.state).dailyTransit).toBe(0);

    expect(advance(city, 1)).toContainEqual(
      expect.objectContaining({ type: 'transit_lines_changed', lineIds: [lineId] }),
    );
    expect(lineOf(city, lineId).status).toBe('active');
    expect(computeCityMaintenanceBreakdown(city.state).dailyTransit).toBe(daily);
    expect(city.state.money).toBe(-500);
  });

  it('两条线共用一站时，这一站的维护费只收一次', () => {
    const city = createTransitTestCity();
    layRing(city);
    openLine(city, planBus(city, bottomStops(30)));
    const second = planBus(city, [
      [30, 30],
      [35, 30],
    ]);
    expect(second.dailyMaintenanceDelta).toBe(
      6 * busLine.dailyMaintenance + busStop.dailyMaintenance,
    );
  });

  it('改线完工前走原来的走向；完工后 10 秒内还能撤销', () => {
    const city = createTransitTestCity();
    layRing(city);
    const lineId = openLine(city, planBus(city, bottomStops(30)));
    const before = lineOf(city, lineId);
    expect(planBus(city, bottomStops(30), { lineId }).errorCodes).toEqual(['NO_CHANGES']);

    const edited = planBus(city, bottomStops(35), { lineId });
    const { undoRecord } = startLine(city, edited);
    expect(getOperatingTransitLine(city.state, lineId)?.path).toEqual(before.path);
    expect(planBus(city, bottomStops(36), { lineId }).errorCodes).toEqual(['LINE_BUSY']);
    advance(city, 6);
    expect(getOperatingTransitLine(city.state, lineId)?.path).toEqual(edited.pathTiles);

    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    expect(lineOf(city, lineId)).toEqual(before);
    expect(city.state.transitLineOriginals.size).toBe(0);
  });

  it('连着改两次再撤销，只退回到第二次改之前', () => {
    const city = createTransitTestCity();
    layRing(city);
    const lineId = openLine(city, planBus(city, bottomStops(26)));
    const first = startLine(city, planBus(city, bottomStops(30), { lineId }));
    advance(city, 5);
    const second = startLine(city, planBus(city, bottomStops(35), { lineId }));
    advance(city, 5);
    expect(undoLastAction(city.state, first.undoRecord, city.now)).toMatchObject({
      errorCode: 'UNDO_NOT_APPLICABLE',
    });
    expect(undoLastAction(city.state, second.undoRecord, city.now).ok).toBe(true);
    expect(lineOf(city, lineId).stops).toEqual([tileIndexOf(22, 30), tileIndexOf(30, 30)]);
  });

  it('取消新线时把线移除', () => {
    const city = createTransitTestCity();
    layRing(city);
    const { lineId, createdConstructionIds } = startLine(city, planBus(city, bottomStops(30)));
    const result = cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    expect(result).toMatchObject({ ok: true, syncDelta: { transitLinesRemove: [lineId] } });
    expect(city.state.transitLines.size).toBe(0);
  });
});

describe('公交线改道、暂停和恢复', () => {
  it('两个路口之间的路被拆后改走别的路；拆除预览不把它算进会暂停的线', () => {
    const city = createTransitTestCity();
    layRing(city);
    for (const x of [22, 38]) {
      layRoad(city, [
        [x, 20],
        [x, 15],
      ]);
    }
    const lineId = openLine(
      city,
      planBus(city, [
        [20, 22],
        [40, 22],
      ]),
    );
    expect(lineOf(city, lineId).path).toContain(tileIndexOf(30, 20));

    const preview = demolishRoads(city, { tiles: [tileIndexOf(30, 20)] });
    expect(preview.roadSections?.map(({ tiles }) => tiles)).toEqual([
      traceTiles([22, 20], [38, 20]),
    ]);
    expect(preview.suspendedTransitLineIds).toEqual([]);
    advance(city, 11);
    expect(lineOf(city, lineId)).toMatchObject({
      suspended: false,
      path: traceTiles([20, 22], [20, 30], [40, 30], [40, 22]),
    });
  });

  it('站所在的路被拆就暂停、不收维护费，重新有路后恢复', () => {
    const city = createTransitTestCity();
    const top = layRing(city);
    const lineId = openLine(city, planBus(city, TOP_STOPS));
    const preview = demolishRoads(city, { roadSegmentIds: [top] });
    expect(preview.suspendedTransitLineIds).toEqual([lineId]);
    advance(city, 5);
    expect(lineOf(city, lineId).suspended).toBe(false);

    expect(advance(city, 6)).toContainEqual(
      expect.objectContaining({ type: 'transit_lines_changed', lineIds: [lineId] }),
    );
    expect(lineOf(city, lineId)).toMatchObject({ suspended: true, path: [] });
    expect(computeCityMaintenanceBreakdown(city.state).dailyTransit).toBe(0);

    layRoad(city, [
      [22, 20],
      [38, 20],
    ]);
    advance(city, 1);
    expect(lineOf(city, lineId)).toMatchObject({
      suspended: false,
      path: traceTiles([24, 20], [36, 20]),
    });
  });

  it('什么都没变时不重算；时间不够时每次至少算一条，直到算完', () => {
    const city = createTransitTestCity();
    const top = layRing(city);
    const lineIds = [0, 1, 2].map(() => openLine(city, planBus(city, TOP_STOPS)));
    let asked = 0;
    const refreshWithoutTime = (): number[] =>
      refreshTransitLines(city.state, BALANCE_CONFIG_V1, () => {
        asked += 1;
        return false;
      });
    expect(refreshWithoutTime()).toEqual([]);
    expect(asked).toBe(0);

    removeRoadSegment(city.state, top);
    expect(lineIds.map(refreshWithoutTime)).toEqual(lineIds.map((id) => [id]));
    expect(lineIds.every((id) => lineOf(city, id).suspended)).toBe(true);
    asked = 0;
    refreshWithoutTime();
    refreshWithoutTime();
    expect(asked).toBe(0);
  });

  it('拆整条线：撤销前照常开，可以撤销，过了 10 秒移除', () => {
    const city = createTransitTestCity();
    layRing(city);
    const lineId = openLine(city, planBus(city, TOP_STOPS));
    const before = lineOf(city, lineId);
    const demolish = () => {
      const preview = previewDemolish(city.state, { transitLineIds: [lineId] });
      const result = commitDemolish(city.state, preview, city.now);
      if (!result.ok) throw new Error(result.errorCode);
      return result.undoRecord;
    };
    const undoRecord = demolish();
    expect(lineOf(city, lineId).status).toBe('demolishing');
    expect(getOperatingTransitLine(city.state, lineId)?.path).toEqual(before.path);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    expect(lineOf(city, lineId)).toEqual(before);

    demolish();
    advance(city, 11);
    expect(city.state.transitLines.size).toBe(0);
    expect(city.state.constructions.size).toBe(0);
  });
});
