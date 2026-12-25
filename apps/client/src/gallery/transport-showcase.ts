/** 铁路、公交、地铁和交通视图的效果页场景（D1、D9、D11、D13、D14、E3、E5、E9、E12、F1、F8），以及建成后的地图。 */

import { addRoadSegment, SIM_MAP_SIZE, TERRAIN_SURFACE, tileIndexOf } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { ButtonContainer } from '@pixi/ui';
import type { Container, FederatedPointerEvent } from 'pixi.js';
import type { ActiveBuildTool } from '../game/build-catalog';
import { MAX_BAKE_PER_FRAME } from '../render/chunk-atlas';
import { TOTAL_CHUNKS } from '../render/map-camera';
import type { TrafficSubMode } from '../render/traffic-overlay';
import type { CityScreenView } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  createTransportCity,
  draftBusLine,
  draftMetroLine,
  draftRail,
  draftRailStation,
  MAIN_ROAD_Y,
  runTraffic,
  type TilePoint,
  type TileRoute,
  type TransportCity,
  type TransportCityOptions,
} from './transport-city';
import { addRoadLine, createZoneShowcaseTerrain } from './zone-showcase';

export const TRANSPORT_GALLERY_SCREENS = [
  'D1-rail-locked',
  'D1-transit',
  'D1-transit-limit',
  'D9-bus',
  'D9-rail',
  'D11',
  'D11-station',
  'D11-slope',
  'D11-no-money',
  'D13',
  'D14',
  'D14-invalid',
  'E3-jam',
  'E5',
  'E9',
  'E9-hold',
  'E9-suspended',
  'E12-rail',
  'E12-freight',
  'E12-passenger',
  'F1',
  'F1-small',
  'F1-transit',
  'F1-freight',
  'F8',
  'city-traffic',
  'city-rail-overpass',
  'city-rail-overpass-far',
  'city-metro-station',
  'city-metro-station-far',
] as const;

export type TransportGalleryScreenId = (typeof TRANSPORT_GALLERY_SCREENS)[number];

const RAIL_Y = 43;
const RAIL_WEST: TilePoint = [16, RAIL_Y];
const RAIL_EAST: TilePoint = [54, RAIL_Y];
const FREIGHT_ANCHOR: TilePoint = [28, RAIL_Y];
const PASSENGER_ANCHOR: TilePoint = [44, RAIL_Y];
const BUS_LINE_LIMIT = 32;
const HOLD_PROGRESS = 0.5;
/** 坡上道口场景里，地面从这一列开始升高一级。 */
const SLOPE_X = 34;
/** 地铁按里程算钱，默认的资金不够造。 */
const METRO_MONEY = 20_000_000;
/** 拉远到地图换成预画图。 */
const FAR_ZOOM = 0.5;

/** 两条公交线都停的站。 */
const SHARED_STOP: TilePoint = [30, MAIN_ROAD_Y];
const MAIN_BUS_ROUTE: readonly TilePoint[] = [
  [20, MAIN_ROAD_Y],
  SHARED_STOP,
  [38, MAIN_ROAD_Y],
  [46, MAIN_ROAD_Y],
];
const SOUTH_BUS_ROUTE: TileRoute = [
  [22, 66],
  [38, 66],
  [50, 63],
];
const BUS_ROUTES: readonly (readonly TilePoint[])[] = [
  MAIN_BUS_ROUTE,
  [[22, 48], SHARED_STOP, [44, 60]],
  SOUTH_BUS_ROUTE,
];
const METRO_ROUTES: readonly TileRoute[] = [
  [
    [20, 57],
    [49, 57],
  ],
  [
    [30, 45],
    [30, 70],
  ],
];
/** 建成的地铁线中间那一站，在街区里。 */
const METRO_STATION: TilePoint = [30, 57];
/** 起点站落在一栋住宅上，要征收。 */
const METRO_DRAFT: TileRoute = [
  [22, 58],
  [34, 58],
  [40, 64],
];
const SELF_CROSSING_METRO_DRAFT: TileRoute = [
  [24, 58],
  [40, 58],
  [40, 66],
  [32, 58],
];
/** 几处跨线桥的中间。 */
const OVERPASS_FOCUS: TilePoint = [34, 37];

type SceneBuilder = (metrics: UiLayoutMetrics) => CityScreenView;

