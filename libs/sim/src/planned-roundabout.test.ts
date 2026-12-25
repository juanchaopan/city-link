/** 修路时选的环岛：不管这一笔怎么画都建得成，占地里的林清完才建成，撤销和取消时跟着消失。 */

import { describe, expect, it } from 'vitest';
import { previewIntersectionConversion } from './intersection-actions';
import { cancelConstruction, undoLastAction } from './road-actions';
import type { RoadPlanPreview } from './road-planner';
import { findRoundaboutCovering, listRoundaboutTiles } from './roundabout-footprint';
import { addHouse, CENTER, CENTER_TILE, kindAt, planRoad, startRoad } from './roundabout-test-kit';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { isForestCleared } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf, tileXOf, tileYOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const VACATE_SEC = 120;
const CLEARING_SEC = 3;
const CLEARING_PRICE = 1_500;
const TWO_LANE_SEC = 5;
const HOUSE_ANCHOR: Point = [41, 41];
const CORNER_TILE = tileIndexOf(42, 42);
const WEST: Point = [30, 40];
const EAST: Point = [50, 40];
const NORTH: Point = [40, 30];
const SOUTH: Point = [40, 50];
/** 占地里不在十字路上的 16 格。 */
const OFF_ROAD_TILES = listRoundaboutTiles(CENTER_TILE).filter(
  (tile) => tileXOf(tile) !== CENTER[0] && tileYOf(tile) !== CENTER[1],
);

/** 修好几条路的城市；`forest` 里没有修路的格子是森林。 */
function createCity(roads: readonly (readonly Point[])[], forest: readonly number[] = []) {
  const city = createTransitTestCity();
  const roadTiles = new Set(roads.flatMap((road) => traceTiles(...road)));
  for (const tile of forest) {
    if (!roadTiles.has(tile)) city.terrain.surface[tile] = TERRAIN_SURFACE.FOREST;
  }
  for (const road of roads) layRoad(city, road);
  return city;
}

function planRoundabout(
  city: TransitTestCity,
  points: readonly Point[],
  centers: readonly number[] = [CENTER_TILE],
): RoadPlanPreview {
  const plan = planRoad(
    city,
    points,
    Object.fromEntries(centers.map((center) => [center, 'roundabout'])),
  );
  const kinds = centers.map(
    (center) => plan.intersections.find(({ tileIndex }) => tileIndex === center)?.kind,
  );
  expect(kinds).toEqual(centers.map(() => 'roundabout'));
  return plan;
}

function countCleared({ state }: TransitTestCity): number {
  return OFF_ROAD_TILES.filter((tile) => isForestCleared(state, tile)).length;
}

/** 从南边画过路口，再沿北边的旧路多走三格；路口那一格不在新修的路段里。 */
const OVER_OLD_ROAD: readonly Point[] = [SOUTH, [40, 37]];

const LAYOUTS = [
  {
    name: '四条路的路口接上第五条',
    roads: [
      [WEST, EAST],
      [CENTER, NORTH],
      [CENTER, [48, 32]],
    ],
    kindBefore: 'signal',
  },
  {
    name: '两条断头路相接的地方',
    roads: [
      [CENTER, NORTH],
      [CENTER, EAST],
    ],
    kindBefore: undefined,
  },
] as const;

