import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { upsertTransitLine } from './sim-state';
import { addBuilding, addCommute, loadAt, runTraffic, runTrafficDay } from './traffic-test-kit';
import { getTransitUsageView, listHomeCommutes } from './traffic-views';
import type { TransitLineUsage, TransitStopUsage } from './traffic-views';
import {
  createTransitTestCity,
  layRoad,
  lineOf,
  openLine,
  planBus,
  planMetro,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const WORKERS = 100;

interface CommuteCity extends TransitTestCity {
  readonly homeId: number;
}

/** 一横一竖两条相交的路；住宅在西头，公司在给定的地方。 */
function createCity(workAt: Point, transitRatioBps = 0): CommuteCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [4, 20],
    [100, 20],
  ]);
  layRoad(city, [
    [80, 20],
    [80, 100],
  ]);
  const { state } = city;
  const homeId = addBuilding(state, { at: [10, 21], people: WORKERS });
  const workId = addBuilding(state, { at: workAt, type: 'industrial', people: WORKERS });
  addCommute(state, homeId, workId, WORKERS, transitRatioBps);
  return { ...city, homeId };
}

const openMetro = (city: TransitTestCity, ...points: readonly Point[]): number =>
  openLine(city, planMetro(city, points));

const linesOf = ({ state }: TransitTestCity): readonly TransitLineUsage[] =>
  getTransitUsageView(state, BALANCE_CONFIG_V1).lines;

const stopsOf = ({ state }: TransitTestCity): readonly TransitStopUsage[] =>
  getTransitUsageView(state, BALANCE_CONFIG_V1).stops;

const ridersOf = ({ state }: TransitTestCity): number | undefined =>
  listHomeCommutes(state, BALANCE_CONFIG_V1)[0]?.riders;

/** 做到第 `dayIndex` 天第 0 小时，返回这时的坐车比例。 */
function ratioAfter({ state }: TransitTestCity, dayIndex: number): number | undefined {
  runTrafficDay(state, dayIndex - 1);
  return state.jobAssignments[0]?.transitRatioBps;
}

describe('坐车的比例', () => {
  it('坐车更划算时每天多 25 个百分点，路上的车跟着减少', () => {
    const city = createCity([78, 21]);
    openMetro(city, [10, 23], [78, 23]);
    const ratios = [1, 2, 3, 4, 5].map((dayIndex) => ratioAfter(city, dayIndex));
    expect(ratios).toEqual([2_500, 5_000, 7_500, 10_000, 10_000]);
    expect(loadAt(city.state, [40, 20])).toBe(0);
    expect(linesOf(city)[0]?.dailyRiders).toBe(WORKERS * 2);
  });

  it('离得太近不值得坐车时一直开车', () => {
    const city = createCity([20, 21]);
    openMetro(city, [10, 23], [22, 23]);
    expect([1, 2].map((dayIndex) => ratioAfter(city, dayIndex))).toEqual([0, 0]);
  });

  it('公司在步行范围外时没有人坐车', () => {
    const city = createCity([95, 21]);
    openMetro(city, [10, 23], [78, 23]);
    expect(ratioAfter(city, 1)).toBe(0);
  });

  it('线路暂停后每天少 25 个百分点，没有车可坐的人当天就开车', () => {
    const city = createCity([78, 21], 10_000);
    const { state } = city;
    const lineId = openMetro(city, [10, 23], [78, 23]);
    expect(ratioAfter(city, 1)).toBe(10_000);
    expect(ridersOf(city)).toBe(WORKERS);
    expect(loadAt(state, [40, 20])).toBe(0);

    upsertTransitLine(state, { ...lineOf(city, lineId), suspended: true });
    expect(getTransitUsageView(state, BALANCE_CONFIG_V1)).toEqual({ lines: [], stops: [] });
    expect(ridersOf(city)).toBe(0);
    expect([2, 3].map((dayIndex) => ratioAfter(city, dayIndex))).toEqual([7_500, 5_000]);
    expect(state.traffic.published.routedTrips).toBe(WORKERS * 2);
    expect(loadAt(state, [40, 20])).toBeGreaterThan(0);
  });
});

