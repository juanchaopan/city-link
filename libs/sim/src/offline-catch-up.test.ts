import { beforeAll, describe, expect, it } from 'vitest';
import {
  beginCatchUp,
  catchUpHours,
  cloneCity,
  createCatchUpTestCity,
  placeFacility,
  runOnlineHours,
  saveCity,
  serverMsAt,
} from './catch-up-test-kit';
import type { CatchUpTestCity, CatchUpTestCityOptions } from './catch-up-test-kit';
import type { OfflineCatchUp } from './offline-catch-up';

/** 几座城要在线推进很多天才能对比，比单步的测试慢。 */
const COMPARE_TIMEOUT_MS = 60_000;

const SMALL_TOWN: CatchUpTestCityOptions = {
  level: 1,
  rows: 12,
  columns: 48,
  zones: ['residential', 'industrial', 'residential', 'commercial'],
  density: 'low',
};
const YOUNG_CITY: CatchUpTestCityOptions = { ...SMALL_TOWN, level: 3, rows: 20, columns: 60 };
const BUILT_UP_CITY: CatchUpTestCityOptions = {
  ...SMALL_TOWN,
  level: 4,
  rows: 8,
  columns: 30,
  density: 'medium',
};

function createCityAfter(options: CatchUpTestCityOptions, hours: number): CatchUpTestCity {
  const city = createCatchUpTestCity(options);
  runOnlineHours(city, hours);
  return city;
}

const sum = (values: readonly number[]): number => values.reduce((total, n) => total + n, 0);

/** 人口、岗位、有工作的人和各星级的楼数。 */
function measure({ state }: CatchUpTestCity): ReadonlyMap<string, number> {
  const buildings = [...state.buildings.values()];
  const countOfStar = (star: number): number => buildings.filter((b) => b.stars === star).length;
  return new Map([
    ['人口', sum(buildings.map((b) => sum(b.residentsByEdu)))],
    ['岗位', sum(buildings.map((b) => sum(b.jobsByStars)))],
    ['有工作的人', sum(state.jobAssignments.map((row) => row.count))],
    ['一星', countOfStar(1)],
    ['二星', countOfStar(2)],
    ['三星', countOfStar(3)],
    ['四星', countOfStar(4)],
  ]);
}

/** 同一座城离开以后补算，和一直在线推进相比，每一项相差都不超过 10%。 */
function expectCloseToOnline(city: CatchUpTestCity, hours: number): void {
  const online = cloneCity(city);
  const offline = cloneCity(city);
  runOnlineHours(online, hours, { isOffline: true });
  catchUpHours(offline, hours);
  const actual = measure(offline);
  for (const [name, expected] of measure(online)) {
    const got = actual.get(name) ?? 0;
    const message = `${name}：在线 ${String(expected)}，补算 ${String(got)}`;
    expect(Math.abs(got - expected) * 10, message).toBeLessThanOrEqual(expected);
  }
}

/** 一小步一小步地补，返回每一步以后的进度；到了该报时间的时候按 `elapsedMs` 报。 */
function runStepByStep(catchUp: OfflineCatchUp, elapsedMs?: number): number[] {
  const progress = [catchUp.progress];
  while (!catchUp.run(() => false)) {
    if (catchUp.needsPaceCheck && elapsedMs !== undefined) catchUp.reportElapsed(elapsedMs);
    progress.push(catchUp.progress);
  }
  return progress;
}

function expectNeverDecreasing(values: readonly number[]): void {
  expect(values).toEqual([...values].sort((a, b) => a - b));
}

let town: CatchUpTestCity;
beforeAll(() => {
  town = createCityAfter(SMALL_TOWN, 10);
}, COMPARE_TIMEOUT_MS);

describe('补算和一直在线推进相比', () => {
  it.each([11, 30, 72])(
    '正在长大的小镇离开 %i 个游戏小时，相差不超过 10%%',
    (hours) => {
      expectCloseToOnline(town, hours);
    },
    COMPARE_TIMEOUT_MS,
  );

  it(
    '有两种星级、还在长大的城市离开 3 天，相差不超过 10%',
    () => {
      expectCloseToOnline(createCityAfter(YOUNG_CITY, 24), 72);
    },
    COMPARE_TIMEOUT_MS,
  );

  it(
    '已经长满、升过密度的城市离开 5 天，相差不超过 10%',
    () => {
      expectCloseToOnline(createCityAfter(BUILT_UP_CITY, 120), 120);
    },
    COMPARE_TIMEOUT_MS,
  );

  it(
    '有工程在建的小镇离开 3 天，相差不超过 10%',
    () => {
      const city = cloneCity(town);
      placeFacility(city.state, ['public_service', 'elementarySchool'], [2, 20], 30 * 60);
      placeFacility(city.state, ['utility_plant', 'waterPlant'], [2, 30], 20 * 60);
      expectCloseToOnline(city, 72);
    },
    COMPARE_TIMEOUT_MS,
  );
});

