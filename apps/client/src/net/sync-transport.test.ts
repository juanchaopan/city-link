import type {
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import { splitSyncBatch, type SyncBatchDraft } from './sync-batch-split';
import { createEmptySyncChanges } from './sync-changes';
import { createSyncQueue, type SyncQueue } from './sync-queue';

const CITY_ID = 'p1_1';

function makeDraft(
  changes: Partial<SyncChanges>,
  overrides: Partial<SyncBatchDraft> = {},
): SyncBatchDraft {
  return {
    configVersion: 1,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: { ...createEmptySyncChanges(), ...changes },
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function makeRail(id: number, length = 20): SyncRailSegment {
  return { id, tiles: Array.from({ length }, (_, i) => 40_000 + i), length };
}

function makeRoad(id: number, length = 20): SyncChanges['roadsUpsert'][number] {
  return { ...makeRail(id, length), grade: 'two_lane', elevated: false };
}

const WORK_PERIOD = { startedAt: 1_000, finishAt: 2_000 };

function makeLine(id: number, overrides: Partial<SyncTransitLine> = {}): SyncTransitLine {
  return {
    id,
    mode: 'metro',
    number: 1,
    loop: false,
    stops: [100, 110],
    path: [100, 101, 102],
    suspended: false,
    status: 'constructing',
    ...WORK_PERIOD,
    ...overrides,
  };
}

function makeStation(id: number): SyncFacilityObject {
  return {
    id,
    kind: 'metro_station',
    subtype: 'metro_station',
    level: 1,
    anchorX: id,
    anchorY: 1,
    width: 2,
    depth: 2,
    status: 'constructing',
    ...WORK_PERIOD,
  };
}

function makeConstruction(
  id: number,
  objectId: number,
  kind: SyncConstruction['kind'] = 'build',
): SyncConstruction {
  return {
    id,
    objectId,
    kind,
    fromLevel: 0,
    toLevel: 1,
    ...WORK_PERIOD,
    undoUntil: 11_000,
    paid: 500,
  };
}

function split(changes: Partial<SyncChanges>, maxRequestBytes: number): SyncChanges[] {
  return splitSyncBatch({
    cityId: CITY_ID,
    draft: makeDraft(changes),
    baseBatchId: 'b1',
    sentAt: 1_000,
    maxRequestBytes,
  }).map((part) => part.changes);
}

function createQueue(): SyncQueue {
  const store = new Map<string, string>();
  return createSyncQueue({
    cityId: CITY_ID,
    client: { syncCity: vi.fn() },
    storage: {
      get: (key) => store.get(key) ?? null,
      set: (key, value) => {
        store.set(key, value);
      },
      remove: (key) => {
        store.delete(key);
      },
    },
    getContext: () => ({ sessionId: null, syncSeq: 1, creditsApplied: 1 }),
  });
}

function cancelOf(...cancelledIds: number[]): Pick<SyncChanges, 'constructionsCancel'> {
  return { constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] } };
}

function idsFrom(start: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => start + i);
}

interface TidyCase {
  readonly name: string;
  readonly removeKey: 'roadsRemove' | 'railsRemove';
  readonly upsertKey: 'roadsUpsert' | 'railsUpsert';
  readonly merged: Partial<SyncChanges>;
}

const TIDY_CASES: readonly TidyCase[] = [
  {
    name: '道路',
    removeKey: 'roadsRemove',
    upsertKey: 'roadsUpsert',
    merged: { roadsUpsert: [makeRoad(1, 600)] },
  },
  {
    name: '铁轨',
    removeKey: 'railsRemove',
    upsertKey: 'railsUpsert',
    merged: { railsUpsert: [makeRail(1, 600)] },
  },
];

