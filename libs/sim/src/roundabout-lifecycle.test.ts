import { describe, expect, it } from 'vitest';
import { commitDemolish, toggleIntersectionKind, undoLastAction } from './road-actions';
import { previewDemolish } from './road-planner';
import {
  addHouse,
  CENTER,
  CENTER_TILE,
  claimRoundabout,
  createCrossCity,
  createRoundaboutCity,
  HOUSE_ID,
  HOUSE_RESIDENTS,
  kindAt,
  planRoad,
  startRoad,
} from './roundabout-test-kit';
import { findRoundaboutCovering } from './roundabout-footprint';
import { upsertBuilding } from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const FIFTH_LEG: readonly Point[] = [CENTER, [48, 32]];
const NORTH_SOUTH: readonly Point[] = [
  [40, 30],
  [40, 50],
];
const PICK_ROUNDABOUT = { [CENTER_TILE]: 'roundabout' } as const;

/** 住宅搬空要的秒数。 */
const VACATE_SEC = 120;

/** 只有一条东西向的路，占地里还有一栋住宅。 */
function createOccupiedStreet(): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [30, 40],
    [50, 40],
  ]);
  addHouse(city, [41, 41]);
  return city;
}

describe('修路时定下路口类型', () => {
  it('四条路的红绿灯不留记录；第五条路动工时写入环岛，完工后还是环岛', () => {
    const city = createTransitTestCity();
    layRoad(city, [
      [30, 40],
      [50, 40],
    ]);
    startRoad(city, planRoad(city, NORTH_SOUTH));
    expect(city.state.intersectionOverrides.size).toBe(0);
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('signal');

    startRoad(city, planRoad(city, FIFTH_LEG));
    expect(city.state.intersectionOverrides.get(CENTER_TILE)).toBe('roundabout');
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('新路口的路还没修好时保留选择，也已经占住占地', () => {
    const city = createTransitTestCity();
    layRoad(city, [
      [30, 40],
      [50, 40],
    ]);
    startRoad(city, planRoad(city, NORTH_SOUTH, PICK_ROUNDABOUT));
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(findRoundaboutCovering(city.state, tileIndexOf(42, 42))).toBe(CENTER_TILE);
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('拆到剩两条路时路口消失，记录和占地一起清掉', () => {
    const city = createCrossCity();
    startRoad(city, planRoad(city, FIFTH_LEG));
    advance(city, 60);
    const roadIds = [CENTER_TILE - 256, tileIndexOf(41, 39)].map(
      (tile) => city.state.groundRoadGrid[tile] ?? 0,
    );
    const demolition = previewDemolish(city.state, { roadSegmentIds: roadIds });
    expect(commitDemolish(city.state, demolition, city.now).ok).toBe(true);
    advance(city, 11);
    expect(kindAt(city, CENTER)).toBeUndefined();
    expect(city.state.intersectionOverrides.size).toBe(0);
    expect(findRoundaboutCovering(city.state, tileIndexOf(42, 42))).toBeUndefined();
  });
});

describe('占地上有楼的环岛', () => {
  it('预览把占地上的楼算进征收，修路的价钱不变', () => {
    const city = createOccupiedStreet();
    const signal = planRoad(city, NORTH_SOUTH);
    expect(signal).toMatchObject({ expropriatedBuildingCount: 0, expropriatedPopulation: 0 });
    expect(planRoad(city, NORTH_SOUTH, PICK_ROUNDABOUT)).toMatchObject({
      valid: true,
      expropriatedBuildingIds: [HOUSE_ID],
      expropriatedBuildingCount: 1,
      expropriatedPopulation: HOUSE_RESIDENTS,
      totalCost: signal.totalCost,
      effectiveDurationSec: VACATE_SEC,
    });
  });

  it('搬空以前是红绿灯但已经占地，搬空那一刻成为环岛', () => {
    const city = createCrossCity();
    addHouse(city, [41, 41]);
    startRoad(city, planRoad(city, FIFTH_LEG, PICK_ROUNDABOUT));
    expect(city.state.buildings.get(HOUSE_ID)?.status).toBe('vacating');
    advance(city, VACATE_SEC - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(city.state, tileIndexOf(38, 38))).toBe(CENTER_TILE);
    advance(city, 1);
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('没有路同时完工时，最后一栋楼搬走也会让路口成为环岛', () => {
    const city = createCrossCity();
    const house = addHouse(city, [41, 41]);
    claimRoundabout(city, CENTER);
    upsertBuilding(city.state, { ...house, status: 'vacating', statusSince: city.now });
    advance(city, VACATE_SEC - 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    advance(city, 1);
    expect(city.state.buildings.has(HOUSE_ID)).toBe(false);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });

  it('10 秒内撤销后楼留下，路口还是红绿灯，占地放开', () => {
    const city = createCrossCity();
    const house = addHouse(city, [41, 41]);
    const { undoRecord } = startRoad(city, planRoad(city, FIFTH_LEG, PICK_ROUNDABOUT));
    advance(city, 9);
    expect(undoLastAction(city.state, undoRecord, city.now).ok).toBe(true);
    advance(city, VACATE_SEC);
    expect(city.state.buildings.get(HOUSE_ID)).toMatchObject({
      status: 'active',
      residentsByEdu: house.residentsByEdu,
    });
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(city.state, CENTER_TILE)).toBeUndefined();
  });
});

describe('占地上的森林', () => {
  it('不收钱，也不记成清过的森林', () => {
    const city = createCrossCity();
    const bare = planRoad(city, FIFTH_LEG);
    city.terrain.surface[tileIndexOf(42, 42)] = TERRAIN_SURFACE.FOREST;
    const plan = planRoad(city, FIFTH_LEG);
    expect(plan).toMatchObject({
      totalCost: bare.totalCost,
      forestCost: 0,
      clearedForestTiles: [],
    });
    expect(plan.intersections[0]?.kind).toBe('roundabout');
    startRoad(city, plan);
    expect(city.state.clearedForestTiles).toBe(0);
  });
});

describe('换建成的路口类型', () => {
  const toggle = ({ state, terrain, now }: TransitTestCity, tile: number) =>
    toggleIntersectionKind(state, terrain, tile, now);

  it('红绿灯和环岛可以来回换，换回红绿灯后占地放开', () => {
    const city = createCrossCity();
    expect(toggle(city, CENTER_TILE)).toMatchObject({ ok: true, nextKind: 'roundabout' });
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('roundabout');
    expect(toggle(city, CENTER_TILE)).toMatchObject({ ok: true, nextKind: 'signal' });
    advance(city, 1);
    expect(kindAt(city, CENTER)).toBe('signal');
    expect(findRoundaboutCovering(city.state, CENTER_TILE)).toBeUndefined();
  });

  it('占地放不下或还有楼时换不成环岛，也不收钱', () => {
    const occupied = createCrossCity();
    addHouse(occupied, [41, 41]);
    const flooded = createCrossCity();
    flooded.terrain.surface[tileIndexOf(42, 42)] = TERRAIN_SURFACE.LAKE;
    for (const city of [occupied, flooded]) {
      const { money } = city.state;
      expect(toggle(city, CENTER_TILE)).toEqual({ ok: false, errorCode: 'INVALID_PLAN' });
      expect(city.state.money).toBe(money);
      expect(city.state.intersectionOverrides.size).toBe(0);
    }
  });

  it('环岛接上新路仍是环岛', () => {
    const city = createRoundaboutCity();
    startRoad(city, planRoad(city, FIFTH_LEG, { [CENTER_TILE]: 'signal' }));
    advance(city, 60);
    expect(kindAt(city, CENTER)).toBe('roundabout');
  });
});
