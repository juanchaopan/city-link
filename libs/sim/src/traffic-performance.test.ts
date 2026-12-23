import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { getBuildingDenseIndex, getCachedRoadTileGraphLookup } from './sim-helpers';
import { markJobAssignmentsDirty } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { TrafficAssigner } from './traffic-assigner';
import { TrafficFlowQuery } from './traffic-flow-query';
import { getTrafficNetwork } from './traffic-network';
import { addBuilding } from './traffic-test-kit';
import { createTransitTestCity, layRoad, openLine, planBus, planMetro } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const FULL_DAY_LIMIT_MS = 600;
/**
 * 一步的目标是在 Node 里不超过 0.4 ms。
 *
 * 测试框架里同样的代码慢两三倍，机器忙时更慢；留出五倍的余量，仍能发现没有拆开的大步。
 */
const STEP_LIMIT_MS = 2;
/** 重复很多次，机器忙时要跑十几秒。 */
const TEST_TIMEOUT_MS = 60_000;
const HOURS_PER_DAY = 24;
const REPEATS = 7;
const CITY_LEVEL = 8;
const ROAD_ROWS = 50;
const COLUMN_SPACING = 8;
const LAST_ROAD_X = 210;
const LAST_ROAD_Y = 2 + (ROAD_ROWS - 1) * 5;

function nowMs(): number {
  return (globalThis as unknown as { performance: { now: () => number } }).performance.now();
}

function logInfo(message: string): void {
  (globalThis as { console?: { info: (text: string) => void } }).console?.info(message);
}

/** 约 1,300 个路口的方格路网，加一条公交线和一条地铁线。 */
function layGrid(city: TransitTestCity): void {
  for (let y = 2; y <= LAST_ROAD_Y; y += 5) {
    layRoad(city, [
      [2, y],
      [LAST_ROAD_X, y],
    ]);
  }
  for (let x = 2; x <= LAST_ROAD_X; x += COLUMN_SPACING) {
    const column = [
      [x, 2],
      [x, LAST_ROAD_Y],
    ] as const;
    layRoad(city, column, 'four_lane');
  }
  const busStops = [
    [13, 52],
    [61, 52],
    [109, 52],
  ] as const;
  openLine(city, planBus(city, busStops));
  const metroRoute = [
    [20, 99],
    [100, 99],
  ] as const;
  openLine(city, planMetro(city, metroRoute));
}

/** 第几个能盖楼的位置：先把每条横路的南边排满，再排北边；和竖路重合的格子返回 undefined。 */
function lotAt(i: number): Point | undefined {
  const tilesPerRow = LAST_ROAD_X - 3;
  const x = 3 + (i % tilesPerRow);
  const row = Math.trunc(i / tilesPerRow);
  if ((x - 2) % COLUMN_SPACING === 0) return undefined;
  return row < ROAD_ROWS ? [x, 3 + row * 5] : [x, 1 + (row - ROAD_ROWS) * 5];
}

/** 摆满指定数目的楼，每栋住宅有三组人去全城各处上班。 */
function createGridCity(buildingCount: number, maxHomes: number): CitySimState {
  const city = createTransitTestCity(CITY_LEVEL);
  const { state } = city;
  layGrid(city);
  const homes: number[] = [];
  const employers: number[] = [];
  for (let i = 0; homes.length + employers.length < buildingCount; i++) {
    const at = lotAt(i);
    if (!at) continue;
    const kind = i % 10;
    if (kind < 6 && homes.length < maxHomes) homes.push(addBuilding(state, { at, people: 24 }));
    else if (kind === 6) {
      const mall = { at, type: 'commercial', category: 'retail', people: 40 } as const;
      employers.push(addBuilding(state, mall));
    } else employers.push(addBuilding(state, { at, type: 'industrial', people: 40 }));
  }
  state.jobAssignments = homes.flatMap((residentialId, i) =>
    [0, 1, 2].map((edu) => ({
      residentialId,
      employerId: employers[(i * 1_237 + edu * 733) % employers.length] ?? 0,
      edu,
      count: 4,
      transitRatioBps: 0,
      commuteMinutes: 1,
    })),
  );
  markJobAssignmentsDirty(state);
  return state;
}

