/** 交通场景共用的示范城：一片方格路网，西边住宅、东边公司；客流和负荷由模拟层自己算出来。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CitySimState,
  rebuildRoadGridAndGraph,
  recomputeNearbyMallMask,
  recomputeUtilities,
  TrafficAssigner,
  upsertFacility,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { type BuildController, createBuildController } from '../game/build-controller';
import { type CitySimSession, createCitySimSession } from '../game/city-sim-bridge';
import { computeXpForNextLevel } from '../game/start-flow';
import { tileToWorld } from '../render/map-camera';
import { type CityScreenView, createCityScreen } from '../ui/screens/city-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';
import {
  addRoadLine,
  type BuildingSeedSpec,
  createZoneShowcaseTerrain,
  seedBuilding,
} from './zone-showcase';

export type TilePoint = readonly [x: number, y: number];
/** 至少两个点的折线。 */
export type TileRoute = readonly [TilePoint, TilePoint, ...TilePoint[]];

/** 小城的人少，路都通畅；大城的人多，主干道会堵。 */
export type TransportCityScale = 'small' | 'big';

export interface TransportCityOptions {
  readonly metrics: UiLayoutMetrics;
  readonly scale?: TransportCityScale;
  readonly terrain?: TerrainData;
}

export interface TransportCityPose {
  readonly level?: number;
  readonly money?: number;
  readonly focus: TilePoint;
  readonly zoom?: number;
}

export interface TransportCity {
  readonly session: CitySimSession;
  readonly controller: BuildController;
  readonly state: CitySimState;
  /** 确认手上的预览，并等到完工。 */
  commitAndFinish(): void;
  /** 在定格时刻的画面，等级、资金和镜头按 `pose`。 */
  mount(pose: TransportCityPose): CityScreenView;
}

interface ScaleProfile {
  readonly density: BuildingSeedSpec['density'];
  readonly residentsPerHome: number;
  /** 每隔几个位置盖一栋楼。 */
  readonly lotStride: number;
}

const SCALE_PROFILE: Readonly<Record<TransportCityScale, ScaleProfile>> = {
  small: { density: 'low', residentsPerHome: 40, lotStride: 2 },
  big: { density: 'high', residentsPerHome: 260, lotStride: 1 },
};

/** 东西向的路；四车道的那条是主干道。 */
const ROAD_ROWS = [48, 54, 60, 66] as const;
/** 南北向的路。 */
const ROAD_COLUMNS = [18, 26, 34, 42, 50] as const;
export const MAIN_ROAD_Y = 54;

const ROAD_SPAN = { west: 14, east: 54, north: 46, south: 68 } as const;
/** 接水厂、电厂和燃气厂的路。 */
const PLANT_ROAD_COLUMNS = [4, 9] as const;
/** 楼在街区里相对西北角路口的偏移：每排三栋，前后两排。 */
const LOT_OFFSETS = [1, 4].flatMap((dy, side) => [1, 3, 5].map((dx) => ({ dx, dy, side })));
const FIRST_BUILDING_ID = 2_000;
const FIRST_PLANT_ID = 1_900;
const EMPLOYERS_PER_HOME = 4;
const TOP_LEVEL = 8;
const AMPLE_MONEY = 10_000_000_000;
const DEFAULT_MONEY = 4_820_300;
const HOUR_MS = 3_600_000;
const HOURS_PER_DAY = 24;
/** 算够几天，坐车的比例就稳定下来。 */
const SETTLE_DAYS = 3;
/** 第一项工程在定格前这么久动工，后面的一项接一项；到定格时完工的闪光早已放完。 */
const SHOWCASE_BUILD_TIME = GALLERY_FIXED_TIME - 7 * HOURS_PER_DAY * HOUR_MS;
/** 每项工程留这么久，够造完最长的一条线。 */
const WORK_WINDOW_MS = HOUR_MS;

type LotRole = 'home' | 'shop' | 'office' | 'factory';

const ROLE_SPEC: Readonly<Record<LotRole, Pick<BuildingSeedSpec, 'type' | 'category'>>> = {
  home: { type: 'residential', category: 'residential' },
  shop: { type: 'commercial', category: 'retail' },
  office: { type: 'commercial', category: 'businessService' },
  factory: { type: 'industrial', category: 'consumerGood' },
};

