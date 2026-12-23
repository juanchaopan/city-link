/**
 * 金标准套件的交通用例：逐户找路和按大区汇总两种做法，替代路线、公交和地铁换乘、坐车比例、
 * 外来车和中途存档。
 */

import { previewBusLine } from './bus-line-planner';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { sha256Hex } from './crypto';
import { previewMetroLine } from './metro-line-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { SimScheduler } from './scheduler';
import { addRoadSegment, createCitySimState, upsertBuilding } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { TrafficAssigner } from './traffic-assigner';
import { TrafficFlowQuery } from './traffic-flow-query';
import type { ExternalTrip } from './traffic-inputs';
import { getTrafficLoadView, getTransitUsageView, listHomeCommutes } from './traffic-views';
import { commitTransitLine } from './transit-actions';
import type { TransitLinePlan } from './transit-plan';

const CITY_LEVEL = 8;
const HOURS_PER_DAY = 24;
const FIRST_HOME_ID = 1_000;
const FIRST_WORK_ID = 2_000;
const RELOAD_HOUR = 61;
/** 线路动工的时刻。 */
const LINES_START_AT = 1_000;

/** 让这座小城也按大区汇总出行，用大城的算法。 */
const ZONED_CONFIG: BalanceConfig = {
  ...BALANCE_CONFIG_V1,
  traffic: { ...BALANCE_CONFIG_V1.traffic, doorToDoorMaxOrigins: 0 },
};

const EXTERNAL_TRIPS: readonly ExternalTrip[] = [
  { fromTile: tileIndexOf(104, 120), toTile: tileIndexOf(170, 120), trips: 90 },
  { fromTile: tileIndexOf(104, 120), toTile: tileIndexOf(112, 110), trips: 11 },
];

function layLine(
  state: CitySimState,
  [x, y]: readonly [number, number],
  [dx, dy]: readonly [number, number],
  length: number,
): void {
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: Array.from({ length }, (_, i) => tileIndexOf(x + dx * i, y + dy * i)),
    status: 'active',
  });
}

function addBuilding(
  state: CitySimState,
  id: number,
  type: 'residential' | 'commercial' | 'industrial',
  [anchorX, anchorY]: readonly [number, number],
  people: number,
): void {
  const isHome = type === 'residential';
  const category = { residential: 'residential', commercial: 'retail', industrial: 'consumerGood' };
  upsertBuilding(state, {
    id,
    type,
    anchorX,
    anchorY,
    width: 1,
    depth: 1,
    doorRoadId: 0,
    category: category[type],
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'medium',
    stars: 1,
    residentsByEdu: [isHome ? people : 0, 0, 0, 0],
    jobsByStars: [isHome ? 0 : people, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
}

/** 三个大区宽的路网：西边是住宅，东边是公司，两头各有一座商场。 */
function createCity(): CitySimState {
  const state = createCitySimState({ level: CITY_LEVEL, money: 200_000_000 });
  layLine(state, [104, 110], [1, 0], 67);
  layLine(state, [104, 120], [1, 0], 67);
  for (const x of [106, 130, 150, 168]) layLine(state, [x, 106], [0, 1], 20);
  for (let i = 0; i < 12; i++) {
    addBuilding(state, FIRST_HOME_ID + i, 'residential', [107 + i * 2, 121], 150 + i * 5);
    addBuilding(state, FIRST_WORK_ID + i, 'industrial', [145 + i * 2 - (i % 2), 109], 140);
  }
  addBuilding(state, FIRST_WORK_ID + 20, 'commercial', [112, 111], 40);
  addBuilding(state, FIRST_WORK_ID + 21, 'commercial', [160, 111], 60);
  state.jobAssignments = Array.from({ length: 24 }, (_, i) => ({
    residentialId: FIRST_HOME_ID + (i >> 1),
    employerId: FIRST_WORK_ID + ((i * 5) % 12),
    edu: i & 1,
    count: 40 + i,
    transitRatioBps: 0,
    commuteMinutes: 1,
  }));
  return state;
}

function openLines(state: CitySimState, terrain: SimTerrainView, scheduler: SimScheduler): void {
  const metro = previewMetroLine(state, terrain, {
    waypoints: [
      { x: 108, y: 124 },
      { x: 148, y: 124 },
    ],
    stopTiles: [],
    nowMs: LINES_START_AT,
  });
  const bus = previewBusLine(state, terrain, {
    stopTiles: [tileIndexOf(150, 122), tileIndexOf(166, 110)],
    loop: false,
  });
  const plans: readonly TransitLinePlan[] = [metro, bus];
  for (const plan of plans) commitTransitLine(state, terrain, plan, LINES_START_AT);
  scheduler.tick(state, 1_000_000);
}

const saveCity = (state: CitySimState): Uint8Array => encodeCitySave(exportCitySave(state)).bytes;

const loadCity = (bytes: Uint8Array): CitySimState =>
  loadCitySaveIntoState(decodeCitySave(bytes), BALANCE_CONFIG_V1, CITY_LEVEL);

function summarize(state: CitySimState): readonly unknown[] {
  const { links, intersections, unroutedTrips } = getTrafficLoadView(state, BALANCE_CONFIG_V1);
  return [
    links.map(({ tiles, forward, backward, congestionBps }) => [
      tiles[0],
      tiles[tiles.length - 1],
      forward,
      backward,
      congestionBps,
    ]),
    intersections,
    state.traffic.published.routedTrips,
    unroutedTrips,
    getTransitUsageView(state, BALANCE_CONFIG_V1),
    listHomeCommutes(state, BALANCE_CONFIG_V1),
  ];
}

/** 逐小时做到第 `endHour` 小时；到 `RELOAD_HOUR` 时存档再读档，后面用读出来的城市做。 */
function runHours(
  start: CitySimState,
  fromHour: number,
  endHour: number,
  config: BalanceConfig,
): CitySimState {
  const createAssigner = (): TrafficAssigner => new TrafficAssigner(config, () => EXTERNAL_TRIPS);
  let state = start;
  let assigner = createAssigner();
  for (let hour = fromHour; hour <= endHour; hour++) {
    assigner.run(state, hour, () => true);
    if (hour !== RELOAD_HOUR) continue;
    state = loadCity(saveCity(state));
    assigner = createAssigner();
  }
  return state;
}

/** 做五天分配，第二天修一条替代路线。 */
function runFiveDays(city: CitySimState, config: BalanceConfig): Record<string, unknown> {
  runHours(city, 0, HOURS_PER_DAY, config);
  const firstDay = summarize(city);

  layLine(city, [106, 115], [1, 0], 63);
  const state = runHours(city, HOURS_PER_DAY + 1, HOURS_PER_DAY * 5, config);
  const target = { kind: 'object', objectId: FIRST_WORK_ID } as const;
  const query = new TrafficFlowQuery(state, target, config, EXTERNAL_TRIPS);
  query.run(() => true);
  return {
    firstDay,
    lastDay: summarize(state),
    flowLines: query.getLines(),
    jobAssignments: state.jobAssignments,
    saveHash: sha256Hex(saveCity(state)),
  };
}

/** 同一座独立的城市用两种找路的做法各做一遍，返回参与哈希的结果。 */
export function runGoldenTrafficScenario(
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): Record<string, unknown> {
  const city = createCity();
  openLines(city, terrain, scheduler);
  const bytes = saveCity(city);
  return {
    doorToDoor: runFiveDays(loadCity(bytes), BALANCE_CONFIG_V1),
    zoned: runFiveDays(loadCity(bytes), ZONED_CONFIG),
  };
}
