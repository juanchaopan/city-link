/** 环岛占地里的森林：两种建法各怎么收费、什么时候清掉，撤销和取消怎么恢复，绿岛怎么算环境分。 */

import { describe, expect, it } from 'vitest';
import { ensureEnvDynamicFresh } from './city-utilities-env';
import {
  cancelConstruction,
  commitDemolish,
  toggleIntersectionKind,
  undoLastAction,
} from './road-actions';
import { previewDemolish } from './road-planner';
import { listRoundaboutTiles } from './roundabout-footprint';
import {
  addHouse,
  CENTER,
  CENTER_TILE,
  createCrossCity,
  createRoundaboutCity,
  kindAt,
  planRoad,
  startRoad,
} from './roundabout-test-kit';
import { isForestCleared, setForestCleared, setZoneForestPaid } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf, tileXOf, tileYOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const ROUNDABOUT_PRICE = 60_000;
const CLEARING_PRICE = 1_500;
const CLEARING_SEC = 3;
const VACATE_SEC = 120;
const HOUSE_ANCHOR: Point = [41, 41];
/** 占地里不在十字路上的四块，每块 4 格。 */
const OFF_ROAD_TILES = listRoundaboutTiles(CENTER_TILE).filter(
  (tile) => tileXOf(tile) !== CENTER[0] && tileYOf(tile) !== CENTER[1],
);
const FIFTH_LEG: readonly Point[] = [CENTER, [48, 32]];
/** 第五条路在占地里压到的、不在十字路上的格子。 */
const FIFTH_LEG_TILES = [tileIndexOf(42, 38), tileIndexOf(41, 39)];
const NORTH_SOUTH: readonly Point[] = [
  [40, 30],
  [40, 50],
];
const PICK_ROUNDABOUT = { [CENTER_TILE]: 'roundabout' } as const;

/** 把占地里不在路上的 16 格都变成森林。 */
function plantForest(city: TransitTestCity): TransitTestCity {
  for (const tile of OFF_ROAD_TILES) city.terrain.surface[tile] = TERRAIN_SURFACE.FOREST;
  return city;
}

/** 只有东西向一条路，占地里全是森林。 */
function createWoodedStreet(): TransitTestCity {
  const city = plantForest(createTransitTestCity());
  layRoad(city, [
    [30, 40],
    [50, 40],
  ]);
  return city;
}

function listCleared({ state }: TransitTestCity): number[] {
  return OFF_ROAD_TILES.filter((tile) => isForestCleared(state, tile));
}

