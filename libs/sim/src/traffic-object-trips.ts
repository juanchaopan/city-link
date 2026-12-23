/** 一栋楼或一座设施每天的车从哪来、到哪去，用来画它的车流去向。 */

import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { apportionLargestRemainder, atZero, lookupBuildingDenseSlot } from './sim-helpers';
import { countDrivers, findCommuteDoors } from './traffic-commuters';
import type { DayContext } from './traffic-day-context';
import { countCommuteRoundTrips, MallTrips } from './traffic-demand';
import type { HomeTrip } from './traffic-demand';
import type { TrafficDoor } from './traffic-places';

/** 一个对象的门口，以及它和各处之间的来回。 */
export interface ObjectTrips {
  readonly door: TrafficDoor;
  readonly trips: readonly HomeTrip[];
}

/** 住宅去上班、购物和去奖励建筑。 */
function listHomeTrips(context: DayContext, homeSlot: number, config: BalanceConfig): HomeTrip[] {
  const { demand, rowsByHome, places } = context.inputs;
  const trips: HomeTrip[] = [];
  rowsByHome.forEach(homeSlot, (row) => {
    const door = findCommuteDoors(places, row)?.work;
    if (!door) return;
    const roundTrips = countCommuteRoundTrips(countDrivers(context.service, row), config);
    trips.push({ objectId: row.employerId, door, roundTrips });
  });
  const mallTrips = new MallTrips(demand, context.centers);
  const { direct, cross } = mallTrips.split(homeSlot);
  return [
    ...trips,
    ...mallTrips.assign(homeSlot, 'direct', direct),
    ...mallTrips.assign(homeSlot, 'cross', cross),
    ...demand.listRewardTrips(homeSlot),
  ];
}

/** 来上班的人，按住宅列出。 */
function listStaffTrips(
  { inputs: { rowsByHome, places }, service }: DayContext,
  employerId: number,
  config: BalanceConfig,
): HomeTrip[] {
  const trips: HomeTrip[] = [];
  for (const slot of places.index.residentialSlots) {
    rowsByHome.forEach(slot, (row) => {
      const door = row.employerId === employerId ? places.doors[slot] : undefined;
      if (!door) return;
      const roundTrips = countCommuteRoundTrips(countDrivers(service, row), config);
      trips.push({ objectId: row.residentialId, door, roundTrips });
    });
  }
  return trips;
}

/** 来购物的人：先按岗位数算这个商场分到多少，再按各住宅购物的次数分回去。 */
function listShopperTrips({ inputs }: DayContext, mallId: number): HomeTrip[] {
  const { demand, places } = inputs;
  const starIndex = demand.mallsByStar.findIndex((malls) =>
    malls.some(({ objectId }) => objectId === mallId),
  );
  const malls = demand.mallsByStar[starIndex] ?? [];
  const mall = malls.find(({ objectId }) => objectId === mallId);
  if (!mall) return [];
  const homes = [...places.index.residentialSlots].filter(
    (slot) => places.index.all[slot]?.stars === starIndex + 1,
  );
  const shopping = homes.map((slot) => demand.countShopping(slot));
  const total = shopping.reduce((sum, trips) => sum + trips, 0);
  const totalJobs = malls.reduce((sum, { jobs }) => sum + jobs, 0);
  const shares = apportionLargestRemainder(mulDivFloor(total, mall.jobs, totalJobs), shopping);
  return homes.map((slot, i) => ({ ...inputs.placeAt(slot), roundTrips: atZero(shares, i) }));
}

/** 去一座奖励建筑的人，按住宅列出。 */
function listVisitorTrips({ inputs }: DayContext, rewardId: number): HomeTrip[] {
  return [...inputs.places.index.residentialSlots].flatMap((slot) =>
    inputs.demand
      .listRewardTrips(slot)
      .filter(({ objectId }) => objectId === rewardId)
      .map(({ roundTrips }) => ({ ...inputs.placeAt(slot), roundTrips })),
  );
}

/** 列出一个对象的全部来回；对象不存在或不会带来车流时返回 undefined。 */
export function listObjectTrips(
  context: DayContext,
  objectId: number,
  config: BalanceConfig,
): ObjectTrips | undefined {
  const { inputs } = context;
  const { index } = inputs.places;
  const slot = lookupBuildingDenseSlot(index, objectId);
  const building = index.all[slot];
  if (building) {
    const trips =
      building.type === 'residential'
        ? listHomeTrips(context, slot, config)
        : [...listStaffTrips(context, objectId, config), ...listShopperTrips(context, objectId)];
    return { door: inputs.placeAt(slot).door, trips };
  }
  const reward = inputs.demand.rewards.find((visit) => visit.objectId === objectId);
  return reward && { door: reward.door, trips: listVisitorTrips(context, objectId) };
}
