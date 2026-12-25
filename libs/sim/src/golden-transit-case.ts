/**
 * 金标准套件的公交和地铁用例：选路、环线、交叉加站、改线、取消、拆路改道、拆站暂停和存档往返。
 */

import { previewBusLine } from './bus-line-planner';
import { previewMetroLine } from './metro-line-planner';
import { cancelConstruction, commitDemolish } from './road-actions';
import { previewDemolish } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { SimScheduler } from './scheduler';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { addRoadSegment, createCitySimState } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { commitTransitLine } from './transit-actions';
import { listTransitLines } from './transit-lines';
import type { TransitLinePlan } from './transit-plan';

type Point = readonly [number, number];

/** 要造或要改的一条线；公交只看 `stops`，地铁按 `waypoints` 走。 */
interface LineScript {
  readonly mode: 'bus' | 'metro';
  readonly waypoints?: readonly Point[];
  readonly stops: readonly Point[];
  readonly loop?: boolean;
  readonly lineId?: number;
}

const BUS_ACROSS_GRID: LineScript = {
  mode: 'bus',
  stops: [
    [110, 113],
    [150, 127],
  ],
};
const BUS_LOOP: LineScript = {
  mode: 'bus',
  stops: [
    [130, 110],
    [150, 115],
    [130, 130],
  ],
  loop: true,
};
const METRO_BENT: LineScript = {
  mode: 'metro',
  waypoints: [
    [100, 140],
    [130, 140],
    [160, 170],
  ],
  stops: [[120, 140]],
};
const METRO_CROSSING: LineScript = {
  mode: 'metro',
  waypoints: [
    [115, 160],
    [115, 135],
  ],
  stops: [],
};
const METRO_STRAIGHT: LineScript = {
  mode: 'metro',
  waypoints: [
    [100, 140],
    [140, 140],
  ],
  stops: [[120, 140]],
};
const METRO_CANCELLED: LineScript = {
  mode: 'metro',
  waypoints: [
    [170, 100],
    [170, 140],
  ],
  stops: [],
};

const toTile = ([x, y]: Point): number => tileIndexOf(x, y);

/** 三横两竖的路网，中间一条横路是四车道；返回四车道的路段编号。 */
function layRoadGrid(state: CitySimState): number {
  const addRoad = (grade: 'two_lane' | 'four_lane', [x, y]: Point, [dx, dy]: Point) =>
    addRoadSegment(state, {
      grade,
      elevated: false,
      tiles: Array.from({ length: dx === 0 ? 21 : 41 }, (_, i) =>
        tileIndexOf(x + dx * i, y + dy * i),
      ),
      status: 'active',
    });
  addRoad('two_lane', [110, 110], [1, 0]);
  addRoad('two_lane', [110, 130], [1, 0]);
  addRoad('two_lane', [110, 110], [0, 1]);
  addRoad('two_lane', [150, 110], [0, 1]);
  return addRoad('four_lane', [110, 120], [1, 0]);
}

function planScript(
  state: CitySimState,
  terrain: SimTerrainView,
  script: LineScript,
  nowMs: number,
): TransitLinePlan {
  const { mode, waypoints = [], stops, loop = false, lineId } = script;
  const base = { stopTiles: stops.map(toTile), ...(lineId === undefined ? {} : { lineId }) };
  return mode === 'bus'
    ? previewBusLine(state, terrain, { ...base, loop })
    : previewMetroLine(state, terrain, {
        ...base,
        waypoints: waypoints.map(([x, y]) => ({ x, y })),
        nowMs,
      });
}

/** 按脚本动工一条线，返回线路、工程编号和参与哈希的摘要。 */
function buildLine(
  state: CitySimState,
  terrain: SimTerrainView,
  script: LineScript,
  nowMs: number,
) {
  const plan = planScript(state, terrain, script, nowMs);
  const result = commitTransitLine(state, terrain, plan, nowMs);
  return {
    lineId: result.ok ? result.lineId : 0,
    constructionId: result.ok ? (result.createdConstructionIds[0] ?? 0) : 0,
    summary: [
      result.ok,
      plan.errorCodes,
      plan.stops,
      plan.pathTiles,
      plan.totalCost,
      plan.durationSec,
      plan.dailyMaintenanceDelta,
    ],
  };
}

/** 在独立的城市里跑一遍公交和地铁流程，返回参与哈希的结果。 */
export function runGoldenTransitScenario(
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): Record<string, unknown> {
  const state = createCitySimState({ level: 8, money: 200_000_000 });
  const fourLaneId = layRoadGrid(state);
  const opened = [BUS_ACROSS_GRID, BUS_LOOP, METRO_BENT, METRO_CROSSING].map((script) =>
    buildLine(state, terrain, script, 1_000),
  );
  scheduler.tick(state, 1_000_000);

  const lineId = opened[2]?.lineId ?? 0;
  const edited = buildLine(state, terrain, { ...METRO_STRAIGHT, lineId }, 1_000_000);
  const cancelled = buildLine(state, terrain, METRO_CANCELLED, 1_000_000);
  const cancelResult = cancelConstruction(state, cancelled.constructionId, 1_100_000);
  scheduler.tick(state, 2_000_000);

  const demolish = previewDemolish(state, {
    roadSegmentIds: [fourLaneId],
    tiles: [tileIndexOf(115, 160)],
  });
  const demolishResult = commitDemolish(state, demolish, 2_000_000);
  scheduler.tick(state, 3_000_000);

  const encoded = encodeCitySave(exportCitySave(state));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes));
  return {
    plans: [...opened, edited, cancelled].map(({ summary }) => summary),
    refunded: cancelResult.ok ? cancelResult.refunded : null,
    demolishOk: demolishResult.ok,
    suspendedByDemolish: demolish.suspendedTransitLineIds,
    lines: listTransitLines(state),
    reloadedLines: listTransitLines(reloaded),
    facilities: [...state.facilities.values()],
    dailyTransit: computeCityMaintenanceBreakdown(state).dailyTransit,
    saveHash: encoded.saveHash,
    money: state.money,
  };
}
