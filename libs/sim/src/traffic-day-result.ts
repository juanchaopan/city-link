/** 做完一天的交通分配以后发布结果：路段和路口的负荷，以及每组上班的人新的坐车比例和通勤时间。 */

import type { BalanceConfig } from './config/types';
import { u16At } from './sim-helpers';
import { markJobAssignmentsDirty } from './sim-state';
import type { CitySimState } from './sim-state';
import { prepareTransitService } from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { prepareTrafficCosts } from './traffic-costs';
import type { TrafficInputs } from './traffic-inputs';
import { collectIntersectionLoads, prepareAlignedLoads } from './traffic-loads';
import { chooseCommute, prepareDriveTimes } from './traffic-mode-choice';
import type { DriveTimes } from './traffic-mode-choice';
import type { TrafficNetwork } from './traffic-network';
import type { TrafficDayProgress, TrafficPublication } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

/** 查一组人的坐法比较费时间，一批少做一些。 */
const COMMUTES_PER_STEP = 64;

/** 每组上班的人这一天的坐车比例、通勤时间和开车人数，和就业分配表的行对应。 */
interface CommuteColumns {
  readonly transitRatioBps: Uint16Array;
  readonly commuteMinutes: Uint16Array;
  readonly drivers: Uint32Array;
}

/** 算好、还没写回的一天结果。 */
export interface DayResult {
  readonly published: TrafficPublication;
  /** 每组上班的人里开车的人数，和就业分配表的行对应。 */
  readonly drivers: Uint32Array;
  /** 写回分配表和交通状态；`nextDay` 是接着要做的一天，没有时等下一个第 0 小时。 */
  readonly commit: (nextDay: TrafficDayProgress | null) => void;
}

function* publishFinishedDay(
  { traffic: { day, published } }: CitySimState,
  network: TrafficNetwork,
): TrafficSteps<TrafficPublication> {
  if (!day) return published;
  const loads = yield* prepareAlignedLoads(day.placed, network);
  yield;
  return {
    loads,
    intersections: collectIntersectionLoads(network, loads),
    zoneTimes: day.zoneTimes,
    routedTrips: day.routedTrips,
    unroutedTrips: day.unroutedTrips,
  };
}

function* chooseCommutes(
  { jobAssignments: rows }: CitySimState,
  service: TransitService,
  driveTimes: DriveTimes | null,
): TrafficSteps<CommuteColumns> {
  const columns = {
    transitRatioBps: new Uint16Array(rows.length),
    commuteMinutes: new Uint16Array(rows.length),
    drivers: new Uint32Array(rows.length),
  };
  const chooseRow = (i: number): void => {
    const row = rows[i];
    if (!row) return;
    const choice = chooseCommute(row, service, driveTimes);
    columns.transitRatioBps[i] = choice.transitRatioBps;
    columns.commuteMinutes[i] = choice.commuteMinutes;
    columns.drivers[i] = choice.drivers;
  };
  yield* forEachInSteps(rows.length, chooseRow, COMMUTES_PER_STEP);
  return columns;
}

function commitDayResult(
  state: CitySimState,
  commutes: CommuteColumns,
  published: TrafficPublication,
  day: TrafficDayProgress | null,
): void {
  state.jobAssignments.forEach((row, i) => {
    row.transitRatioBps = u16At(commutes.transitRatioBps, i);
    row.commuteMinutes = u16At(commutes.commuteMinutes, i);
  });
  markJobAssignmentsDirty(state);
  state.traffic = { published, day };
  state.trafficVersion += 1;
}

/** 逐步算出已经做完的那一天的结果；中途城里变了，要丢掉重来。 */
export function* prepareDayResult(
  state: CitySimState,
  inputs: TrafficInputs,
  config: BalanceConfig,
): TrafficSteps<DayResult> {
  const { network } = inputs.places;
  const published = yield* publishFinishedDay(state, network);
  yield;
  const costs = yield* prepareTrafficCosts(state, network, published.loads, config);
  yield;
  const service = yield* prepareTransitService(state, inputs.places, costs, config);
  const driveTimes = state.traffic.day && (yield* prepareDriveTimes(state.traffic.day));
  const commutes = yield* chooseCommutes(state, service, driveTimes);
  return {
    published,
    drivers: commutes.drivers,
    commit: (nextDay) => {
      commitDayResult(state, commutes, published, nextDay);
    },
  };
}
