import type { SyncConstruction, SyncFacilityObject } from '@city-link/protocol';
import { SIM_MAP_SIZE, tileIndexOf, tileXOf, tileYOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import type { ActiveBuildTool } from './build-catalog';
import {
  agreed,
  clientSpent,
  compareBothEnds,
  createForestTerrain,
  createHonestCity,
  type HonestCity,
  mustDraw,
  pass,
  type Point,
  rectTiles,
} from './honest-player-test-kit';

/** 41 格的长线，和从中间横穿它的一条。 */
const LONG_LINE: readonly [Point, ...Point[]] = [
  [40, 60],
  [80, 60],
];
const CROSSING_LINE: readonly [Point, ...Point[]] = [
  [60, 50],
  [60, 70],
];

function firstWork(works: readonly SyncConstruction[]): SyncConstruction {
  const [work] = works;
  if (!work) throw new Error('没有开工');
  return work;
}

/** 点线的起点，读工地气泡上写的退款。 */
function bubbleRefund(city: HonestCity): number {
  const site = city.controller.inspectTile(tileIndexOf(...LONG_LINE[0], SIM_MAP_SIZE), city.now);
  if (site?.kind !== 'construction') throw new Error(`没有点到工地，点到了 ${String(site?.kind)}`);
  return site.estimatedCancelRefund;
}

/** 取消工程，返回到账的退款。 */
function cancel(city: HonestCity, { id }: SyncConstruction): number {
  const result = city.controller.cancelConstructionSite(id, city.now);
  if (!result.ok) throw new Error(result.errorCode);
  return result.refunded;
}

/** 四种线各自的单格造价。 */
const CROSSINGS: readonly {
  readonly tool: ActiveBuildTool;
  readonly tileCost: number;
}[] = [
  { tool: 'two_lane', tileCost: 4_000 },
  { tool: 'four_lane', tileCost: 10_000 },
  { tool: 'highway', tileCost: 35_000 },
  { tool: 'rail_track', tileCost: 22_000 },
];

describe('取消被别的线交叉的在建路和铁轨', () => {
  describe.each(CROSSINGS)('$tool', ({ tool, tileCost }) => {
    it.each([
      { name: '动工后已经同步', syncBefore: true },
      { name: '从没同步过', syncBefore: false },
    ])('$name：交叉的一格留着不退，气泡、到账和服务端一致', async ({ syncBefore }) => {
      const city = createHonestCity();
      const long = firstWork(mustDraw(city, tool, LONG_LINE));
      mustDraw(city, tool, CROSSING_LINE);
      if (syncBefore) await city.sync.syncNow();
      pass(city, 1);

      const shown = bubbleRefund(city);
      expect(cancel(city, long)).toBe(shown);
      expect(shown).toBe(long.paid - tileCost);
      await city.sync.syncNow();
      expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
    });

    it('先取消后修的，再取消先修的，全额退回', async () => {
      const city = createHonestCity();
      const works = mustDraw(city, tool, LONG_LINE);
      const crossing = mustDraw(city, tool, CROSSING_LINE);
      await city.sync.syncNow();
      for (const work of [...crossing, ...works]) cancel(city, work);
      await city.sync.syncNow();
      expect(compareBothEnds(city)).toEqual(agreed(0));
    });
  });

  it('过了撤销窗口，按剩下的工期折算能退的部分', async () => {
    const city = createHonestCity();
    const long = firstWork(mustDraw(city, 'rail_track', LONG_LINE));
    mustDraw(city, 'rail_track', CROSSING_LINE);
    await city.sync.syncNow();
    pass(city, 16);
    const total = long.finishAt - long.startedAt;
    const left = long.finishAt - city.now;
    const expected = Math.floor(((long.paid - 22_000) * left) / total);
    expect(bubbleRefund(city)).toBe(expected);
    expect(cancel(city, long)).toBe(expected);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
  });

  it('撤销最后一步仍全额退回', async () => {
    const city = createHonestCity();
    const long = firstWork(mustDraw(city, 'four_lane', LONG_LINE));
    mustDraw(city, 'four_lane', CROSSING_LINE);
    await city.sync.syncNow();
    expect(city.controller.undoLast(city.now).ok).toBe(true);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(long.paid));
  });
});

