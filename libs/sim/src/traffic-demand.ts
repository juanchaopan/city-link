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
import {
  apportionLargestRemainder,
  atZero,
  getConnectedRewardBuildings,
  i32At,
} from './sim-helpers';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { getFacilityDoor, relateDoors } from './traffic-places';
import type { TrafficDoor, TrafficPlaces, TripRelation, ZoneCenters } from './traffic-places';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

const BPS = 10_000;
const STAR_COUNT = 4;
const LINK_KEY_SPAN = 0x1_0000;
const BUILDINGS_PER_STEP = 512;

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

/** 一栋住宅现在住着多少人。 */
export function countResidents({ residentsByEdu }: SyncBuilding): number {
  return sumFour(residentsByEdu);
}

/** 开车上班的人每天的来回数。 */
export function countCommuteRoundTrips(drivers: number, config: BalanceConfig): number {
  return floorDiv(drivers * config.traffic.pcuConversion.commuteCarTripsPerWorker + 1, 2);
}

/** 一栋住宅每天开车购物的来回数，四舍五入。 */
function countShoppingRoundTrips(home: SyncBuilding, config: BalanceConfig): number {
  const { shoppingCarTripsPerResidentByStarBps } = config.traffic.pcuConversion;
  const tripBps = atZero(shoppingCarTripsPerResidentByStarBps, home.stars - 1);
  return floorDiv(countResidents(home) * tripBps + BPS, BPS * 2);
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
  private readonly homeGroups: ReadonlyMap<number, HomeGroup>;
  /** 每座奖励建筑分给每一组住宅的来回数。 */
  private readonly rewardShares: readonly ReadonlyMap<HomeGroup, number>[];
  private readonly visitsByGroup = new Map<HomeGroup, readonly ReadonlyMap<number, number>[]>();

  constructor(
    places: TrafficPlaces,
    mallsByStar: readonly (readonly Mall[])[],
    rewards: readonly HomeTrip[],
    homeGroups: ReadonlyMap<number, HomeGroup>,
    config: BalanceConfig,
  ) {
    this.places = places;
    this.mallsByStar = mallsByStar;
    this.rewards = rewards;
    this.homeGroups = homeGroups;
    this.config = config;
    const groups = [...homeGroups.values()];
    this.rewardShares = rewards.map(({ roundTrips }) => {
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
    const residents = slots.map((slot) => countResidents(homeAt(this.places, slot).home));
    const shares = apportionLargestRemainder(roundTrips, residents);
    return new Map(slots.map((slot, i) => [slot, atZero(shares, i)]));
  }
}

function* listMallsByStar({ index, doors }: TrafficPlaces): TrafficSteps<Mall[][]> {
  const malls = Array.from({ length: STAR_COUNT }, (): Mall[] => []);
  const addMall = (slot: number): void => {
    const building = index.all[slot];
    const door = doors[slot];
    if (index.isMall[slot] !== 1 || building?.type !== 'commercial' || !door) return;
    if (!isObjectOperational(building.status)) return;
    const jobs = sumFour(building.jobsByStars);
    if (jobs > 0) malls[building.stars - 1]?.push({ objectId: building.id, door, jobs });
  };
  yield* forEachInSteps(index.count, addMall, BUILDINGS_PER_STEP);
  return malls;
}

function* groupHomes(places: TrafficPlaces): TrafficSteps<Map<number, HomeGroup>> {
  const groups = new Map<number, HomeGroup>();
  const { residentialSlots } = places.index;
  yield* forEachInSteps(residentialSlots.length, (i) => {
    const slot = i32At(residentialSlots, i);
    const { home, door } = homeAt(places, slot);
    const residents = countResidents(home);
    if (residents === 0) return;
    const key = doorGroupKey(door);
    const group = groups.get(key) ?? { slots: [], residents: 0 };
    group.slots.push(slot);
    group.residents += residents;
    groups.set(key, group);
  });
  return groups;
}

/** 逐步统计全城住户的出行。 */
export function* prepareHouseholdDemand(
  state: CitySimState,
  places: TrafficPlaces,
  config: BalanceConfig,
): TrafficSteps<HouseholdDemand> {
  const mallsByStar = yield* listMallsByStar(places);
  const rewards = listRewardVisits(state, places, config);
  const homeGroups = rewards.length > 0 ? yield* groupHomes(places) : new Map<number, HomeGroup>();
  return new HouseholdDemand(places, mallsByStar, rewards, homeGroups, config);
}

/** 一批购物来回按找路的办法分成的三份。 */
type ShoppingSplit = Readonly<Record<TripRelation, number>>;

/** 用同一种办法找路的商场，以及它们的岗位总数。 */
interface MallGroup {
  readonly malls: readonly Mall[];
  readonly jobs: number;
  /** 按来回数记下的分到各商场的结果；同一组里很多住宅的来回数一样。 */
  readonly tripsByTotal: Map<number, readonly HomeTrip[]>;
}

/** 从同一个大区、同一片路网出发去某个星级的商场，按找路的办法分开。 */
interface MallChoice {
  readonly groups: Readonly<Record<TripRelation, MallGroup>>;
  /** 按来回数记下的三种办法的分法。 */
  readonly splits: Map<number, ShoppingSplit>;
}

function groupMalls(malls: readonly Mall[]): MallGroup {
  return { malls, jobs: malls.reduce((sum, { jobs }) => sum + jobs, 0), tripsByTotal: new Map() };
}

/** 购物的来回分到哪些商场：按全城同星级商场的岗位数，路网不通的也占一份。 */
export class MallTrips {
  private readonly demand: HouseholdDemand;
  private readonly centers: ZoneCenters;
  private readonly choices = new Map<number, MallChoice>();
  private readonly mallsByLink = new Map<number, Mall[]>();

  constructor(demand: HouseholdDemand, centers: ZoneCenters) {
    this.demand = demand;
    this.centers = centers;
    for (const mall of demand.mallsByStar.flat()) {
      if (mall.door.link >= 0) addToGroup(this.mallsByLink, mall.door.link, mall);
    }
  }

  /**
   * 可以合在一起分摊的住宅组号相同。
   *
   * 一段路跨着两个大区时，路上的住宅去同一段路另一头的商场不走代表节点，和同区别的住宅要分开。
   */
  groupKey(slot: number): number {
    const { home, door } = homeAt(this.demand.places, slot);
    const isSplitLink = this.mallsByLink
      .get(door.link)
      ?.some((mall) => mall.door.zone !== door.zone);
    const linkKey = isSplitLink ? door.link + 1 : 0;
    return (doorGroupKey(door) * STAR_COUNT + home.stars - 1) * LINK_KEY_SPAN + linkKey;
  }

  /** 一栋住宅的购物来回按找路的办法分成三份。 */
  split(slot: number): ShoppingSplit {
    const { groups, splits } = this.getChoice(slot);
    const roundTrips = this.demand.countShopping(slot);
    const known = splits.get(roundTrips);
    if (known) return known;
    const weights = RELATIONS.map((relation) => groups[relation].jobs);
    const shares = apportionLargestRemainder(roundTrips, weights);
    const split = { direct: atZero(shares, 0), cross: atZero(shares, 1), none: atZero(shares, 2) };
    splits.set(roundTrips, split);
    return split;
  }

  /** 把一批来回按岗位数分到同一种办法找路的各商场；`slot` 是这一批里任意一栋住宅。 */
  assign(slot: number, relation: TripRelation, roundTrips: number): readonly HomeTrip[] {
    if (roundTrips === 0) return [];
    const { malls, tripsByTotal } = this.getChoice(slot).groups[relation];
    const known = tripsByTotal.get(roundTrips);
    if (known) return known;
    const jobs = malls.map((mall) => mall.jobs);
    const shares = apportionLargestRemainder(roundTrips, jobs);
    const trips = malls.map(({ objectId, door }, i) => ({
      objectId,
      door,
      roundTrips: atZero(shares, i),
    }));
    tripsByTotal.set(roundTrips, trips);
    return trips;
  }

  private getChoice(slot: number): MallChoice {
    const key = this.groupKey(slot);
    const known = this.choices.get(key);
    if (known) return known;
    const { home, door } = homeAt(this.demand.places, slot);
    const byRelation: Record<TripRelation, Mall[]> = { direct: [], cross: [], none: [] };
    for (const mall of this.demand.mallsByStar[home.stars - 1] ?? []) {
      byRelation[relateDoors(door, mall.door, this.centers)].push(mall);
    }
    const groups = {
      direct: groupMalls(byRelation.direct),
      cross: groupMalls(byRelation.cross),
      none: groupMalls(byRelation.none),
    };
    const choice = { groups, splits: new Map<number, ShoppingSplit>() };
    this.choices.set(key, choice);
    return choice;
  }
}