describe('每天坐车的人', () => {
  it('同一站换乘时两条线各算一次，换乘站也算一次', () => {
    const city = createCity([81, 90], 10_000);
    const first = openMetro(city, [10, 23], [78, 23]);
    const second = openMetro(city, [78, 23], [78, 92]);
    runTrafficDay(city.state);
    const riders = WORKERS * 2;
    expect(linesOf(city)).toEqual([
      { lineId: first, dailyRiders: riders, peakSectionRiders: riders, tier: 2 },
      { lineId: second, dailyRiders: riders, peakSectionRiders: riders, tier: 2 },
    ]);
    // 两条线合用的站只有一个，来回经过也只算这一组人
    expect(stopsOf(city).map(({ dailyRiders }) => dailyRiders)).toEqual([riders, riders, riders]);
  });

  it('公交站在地铁站外 2 格以内时可以换乘，远了就不行', () => {
    const ridersWithBusAt = (busX: number): readonly number[] => {
      const city = createCity([81, 90], 10_000);
      openMetro(city, [10, 23], [78, 23]);
      layRoad(city, [
        [66, 26],
        [80, 26],
      ]);
      const busStops = [
        [busX, 26],
        [80, 88],
      ] as const;
      openLine(city, planBus(city, busStops));
      return linesOf(city).map(({ dailyRiders }) => dailyRiders);
    };
    expect(ridersWithBusAt(78)).toEqual([WORKERS * 2, WORKERS * 2]);
    expect(ridersWithBusAt(70)).toEqual([0, 0]);
  });

  it('线条粗细和坐的人最多的线相比', () => {
    const city = createCity([78, 21], 10_000);
    openMetro(city, [10, 23], [78, 23]);
    openMetro(city, [98, 40], [98, 80]);
    expect(linesOf(city).map(({ tier }) => tier)).toEqual([2, 0]);
  });

  it('城里没变化时返回同一个对象，线路变了才换', () => {
    const city = createCity([78, 21], 10_000);
    const readUsage = () => getTransitUsageView(city.state, BALANCE_CONFIG_V1);
    const withoutLines = readUsage();
    expect(readUsage()).toBe(withoutLines);
    openMetro(city, [10, 23], [78, 23]);
    const withLine = readUsage();
    expect(withLine).not.toBe(withoutLines);
    expect(readUsage()).toBe(withLine);
    openMetro(city, [98, 40], [98, 80]);
    expect(readUsage()).not.toBe(withLine);
  });
});

describe('公交车占的路', () => {
  it('最挤一段的客流除以 40 向上取整，乘 10，往返各一半，每轮三分之一', () => {
    const city = createCity([78, 21], 10_000);
    const busStops = [
      [10, 20],
      [78, 20],
    ] as const;
    openLine(city, planBus(city, busStops));
    const { state } = city;
    const placed = [7, 15, 23].map((hour) => {
      runTraffic(state, hour);
      return loadAt(state, [40, 20], state.traffic.day?.placed);
    });
    // 200 人次要 5 班车，50 PCU：每个方向 25，三轮放 8、8、9
    expect(placed).toEqual([16, 32, 50]);
  });
});

describe('住宅的通勤', () => {
  it('列出上班和坐车的人，通勤时间按人数加权', () => {
    const city = createCity([78, 21], 5_000);
    const { state, homeId } = city;
    openMetro(city, [10, 23], [78, 23]);
    const nearby = addBuilding(state, { at: [14, 21], type: 'industrial', people: 50 });
    addCommute(state, homeId, nearby, 50);
    runTrafficDay(state);
    const [far, near] = state.jobAssignments;
    if (!far || !near) throw new Error('缺少就业分配');
    expect(far.commuteMinutes).toBeGreaterThan(near.commuteMinutes);
    expect(listHomeCommutes(state, BALANCE_CONFIG_V1)).toEqual([
      {
        residentialId: homeId,
        commuters: 150,
        riders: 75,
        averageMinutes: Math.trunc((far.commuteMinutes * 100 + near.commuteMinutes * 50) / 150),
      },
    ]);
  });
});