describe('OfflineCatchUp', () => {
  it('一小步一小步地补，和一口气补完的存档逐字节相同；进度只增不减，补完才到 100', () => {
    const atOnce = cloneCity(town);
    const sliced = cloneCity(town);
    const whole = catchUpHours(atOnce, 60);
    const catchUp = beginCatchUp(sliced, 60);
    const progress = runStepByStep(catchUp);
    expect(progress.length).toBeGreaterThan(100);
    expectNeverDecreasing(progress);
    expect(Math.max(...progress)).toBeLessThan(100);
    expect(catchUp.progress).toBe(100);
    expect(catchUp.isDone).toBe(true);
    expect(saveCity(sliced)).toEqual(saveCity(atOnce));
    expect(catchUp.buildingChanges).toEqual(whole.buildingChanges);
  });

  it('不改钱、经验、账本和公共服务的等待期', () => {
    const city = cloneCity(town);
    const { state } = city;
    const snapshot = (): string =>
      JSON.stringify([
        [state.money, state.localNetSinceAck],
        [state.xp, state.xpTotal, state.xpLevelAt],
        state.recentHourlyLedger,
        state.serviceGrace,
      ]);
    const before = snapshot();
    expect(state.recentHourlyLedger.length).toBeGreaterThan(0);
    expect(state.xpTotal).toBeGreaterThan(0);
    catchUpHours(city, 60);
    expect(snapshot()).toBe(before);
  });

  it('住宅的满意度保持离开时的值，新长出来的从中间值开始', () => {
    const city = cloneCity(town);
    const { state } = city;
    const satisfactionOfHomes = (): Map<number, number | undefined> =>
      new Map(
        [...state.buildings.values()]
          .filter(({ type }) => type === 'residential')
          .map(({ id }) => [id, state.buildingRuntime.get(id)?.satisfaction]),
      );
    const before = satisfactionOfHomes();
    expect(new Set(before.values()).size).toBeGreaterThan(1);
    catchUpHours(city, 60);
    const after = satisfactionOfHomes();
    expect(after.size).toBeGreaterThan(before.size);
    for (const [id, satisfaction] of after) expect(satisfaction).toBe(before.get(id) ?? 500);
  });

  it('售出率固定在离开时的值，离开多久都一样；在线推进会变', () => {
    const saleRatesAfter = (run: (city: CatchUpTestCity) => void): unknown => {
      const city = cloneCity(town);
      run(city);
      return city.state.localMarketSnapshot.categorySaleRateBps;
    };
    const afterDay = saleRatesAfter((city) => catchUpHours(city, 1));
    expect(saleRatesAfter((city) => catchUpHours(city, 60))).toEqual(afterDay);
    const online = saleRatesAfter((city) => {
      runOnlineHours(city, 60);
    });
    expect(online).not.toEqual(afterDay);
  });

  it('补完停在回来的时刻，交通写成前一天的结果，当天的等下一个第 0 小时', () => {
    const city = cloneCity(town);
    const { state } = city;
    const departure = state.simTime;
    catchUpHours(city, 61.5);
    expect(state.simTime).toBe(departure + 61.5 * 60);
    expect(state.traffic.day).toBeNull();
    expect(state.traffic.published.routedTrips).toBeGreaterThan(0);
    // 离开时是第 10 小时，回来是第 71 小时，再过一个小时就是第 3 天的第 0 小时
    runOnlineHours(city, 1);
    expect(state.traffic.day?.dayIndex).toBe(3);
  });

  it('没跨过一个游戏小时的只推进时间', () => {
    const city = cloneCity(town);
    const reference = cloneCity(town);
    reference.state.simTime += 30;
    const catchUp = catchUpHours(city, 0.5);
    expect(catchUp.progress).toBe(100);
    expect(saveCity(city)).toEqual(saveCity(reference));
  });

  it(
    '新长出来和升了星的楼列在清单里，开工时刻都在离开以后、回来以前',
    () => {
      const city = createCityAfter({ ...YOUNG_CITY, rows: 8 }, 24);
      const { state } = city;
      const starsBefore = new Map([...state.buildings.values()].map((b) => [b.id, b.stars]));
      const departureMs = serverMsAt(state.simTime);
      const { newBuildingIds, starUpgradedIds } = catchUpHours(city, 72).buildingChanges;
      const returnMs = serverMsAt(state.simTime);

      expect(newBuildingIds.length).toBeGreaterThan(0);
      expect(starUpgradedIds.length).toBeGreaterThan(0);
      const idsWhere = (test: (id: number, stars: number) => boolean): number[] =>
        [...state.buildings.values()]
          .flatMap(({ id, stars }) => (test(id, stars) ? [id] : []))
          .sort((a, b) => a - b);
      expect(newBuildingIds).toEqual(idsWhere((id) => !starsBefore.has(id)));
      expect(starUpgradedIds).toEqual(
        idsWhere((id, stars) => stars > (starsBefore.get(id) ?? Infinity)),
      );
      for (const id of newBuildingIds) {
        const since = state.buildings.get(id)?.statusSince ?? 0;
        expect(since).toBeGreaterThan(departureMs);
        expect(since).toBeLessThanOrEqual(returnMs);
      }
    },
    COMPARE_TIMEOUT_MS,
  );
});

