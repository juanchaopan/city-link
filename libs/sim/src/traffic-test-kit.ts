/** 交通分配测试共用的帮手：摆楼、给人安排工作、推进分配和读负荷。 */

import type { SyncBuilding } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { allocateObjectId, markJobAssignmentsDirty, upsertBuilding } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { TrafficAssigner } from './traffic-assigner';
import { getPublishedCosts } from './traffic-commuters';
import type { ExternalTrip } from './traffic-inputs';
import { prepareAlignedLoads } from './traffic-loads';
import { getTrafficNetwork } from './traffic-network';
import type { LinkLoads } from './traffic-state';
import { finishSteps } from './traffic-steps';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const HOURS_PER_DAY = 24;

/** 再小的城也按大区汇总出行的配置，用几栋楼就能测大城的算法。 */
export const ZONED_CONFIG: BalanceConfig = {
  ...BALANCE_CONFIG_V1,
  traffic: { ...BALANCE_CONFIG_V1.traffic, doorToDoorMaxOrigins: 0 },
};

/** 一栋占 1 格的楼的参数；没写的取能用的最简单的值。 */
export interface TestBuilding {
  readonly at: Point;
  readonly type?: SyncBuilding['type'];
  readonly category?: string;
  readonly stars?: SyncBuilding['stars'];
  readonly people?: number;
}

/** 摆一栋已经能用的楼，返回编号。 */
export function addBuilding(state: CitySimState, building: TestBuilding): number {
  const { at, type = 'residential', stars = 1, people = 0 } = building;
  const id = allocateObjectId(state);
  const isHome = type === 'residential';
  upsertBuilding(state, {
    id,
    type,
    anchorX: at[0],
    anchorY: at[1],
    width: 1,
    depth: 1,
    doorRoadId: 0,
    category: building.category ?? (isHome ? 'residential' : 'consumerGood'),
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars,
    residentsByEdu: [isHome ? people : 0, 0, 0, 0],
    jobsByStars: [isHome ? 0 : people, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
  return id;
}

/** 让一批人从一栋住宅去一个公司上班。 */
export function addCommute(
  state: CitySimState,
  residentialId: number,
  employerId: number,
  count: number,
  transitRatioBps = 0,
): void {
  const row = { residentialId, employerId, edu: 0, count, transitRatioBps, commuteMinutes: 1 };
  state.jobAssignments = [...state.jobAssignments, row].sort(
    (a, b) => a.residentialId - b.residentialId || a.employerId - b.employerId,
  );
  markJobAssignmentsDirty(state);
}

/** 不停顿地做完到某个游戏小时为止的分配；从没开始过时，先做那一天的第 0 小时。 */
export function runTraffic(
  state: CitySimState,
  gameHour: number,
  externalTrips: readonly ExternalTrip[] = [],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  const assigner = new TrafficAssigner(config, () => externalTrips);
  const hasAllTime = (): boolean => true;
  if (!state.traffic.day) {
    assigner.run(state, gameHour - (gameHour % HOURS_PER_DAY), hasAllTime);
  }
  assigner.run(state, gameHour, hasAllTime);
}

/** 做完一整天，并在下一天第 0 小时发布。 */
export function runTrafficDay(
  state: CitySimState,
  dayIndex = 0,
  externalTrips: readonly ExternalTrip[] = [],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  runTraffic(state, dayIndex * HOURS_PER_DAY + HOURS_PER_DAY - 1, externalTrips, config);
  runTraffic(state, (dayIndex + 1) * HOURS_PER_DAY, externalTrips, config);
}

/** 经过一格的那段路上两个方向合计的负荷；这一格要在两个路口之间。 */
export function loadAt(state: CitySimState, [x, y]: Point, loads?: LinkLoads): number {
  const network = getTrafficNetwork(state, BALANCE_CONFIG_V1);
  const aligned = finishSteps(prepareAlignedLoads(loads ?? state.traffic.published.loads, network));
  const link = (network.tileLink[tileIndexOf(x, y)] ?? 0) - 1;
  if (link < 0) throw new Error(`这一格不是路：${String(x)}, ${String(y)}`);
  return (aligned.forward[link] ?? 0) + (aligned.backward[link] ?? 0);
}

/** 经过一格的那段路的拥堵系数。 */
export function congestionAt(state: CitySimState, [x, y]: Point): number {
  const costs = getPublishedCosts(state, BALANCE_CONFIG_V1);
  return costs.linkCongestionBps[(costs.network.tileLink[tileIndexOf(x, y)] ?? 0) - 1] ?? 0;
}

/**
 * 横贯两个大区的干道，两头各有一条竖路和它相交，住宅和公司都在竖路外侧。
 *
 * 竖路的两端离大区中心比路口远，所以代表节点落在两个路口上，干道中间一段只有跨区的车。
 */
export function createCorridorCity(commuters: number): TransitTestCity & {
  readonly homeId: number;
  readonly workId: number;
} {
  const city = createTransitTestCity();
  layRoad(city, [
    [4, 20],
    [60, 20],
  ]);
  for (const x of [14, 46]) {
    layRoad(city, [
      [x, 10],
      [x, 28],
    ]);
  }
  const { state } = city;
  const homeId = addBuilding(state, { at: [8, 21], people: commuters * 2 });
  const workId = addBuilding(state, { at: [55, 21], type: 'industrial', people: commuters });
  if (commuters > 0) addCommute(state, homeId, workId, commuters);
  return { ...city, homeId, workId };
}