function coversTile({ anchorX, anchorY, width, depth }: SyncFacilityObject, tile: number): boolean {
  const dx = tileXOf(tile, SIM_MAP_SIZE) - anchorX;
  const dy = tileYOf(tile, SIM_MAP_SIZE) - anchorY;
  return dx >= 0 && dx < width && dy >= 0 && dy < depth;
}

describe('取消穿过森林的在建工程', () => {
  it('匝道占着的林地，清林费不退', async () => {
    const city = createHonestCity(createForestTerrain(rectTiles([20, 20], [44, 40])));
    mustDraw(city, 'highway', [
      [25, 28],
      [37, 28],
    ]);
    const works = mustDraw(city, 'two_lane', [
      [26, 30],
      [37, 30],
    ]);
    const road = firstWork(works);
    expect(works).toHaveLength(3);
    const ramps = [...city.session.getState().facilities.values()];
    const coveredTiles = rectTiles([26, 30], [37, 30]).filter((tile) =>
      ramps.some((ramp) => coversTile(ramp, tile)),
    );
    expect(coveredTiles.length).toBeGreaterThan(0);
    await city.sync.syncNow();
    const refund = cancel(city, road);
    expect(road.paid - refund).toBe(coveredTiles.length * 1_500);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
  });

  it('先取消路再取消立交，两端恢复同一批森林，重修时价钱一致', async () => {
    const city = createHonestCity(createForestTerrain(rectTiles([20, 20], [60, 60])));
    const [road] = mustDraw(city, 'highway', [
      [30, 40],
      [50, 40],
    ]);
    const crossing = mustDraw(city, 'highway', [
      [40, 30],
      [40, 50],
    ]);
    expect(crossing.length).toBeGreaterThan(1);
    await city.sync.syncNow();
    for (const work of [firstWork(road ? [road] : []), ...crossing.slice(1)]) cancel(city, work);
    await city.sync.syncNow();
    mustDraw(city, 'two_lane', [
      [38, 32],
      [38, 48],
    ]);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
  });
});

describe('一笔画里重复经过的格子', () => {
  it('接到旧路上再往回走，走回来的格子不再收钱，也不另外开工', async () => {
    const city = createHonestCity();
    mustDraw(city, 'two_lane', [
      [29, 23],
      [29, 17],
    ]);
    pass(city, 60);
    const before = clientSpent(city);
    const works = mustDraw(city, 'two_lane', [
      [29, 27],
      [29, 17],
      [29, 24],
    ]);
    expect(clientSpent(city) - before).toBe(4 * 4_000);
    expect(works).toHaveLength(1);
    await city.sync.syncNow();
    expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
  });

  it.each([
    { tool: 'two_lane', tileCost: 4_000 },
    { tool: 'highway', tileCost: 35_000 },
    { tool: 'rail_track', tileCost: 22_000 },
  ] as const)(
    '$tool 往回走一段再拐弯，工期和造价都按不重复的格子算',
    async ({ tool, tileCost }) => {
      const city = createHonestCity();
      const once = createHonestCity();
      const straight = mustDraw(once, tool, [
        [40, 60],
        [60, 60],
      ]);
      const works = mustDraw(city, tool, [
        [40, 60],
        [60, 60],
        [50, 60],
      ]);
      expect(clientSpent(city)).toBe(21 * tileCost);
      expect(works.map(({ finishAt }) => finishAt)).toEqual(
        straight.map(({ finishAt }) => finishAt),
      );
      await city.sync.syncNow();
      expect(compareBothEnds(city)).toEqual(agreed(21 * tileCost));
    },
  );
});
