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
  createTransitService,
  findCommuteDoors,
  getPublishedCosts,
} from './traffic-commuters';
import type { TransitService } from './traffic-commuters';
import { countCommuteRoundTrips, MallTrips } from './traffic-demand';
import type { HomeTrip } from './traffic-demand';
import { TrafficInputs } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import { trafficZoneOfTile } from './traffic-network';
import { getFacilityDoor, makeDoor, relateDoors, ZoneCenterPicker } from './traffic-places';
import type { TrafficDoor, TrafficPlaces, ZoneCenters } from './traffic-places';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import type { TrafficDayProgress } from './traffic-state';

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

/** 每个大区登记的车次，以及其中还在用的门口的车次。 */
interface ZoneTotals {
  readonly total: Float64Array;
  readonly kept: Float64Array;
}

function sumByZone(
  { doorTile }: TrafficDayProgress['doors'],
  trips: Uint32Array,
  doorsByZone: readonly (readonly ZoneDoor[])[],
): ZoneTotals {
  const total = new Float64Array(TRAFFIC_ZONE_COUNT);
  for (let row = 0; row < trips.length; row++) {
    const zone = trafficZoneOfTile(u16At(doorTile, row));
    total[zone] = (total[zone] ?? 0) + u32At(trips, row);
  }
  const kept = Float64Array.from(doorsByZone, (doors) =>
    doors.reduce((sum, { row }) => sum + u32At(trips, row), 0),
  );
  return { total, kept };
}

function scaleToKept(trips: number, { total, kept }: ZoneTotals, zone: number): number {
  const all = total[zone] ?? 0;
  return all === 0 ? 0 : mulDivFloor(trips, kept[zone] ?? 0, all);
}

/** 某一时刻做分配要查的表。 */
export class DayContext {
  readonly inputs: TrafficInputs;
  readonly service: TransitService;
  readonly centers: ZoneCenters;
  readonly doorsByZone: readonly (readonly ZoneDoor[])[];
  private readonly zoneTrips: Uint32Array;
  private readonly config: BalanceConfig;
  private readonly mallTrips: MallTrips;
  private readonly outbound: ZoneTotals;
  private readonly inbound: ZoneTotals;

  constructor(
    state: CitySimState,
    day: TrafficDayProgress,
    externalTrips: readonly ExternalTrip[],
    config: BalanceConfig,
  ) {
    this.config = config;
    this.zoneTrips = day.zoneTrips;
    this.inputs = new TrafficInputs(state, externalTrips, config);
    this.service = createTransitService(state, getPublishedCosts(state, config), config);
    const { places } = this.inputs;
    const connected = groupConnectedDoors(state, places, day.doors);
    const picker = new ZoneCenterPicker();
    for (const doors of connected) {
      for (const { door, outbound, inbound } of doors) picker.add(door, outbound + inbound);
    }
    const centers = picker.pick(places.network);
    this.centers = centers;
    this.doorsByZone = connected.map((doors, zone) =>
      doors.filter(({ door }) => door.component === centers.component[zone]),
    );
    this.outbound = sumByZone(day.doors, day.doors.outbound, this.doorsByZone);
    this.inbound = sumByZone(day.doors, day.doors.inbound, this.doorsByZone);
    this.mallTrips = new MallTrips(this.inputs.demand, centers);
  }

  /** 城里有没有变化。 */
  isStale(): boolean {
    return this.inputs.isStale();
  }

  /** 从一个大区开到另一个大区的车次。 */
  tripsBetween(from: number, to: number): number {
    const trips = u32At(this.zoneTrips, from * TRAFFIC_ZONE_COUNT + to);
    if (trips === 0) return 0;
    return scaleToKept(scaleToKept(trips, this.outbound, from), this.inbound, to);
  }

  /** 一栋住宅从门口到门口找路的全部出行；没有人开车的通勤也列出，用来算开车时间。 */
  listDirectTrips(homeSlot: number): DirectTrip[] {
    const { demand, rowsByHome, places } = this.inputs;
    const { door: home } = this.inputs.placeAt(homeSlot);
    const isDirect = (target: TrafficDoor): boolean =>
      relateDoors(home, target, this.centers) === 'direct';
    const commutes: DirectTrip[] = [];
    rowsByHome.forEach(homeSlot, (row) => {
      const work = findCommuteDoors(places, row)?.work;
      if (!work || !isDirect(work)) return;
      const roundTrips = countCommuteRoundTrips(countDrivers(this.service, row), this.config);
      commutes.push({ objectId: row.employerId, door: work, roundTrips, isCommute: true });
    });
    const shopping = this.mallTrips.split(homeSlot).direct;
    const visits = [
      ...this.mallTrips.assign(homeSlot, 'direct', shopping),
      ...demand.listRewardTrips(homeSlot).filter(({ door }) => isDirect(door)),
    ].filter(({ roundTrips }) => roundTrips > 0);
    return [...commutes, ...visits.map((visit) => ({ ...visit, isCommute: false }))];
  }
}

function findDoor(
  state: CitySimState,
  places: TrafficPlaces,
  objectId: number,
  tile: number,
): TrafficDoor | undefined {
  if (objectId === 0) return makeDoor(places.network, tile);
  const door = places.doors[lookupBuildingDenseSlot(places.index, objectId)];
  if (door) return door;
  const facility = state.facilities.get(objectId);
  return facility && getFacilityDoor(state, places.network, facility);
}

/** 登记过的门口里，还连着路、也没有换到别的大区的那些，按大区分开。 */
function groupConnectedDoors(
  state: CitySimState,
  places: TrafficPlaces,
  { objectId, doorTile, outbound, inbound }: TrafficDayProgress['doors'],
): ZoneDoor[][] {
  const byZone = Array.from({ length: TRAFFIC_ZONE_COUNT }, (): ZoneDoor[] => []);
  objectId.forEach((id, row) => {
    const tile = u16At(doorTile, row);
    const zone = trafficZoneOfTile(tile);
    const door = findDoor(state, places, id, tile);
    if (!door || door.component < 0 || door.zone !== zone) return;
    byZone[zone]?.push({
      row,
      door,
      outbound: u32At(outbound, row),
      inbound: u32At(inbound, row),
    });
  });
  return byZone;
}
