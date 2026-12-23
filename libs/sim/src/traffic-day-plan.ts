/**
 * 每个游戏日第 0 小时：发布前一天的结果，更新坐车的比例，判断当天怎么找路，汇总跨区出行表。
 *
 * 准备期间只读城市状态，可以分很多次做；全部算完后一次写回，中途存档再读档就从头算，结果相同。
 */

import type { BalanceConfig } from './config/types';
import { addToGroup } from './grouping';
import { i32At, lookupBuildingDenseSlot, u32At } from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import { markJobAssignmentsDirty } from './sim-state';
import type { CitySimState } from './sim-state';
import { findCommuteDoors, prepareTransitService } from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { prepareTrafficCosts } from './traffic-costs';
import { countCommuteRoundTrips, countResidents, MallTrips } from './traffic-demand';
import type { TripPlace } from './traffic-demand';
import { prepareTrafficInputs } from './traffic-inputs';
import type { ExternalTrip, TrafficInputs } from './traffic-inputs';
import { collectIntersectionLoads, prepareAlignedLoads } from './traffic-loads';
import { chooseCommute, prepareDriveTimes } from './traffic-mode-choice';
import type { DriveTimes } from './traffic-mode-choice';
import type { TrafficNetwork } from './traffic-network';
import { createNoCenters, relateDoors, ZoneCenterPicker } from './traffic-places';
import type { ZoneCenters } from './traffic-places';
import {
  createUnreachableZoneTimes,
  createZeroLoads,
  TRAFFIC_ZONE_COUNT,
  TRAFFIC_ZONE_PAIR_COUNT,
  UNREACHABLE_ZONE_TIME,
} from './traffic-state';
import type { DoorTrips, TrafficDayProgress, TrafficPublication } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

/** 查一组人的坐法比较费时间，一批少做一些。 */
const COMMUTES_PER_STEP = 64;
const ROWS_PER_STEP = 256;

interface DoorTotals {
  readonly objectId: number;
  readonly doorTile: number;
  outbound: number;
  inbound: number;
}

/** 汇总跨区出行表和各门口的车次。 */
class CrossZoneTable {
  readonly zoneTrips = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  private readonly index: BuildingDenseIndex;
  /** 楼的门口按槽位放，槽位的先后就是编号的先后，不用再排序。 */
  private readonly buildingDoors: (DoorTotals | undefined)[];
  /** 设施和外来车流的门口，数量很少。 */
  private readonly otherDoors = new Map<number, DoorTotals>();

  constructor(index: BuildingDenseIndex) {
    this.index = index;
    this.buildingDoors = new Array<DoorTotals | undefined>(index.count).fill(undefined);
  }

  addZoneTrips(from: number, to: number, trips: number): void {
    const pair = from * TRAFFIC_ZONE_COUNT + to;
    this.zoneTrips[pair] = u32At(this.zoneTrips, pair) + trips;
  }

  /** 在大区之间记上一批来回。 */
  addZoneRoundTrips(zoneA: number, zoneB: number, roundTrips: number): void {
    this.addZoneTrips(zoneA, zoneB, roundTrips);
    this.addZoneTrips(zoneB, zoneA, roundTrips);
  }

  /** 记上门口的车次；车次为 0 时也登记，它到代表节点的时间同样要算。 */
  addDoorTrips(place: TripPlace, outbound: number, inbound: number): void {
    const totals = this.openDoor(place);
    totals.outbound += outbound;
    totals.inbound += inbound;
  }

  /** 按对象编号和门口格升序整理成列。 */
  *toDoorTrips(): TrafficSteps<DoorTrips> {
    const rows: DoorTotals[] = [];
    const others = [...this.otherDoors.values()].sort(
      (a, b) => a.objectId - b.objectId || a.doorTile - b.doorTile,
    );
    let nextOther = 0;
    const takeOthersBefore = (objectId: number): void => {
      for (let row = others[nextOther]; row && row.objectId < objectId; row = others[nextOther]) {
        rows.push(row);
        nextOther += 1;
      }
    };
    const takeBuilding = (slot: number): void => {
      const row = this.buildingDoors[slot];
      if (!row) return;
      takeOthersBefore(row.objectId);
      rows.push(row);
    };
    yield* forEachInSteps(this.buildingDoors.length, takeBuilding, ROWS_PER_STEP);
    takeOthersBefore(Infinity);
    const doors = {
      objectId: new Uint32Array(rows.length),
      doorTile: new Uint16Array(rows.length),
      outbound: new Uint32Array(rows.length),
      inbound: new Uint32Array(rows.length),
      accessTime: new Uint32Array(rows.length).fill(UNREACHABLE_ZONE_TIME),
      accessTiles: new Uint32Array(rows.length),
    };
    yield;
    const writeRow = (i: number): void => {
      const row = rows[i];
      if (!row) return;
      doors.objectId[i] = row.objectId;
      doors.doorTile[i] = row.doorTile;
      doors.outbound[i] = row.outbound;
      doors.inbound[i] = row.inbound;
    };
    yield* forEachInSteps(rows.length, writeRow, ROWS_PER_STEP);
    return doors;
  }

