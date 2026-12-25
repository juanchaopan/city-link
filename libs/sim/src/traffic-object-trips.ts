/** 一栋楼或一座设施每天的车从哪来、到哪去，用来画它的车流去向。 */

import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { atZero, i32At, lookupBuildingDenseSlot } from './sim-helpers';
import { countDrivers } from './traffic-commuters';
import type { DayContext } from './traffic-day-context';
import { countCommuteRoundTrips } from './traffic-demand';
import type { HomeTrip } from './traffic-demand';
import type { TrafficDoor } from './traffic-places';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

/** 一个对象的门口，以及它和各处之间的来回。 */
export interface ObjectTrips {
  readonly door: TrafficDoor;
  readonly trips: readonly HomeTrip[];
}

/** 住宅去上班、购物和去奖励建筑。 */
function listHomeTrips(context: DayContext, homeSlot: number): HomeTrip[] {
  const { mallTrips } = context;
  const { direct, cross } = mallTrips.split(homeSlot);
  return [
    ...context.listCommutes(homeSlot),
    ...mallTrips.assign(homeSlot, 'direct', direct),
    ...mallTrips.assign(homeSlot, 'cross', cross),
    ...context.inputs.demand.listRewardTrips(homeSlot),
  ];
}

/** 逐栋访问全城的住宅。 */
function eachHome({ inputs }: DayContext, visit: (slot: number) => void): TrafficSteps {
  const { residentialSlots } = inputs.places.index;
  return forEachInSteps(residentialSlots.length, (i) => {
    visit(i32At(residentialSlots, i));
  });
}

/** 来上班的人，按住宅列出。 */
function* listStaffTrips(
  context: DayContext,
  employerId: number,
  config: BalanceConfig,
): TrafficSteps<HomeTrip[]> {
  const { inputs, service } = context;
  const trips: HomeTrip[] = [];
  yield* eachHome(context, (slot) => {
    inputs.rowsByHome.forEach(slot, (row) => {
      if (row.employerId !== employerId) return;
      const roundTrips = countCommuteRoundTrips(countDrivers(service, row), config);
      trips.push({ ...inputs.placeAt(slot), roundTrips });
    });
  });
  return trips;
}

/**
 * 来购物的人：先按岗位数算这个商场分到多少，再按各住宅购物的次数分回去。
 *
 * 分回去时按累计的次数取整，各住宅的和正好等于这个商场的总数，也不用给全城住宅排序。
 */
function* listShopperTrips(context: DayContext, mallId: number): TrafficSteps<HomeTrip[]> {
  const { demand, places } = context.inputs;
  const isTarget = ({ objectId }: { readonly objectId: number }): boolean => objectId === mallId;
  const starIndex = demand.mallsByStar.findIndex((malls) => malls.some(isTarget));
  const malls = demand.mallsByStar[starIndex] ?? [];
  const mall = malls.find(isTarget);
  if (!mall) return [];
  const homes: number[] = [];
  const cityTotals = [0];
  yield* eachHome(context, (slot) => {
    if (places.index.all[slot]?.stars !== starIndex + 1) return;
    homes.push(slot);
    cityTotals.push(atZero(cityTotals, cityTotals.length - 1) + demand.countShopping(slot));
  });
  const totalJobs = malls.reduce((sum, { jobs }) => sum + jobs, 0);
  const trips: HomeTrip[] = [];
  let given = 0;
  yield* forEachInSteps(homes.length, (i) => {
    const mallTotal = mulDivFloor(atZero(cityTotals, i + 1), mall.jobs, totalJobs);
    trips.push({ ...context.inputs.placeAt(atZero(homes, i)), roundTrips: mallTotal - given });
    given = mallTotal;
  });
  return trips;
}

/** 去一座奖励建筑的人，按住宅列出。 */
function* listVisitorTrips(context: DayContext, rewardId: number): TrafficSteps<HomeTrip[]> {
  const { inputs } = context;
  const trips: HomeTrip[] = [];
  yield* eachHome(context, (slot) => {
    const visit = inputs.demand.listRewardTrips(slot).find(({ objectId }) => objectId === rewardId);
    if (visit) trips.push({ ...inputs.placeAt(slot), roundTrips: visit.roundTrips });
  });
  return trips;
}

/** 逐步列出一个对象的全部来回；对象不存在或不会带来车流时返回 undefined。 */
export function* listObjectTrips(
  context: DayContext,
  objectId: number,
  config: BalanceConfig,
): TrafficSteps<ObjectTrips | undefined> {
  const { inputs } = context;
  const { index } = inputs.places;
  const slot = lookupBuildingDenseSlot(index, objectId);
  const building = index.all[slot];
  if (building) {
    const { door } = inputs.placeAt(slot);
    if (building.type === 'residential') return { door, trips: listHomeTrips(context, slot) };
    const staff = yield* listStaffTrips(context, objectId, config);
    return { door, trips: staff.concat(yield* listShopperTrips(context, objectId)) };
  }
  const reward = inputs.demand.rewards.find((visit) => visit.objectId === objectId);
  return reward && { door: reward.door, trips: yield* listVisitorTrips(context, objectId) };
}
