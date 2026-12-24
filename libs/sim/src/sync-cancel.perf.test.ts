/** 一批取消或拆除很多工程的耗时：和全城的规模成正比，不随取消的个数翻倍。 */

import type { SyncChanges, SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { fastestMs, logInfo } from './perf-test-kit';
import {
  cancelIds,
  createTamperedCity,
  makeFreeBus,
  makeRail,
  makeRoad,
  makeStation,
  makeWork,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { verifyChanges } from './sync-test-kit';
import type { VerifiedCityState } from './verified-codec';

const REPEATS = 3;
const LIMIT_MS = 1_000;
/** 一批最多能取消的个数。 */
const CANCEL_COUNT = 500;
const MAX_WORKS = 16_384;
const WORK_ID_BASE = 100_000;

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

function worksFor(tampered: TamperedCity, objectIds: readonly number[]): SyncConstruction[] {
  const finishAt = tampered.city.now + 3_600_000;
  return objectIds.map((id) =>
    makeWork(tampered, WORK_ID_BASE + id, id, { paid: 1_000_000, finishAt }),
  );
}

function cityWith(
  createState: (tampered: TamperedCity) => Partial<VerifiedCityState>,
): TamperedCity {
  const tampered = createTamperedCity();
  Object.assign(tampered.server.verified, createState(tampered));
  return tampered;
}

function measure(tampered: TamperedCity, changes: Partial<SyncChanges>): number {
  return fastestMs(
    REPEATS,
    () => tampered,
    ({ city, server }) => {
      verifyChanges(city, server, changes);
    },
  );
}

const cancelAll = cancelIds(...range(CANCEL_COUNT).map((id) => WORK_ID_BASE + id));

/** 每段 481 格、反复重叠，合起来接近全城铁轨的格数上限。 */
const FULL_OF_RAILS = cityWith((tampered) => {
  const ids = range(CANCEL_COUNT);
  const rails = ids.map((id) => {
    const y = 8 + (id % 200);
    return makeRail(id, [8, y], [247, y], [247, y + 1], [8, y + 1]);
  });
  return { rails, constructions: worksFor(tampered, ids) };
});

const FULL_OF_HIGHWAYS = cityWith((tampered) => {
  const ids = range(CANCEL_COUNT);
  const roads = ids.map((id) => {
    const y = 8 + (id % 200);
    return makeRoad(id, 'highway', [8, y], [247, y]);
  });
  return { roads, constructions: worksFor(tampered, ids) };
});

const FULL_OF_STATIONS = cityWith((tampered) => {
  const ids = range(4_000);
  const objects = ids.map((id) =>
    makeStation(tampered, id, [8 + (id % 100) * 2, 8 + Math.floor(id / 100) * 2]),
  );
  return { objects, constructions: worksFor(tampered, ids) };
});

const FULL_OF_LINE_WORKS = cityWith((tampered) => ({
  transitLines: range(20).map((id) => makeFreeBus(tampered, id, id)),
  constructions: worksFor(tampered, range(MAX_WORKS)).map((work, i) => ({
    ...work,
    objectId: 1 + (i % 20),
    kind: 'upgrade' as const,
  })),
}));

const FULL_OF_SHORT_RAILS = cityWith((tampered) => {
  const ids = range(MAX_WORKS);
  const rails = ids.map((id) => makeRail(id, [8 + (id % 200), 8 + Math.floor(id / 200)]));
  return { rails, constructions: worksFor(tampered, ids) };
});

describe('一批取消或拆除很多工程的耗时', () => {
  it.each([
    { name: '取消 500 段重叠的铁轨', city: FULL_OF_RAILS, changes: cancelAll },
    { name: '取消 500 段高速', city: FULL_OF_HIGHWAYS, changes: cancelAll },
    { name: '取消 500 座站', city: FULL_OF_STATIONS, changes: cancelAll },
    { name: '取消 500 个线路工程', city: FULL_OF_LINE_WORKS, changes: cancelAll },
    {
      name: '拆除 2,000 段铁轨',
      city: FULL_OF_SHORT_RAILS,
      changes: { railsRemove: range(2_000) },
    },
  ])('$name', ({ name, city, changes }) => {
    const idleMs = measure(city, {});
    const ms = measure(city, changes);
    logInfo(`${name}：${ms.toFixed(0)} ms，空请求 ${idleMs.toFixed(0)} ms`);
    expect(ms).toBeLessThan(LIMIT_MS);
  });
});
