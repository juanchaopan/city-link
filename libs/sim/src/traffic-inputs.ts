/** 交通分配要用到的城市数据，取一次用很久，城里有变化后重新取。 */

import type { BalanceConfig } from './config/types';
import { getBuildingDenseIndex } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { prepareRowsByHome } from './traffic-commuters';
import type { RowsByHome } from './traffic-commuters';
import { prepareHouseholdDemand } from './traffic-demand';
import type { HouseholdDemand, TripPlace } from './traffic-demand';
import { getTrafficNetwork } from './traffic-network';
import { makeDoor, makeExternalDoor, prepareTrafficPlaces } from './traffic-places';
import type { TrafficPlaces } from './traffic-places';
import type { TrafficSteps } from './traffic-steps';

/** 外来的一批车：外地客人、本城出货或过境货运，按标准小车折好的车次，只算单程。 */
export interface ExternalTrip {
  readonly fromTile: number;
  readonly toTile: number;
  readonly trips: number;
}

/** 两头门口已经查好的一批外来车。 */
export interface ExternalRoute {
  readonly from: TripPlace;
  readonly to: TripPlace;
  readonly trips: number;
}

function readVersions(state: CitySimState, config: BalanceConfig): readonly unknown[] {
  return [
    getTrafficNetwork(state, config),
    getBuildingDenseIndex(state),
    state.jobAssignments,
    state.jobAssignmentsVersion,
    state.buildingStatusVersion,
    state.facilitiesVersion,
    state.transitLinesVersion,
  ];
}

/** 记下某一时刻的城市，用来判断后来有没有变化。 */
export class CityVersions {
  private readonly state: CitySimState;
  private readonly config: BalanceConfig;
  private readonly versions: readonly unknown[];

  constructor(state: CitySimState, config: BalanceConfig) {
    this.state = state;
    this.config = config;
    this.versions = readVersions(state, config);
  }

  readonly isCurrent = (): boolean =>
    readVersions(this.state, this.config).every((value, i) => value === this.versions[i]);
}

/** 某一时刻全城的门口、上班的人和住户的出行。 */
export class TrafficInputs {
  readonly places: TrafficPlaces;
  readonly rowsByHome: RowsByHome;
  readonly demand: HouseholdDemand;
  readonly externalRoutes: readonly ExternalRoute[];

  constructor(
    places: TrafficPlaces,
    rowsByHome: RowsByHome,
    demand: HouseholdDemand,
    externalTrips: readonly ExternalTrip[],
  ) {
    this.places = places;
    this.rowsByHome = rowsByHome;
    this.demand = demand;
    const placeAt = (tile: number): TripPlace => ({
      objectId: 0,
      door: makeExternalDoor(places.network, tile),
    });
    this.externalRoutes = externalTrips.map(({ fromTile, toTile, trips }) => ({
      from: placeAt(fromTile),
      to: placeAt(toTile),
      trips,
    }));
  }

  /** 一栋楼和它的门口。 */
  placeAt(slot: number): TripPlace {
    const { index, doors, network } = this.places;
    return { objectId: index.all[slot]?.id ?? 0, door: doors[slot] ?? makeDoor(network, -1) };
  }
}

/** 逐步取出城市数据；中途城里变了，要丢掉重来。 */
export function* prepareTrafficInputs(
  state: CitySimState,
  externalTrips: readonly ExternalTrip[],
  config: BalanceConfig,
): TrafficSteps<TrafficInputs> {
  const places = yield* prepareTrafficPlaces(state, config);
  const rowsByHome = yield* prepareRowsByHome(places, state.jobAssignments);
  const demand = yield* prepareHouseholdDemand(state, places, config);
  return new TrafficInputs(places, rowsByHome, demand, externalTrips);
}
