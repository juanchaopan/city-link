/** 正常玩家换路口、撤销、取消，不管马上同步、断网攒着还是拆成几包，两端的钱都一分不差。 */

import type { SyncConstruction } from '@city-link/protocol';
import {
  estimateChangesBuildCostFloor,
  getIntersectionAtTile,
  isForestCleared,
  listRoundaboutTiles,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { splitSyncBatch } from '../net/sync-batch-split';
import { createEmptySyncChanges } from '../net/sync-changes';
import {
  agreed,
  clientSpent,
  compareBothEnds,
  createForestTerrain,
  createHonestCity,
  type HonestCity,
  makeHouse,
  mustDraw,
  pass,
  type Point,
  rectTiles,
  reopen,
} from './honest-player-test-kit';

/** 两种换法的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const SIGNAL_PRICE = 10_000;
const VACATE_SEC = 120;
/** 清一格森林的价格和工期。 */
const CLEARING_PRICE = 1_500;
const CLEARING_SEC = 3;
const ROAD_TILE_PRICE = 4_000;
const CENTER: Point = [40, 40];
const CENTER_TILE = tileIndexOf(...CENTER, SIM_MAP_SIZE);
const FOOTPRINT = listRoundaboutTiles(CENTER_TILE);
/** 占地里不在十字路上的格子。 */
const OFF_ROAD_TILE_COUNT = 16;
const HOUSE = makeHouse(9_000, [41, 41]);
const EAST_WEST: readonly [Point, Point] = [
  [30, 40],
  [50, 40],
];
const NORTH_SOUTH: readonly [Point, Point] = [
  [40, 30],
  [40, 50],
];
/** 从占地的一角往外修的路，只有第一格在占地里。 */
const CORNER_ROAD: readonly [Point, Point] = [
  [42, 38],
  [50, 38],
];
/** 离路口很远的一小片森林。 */
const FAR_WOOD: readonly [Point, Point] = [
  [60, 60],
  [61, 61],
];

/** 修好一个十字路口并同步，返回修路花的钱；`forest` 里的格子是森林。 */
async function createCrossCity(forest: readonly number[] = []) {
  const city = createHonestCity(createForestTerrain(forest));
  mustDraw(city, 'two_lane', EAST_WEST);
  mustDraw(city, 'two_lane', NORTH_SOUTH);
  pass(city, 60);
  await city.sync.syncNow();
  return { city, roadCost: clientSpent(city) };
}

/** 占地上还有一栋住宅。 */
async function createOccupiedCity(forest: readonly number[] = []) {
  const created = await createCrossCity(forest);
  upsertBuilding(created.city.session.getState(), HOUSE);
  return created;
}

/** 换一次路口，返回工程编号。 */
function convert({ controller, now }: HonestCity): number {
  const result = controller.toggleBuiltIntersectionKind(CENTER_TILE, now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.createdConstructionIds[0] ?? 0;
}

function kindOf({ session }: HonestCity) {
  return getIntersectionAtTile(session.getState(), CENTER_TILE)?.kind;
}

/** 占地里记成清过的森林有几格。 */
function countCleared({ session }: HonestCity): number {
  return FOOTPRINT.filter((tile) => isForestCleared(session.getState(), tile)).length;
}

/** 拆掉南北向的整条路，路口跟着消失。 */
function demolishCrossRoad({ controller, now }: HonestCity): void {
  const [[x0, y0], [x1, y1]] = NORTH_SOUTH;
  controller.selectTool('demolish');
  controller.selectDemolishRect({ x0, y0, x1, y1 });
  const result = controller.confirmDemolish(now);
  if (!result.ok) throw new Error(JSON.stringify(result));
}

describe('占地上没有楼', () => {
  it('换成环岛再换回来，每次都同步', async () => {
    const { city, roadCost } = await createCrossCity();
    convert(city);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + ROUNDABOUT_PRICE));
    pass(city, 20);
    expect(kindOf(city)).toBe('roundabout');
    convert(city);
    await city.sync.syncNow();
    pass(city, 20);
    await city.sync.syncNow();
    expect(kindOf(city)).toBe('signal');
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + ROUNDABOUT_PRICE + SIGNAL_PRICE));
  });

  it.each([true, false])('撤销时全额退回，动工时已经同步：%s', async (isSynced) => {
    const { city, roadCost } = await createCrossCity();
    convert(city);
    if (isSynced) await city.sync.syncNow();
    pass(city, 5);
    expect(city.controller.getActiveUndo(city.now)?.paid).toBe(ROUNDABOUT_PRICE);
    expect(city.controller.undoLast(city.now)).toMatchObject({ refunded: ROUNDABOUT_PRICE });
    await city.sync.syncNow();
    expect(kindOf(city)).toBe('signal');
    expect(compareBothEnds(city)).toEqual(agreed(roadCost));
  });

  it.each([true, false])('换回红绿灯以后撤销，又是环岛，换回时已经同步：%s', async (isSynced) => {
    const { city, roadCost } = await createCrossCity(FOOTPRINT);
    convert(city);
    await city.sync.syncNow();
    pass(city, 20);
    convert(city);
    if (isSynced) await city.sync.syncNow();
    pass(city, 5);
    expect(kindOf(city)).toBe('signal');
    expect(city.controller.undoLast(city.now)).toMatchObject({ refunded: SIGNAL_PRICE });
    await city.sync.syncNow();
    expect(kindOf(city)).toBe('roundabout');
    expect(countCleared(city)).toBe(FOOTPRINT.length);
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + ROUNDABOUT_PRICE));
  });

  it('断网时换来换去又修了路，联网后一次补发', async () => {
    const { city, roadCost } = await createCrossCity();
    convert(city);
    pass(city, 15);
    convert(city);
    pass(city, 15);
    convert(city);
    mustDraw(city, 'two_lane', [
      [60, 60],
      [69, 60],
    ]);
    pass(city, 300);
    await city.sync.syncNow();
    const spent = roadCost + 2 * ROUNDABOUT_PRICE + SIGNAL_PRICE + 10 * ROAD_TILE_PRICE;
    expect(compareBothEnds(city)).toEqual(agreed(spent));
  });
});

