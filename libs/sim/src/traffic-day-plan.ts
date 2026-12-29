/**
 * 每个游戏日第 0 小时：发布前一天的结果，更新坐车的比例，判断当天怎么找路，汇总跨区出行表。
 *
 * 准备期间只读城市状态，可以分很多次做；全部算完后一次写回，中途存档再读档就从头算，结果相同。
 */

import type { BalanceConfig } from './config/types';
import type { CitySimState } from './sim-state';
import { prepareDayResult } from './traffic-day-result';
import { prepareTrafficInputs } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import { createNoCenters } from './traffic-places';
import {
  createUnreachableZoneTimes,
  createZeroLoads,
  TRAFFIC_ZONE_PAIR_COUNT,
} from './traffic-state';
import type { TrafficDayProgress } from './traffic-state';
import type { TrafficSteps } from './traffic-steps';
import { TripPlanner } from './traffic-trip-planner';

/** 准备好、还没写回的一天。 */
export interface DayPlan {
  /** 把结果写回城市状态：发布前一天的，开始新的一天。 */
  readonly commit: (dayIndex: number) => void;
}

/** 逐步准备当天的分配；中途城里变了，要丢掉重来。 */
export function* prepareDayPlan(
  state: CitySimState,
  externalTrips: readonly ExternalTrip[],
  config: BalanceConfig,
): TrafficSteps<DayPlan> {
  const inputs = yield* prepareTrafficInputs(state, externalTrips, config);
  const result = yield* prepareDayResult(state, inputs, config);
  const planner = new TripPlanner(inputs, result.drivers, config);
  const originCount = yield* planner.countOrigins();
  const isDoorToDoor = originCount <= config.traffic.doorToDoorMaxOrigins;
  yield* planner.planTrips(isDoorToDoor ? createNoCenters() : yield* planner.pickCenters());
  const day: Omit<TrafficDayProgress, 'dayIndex'> = {
    isDoorToDoor,
    zoneTrips: planner.table.zoneTrips,
    doors: yield* planner.table.toDoorTrips(),
    placed: createZeroLoads(inputs.places.network.keys),
    costBasis: result.published.loads,
    zoneTimes: createUnreachableZoneTimes(),
    zoneTiles: new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT),
    directCommutes: [],
    completedRounds: 0,
    completedZones: 0,
    localHour: 0,
    localResidentialId: 0,
    routedTrips: 0,
    unroutedTrips: planner.unroutedTrips,
  };
  return {
    commit: (dayIndex) => {
      result.commit({ ...day, dayIndex });
    },
  };
}
