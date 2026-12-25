import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  removeRoadSegment,
  SIM_MAP_SIZE,
  tileIndexOf,
  TrafficFlowQuery,
} from '@city-link/sim';
import { Graphics } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { type CitySimSession, createCitySimSession } from '../game/city-sim-bridge';
import { createTransportCity, runTraffic } from '../gallery/transport-city';
import { createZoneShowcaseTerrain, seedBuilding } from '../gallery/zone-showcase';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { type CityMapView, createCityMapView } from './city-map-view';
import { computeEntranceArrow } from './entrance-arrows';
import { tileToWorld, type WorldPoint, ZOOM_TIERS } from './map-camera';
import { tileWorldOf } from './path-geometry';

const TERRAIN = createZoneShowcaseTerrain();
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
const ROAD_Y = 40;
const CENTER = tileToWorld(24, ROAD_Y);
/** 箭头有七个顶点，每个两个数；地图上别的多边形都不是七边形。 */
const ARROW_NUMBERS = 14;

/** 路北边的楼、路南边的楼、没贴着路的楼，以及一块贴着路的农田。 */
const NORTH_ID = 101;
const SOUTH_ID = 102;
const DETACHED_ID = 103;
const FARM_ID = 104;

function addBuilding(
  session: CitySimSession,
  id: number,
  [x, y]: readonly [number, number],
  type: 'residential' | 'agricultural' = 'residential',
): void {
  seedBuilding(session.getState(), {
    id,
    type,
    category: type === 'residential' ? 'residential' : 'grain',
    variant: 0,
    x,
    y,
    w: 2,
    d: 2,
    density: 'low',
    stars: 1,
  });
}

/** 修一条东西向的路，返回编号。 */
function addRoadAt(session: CitySimSession, y: number): number {
  const tiles = Array.from({ length: 31 }, (_, i) => tileIndexOf(10 + i, y, SIM_MAP_SIZE));
  return addRoadSegment(session.getState(), { grade: 'two_lane', elevated: false, tiles });
}

function createSession(): CitySimSession {
  return createCitySimSession({
    terrain: { size: SIM_MAP_SIZE, heights: TERRAIN.heights, surface: TERRAIN.surface },
    enableHourlyPipeline: false,
  });
}

function createStreet(): CitySimSession {
  const session = createSession();
  addRoadAt(session, ROAD_Y);
  addBuilding(session, NORTH_ID, [20, ROAD_Y - 2]);
  addBuilding(session, SOUTH_ID, [24, ROAD_Y + 1]);
  addBuilding(session, DETACHED_ID, [24, ROAD_Y + 6]);
  addBuilding(session, FARM_ID, [28, ROAD_Y + 1], 'agricultural');
  session.notifyStateMutated();
  return session;
}

function createMap(session: CitySimSession, zoom: number): CityMapView {
  const map = createCityMapView({ terrain: TERRAIN, viewport: METRICS });
  map.setCameraInstant(CENTER.x, CENTER.y, zoom);
  map.setSimSnapshot(session.getRenderSnapshot(0));
  return map;
}

function countArrows(map: CityMapView): number {
  return map.getRenderStats().transport.entranceArrowCount;
}