describe('占地上有楼', () => {
  it.each([true, false])('一直等到完工，施工时同步过：%s', async (isSynced) => {
    const { city, roadCost } = await createOccupiedCity();
    convert(city);
    if (isSynced) await city.sync.syncNow();
    pass(city, VACATE_SEC - 1);
    expect(kindOf(city)).toBe('signal');
    pass(city, 1);
    expect(kindOf(city)).toBe('roundabout');
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + ROUNDABOUT_PRICE));
  });

  it('点路口看到工地，气泡里的退款就是取消到账的钱，服务端也一样', async () => {
    const { city, roadCost } = await createOccupiedCity();
    const id = convert(city);
    await city.sync.syncNow();
    pass(city, 15);
    expect(city.controller.inspectTile(CENTER_TILE, city.now)).toMatchObject({
      kind: 'construction',
      constructionId: id,
      title: '路口换环岛',
      remainingMs: 105_000,
      estimatedCancelRefund: 52_500,
    });
    expect(city.controller.cancelConstructionSite(id, city.now)).toMatchObject({
      refunded: 52_500,
    });
    await city.sync.syncNow();
    expect(city.controller.inspectTile(CENTER_TILE, city.now)?.kind).toBe('intersection');
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + 7_500));
  });

  it('10 秒内撤销，楼和钱都恢复', async () => {
    const { city, roadCost } = await createOccupiedCity();
    convert(city);
    await city.sync.syncNow();
    pass(city, 10);
    expect(city.controller.undoLast(city.now).ok).toBe(true);
    await city.sync.syncNow();
    expect(city.session.getState().buildings.get(HOUSE.id)?.status).toBe('active');
    expect(compareBothEnds(city)).toEqual(agreed(roadCost));
  });

  it('完工那一帧整块占地一起闪', async () => {
    const { city } = await createOccupiedCity();
    convert(city);
    pass(city, VACATE_SEC - 1);
    city.now += 1_000;
    const { completedFlashes } = city.session.stepFrame(city.now);
    expect(completedFlashes.map(({ tiles }) => new Set(tiles))).toEqual([new Set(FOOTPRINT)]);
  });
});

