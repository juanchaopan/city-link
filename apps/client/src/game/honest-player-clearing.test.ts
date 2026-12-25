/** 环岛占地里有森林时，正常玩家先取消前面的路、看广告加速，再取消或撤销，两端的钱都一分不差。 */

import {
  allocateObjectId,
  isForestCleared,
  listRoundaboutTiles,
  setForestCleared,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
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
  watchAd,
} from './honest-player-test-kit';

const CENTER: Point = [40, 40];
const CENTER_TILE = tileIndexOf(...CENTER);
const FOOTPRINT = listRoundaboutTiles(CENTER_TILE);
const EAST_WEST: readonly [Point, Point] = [
  [30, 40],
  [50, 40],
];
const NORTH_SOUTH: readonly [Point, Point] = [
  [40, 30],
  [40, 50],
];
/** 斜着接进中心的路，压着占地里两格清过的林。 */
const DIAGONAL_LEG: readonly [Point, Point] = [[48, 32], CENTER];
/** 从占地的一角竖着往外修的路。 */
const CORNER_ROAD: readonly [Point, Point] = [
  [42, 36],
  [42, 39],
];

/** 占地里全是森林，修好了这几条路的城市。 */
async function createWoodedCity(
  ...roads: readonly (readonly [Point, Point])[]
): Promise<HonestCity> {
  const city = createHonestCity(createForestTerrain(FOOTPRINT));
  for (const road of roads) mustDraw(city, 'two_lane', road);
  pass(city, 60);
  await city.sync.syncNow();
  return city;
}

/** 划一块住宅区，长出一栋住宅。 */
async function growHouse(city: HonestCity, anchor: Point): Promise<void> {
  const end: Point = [anchor[0] + 1, anchor[1] + 1];
  mustDraw(city, 'zone_residential', [anchor, end]);
  pass(city, 11);
  const state = city.session.getState();
  const house = makeHouse(allocateObjectId(state), anchor);
  for (const tile of rectTiles(anchor, end)) setForestCleared(state, tile);
  upsertBuilding(state, house);
  city.sync.enqueueLocalChanges({ changes: { buildingsUpsert: [house] } });
  await city.sync.syncNow();
  expect(city.server.verified.buildings).toHaveLength(1);
}

/** 只有东西向一条路的城市；`hasHouse` 时南北向要经过的地方有一栋楼。 */
async function createStreetCity(hasHouse: boolean): Promise<HonestCity> {
  const city = await createWoodedCity(EAST_WEST);
  if (hasHouse) await growHouse(city, [40, 38]);
  return city;
}

/** 修南北向的路，新路口选成环岛；返回修路和清林的工程编号，还没有上报。 */
function startRoundaboutRoad({ controller, now }: HonestCity) {
  controller.selectTool('two_lane');
  controller.beginStroke(...NORTH_SOUTH[0]);
  controller.updateStroke(...NORTH_SOUTH[1]);
  controller.endStroke();
  expect(controller.togglePreviewIntersectionKind(CENTER_TILE).kind).toBe('changed');
  const result = controller.confirmPreview(now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const [roadWorkId, clearingId, ...others] = result.createdConstructionIds;
  if (roadWorkId === undefined || clearingId === undefined || others.length > 0) {
    throw new Error('应该正好有修路和清林两个工程');
  }
  return { roadWorkId, clearingId };
}

/** 取消一个工程，必须退了钱。 */
function cancelWithRefund({ controller, now }: HonestCity, constructionId: number): void {
  const result = controller.cancelConstructionSite(constructionId, now);
  expect(result.ok && result.refunded).toBeGreaterThan(0);
}

/** 同步以后，两端花的钱一样多。 */
async function expectAgreed(city: HonestCity): Promise<void> {
  await city.sync.syncNow();
  expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
}

function countCleared({ session }: HonestCity): number {
  return FOOTPRINT.filter((tile) => isForestCleared(session.getState(), tile)).length;
}

describe('修路时选了环岛，过一阵单独取消清林', () => {
  it.each([
    { hasHouse: false, waitSec: 15 },
    { hasHouse: false, waitSec: 45 },
    { hasHouse: true, waitSec: 15 },
    { hasHouse: true, waitSec: 45 },
  ])(
    '上报以前先取消了路，路上有楼：$hasHouse，第 $waitSec 秒取消',
    async ({ hasHouse, waitSec }) => {
      const city = await createStreetCity(hasHouse);
      const { roadWorkId, clearingId } = startRoundaboutRoad(city);
      pass(city, 1);
      mustDraw(city, 'two_lane', DIAGONAL_LEG);
      pass(city, 1);
      cancelWithRefund(city, roadWorkId);
      await expectAgreed(city);
      pass(city, waitSec);
      cancelWithRefund(city, clearingId);
      await expectAgreed(city);
    },
  );

  it.each([
    { hasHouse: false, isReported: false },
    { hasHouse: false, isReported: true },
    { hasHouse: true, isReported: false },
    { hasHouse: true, isReported: true },
  ])(
    '给路看了广告，路上有楼：$hasHouse，看广告前上报过：$isReported',
    async ({ hasHouse, isReported }) => {
      const city = await createStreetCity(hasHouse);
      const { roadWorkId, clearingId } = startRoundaboutRoad(city);
      if (isReported) await city.sync.syncNow();
      pass(city, 1);
      watchAd(city, roadWorkId);
      await expectAgreed(city);
      pass(city, 40);
      cancelWithRefund(city, clearingId);
      await expectAgreed(city);
    },
  );
});

describe('占地上有楼时换环岛，10 秒内看广告提前完工', () => {
  it.each([
    { how: '撤销', isReopened: false },
    { how: '取消', isReopened: false },
    { how: '取消', isReopened: true },
  ])('反悔时钱和森林都恢复，再修路照收清林费：$how，先重开过 $isReopened', async (scenario) => {
    const city = await createWoodedCity(EAST_WEST, NORTH_SOUTH);
    await growHouse(city, [41, 41]);
    const [spentBefore, clearedBefore] = [clientSpent(city), countCleared(city)];
    const converted = city.controller.toggleBuiltIntersectionKind(CENTER_TILE, city.now);
    if (!converted.ok) throw new Error(JSON.stringify(converted));
    const [workId = 0] = converted.createdConstructionIds;
    await city.sync.syncNow();
    pass(city, 2);
    watchAd(city, workId);
    pass(city, 1);
    await city.sync.syncNow();
    expect(countCleared(city)).toBe(FOOTPRINT.length);

    if (scenario.isReopened) reopen(city);
    if (scenario.how === '撤销') expect(city.controller.undoLast(city.now).ok).toBe(true);
    else cancelWithRefund(city, workId);
    expect(countCleared(city)).toBe(clearedBefore);
    await expectAgreed(city);
    expect(clientSpent(city)).toBe(spentBefore);

    pass(city, 200);
    mustDraw(city, 'two_lane', CORNER_ROAD);
    await expectAgreed(city);
    expect(clientSpent(city)).toBeGreaterThan(spentBefore);
  });
});