/** 铁路经过一条南北向的路，路口上有道口。 */
function createRailCity(options: TransportCityOptions): TransportCity {
  const city = createTransportCity(options);
  addRoadLine(city.state, { x0: 34, y0: 36, x1: 34, y1: 45 });
  addRoadLine(city.state, { x0: 28, y0: 45, x1: 33, y1: 45 });
  city.session.notifyStateMutated(undefined, undefined, { refreshDerived: true });
  return city;
}

function createCityWithRail(metrics: UiLayoutMetrics): TransportCity {
  const city = createRailCity({ metrics });
  draftRail(city, RAIL_WEST, RAIL_EAST);
  city.commitAndFinish();
  return city;
}

function createCityWithStations(metrics: UiLayoutMetrics): TransportCity {
  const city = createCityWithRail(metrics);
  draftRailStation(city, 'rail_freight_station', FREIGHT_ANCHOR);
  city.commitAndFinish();
  draftRailStation(city, 'rail_passenger_station', PASSENGER_ANCHOR);
  city.commitAndFinish();
  return city;
}

/** 直接修好一段地面高速，两头在同一个八方向上。 */
function addHighway({ state, session }: TransportCity, from: TilePoint, to: TilePoint): void {
  const [x0, y0] = from;
  const [x1, y1] = to;
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  const tiles = Array.from({ length: steps + 1 }, (_, i) =>
    tileIndexOf(x0 + Math.sign(x1 - x0) * i, y0 + Math.sign(y1 - y0) * i, SIM_MAP_SIZE),
  );
  addRoadSegment(state, { grade: 'highway', elevated: false, tiles });
  session.notifyStateMutated(undefined, undefined, { refreshDerived: true });
}

/** 两条铁路跨过三条高速：两处横竖相交，高速一先一后修；一处两条斜线在四格中间相交。 */
function createOverpassCity(metrics: UiLayoutMetrics): TransportCity {
  const city = createTransportCity({ metrics });
  addHighway(city, [31, 38], [31, 46]);
  draftRail(city, [26, RAIL_Y], [44, RAIL_Y]);
  city.commitAndFinish();
  draftRail(city, [33, 28], [41, 36]);
  city.commitAndFinish();
  addHighway(city, [38, 38], [38, 46]);
  addHighway(city, [41, 29], [33, 37]);
  return city;
}

/** 一条地铁线已经通车。 */
function createMetroCity(metrics: UiLayoutMetrics): TransportCity {
  const city = createTransportCity({ metrics });
  const route: TileRoute = [
    [22, 57],
    [46, 57],
  ];
  draftMetroLine(city, route, [METRO_STATION]);
  city.commitAndFinish();
  return city;
}

/** 大城：三条公交、两条地铁都在跑，车流和客流已经稳定。 */
function createBusyCity(metrics: UiLayoutMetrics): TransportCity {
  const city = createTransportCity({ metrics, scale: 'big' });
  for (const stops of BUS_ROUTES) {
    draftBusLine(city, stops);
    city.commitAndFinish();
  }
  for (const route of METRO_ROUTES) {
    draftMetroLine(city, route);
    city.commitAndFinish();
  }
  runTraffic(city);
  return city;
}

/** 高台西边是一道南北向的坡，铁路和路在坡上相交。 */
function createSlopeTerrain(): TerrainData {
  const base = createZoneShowcaseTerrain();
  const heights = new Uint8Array(base.heights);
  const surface = new Uint8Array(base.surface);
  const stride = SIM_MAP_SIZE + 1;
  for (let y = 32; y <= 46; y += 1) {
    heights.fill(2, y * stride + SLOPE_X + 1, y * stride + 49);
    surface.fill(
      TERRAIN_SURFACE.LAND,
      tileIndexOf(SLOPE_X - 4, y, SIM_MAP_SIZE),
      tileIndexOf(49, y, SIM_MAP_SIZE),
    );
  }
  return { ...base, heights, surface };
}

/** 拉远看全城；预画图每帧只画几块，先把整张画完。 */
function mountFar(city: TransportCity, focus: TilePoint): CityScreenView {
  const screen = city.mount({ focus, zoom: FAR_ZOOM });
  for (let baked = 0; baked < TOTAL_CHUNKS; baked += MAX_BAKE_PER_FRAME) screen.tickFrame(0);
  return screen;
}