describe('施工时把路拆到不足三条', () => {
  it.each([true, false])('按剩余工期退一次钱，拆路以前同步过：%s', async (isSynced) => {
    const { city, roadCost } = await createOccupiedCity(FOOTPRINT);
    const clearedByRoads = countCleared(city);
    convert(city);
    if (isSynced) await city.sync.syncNow();
    demolishCrossRoad(city);
    if (isSynced) await city.sync.syncNow();
    pass(city, 11);
    // 剩 109 秒，退 545 元
    const kept = ROUNDABOUT_PRICE - 54_500;
    await city.sync.syncNow();
    expect(kindOf(city)).toBeUndefined();
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + kept));

    pass(city, VACATE_SEC);
    await city.sync.syncNow();
    expect(city.session.getState().buildings.has(HOUSE.id)).toBe(false);
    expect(countCleared(city)).toBe(clearedByRoads);
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + kept));
  });

  it('撤销那次拆路，工程照常做完，不退钱', async () => {
    const { city, roadCost } = await createOccupiedCity();
    convert(city);
    demolishCrossRoad(city);
    await city.sync.syncNow();
    pass(city, 5);
    expect(city.controller.undoLast(city.now).ok).toBe(true);
    await city.sync.syncNow();
    pass(city, VACATE_SEC);
    await city.sync.syncNow();
    expect(kindOf(city)).toBe('roundabout');
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + ROUNDABOUT_PRICE));
  });
});

/** 把环岛占地的几个角用起来：修路、放公园、划区、长出住宅。 */
const DEVELOPMENTS: readonly ((city: HonestCity) => void)[] = [
  (city) => {
    mustDraw(city, 'two_lane', CORNER_ROAD);
  },
  (city) => {
    mustDraw(city, 'park', [
      [38, 38],
      [39, 39],
    ]);
  },
  (city) => {
    mustDraw(city, 'zone_residential', [
      [41, 41],
      [42, 42],
    ]);
  },
  (city) => {
    upsertBuilding(city.session.getState(), HOUSE);
    city.sync.enqueueLocalChanges({ changes: { buildingsUpsert: [HOUSE] } });
  },
];

/** 换成环岛、换回来，再把占地用起来；返回修好路口以后花的钱。 */
async function convertBackAndDevelop(forest: readonly number[], isSyncedEachStep: boolean) {
  const { city, roadCost } = await createCrossCity(forest);
  for (const step of [convert, convert, ...DEVELOPMENTS]) {
    step(city);
    if (isSyncedEachStep) await city.sync.syncNow();
    pass(city, 15);
  }
  pass(city, 300);
  await city.sync.syncNow();
  return { city, roadCost };
}

describe('占地里有森林', () => {
  it.each([true, false])(
    '换环岛、换回，再修路、放公园、划区长楼，都不再收清林费；每步都同步：%s',
    async (isSyncedEachStep) => {
      const bare = await convertBackAndDevelop([], isSyncedEachStep);
      const wooded = await convertBackAndDevelop(FOOTPRINT, isSyncedEachStep);
      const spent = clientSpent(bare.city) - bare.roadCost;
      expect(spent).toBeGreaterThan(ROUNDABOUT_PRICE + SIGNAL_PRICE);
      expect(compareBothEnds(bare.city)).toEqual(agreed(bare.roadCost + spent));
      expect(compareBothEnds(wooded.city)).toEqual(agreed(wooded.roadCost + spent));
      expect(wooded.city.server.verified.buildings.map(({ id }) => id)).toEqual([HOUSE.id]);
      expect(countCleared(wooded.city)).toBe(FOOTPRINT.length);
    },
  );

  it('撤销换环岛以后森林恢复，在上面修路照收清林费', async () => {
    const { city, roadCost } = await createCrossCity(FOOTPRINT);
    const clearedByRoads = countCleared(city);
    convert(city);
    expect(countCleared(city)).toBe(FOOTPRINT.length);
    await city.sync.syncNow();
    pass(city, 5);
    expect(city.controller.undoLast(city.now).ok).toBe(true);
    expect(countCleared(city)).toBe(clearedByRoads);
    await city.sync.syncNow();
    mustDraw(city, 'two_lane', CORNER_ROAD);
    pass(city, 60);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(roadCost + 9 * ROAD_TILE_PRICE + CLEARING_PRICE));
  });

  it('在清过的角上修路，同一批里又清了别处的林，撤销清林全额退钱', async () => {
    const { city, roadCost } = await createCrossCity([...FOOTPRINT, ...rectTiles(...FAR_WOOD)]);
    convert(city);
    pass(city, 20);
    convert(city);
    pass(city, 20);
    await city.sync.syncNow();
    mustDraw(city, 'two_lane', CORNER_ROAD);
    mustDraw(city, 'clear_forest', FAR_WOOD);
    await city.sync.syncNow();
    const spent = roadCost + ROUNDABOUT_PRICE + SIGNAL_PRICE + 9 * ROAD_TILE_PRICE;
    expect(compareBothEnds(city)).toEqual(agreed(spent + 4 * CLEARING_PRICE));
    pass(city, 5);
    expect(city.controller.undoLast(city.now)).toMatchObject({ refunded: 4 * CLEARING_PRICE });
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(spent));
  });
});

