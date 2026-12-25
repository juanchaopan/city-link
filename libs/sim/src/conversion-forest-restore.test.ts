/** 占地上有楼的换环岛看广告提前完工：清掉的森林记在工程上，撤销和取消时恢复，窗口过了就不留。 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { ToggleIntersectionSuccess } from './action-types';
import { cancelConstruction, toggleIntersectionKind, undoLastAction } from './road-actions';
import { listRoundaboutTiles } from './roundabout-footprint';
import { addHouse, CENTER_TILE, createCrossCity } from './roundabout-test-kit';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { isForestCleared, setForestCleared, upsertConstruction } from './sim-state';
import type { CitySimState } from './sim-state';
import { hasForestAt, TERRAIN_SURFACE } from './terrain-view';
import { advance } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

const VACATE_SEC = 120;
const FOOTPRINT = listRoundaboutTiles(CENTER_TILE);

let city: TransitTestCity;
let conversion: ToggleIntersectionSuccess;
let moneyBefore: number;
let clearedBefore: number[];

function listCleared(state: CitySimState): number[] {
  return FOOTPRINT.filter((tile) => isForestCleared(state, tile));
}

function getWorkId(): number {
  const [id] = conversion.createdConstructionIds;
  if (id === undefined) throw new Error('没有开工');
  return id;
}

/** 看广告让换路口的工程马上完工。 */
function finishByAd(): void {
  const work = city.state.constructions.get(getWorkId());
  if (!work) throw new Error('工程不在了');
  upsertConstruction(city.state, { ...work, finishAt: city.now });
  advance(city, 0);
}

function reload({ state }: TransitTestCity): CitySimState {
  return loadCitySaveIntoState(decodeCitySave(encodeCitySave(exportCitySave(state)).bytes));
}

/** 占地全在森林里、角上有一栋楼的十字路口，其中一格以前就清过；换环岛动工 3 秒了。 */
beforeEach(() => {
  city = createCrossCity();
  for (const tile of FOOTPRINT) city.terrain.surface[tile] = TERRAIN_SURFACE.FOREST;
  addHouse(city, [41, 41]);
  setForestCleared(city.state, FOOTPRINT[0] ?? 0, true);
  moneyBefore = city.state.money;
  clearedBefore = listCleared(city.state);
  const result = toggleIntersectionKind(city.state, city.terrain, CENTER_TILE, city.now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  conversion = result;
  advance(city, 3);
});

describe('10 秒内看广告提前完工', () => {
  it('完工时清掉占地里全部森林', () => {
    expect(listCleared(city.state)).toEqual(clearedBefore);
    finishByAd();
    expect(listCleared(city.state)).toEqual(FOOTPRINT);
  });

  it('撤销时钱全退，只恢复这次清掉的格子，也不算进上报的清林格数', () => {
    finishByAd();
    expect(undoLastAction(city.state, conversion.undoRecord, city.now)).toMatchObject({
      ok: true,
      syncDelta: { rolledBackForestTiles: 0 },
    });
    expect(city.state.money).toBe(moneyBefore);
    expect(listCleared(city.state)).toEqual(clearedBefore);
    expect(hasForestAt(city.terrain, city.state.clearedForestBits, CENTER_TILE)).toBe(true);
  });

  it.each([true, false])('取消时钱全退，森林恢复；取消前重开过：%s', (isReloaded) => {
    finishByAd();
    const state = isReloaded ? reload(city) : city.state;
    expect(cancelConstruction(state, getWorkId(), city.now).ok).toBe(true);
    expect(state.money).toBe(moneyBefore);
    expect(listCleared(state)).toEqual(clearedBefore);
    expect(state.clearForestConstructionTiles.size).toBe(0);
  });

  it('重开以后又过了几帧，清掉的格子仍记着', () => {
    finishByAd();
    city = { ...city, state: reload(city) };
    advance(city, 1);
    expect(cancelConstruction(city.state, getWorkId(), city.now).ok).toBe(true);
    expect(listCleared(city.state)).toEqual(clearedBefore);
  });
});

describe('撤销窗口过了以后', () => {
  it.each([
    { how: '看广告提前完工', finish: finishByAd },
    { how: '等楼搬空完工', finish: () => undefined },
  ])('$how，不留清林的记录，存档里也没有', ({ finish }) => {
    finish();
    advance(city, VACATE_SEC);
    expect(listCleared(city.state)).toEqual(FOOTPRINT);
    expect(city.state.constructions.size).toBe(0);
    expect(city.state.clearForestConstructionTiles.size).toBe(0);
    expect(reload(city).clearForestConstructionTiles.size).toBe(0);
  });
});