/** 点一下托盘里的卡。 */
function tapCard(screen: CityScreenView, tool: ActiveBuildTool): void {
  const label = `build-card-${tool}`;
  const card = screen.view.getChildByLabel(label, true);
  if (!card) throw new Error(`效果页找不到卡片 ${label}`);
  const event = { global: { x: 0, y: 0 } } as unknown as FederatedPointerEvent;
  card.emit('pointerdown', event);
  card.emit('pointerup', event);
}

/** 打开建造托盘；`tapped` 是点了一下的卡，没解锁或到了上限时冒出提示。 */
function buildTray(
  city: TransportCity,
  category: 'roads' | 'transit',
  { level, tapped }: { readonly level: number; readonly tapped?: ActiveBuildTool },
): CityScreenView {
  city.session.syncMeta({ level });
  city.controller.openTray(category);
  const screen = city.mount({ level, focus: [30, MAIN_ROAD_Y] });
  if (tapped) tapCard(screen, tapped);
  return screen;
}

function buildBusLimitTray(metrics: UiLayoutMetrics): CityScreenView {
  const city = createTransportCity({ metrics });
  for (let i = 0; i < BUS_LINE_LIMIT; i += 1) {
    draftBusLine(city, MAIN_BUS_ROUTE);
    city.commitAndFinish();
  }
  return buildTray(city, 'transit', { level: 8, tapped: 'bus_line' });
}

function buildRailPreview(metrics: UiLayoutMetrics, money?: number): CityScreenView {
  const city = createRailCity({ metrics });
  draftRail(city, [28, RAIL_Y], [40, RAIL_Y]);
  return city.mount({ level: 4, money, focus: [34, 44], zoom: 1.05 });
}

function buildSlopeCrossing(metrics: UiLayoutMetrics): CityScreenView {
  const city = createRailCity({ metrics, terrain: createSlopeTerrain() });
  draftRail(city, [28, 40], [42, 40]);
  city.commitAndFinish();
  return city.mount({ level: 4, focus: [34, 41], zoom: 1.6 });
}

function buildStationPreview(metrics: UiLayoutMetrics): CityScreenView {
  const city = createCityWithRail(metrics);
  draftRailStation(city, 'rail_freight_station', FREIGHT_ANCHOR);
  return city.mount({ level: 4, focus: [32, 44], zoom: 1.05 });
}

function buildBusPreview(metrics: UiLayoutMetrics): CityScreenView {
  const city = createTransportCity({ metrics });
  const stops: readonly TilePoint[] = [
    [30, 54],
    [38, 54],
    [38, 60],
    [30, 60],
  ];
  draftBusLine(city, stops, true);
  return city.mount({ level: 6, focus: [34, 58], zoom: 1.05 });
}

function buildMetroPreview(metrics: UiLayoutMetrics, route: TileRoute): CityScreenView {
  const city = createTransportCity({ metrics });
  draftMetroLine(city, route);
  return city.mount({ money: METRO_MONEY, focus: [34, 60] });
}

function selectForDemolish({ controller }: TransportCity, target: TilePoint): void {
  controller.selectTool('demolish');
  controller.tapDemolishTile(...target);
}

function buildDemolish(city: TransportCity, target: TilePoint): CityScreenView {
  selectForDemolish(city, target);
  return city.mount({ focus: target });
}

function buildInspect(
  city: TransportCity,
  target: TilePoint,
  initialHoldProgress?: number,
): CityScreenView {
  const screen = city.mount({ focus: target });
  const tile = tileIndexOf(...target, SIM_MAP_SIZE);
  const isOpen = screen.buildHost?.openInspectBubbleAtTile(tile, { initialHoldProgress });
  if (!isOpen) throw new Error(`效果页在 ${target.join('，')} 没有点到东西`);
  return screen;
}

function buildTrafficFlow(metrics: UiLayoutMetrics): CityScreenView {
  const screen = buildInspect(createBusyCity(metrics), [29, 52]);
  const button = screen.view.getChildByLabel('building-inspect-traffic-button', true);
  if (!(button instanceof ButtonContainer)) throw new Error('楼的气泡里没有车流按钮');
  button.onPress.emit(button.button);
  return screen;
}

