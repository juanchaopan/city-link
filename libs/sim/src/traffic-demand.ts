/**
 * 住户的车从哪来：上下班、购物、去奖励建筑。
 *
 * 一次来回算两个车次，两个方向各一半，所以这里都按“来回”计数。
 * 从门口到门口找路的部分和按大区汇总的部分用同一套分摊，两部分加起来等于总数。
 */

import type { SyncBuilding } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import { addToGroup } from './grouping';
import { apportionLargestRemainder, atZero, getConnectedRewardBuildings } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { getFacilityDoor, relateDoors } from './traffic-places';
import type { TrafficDoor, TrafficPlaces, TripRelation, ZoneCenters } from './traffic-places';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';

const BPS = 10_000;
const STAR_COUNT = 4;

/** 一个去处。 */
export interface TripPlace {
  readonly objectId: number;
  readonly door: TrafficDoor;
}

/** 从一栋住宅到一个去处，每天来回多少次。 */
export interface HomeTrip extends TripPlace {
  readonly roundTrips: number;
}

interface Mall extends TripPlace {
  readonly jobs: number;
}

interface HomeGroup {
  readonly slots: number[];
  residents: number;
}

const RELATIONS: readonly TripRelation[] = ['direct', 'cross', 'none'];

const sumFour = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0);

/** 开车上班的人每天的来回数。 */
export function countCommuteRoundTrips(drivers: number, config: BalanceConfig): number {
  return floorDiv(drivers * config.traffic.pcuConversion.commuteCarTripsPerWorker + 1, 2);
}

/** 一栋住宅每天开车购物的来回数，四舍五入。 */
function countShoppingRoundTrips(home: SyncBuilding, config: BalanceConfig): number {
  const { shoppingCarTripsPerResidentByStarBps } = config.traffic.pcuConversion;
  const tripBps = atZero(shoppingCarTripsPerResidentByStarBps, home.stars - 1);
  return floorDiv(sumFour(home.residentsByEdu) * tripBps + BPS, BPS * 2);
}

function homeAt(
  places: TrafficPlaces,
  slot: number,
): { readonly home: SyncBuilding; readonly door: TrafficDoor } {
  const home = places.index.all[slot];
  const door = places.doors[slot];
  if (!home || !door) throw new RangeError(`Invalid building slot: ${String(slot)}`);
  return { home, door };
}

/** 门口在同一个大区、同一片路网上的住宅组号相同。 */
function doorGroupKey({ zone, component }: TrafficDoor): number {
  return (component + 1) * TRAFFIC_ZONE_COUNT + zone;
}

function listMallsByStar(places: TrafficPlaces): Mall[][] {
  const malls = Array.from({ length: STAR_COUNT }, (): Mall[] => []);
  places.index.all.forEach((building, slot) => {
    const isMall = building.type === 'commercial' && places.index.isMall[slot] === 1;
    const door = places.doors[slot];
    if (!isMall || !door || !isObjectOperational(building.status)) return;
    const jobs = sumFour(building.jobsByStars);
    if (jobs > 0) malls[building.stars - 1]?.push({ objectId: building.id, door, jobs });
  });
  return malls;
}

function listRewardVisits(
  state: CitySimState,
  places: TrafficPlaces,
  config: BalanceConfig,
): HomeTrip[] {
  const { rewardBuildingDailyTrips } = config.traffic;
  return getConnectedRewardBuildings(state, config).flatMap((facility) => {
    const dailyTrips = rewardBuildingDailyTrips[facility.subtype] ?? 0;
    if (dailyTrips === 0) return [];
    const door = getFacilityDoor(state, places.network, facility);
    return [{ objectId: facility.id, door, roundTrips: floorDiv(dailyTrips + 1, 2) }];
  });
}

/** 某一时刻全城住户的购物总数，以及去奖励建筑的出行；城里有变化后要重建。 */
export class HouseholdDemand {
  readonly places: TrafficPlaces;
  readonly mallsByStar: readonly (readonly Mall[])[];
  /** 每座带车流的奖励建筑每天的来回总数。 */
  readonly rewards: readonly HomeTrip[];
  private readonly config: BalanceConfig;
  private readonly homeGroups = new Map<number, HomeGroup>();
  /** 每座奖励建筑分给每一组住宅的来回数。 */
  private readonly rewardShares: readonly ReadonlyMap<HomeGroup, number>[];
  private readonly visitsByGroup = new Map<HomeGroup, readonly ReadonlyMap<number, number>[]>();

  constructor(state: CitySimState, places: TrafficPlaces, config: BalanceConfig) {
    this.places = places;
    this.config = config;
    this.mallsByStar = listMallsByStar(places);
    this.rewards = listRewardVisits(state, places, config);
    if (this.rewards.length > 0) this.groupHomes();
    const groups = [...this.homeGroups.values()];
    this.rewardShares = this.rewards.map(({ roundTrips }) => {
      const residents = groups.map((group) => group.residents);
      const shares = apportionLargestRemainder(roundTrips, residents);
      return new Map(groups.map((group, i) => [group, atZero(shares, i)]));
    });
  }