  private openDoor({ objectId, door }: TripPlace): DoorTotals {
    const slot = lookupBuildingDenseSlot(this.index, objectId);
    // 一个对象只有一个门口；外来车流没有对象，按路面格区分
    const key = objectId > 0 ? objectId : -1 - door.tile;
    const known = slot >= 0 ? this.buildingDoors[slot] : this.otherDoors.get(key);
    if (known) return known;
    const totals = { objectId, doorTile: door.tile, outbound: 0, inbound: 0 };
    if (slot >= 0) this.buildingDoors[slot] = totals;
    else this.otherDoors.set(key, totals);
    return totals;
  }
}

/** 每组上班的人这一天的坐车比例、通勤时间和开车人数，和就业分配表的行对应。 */
interface CommuteColumns {
  readonly transitRatioBps: Uint16Array;
  readonly commuteMinutes: Uint16Array;
  readonly drivers: Uint32Array;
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

/** 把一批出行按找路的办法记进当天的出行表。 */
class TripPlanner {
  readonly table: CrossZoneTable;
  unroutedTrips = 0;
  private readonly inputs: TrafficInputs;
  private readonly drivers: Uint32Array;
  private readonly config: BalanceConfig;

  constructor(inputs: TrafficInputs, drivers: Uint32Array, config: BalanceConfig) {
    this.inputs = inputs;
    this.drivers = drivers;
    this.config = config;
    this.table = new CrossZoneTable(inputs.places.index);
  }

  /** 全城的起点：连着路、有人住的住宅，加上外来车流的起点。 */
  *countOrigins(): TrafficSteps<number> {
    const { index } = this.inputs.places;
    let homes = 0;
    yield* this.eachHome((slot) => {
      const home = index.all[slot];
      if (home && this.inputs.placeAt(slot).door.tile >= 0 && countResidents(home) > 0) homes += 1;
    });
    const externalTiles = new Set(
      this.inputs.externalRoutes.map(({ from }) => from.door.tile).filter((tile) => tile >= 0),
    );
    return homes + externalTiles.size;
  }

  /** 按各门口的车次给每个大区选代表节点。 */
  *pickCenters(): TrafficSteps<ZoneCenters> {
    const picker = new ZoneCenterPicker();
    yield* this.eachHome((slot) => {
      this.countHomeTrips(slot, picker);
    });
    this.countOtherDoors(picker);
    yield;
    return yield* picker.pick(this.inputs.places.network);
  }

  *planTrips(centers: ZoneCenters): TrafficSteps {
    yield* this.eachHome((slot) => {
      this.addCommutes(slot, centers);
      this.addRewardTrips(slot, centers);
    });
    yield* this.addShoppingTrips(centers);
    this.addExternalTrips(centers);
    yield;
  }

  private eachHome(visit: (slot: number) => void): TrafficSteps {
    const { residentialSlots } = this.inputs.places.index;
    return forEachInSteps(residentialSlots.length, (i) => {
      visit(i32At(residentialSlots, i));
    });
  }

  private commuteRoundTrips(rowIndex: number): number {
    return countCommuteRoundTrips(u32At(this.drivers, rowIndex), this.config);
  }

  private countHomeTrips(slot: number, picker: ZoneCenterPicker): void {
    const { demand, rowsByHome, places } = this.inputs;
    let roundTrips = demand.countShopping(slot);
    for (const visit of demand.listRewardTrips(slot)) roundTrips += visit.roundTrips;
    rowsByHome.forEach(slot, (row, rowIndex) => {
      const commutes = this.commuteRoundTrips(rowIndex);
      const doors = findCommuteDoors(places, row);
      if (doors) picker.add(doors.work, commutes);
      roundTrips += commutes;
    });
    picker.add(this.inputs.placeAt(slot).door, roundTrips);
  }

  /** 商场、奖励建筑和外来车流的门口；商场按岗位数估，只用来比哪片路网更忙。 */
  private countOtherDoors(picker: ZoneCenterPicker): void {
    const { demand, externalRoutes } = this.inputs;
    for (const { door, jobs } of demand.mallsByStar.flat()) picker.add(door, jobs);
    for (const { door, roundTrips } of demand.rewards) picker.add(door, roundTrips);
    for (const { from, to, trips } of externalRoutes) {
      picker.add(from.door, trips);
      picker.add(to.door, trips);
    }
  }

  private addRoundTrips(
    home: TripPlace,
    target: TripPlace,
    roundTrips: number,
    centers: ZoneCenters,
  ): void {
    const relation = relateDoors(home.door, target.door, centers);
    if (relation === 'none') this.unroutedTrips += roundTrips * 2;
    if (relation !== 'cross') return;
    this.table.addZoneRoundTrips(home.door.zone, target.door.zone, roundTrips);
    this.table.addDoorTrips(home, roundTrips, roundTrips);
    this.table.addDoorTrips(target, roundTrips, roundTrips);
  }

