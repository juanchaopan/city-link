import type { SyncConstruction } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import type { ToggleIntersectionSuccess } from './action-types';
import { previewIntersectionConversion } from './intersection-actions';
import {
  cancelConstruction,
  commitDemolish,
  toggleIntersectionKind,
  undoLastAction,
} from './road-actions';
import { previewDemolish } from './road-planner';
import { findRoundaboutCovering, listRoundaboutTiles } from './roundabout-footprint';
import {
  addHouse,
  CENTER,
  CENTER_TILE,
  createCrossCity,
  createRoundaboutCity,
  HOUSE_ID,
  HOUSE_RESIDENTS,
  kindAt,
  planRoad,
  startRoad,
} from './roundabout-test-kit';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { upsertConstruction } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { advance, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

/** 两种换法的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const SIGNAL_PRICE = 10_000;
/** 住宅搬空要的秒数，也是占地上有楼时的工期。 */
const VACATE_SEC = 120;
const CORNER_TILE = tileIndexOf(42, 42);
const HOUSE_ANCHOR: Point = [41, 41];
/** 从路口往斜上方接出去的第五条路。 */
const FIFTH_LEG: readonly Point[] = [CENTER, [48, 32]];
/** 放在占地里、又压着第五条路的住宅；修路也要等它搬空。 */
const HOUSE_ON_FIFTH_LEG: Point = [42, 37];
/** 十字路口的南北向那条路上的一格；拆掉它就少了两条路。 */
const NORTH_SOUTH_TILE: Point = [40, 35];
const PICK_ROUNDABOUT = { [CENTER_TILE]: 'roundabout' } as const;

function toggle({ state, terrain, now }: TransitTestCity) {
  return toggleIntersectionKind(state, terrain, CENTER_TILE, now);
}

function mustToggle(city: TransitTestCity): ToggleIntersectionSuccess {
  const result = toggle(city);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

function conversionIdOf({ createdConstructionIds }: ToggleIntersectionSuccess): number {
  return createdConstructionIds[0] ?? 0;
}

/** 占地上有一栋住宅、已经按下换环岛的城市。 */
function createConvertingCity(city: TransitTestCity = createCrossCity()) {
  const house = addHouse(city, HOUSE_ANCHOR);
  const { money } = city.state;
  const conversion = mustToggle(city);
  return { city, house, money, conversion };
}

/** 接第五条路时选了环岛的城市；楼搬空以前路也没修好。 */
function createCityChoosingRoundabout() {
  const city = createCrossCity();
  addHouse(city, HOUSE_ON_FIFTH_LEG);
  const road = startRoad(city, planRoad(city, FIFTH_LEG, PICK_ROUNDABOUT));
  return { city, road, roadWorkId: road.createdConstructionIds[0] ?? 0 };
}

function demolishRoadAt(city: TransitTestCity, [x, y]: Point) {
  const roadSegmentIds = [city.state.groundRoadGrid[tileIndexOf(x, y)] ?? 0];
  const plan = previewDemolish(city.state, { roadSegmentIds });
  const result = commitDemolish(city.state, plan, city.now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

/** 看一次广告：工期少掉若干秒，最多减到现在。 */
function speedUp(city: TransitTestCity, constructionId: number, seconds: number): void {
  const work = city.state.constructions.get(constructionId);
  if (!work) throw new Error('没有这个工程');
  const finishAt = Math.max(city.now, work.finishAt - seconds * 1_000);
  upsertConstruction(city.state, { ...work, finishAt });
}

/** 存盘再读出来，城市换成读出来的那一份。 */
function reload(city: TransitTestCity): TransitTestCity {
  const { bytes } = encodeCitySave(exportCitySave(city.state));
  return { ...city, state: loadCitySaveIntoState(decodeCitySave(bytes)) };
}

describe('占地上没有楼时换路口', () => {
  it.each([
    { from: 'signal', to: 'roundabout', price: ROUNDABOUT_PRICE, create: createCrossCity },
    { from: 'roundabout', to: 'signal', price: SIGNAL_PRICE, create: createRoundaboutCity },
  ] as const)('$from 换成 $to 马上换好，过了撤销窗口工程消失', ({ from, to, price, create }) => {
    const city = create();
    const { money } = city.state;
    const conversion = mustToggle(city);
    expect(conversion).toMatchObject({
      previousKind: from,
      nextKind: to,
      cost: price,
      finishAt: city.now,
    });
    expect(city.state.money).toBe(money - price);
    const id = conversionIdOf(conversion);
    expect(city.state.constructions.get(id)).toEqual<SyncConstruction>({
      id,
      objectId: conversion.batchId,
      kind: 'upgrade',
      fromLevel: 0,
      toLevel: 0,
      paid: price,
      startedAt: city.now,
      finishAt: city.now,
      undoUntil: city.now + 10_000,
    });

    expect(advance(city, 0)).not.toContainEqual(
      expect.objectContaining({ type: 'construction_completed' }),
    );
    expect(kindAt(city, CENTER)).toBe(to);
    advance(city, 11);
    expect(kindAt(city, CENTER)).toBe(to);
    expect(city.state.constructions.size).toBe(0);
    expect(city.state.intersectionWorks.size).toBe(0);
  });

  it.each([
    { from: 'signal', create: createCrossCity },
    { from: 'roundabout', create: createRoundaboutCity },
  ] as const)('$from 换掉以后第 10 秒还能撤销，再晚就不行', ({ from, create }) => {
    const city = create();
    const { money } = city.state;
    const { undoRecord } = mustToggle(city);
    expect(undoLastAction(city.state, undoRecord, undoRecord.undoUntil + 1)).toEqual({
      ok: false,
      errorCode: 'UNDO_EXPIRED',
    });
    advance(city, 10);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    expect(city.state.money).toBe(money);
    advance(city, 0);
    expect(kindAt(city, CENTER)).toBe(from);
    expect(city.state.constructions.size).toBe(0);
  });

  it('换好以后不能再取消退钱', () => {
    const city = createCrossCity();
    const id = conversionIdOf(mustToggle(city));
    const { money } = city.state;
    expect(cancelConstruction(city.state, id, city.now + 10_001).ok).toBe(false);
    expect(city.state.money).toBe(money);
  });

  it('换过去马上又换回来，两次都收钱；依次撤销回到最初', () => {
    const city = createCrossCity();
    const { money } = city.state;
    const first = mustToggle(city);
    const second = mustToggle(city);
    expect(city.state.money).toBe(money - ROUNDABOUT_PRICE - SIGNAL_PRICE);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(undoLastAction(city.state, second.undoRecord, city.now).ok).toBe(true);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(undoLastAction(city.state, first.undoRecord, city.now).ok).toBe(true);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(city.state.money).toBe(money);
  });
});

describe('占地上有楼时换环岛', () => {
  it('工期 2 分钟，完工前一直是红绿灯；完工那一刻楼搬空、变成环岛', () => {
    const { city, money, conversion } = createConvertingCity();
    expect(city.state.money).toBe(money - ROUNDABOUT_PRICE);
    expect(conversion.finishAt).toBe(city.now + VACATE_SEC * 1_000);
    expect(city.state.buildings.get(HOUSE_ID)?.status).toBe('vacating');
    advance(city, VACATE_SEC - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBe(CENTER_TILE);

    const events = advance(city, 1);
    expect(events.filter(({ type }) => type === 'construction_completed')).toEqual([
      expect.objectContaining({ constructionId: conversionIdOf(conversion) }),
    ]);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBe(CENTER_TILE);
  });

  it('离线很久以后一次补上，也是环岛', () => {
    const { city } = createConvertingCity();
    advance(city, 86_400);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(city.state.constructions.size).toBe(0);
  });

  it('10 秒内撤销：全额退钱，楼恢复原样，占地放开', () => {
    const { city, house, money, conversion } = createConvertingCity();
    advance(city, 10);
    expect(undoLastAction(city.state, conversion.undoRecord, city.now).ok).toBe(true);
    expect(city.state.money).toBe(money);
    advance(city, VACATE_SEC);
    expect(city.state.buildings.get(HOUSE_ID)).toMatchObject({
      status: 'active',
      residentsByEdu: house.residentsByEdu,
    });
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
  });

  it('剩 1 分 45 秒时取消退 525 元，楼照样搬走，路口留在红绿灯', () => {
    const { city, money, conversion } = createConvertingCity();
    advance(city, 15);
    expect(cancelConstruction(city.state, conversionIdOf(conversion), city.now)).toMatchObject({
      ok: true,
      refunded: 52_500,
      fullRefund: false,
    });
    expect(city.state.money).toBe(money - 7_500);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    advance(city, VACATE_SEC - 15);
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(kindAt(city, CENTER)).toBe('signal');
  });

  it('退款向下取整', () => {
    const { city, conversion } = createConvertingCity();
    const at = city.now + 100_001;
    expect(cancelConstruction(city.state, conversionIdOf(conversion), at)).toMatchObject({
      refunded: 9_999,
    });
  });

  it('加速到比楼搬空还早时，工程先完工，楼搬空那一刻才成为环岛', () => {
    const { city, conversion } = createConvertingCity();
    advance(city, 20);
    speedUp(city, conversionIdOf(conversion), 3_600);
    advance(city, 0);
    expect(city.state.constructions.size).toBe(0);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(toggle(city)).toEqual({ ok: false, errorCode: 'INTERSECTION_BUSY' });
    advance(city, VACATE_SEC - 20);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('施工时再按一次不收钱，也不多开工程', () => {
    const { city } = createConvertingCity();
    const { money } = city.state;
    advance(city, 5);
    expect(toggle(city)).toEqual({ ok: false, errorCode: 'INTERSECTION_BUSY' });
    expect(city.state.money).toBe(money);
    expect(city.state.constructions.size).toBe(1);
  });
});

describe('按下时重新判断', () => {
  it('放不下时说明原因，不收钱，也不动楼', () => {
    const city = createCrossCity();
    addHouse(city, [38, 38]);
    city.terrain.surface[CORNER_TILE] = TERRAIN_SURFACE.LAKE;
    const { money } = city.state;
    const failure = toggle(city);
    expect(failure).toMatchObject({ ok: false, errorCode: 'ROUNDABOUT_BLOCKED' });
    expect(!failure.ok && failure.siteReason).toBeTruthy();
    expect(city.state.money).toBe(money);
    expect(city.state.buildings.get(HOUSE_ID)?.status).toBe('active');
    expect(city.state.constructions.size).toBe(0);
  });

  it('差一分钱就换不成，刚好够可以', () => {
    const city = createCrossCity();
    city.state.money = ROUNDABOUT_PRICE - 1;
    expect(toggle(city)).toEqual({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: ROUNDABOUT_PRICE,
      shortfall: 1,
    });
    city.state.money = ROUNDABOUT_PRICE;
    expect(toggle(city).ok).toBe(true);
    expect(city.state.money).toBe(0);
  });

  it('不是路口的格子没有换法', () => {
    const { state, terrain, now } = createCrossCity();
    const roadTile = tileIndexOf(45, 40);
    expect(previewIntersectionConversion(state, terrain, roadTile)).toBeUndefined();
    expect(toggleIntersectionKind(state, terrain, roadTile, now)).toEqual({
      ok: false,
      errorCode: 'INTERSECTION_NOT_FOUND',
    });
  });

  it('预览给出价格、占地、要拆的楼和要搬走的人，而且不改城市', () => {
    const city = createCrossCity();
    addHouse(city, HOUSE_ANCHOR);
    const before = exportCitySave(city.state);
    expect(previewIntersectionConversion(city.state, city.terrain, CENTER_TILE)).toEqual({
      tileIndex: CENTER_TILE,
      currentKind: 'signal',
      nextKind: 'roundabout',
      cost: ROUNDABOUT_PRICE,
      footprintTiles: listRoundaboutTiles(CENTER_TILE),
      expropriatedBuildingIds: [HOUSE_ID],
      expropriatedPopulation: HOUSE_RESIDENTS,
    });
    expect(listRoundaboutTiles(CENTER_TILE)).toHaveLength(25);
    expect(exportCitySave(city.state)).toEqual(before);
  });
});

describe('换路口期间拆路', () => {
  it('五条路拆到剩三条，照常完工', () => {
    const fiveLegs = createCrossCity();
    layRoad(fiveLegs, FIFTH_LEG);
    const { city } = createConvertingCity(fiveLegs);
    demolishRoadAt(city, NORTH_SOUTH_TILE);
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('signal');
    advance(city, VACATE_SEC - 60);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('不足三条路时按取消处理：退剩余工期的钱，占地放开，楼照样搬走，只退一次', () => {
    const { city, money, conversion } = createConvertingCity();
    const constructionId = conversionIdOf(conversion);
    demolishRoadAt(city, NORTH_SOUTH_TILE);
    // 剩 109 秒，退 545 元
    expect(advance(city, 11)).toContainEqual({
      type: 'conversion_cancelled',
      constructionId,
      refunded: 54_500,
    });
    const moneyAfterRefund = money - ROUNDABOUT_PRICE + 54_500;
    expect(city.state.money).toBe(moneyAfterRefund);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(city.state.constructions.has(constructionId)).toBe(false);
    expect(city.state.intersectionWorks.size).toBe(0);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    expect(cancelConstruction(city.state, constructionId, city.now).ok).toBe(false);
    expect(undoLastAction(city.state, conversion.undoRecord, city.now).ok).toBe(false);

    advance(city, VACATE_SEC);
    expect(city.state.money).toBe(moneyAfterRefund);
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(city.state.intersectionOverrides.size).toBe(0);
  });

  it('当场换好的环岛，拆路后不退钱', () => {
    const city = createCrossCity();
    mustToggle(city);
    const { money } = city.state;
    demolishRoadAt(city, NORTH_SOUTH_TILE);
    expect(advance(city, 11).map(({ type }) => type)).not.toContain('conversion_cancelled');
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(city.state.money).toBe(money);
  });

  it('撤销拆路以后工程继续', () => {
    const { city, money } = createConvertingCity();
    const { undoRecord } = demolishRoadAt(city, NORTH_SOUTH_TILE);
    advance(city, 5);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    advance(city, VACATE_SEC - 5);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(city.state.money).toBe(money - ROUNDABOUT_PRICE);
  });
});

describe('换路口和修路交叉', () => {
  it.each(['撤销', '取消'] as const)('换环岛时接上的路被%s，环岛照常完工', (revert) => {
    const { city } = createConvertingCity();
    const road = startRoad(city, planRoad(city, FIFTH_LEG));
    advance(city, 5);
    const result =
      revert === '撤销'
        ? undoLastAction(city.state, road.undoRecord, city.now)
        : cancelConstruction(city.state, road.createdConstructionIds[0] ?? 0, city.now);
    expect(result.ok).toBe(true);
    advance(city, VACATE_SEC - 5);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it.each([
    { how: '撤销', seconds: 5 },
    { how: '取消', seconds: 11 },
  ])('接第五条路时选了环岛，第 $seconds 秒 $how 修路，恢复成红绿灯', ({ how, seconds }) => {
    const { city, road, roadWorkId } = createCityChoosingRoundabout();
    advance(city, seconds);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBe(CENTER_TILE);
    const result =
      how === '撤销'
        ? undoLastAction(city.state, road.undoRecord, city.now)
        : cancelConstruction(city.state, roadWorkId, city.now);
    expect(result.ok).toBe(true);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    advance(city, VACATE_SEC);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(city.state.intersectionOverrides.size).toBe(0);
  });

  it('修路时选了环岛、又付钱换回红绿灯：取消修路仍是红绿灯，撤销换法也不会变回环岛', () => {
    const city = createCrossCity();
    const road = startRoad(city, planRoad(city, FIFTH_LEG, PICK_ROUNDABOUT));
    advance(city, 1);
    const conversion = mustToggle(city);
    expect(conversion.nextKind).toBe('signal');
    expect(cancelConstruction(city.state, road.createdConstructionIds[0] ?? 0, city.now).ok).toBe(
      true,
    );
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(undoLastAction(city.state, conversion.undoRecord, city.now).ok).toBe(true);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
  });

  it('换成环岛再接路，先撤销修路还是环岛，再撤销换法回到红绿灯，钱全部退回', () => {
    const city = createCrossCity();
    const { money } = city.state;
    const conversion = mustToggle(city);
    const road = startRoad(city, planRoad(city, FIFTH_LEG));
    advance(city, 2);
    expect(undoLastAction(city.state, road.undoRecord, city.now).ok).toBe(true);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(undoLastAction(city.state, conversion.undoRecord, city.now).ok).toBe(true);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(city.state.money).toBe(money);
  });
});

describe('换路口的存档', () => {
  it('施工到一半重新打开，照样占地、完工', () => {
    const { city } = createConvertingCity();
    advance(city, 30);
    const reloaded = reload(city);
    expect(reloaded.state.intersectionWorks).toEqual(city.state.intersectionWorks);
    expect(findRoundaboutCovering(reloaded.state, CORNER_TILE)).toBe(CENTER_TILE);
    advance(reloaded, VACATE_SEC - 31);
    expect(kindAt(reloaded, CENTER)).toBe('signal');
    advance(reloaded, 1);
    expect(kindAt(reloaded, CENTER)).toBe('roundabout');
  });

  it('重新打开后取消修路，路口恢复成修路以前的类型', () => {
    const { city, roadWorkId } = createCityChoosingRoundabout();
    advance(city, 11);
    const reloaded = reload(city);
    expect(cancelConstruction(reloaded.state, roadWorkId, reloaded.now).ok).toBe(true);
    advance(reloaded, VACATE_SEC);
    expect(kindAt(reloaded, CENTER)).toBe('signal');
  });

  it('工程已经不在的记录读档时略去；没有记录时不写这一段', () => {
    const { city } = createConvertingCity();
    const orphaned = { ...exportCitySave(city.state), constructions: [] };
    expect(loadCitySaveIntoState(orphaned).intersectionWorks.size).toBe(0);
    expect(exportCitySave(createCrossCity().state)).not.toHaveProperty('intersectionWorks');
  });
});
