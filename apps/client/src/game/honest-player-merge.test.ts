/** 正常玩家把路接起来、圈起来、交叉着改建时，每一格只付一次钱，两端算的一样。 */

import { describe, expect, it } from 'vitest';
import { drawLine, type LineKind, LONG_WAIT_SEC } from './honest-player-operations';
import {
  agreed,
  compareBothEnds,
  createHonestCity,
  type HonestCity,
  pass,
  type Point,
} from './honest-player-test-kit';

const SYNC_INTERVAL_SEC = 120;
/** 够 51 格高架完工，完工和合并都落在平常的同步里。 */
const BUILD_SEC = 20 * SYNC_INTERVAL_SEC;
/** 平地上每格的造价，单位是分。 */
const TILE_COST = {
  two_lane: 4_000,
  four_lane: 10_000,
  highway: 35_000,
  elevated: 85_000,
  rail_track: 22_000,
} as const satisfies Record<LineKind, number>;
/** 地面高速架桥跨过普通路的一格。 */
const HIGHWAY_OVERPASS_COST = 87_500;
/** 两条高速相交处自动修的立交。 */
const INTERCHANGE_COST = 4_500_000;

type Stroke = readonly [kind: LineKind, ...path: [Point, ...Point[]]];

function mustDrawLine(city: HonestCity, [kind, ...path]: Stroke): void {
  const result = drawLine(city, kind, path);
  if (!result.ok) throw new Error(JSON.stringify(result));
}

/** 一秒一帧地过一段时间，到时间就同步。 */
async function playFor(city: HonestCity, seconds: number): Promise<void> {
  for (let second = 1; second <= seconds; second++) {
    pass(city, 1);
    if (second % SYNC_INTERVAL_SEC === 0) await city.sync.syncNow();
  }
}

/** 等全部完工，再把完工和合并送到。 */
async function settle(city: HonestCity): Promise<void> {
  await city.sync.syncNow();
  for (const seconds of [LONG_WAIT_SEC, 1]) {
    pass(city, seconds);
    await city.sync.syncNow();
  }
}

/** 一笔接一笔地修，每一笔都等到完工。 */
async function buildOneByOne(strokes: readonly Stroke[]): Promise<HonestCity> {
  const city = createHonestCity();
  for (const stroke of strokes) {
    mustDrawLine(city, stroke);
    await settle(city);
  }
  return city;
}

describe('两次同步之间先修别的路，再改建并接成一条', () => {
  it.each([
    { from: 'two_lane', to: 'four_lane' },
    { from: 'highway', to: 'elevated' },
  ] as const)('$from 改成 $to，两头都接长，差价只付一次', async ({ from, to }) => {
    const city = await buildOneByOne([[from, [30, 36], [59, 36]]]);
    mustDrawLine(city, ['four_lane', [90, 30], [90, 40]]);
    pass(city, 10);
    mustDrawLine(city, [to, [20, 36], [70, 36]]);
    await playFor(city, BUILD_SEC);
    await settle(city);
    const spent = 51 * TILE_COST[to] + 11 * TILE_COST.four_lane;
    expect(compareBothEnds(city)).toEqual(agreed(spent));
  });
});

describe('分两笔画的圈', () => {
  it.each(['two_lane', 'four_lane', 'highway', 'elevated', 'rail_track'] as const)(
    '%s 合成一条以后，接头那一格只付一次钱',
    async (kind) => {
      const city = await buildOneByOne([
        [kind, [54, 60], [30, 60]],
        [kind, [30, 60], [30, 30], [54, 30], [54, 60]],
      ]);
      expect(compareBothEnds(city)).toEqual(agreed(108 * TILE_COST[kind]));
    },
  );
});

describe('一格上有几条路', () => {
  it('一条路的两端压在两条四车道上，改建时不收这两格的钱', async () => {
    const city = await buildOneByOne([
      ['four_lane', [34, 30], [46, 30]],
      ['four_lane', [34, 36], [46, 36]],
      ['two_lane', [40, 30], [40, 36]],
      ['four_lane', [40, 30], [40, 36]],
    ]);
    expect(compareBothEnds(city)).toEqual(agreed(31 * TILE_COST.four_lane));
  });

  it('高架绕回来和自己相交，相交的格子只付一次钱', async () => {
    const city = await buildOneByOne([
      ['elevated', [36, 32], [32, 32], [32, 34], [36, 34], [36, 30], [36, 36]],
    ]);
    expect(compareBothEnds(city)).toEqual(agreed(16 * TILE_COST.elevated));
  });

  it('改建中的路上跨过了地面高速，过桥的钱只付一次', async () => {
    const city = await buildOneByOne([['two_lane', [30, 36], [50, 36]]]);
    mustDrawLine(city, ['four_lane', [30, 36], [50, 36]]);
    await city.sync.syncNow();
    mustDrawLine(city, ['highway', [40, 26], [40, 46]]);
    await settle(city);
    const spent = 21 * TILE_COST.four_lane + 20 * TILE_COST.highway + HIGHWAY_OVERPASS_COST;
    expect(compareBothEnds(city)).toEqual(agreed(spent));
  });

  it('地面高速改成高架，折返经过另一条高架压着的格子，这一格只付一次差价', async () => {
    const city = await buildOneByOne([
      ['highway', [34, 30], [38, 30], [38, 36]],
      ['elevated', [40, 32], [30, 32], [30, 36]],
      ['elevated', [38, 34], [38, 32], [38, 34], [38, 30]],
    ]);
    const spent = 6 * TILE_COST.highway + 20 * TILE_COST.elevated + INTERCHANGE_COST;
    expect(compareBothEnds(city)).toEqual(agreed(spent));
  });
});

describe('从旧高速的一头起笔，折返后往另一边岔出去', () => {
  const BASE: Stroke = ['elevated', [34, 38], [38, 38]];
  const DOUBLED_BACK: Stroke = ['elevated', [34, 38], [34, 40], [34, 30]];

  it('和分两笔画的价钱一样，起笔那一格不另收', async () => {
    const oneStroke = await buildOneByOne([BASE, DOUBLED_BACK]);
    const twoStrokes = await buildOneByOne([
      BASE,
      ['elevated', [34, 38], [34, 40]],
      ['elevated', [34, 38], [34, 30]],
    ]);
    const spent = 15 * TILE_COST.elevated;
    expect(compareBothEnds(oneStroke)).toEqual(agreed(spent));
    expect(compareBothEnds(twoStrokes)).toEqual(agreed(spent));
  });

  it('马上全部取消，这一笔的钱全额退回', async () => {
    const city = await buildOneByOne([BASE]);
    mustDrawLine(city, DOUBLED_BACK);
    await city.sync.syncNow();
    for (const { id } of [...city.session.getState().constructions.values()]) {
      city.controller.cancelConstructionSite(id, city.now);
    }
    await settle(city);
    expect(compareBothEnds(city)).toEqual(agreed(5 * TILE_COST.elevated));
  });
});
