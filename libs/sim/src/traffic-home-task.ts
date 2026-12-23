/** 从门口到门口的车流：每次做一栋住宅，同一段路上的住处和公司也会给这段路加上车次。 */

import { lookupBuildingDenseSlot } from './sim-helpers';
import type { DirectTrip } from './traffic-day-context';
import { placeRoutes } from './traffic-loads';
import type { RouteTrips } from './traffic-loads';
import type { TrafficDoor } from './traffic-places';
import type { RoadRoute } from './traffic-search';
import type { TrafficDayProgress } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import type { TrafficFrame, TrafficWorkspace } from './traffic-workspace';

/** 一批门口到门口的车和找到的路，还没有写进当天的进度。 */
interface RoutedBatch {
  readonly routes: readonly RouteTrips[];
  readonly routedTrips: number;
  readonly unroutedTrips: number;
}

/** 去一个门口的车次，去程和回程分开。 */
interface DoorTarget {
  readonly door: TrafficDoor;
  readonly along: number;
  readonly against: number;
}

function makeBatch(
  targets: readonly DoorTarget[],
  found: readonly (RoadRoute | undefined)[],
): RoutedBatch {
  let routedTrips = 0;
  let unroutedTrips = 0;
  const routes = targets.map(({ along, against }, i) => {
    const arcCodes = found[i]?.arcCodes ?? [];
    if (arcCodes.length > 0) routedTrips += along + against;
    else unroutedTrips += along + against;
    return { arcCodes, along, against };
  });
  return { routes, routedTrips, unroutedTrips };
}

function placeBatch(day: TrafficDayProgress, batch: RoutedBatch): void {
  placeRoutes(day.placed, batch.routes);
  day.routedTrips += batch.routedTrips;
  day.unroutedTrips += batch.unroutedTrips;
}

interface HomeResult {
  readonly trips: readonly DirectTrip[];
  readonly found: readonly (RoadRoute | undefined)[];
}

function* routeHome({ context, router }: TrafficFrame, homeId: number): TrafficSteps<HomeResult> {
  const { inputs } = context;
  const slot = lookupBuildingDenseSlot(inputs.places.index, homeId);
  const { door: home } = inputs.placeAt(slot);
  const trips = home.tile < 0 ? [] : context.listDirectTrips(slot);
  if (trips.length === 0) return { trips, found: [] };
  const doors = trips.map(({ door }) => door);
  return { trips, found: yield* router.findRoutes(home, doors) };
}

/** 做一栋住宅，全部算完才写状态。 */
export function* assignHome(workspace: TrafficWorkspace, homeId: number): TrafficSteps {
  const { day } = workspace;
  const { trips, found } = yield* workspace.compute((frame) => routeHome(frame, homeId));
  const targets = trips.map(({ door, roundTrips }) => ({
    door,
    along: roundTrips,
    against: roundTrips,
  }));
  placeBatch(day, makeBatch(targets, found));
  trips.forEach(({ objectId, isCommute }, i) => {
    const route = found[i];
    if (!route || !isCommute) return;
    const { time, tiles } = route;
    day.directCommutes.push({ residentialId: homeId, employerId: objectId, time, tiles });
  });
  day.localResidentialId = homeId;
}

/** 这个小时从门口到门口找路的外来车；起点按格的编号分到一天的各个小时。 */
export function* routeExternalTrips(
  { context, router }: TrafficFrame,
  localHour: number,
  hoursPerDay: number,
): TrafficSteps<RoutedBatch[]> {
  const departures = context
    .listExternalDepartures()
    .filter(({ from }) => from.tile % hoursPerDay === localHour);
  const batches: RoutedBatch[] = [];
  for (const { from, targets } of departures) {
    const search = yield* router.searchFromTile(from.tile);
    const found: (RoadRoute | undefined)[] = [];
    yield* forEachInSteps(targets.length, (i) => {
      found.push(search.routeTo(targets[i]?.door.tile ?? 0));
    });
    const oneWay = targets.map(({ door, trips }) => ({ door, along: trips, against: 0 }));
    batches.push(makeBatch(oneWay, found));
    yield;
  }
  return batches;
}

/** 放上这个小时的外来车。 */
export function placeExternalTrips(day: TrafficDayProgress, batches: readonly RoutedBatch[]): void {
  for (const batch of batches) placeBatch(day, batch);
}
