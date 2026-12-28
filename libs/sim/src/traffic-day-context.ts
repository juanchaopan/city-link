/**
 * 做当天的分配时要查的表：由存下来的出行表和当前的城市推出来，不进存档。
 *
 * 当天中途楼拆了、路断了，对应的门口就不再计入，跨区的车次按剩下的门口占的比例减少。
 */

import type { BalanceConfig } from './config/types';
import { mulDivFloor } from './fixed-math';
import { lookupBuildingDenseSlot, u16At, u32At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import {
  countDrivers,
  findCommuteDoors,
  preparePublishedCosts,
  prepareTransitService,
} from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { countCommuteRoundTrips, MallTrips } from './traffic-demand';
import type { HomeTrip } from './traffic-demand';
import { prepareTrafficInputs } from './traffic-inputs';
import type { ExternalTrip, TrafficInputs } from './traffic-inputs';
import { trafficZoneOfTile } from './traffic-network';
import { getFacilityDoor, makeExternalDoor, relateDoors, ZoneCenterPicker } from './traffic-places';
import type { TrafficDoor, TrafficPlaces, ZoneCenters } from './traffic-places';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { DoorTrips, TrafficDayProgress } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

/** 出行表里还在用的一个门口。 */
export interface ZoneDoor {
  /** 在 `TrafficDayProgress.doors` 里的行号。 */
  readonly row: number;
  readonly door: TrafficDoor;
  readonly outbound: number;
  readonly inbound: number;
}

/** 从门口到门口找路的一批来回。 */
export interface DirectTrip extends HomeTrip {
  readonly isCommute: boolean;
}

/** 从一格出发、从门口到门口找路的外来车，只算单程。 */
export interface ExternalDeparture {
  readonly from: TrafficDoor;
  readonly targets: { readonly door: TrafficDoor; readonly trips: number }[];
}

/** 每个大区登记的车次，以及其中还在用的门口的车次。 */
class ZoneTotals {
  private readonly total = new Float64Array(TRAFFIC_ZONE_COUNT);
  private readonly kept = new Float64Array(TRAFFIC_ZONE_COUNT);

  addRegistered(zone: number, trips: number): void {
    this.total[zone] = (this.total[zone] ?? 0) + trips;
  }

  addKept(zone: number, trips: number): void {
    this.kept[zone] = (this.kept[zone] ?? 0) + trips;
  }

  scaleToKept(trips: number, zone: number): number {
    const all = this.total[zone] ?? 0;
    return all === 0 ? 0 : mulDivFloor(trips, this.kept[zone] ?? 0, all);
  }
}

/** 当天登记的门口按大区整理的结果。 */
interface DoorTables {
  readonly centers: ZoneCenters;
  readonly doorsByZone: readonly (readonly ZoneDoor[])[];
  readonly outbound: ZoneTotals;
  readonly inbound: ZoneTotals;
}

/** 某一时刻做分配要查的表。 */
export class DayContext {
  readonly inputs: TrafficInputs;
  readonly service: TransitService;
  readonly centers: ZoneCenters;
  readonly doorsByZone: readonly (readonly ZoneDoor[])[];
  readonly mallTrips: MallTrips;
  private readonly tables: DoorTables;
  private readonly zoneTrips: Uint32Array;

  constructor(
    inputs: TrafficInputs,
    service: TransitService,
    tables: DoorTables,
    zoneTrips: Uint32Array,
  ) {
    this.inputs = inputs;
    this.service = service;
    this.tables = tables;
    this.centers = tables.centers;
    this.doorsByZone = tables.doorsByZone;
    this.zoneTrips = zoneTrips;
    this.mallTrips = new MallTrips(inputs.demand, tables.centers);
  }

  /** 从一个大区开到另一个大区的车次。 */
  tripsBetween(from: number, to: number): number {
    const trips = u32At(this.zoneTrips, from * TRAFFIC_ZONE_COUNT + to);
    if (trips === 0) return 0;
    const { outbound, inbound } = this.tables;
    return inbound.scaleToKept(outbound.scaleToKept(trips, from), to);
  }

  /** 一栋住宅全部上下班的来回；没有人开车的也列出。 */
  listCommutes(homeSlot: number): HomeTrip[] {
    const { rowsByHome, places } = this.inputs;
    const commutes: HomeTrip[] = [];
    rowsByHome.forEach(homeSlot, (row) => {
      const door = findCommuteDoors(places, row)?.work;
      if (!door) return;
      const drivers = countDrivers(this.service, row);
      const roundTrips = countCommuteRoundTrips(drivers, this.service.config);
      commutes.push({ objectId: row.employerId, door, roundTrips });
    });
    return commutes;
  }

  /** 一栋住宅从门口到门口找路的全部出行；没有人开车的通勤也列出，用来算开车时间。 */
  listDirectTrips(homeSlot: number): DirectTrip[] {
    const { door: home } = this.inputs.placeAt(homeSlot);
    const isDirect = ({ door }: HomeTrip): boolean =>
      relateDoors(home, door, this.centers) === 'direct';
    const commutes = this.listCommutes(homeSlot).filter(isDirect);
    const shopping = this.mallTrips.split(homeSlot).direct;
    const visits = [
      ...this.mallTrips.assign(homeSlot, 'direct', shopping),
      ...this.inputs.demand.listRewardTrips(homeSlot).filter(isDirect),
    ].filter(({ roundTrips }) => roundTrips > 0);
    return [
      ...commutes.map((commute) => ({ ...commute, isCommute: true })),
      ...visits.map((visit) => ({ ...visit, isCommute: false })),
    ];
  }

  /** 从门口到门口找路的外来车，同一格出发的合在一起，按起点格升序。 */
  listExternalDepartures(): ExternalDeparture[] {
    const departures = new Map<number, ExternalDeparture>();
    for (const { from, to, trips } of this.inputs.externalRoutes) {
      if (relateDoors(from.door, to.door, this.centers) !== 'direct') continue;
      const departure = departures.get(from.door.tile) ?? { from: from.door, targets: [] };
      departure.targets.push({ door: to.door, trips });
      departures.set(from.door.tile, departure);
    }
    return [...departures.values()].sort((a, b) => a.from.tile - b.from.tile);
  }
}

function findDoor(
  state: CitySimState,
  places: TrafficPlaces,
  objectId: number,
  tile: number,
): TrafficDoor | undefined {
  if (objectId === 0) return makeExternalDoor(places.network, tile);
  const door = places.doors[lookupBuildingDenseSlot(places.index, objectId)];
  if (door) return door;
  const facility = state.facilities.get(objectId);
  return facility && getFacilityDoor(state, places.network, facility);
}

/**
 * 登记过的门口里，还连着路、没有换到别的大区、也在代表节点那片路网上的，按大区分开。
 *
 * 门口很多，代表节点要等全部门口看过一遍才能选，所以分两遍做。
 */
function* prepareDoorTables(
  state: CitySimState,
  places: TrafficPlaces,
  { objectId, doorTile, outbound, inbound }: DoorTrips,
): TrafficSteps<DoorTables> {
  const totals = { outbound: new ZoneTotals(), inbound: new ZoneTotals() };
  const connected: ZoneDoor[] = [];
  const picker = new ZoneCenterPicker();
  yield* forEachInSteps(objectId.length, (row) => {
    const tile = u16At(doorTile, row);
    const zone = trafficZoneOfTile(tile);
    const trips = { outbound: u32At(outbound, row), inbound: u32At(inbound, row) };
    totals.outbound.addRegistered(zone, trips.outbound);
    totals.inbound.addRegistered(zone, trips.inbound);
    const door = findDoor(state, places, u32At(objectId, row), tile);
    if (!door || door.component < 0 || door.zone !== zone) return;
    connected.push({ row, door, ...trips });
    picker.add(door, trips.outbound + trips.inbound);
  });
  const centers = yield* picker.pick(places.network);
  const doorsByZone = Array.from({ length: TRAFFIC_ZONE_COUNT }, (): ZoneDoor[] => []);
  yield* forEachInSteps(connected.length, (i) => {
    const zoneDoor = connected[i];
    if (!zoneDoor) return;
    const { zone, component } = zoneDoor.door;
    if (component !== centers.component[zone]) return;
    doorsByZone[zone]?.push(zoneDoor);
    totals.outbound.addKept(zone, zoneDoor.outbound);
    totals.inbound.addKept(zone, zoneDoor.inbound);
  });
  return { centers, doorsByZone, ...totals };
}

/** 逐步推出当天的表；中途城里变了，要丢掉重来。 */
export function* prepareDayContext(
  state: CitySimState,
  day: TrafficDayProgress,
  externalTrips: readonly ExternalTrip[],
  config: BalanceConfig,
): TrafficSteps<DayContext> {
  const inputs = yield* prepareTrafficInputs(state, externalTrips, config);
  const costs = yield* preparePublishedCosts(state, config);
  const service = yield* prepareTransitService(state, inputs.places, costs, config);
  const tables = yield* prepareDoorTables(state, inputs.places, day.doors);
  return new DayContext(inputs, service, tables, day.zoneTrips);
}