/** 画一条路但先不确认，新路口点成了环岛；返回点以前和以后的预览。 */
function draftWithRoundabout(city: HonestCity, [start, end]: readonly [Point, Point]) {
  const { controller } = city;
  controller.selectTool('two_lane');
  controller.beginStroke(...start);
  controller.updateStroke(...end);
  controller.endStroke();
  const readPlan = () => {
    const plan = controller.getSnapshot(city.now).roadPreview;
    if (!plan) throw new Error('没有预览');
    return plan;
  };
  const signal = readPlan();
  expect(controller.togglePreviewIntersectionKind(CENTER_TILE).kind).toBe('changed');
  return { signal, roundabout: readPlan() };
}

/** 只有东西向的路，南北向的画好了还没确认，路口点成了环岛。 */
async function draftRoundaboutRoad() {
  const city = createHonestCity(createForestTerrain(FOOTPRINT));
  mustDraw(city, 'two_lane', EAST_WEST);
  pass(city, 60);
  await city.sync.syncNow();
  return { city, spentBefore: clientSpent(city), ...draftWithRoundabout(city, NORTH_SOUTH) };
}

/** 从工地气泡里取消修路，到账的钱和气泡上写的一样。 */
function cancelRoadFromBubble({ controller, now }: HonestCity): void {
  const site = controller.inspectTile(tileIndexOf(40, 35, SIM_MAP_SIZE), now);
  if (site?.kind !== 'construction') throw new Error('没有工地');
  expect(controller.cancelConstructionSite(site.constructionId, now)).toMatchObject({
    refunded: site.estimatedCancelRefund,
  });
}