function convert({ state, terrain, now }: TransitTestCity) {
  const result = toggleIntersectionKind(state, terrain, CENTER_TILE, now);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

/** 拆掉南北向的路，路口跟着消失。 */
function demolishCrossRoad(city: TransitTestCity): void {
  const roadSegmentIds = [city.state.groundRoadGrid[tileIndexOf(40, 35)] ?? 0];
  const plan = previewDemolish(city.state, { roadSegmentIds });
  expect(commitDemolish(city.state, plan, city.now).ok).toBe(true);
}

describe('建成以后换环岛，占地里的森林', () => {
  it('没有楼时当场清掉，不另收钱；换回红绿灯以后仍是空地', () => {
    const city = plantForest(createCrossCity());
    const { money } = city.state;
    const { syncDelta } = convert(city);
    expect(city.state.money).toBe(money - ROUNDABOUT_PRICE);
    expect(syncDelta.clearedForestTiles).toBe(0);
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
    advance(city, 11);
    convert(city);
    advance(city, 11);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('环岛因为拆路消失以后仍是空地', () => {
    const city = plantForest(createCrossCity());
    convert(city);
    advance(city, 11);
    demolishCrossRoad(city);
    advance(city, 11);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('拆路以后几秒才换的环岛当场建成，路口消失时不退钱，也不恢复森林', () => {
    const city = plantForest(createCrossCity());
    const { money } = city.state;
    demolishCrossRoad(city);
    advance(city, 5);
    convert(city);
    advance(city, 6);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(city.state.money).toBe(money - ROUNDABOUT_PRICE);
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('有楼时等楼搬空、环岛建成才清掉', () => {
    const city = plantForest(createCrossCity());
    addHouse(city, HOUSE_ANCHOR);
    convert(city);
    advance(city, VACATE_SEC - 1);
    expect(listCleared(city)).toEqual([]);
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('10 秒内撤销，只恢复这次清掉的格子，也不从上报的清林格数里减', () => {
    const city = plantForest(createCrossCity());
    const [clearedBefore = 0] = OFF_ROAD_TILES;
    setForestCleared(city.state, clearedBefore, true);
    const { undoRecord } = convert(city);
    const undone = undoLastAction(city.state, undoRecord, city.now + 10_000);
    expect(undone).toMatchObject({ ok: true, syncDelta: { rolledBackForestTiles: 0 } });
    expect(listCleared(city)).toEqual([clearedBefore]);
  });

  it.each(['取消', '拆路'])('楼没搬空就因为%s停工，一格也不清', (stop) => {
    const city = plantForest(createCrossCity());
    addHouse(city, HOUSE_ANCHOR);
    const { createdConstructionIds } = convert(city);
    if (stop === '取消') cancelConstruction(city.state, createdConstructionIds[0] ?? 0, city.now);
    else demolishCrossRoad(city);
    advance(city, 11);
    advance(city, VACATE_SEC);
    expect(listCleared(city)).toEqual([]);
  });
});

describe('修路时定下环岛，占地里的森林', () => {
  it('每格按清林收钱、加工期、计进上报的格数，路本身压到的不重复算', () => {
    const bare = planRoad(createCrossCity(), FIFTH_LEG);
    const city = plantForest(createCrossCity());
    const plan = planRoad(city, FIFTH_LEG);
    expect(plan.intersections[0]?.kind).toBe('roundabout');
    expect(plan.clearedForestTiles).toEqual(FIFTH_LEG_TILES);
    expect(plan.forestCost).toBe(OFF_ROAD_TILES.length * CLEARING_PRICE);
    expect(plan.totalCost - bare.totalCost).toBe(plan.forestCost);
    expect(plan.buildDurationSec - bare.buildDurationSec).toBe(
      OFF_ROAD_TILES.length * CLEARING_SEC,
    );

    const { money } = city.state;
    const { syncDelta } = startRoad(city, plan);
    expect(city.state.money).toBe(money - plan.totalCost);
    expect(syncDelta.clearedForestTiles).toBe(OFF_ROAD_TILES.length);
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('已经清过的和划区时预付过的不收；图标换成红绿灯就只算路压到的', () => {
    const city = plantForest(createCrossCity());
    const [cleared = 0, prepaid = 0] = OFF_ROAD_TILES;
    setForestCleared(city.state, cleared, true);
    setZoneForestPaid(city.state, prepaid, true);
    const plan = planRoad(city, FIFTH_LEG);
    expect(plan.forestCost).toBe((OFF_ROAD_TILES.length - 2) * CLEARING_PRICE);
    expect(planRoad(city, FIFTH_LEG, { [CENTER_TILE]: 'signal' }).forestCost).toBe(
      FIFTH_LEG_TILES.length * CLEARING_PRICE,
    );
    startRoad(city, plan);
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it('已经是环岛的路口接上新路，只算路压到的', () => {
    const city = plantForest(createRoundaboutCity());
    expect(planRoad(city, FIFTH_LEG).forestCost).toBe(FIFTH_LEG_TILES.length * CLEARING_PRICE);
  });

  it('占地上有楼也在确认时收钱、清掉', () => {
    const city = createWoodedStreet();
    addHouse(city, HOUSE_ANCHOR);
    const plan = planRoad(city, NORTH_SOUTH, PICK_ROUNDABOUT);
    expect(plan.forestCost).toBe(OFF_ROAD_TILES.length * CLEARING_PRICE);
    startRoad(city, plan);
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });

  it.each(['撤销', '取消'])('10 秒内%s，钱全退，森林恢复', (how) => {
    const city = createWoodedStreet();
    const { money } = city.state;
    const road = startRoad(city, planRoad(city, NORTH_SOUTH, PICK_ROUNDABOUT));
    advance(city, 9);
    const result =
      how === '撤销'
        ? undoLastAction(city.state, road.undoRecord, city.now)
        : cancelConstruction(city.state, road.createdConstructionIds[0] ?? 0, city.now);
    expect(result.ok).toBe(true);
    expect(city.state.money).toBe(money);
    expect(listCleared(city)).toEqual([]);
    expect(city.state.clearedForestTiles).toBe(0);
  });

  it('清过的格子上又修了路，取消时整笔清林照常做完，不退清林费', () => {
    const city = createWoodedStreet();
    const plan = planRoad(city, NORTH_SOUTH, PICK_ROUNDABOUT);
    const road = startRoad(city, plan);
    layRoad(city, [
      [42, 38],
      [50, 38],
    ]);
    const roadWorkId = road.createdConstructionIds[0] ?? 0;
    expect(cancelConstruction(city.state, roadWorkId, city.now + 5_000)).toMatchObject({
      ok: true,
      refunded: plan.totalCost - plan.forestCost,
    });
    expect(listCleared(city)).toEqual(OFF_ROAD_TILES);
  });
});

/** 离中心 3 格、不在路上的一格的环境分。 */
function readEnvScore(city: TransitTestCity): number {
  ensureEnvDynamicFresh(city.state, city.terrain);
  return city.state.envScoreGrid[tileIndexOf(38, 39)] ?? 0;
}

describe('绿岛的环境分', () => {
  it('和同一格是森林时加的一样多；换回红绿灯就没有了', () => {
    const city = createCrossCity();
    const plain = readEnvScore(city);
    const wooded = createCrossCity();
    wooded.terrain.surface[CENTER_TILE] = TERRAIN_SURFACE.FOREST;
    const forestScore = readEnvScore(wooded);
    expect(forestScore).toBeGreaterThan(plain);

    convert(city);
    advance(city, 11);
    expect(readEnvScore(city)).toBe(forestScore);
    convert(city);
    advance(city, 11);
    expect(readEnvScore(city)).toBe(plain);
  });

  it('楼没搬空时还没有绿岛，不加分；路口消失后也没有', () => {
    const city = createCrossCity();
    addHouse(city, HOUSE_ANCHOR);
    const before = readEnvScore(city);
    convert(city);
    advance(city, VACATE_SEC - 1);
    expect(readEnvScore(city)).toBe(before);
    advance(city, 1);
    expect(readEnvScore(city)).toBeGreaterThan(before);
    demolishCrossRoad(city);
    advance(city, 11);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(readEnvScore(city)).toBe(before);
  });
});