describe('玩家造的工程', () => {
  it.each([
    { name: '补算范围以内', awayHours: 60, buildSec: 20 * 60 },
    { name: '超出 30 天上限、被跳过的日子里', awayHours: 1_000, buildSec: 50 * 60 },
  ])(
    '$name完工的，按自己的完工时刻完成',
    ({ awayHours, buildSec }) => {
      const city = cloneCity(town);
      const { state } = city;
      const finishAt = serverMsAt(state.simTime + buildSec);
      const id = placeFacility(state, ['public_service', 'elementarySchool'], [2, 20], buildSec);
      const { events } = catchUpHours(city, awayHours);
      expect(state.facilities.get(id)?.status).toBe('active');
      expect(state.constructions.size).toBe(0);
      expect(events.filter(({ type }) => type === 'construction_completed')).toEqual([
        expect.objectContaining({ objectId: id, finishAt, durationSec: buildSec }),
      ]);
    },
    COMPARE_TIMEOUT_MS,
  );

  it('回来时还没到完工时刻的继续建', () => {
    const city = cloneCity(town);
    const { state } = city;
    const id = placeFacility(state, ['public_service', 'elementarySchool'], [2, 20], 100 * 60);
    catchUpHours(city, 60);
    expect(state.facilities.get(id)?.status).toBe('constructing');
    expect(state.constructions.size).toBe(1);
  });
});

describe('慢机型的退路', () => {
  it('做完 3 个日步时停一次等着报时间；不慢时和不报的结果相同', () => {
    const unreported = cloneCity(town);
    const reported = cloneCity(town);
    catchUpHours(unreported, 120);
    const catchUp = beginCatchUp(reported, 120);
    expect(catchUp.run(() => true)).toBe(false);
    expect(catchUp.needsPaceCheck).toBe(true);
    catchUp.reportElapsed(100);
    expect(catchUp.needsPaceCheck).toBe(false);
    expect(catchUp.run(() => true)).toBe(true);
    expect(saveCity(reported)).toEqual(saveCity(unreported));
  });

  it('太慢时缩短细算，走的小步变少，总小时数和回来的时刻不变', () => {
    const slow = cloneCity(town);
    const fast = cloneCity(town);
    const slowSteps = runStepByStep(beginCatchUp(slow, 120), 60_000);
    const fastSteps = runStepByStep(beginCatchUp(fast, 120), 100);
    expect(slowSteps.length).toBeLessThan(fastSteps.length);
    expectNeverDecreasing(slowSteps);
    expect(slow.state.simHourCount).toBe(fast.state.simHourCount);
    expect(slow.state.simTime).toBe(fast.state.simTime);
  });

  it('不到 3 个日步的不用报', () => {
    const catchUp = beginCatchUp(cloneCity(town), 60);
    while (!catchUp.run(() => false)) expect(catchUp.needsPaceCheck).toBe(false);
  });
});