/** 箭头的尖，和箭杆尾端的中点。 */
function endsOf(arrow: readonly number[]): { readonly tip: WorldPoint; readonly tail: WorldPoint } {
  const pointAt = (i: number): WorldPoint => ({
    x: arrow[i * 2] ?? NaN,
    y: arrow[i * 2 + 1] ?? NaN,
  });
  const [a, b] = [pointAt(3), pointAt(4)];
  return { tip: pointAt(0), tail: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

/** 箭头在屏幕上的朝向（弧度）。 */
function angleOf(arrow: readonly number[]): number {
  const { tip, tail } = endsOf(arrow);
  return Math.atan2(tip.y - tail.y, tip.x - tail.x);
}

/** 格子往南一步，在屏幕上的朝向。 */
const SOUTH_ANGLE = Math.atan2(1, -2);

/** `act` 期间画出的箭头。 */
function captureArrows(act: () => void): number[][] {
  const spy = vi.spyOn(Graphics.prototype, 'poly');
  act();
  const drawn = spy.mock.calls.map(([points]) => points as number[]);
  spy.mockRestore();
  return drawn.filter(({ length }) => length === ARROW_NUMBERS);
}

describe('出入口箭头的形状', () => {
  const footprint = { anchorX: 30, anchorY: 30, width: 3, depth: 2 };

  it.each([
    { name: '路在北边', door: [31, 29], expected: Math.atan2(-1, 2) },
    { name: '路在南边', door: [31, 32], expected: SOUTH_ANGLE },
    { name: '路在西边', door: [29, 31], expected: Math.atan2(-1, -2) },
    { name: '路在东边', door: [33, 31], expected: Math.atan2(1, 2) },
  ] as const)('$name：箭头朝那一边指', ({ door: [x, y], expected }) => {
    const doorTile = tileIndexOf(x, y, SIM_MAP_SIZE);
    expect(angleOf(computeEntranceArrow(TERRAIN, footprint, doorTile))).toBeCloseTo(expected);
  });
});

describe('地图上的出入口箭头', () => {
  it('街道档画出接了路的每栋楼，没接路的楼和农田不画', () => {
    const map = createMap(createStreet(), ZOOM_TIERS.street);
    expect(countArrows(map)).toBe(0);
    map.setDataView('traffic');
    expect(countArrows(map)).toBe(2);
    map.setCameraInstant(CENTER.x, CENTER.y, ZOOM_TIERS.closeup);
    expect(countArrows(map)).toBe(2);
    map.destroy();
  });

  it('拉远到街道档以外时只画被点的那栋，点没接路的楼或农田时不画', () => {
    const map = createMap(createStreet(), ZOOM_TIERS.district);
    map.setDataView('traffic');
    expect(countArrows(map)).toBe(0);
    const arrows = captureArrows(() => {
      map.setSelectedBuilding(NORTH_ID);
    });
    expect(countArrows(map)).toBe(1);
    expect(arrows.map(angleOf)).toEqual([expect.closeTo(SOUTH_ANGLE)]);
    for (const id of [DETACHED_ID, FARM_ID, null]) {
      map.setSelectedBuilding(id);
      expect(countArrows(map)).toBe(0);
    }
    map.destroy();
  });

  it.each([
    { name: '关掉视图', dataView: 'none', subMode: 'all' },
    { name: '换成地铁视图', dataView: 'metro', subMode: 'all' },
    { name: '换成公交客流', dataView: 'traffic', subMode: 'transit' },
    { name: '换成货运', dataView: 'traffic', subMode: 'freight' },
  ] as const)('$name：箭头全部销毁，回来时重新画', ({ dataView, subMode }) => {
    const map = createMap(createStreet(), ZOOM_TIERS.street);
    map.setSelectedBuilding(SOUTH_ID);
    expect(countArrows(map)).toBe(0);
    for (let round = 0; round < 2; round += 1) {
      map.setDataView('traffic');
      map.setTrafficSubMode('all');
      expect(countArrows(map)).toBe(2);
      map.setDataView(dataView);
      map.setTrafficSubMode(subMode);
      expect(countArrows(map)).toBe(0);
      expect(map.view.getChildByLabel('city-entrance-arrows', true)?.children).toEqual([]);
    }
    map.destroy();
  });

  it('只画视野附近的楼；镜头挪一点、快照里楼和路没变时不重画', () => {
    const session = createStreet();
    const map = createMap(session, ZOOM_TIERS.street);
    const drawn = captureArrows(() => {
      map.setDataView('traffic');
    });
    expect(drawn).toHaveLength(2);
    const redrawn = captureArrows(() => {
      map.setCameraInstant(CENTER.x + 5, CENTER.y, ZOOM_TIERS.street);
      map.refreshRoadOverlay(session.getRenderSnapshot(1_000));
    });
    expect(redrawn).toEqual([]);
    const far = tileToWorld(200, 200);
    map.setCameraInstant(far.x, far.y, ZOOM_TIERS.street);
    expect(countArrows(map)).toBe(0);
    map.setCameraInstant(CENTER.x, CENTER.y, ZOOM_TIERS.street);
    expect(countArrows(map)).toBe(2);
    map.destroy();
  });

  it('路拆了箭头就没有，另一边修了路就指向那边', () => {
    const session = createSession();
    const northRoadId = addRoadAt(session, ROAD_Y);
    addBuilding(session, SOUTH_ID, [20, ROAD_Y + 1]);
    session.notifyStateMutated();
    const map = createMap(session, ZOOM_TIERS.street);
    map.setDataView('traffic');
    expect(countArrows(map)).toBe(1);

    removeRoadSegment(session.getState(), northRoadId);
    session.notifyStateMutated();
    map.refreshRoadOverlay(session.getRenderSnapshot(1_000));
    expect(countArrows(map)).toBe(0);

    addRoadAt(session, ROAD_Y + 3);
    session.notifyStateMutated();
    const arrows = captureArrows(() => {
      map.refreshRoadOverlay(session.getRenderSnapshot(2_000));
    });
    expect(arrows.map(angleOf)).toEqual([expect.closeTo(SOUTH_ANGLE)]);
    map.destroy();
  });

  it('示范城里每栋住宅的箭头，都指向它的车流线出发的那一格', () => {
    const city = createTransportCity({ metrics: METRICS });
    runTraffic(city);
    const { buildings } = city.session.getRenderSnapshot();
    const homes = buildings.filter(({ type }) => type === 'residential');
    expect(homes.length).toBeGreaterThan(5);
    const map = createMap(city.session, ZOOM_TIERS.district);
    map.setDataView('traffic');
    for (const { id } of homes) {
      const [arrow = []] = captureArrows(() => {
        map.setSelectedBuilding(id);
      });
      const target = { kind: 'object', objectId: id } as const;
      const query = new TrafficFlowQuery(city.state, target, BALANCE_CONFIG_V1);
      query.run(() => true);
      const door = tileWorldOf(TERRAIN, query.getLines()[0]?.tiles[0] ?? -1);
      const { tip, tail } = endsOf(arrow);
      const distanceTo = ({ x, y }: WorldPoint): number => Math.hypot(door.x - x, door.y - y);
      expect(distanceTo(tip)).toBeLessThan(distanceTo(tail));
    }
    map.destroy();
  });
});