/** 西边两列街区是住宅，第三列的商场和办公楼一排隔一排，最东边是工厂。 */
function resolveLotRole(blockColumn: number, row: number): LotRole {
  if (blockColumn < 2) return 'home';
  if (blockColumn > 2) return 'factory';
  return row % 2 === 0 ? 'shop' : 'office';
}

function listLots(): readonly { readonly at: TilePoint; readonly role: LotRole }[] {
  return ROAD_ROWS.slice(0, -1).flatMap((roadY, row) =>
    ROAD_COLUMNS.slice(0, -1).flatMap((roadX, column) =>
      LOT_OFFSETS.map(({ dx, dy, side }) => ({
        at: [roadX + dx, roadY + dy] as const,
        role: resolveLotRole(column, row + side),
      })),
    ),
  );
}

function seedBuildings(
  state: CitySimState,
  { density, residentsPerHome, lotStride }: ScaleProfile,
): void {
  const share = Math.floor(residentsPerHome / 4);
  const people: [number, number, number, number] = [share, share, share, share];
  listLots().forEach(({ at: [x, y], role }, i) => {
    if (i % lotStride !== 0) return;
    seedBuilding(state, {
      id: FIRST_BUILDING_ID + i,
      ...ROLE_SPEC[role],
      variant: i % 3,
      x,
      y,
      w: 2,
      d: 2,
      density,
      stars: density === 'high' ? 3 : 2,
      ...(role === 'home' ? { residentsByEdu: people } : { jobsByStars: people }),
    });
  });
}

/** 每户一半的人上班，平均分给几家公司，公司轮着分。 */
function assignJobs(state: CitySimState, residentsPerHome: number): void {
  const buildings = [...state.buildings.values()];
  const homes = buildings.filter(({ type }) => type === 'residential');
  const employers = buildings.filter(({ type }) => type !== 'residential');
  state.jobAssignments = homes.flatMap((home, i) =>
    Array.from({ length: EMPLOYERS_PER_HOME }, (_, k) => ({
      residentialId: home.id,
      employerId: employers[(i * 5 + k * 7) % employers.length]?.id ?? home.id,
      edu: k,
      count: Math.floor(residentsPerHome / (EMPLOYERS_PER_HOME * 2)),
      transitRatioBps: 0,
      commuteMinutes: 1,
    })),
  );
}

/** 水厂、电厂、燃气厂放在西边路口外，供得上整座城。 */
function seedPlants(state: CitySimState): void {
  const subtypes = ['groundwaterPlant', 'thermalPowerPlant', 'gasPlant'] as const;
  const rows = [48, 53, 58, 63] as const;
  subtypes.forEach((subtype, column) => {
    rows.forEach((anchorY, row) => {
      const plant: SyncFacilityObject = {
        id: FIRST_PLANT_ID + column * rows.length + row,
        kind: 'utility_plant',
        subtype,
        level: 3,
        anchorX: 10 - column * 5,
        anchorY,
        width: 4,
        depth: 4,
        status: 'active',
        startedAt: 0,
        finishAt: 0,
      };
      upsertFacility(state, plant);
    });
  });
}

function seedRoads(state: CitySimState): void {
  const { west, east, north, south } = ROAD_SPAN;
  for (const y of ROAD_ROWS) {
    const grade = y === MAIN_ROAD_Y ? 'four_lane' : 'two_lane';
    addRoadLine(state, { x0: west, y0: y, x1: east, y1: y }, grade);
  }
  for (const x of [...PLANT_ROAD_COLUMNS, west, ...ROAD_COLUMNS]) {
    addRoadLine(state, { x0: x, y0: north, x1: x, y1: south });
  }
  addRoadLine(state, { x0: PLANT_ROAD_COLUMNS[0], y0: north, x1: west, y1: north });
}

function seedCity(state: CitySimState, profile: ScaleProfile): void {
  seedRoads(state);
  seedPlants(state);
  seedBuildings(state, profile);
  assignJobs(state, profile.residentsPerHome);
  rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
  recomputeUtilities(state, BALANCE_CONFIG_V1);
  recomputeNearbyMallMask(state, BALANCE_CONFIG_V1);
}