describe('修路时选环岛', () => {
  it('点成环岛，价钱和工期马上加上占地里的清林，点回来又减掉', async () => {
    const { city, signal, roundabout } = await draftRoundaboutRoad();
    expect(roundabout.totalCost - signal.totalCost).toBe(OFF_ROAD_TILE_COUNT * CLEARING_PRICE);
    expect(roundabout.buildDurationSec - signal.buildDurationSec).toBe(
      OFF_ROAD_TILE_COUNT * CLEARING_SEC,
    );
    city.controller.togglePreviewIntersectionKind(CENTER_TILE);
    expect(city.controller.getSnapshot(city.now).roadPreview?.totalCost).toBe(signal.totalCost);
  });

  it('到预览写的工期才变成环岛', async () => {
    const { city, roundabout } = await draftRoundaboutRoad();
    city.controller.confirmPreview(city.now);
    pass(city, roundabout.buildDurationSec - 1);
    expect(kindOf(city)).toBe('signal');
    pass(city, 1);
    expect(kindOf(city)).toBe('roundabout');
  });

  it.each([
    { how: '做完', act: () => undefined, kind: 'roundabout' },
    { how: '撤销', act: ({ controller, now }) => controller.undoLast(now), kind: undefined },
    { how: '取消', act: cancelRoadFromBubble, kind: undefined },
  ] satisfies { how: string; act: (city: HonestCity) => unknown; kind: string | undefined }[])(
    '确认后第 8 秒$how，两端一致',
    async ({ how, act, kind }) => {
      const { city, spentBefore, roundabout } = await draftRoundaboutRoad();
      const result = city.controller.confirmPreview(city.now);
      if (!result.ok) throw new Error(JSON.stringify(result));
      await city.sync.syncNow();
      expect(compareBothEnds(city)).toEqual(agreed(spentBefore + roundabout.totalCost));
      expect(countCleared(city)).toBe(FOOTPRINT.length);

      pass(city, 8);
      act(city);
      await city.sync.syncNow();
      const spent = how === '做完' ? spentBefore + roundabout.totalCost : spentBefore;
      expect(compareBothEnds(city)).toEqual(agreed(spent));
      pass(city, 300);
      await city.sync.syncNow();
      expect(kindOf(city)).toBe(kind);
      expect(compareBothEnds(city)).toEqual(agreed(spent));
    },
  );

  it('过了 10 秒再取消，路和清林各按自己的剩余工期退钱；取消前重开游戏，钱和森林都一样', async () => {
    const cancelAfter12Sec = async (isReopened: boolean) => {
      const { city, spentBefore, signal, roundabout } = await draftRoundaboutRoad();
      city.controller.confirmPreview(city.now);
      await city.sync.syncNow();
      pass(city, 12);
      if (isReopened) reopen(city);
      cancelRoadFromBubble(city);
      const cleared = FOOTPRINT.filter((tile) => isForestCleared(city.session.getState(), tile));
      await city.sync.syncNow();
      const keep = (paid: number, durationSec: number): number =>
        paid - Math.floor((paid * (durationSec - 12)) / durationSec);
      // 清林接在路后面，它的工期从动工一直算到全部做完
      const clearingKept = keep(OFF_ROAD_TILE_COUNT * CLEARING_PRICE, roundabout.buildDurationSec);
      const spent = spentBefore + keep(signal.totalCost, signal.buildDurationSec) + clearingKept;
      expect(compareBothEnds(city)).toEqual(agreed(spent));
      pass(city, 300);
      await city.sync.syncNow();
      expect(compareBothEnds(city)).toEqual(agreed(spent));
      return cleared;
    };
    const cleared = await cancelAfter12Sec(false);
    expect(cleared.length).toBeLessThan(FOOTPRINT.length);
    expect(await cancelAfter12Sec(true)).toEqual(cleared);
  });

  it('两条断头路相接的地方，从对面画过去再沿旧路多画几格，完工后是环岛', async () => {
    const city = createHonestCity(createForestTerrain(FOOTPRINT));
    mustDraw(city, 'two_lane', [EAST_WEST[0], CENTER]);
    mustDraw(city, 'two_lane', [NORTH_SOUTH[0], CENTER]);
    pass(city, 60);
    await city.sync.syncNow();
    const spentBefore = clientSpent(city);
    const { roundabout } = draftWithRoundabout(city, [NORTH_SOUTH[1], [40, 36]]);
    city.controller.confirmPreview(city.now);
    await city.sync.syncNow();
    pass(city, roundabout.buildDurationSec);
    await city.sync.syncNow();
    expect(kindOf(city)).toBe('roundabout');
    expect(compareBothEnds(city)).toEqual(agreed(spentBefore + roundabout.totalCost));
  });
});

/** 第 `index` 个当场换好的路口工程，两种价格轮着来。 */
function makeConversion(index: number): SyncConstruction {
  const id = 1_000 + 2 * index;
  return {
    id,
    objectId: id + 1,
    kind: 'upgrade',
    fromLevel: 0,
    toLevel: 0,
    paid: index % 2 === 0 ? ROUNDABOUT_PRICE : SIGNAL_PRICE,
    startedAt: 0,
    finishAt: 0,
    undoUntil: 10_000,
  };
}

const sumPaid = (works: readonly SyncConstruction[]): number =>
  works.reduce((sum, { paid }) => sum + paid, 0);

describe('一次同步拆成几包', () => {
  it('换路口的钱记在带这个工程的那一包', () => {
    const works = Array.from({ length: 40 }, (_, index) => makeConversion(index));
    const cost = sumPaid(works);
    const parts = splitSyncBatch({
      cityId: 'p1_1',
      draft: {
        configVersion: 1,
        moneyDelta: -cost,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: cost,
        xpDelta: 0,
        creditsApplied: 1,
        changes: { ...createEmptySyncChanges(), constructionsUpsert: works },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      baseBatchId: 'b1',
      sentAt: 0,
      maxRequestBytes: 3_000,
      estimateChangesBuildCost: (part) => estimateChangesBuildCostFloor(part),
    });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map(({ expenseReported }) => expenseReported)).toEqual(
      parts.map(({ changes }) => sumPaid(changes.constructionsUpsert)),
    );
    expect(parts.reduce((sum, { moneyDelta }) => sum + moneyDelta, 0)).toBe(-cost);
  });
});
