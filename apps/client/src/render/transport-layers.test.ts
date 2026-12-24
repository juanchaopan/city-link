import {
  addRoadSegment,
  BALANCE_CONFIG_V1,
  SIM_MAP_SIZE,
  tileIndexOf,
  type TrafficLoadView,
  type TransitUsageView,
} from '@city-link/sim';
import { Container } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import { createBuildController } from '../game/build-controller';
import { createCitySimSession, type ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { ReadonlyTransitLineItem } from '../game/transport-view';
import { createZoneShowcaseTerrain } from '../gallery/zone-showcase';
import { type CityMapView, createCityMapView } from './city-map-view';
import { tileToWorld } from './map-camera';
import { computeJamAlpha, JAM_BLINK_MS } from './traffic-overlay';
import { buildTrafficLanes, buildTrafficLinkPaths, listBusServices } from './traffic-paths';
import { TransitLayer } from './transit-layer';
import {
  TransportLayers,
  UNDERGROUND_GROUND_ALPHA,
  UNDERGROUND_REVEAL_MS,
} from './transport-layers';

const ROAD_Y = 40;
const TERRAIN = createZoneShowcaseTerrain();
/** 地下视图完全显现时，盖住地面的底色有多深。 */
const FULL_COVER_ALPHA = 1 - UNDERGROUND_GROUND_ALPHA;

function rowTiles(x0: number, x1: number, y = ROAD_Y): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => tileIndexOf(x0 + i, y, SIM_MAP_SIZE));
}

/** 沿着横路开通的一条线，两头各有一站。 */
function createLine(overrides: Partial<ReadonlyTransitLineItem> = {}): ReadonlyTransitLineItem {
  const path = rowTiles(10, 40);
  return {
    id: 7,
    mode: 'bus',
    number: 1,
    colorIndex: 0,
    suspended: false,
    status: 'active',
    loop: false,
    stops: [path[0] ?? 0, path.at(-1) ?? 0],
    path,
    ...overrides,
  };
}

/** 一条横路，两个方向的负荷由参数定。 */
function createSnapshot(forward: number, backward: number): ReadonlyRoadRenderSnapshot {
  const session = createCitySimSession({
    terrain: { size: SIM_MAP_SIZE, heights: TERRAIN.heights, surface: TERRAIN.surface },
    enableHourlyPipeline: false,
  });
  const tiles = rowTiles(10, 40);
  addRoadSegment(session.getState(), { grade: 'two_lane', elevated: false, tiles });
  session.notifyStateMutated();
  const snapshot = session.getRenderSnapshot(0);
  const link = { tiles: Uint16Array.from(tiles), forward, backward, capacity: 1_000 };
  const loads: TrafficLoadView = {
    ...snapshot.transport.getTrafficLoads(),
    links: [{ ...link, congestionBps: 10_000 }],
    intersections: [],
  };
  return { ...snapshot, transport: { ...snapshot.transport, getTrafficLoads: () => loads } };
}

function withTransitLines(
  snapshot: ReadonlyRoadRenderSnapshot,
  transitLines: readonly ReadonlyTransitLineItem[],
): ReadonlyRoadRenderSnapshot {
  const { transport } = snapshot;
  return {
    ...snapshot,
    transport: { ...transport, lists: { ...transport.lists, transitLines } },
  };
}

function createView(snapshot: ReadonlyRoadRenderSnapshot): CityMapView {
  const map = createCityMapView({ terrain: TERRAIN, viewport: { width: 390, height: 844 } });
  const center = tileToWorld(25, ROAD_Y);
  map.setCameraInstant(center.x, center.y, 1);
  map.setSimSnapshot(snapshot);
  return map;
}

/** 画了东西的子图层里最高的一点；空的图层不算。 */
function topOfDrawn({ children }: Container): number {
  const drawn = children.map((child) => child.getLocalBounds()).filter(({ height }) => height > 0);
  if (drawn.length === 0) throw new Error('什么都没画');
  return Math.min(...drawn.map(({ minY }) => minY));
}

