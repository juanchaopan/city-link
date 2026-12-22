import { describe, expect, it } from 'vitest';
import {
  MAX_TRANSIT_LINES_PER_BATCH,
  MAX_TRANSIT_PATH_TILES,
  MAX_TRANSIT_STOPS_PER_LINE,
  syncChangesSchema,
  syncTransitLineSchema,
  type SyncChanges,
  type SyncTransitLine,
} from './index';

const MAP_WIDTH = 256;

/** 从 (0, y) 起向东 count 格的直线。 */
function eastPath(y: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => y * MAP_WIDTH + i);
}

function busLine(overrides: Partial<SyncTransitLine> = {}): SyncTransitLine {
  const path = eastPath(10, 12);
  return {
    id: 7,
    mode: 'bus',
    number: 1,
    loop: false,
    stops: [path[0] ?? 0, path[5] ?? 0, path[11] ?? 0],
    path,
    suspended: false,
    status: 'active',
    startedAt: 1_700_000_000_000,
    finishAt: 1_700_000_005_000,
    ...overrides,
  };
}

function changesWith(extra: Partial<SyncChanges>): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...extra,
  };
}

function accepts(line: SyncTransitLine): boolean {
  return syncTransitLineSchema.safeParse(line).success;
}

describe('公交和地铁线的同步格式', () => {
  it('接受公交线、暂停的公交线、环线和地铁线', () => {
    const bus = busLine();
    expect(syncTransitLineSchema.parse(bus)).toEqual(bus);
    expect(accepts(busLine({ suspended: true, path: [] }))).toBe(true);

    const square = [0, 1, 2, 258, 514, 513, 512, 256, 0];
    expect(accepts(busLine({ loop: true, stops: [0, 2, 514], path: square }))).toBe(true);

    // 地铁的站是锚点格，走向可以从站里别的格子穿过。
    expect(accepts(busLine({ mode: 'metro', stops: [9 * MAP_WIDTH, 9 * MAP_WIDTH + 10] }))).toBe(
      true,
    );
  });

  it('拒绝越界的编号、站数和走向长度', () => {
    expect(accepts(busLine({ id: 0 }))).toBe(false);
    expect(accepts(busLine({ number: 0 }))).toBe(false);
    expect(accepts(busLine({ number: 100 }))).toBe(false);
    expect(accepts(busLine({ stops: [2560] }))).toBe(false);
    expect(accepts(busLine({ stops: [2560, 65_536] }))).toBe(false);

    const longPath = eastPath(3, 40);
    expect(
      accepts(busLine({ path: longPath, stops: longPath.slice(0, MAX_TRANSIT_STOPS_PER_LINE) })),
    ).toBe(true);
    expect(
      accepts(
        busLine({ path: longPath, stops: longPath.slice(0, MAX_TRANSIT_STOPS_PER_LINE + 1) }),
      ),
    ).toBe(false);

    const zigzag = Array.from({ length: MAX_TRANSIT_PATH_TILES + 1 }, (_, i) => i % 2);
    const stops = [0, 1];
    expect(accepts(busLine({ path: zigzag.slice(1), stops: [1, 0] }))).toBe(true);
    expect(accepts(busLine({ path: zigzag, stops }))).toBe(false);
  });

  it('拒绝重复的站、不足 3 站的环线和早于开工的完工时刻', () => {
    expect(accepts(busLine({ stops: [2560, 2565, 2560] }))).toBe(false);
    expect(accepts(busLine({ loop: true, stops: [2560, 2571] }))).toBe(false);
    expect(accepts(busLine({ finishAt: 1_699_999_999_999 }))).toBe(false);
  });

  it('拒绝不相邻、漏站、站序颠倒和不该为空的走向', () => {
    expect(accepts(busLine({ path: [2560, 2562, 2565, 2571] }))).toBe(false);
    // 一行末格和下一行首格的索引相连，但在地图上不相邻。
    expect(accepts(busLine({ stops: [255, 256], path: [255, 256] }))).toBe(false);
    expect(accepts(busLine({ stops: [2560, 2571, 2565] }))).toBe(false);
    expect(accepts(busLine({ stops: [2560, 3000] }))).toBe(false);
    expect(accepts(busLine({ path: [] }))).toBe(false);
    expect(accepts(busLine({ suspended: true }))).toBe(false);
    expect(accepts(busLine({ mode: 'metro', suspended: true, path: [] }))).toBe(false);
  });

  it('增量负载可以不带线路字段，带时按条数上限检查', () => {
    const plain = changesWith({});
    expect(syncChangesSchema.parse(plain)).toEqual(plain);

    const full = changesWith({
      transitLinesUpsert: Array.from({ length: MAX_TRANSIT_LINES_PER_BATCH }, (_, i) =>
        busLine({ id: i + 1, number: i + 1 }),
      ),
      transitLinesRemove: Array.from({ length: MAX_TRANSIT_LINES_PER_BATCH }, (_, i) => i + 100),
    });
    expect(syncChangesSchema.parse(full)).toEqual(full);

    const tooManyUpserts = [...(full.transitLinesUpsert ?? []), busLine({ id: 90 })];
    const tooManyRemoves = [...(full.transitLinesRemove ?? []), 200];
    expect(
      syncChangesSchema.safeParse(changesWith({ transitLinesUpsert: tooManyUpserts })).success,
    ).toBe(false);
    expect(
      syncChangesSchema.safeParse(changesWith({ transitLinesRemove: tooManyRemoves })).success,
    ).toBe(false);
  });
});