  /** 一栋住宅每天购物的来回数；全城没有同星级的商场时没有地方可去。 */
  countShopping(slot: number): number {
    const { home } = homeAt(this.places, slot);
    const hasMall = (this.mallsByStar[home.stars - 1] ?? []).length > 0;
    return hasMall ? countShoppingRoundTrips(home, this.config) : 0;
  }

  /** 一栋住宅去各座奖励建筑的来回数。 */
  listRewardTrips(slot: number): HomeTrip[] {
    const group = this.homeGroups.get(doorGroupKey(homeAt(this.places, slot).door));
    if (!group) return [];
    let visits = this.visitsByGroup.get(group);
    if (!visits) {
      visits = this.rewardShares.map((shares) => this.spreadInGroup(group, shares.get(group) ?? 0));
      this.visitsByGroup.set(group, visits);
    }
    return this.rewards.map(({ objectId, door }, reward) => ({
      objectId,
      door,
      roundTrips: visits[reward]?.get(slot) ?? 0,
    }));
  }

  /** 先按人数分到各组，再在组里分到各住宅，不用给全城住宅排序。 */
  private spreadInGroup({ slots }: HomeGroup, roundTrips: number): Map<number, number> {
    const residents = slots.map((slot) => sumFour(homeAt(this.places, slot).home.residentsByEdu));
    const shares = apportionLargestRemainder(roundTrips, residents);
    return new Map(slots.map((slot, i) => [slot, atZero(shares, i)]));
  }

  private groupHomes(): void {
    for (const slot of this.places.index.residentialSlots) {
      const { home, door } = homeAt(this.places, slot);
      const residents = sumFour(home.residentsByEdu);
      if (residents === 0) continue;
      const key = doorGroupKey(door);
      const group = this.homeGroups.get(key) ?? { slots: [], residents: 0 };
      group.slots.push(slot);
      group.residents += residents;
      this.homeGroups.set(key, group);
    }
  }
}

/** 从同一个大区、同一片路网出发去某个星级的商场，按找路的办法分开。 */
interface MallChoice {
  readonly byRelation: ReadonlyMap<TripRelation, readonly Mall[]>;
  /** 依次是 `RELATIONS` 三种办法的岗位总数。 */
  readonly weights: readonly number[];
}

/** 购物的来回分到哪些商场：按全城同星级商场的岗位数，路网不通的也占一份。 */
export class MallTrips {
  private readonly demand: HouseholdDemand;
  private readonly centers: ZoneCenters;
  private readonly choices = new Map<number, MallChoice>();

  constructor(demand: HouseholdDemand, centers: ZoneCenters) {
    this.demand = demand;
    this.centers = centers;
  }

  /** 可以合在一起分摊的住宅组号相同。 */
  groupKey(slot: number): number {
    const { home, door } = homeAt(this.demand.places, slot);
    return doorGroupKey(door) * STAR_COUNT + home.stars - 1;
  }

  /** 一栋住宅的购物来回按找路的办法分成三份。 */
  split(slot: number): Readonly<Record<TripRelation, number>> {
    const { weights } = this.getChoice(slot);
    const shares = apportionLargestRemainder(this.demand.countShopping(slot), weights);
    return { direct: atZero(shares, 0), cross: atZero(shares, 1), none: atZero(shares, 2) };
  }

  /** 把一批来回按岗位数分到同一种办法找路的各商场；`slot` 是这一批里任意一栋住宅。 */
  assign(slot: number, relation: TripRelation, roundTrips: number): HomeTrip[] {
    if (roundTrips === 0) return [];
    const malls = this.getChoice(slot).byRelation.get(relation) ?? [];
    const jobs = malls.map((mall) => mall.jobs);
    const shares = apportionLargestRemainder(roundTrips, jobs);
    return malls.map(({ objectId, door }, i) => ({
      objectId,
      door,
      roundTrips: atZero(shares, i),
    }));
  }

  private getChoice(slot: number): MallChoice {
    const key = this.groupKey(slot);
    const known = this.choices.get(key);
    if (known) return known;
    const { home, door } = homeAt(this.demand.places, slot);
    const byRelation = new Map<TripRelation, Mall[]>();
    for (const mall of this.demand.mallsByStar[home.stars - 1] ?? []) {
      addToGroup(byRelation, relateDoors(door, mall.door, this.centers), mall);
    }
    const weights = RELATIONS.map((relation) =>
      (byRelation.get(relation) ?? []).reduce((sum, { jobs }) => sum + jobs, 0),
    );
    const choice = { byRelation, weights };
    this.choices.set(key, choice);
    return choice;
  }
}