/** 中间那一站的路拆掉了，整条线就暂停。 */
function buildSuspendedLine(metrics: UiLayoutMetrics): CityScreenView {
  const city = createTransportCity({ metrics });
  const [firstStop, middleStop] = SOUTH_BUS_ROUTE;
  draftBusLine(city, SOUTH_BUS_ROUTE);
  city.commitAndFinish();
  runTraffic(city);
  selectForDemolish(city, middleStop);
  city.commitAndFinish();
  return buildInspect(city, firstStop);
}

function buildDataView(
  city: TransportCity,
  mode: 'traffic' | 'metro',
  trafficSubMode: TrafficSubMode = 'all',
): CityScreenView {
  const screen = city.mount({ focus: [32, 57], zoom: 0.8 });
  screen.openServiceDataView(mode, { trafficSubMode, source: 'view-tray', frozenTimeMs: 0 });
  return screen;
}

function buildSmallCityTraffic(metrics: UiLayoutMetrics): CityScreenView {
  const city = createTransportCity({ metrics });
  runTraffic(city);
  return buildDataView(city, 'traffic');
}

const SCENES: Readonly<Record<TransportGalleryScreenId, SceneBuilder>> = {
  'D1-rail-locked': (metrics) =>
    buildTray(createTransportCity({ metrics }), 'roads', { level: 2, tapped: 'rail_track' }),
  'D1-transit': (metrics) => buildTray(createTransportCity({ metrics }), 'transit', { level: 4 }),
  'D1-transit-limit': buildBusLimitTray,
  'D9-bus': (metrics) => buildDemolish(createBusyCity(metrics), [36, MAIN_ROAD_Y]),
  'D9-rail': (metrics) => buildDemolish(createCityWithStations(metrics), [38, RAIL_Y]),
  D11: (metrics) => buildRailPreview(metrics),
  'D11-station': buildStationPreview,
  'D11-slope': buildSlopeCrossing,
  'D11-no-money': (metrics) => buildRailPreview(metrics, 20_000),
  D13: buildBusPreview,
  D14: (metrics) => buildMetroPreview(metrics, METRO_DRAFT),
  'D14-invalid': (metrics) => buildMetroPreview(metrics, SELF_CROSSING_METRO_DRAFT),
  'E3-jam': (metrics) => buildInspect(createBusyCity(metrics), [36, MAIN_ROAD_Y]),
  E5: buildTrafficFlow,
  E9: (metrics) => buildInspect(createBusyCity(metrics), SHARED_STOP),
  'E9-hold': (metrics) => buildInspect(createBusyCity(metrics), SHARED_STOP, HOLD_PROGRESS),
  'E9-suspended': buildSuspendedLine,
  'E12-rail': (metrics) => buildInspect(createCityWithStations(metrics), [38, RAIL_Y]),
  'E12-freight': (metrics) => buildInspect(createCityWithStations(metrics), FREIGHT_ANCHOR),
  'E12-passenger': (metrics) => buildInspect(createCityWithStations(metrics), PASSENGER_ANCHOR),
  F1: (metrics) => buildDataView(createBusyCity(metrics), 'traffic'),
  'F1-small': buildSmallCityTraffic,
  'F1-transit': (metrics) => buildDataView(createBusyCity(metrics), 'traffic', 'transit'),
  'F1-freight': (metrics) => buildDataView(createBusyCity(metrics), 'traffic', 'freight'),
  F8: (metrics) => buildDataView(createBusyCity(metrics), 'metro'),
  'city-traffic': (metrics) => createBusyCity(metrics).mount({ focus: [34, 56], zoom: 1.2 }),
  'city-rail-overpass': (metrics) =>
    createOverpassCity(metrics).mount({ focus: OVERPASS_FOCUS, zoom: 1.1 }),
  'city-rail-overpass-far': (metrics) => mountFar(createOverpassCity(metrics), OVERPASS_FOCUS),
  'city-metro-station': (metrics) =>
    createMetroCity(metrics).mount({ focus: METRO_STATION, zoom: 1.6 }),
  'city-metro-station-far': (metrics) => mountFar(createMetroCity(metrics), METRO_STATION),
};

/** 构造一个交通效果页场景。 */
export function buildTransportGalleryShowcase(
  screenId: TransportGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  const { view } = SCENES[screenId](metrics);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
