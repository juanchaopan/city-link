/** 离线补算的测试和金标准共用的小城：棋盘路网、分区、水电和公共服务，能一直在线推进，也能离开再补算。 */

import type { DensityTier, FacilityKind } from '@city-link/protocol';
import { encodeDensityTier, encodeZoneType } from './codec-sections';
import { registerHourlySimPipeline } from './hourly-pipeline';
import type { HourlySimPipelineDeps } from './hourly-pipeline';
import { OfflineCatchUp } from './offline-catch-up';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { SimScheduler } from './scheduler';
import {
  allocateObjectId,
  syncZonePatchesFromGrids,
  upsertConstruction,
  upsertFacility,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { BrushZoneType } from './zone-actions';

/** 模拟时间 0 对应的服务端时刻（毫秒）。 */
const EPOCH_MS = 1_700_000_000_000;
const SEC_PER_HOUR = 60;
/** 每两条横路之间隔几格，路两边各能盖两格深的楼。 */
const ROAD_GAP = 5;
/** 路网的左上角。 */
const ORIGIN = 4;

/** 一座可以推进时间的小城。 */
export interface CatchUpTestCity {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
}

/** 小城的等级、大小和分区；`zones` 按从上到下每两条路之间一排，循环使用。 */
export interface CatchUpTestCityOptions {
  readonly level: number;
  readonly rows: number;
  readonly columns: number;
  readonly zones: readonly BrushZoneType[];
  readonly density: DensityTier;
}

/** 从南到北沿东边的路依次放的设施。 */
const FACILITIES: readonly (readonly [FacilityKind, string])[] = [
  ['utility_plant', 'waterPlant'],
  ['utility_plant', 'solarPowerPlant'],
  ['public_service', 'elementarySchool'],
  ['public_service', 'middleSchool'],
  ['utility_plant', 'waterPlant'],
  ['utility_plant', 'solarPowerPlant'],
  ['public_service', 'policeStation'],
  ['public_service', 'fireStation'],
  ['public_service', 'hospital'],
];

/** 这座城的某个模拟时刻对应的服务端时刻（毫秒）。 */
export function serverMsAt(simTime: number): number {
  return EPOCH_MS + simTime * 1_000;
}

/** 在一块空地上放一座 2×2 的设施；给了 `buildSec` 时刚动工，要这么多秒才建好。 */
export function placeFacility(
  state: CitySimState,
  [kind, subtype]: readonly [FacilityKind, string],
  [anchorX, anchorY]: readonly [number, number],
  buildSec = 0,
): number {
  const id = allocateObjectId(state);
  const startedAt = serverMsAt(state.simTime);
  const finishAt = startedAt + buildSec * 1_000;
  const footprint = { anchorX, anchorY, width: 2, depth: 2 };
  const status = buildSec > 0 ? 'constructing' : 'active';
  upsertFacility(state, { id, kind, subtype, level: 3, ...footprint, status, startedAt, finishAt });
  if (buildSec > 0) {
    upsertConstruction(state, {
      id: allocateObjectId(state),
      objectId: id,
      kind: 'build',
      fromLevel: 0,
      toLevel: 3,
      paid: 100_000,
      startedAt,
      finishAt,
      undoUntil: startedAt + 10_000,
    });
  }
  return id;
}

function paintZones(state: CitySimState, options: CatchUpTestCityOptions): void {
  const { rows, columns, zones, density } = options;
  for (let row = 0; row < rows; row++) {
    const zone = zones[row % zones.length] ?? 'residential';
    for (let dy = 1; dy < ROAD_GAP; dy++) {
      for (let dx = 1; dx < columns; dx++) {
        const tile = tileIndexOf(ORIGIN + dx, ORIGIN + row * ROAD_GAP + dy);
        state.zoneGrid[tile] = encodeZoneType(zone);
        state.densityGrid[tile] = encodeDensityTier(density);
      }
    }
  }
  syncZonePatchesFromGrids(state);
}

/** 画好路和分区、放好水电和公共服务，还没有一栋楼。 */
export function createCatchUpTestCity(options: CatchUpTestCityOptions): CatchUpTestCity {
  const { level, rows, columns } = options;
  const city = createTransitTestCity(level);
  const { state, terrain } = city;
  const east = ORIGIN + columns;
  const south = ORIGIN + rows * ROAD_GAP;
  for (let y = ORIGIN; y <= south; y += ROAD_GAP) {
    layRoad(city, [
      [ORIGIN, y],
      [east, y],
    ]);
  }
  for (const x of [ORIGIN, east]) {
    const column = [
      [x, ORIGIN],
      [x, south],
    ] as const;
    layRoad(city, column, 'four_lane');
  }
  FACILITIES.forEach((facility, i) => {
    placeFacility(state, facility, [east + 1, ORIGIN + i * 2]);
  });
  paintZones(state, options);
  return { state, terrain };
}

function depsOf({ terrain }: CatchUpTestCity): HourlySimPipelineDeps {
  return { terrain, climate: 'temperate', citySeed: 7 };
}

/** 一直在线推进 `hours` 个小时；`overrides` 可以改变这段时间的条件。 */
export function runOnlineHours(
  city: CatchUpTestCity,
  hours: number,
  overrides: Partial<HourlySimPipelineDeps> = {},
): void {
  const { state, terrain } = city;
  const scheduler = new SimScheduler({ nowMs: () => 0, terrain });
  registerHourlySimPipeline(scheduler, { ...depsOf(city), ...overrides });
  scheduler.initializeFromState(state);
  for (let i = 0; i < hours; i++) {
    scheduler.tick(state, serverMsAt(state.simTime + SEC_PER_HOUR), SEC_PER_HOUR);
  }
}

/** 这座城现在的存档。 */
export function saveCity({ state }: CatchUpTestCity): Uint8Array {
  return encodeCitySave(exportCitySave(state)).bytes;
}

/** 存档再读档，得到一座互不影响的同样的城。 */
export function cloneCity(city: CatchUpTestCity): CatchUpTestCity {
  const { state, terrain } = city;
  const save = decodeCitySave(saveCity(city));
  return { state: loadCitySaveIntoState(save, undefined, state.level), terrain };
}

/** 这座城离开 `hours` 个小时以后回来，准备补算。 */
export function beginCatchUp(
  city: CatchUpTestCity,
  hours: number,
  overrides: Partial<HourlySimPipelineDeps> = {},
): OfflineCatchUp {
  const simTime = city.state.simTime + hours * SEC_PER_HOUR;
  const target = { simTime, serverMs: serverMsAt(simTime) };
  return new OfflineCatchUp(city.state, { ...depsOf(city), ...overrides }, target);
}

/** 离开 `hours` 个小时，回来一口气补完。 */
export function catchUpHours(
  city: CatchUpTestCity,
  hours: number,
  overrides: Partial<HourlySimPipelineDeps> = {},
): OfflineCatchUp {
  const catchUp = beginCatchUp(city, hours, overrides);
  while (!catchUp.run(() => true));
  return catchUp;
}
