/**
 * 金标准套件的合并用例：分笔修的路和铁轨合成一条、绕成一圈、局部换等级、只拆两个路口之间的一段和存档往返。
 */

import { commitRailPlan } from './rail-actions';
import { previewRailPlan } from './rail-planner';
import { commitDemolish, commitRoadPlan } from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import type { SimScheduler } from './scheduler';
import { computeCityMaintenanceBreakdown } from './service-coverage';
import { createCitySimState, listRailSegments, listRoadSegments } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

type Corners = readonly (readonly [x: number, y: number])[];

const ROAD_STROKES: readonly Corners[] = [
  [
    [110, 110],
    [118, 110],
  ],
  [
    [130, 110],
    [119, 110],
  ],
  [
    [130, 110],
    [130, 118],
    [110, 118],
  ],
  [
    [110, 118],
    [110, 110],
  ],
  [
    [116, 104],
    [116, 118],
  ],
];
const RAIL_STROKES: readonly Corners[] = [
  [
    [110, 126],
    [118, 126],
  ],
  [
    [126, 126],
    [118, 126],
  ],
];
const UPGRADED: Corners = [
  [120, 118],
  [130, 118],
];

const toWaypoints = (corners: Corners) => corners.map(([x, y]) => ({ x, y }));

/** 在独立的城市里分笔修路铺轨，返回参与哈希的结果。 */
export function runGoldenMergeScenario(
  terrain: SimTerrainView,
  scheduler: SimScheduler,
): Record<string, unknown> {
  const state = createCitySimState({ level: 8, money: 200_000_000 });
  let nowMs = 1_000;
  const tidied: unknown[] = [];
  /** 等工程完工，再等下一帧整理。 */
  const settle = (): void => {
    for (const waitMs of [1_000_000, 1_000]) {
      nowMs += waitMs;
      const { events } = scheduler.tick(state, nowMs);
      tidied.push(...events.filter(({ type }) => type === 'lines_tidied'));
    }
  };
  const buildRoad = (grade: 'two_lane' | 'four_lane', corners: Corners): boolean => {
    const plan = previewRoadPlan(state, terrain, { grade, waypoints: toWaypoints(corners) });
    return commitRoadPlan(state, terrain, plan, nowMs).ok;
  };

  const built = ROAD_STROKES.map((corners) => {
    const ok = buildRoad('two_lane', corners);
    settle();
    return ok;
  });
  const railed = RAIL_STROKES.map((corners) => {
    const plan = previewRailPlan(state, terrain, { waypoints: toWaypoints(corners) });
    const { ok } = commitRailPlan(state, terrain, plan, nowMs);
    settle();
    return ok;
  });
  const merged = listRoadSegments(state);
  const upgraded = buildRoad('four_lane', UPGRADED);
  settle();

  const demolish = previewDemolish(state, { tiles: [tileIndexOf(122, 110)] });
  const demolishResult = commitDemolish(state, demolish, nowMs);
  settle();

  const encoded = encodeCitySave(exportCitySave(state));
  const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes));
  return {
    commitsOk: [...built, ...railed, upgraded, demolishResult.ok],
    merged,
    roadSections: demolish.roadSections,
    tidied,
    roads: listRoadSegments(state),
    rails: listRailSegments(state),
    reloadedRoads: listRoadSegments(reloaded),
    maintenance: computeCityMaintenanceBreakdown(state).totalDailyMaintenance,
    saveHash: encoded.saveHash,
    money: state.money,
  };
}
