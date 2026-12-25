/** 服务端核对换环岛带来的清林额度：每个换法最多抵 25 格，撤销或取消就收回，攒不出多余的。 */

import type { SyncChanges, SyncConstruction, ZonePatch } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  cancelIds,
  createTamperedCity,
  makeRoad,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';

/** 两种换法、一格两车道和一格清林的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const SIGNAL_PRICE = 10_000;
const ROAD_TILE_PRICE = 4_000;
const CLEARING_PRICE = 1_500;
const FOOTPRINT_TILE_COUNT = 25;
const VACATE_MS = 120_000;
const FIRST_WORK_ID = 900;
/** 一条全在森林里的路，比一块占地的额度长 5 格。 */
const ROAD_LENGTH = 30;

/** 一座空城，第 10 行到第 40 行全是森林。 */
function createWoodedCity(): TamperedCity {
  const target = createTamperedCity();
  target.city.terrain.surface.fill(TERRAIN_SURFACE.FOREST, tileIndexOf(0, 10), tileIndexOf(0, 41));
  return target;
}

/** 第 `index` 个换路口工程，默认是占地上没有楼、当场换好的环岛。 */
function makeConversion(
  target: TamperedCity,
  index = 0,
  extra: Partial<SyncConstruction> = {},
): SyncConstruction {
  const id = FIRST_WORK_ID + 2 * index;
  return makeWork(target, id, id + 1, {
    kind: 'upgrade',
    toLevel: 0,
    paid: ROUNDABOUT_PRICE,
    ...extra,
  });
}

function convert(target: TamperedCity, index = 0, extra: Partial<SyncConstruction> = {}): void {
  report(target, { constructionsUpsert: [makeConversion(target, index, extra)] });
}

/** 第 `index` 条压着 30 格森林的路和它的工程。 */
function makeForestRoad(target: TamperedCity, index = 0): Partial<SyncChanges> {
  const id = 10 + 2 * index;
  const y = 12 + 2 * index;
  return {
    roadsUpsert: [makeRoad(id, 'two_lane', [20, y], [19 + ROAD_LENGTH, y])],
    constructionsUpsert: [makeWork(target, id + 1, id)],
  };
}

/** 上报一批以后服务端多收了多少钱。 */
function chargeFor(target: TamperedCity, changes: Partial<SyncChanges>): number {
  const before = target.net;
  report(target, changes);
  return before - target.net;
}

/** 修那条路时，除了路本身还收了几格清林费。 */
function countChargedForest(target: TamperedCity, index = 0): number {
  const charge = chargeFor(target, makeForestRoad(target, index));
  return (charge - ROAD_LENGTH * ROAD_TILE_PRICE) / CLEARING_PRICE;
}

describe('换环岛带来的清林额度', () => {
  it('没有换过环岛，每格都收清林费', () => {
    expect(countChargedForest(createWoodedCity())).toBe(ROAD_LENGTH);
  });

  it('一个换法最多抵 25 格，用完就没有了', () => {
    const target = createWoodedCity();
    convert(target);
    expect(target.net).toBe(-ROUNDABOUT_PRICE);
    expect(countChargedForest(target, 0)).toBe(ROAD_LENGTH - FOOTPRINT_TILE_COUNT);
    expect(countChargedForest(target, 1)).toBe(ROAD_LENGTH);
  });

  it('过了撤销窗口、工程记录清掉以后，额度还在', () => {
    const target = createWoodedCity();
    convert(target);
    wait(target, 60);
    report(target, {});
    expect(target.server.verified.constructions).toEqual([]);
    expect(countChargedForest(target)).toBe(ROAD_LENGTH - FOOTPRINT_TILE_COUNT);
  });

  it('换回红绿灯没有额度', () => {
    const target = createWoodedCity();
    convert(target, 0, { paid: SIGNAL_PRICE });
    expect(countChargedForest(target)).toBe(ROAD_LENGTH);
  });

  it('同一批里先换环岛、换回来再修路，和分开报收的钱一样', () => {
    const merged = createWoodedCity();
    const road = makeForestRoad(merged);
    report(merged, {
      ...road,
      constructionsUpsert: [
        ...(road.constructionsUpsert ?? []),
        makeConversion(merged, 0),
        makeConversion(merged, 1, { paid: SIGNAL_PRICE }),
      ],
    });
    const split = createWoodedCity();
    report(split, { constructionsUpsert: [makeConversion(split, 0)] }, { partsLeft: 2 });
    report(
      split,
      { constructionsUpsert: [makeConversion(split, 1, { paid: SIGNAL_PRICE })] },
      { partsLeft: 1 },
    );
    report(split, makeForestRoad(split));
    const chargedForest = ROAD_LENGTH - FOOTPRINT_TILE_COUNT;
    expect(merged.net).toBe(
      -(ROUNDABOUT_PRICE + SIGNAL_PRICE) -
        ROAD_LENGTH * ROAD_TILE_PRICE -
        chargedForest * CLEARING_PRICE,
    );
    expect(split.net).toBe(merged.net);
  });
});

