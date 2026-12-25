import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { tileIndexOf } from './terrain-view';
import { TrafficFlowQuery } from './traffic-flow-query';
import { findBuildingDoorTile, getTrafficPlaces } from './traffic-places';
import { addBuilding, addCommute, runTrafficDay } from './traffic-test-kit';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

const NORTH_Y = 20;
const SOUTH_Y = 22;

/** 两条平行的路夹着一排空地，西边接在一起。 */
function createCity(southGrade: 'two_lane' | 'four_lane' | 'highway'): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [10, NORTH_Y],
    [30, NORTH_Y],
  ]);
  layRoad(
    city,
    [
      [10, SOUTH_Y],
      [30, SOUTH_Y],
    ],
    southGrade,
  );
  layRoad(city, [
    [10, NORTH_Y],
    [10, SOUTH_Y],
  ]);
  return city;
}

function findDoor({ state }: TransitTestCity, buildingId: number): number | undefined {
  return findBuildingDoorTile(state, buildingId, BALANCE_CONFIG_V1);
}

describe('楼的门口', () => {
  it.each([
    { name: '两边一样宽时取编号小的路面格', southGrade: 'two_lane', doorY: NORTH_Y },
    { name: '有更宽的路时开在宽的那条上', southGrade: 'four_lane', doorY: SOUTH_Y },
    { name: '高速公路上不开门', southGrade: 'highway', doorY: NORTH_Y },
  ] as const)('$name', ({ southGrade, doorY }) => {
    const city = createCity(southGrade);
    const id = addBuilding(city.state, { at: [20, 21] });
    expect(findDoor(city, id)).toBe(tileIndexOf(20, doorY));
  });

  it('不贴着路的楼和不存在的楼没有门口', () => {
    const city = createCity('two_lane');
    const id = addBuilding(city.state, { at: [20, 40] });
    expect(findDoor(city, id)).toBeUndefined();
    expect(findDoor(city, id + 1_000)).toBeUndefined();
  });

  it('逐栋查到的和车流分配用的是同一个门口，车流线也从那里出发', () => {
    const city = createCity('four_lane');
    const { state } = city;
    const homeId = addBuilding(state, { at: [14, 21], people: 400 });
    const workId = addBuilding(state, { at: [26, 19], people: 200, type: 'industrial' });
    addBuilding(state, { at: [40, 40], people: 400 });
    addCommute(state, homeId, workId, 200);
    const { index, doors } = getTrafficPlaces(state, BALANCE_CONFIG_V1);
    expect(index.all.map(({ id }) => findDoor(city, id) ?? -1)).toEqual(
      doors.map(({ tile }) => tile),
    );
    runTrafficDay(state);
    const target = { kind: 'object', objectId: homeId } as const;
    const query = new TrafficFlowQuery(state, target, BALANCE_CONFIG_V1);
    query.run(() => true);
    const [line] = query.getLines();
    expect(line?.tiles[0]).toBe(findDoor(city, homeId));
    expect(line?.tiles.at(-1)).toBe(findDoor(city, workId));
  });
});
