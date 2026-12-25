/** 占地上还有楼在搬时不能再换；换回红绿灯以后还能撤销的这段时间，占地要空着，撤销才回得到环岛。 */

import { describe, expect, it } from 'vitest';
import type { ToggleIntersectionSuccess } from './action-types';
import { previewIntersectionConversion } from './intersection-actions';
import { isTileOpenForGrowth } from './open-tile';
import { cancelConstruction, toggleIntersectionKind, undoLastAction } from './road-actions';
import {
  addFacility,
  addHouse,
  CENTER,
  CENTER_TILE,
  createCrossCity,
  createRoundaboutCity,
  HOUSE_ID,
  kindAt,
} from './roundabout-test-kit';
import { exportCitySave, loadCitySaveIntoState } from './save-codec';
import { tileIndexOf } from './terrain-view';
import { advance, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const UNDO_SEC = 10;
const VACATE_SEC = 120;
const CORNER: Point = [41, 41];
const CORNER_TILE = tileIndexOf(...CORNER);

function convert({ state, terrain, now }: TransitTestCity): ToggleIntersectionSuccess {
  const result = toggleIntersectionKind(state, terrain, CENTER_TILE, now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

function previewFailure({ state, terrain }: TransitTestCity) {
  return previewIntersectionConversion(state, terrain, CENTER_TILE)?.failure;
}

describe('占地上的楼还在搬', () => {
  it('取消换环岛以后，楼搬完才能再换', () => {
    const city = createCrossCity();
    addHouse(city, CORNER);
    const [workId = 0] = convert(city).createdConstructionIds;
    advance(city, 15);
    expect(cancelConstruction(city.state, workId, city.now).ok).toBe(true);
    expect(city.state.buildings.get(HOUSE_ID)?.status).toBe('vacating');
    const { money } = city.state;
    expect(previewFailure(city)).toEqual({ ok: false, errorCode: 'INTERSECTION_BUSY' });
    expect(toggleIntersectionKind(city.state, city.terrain, CENTER_TILE, city.now).ok).toBe(false);
    expect(city.state.money).toBe(money);
    advance(city, VACATE_SEC);
    expect(previewFailure(city)).toBeUndefined();
  });
});

describe('换回红绿灯以后还能撤销时', () => {
  it('占地上不长楼，窗口一过就放开，候选格也重新找', () => {
    const city = createRoundaboutCity();
    convert(city);
    advance(city, UNDO_SEC);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(isTileOpenForGrowth(city.state, CORNER_TILE)).toBe(false);
    city.state.zoneCandidatesDirty = false;
    advance(city, 1);
    expect(isTileOpenForGrowth(city.state, CORNER_TILE)).toBe(true);
    expect(city.state.zoneCandidatesDirty).toBe(true);
  });

  it('重新打开游戏，窗口里照样不长楼', () => {
    const city = createRoundaboutCity();
    convert(city);
    const reloaded = loadCitySaveIntoState(exportCitySave(city.state));
    expect(isTileOpenForGrowth(reloaded, CORNER_TILE)).toBe(false);
  });

  it('第 10 秒撤销，路口变回环岛', () => {
    const city = createRoundaboutCity();
    const { undoRecord } = convert(city);
    advance(city, UNDO_SEC);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    advance(city, 0);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(previewFailure(city)).toBeUndefined();
  });

  it.each([
    {
      what: '放了公园',
      build: (city: TransitTestCity) => {
        addFacility(city, CORNER, { id: 700, kind: 'park', subtype: 'park' });
      },
    },
    {
      what: '修了别的路',
      build: (city: TransitTestCity) => {
        layRoad(city, [
          [42, 38],
          [50, 38],
        ]);
      },
    },
    {
      what: '有了楼',
      build: (city: TransitTestCity) => {
        addHouse(city, CORNER);
      },
    },
  ])('占地上$what，就不能再撤销或取消，路口留在红绿灯，钱不动', ({ build }) => {
    const city = createRoundaboutCity();
    const { undoRecord, createdConstructionIds } = convert(city);
    advance(city, 2);
    build(city);
    const { money } = city.state;
    expect(undoLastAction(city.state, undoRecord, city.now)).toEqual({
      ok: false,
      errorCode: 'UNDO_NOT_APPLICABLE',
    });
    expect(cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now)).toEqual({
      ok: false,
      errorCode: 'CONSTRUCTION_ALREADY_FINISHED',
    });
    expect(city.state.money).toBe(money);
    advance(city, 0);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(previewFailure(city)?.errorCode).not.toBe('INTERSECTION_BUSY');
  });

  it('朝中心直着接进来的新路不妨碍撤销', () => {
    const city = createRoundaboutCity();
    const { undoRecord } = convert(city);
    layRoad(city, [CENTER, [48, 32]]);
    advance(city, 1);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    advance(city, 0);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });
});
