import type { SyncChanges, SyncTransitLine } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { changesNeedTerrain, hasBaselineChangesData } from './city-sync-changes';

const NO_CHANGES: SyncChanges = {
  ...{ zonePatches: [], buildingsUpsert: [], buildingsRemove: [], roadsUpsert: [] },
  ...{ roadsRemove: [], railsUpsert: [], railsRemove: [], objectsUpsert: [], objectsRemove: [] },
  ...{ constructionsUpsert: [], clearedForestTiles: 0, opLogCount: 0, opLogDigest: '' },
  constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
};

const RAIL = { id: 7, tiles: [300, 301], length: 2 };
const BUS_LINE: SyncTransitLine = {
  ...{ id: 8, mode: 'bus', number: 1, stops: [300, 305], loop: false, path: [], suspended: true },
  ...{ status: 'active', startedAt: 0, finishAt: 0 },
};

describe('同步改动需要准备的数据', () => {
  it.each<{ name: string; changes: Partial<SyncChanges> }>([
    { name: '只铺铁轨', changes: { railsUpsert: [RAIL] } },
    { name: '只拆铁轨', changes: { railsRemove: [RAIL.id] } },
    { name: '只拆路', changes: { roadsRemove: [1] } },
    { name: '只拆设施', changes: { objectsRemove: [1] } },
    {
      name: '只取消工程',
      changes: {
        constructionsCancel: { cancelledIds: [1], clientCancelledBorderConstructionIds: [] },
      },
    },
    { name: '只清林', changes: { clearedForestTiles: 1 } },
  ])('$name，要读地形', ({ changes }) => {
    expect(changesNeedTerrain({ ...NO_CHANGES, ...changes })).toBe(true);
  });

  it('没有改动或只改线路，不读地形', () => {
    expect(changesNeedTerrain(NO_CHANGES)).toBe(false);
    expect(changesNeedTerrain({ ...NO_CHANGES, transitLinesUpsert: [BUS_LINE] })).toBe(false);
  });

  it('只有铁轨或只有线路，也算有城市内容，可以重建基线', () => {
    expect(hasBaselineChangesData(NO_CHANGES)).toBe(false);
    expect(hasBaselineChangesData({ ...NO_CHANGES, railsUpsert: [RAIL] })).toBe(true);
    expect(hasBaselineChangesData({ ...NO_CHANGES, transitLinesUpsert: [BUS_LINE] })).toBe(true);
  });
});
