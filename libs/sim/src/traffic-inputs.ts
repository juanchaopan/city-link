/** 交通分配要用到的城市数据，取一次用很久，城里有变化后重新取。 */

import type { BalanceConfig } from './config/types';
import type { CitySimState } from './sim-state';
import { RowsByHome } from './traffic-commuters';
import { HouseholdDemand } from './traffic-demand';
import type { TripPlace } from './traffic-demand';
import { getTrafficPlaces, makeDoor } from './traffic-places';
import type { TrafficPlaces } from './traffic-places';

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
    getTrafficPlaces(state, config),
    state.jobAssignments,
    state.jobAssignmentsVersion,
    state.buildingStatusVersion,
    state.facilitiesVersion,
    state.transitLinesVersion,
  ];
}

/** 某一时刻全城的门口、上班的人和住户的出行。 */
export class TrafficInputs {
  readonly places: TrafficPlaces;
  readonly rowsByHome: RowsByHome;
  readonly demand: HouseholdDemand;
  readonly externalRoutes: readonly ExternalRoute[];
  private readonly state: CitySimState;
  private readonly config: BalanceConfig;
  private readonly versions: readonly unknown[];

  constructor(state: CitySimState, externalTrips: readonly ExternalTrip[], config: BalanceConfig) {
    this.state = state;
    this.config = config;
    this.versions = readVersions(state, config);
    this.places = getTrafficPlaces(state, config);
    this.rowsByHome = new RowsByHome(this.places, state.jobAssignments);
    this.demand = new HouseholdDemand(state, this.places, config);
    const placeAt = (tile: number): TripPlace => ({
      objectId: 0,
      door: makeDoor(this.places.network, tile),
    });
    this.externalRoutes = externalTrips.map(({ fromTile, toTile, trips }) => ({
      from: placeAt(fromTile),
      to: placeAt(toTile),
      trips,
    }));
  }

  /** 城里有没有变化。 */
  isStale(): boolean {
    return readVersions(this.state, this.config).some((value, i) => value !== this.versions[i]);
  }

  /** 一栋楼和它的门口。 */
  placeAt(slot: number): TripPlace {
    const { index, doors, network } = this.places;
    return { objectId: index.all[slot]?.id ?? 0, door: doors[slot] ?? makeDoor(network, -1) };
  }
}