describe.each(LAYOUTS)('$name，新路从旧路上多画了几格', ({ roads, kindBefore }) => {
  it('完工后是环岛', () => {
    const city = createCity(roads, OFF_ROAD_TILES);
    const plan = planRoundabout(city, OVER_OLD_ROAD);
    startRoad(city, plan);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBe(CENTER_TILE);
    advance(city, plan.buildDurationSec);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('占地上有楼时，搬空以后才是环岛', () => {
    const city = createCity(roads);
    addHouse(city, HOUSE_ANCHOR);
    startRoad(city, planRoundabout(city, OVER_OLD_ROAD));
    advance(city, VACATE_SEC - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it.each(['撤销', '取消'])('10 秒内%s，环岛、森林和钱都恢复', (how) => {
    const city = createCity(roads, OFF_ROAD_TILES);
    const { money } = city.state;
    const { undoRecord, createdConstructionIds } = startRoad(
      city,
      planRoundabout(city, OVER_OLD_ROAD),
    );
    expect(countCleared(city)).toBeGreaterThan(0);
    advance(city, 3);
    const result =
      how === '撤销'
        ? undoLastAction(city.state, undoRecord, city.now)
        : cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    expect(result.ok).toBe(true);
    expect(city.state.money).toBe(money);
    expect(countCleared(city)).toBe(0);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    expect(city.state.intersectionWorks.size).toBe(0);
    advance(city, VACATE_SEC);
    expect(kindAt(city, CENTER)).toBe(kindBefore);
  });
});

/** 只有东西向一条路，占地里有 `forestCount` 格森林。 */
function createStreet(forestCount: number = OFF_ROAD_TILES.length): TransitTestCity {
  return createCity([[WEST, EAST]], OFF_ROAD_TILES.slice(0, forestCount));
}

describe('占地里的清林算进修路的工期', () => {
  it.each([1, 16])('有 %i 格森林时，预览的工期就是环岛建成的时刻', (forestCount) => {
    const city = createStreet(forestCount);
    const plan = planRoundabout(city, [NORTH, SOUTH]);
    expect(plan.buildDurationSec).toBe(TWO_LANE_SEC + forestCount * CLEARING_SEC);
    const { createdConstructionIds } = startRoad(city, plan);
    const finishTimes = createdConstructionIds.map(
      (id) => city.state.constructions.get(id)?.finishAt ?? 0,
    );
    expect(Math.max(...finishTimes)).toBe(city.now + plan.buildDurationSec * 1_000);
    advance(city, plan.buildDurationSec - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(previewIntersectionConversion(city.state, city.terrain, CENTER_TILE)?.failure).toEqual({
      ok: false,
      errorCode: 'INTERSECTION_BUSY',
    });
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('一笔路上有两个环岛时依次清林，最后一个建成的时刻就是预览的工期', () => {
    const second: Point = [40, 60];
    const secondTile = tileIndexOf(...second);
    const forest = [tileIndexOf(41, 41), tileIndexOf(41, 61), tileIndexOf(39, 61)];
    const secondStreet: readonly Point[] = [
      [30, 60],
      [50, 60],
    ];
    const city = createCity([[WEST, EAST], secondStreet], forest);
    const plan = planRoundabout(city, [NORTH, [40, 70]], [CENTER_TILE, secondTile]);
    startRoad(city, plan);
    advance(city, TWO_LANE_SEC + CLEARING_SEC);
    expect([kindAt(city, CENTER), kindAt(city, second)]).toEqual(['roundabout', 'signal']);
    advance(city, plan.buildDurationSec - TWO_LANE_SEC - CLEARING_SEC - 1);
    expect(kindAt(city, second)).toBe('signal');
    advance(city, 1);
    expect(kindAt(city, second)).toBe('roundabout');
  });

  it('要等楼搬空时，清林也到那时才完工', () => {
    const city = createStreet();
    addHouse(city, HOUSE_ANCHOR);
    const plan = planRoundabout(city, [NORTH, SOUTH]);
    startRoad(city, plan);
    expect(plan.effectiveDurationSec).toBe(VACATE_SEC);
    advance(city, VACATE_SEC - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('清林时重新打开游戏，照样按时建成', () => {
    const city = createStreet();
    const plan = planRoundabout(city, [NORTH, SOUTH]);
    startRoad(city, plan);
    advance(city, 20);
    const { bytes } = encodeCitySave(exportCitySave(city.state));
    const reloaded = { ...city, state: loadCitySaveIntoState(decodeCitySave(bytes)) };
    advance(reloaded, plan.buildDurationSec - 21);
    expect(kindAt(reloaded, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(reloaded.state, CORNER_TILE)).toBe(CENTER_TILE);
    advance(reloaded, 1);
    expect(kindAt(reloaded, CENTER)).toBe('roundabout');
  });

  it('路修好以后单独取消清林，环岛不建了，按剩余工期退钱、恢复森林，占地放开', () => {
    const city = createStreet();
    const plan = planRoundabout(city, [NORTH, SOUTH]);
    const clearingId = startRoad(city, plan).createdConstructionIds.at(-1) ?? 0;
    advance(city, 20);
    const paid = OFF_ROAD_TILES.length * CLEARING_PRICE;
    const refunded = Math.floor((paid * (plan.buildDurationSec - 20)) / plan.buildDurationSec);
    expect(cancelConstruction(city.state, clearingId, city.now)).toMatchObject({ refunded });
    expect(countCleared(city)).toBeLessThan(OFF_ROAD_TILES.length);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('signal');
  });

  it('清过的格子又修了路，取消修路时清林照常做完，但环岛不建了', () => {
    const city = createStreet();
    const [roadWorkId = 0] = startRoad(
      city,
      planRoundabout(city, [NORTH, SOUTH]),
    ).createdConstructionIds;
    layRoad(city, [
      [42, 38],
      [50, 38],
    ]);
    expect(cancelConstruction(city.state, roadWorkId, city.now + 3_000).ok).toBe(true);
    expect(countCleared(city)).toBe(OFF_ROAD_TILES.length);
    expect(findRoundaboutCovering(city.state, CORNER_TILE)).toBeUndefined();
    advance(city, 60);
    expect(city.state.intersectionOverrides.size).toBe(0);
  });
});