function mountCity(
  { metrics }: TransportCityOptions,
  terrain: TerrainData,
  { session, controller }: Pick<TransportCity, 'session' | 'controller'>,
  { level = TOP_LEVEL, money = DEFAULT_MONEY, focus, zoom = 0.96 }: TransportCityPose,
): CityScreenView {
  session.syncMeta({ level, money });
  controller.refreshPreview();
  const base = buildGalleryState('city', terrain);
  if (base.screen !== 'city') throw new Error('预期构建 city 基准态');
  const { populationSummary } = session.getRenderSnapshot(GALLERY_FIXED_TIME);
  const { x: worldX, y: worldY } = tileToWorld(focus[0], focus[1], 0);
  const xpForNextLevel = computeXpForNextLevel(level);
  return createCityScreen(
    metrics,
    {
      ...base,
      city: { ...base.city, level, xp: Math.floor(xpForNextLevel * 0.6), protectedUntil: 0 },
      terrain,
      money,
      displayMoney: money,
      logicalMoney: money,
      protectionDaysLeft: 0,
      population: populationSummary.totalPopulation,
      satisfactionTier: 'good',
      xpForNextLevel,
      clockNowMs: GALLERY_FIXED_TIME,
      initialCamera: { worldX, worldY, zoom },
    },
    {
      onRetryTerrain: () => undefined,
      simSession: session,
      buildController: controller,
      frozenSim: true,
      now: () => GALLERY_FIXED_TIME,
    },
  );
}

export function createTransportCity(options: TransportCityOptions): TransportCity {
  const terrain = options.terrain ?? createZoneShowcaseTerrain();
  const session = createCitySimSession({
    terrain,
    climate: terrain.header.climate,
    money: AMPLE_MONEY,
    level: TOP_LEVEL,
    enableHourlyPipeline: false,
  });
  const state = session.getState();
  seedCity(state, SCALE_PROFILE[options.scale ?? 'small']);
  session.notifyStateMutated(undefined, SHOWCASE_BUILD_TIME, { zoneChanged: true });
  const controller = createBuildController({ session, nowMs: () => GALLERY_FIXED_TIME });
  let clockMs = SHOWCASE_BUILD_TIME;

  return {
    session,
    controller,
    state,
    commitAndFinish() {
      const result = controller.confirmPreview(clockMs);
      if (!result.ok) throw new Error(`效果页的示范城造不出来：${JSON.stringify(result)}`);
      controller.exitBuildMode();
      clockMs += WORK_WINDOW_MS;
      session.stepFrame(clockMs);
    },
    mount: (pose) => mountCity(options, terrain, { session, controller }, pose),
  };
}

function dragStroke(
  { controller }: Pick<TransportCity, 'controller'>,
  from: TilePoint,
  to: TilePoint,
): void {
  controller.beginStroke(...from);
  controller.updateStroke(...to);
  controller.endStroke();
}

/** 拖出一段铁轨的预览。 */
export function draftRail(city: TransportCity, from: TilePoint, to: TilePoint): void {
  city.controller.selectTool('rail_track');
  dragStroke(city, from, to);
}

/** 把车站的虚影放到铁轨上。 */
export function draftRailStation(
  { controller }: TransportCity,
  tool: 'rail_freight_station' | 'rail_passenger_station',
  anchor: TilePoint,
): void {
  controller.selectTool(tool);
  controller.setRailStationAnchor(...anchor);
}

/** 依次点站；`loop` 时最后再点一次第一站。 */
export function draftBusLine(
  { controller }: TransportCity,
  stops: readonly TilePoint[],
  loop = false,
): void {
  controller.selectTool('bus_line');
  for (const stop of stops) controller.tapTransitTile(...stop);
  const [first] = stops;
  if (loop && first) controller.tapTransitTile(...first);
}

/** 沿折线拖出地铁，再在线上加站。 */
export function draftMetroLine(
  city: TransportCity,
  [first, second, ...rest]: TileRoute,
  extraStations: readonly TilePoint[] = [],
): void {
  city.controller.selectTool('metro_line');
  dragStroke(city, first, second);
  for (const point of rest) city.controller.appendSegmentFromEndpoint('end', ...point);
  for (const station of extraStations) city.controller.tapTransitTile(...station);
}

/** 走完几天的车流分配，得到稳定的负荷和客流。 */
export function runTraffic({ session, state }: TransportCity): void {
  const assigner = new TrafficAssigner(BALANCE_CONFIG_V1);
  for (let hour = 0; hour <= SETTLE_DAYS * HOURS_PER_DAY; hour += 1) {
    assigner.run(state, hour, () => true);
  }
  session.notifyStateMutated();
}
