import type { SyncFacilityObject } from '@city-link/protocol';
import { ROAD_LAYER_KIND, SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import {
  createTransportCity,
  draftRail,
  draftRailStation,
  runTraffic,
} from '../gallery/transport-city';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { computeFacilityLoadBps } from './facility-load';
import { collectLinkedStationTiles } from './rail-links';
import { TrafficFlowLoader } from './traffic-flow-loader';
import {
  createBuildingFlowRequest,
  createFacilityFlowRequest,
  createRoadFlowRequest,
} from './traffic-flow-request';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const RAIL_Y = 43;
const FAR_RAIL_Y = 38;

const at = (x: number, y: number): number => tileIndexOf(x, y, SIM_MAP_SIZE);

function createLink(tiles: readonly number[], forward: number, backward: number) {
  return {
    tiles: Uint16Array.from(tiles),
    forward,
    backward,
    capacity: 1_000,
    congestionBps: 10_000,
  };
}

describe('立交的负荷', () => {
  it('取占地里最挤的一段，占地外的路不算', () => {
    const links = [
      createLink([at(10, 10), at(11, 10)], 200, 200),
      createLink([at(12, 12), at(13, 12)], 500, 400),
      createLink([at(14, 10), at(15, 10)], 2_000, 0),
    ];
    const rect = { anchorX: 10, anchorY: 10, width: 4, depth: 4 };
    expect(computeFacilityLoadBps({ links }, rect)).toBe(9_000);
    expect(computeFacilityLoadBps({ links: [] }, rect)).toBe(0);
  });
});

describe('同一张铁路网上的车站', () => {
  it('只收和点的铁轨连着的站', () => {
    const city = createTransportCity({ metrics: METRICS });
    for (const y of [RAIL_Y, FAR_RAIL_Y]) {
      draftRail(city, [16, y], [30, y]);
      city.commitAndFinish();
      draftRailStation(city, 'rail_freight_station', [22, y]);
      city.commitAndFinish();
    }
    const tiles = collectLinkedStationTiles(city.state, [at(17, RAIL_Y)]);
    expect(tiles).toHaveLength(8);
    expect(tiles).toContain(at(22, RAIL_Y));
    expect(tiles).not.toContain(at(22, FAR_RAIL_Y));
    expect(collectLinkedStationTiles(city.state, [at(100, 100)])).toEqual([]);
  });
});

describe('车流去向', () => {
  it('按选中的对象写标题', () => {
    const city = createTransportCity({ metrics: METRICS });
    const { buildings } = city.session.getRenderSnapshot();
    const titles = buildings.map((building) => createBuildingFlowRequest(building, []).title);
    expect(new Set(titles)).toEqual(
      new Set(['这栋住宅的车', '这栋商场的车', '这栋办公楼的车', '这座工厂的车']),
    );
  });

  it('高架和地面的路分开查', () => {
    const road = { id: 1, tiles: Uint16Array.from([at(10, 10)]), grade: 'highway' } as never;
    const ground = createRoadFlowRequest({ ...(road as object), elevated: false } as never, 5);
    const elevated = createRoadFlowRequest({ ...(road as object), elevated: true } as never, 5);
    expect(ground).toMatchObject({
      title: '这段路的车',
      target: { layer: ROAD_LAYER_KIND.GROUND_HIGHWAY },
    });
    expect(elevated).toMatchObject({
      title: '这段高架的车',
      target: { layer: ROAD_LAYER_KIND.ELEVATED_HIGHWAY },
    });
  });

  it('选中立交时点亮它的全部占地', () => {
    const interchange = {
      id: 9,
      kind: 'interchange',
      subtype: 'cloverleaf',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 3,
      depth: 2,
    } as unknown as SyncFacilityObject;
    const request = createFacilityFlowRequest(interchange);
    expect(request.target).toEqual({ kind: 'object', objectId: 9 });
    expect(request.tiles).toHaveLength(6);
  });

  it('分许多帧算和一口气算完的结果一样，算完以后不再给结果', () => {
    const city = createTransportCity({ metrics: METRICS });
    runTraffic(city);
    const home = [...city.state.buildings.values()].find(({ type }) => type === 'residential');
    const target = { kind: 'object', objectId: home?.id ?? 0 } as const;
    const whole = new TrafficFlowLoader(city.session, target).finish();
    expect(whole?.length).toBeGreaterThan(0);

    let clock = 0;
    const loader = new TrafficFlowLoader(city.session, target, () => (clock += 1));
    let sliced = loader.step();
    let frames = 1;
    while (!sliced && frames < 100_000) {
      sliced = loader.step();
      frames += 1;
    }
    expect(frames).toBeGreaterThan(1);
    expect(sliced).toEqual(whole);
    expect(loader.step()).toBeNull();
    expect(loader.finish()).toBeNull();
  });
});