describe('额度不能白得', () => {
  it('撤销后额度收回，钱全退', () => {
    const target = createWoodedCity();
    convert(target);
    report(target, cancelIds(FIRST_WORK_ID));
    expect(target.net).toBe(0);
    expect(countChargedForest(target)).toBe(ROAD_LENGTH);
  });

  it('等楼搬空时取消，按剩余工期退钱，额度全部收回', () => {
    const target = createWoodedCity();
    convert(target, 0, { finishAt: target.city.now + VACATE_MS });
    wait(target, 60);
    report(target, cancelIds(FIRST_WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE / 2);
    expect(countChargedForest(target)).toBe(ROAD_LENGTH);
  });

  it('反复换了又撤销，或者重复上报同一个工程，都攒不出额度', () => {
    const target = createWoodedCity();
    for (let index = 0; index < 5; index++) {
      convert(target, index);
      report(target, cancelIds(FIRST_WORK_ID + 2 * index));
    }
    expect(target.net).toBe(0);
    const work = makeConversion(target, 9);
    for (let times = 0; times < 5; times++) report(target, { constructionsUpsert: [work] });
    expect(target.net).toBe(-ROUNDABOUT_PRICE);
    expect(countChargedForest(target)).toBe(ROAD_LENGTH - FOOTPRINT_TILE_COUNT);
  });

  it('同一批里又换又取消，不留下额度', () => {
    const target = createWoodedCity();
    report(target, {
      constructionsUpsert: [makeConversion(target)],
      ...cancelIds(FIRST_WORK_ID),
    });
    expect(countChargedForest(target)).toBe(ROAD_LENGTH);
  });

  it('用掉额度再撤销换法，用掉的格数从退款里扣', () => {
    const target = createWoodedCity();
    convert(target);
    report(target, makeForestRoad(target));
    report(target, cancelIds(FIRST_WORK_ID));
    const honest = createWoodedCity();
    report(honest, makeForestRoad(honest));
    expect(target.net).toBe(honest.net);
    expect(countChargedForest(target, 1)).toBe(ROAD_LENGTH);
  });

  it('付的钱不对的换法没有额度', () => {
    const target = createWoodedCity();
    convert(target, 0, { paid: ROUNDABOUT_PRICE - 1 });
    expect(countChargedForest(target)).toBe(ROAD_LENGTH);
  });
});

/** 第 `y` 行森林上的一段低密度住宅区。 */
function makeZonePatch(y: number, count: number): ZonePatch {
  return { start: tileIndexOf(60, y), count, zone: 'residential', densityCap: 'low' };
}

/** 依次划这几块区，返回换过一次环岛比没换过少收了几格清林费。 */
function countWaivedForest(batches: readonly (readonly ZonePatch[])[]): number {
  const [withRoundabout, without] = [createWoodedCity(), createWoodedCity()];
  convert(withRoundabout);
  const sumCharges = (target: TamperedCity): number =>
    batches.reduce(
      (sum, zonePatches) => sum + chargeFor(target, { zonePatches: [...zonePatches] }),
      0,
    );
  return (sumCharges(without) - sumCharges(withRoundabout)) / CLEARING_PRICE;
}

describe('在环岛清过的格子上划区', () => {
  it('有额度时不收清林费', () => {
    expect(countWaivedForest([[makeZonePatch(30, 4)]])).toBe(4);
  });

  it('最多抵 25 格，一批报和拆成几批报一样', () => {
    const patches = [makeZonePatch(30, 4), makeZonePatch(32, 20), makeZonePatch(34, 16)];
    expect(countWaivedForest([patches])).toBe(FOOTPRINT_TILE_COUNT);
    expect(countWaivedForest(patches.map((patch) => [patch]))).toBe(FOOTPRINT_TILE_COUNT);
  });

  it('取消换法以后不再抵', () => {
    const target = createWoodedCity();
    convert(target);
    report(target, cancelIds(FIRST_WORK_ID));
    const zonePatches = [makeZonePatch(30, 4)];
    expect(chargeFor(target, { zonePatches })).toBe(chargeFor(createWoodedCity(), { zonePatches }));
  });
});
