/** 正常玩家换路口、撤销、取消，不管马上同步、断网攒着还是拆成几包，两端的钱都一分不差。 */

import type { SyncBuilding, SyncConstruction } from '@city-link/protocol';
import {
  estimateChangesBuildCostFloor,
  getIntersectionAtTile,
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
  createHonestCity,
  type HonestCity,
  mustDraw,
  pass,
  type Point,
} from './honest-player-test-kit';

/** 两种换法的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const SIGNAL_PRICE = 10_000;
const VACATE_SEC = 120;
const CENTER: Point = [40, 40];
const CENTER_TILE = tileIndexOf(...CENTER, SIM_MAP_SIZE);
const HOUSE: SyncBuilding = {
  id: 9_000,
  type: 'residential',
  anchorX: 41,
  anchorY: 41,
  width: 2,
  depth: 2,
  doorRoadId: 0,
  category: 'res_low',
  variant: 1,
  styleSeed: 1,
  growthCount: 1,
  density: 'low',
  stars: 1,
  residentsByEdu: [24, 0, 0, 0],
  jobsByStars: [0, 0, 0, 0],
  status: 'active',
  statusSince: 0,
};

/** 修好一个十字路口并同步，返回修路花的钱。 */
async function createCrossCity() {
  const city = createHonestCity();
  mustDraw(city, 'two_lane', [
    [30, 40],
    [50, 40],
  ]);
  mustDraw(city, 'two_lane', [
    [40, 30],
    [40, 50],
  ]);
  pass(city, 20);
  await city.sync.syncNow();
  return { city, roadCost: clientSpent(city) };
}

/** 占地上还有一栋住宅。 */
async function createOccupiedCity() {
  const created = await createCrossCity();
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
    const spent = roadCost + 2 * ROUNDABOUT_PRICE + SIGNAL_PRICE + 40_000;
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
    expect(completedFlashes.map(({ tiles }) => new Set(tiles))).toEqual([
      new Set(listRoundaboutTiles(CENTER_TILE)),
    ]);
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
