import { describe, expect, it } from 'vitest';
import { cancelConstruction } from './road-actions';
import { upsertConstruction } from './sim-state';
import { demolish } from './sync-ops-test-kit';
import {
  collectChanges,
  connectServer,
  elapse,
  rebuildVerified,
  syncCity,
  verifyChanges,
} from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import { tileIndexOf } from './terrain-view';
import { findMetroStationAtStop } from './transit-lines';
import {
  advance,
  createTransitTestCity,
  lineOf,
  openLine,
  planMetro,
  startLine,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const STATION_SEC = 600;
const FIRST: readonly Point[] = [
  [50, 100],
  [80, 100],
];
/** 和 1 号线停同样两座站，自己不用建站。 */
const SAME_STATIONS: readonly Point[] = FIRST;
const FAR: readonly Point[] = [
  [120, 100],
  [140, 100],
];
/** 从 1 号线东头往南开的线。 */
const SOUTHWARD: readonly Point[] = [
  [80, 100],
  [80, 130],
];

function areStationsBuilt(city: TransitTestCity, lineId: number): boolean {
  return lineOf(city, lineId).stops.every(
    (stop) => findMetroStationAtStop(city.state, stop)?.status === 'active',
  );
}

function syncAccepted(
  city: TransitTestCity,
  server: ServerCity,
  cancelledIds: readonly number[] = [],
): void {
  const { audit, nextMoney } = syncCity(city, server, cancelledIds);
  expect(audit.reasons).toEqual([]);
  expect(nextMoney).toBe(city.state.money);
}

/** 隔五分钟同步一次，每次都不纠偏。 */
function syncEveryFiveMinutes(city: TransitTestCity, server: ServerCity, times: number): void {
  for (let i = 0; i < times; i++) {
    elapse(city, 300);
    syncAccepted(city, server);
  }
}

describe('地铁线用到在建的站', () => {
  it('新线的工期不短于那座站剩下的时间，站建好才通车', () => {
    const city = createTransitTestCity();
    startLine(city, planMetro(city, FIRST));
    advance(city, 100);
    const plan = planMetro(city, SAME_STATIONS);
    expect(plan.newStationRects).toEqual([]);
    expect(plan.durationSec).toBe(STATION_SEC - 100);
    const { lineId } = startLine(city, plan);
    advance(city, STATION_SEC - 101);
    expect(lineOf(city, lineId).status).toBe('constructing');
    advance(city, 1);
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: false });
    expect(areStationsBuilt(city, lineId)).toBe(true);
  });

  it('不到一秒的零头也等', () => {
    const city = createTransitTestCity();
    startLine(city, planMetro(city, FIRST));
    city.now += 100_500;
    expect(planMetro(city, SAME_STATIONS).durationSec).toBe(STATION_SEC - 100);
  });

  it('改线接上在建的站也一样；站早就建好的不受影响', () => {
    const city = createTransitTestCity();
    const lineId = openLine(city, planMetro(city, FAR));
    startLine(city, planMetro(city, FIRST));
    advance(city, 60);
    const plan = planMetro(city, [[80, 100], ...FAR], [], lineId);
    expect(plan.durationSec).toBe(STATION_SEC - 60);
    startLine(city, plan);
    advance(city, plan.durationSec);
    expect(areStationsBuilt(city, lineId)).toBe(true);
    expect(planMetro(city, SAME_STATIONS).durationSec).toBeLessThan(STATION_SEC);
  });

  it('原来的线取消以后站接着建，新线仍等站建好才通车', () => {
    const city = createTransitTestCity();
    const first = startLine(city, planMetro(city, FIRST));
    advance(city, 100);
    const { lineId } = startLine(city, planMetro(city, SAME_STATIONS));
    advance(city, 100);
    expect(cancelConstruction(city.state, first.createdConstructionIds[0] ?? 0, city.now).ok).toBe(
      true,
    );
    advance(city, STATION_SEC - 201);
    expect(lineOf(city, lineId).status).toBe('constructing');
    advance(city, 1);
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: false });
    expect(areStationsBuilt(city, lineId)).toBe(true);
  });

  it('线提前完工而站还没建好时先不载客，站建好就开通', () => {
    const city = createTransitTestCity();
    startLine(city, planMetro(city, FIRST));
    const { lineId, createdConstructionIds } = startLine(city, planMetro(city, SAME_STATIONS));
    const work = city.state.constructions.get(createdConstructionIds[0] ?? 0);
    if (!work) throw new Error('没有工程');
    upsertConstruction(city.state, { ...work, finishAt: city.now + 60_000 });
    advance(city, 100);
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: true });
    advance(city, STATION_SEC - 100);
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: false });
  });
});