/** 读一份全新的状态，先建好随路网重建的表，以及和整点步骤共用的楼索引。 */
function reload(bytes: Uint8Array): CitySimState {
  const state = loadCitySaveIntoState(decodeCitySave(bytes), BALANCE_CONFIG_V1, CITY_LEVEL);
  getTrafficNetwork(state, BALANCE_CONFIG_V1);
  getCachedRoadTileGraphLookup(state);
  getBuildingDenseIndex(state);
  return state;
}

function runDay(state: CitySimState, dayIndex: number, hasTime: () => boolean): void {
  const assigner = new TrafficAssigner(BALANCE_CONFIG_V1);
  for (let hour = 0; hour < HOURS_PER_DAY; hour++) {
    assigner.run(state, dayIndex * HOURS_PER_DAY + hour, hasTime);
  }
}

interface StepReport {
  readonly longestMs: number;
  readonly totalMs: number;
}

/**
 * 从同一份存档重复做同一件事，量总耗时和每一步的耗时。
 *
 * 每次做的事完全相同，所以都取几次里最快的一次：被垃圾回收或别的进程打断只会让个别几次变慢，
 * 代码真正变慢时每次都慢。
 */
function measureSteps(
  name: string,
  bytes: Uint8Array,
  run: (state: CitySimState, hasTime: () => boolean) => void,
): StepReport {
  let totalMs = Infinity;
  let fastest: number[] = [];
  for (let repeat = 0; repeat < REPEATS; repeat++) {
    const state = reload(bytes);
    const times: number[] = [];
    const start = nowMs();
    let stepStart = start;
    run(state, () => {
      times.push(nowMs() - stepStart);
      stepStart = nowMs();
      return true;
    });
    totalMs = Math.min(totalMs, nowMs() - start);
    if (repeat > 0) expect(times).toHaveLength(fastest.length);
    fastest = times.map((ms, i) => Math.min(ms, fastest[i] ?? Infinity));
  }
  const slowest = fastest.map((ms, step) => ({ ms, step })).sort((a, b) => b.ms - a.ms);
  const top = slowest.slice(0, 6).map(({ ms, step }) => `#${String(step)}=${ms.toFixed(2)}`);
  logInfo(
    `[traffic-bench] ${name}: total=${totalMs.toFixed(0)}ms ` +
      `steps=${String(fastest.length)} longest(ms)=${top.join(' ')}`,
  );
  return { longestMs: slowest[0]?.ms ?? 0, totalMs };
}

describe.each([
  { name: '满城', buildings: 10_000, maxHomes: 10_000, isDoorToDoor: false },
  { name: '512 栋住宅的小城', buildings: 1_000, maxHomes: 512, isDoorToDoor: true },
])('$name', { timeout: TEST_TIMEOUT_MS }, ({ name, buildings, maxHomes, isDoorToDoor }) => {
  const city = createGridCity(buildings, maxHomes);
  runDay(city, 0, () => true);
  const { bytes } = encodeCitySave(exportCitySave(city));

  it('一整天的分配不超过上限，每一步都够小', () => {
    expect(city.traffic.day?.isDoorToDoor).toBe(isDoorToDoor);
    const report = measureSteps(name, bytes, (state, hasTime) => {
      runDay(state, 1, hasTime);
      expect(state.traffic.published.routedTrips).toBeGreaterThan(5_000);
    });
    expect(report.totalMs).toBeLessThan(FULL_DAY_LIMIT_MS);
    expect(report.longestMs).toBeLessThan(STEP_LIMIT_MS);
  });

  it('查一段路和一个商场的车流去向，每一步都够小', () => {
    const mall = [...city.buildings.values()].find(({ type }) => type === 'commercial');
    const targets = [
      { kind: 'road', tile: tileIndexOf(60, 7) },
      { kind: 'object', objectId: mall?.id ?? 0 },
    ] as const;
    for (const target of targets) {
      const report = measureSteps(`${name}查 ${target.kind}`, bytes, (state, hasTime) => {
        const query = new TrafficFlowQuery(state, target, BALANCE_CONFIG_V1);
        while (!query.run(hasTime));
        expect(query.getLines().length).toBeGreaterThan(0);
      });
      expect(report.longestMs).toBeLessThan(STEP_LIMIT_MS);
    }
  });
});
