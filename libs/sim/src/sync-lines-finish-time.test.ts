import type { SyncChanges } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { connectServer, elapse, syncCity, verifyChanges } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import { createTransitTestCity, planMetro, startLine } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const ROUTE: readonly Point[] = [
  [50, 100],
  [80, 100],
];
const LONGER: readonly Point[] = [...ROUTE, [95, 115]];
const WORK_SEC = 600;
const AD_SEC = 300;

interface TestPair {
  readonly city: TransitTestCity;
  readonly server: ServerCity;
}

/** 新开一条地铁线，动工已经同步过。 */
function startNewLine(): TestPair {
  const city = createTransitTestCity();
  const server = connectServer(city);
  startLine(city, planMetro(city, ROUTE));
  syncCity(city, server);
  return { city, server };
}

/** 已有的地铁线正在延长，动工已经同步过。 */
function startLineEdit(): TestPair {
  const pair = startNewLine();
  const { city, server } = pair;
  elapse(city, WORK_SEC);
  syncCity(city, server);
  const [line] = server.verified.transitLines ?? [];
  if (line?.status !== 'active') throw new Error('地铁线没有完工');
  startLine(city, planMetro(city, LONGER, [], line.id));
  syncCity(city, server);
  return pair;
}

function lastWork({ verified }: ServerCity) {
  const work = verified.constructions.at(-1);
  if (!work) throw new Error('没有线路工程');
  return work;
}

/** 把在建的站、最近的工程和客户端手里的线路都报成 `finishAt` 完工。 */
function reportFinished(server: ServerCity, finishAt: number): Partial<SyncChanges> {
  return {
    objectsUpsert: server.verified.objects
      .filter(({ status }) => status === 'constructing')
      .map((station) => ({ ...station, status: 'active', finishAt })),
    transitLinesUpsert: (server.reported.transitLines ?? []).map((line) => ({
      ...line,
      status: 'active',
      finishAt,
    })),
    constructionsUpsert: [{ ...lastWork(server), finishAt }],
  };
}

describe('动工同步过以后再报提前完工', () => {
  const works = [
    { name: '新开的线', start: startNewLine, status: 'constructing' },
    { name: '改线', start: startLineEdit, status: 'upgrading' },
  ];

  it.each(works)('没看广告不认：$name', ({ start, status }) => {
    const { city, server } = start();
    const { id, finishAt } = lastWork(server);
    elapse(city, 60);
    const { audit, nextVerifiedState } = verifyChanges(
      city,
      server,
      reportFinished(server, city.now),
    );
    expect(audit.reasons).toContain('FINISH_AT_CLAMPED');
    expect(audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(nextVerifiedState.transitLines?.[0]?.status).toBe(status);
    expect(nextVerifiedState.constructions.find((c) => c.id === id)?.finishAt).toBe(finishAt);
  });

  it.each(works)('看了广告，提前的时间和广告给的一样长就收：$name', ({ start }) => {
    const { city, server } = start();
    const { id, startedAt } = lastWork(server);
    elapse(city, WORK_SEC - AD_SEC);
    const { audit, nextVerifiedState } = verifyChanges(
      city,
      server,
      reportFinished(server, startedAt + (WORK_SEC - AD_SEC) * 1000),
      { adSpeedups: { [id]: AD_SEC } },
    );
    expect(audit.reasons).not.toContain('FINISH_AT_CLAMPED');
    expect(audit.reasons).not.toContain('PREMATURE_COMPLETION');
    expect(nextVerifiedState.transitLines?.[0]).toMatchObject({
      status: 'active',
      path: server.reported.transitLines?.[0]?.path,
    });
  });

  it('照实再报一遍在建的工程，不算提前', () => {
    const { city, server } = startNewLine();
    const { constructions } = server.verified;
    const result = verifyChanges(city, server, { constructionsUpsert: constructions });
    expect(result.audit.reasons).toEqual([]);
    expect(result.nextVerifiedState.constructions).toEqual(constructions);
  });
});
