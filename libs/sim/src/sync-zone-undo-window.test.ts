/** 划区的撤销窗口：退的钱只含这一批真的付过的部分，由换环岛的额度抵掉的清林费不退。 */

import type { SyncChanges, ZonePatch } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { cancelIds, createTamperedCity, makeWork, report, wait } from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';

const ROUNDABOUT_PRICE = 60_000;
const FOREST_ROW = 30;
const BARE_ROW = 60;
const WINDOW_ID = 800;

/** 换过一个环岛的城市，第 30 行是森林；换环岛带来的额度够抵一段分区的清林费。 */
function createCityWithCredit(): TamperedCity {
  const target = createTamperedCity();
  const { surface } = target.city.terrain;
  surface.fill(TERRAIN_SURFACE.FOREST, tileIndexOf(0, FOREST_ROW), tileIndexOf(0, FOREST_ROW + 1));
  const conversion = { kind: 'upgrade', toLevel: 0, paid: ROUNDABOUT_PRICE } as const;
  report(target, { constructionsUpsert: [makeWork(target, 900, 901, conversion)] });
  return target;
}

function makePatch(y: number, zone: ZonePatch['zone']): ZonePatch {
  return { start: tileIndexOf(60, y), count: 4, zone, densityCap: 'low' };
}

/** 划一段住宅区，并开一个撤销窗口。 */
function zoneRow(target: TamperedCity, y: number, windowId: number): Partial<SyncChanges> {
  return {
    zonePatches: [makePatch(y, 'residential')],
    constructionsUpsert: [makeWork(target, windowId, windowId)],
  };
}

function undoRow(y: number, windowId: number): Partial<SyncChanges> {
  return { zonePatches: [makePatch(y, 'none')], ...cancelIds(windowId) };
}

describe('撤销由额度抵过清林费的划区', () => {
  it.each([WINDOW_ID, WINDOW_ID + 1])('窗口 %i 只退付过的钱', (windowId) => {
    const target = createCityWithCredit();
    report(target, zoneRow(target, BARE_ROW, WINDOW_ID));
    wait(target, 60);
    const { net } = target;
    report(target, zoneRow(target, FOREST_ROW, windowId));
    expect(target.net).toBeLessThan(net);
    report(target, undoRow(FOREST_ROW, windowId));
    expect(target.net).toBe(net);
  });

  it('没有额度时，付过的清林费照常退回', () => {
    const target = createTamperedCity();
    target.city.terrain.surface.fill(TERRAIN_SURFACE.FOREST);
    report(target, zoneRow(target, FOREST_ROW, WINDOW_ID));
    expect(target.net).toBeLessThan(0);
    report(target, undoRow(FOREST_ROW, WINDOW_ID));
    expect(target.net).toBe(0);
  });
});
