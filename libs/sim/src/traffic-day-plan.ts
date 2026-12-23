/**
 * 每个游戏日第 0 小时：发布前一天的结果，更新坐车的比例，汇总当天的跨区出行表。
 *
 * 准备期间只读城市状态，可以分很多次做；全部算完后一次写回，中途存档再读档就从头算，结果相同。
 */

import type { BalanceConfig } from './config/types';
import { addToGroup } from './grouping';
import { i32At, u32At } from './sim-helpers';
import { markJobAssignmentsDirty } from './sim-state';
import type { CitySimState } from './sim-state';
import { createTransitService, findCommuteDoors } from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { getTrafficCosts } from './traffic-costs';
import { countCommuteRoundTrips, MallTrips } from './traffic-demand';
import type { TripPlace } from './traffic-demand';
import { TrafficInputs } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import { alignLoads, collectIntersectionLoads } from './traffic-loads';
import { chooseCommute, DriveTimes } from './traffic-mode-choice';
import type { CommuteChoice } from './traffic-mode-choice';
import { relateDoors, ZoneCenterPicker } from './traffic-places';
import type { TrafficPlaces, ZoneCenters } from './traffic-places';
import {
  createUnreachableZoneTimes,
  createZeroLoads,
  TRAFFIC_ZONE_COUNT,
  TRAFFIC_ZONE_PAIR_COUNT,
  UNREACHABLE_ZONE_TIME,
} from './traffic-state';
import type { DoorTrips, TrafficDayProgress, TrafficPublication } from './traffic-state';

/** 每处理这么多行停一次，让调用方看还有没有时间。 */
const ROWS_PER_STEP = 128;

interface DoorTotals {
  readonly place: TripPlace;
  outbound: number;
  inbound: number;
}

/** 汇总跨区出行表和各门口的车次。 */
class CrossZoneTable {
  readonly zoneTrips = new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT);
  private readonly doors = new Map<number, DoorTotals>();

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
    // 一个对象只有一个门口；外来车流没有对象，按路面格区分
    const key = place.objectId > 0 ? place.objectId : -1 - place.door.tile;
    const totals = this.doors.get(key) ?? { place, outbound: 0, inbound: 0 };
    totals.outbound += outbound;
    totals.inbound += inbound;
    this.doors.set(key, totals);
  }

  toDoorTrips(): DoorTrips {
    const rows = [...this.doors.values()].sort(
      (a, b) => a.place.objectId - b.place.objectId || a.place.door.tile - b.place.door.tile,
    );
    return {
      objectId: Uint32Array.from(rows, ({ place }) => place.objectId),
      doorTile: Uint16Array.from(rows, ({ place }) => place.door.tile),
      outbound: Uint32Array.from(rows, ({ outbound }) => outbound),
      inbound: Uint32Array.from(rows, ({ inbound }) => inbound),
      accessTime: new Uint32Array(rows.length).fill(UNREACHABLE_ZONE_TIME),
      accessTiles: new Uint32Array(rows.length),
    };
  }
}

function publishFinishedDay(
  { traffic: { day, published } }: CitySimState,
  { network }: TrafficPlaces,
): TrafficPublication {
  if (!day) return published;
  const loads = alignLoads(day.placed, network);
  return {
    loads,
    intersections: collectIntersectionLoads(network, loads),
    zoneTimes: day.zoneTimes,
    routedTrips: day.routedTrips,
    unroutedTrips: day.unroutedTrips,
  };
}

/** 准备当天的分配；准备期间城里有变化就要重新构造。 */
export class DayPlan {
  private readonly state: CitySimState;
  private readonly config: BalanceConfig;
  private readonly inputs: TrafficInputs;
  private readonly publication: TrafficPublication;
  private readonly service: TransitService;
  private readonly driveTimes: DriveTimes | null;
  /** 和就业分配表的行对应。 */
  private readonly choices: CommuteChoice[] = [];
  private readonly table = new CrossZoneTable();
  private unroutedTrips = 0;

  constructor(state: CitySimState, externalTrips: readonly ExternalTrip[], config: BalanceConfig) {
    this.state = state;
    this.config = config;
    this.inputs = new TrafficInputs(state, externalTrips, config);
    const { places } = this.inputs;
    this.publication = publishFinishedDay(state, places);
    const costs = getTrafficCosts(state, places.network, this.publication.loads, config);
    this.service = createTransitService(state, costs, config);
    this.driveTimes = state.traffic.day && new DriveTimes(state.traffic.day);
  }

  isStale(): boolean {
    return this.inputs.isStale();
  }

  /** 逐步做准备，每一步的工作量都很小。 */
  *steps(): Generator<undefined, void> {
    for (const row of this.state.jobAssignments) {
      this.choices.push(chooseCommute(row, this.service, this.driveTimes));
      if (this.choices.length % ROWS_PER_STEP === 0) yield;
    }
    const picker = new ZoneCenterPicker();
    yield* this.eachHome((slot) => {
      this.countHomeTrips(slot, picker);
    });
    this.countOtherDoors(picker);
    const centers = picker.pick(this.inputs.places.network);
    yield;
    yield* this.eachHome((slot) => {
      this.addCommutes(slot, centers);
      this.addRewardTrips(slot, centers);
    });
    yield* this.addShoppingTrips(centers);
    this.addExternalTrips(centers);
  }

  /** 把结果写回城市状态：发布前一天的，开始新的一天。 */
  commit(dayIndex: number): void {
    const { state, publication } = this;
    state.jobAssignments.forEach((row, i) => {
      const choice = this.choices[i];
      if (!choice) return;
      row.transitRatioBps = choice.transitRatioBps;
      row.commuteMinutes = choice.commuteMinutes;
    });
    markJobAssignmentsDirty(state);
    state.traffic = { published: publication, day: this.createDay(dayIndex) };
    state.trafficVersion += 1;
  }

  private createDay(dayIndex: number): TrafficDayProgress {
    return {
      dayIndex,
      zoneTrips: this.table.zoneTrips,
      doors: this.table.toDoorTrips(),
      placed: createZeroLoads(this.inputs.places.network.keys),
      costBasis: this.publication.loads,
      zoneTimes: createUnreachableZoneTimes(),
      zoneTiles: new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT),
      directCommutes: [],
      completedRounds: 0,
      completedZones: 0,
      localHour: 0,
      localResidentialId: 0,
      routedTrips: 0,
      unroutedTrips: this.unroutedTrips,
    };
  }

  private *eachHome(visit: (slot: number) => void): Generator<undefined, void> {
    const { residentialSlots } = this.inputs.places.index;
    for (let i = 0; i < residentialSlots.length; i++) {
      visit(i32At(residentialSlots, i));
      if (i % ROWS_PER_STEP === ROWS_PER_STEP - 1) yield;
    }
  }

  private commuteRoundTrips(rowIndex: number): number {
    return countCommuteRoundTrips(this.choices[rowIndex]?.drivers ?? 0, this.config);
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

  /** 家门口的车次逐栋记；去哪个商场按组攒起来再分，一组只分摊一次。 */
  private *addShoppingTrips(centers: ZoneCenters): Generator<undefined, void> {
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
      const total = batch.reduce((sum, { roundTrips }) => sum + roundTrips, 0);
      const slot = batch[0]?.slot ?? -1;
      const homeZone = this.inputs.placeAt(slot).door.zone;
      for (const mall of mallTrips.assign(slot, 'cross', total)) {
        this.table.addZoneRoundTrips(homeZone, mall.door.zone, mall.roundTrips);
        this.table.addDoorTrips(mall, mall.roundTrips, mall.roundTrips);
      }
      yield;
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