describe('地图上的交通图层', () => {
  it('交通视图里两个方向各有一列箭头，只有一个方向有车时少一半', () => {
    const countArrows = (forward: number, backward: number): number => {
      const map = createView(createSnapshot(forward, backward));
      expect(map.getRenderStats().transport.arrowCount).toBe(0);
      map.setDataView('traffic');
      const { arrowCount } = map.getRenderStats().transport;
      map.destroy();
      return arrowCount;
    };
    const oneWay = countArrows(300, 0);
    expect(oneWay).toBeGreaterThan(5);
    expect(Math.abs(countArrows(300, 300) - oneWay * 2)).toBeLessThanOrEqual(2);
  });

  it('公交和货运分项里不画负荷箭头', () => {
    const map = createView(createSnapshot(300, 300));
    map.setDataView('traffic');
    map.setTrafficSubMode('transit');
    expect(map.getRenderStats().transport.arrowCount).toBe(0);
    map.setTrafficSubMode('freight');
    expect(map.getRenderStats().transport.arrowCount).toBe(0);
    map.setTrafficSubMode('all');
    expect(map.getRenderStats().transport.arrowCount).toBeGreaterThan(0);
    map.destroy();
  });

  it('放大到街道时路上有车，拉远到预画图、打开地下视图或交通视图时没有', () => {
    const map = createView(createSnapshot(800, 800));
    expect(map.getRenderStats().transport.vehicleCount).toBeGreaterThan(0);
    for (const mode of ['metro', 'traffic'] as const) {
      map.setDataView(mode);
      expect(map.getRenderStats().transport.vehicleCount).toBe(0);
    }
    map.setDataView('none');
    expect(map.getRenderStats().transport.vehicleCount).toBeGreaterThan(0);
    const center = tileToWorld(25, ROAD_Y);
    map.setCameraInstant(center.x, center.y, 0.12);
    expect(map.getRenderStats()).toMatchObject({
      renderMode: 'baked',
      transport: { vehicleCount: 0 },
    });
    map.destroy();
  });

  it('打开地下视图时地面用 300 毫秒淡到 25%，关掉后变回来', () => {
    const layers = new TransportLayers(TERRAIN, new Container());
    const { groundCover, transit } = layers;
    expect(groundCover.visible || transit.undergroundView.visible).toBe(false);
    layers.setDataView('metro');
    layers.tick(UNDERGROUND_REVEAL_MS / 2);
    expect(groundCover.alpha).toBeCloseTo(FULL_COVER_ALPHA / 2);
    layers.tick(UNDERGROUND_REVEAL_MS / 2);
    expect(groundCover.alpha).toBeCloseTo(FULL_COVER_ALPHA);
    expect(transit.undergroundView).toMatchObject({ alpha: 1, visible: true });
    layers.setDataView('none');
    layers.tick(UNDERGROUND_REVEAL_MS);
    expect(groundCover.visible).toBe(false);
    layers.destroy();
  });

  it('时钟定住时直接显示地下视图显现完的样子', () => {
    const layers = new TransportLayers(TERRAIN, new Container());
    layers.setFrozenTime(0);
    layers.setDataView('metro');
    expect(layers.groundCover.alpha).toBeCloseTo(FULL_COVER_ALPHA);
    layers.destroy();
  });

  it('看公交客流时道路变淡，离开后恢复', () => {
    const roads = new Container();
    const layers = new TransportLayers(TERRAIN, roads);
    layers.setDataView('traffic');
    expect(roads.alpha).toBe(1);
    layers.setTrafficSubMode('transit');
    expect(roads.alpha).toBeLessThan(1);
    layers.setDataView('none');
    expect(roads.alpha).toBe(1);
    layers.destroy();
  });

  it('拥堵路段每秒从 100% 暗到 45% 再亮回来', () => {
    expect(computeJamAlpha(0)).toBe(1);
    expect(computeJamAlpha(JAM_BLINK_MS / 2)).toBeCloseTo(0.45);
    expect(computeJamAlpha(JAM_BLINK_MS)).toBe(1);
  });

  it('公交车次按最挤一段的人数算，只算在它走过的路上', () => {
    const snapshot = createSnapshot(500, 500);
    const line = createLine();
    const { busPassengerCapacity } = BALANCE_CONFIG_V1.traffic.pcuConversion;
    const usage = {
      lines: [{ lineId: line.id, peakSectionRiders: busPassengerCapacity * 2 + 1 }],
    } as unknown as TransitUsageView;
    const countTrips = (path: readonly number[]): number[] =>
      buildTrafficLanes(
        buildTrafficLinkPaths(TERRAIN, snapshot.roads, snapshot.transport.getTrafficLoads()),
        listBusServices([{ ...line, path }], usage, busPassengerCapacity),
        SIM_MAP_SIZE,
      ).map(({ busTrips }) => busTrips);
    expect(countTrips(line.path)).toEqual([3, 3]);
    expect(countTrips(rowTiles(10, 20))).toEqual([0, 0]);
  });

  it.each([
    { name: '公交', mode: 'bus' },
    { name: '地铁', mode: 'metro' },
  ] as const)('$name：线路暂停时站上方画断链图标，恢复后没有', ({ mode }) => {
    const snapshot = createSnapshot(0, 0);
    const layer = new TransitLayer(TERRAIN, () => undefined);
    const measureTop = (...suspended: readonly boolean[]): number => {
      const lines = suspended.map((isSuspended, i) =>
        createLine({ id: 7 + i, mode, number: 1 + i, suspended: isSuspended }),
      );
      layer.setSnapshot(withTransitLines(snapshot, lines));
      return topOfDrawn(mode === 'bus' ? layer.surfaceView : layer.undergroundView);
    };
    const activeTop = measureTop(false, false);
    expect(measureTop(true, true)).toBeLessThan(activeTop - 10);
    // 几条线合用一站时，有一条暂停就画
    expect(measureTop(false, true)).toBeLessThan(activeTop - 10);
    expect(measureTop(false, false)).toBe(activeTop);
    layer.destroy();
  });

  it.each([
    { name: '公交', mode: 'bus' },
    { name: '地铁', mode: 'metro' },
  ] as const)('$name：改线施工期间线和站都画在原走向上，完工后画新走向', ({ mode }) => {
    const layer = new TransitLayer(TERRAIN, () => undefined);
    layer.setBusLineDisplay('routes');
    const snapshot = createSnapshot(0, 0);
    /** 线和站两层各自画到哪里。 */
    const measure = (line: ReadonlyTransitLineItem): number[][] => {
      layer.setSnapshot(withTransitLines(snapshot, [line]));
      const { children } = mode === 'bus' ? layer.surfaceView : layer.undergroundView;
      return children.map((child) => {
        const { minX, maxX, minY, maxY } = child.getLocalBounds();
        return [minX, maxX, minY, maxY];
      });
    };
    const oldLine = createLine({ mode });
    const newPath = rowTiles(20, 60, ROAD_Y + 20);
    const newShape = { path: newPath, stops: [newPath[0] ?? 0, newPath.at(-1) ?? 0], loop: false };
    const { loop, stops, path } = oldLine;
    const before = measure(oldLine);
    const during = measure({
      ...oldLine,
      ...newShape,
      status: 'upgrading',
      operating: { loop, stops, path },
    });
    expect(during).toEqual(before);
    expect(measure({ ...oldLine, ...newShape })).not.toEqual(before);
    layer.destroy();
  });

  it('铁路、公交和地铁的虚影都能画出来，销毁后不再持有内容', () => {
    const session = createCitySimSession({
      terrain: { size: SIM_MAP_SIZE, heights: TERRAIN.heights, surface: TERRAIN.surface },
      enableHourlyPipeline: false,
      level: 8,
      money: 1_000_000_000,
    });
    const tiles = rowTiles(10, 40);
    addRoadSegment(session.getState(), { grade: 'two_lane', elevated: false, tiles });
    const controller = createBuildController({ session, nowMs: () => 0 });
    const layers = new TransportLayers(TERRAIN, new Container());
    const { surfaceView, undergroundView } = layers.transit;
    const measure = (): [number, number] => {
      layers.setPreview(controller.getSnapshot());
      return [surfaceView.getLocalBounds().width, undergroundView.getLocalBounds().width];
    };

    controller.selectTool('bus_line');
    controller.tapTransitTile(14, ROAD_Y);
    controller.tapTransitTile(30, ROAD_Y);
    expect(measure()[0]).toBeGreaterThan(200);
    controller.selectTool('rail_track');
    controller.beginStroke(50, 50);
    controller.updateStroke(70, 50);
    controller.endStroke();
    expect(measure()[0]).toBeGreaterThan(300);
    controller.selectTool('metro_line');
    controller.beginStroke(50, 60);
    controller.updateStroke(70, 60);
    controller.endStroke();
    const [surfaceWidth, undergroundWidth] = measure();
    expect(surfaceWidth).toBe(0);
    expect(undergroundWidth).toBeGreaterThan(300);
    layers.destroy();
    expect(surfaceView.destroyed && undergroundView.destroyed).toBe(true);
  });
});