  private addCommutes(slot: number, centers: ZoneCenters): void {
    const { rowsByHome, places } = this.inputs;
    const home = this.inputs.placeAt(slot);
    rowsByHome.forEach(slot, (row, rowIndex) => {
      const work = this.inputs.placeAt(findCommuteDoors(places, row)?.workSlot ?? -1);
      this.addRoundTrips(home, work, this.commuteRoundTrips(rowIndex), centers);
    });
  }

  private addRewardTrips(slot: number, centers: ZoneCenters): void {
    const home = this.inputs.placeAt(slot);
    for (const visit of this.inputs.demand.listRewardTrips(slot)) {
      if (visit.roundTrips > 0) this.addRoundTrips(home, visit, visit.roundTrips, centers);
    }
  }

  /** 家门口的车次逐栋记；去哪个商场按组攒起来再分，一组只分摊一次，分摊和登记各算一步。 */
  private *addShoppingTrips(centers: ZoneCenters): TrafficSteps {
    const mallTrips = new MallTrips(this.inputs.demand, centers);
    const batches = new Map<number, { readonly slot: number; readonly roundTrips: number }[]>();
    yield* this.eachHome((slot) => {
      const { cross, none } = mallTrips.split(slot);
      this.unroutedTrips += none * 2;
      if (cross === 0) return;
      this.table.addDoorTrips(this.inputs.placeAt(slot), cross, cross);
      addToGroup(batches, mallTrips.groupKey(slot), { slot, roundTrips: cross });
    });
    for (const batch of batches.values()) {
      yield;
      const total = batch.reduce((sum, { roundTrips }) => sum + roundTrips, 0);
      const slot = batch[0]?.slot ?? -1;
      const homeZone = this.inputs.placeAt(slot).door.zone;
      const trips = mallTrips.assign(slot, 'cross', total);
      yield;
      for (const mall of trips) {
        this.table.addZoneRoundTrips(homeZone, mall.door.zone, mall.roundTrips);
        this.table.addDoorTrips(mall, mall.roundTrips, mall.roundTrips);
      }
    }
  }

  private addExternalTrips(centers: ZoneCenters): void {
    for (const { from, to, trips } of this.inputs.externalRoutes) {
      const relation = relateDoors(from.door, to.door, centers);
      if (relation === 'none') this.unroutedTrips += trips;
      if (relation !== 'cross') continue;
      this.table.addZoneTrips(from.door.zone, to.door.zone, trips);
      this.table.addDoorTrips(from, trips, 0);
      this.table.addDoorTrips(to, 0, trips);
    }
  }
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

/** 准备好、还没写回的一天。 */
export interface DayPlan {
  /** 把结果写回城市状态：发布前一天的，开始新的一天。 */
  readonly commit: (dayIndex: number) => void;
}

function commitPlan(
  state: CitySimState,
  commutes: CommuteColumns,
  published: TrafficPublication,
  day: TrafficDayProgress,
): void {
  state.jobAssignments.forEach((row, i) => {
    row.transitRatioBps = commutes.transitRatioBps[i] ?? 0;
    row.commuteMinutes = commutes.commuteMinutes[i] ?? 0;
  });
  markJobAssignmentsDirty(state);
  state.traffic = { published, day };
  state.trafficVersion += 1;
}

/** 逐步准备当天的分配；中途城里变了，要丢掉重来。 */
export function* prepareDayPlan(
  state: CitySimState,
  externalTrips: readonly ExternalTrip[],
  config: BalanceConfig,
): TrafficSteps<DayPlan> {
  const inputs = yield* prepareTrafficInputs(state, externalTrips, config);
  const { network } = inputs.places;
  const published = yield* publishFinishedDay(state, network);
  yield;
  const costs = yield* prepareTrafficCosts(state, network, published.loads, config);
  yield;
  const service = yield* prepareTransitService(state, inputs.places, costs, config);
  const driveTimes = state.traffic.day && (yield* prepareDriveTimes(state.traffic.day));
  const commutes = yield* chooseCommutes(state, service, driveTimes);

  const planner = new TripPlanner(inputs, commutes.drivers, config);
  const originCount = yield* planner.countOrigins();
  const isDoorToDoor = originCount <= config.traffic.doorToDoorMaxOrigins;
  yield* planner.planTrips(isDoorToDoor ? createNoCenters() : yield* planner.pickCenters());
  const day: Omit<TrafficDayProgress, 'dayIndex'> = {
    isDoorToDoor,
    zoneTrips: planner.table.zoneTrips,
    doors: yield* planner.table.toDoorTrips(),
    placed: createZeroLoads(network.keys),
    costBasis: published.loads,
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
      commitPlan(state, commutes, published, { ...day, dayIndex });
    },
  };
}
