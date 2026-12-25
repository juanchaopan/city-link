/** 路口的效果页场景：修路时选类型（D3）、点路口换类型（E8）、撤销（D7）、施工（D8）和交通视图（F1）。 */

import { SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import type { Container } from 'pixi.js';
import type { CityScreenView } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { GALLERY_FIXED_TIME } from './fixtures';
import {
  createTransportCity,
  draftBusLine,
  MAIN_ROAD_Y,
  runTraffic,
  type TilePoint,
  type TransportCity,
} from './transport-city';
import { addRoadLine } from './zone-showcase';

export const JUNCTION_GALLERY_SCREENS = [
  'D3-roundabout',
  'D3-roundabout-unfit',
  'D3-on-roundabout',
  'D7-junction',
  'D8-junction',
  'E8-buildings',
  'E8-unfit',
  'E8-roundabout',
  'E8-no-money',
  'F1-roundabout',
  'F1-roundabout-bus',
] as const;

export type JunctionGalleryScreenId = (typeof JUNCTION_GALLERY_SCREENS)[number];

/** 四周是住宅的路口。 */
const BUILT_UP_JUNCTION: TilePoint = [26, 60];
/** 挨着自来水厂的路口。 */
const UNFIT_JUNCTION: TilePoint = [14, 60];
/** 城南空地上的路口。 */
const OPEN_JUNCTION: TilePoint = [34, 76];
const OPEN_ROAD_REACH = 7;
/** 主干道中间的路口，交通视图里换成环岛。 */
const TRAFFIC_JUNCTION: TilePoint = [34, MAIN_ROAD_Y];
const LOW_MONEY = 5_000;
const ZOOM = 1.3;
const MINUTE_MS = 60_000;
/** 按下以后过了 3 秒，还能撤销。 */
const JUST_PRESSED_AT = GALLERY_FIXED_TIME - 3_000;
/** 按下以后过了 15 秒，只能按住取消。 */
const UNDER_WAY_AT = GALLERY_FIXED_TIME - 15_000;
const LONG_AGO = GALLERY_FIXED_TIME - 60 * MINUTE_MS;
/** 换环岛时搬楼、开公交线都在这么久以内完工。 */
const WORK_WINDOW_MS = 5 * MINUTE_MS;

type SceneBuilder = (metrics: UiLayoutMetrics) => CityScreenView;

function tileOf([x, y]: TilePoint): number {
  return tileIndexOf(x, y, SIM_MAP_SIZE);
}

/** 示范城南边的空地上多一个十字路口。 */
function createJunctionCity(metrics: UiLayoutMetrics): TransportCity {
  const city = createTransportCity({ metrics });
  const [x, y] = OPEN_JUNCTION;
  addRoadLine(city.state, { x0: x - OPEN_ROAD_REACH, y0: y, x1: x + OPEN_ROAD_REACH, y1: y });
  addRoadLine(city.state, { x0: x, y0: y - OPEN_ROAD_REACH, x1: x, y1: y + OPEN_ROAD_REACH });
  city.session.notifyStateMutated(undefined, undefined, { refreshDerived: true });
  return city;
}

function convert({ controller }: TransportCity, junction: TilePoint, atMs: number): void {
  const result = controller.toggleBuiltIntersectionKind(tileOf(junction), atMs);
  if (!result.ok) throw new Error(`效果页的路口换不了：${JSON.stringify(result)}`);
}

function createCityWithRoundabout(metrics: UiLayoutMetrics, atMs: number): TransportCity {
  const city = createJunctionCity(metrics);
  convert(city, OPEN_JUNCTION, atMs);
  return city;
}

function draftRoad({ controller }: TransportCity, from: TilePoint, to: TilePoint): void {
  controller.selectTool('two_lane');
  controller.beginStroke(...from);
  controller.updateStroke(...to);
  controller.endStroke();
}

/** 画一条没确认的路；`chosen` 是改选成环岛的路口。 */
function buildRoadPreview(
  city: TransportCity,
  [from, to]: readonly [TilePoint, TilePoint],
  chosen?: TilePoint,
): CityScreenView {
  draftRoad(city, from, to);
  if (chosen) city.controller.togglePreviewIntersectionKind(tileOf(chosen));
  const focus: TilePoint = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  return city.mount({ focus, zoom: ZOOM });
}

function openJunction(city: TransportCity, junction: TilePoint, money?: number): CityScreenView {
  const screen = city.mount({ focus: junction, zoom: ZOOM, money });
  if (!screen.buildHost?.openInspectBubbleAtTile(tileOf(junction))) {
    throw new Error(`效果页在 ${junction.join('，')} 没有点到路口`);
  }
  return screen;
}

function buildConverting(metrics: UiLayoutMetrics, pressedAt: number): CityScreenView {
  const city = createJunctionCity(metrics);
  convert(city, BUILT_UP_JUNCTION, pressedAt);
  return openJunction(city, BUILT_UP_JUNCTION);
}

/** 大城的主干道上有一个环岛，两条公交线经过它：一条直着过去，一条转弯。 */
function createRoundaboutTrafficCity(metrics: UiLayoutMetrics): TransportCity {
  const city = createTransportCity({ metrics, scale: 'big' });
  const [x, y] = TRAFFIC_JUNCTION;
  const works: readonly (() => void)[] = [
    () => {
      convert(city, TRAFFIC_JUNCTION, LONG_AGO);
    },
    ...[[x + 5, y] as const, [x, y - 4] as const].map((end) => () => {
      draftBusLine(city, [[x - 5, y], end]);
      city.controller.confirmPreview(LONG_AGO + WORK_WINDOW_MS);
      city.controller.exitBuildMode();
    }),
  ];
  works.forEach((start, i) => {
    start();
    city.session.stepFrame(LONG_AGO + (i + 1) * WORK_WINDOW_MS);
  });
  runTraffic(city);
  return city;
}

function buildTrafficView(
  metrics: UiLayoutMetrics,
  trafficSubMode: 'all' | 'transit',
): CityScreenView {
  const city = createRoundaboutTrafficCity(metrics);
  const screen = city.mount({ focus: TRAFFIC_JUNCTION, zoom: ZOOM });
  screen.openServiceDataView('traffic', { trafficSubMode, source: 'view-tray', frozenTimeMs: 0 });
  return screen;
}

const SCENES: Readonly<Record<JunctionGalleryScreenId, SceneBuilder>> = {
  'D3-roundabout': (metrics) =>
    buildRoadPreview(
      createJunctionCity(metrics),
      [
        [30, 54],
        [30, 60],
      ],
      [30, 60],
    ),
  'D3-roundabout-unfit': (metrics) =>
    buildRoadPreview(createJunctionCity(metrics), [
      [32, 54],
      [32, 60],
    ]),
  'D3-on-roundabout': (metrics) =>
    buildRoadPreview(createCityWithRoundabout(metrics, LONG_AGO), [
      [32, 71],
      [32, 81],
    ]),
  'D7-junction': (metrics) =>
    openJunction(createCityWithRoundabout(metrics, JUST_PRESSED_AT), OPEN_JUNCTION),
  'D8-junction': (metrics) => buildConverting(metrics, UNDER_WAY_AT),
  'E8-buildings': (metrics) => openJunction(createJunctionCity(metrics), BUILT_UP_JUNCTION),
  'E8-unfit': (metrics) => openJunction(createJunctionCity(metrics), UNFIT_JUNCTION),
  'E8-roundabout': (metrics) =>
    openJunction(createCityWithRoundabout(metrics, LONG_AGO), OPEN_JUNCTION),
  'E8-no-money': (metrics) => openJunction(createJunctionCity(metrics), OPEN_JUNCTION, LOW_MONEY),
  'F1-roundabout': (metrics) => buildTrafficView(metrics, 'all'),
  'F1-roundabout-bus': (metrics) => buildTrafficView(metrics, 'transit'),
};

/** 构造一个路口效果页场景。 */
export function buildJunctionGalleryShowcase(
  screenId: JunctionGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  const { view } = SCENES[screenId](metrics);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
