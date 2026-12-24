import type { SyncConstruction } from '@city-link/protocol';
import { listRoadSegments, SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import type { ActiveBuildTool } from './build-catalog';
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

type Path = readonly [Point, ...Point[]];

interface Scenario {
  readonly name: string;
  readonly from: ActiveBuildTool;
  readonly to: ActiveBuildTool;
  /** 换成高架高速。 */
  readonly isElevated: boolean;
  readonly oldRoads: readonly Path[];
  readonly path: Path;
  /** (10, 10) 换等级的差价。 */
  readonly tileCost: number;
  /** 这一笔的总价，(10, 10) 只算一次。 */
  readonly cost: number;
}

const CROSSING_TILE = tileIndexOf(10, 10, SIM_MAP_SIZE);

/** 一笔把旧路换等级，两截改建都经过 (10, 10)。 */
const SCENARIOS: readonly Scenario[] = [
  {
    name: '两车道改成闭合的四车道环',
    from: 'two_lane',
    to: 'four_lane',
    isElevated: false,
    oldRoads: [
      [
        [8, 10],
        [12, 10],
      ],
    ],
    path: [
      [10, 10],
      [12, 10],
      [12, 12],
      [10, 12],
      [10, 10],
    ],
    tileCost: 6_000,
    cost: 3 * 6_000 + 5 * 10_000,
  },
  {
    name: '两条交叉的地面高速改成 P 字形高架',
    from: 'highway',
    to: 'highway',
    isElevated: true,
    oldRoads: [
      [
        [8, 10],
        [11, 10],
      ],
      [
        [10, 9],
        [10, 12],
      ],
    ],
    path: [
      [10, 10],
      [12, 10],
      [12, 12],
      [10, 12],
      [10, 9],
    ],
    tileCost: 50_000,
    cost: 625_000,
  },
];

/** 等旧路完工再画一笔换等级，返回两截都经过 (10, 10) 的改建。 */
async function drawUpgrade({ from, to, isElevated, oldRoads, path }: Scenario) {
  const city = createHonestCity();
  for (const road of oldRoads) {
    mustDraw(city, from, road);
    pass(city, 3_600);
    await city.sync.syncNow();
  }
  const spentBefore = clientSpent(city);
  city.controller.setHighwayElevated(isElevated);
  const works = mustDraw(city, to, path);
  const roads = new Map(listRoadSegments(city.session.getState()).map((road) => [road.id, road]));
  const [payer, sharer, ...others] = works.filter(
    ({ kind, objectId }) =>
      kind === 'upgrade' && roads.get(objectId)?.tiles.includes(CROSSING_TILE),
  );
  if (!payer || !sharer || others.length > 0) throw new Error('要正好两截改建经过交叉的一格');
  return { city, spentBefore, payer, sharer };
}

function cancel(city: HonestCity, { id }: SyncConstruction): number {
  const result = city.controller.cancelConstructionSite(id, city.now);
  if (!result.ok) throw new Error(result.errorCode);
  return result.refunded;
}

async function expectAgreed(city: HonestCity): Promise<void> {
  await city.sync.syncNow();
  expect(compareBothEnds(city)).toEqual(agreed(clientSpent(city)));
}

const SYNC_CASES = [
  { when: '动工后已经同步', syncBefore: true },
  { when: '从没同步过', syncBefore: false },
];

describe.each(SCENARIOS)('$name', (scenario) => {
  const { to, isElevated, tileCost, cost, oldRoads } = scenario;

  it('两截都经过的一格只付一次，完工后没有留下旧等级的路', async () => {
    const { city, spentBefore } = await drawUpgrade(scenario);
    expect(clientSpent(city) - spentBefore).toBe(cost);
    await expectAgreed(city);
    pass(city, 3_600);
    const crossing = listRoadSegments(city.session.getState()).filter(({ tiles }) =>
      tiles.includes(CROSSING_TILE),
    );
    expect(crossing.length).toBeGreaterThan(0);
    expect(crossing.every((road) => road.grade === to && road.elevated === isElevated)).toBe(true);
    expect(clientSpent(city) - spentBefore).toBe(cost);
    await expectAgreed(city);
  });

  it('撤销全额退回，旧路原样恢复', async () => {
    const { city, spentBefore } = await drawUpgrade(scenario);
    await city.sync.syncNow();
    expect(city.controller.undoLast(city.now).ok).toBe(true);
    expect(clientSpent(city)).toBe(spentBefore);
    expect(listRoadSegments(city.session.getState())).toHaveLength(oldRoads.length);
    await expectAgreed(city);
  });

  it.each(SYNC_CASES)('$when：先取消付钱的一截，另一截还用着的一格不退', async ({ syncBefore }) => {
    const { city, payer, sharer } = await drawUpgrade(scenario);
    if (syncBefore) await city.sync.syncNow();
    expect(cancel(city, payer)).toBe(payer.paid - tileCost);
    if (syncBefore) await expectAgreed(city);
    expect(cancel(city, sharer)).toBe(sharer.paid);
    await expectAgreed(city);
  });

  it.each(SYNC_CASES)('$when：取消付钱的一截，另一截完工时不再收钱', async ({ syncBefore }) => {
    const { city, payer } = await drawUpgrade(scenario);
    if (syncBefore) await city.sync.syncNow();
    cancel(city, payer);
    await expectAgreed(city);
    pass(city, 3_600);
    await expectAgreed(city);
  });

  it.each(SYNC_CASES)(
    '$when：先取消没付钱的一截，再取消付钱的，全额退回',
    async ({ syncBefore }) => {
      const { city, payer, sharer } = await drawUpgrade(scenario);
      if (syncBefore) await city.sync.syncNow();
      expect(cancel(city, sharer)).toBe(sharer.paid);
      expect(cancel(city, payer)).toBe(payer.paid);
      await expectAgreed(city);
    },
  );
});