describe('拆包时消失的段和替换它们的段不分开', () => {
  const removedIds = idsFrom(1_000, 300);
  const stations = idsFrom(1, 45).map(makeStation);

  // 排在前面的设施移除占掉第一份的大半，后面的整理结果放不进剩下的地方
  const objectsRemove = idsFrom(5_000, 1_000);

  it.each(TIDY_CASES)('$name整理结果整组放进同一份', ({ removeKey, upsertKey, merged }) => {
    const parts = split(
      { objectsRemove, [removeKey]: removedIds, ...merged, objectsUpsert: stations },
      8_000,
    );

    const withRemoved = parts.filter((part) => part[removeKey].length > 0);
    expect(parts[0]?.[removeKey]).toEqual([]);
    expect(withRemoved.map((part) => part[removeKey].length)).toEqual([removedIds.length]);
    expect(withRemoved.map((part) => part[upsertKey].length)).toEqual([1]);
  });

  it('整组单独一份也放不下时，编号大的新段在前，移除在最后，一项不丢', () => {
    const railsUpsert = idsFrom(1, 30).map((id) => makeRail(id, 100));
    const parts = split({ railsRemove: removedIds, railsUpsert }, 6_000);

    const lastUpsert = parts.findLastIndex((part) => part.railsUpsert.length > 0);
    const firstRemove = parts.findIndex((part) => part.railsRemove.length > 0);
    expect(lastUpsert).toBeGreaterThan(0);
    expect(firstRemove).toBeGreaterThanOrEqual(lastUpsert);
    expect(parts.flatMap((part) => part.railsRemove)).toEqual(removedIds);
    expect(parts.flatMap((part) => part.railsUpsert)).toEqual([...railsUpsert].reverse());
  });

  it('线路排在路和站后面，每份不超过协议允许的条数', () => {
    const transitLinesUpsert = idsFrom(1, 60).map((id) => makeLine(id));
    const parts = split(
      { transitLinesUpsert, objectsUpsert: stations, roadsUpsert: [makeRoad(9)] },
      200_000,
    );

    expect(parts.map((part) => part.transitLinesUpsert?.length ?? 0)).toEqual([48, 12]);
    expect(parts[0]?.roadsUpsert).toHaveLength(1);
    expect(parts[0]?.objectsUpsert).toHaveLength(stations.length);
  });
});

describe('离线队列抵消铁轨和线路的撤销', () => {
  const PAID = { moneyDelta: -500, expenseReported: 500 };
  const newLine = {
    transitLinesUpsert: [makeLine(10)],
    objectsUpsert: [makeStation(11), makeStation(12)],
    constructionsUpsert: [makeConstruction(20, 10)],
  };
  const lineGone = { transitLinesRemove: [10], objectsRemove: [11, 12], ...cancelOf(20) };
  const splitRail = {
    railsRemove: [3],
    railsUpsert: [makeRail(10), makeRail(11)],
    constructionsUpsert: [makeConstruction(20, 11)],
  };

  it('还没发出的铁轨撤销后，整批消失', () => {
    const queue = createQueue();
    queue.enqueue(makeDraft(splitRail, PAID));
    const undone = { railsRemove: [10, 11], railsUpsert: [makeRail(3)], ...cancelOf(20) };

    expect(queue.enqueue(makeDraft(undone, { moneyDelta: 500 }))).toEqual([]);
    expect(queue.getPendingBatches()).toEqual([]);
  });

  it('撤销没有恢复被切掉的铁轨时，两批都要发', () => {
    const queue = createQueue();
    queue.enqueue(makeDraft(splitRail, PAID));
    queue.enqueue(makeDraft({ railsUpsert: [makeRail(12)], ...cancelOf(20) }, { moneyDelta: 500 }));

    expect(queue.getPendingBatches()).toHaveLength(2);
  });

  it('新线完工刷新后又撤销，建线和刷新两批都抵消', () => {
    const queue = createQueue();
    queue.enqueue(makeDraft(newLine, PAID));
    queue.enqueue(
      makeDraft({
        transitLinesUpsert: [makeLine(10, { status: 'active' })],
        objectsUpsert: newLine.objectsUpsert,
      }),
    );
    queue.enqueue(makeDraft(lineGone, { moneyDelta: 500 }));

    expect(queue.getPendingBatches()).toEqual([]);
  });

  it('只退一部分钱的取消，把新线和它的站从待发批次里去掉', () => {
    const queue = createQueue();
    queue.enqueue(makeDraft(newLine, PAID));
    queue.enqueue(makeDraft(lineGone, { moneyDelta: 300 }));

    const [batch, ...rest] = queue.getPendingBatches();
    expect(rest).toEqual([]);
    expect(batch?.moneyDelta).toBe(-200);
    expect(batch?.changes.transitLinesUpsert).toEqual([]);
    expect(batch?.changes.objectsUpsert).toEqual([]);
    expect(batch?.changes.constructionsUpsert).toEqual([]);
  });

  it('后面的批次改过同一条线时，不抵消', () => {
    const queue = createQueue();
    queue.enqueue(makeDraft(newLine));
    queue.enqueue(
      makeDraft({
        transitLinesUpsert: [makeLine(10, { stops: [100, 105, 110] })],
        constructionsUpsert: [makeConstruction(21, 10, 'upgrade')],
      }),
    );
    queue.enqueue(makeDraft(lineGone));

    expect(queue.getPendingBatches()).toHaveLength(3);
  });
});
