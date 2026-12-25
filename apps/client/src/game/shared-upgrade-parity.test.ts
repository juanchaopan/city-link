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

/** 一笔把旧路换等级，两截改建都经过 (10, 10)。 */
interface UpgradeStroke {
  readonly from: ActiveBuildTool;
  readonly to: ActiveBuildTool;
  /** 换成高架高速。 */
  readonly isElevated: boolean;
  readonly oldRoads: readonly Path[];
  readonly path: Path;
  /** (10, 10) 换等级的差价。 */
  readonly tileCost: number;
}

interface Scenario extends UpgradeStroke {
  readonly name: string;
  /** 这一笔的总价，(10, 10) 只算一次。 */
  readonly cost: number;
}

const CROSSING_TILE = tileIndexOf(10, 10, SIM_MAP_SIZE);
/** 比最长的工期还长。 */
const LONG_WAIT_SEC = 3_600;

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

/** 付钱的一截有 32 格，工期比只有 3 格的另一截长。 */
const LONG_PAYER: UpgradeStroke = {
  from: 'highway',
  to: 'highway',
  isElevated: true,
  oldRoads: [
    [
      [8, 10],
      [40, 10],
    ],
    [
      [10, 9],
      [10, 12],
    ],
  ],
  path: [
    [8, 10],
    [40, 10],
    [40, 12],
    [10, 12],
    [10, 9],
  ],
  tileCost: 50_000,
};

/** 等旧路完工再画一笔换等级，返回两截都经过 (10, 10) 的改建。 */
async function drawUpgrade({ from, to, isElevated, oldRoads, path }: UpgradeStroke) {
  const city = createHonestCity();
  for (const road of oldRoads) {
    mustDraw(city, from, road);
    pass(city, LONG_WAIT_SEC);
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
    pass(city, LONG_WAIT_SEC);
    const crossing = listRoadSegments(city.session.getState()).filter(({ tiles }) =>
      tiles.includes(CROSSING_TILE),
    );
    expect(crossing.length).toBeGreaterThan(0);
    expect(crossing.every((road) => road.grade === to && road.elevated === isElevated)).toBe(true);
    expect(clientSpent(city) - spentBefore).toBe(cost);
    await expectAgreed(city);
  });

  it('动工的改动过了完工时刻才送到，再报完工时不多收钱', async () => {
    const { city, spentBefore } = await drawUpgrade(scenario);
    city.now += LONG_WAIT_SEC * 1_000;
    await expectAgreed(city);
    pass(city, 0);
    await expectAgreed(city);
    expect(clientSpent(city) - spentBefore).toBe(cost);
  });

  it('过了完工时刻先送别的改动，再报完工时不多收钱', async () => {
    const { city, spentBefore } = await drawUpgrade(scenario);
    await expectAgreed(city);
    city.now += LONG_WAIT_SEC * 1_000;
    mustDraw(city, 'two_lane', [
      [100, 100],
      [104, 100],
    ]);
    await expectAgreed(city);
    pass(city, 0);
    await expectAgreed(city);
    expect(clientSpent(city) - spentBefore).toBe(cost + 5 * 4_000);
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
    pass(city, LONG_WAIT_SEC);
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

describe('没付钱的一截先完工', () => {
  it.each([
    { when: '完工后已经同步', syncBefore: true },
    { when: '完工和取消一起上报', syncBefore: false },
  ])('$when：再取消付钱的一截，已经修好的一格不退', async ({ syncBefore }) => {
    const { city, payer, sharer } = await drawUpgrade(LONG_PAYER);
    expect(sharer.finishAt).toBeLessThan(payer.finishAt);
    await expectAgreed(city);
    pass(city, (sharer.finishAt - city.now) / 1_000 + 20);
    if (syncBefore) await expectAgreed(city);

    const left = payer.finishAt - city.now;
    const total = payer.finishAt - payer.startedAt;
    expect(cancel(city, payer)).toBe(
      Math.floor(((payer.paid - LONG_PAYER.tileCost) * left) / total),
    );
    await expectAgreed(city);
    pass(city, LONG_WAIT_SEC);
    await expectAgreed(city);
  });

  it('付钱的一截照常完工，两端都不再收钱', async () => {
    const { city, payer, sharer } = await drawUpgrade(LONG_PAYER);
    const spent = clientSpent(city);
    await expectAgreed(city);
    for (const { finishAt } of [sharer, payer]) {
      pass(city, (finishAt - city.now) / 1_000 + 20);
      await expectAgreed(city);
    }
    pass(city, LONG_WAIT_SEC);
    await expectAgreed(city);
    expect(clientSpent(city)).toBe(spent);
  });
});