describe('服务端核对用到在建站的线', () => {
  function startShared() {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const first = startLine(city, planMetro(city, FIRST));
    syncAccepted(city, server);
    elapse(city, 100);
    syncAccepted(city, server);
    return { city, server, first };
  }

  it.each([0, 500])('多过 %d 毫秒再开新线，到通车都不纠偏，存档也能重建', (extraMs) => {
    const { city, server } = startShared();
    city.now += extraMs;
    const { lineId } = startLine(city, planMetro(city, SAME_STATIONS));
    syncAccepted(city, server);
    expect(() => rebuildVerified(city)).not.toThrow();
    for (const seconds of [250, 249, 1, 60]) {
      elapse(city, seconds);
      syncAccepted(city, server);
      const line = server.verified.transitLines?.find(({ id }) => id === lineId);
      expect(line?.status).toBe(lineOf(city, lineId).status);
      expect(line?.suspended).toBe(false);
    }
  });

  it('改线接上在建的站也不纠偏', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const { lineId } = startLine(city, planMetro(city, FAR));
    syncAccepted(city, server);
    syncEveryFiveMinutes(city, server, 3);
    startLine(city, planMetro(city, FIRST));
    syncAccepted(city, server);
    elapse(city, 60);
    startLine(city, planMetro(city, [[80, 100], ...FAR], [], lineId));
    syncAccepted(city, server);
    expect(() => rebuildVerified(city)).not.toThrow();
    syncEveryFiveMinutes(city, server, 3);
    expect(server.verified.transitLines?.map(({ status }) => status)).toEqual(['active', 'active']);
  });

  it('取消原来的线以后站接着建，不纠偏', () => {
    const { city, server, first } = startShared();
    startLine(city, planMetro(city, SAME_STATIONS));
    syncAccepted(city, server);
    elapse(city, 60);
    const result = cancelConstruction(city.state, first.createdConstructionIds[0] ?? 0, city.now);
    if (!result.ok) throw new Error(result.errorCode);
    syncAccepted(city, server, result.syncDelta.cancelledConstructionIds);
    syncEveryFiveMinutes(city, server, 2);
    expect(server.verified.transitLines).toHaveLength(1);
    expect(server.verified.transitLines?.[0]).toMatchObject({ status: 'active', suspended: false });
  });

  it('把工期报短、或者直接报通车，服务端都不认', () => {
    const { city, server } = startShared();
    const { lineId, createdConstructionIds } = startLine(city, planMetro(city, SAME_STATIONS));
    const line = lineOf(city, lineId);
    const work = city.state.constructions.get(createdConstructionIds[0] ?? 0);
    if (!work) throw new Error('没有工程');
    const readyAt = city.now + (STATION_SEC - 100) * 1_000;
    const finishAt = city.now + 240_000;
    const spent = { moneyDelta: city.state.money - server.money };
    const short = verifyChanges(
      city,
      server,
      { transitLinesUpsert: [{ ...line, finishAt }], constructionsUpsert: [{ ...work, finishAt }] },
      spent,
    );
    expect(short.audit.reasons).toEqual(['FINISH_AT_CLAMPED']);
    expect(short.nextVerifiedState.transitLines?.at(-1)?.finishAt).toBe(readyAt);
    expect(short.nextVerifiedState.constructions.at(-1)?.finishAt).toBe(readyAt);

    city.now += 280_000;
    const early = verifyChanges(
      city,
      server,
      { transitLinesUpsert: [{ ...line, finishAt, status: 'active' }] },
      spent,
    );
    expect(early.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(early.nextVerifiedState.transitLines?.at(-1)?.status).toBe('constructing');
  });
});

describe('在原处重建地铁站', () => {
  function rebuildStation() {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const { lineId } = startLine(city, planMetro(city, FIRST));
    syncAccepted(city, server);
    syncEveryFiveMinutes(city, server, 3);
    demolish(city, { tiles: [tileIndexOf(80, 100)] });
    syncAccepted(city, server);
    syncEveryFiveMinutes(city, server, 1);
    expect(lineOf(city, lineId).suspended).toBe(true);
    startLine(city, planMetro(city, SOUTHWARD));
    syncAccepted(city, server);
    return { city, server, lineId };
  }

  it('缺站暂停的线等新站建好才恢复，两端一致', () => {
    const { city, server, lineId } = rebuildStation();
    for (const suspended of [true, false]) {
      syncEveryFiveMinutes(city, server, 1);
      expect(lineOf(city, lineId).suspended).toBe(suspended);
      const verified = server.verified.transitLines?.find(({ id }) => id === lineId);
      expect(verified?.suspended).toBe(suspended);
    }
  });

  it('等站的时候改线，也不纠偏', () => {
    const { city, server, lineId } = rebuildStation();
    elapse(city, 60);
    startLine(city, planMetro(city, [[40, 100], ...FIRST], [[50, 100]], lineId));
    syncAccepted(city, server);
    syncEveryFiveMinutes(city, server, 4);
    expect(lineOf(city, lineId)).toMatchObject({ status: 'active', suspended: false });
  });
});

describe('防作弊', () => {
  it('改线时漏报工程，不能靠自己的新站算成暂停、躲掉维护费', () => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    const { lineId } = startLine(city, planMetro(city, FIRST));
    syncAccepted(city, server);
    syncEveryFiveMinutes(city, server, 3);
    startLine(city, planMetro(city, [...FIRST, [80, 130]], [], lineId));
    const changes = collectChanges(city, server);
    const { nextVerifiedState } = verifyChanges(city, server, {
      ...changes,
      constructionsUpsert: [],
    });
    expect(nextVerifiedState.transitLines?.[0]?.suspended).toBe(false);
    expect(nextVerifiedState.totals.hourlyMaintenanceFloor).toBeGreaterThanOrEqual(
      server.verified.totals.hourlyMaintenanceFloor,
    );
  });
});
