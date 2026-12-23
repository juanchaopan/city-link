import { addRoadSegment, SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createCitySimSession } from './city-sim-bridge';

const ROAD_TILES = Array.from({ length: 20 }, (_, i) => tileIndexOf(10 + i, 40, SIM_MAP_SIZE));

describe('快照里的交通列表', () => {
  it('有路在施工时，带进度的道路每份都是新的，交通图层读的道路和客流一直是同一个对象', () => {
    const tileCount = SIM_MAP_SIZE * SIM_MAP_SIZE;
    const session = createCitySimSession({
      terrain: {
        size: SIM_MAP_SIZE,
        heights: new Uint8Array(tileCount).fill(1),
        surface: new Uint8Array(tileCount),
      },
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    const objectId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: ROAD_TILES,
    });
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
});
