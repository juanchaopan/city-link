import {
  addRoadSegment,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  updateRoadSegment,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';

const ROAD_TILES = Array.from({ length: 20 }, (_, i) => tileIndexOf(10 + i, 40, SIM_MAP_SIZE));
const CROSS_ROAD_TILES = Array.from({ length: 20 }, (_, i) =>
  tileIndexOf(15, 30 + i, SIM_MAP_SIZE),
);

function createSession(): CitySimSession {
  const tileCount = SIM_MAP_SIZE * SIM_MAP_SIZE;
  return createCitySimSession({
    terrain: {
      size: SIM_MAP_SIZE,
      heights: new Uint8Array(tileCount).fill(1),
      surface: new Uint8Array(tileCount),
    },
    enableHourlyPipeline: false,
  });
}

function addRoad(session: CitySimSession, tiles: readonly number[]): number {
  return addRoadSegment(session.getState(), { grade: 'two_lane', elevated: false, tiles });
}

describe('快照里的交通列表', () => {
  it('有路在施工时，带进度的道路每份都是新的，交通图层读的道路和客流一直是同一个对象', () => {
    const session = createSession();
    const state = session.getState();
    const objectId = addRoad(session, ROAD_TILES);
    state.constructions.set(900, {
      id: 900,
      objectId,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      startedAt: 0,
      finishAt: 60_000,
      undoUntil: 10_000,
      paid: 100,
    });
    session.notifyStateMutated();

    const first = session.getRenderSnapshot(1_000);
    const second = session.getRenderSnapshot(2_000);
    expect(first.roads[0]?.construction).toBeDefined();
    expect(second.roads).not.toBe(first.roads);
    expect(second.transport.lists.roads).toBe(first.transport.lists.roads);
    expect(first.transport.lists.roads.map(({ tiles }) => tiles)).toEqual([ROAD_TILES]);
    expect(second.transport.getTransitUsage()).toBe(first.transport.getTransitUsage());
  });

  it('楼的状态变了、路没变时，道路、路口和线路还是同一份', () => {
    const session = createSession();
    addRoad(session, ROAD_TILES);
    addRoad(session, CROSS_ROAD_TILES);
    session.notifyStateMutated();
    const first = session.getRenderSnapshot(1_000);
    expect(first.intersections).toHaveLength(1);

    session.getState().buildingStatusVersion += 1;
    session.notifyStateMutated();
    const second = session.getRenderSnapshot(2_000);
    expect(second.buildings).not.toBe(first.buildings);
    expect(second.transport.lists.roads).toBe(first.transport.lists.roads);
    expect(second.transport.lists.transitLines).toBe(first.transport.lists.transitLines);
    expect(second.intersections).toBe(first.intersections);
  });

  it('多了一条路或换了等级时，道路换成新的一份', () => {
    const session = createSession();
    const state = session.getState();
    const roadId = addRoad(session, ROAD_TILES);
    session.notifyStateMutated();
    const first = session.getRenderSnapshot(1_000).transport.lists.roads;

    addRoad(session, CROSS_ROAD_TILES);
    rebuildRoadGridAndGraph(state);
    session.notifyStateMutated();
    const second = session.getRenderSnapshot(2_000).transport.lists.roads;
    expect(second).toHaveLength(2);
    expect(first).toHaveLength(1);

    updateRoadSegment(state, roadId, { grade: 'four_lane' });
    rebuildRoadGridAndGraph(state);
    session.notifyStateMutated();
    const third = session.getRenderSnapshot(3_000).roads;
    expect(third.find(({ id }) => id === roadId)?.grade).toBe('four_lane');
  });
});
