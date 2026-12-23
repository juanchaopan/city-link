/** 从门口到门口的车流：每次做一栋住宅，同一段路上的住处和公司也会给这段路加上车次。 */

import { lookupBuildingDenseSlot } from './sim-helpers';
import type { DayContext, DirectTrip } from './traffic-day-context';
import { addArcLoad } from './traffic-loads';
import type { TrafficDoor } from './traffic-places';
import type { TrafficSearch } from './traffic-search';
import type { TrafficDayProgress } from './traffic-state';
import type { TrafficSteps, TrafficWorkspace } from './traffic-workspace';

function findHomeDoor({ inputs }: DayContext, homeId: number): TrafficDoor {
  return inputs.placeAt(lookupBuildingDenseSlot(inputs.places.index, homeId)).door;
}

/** 把一栋住宅的出行按给定的几次找路结果放上去，先用排在前面的。 */
function placeTrips(
  day: TrafficDayProgress,
  homeId: number,
  trips: readonly DirectTrip[],
  searches: readonly TrafficSearch[],
): void {
  for (const { objectId, door, roundTrips, isCommute } of trips) {
    const search = searches.find((candidate) => candidate.approach(door.tile));
    const route = search?.routeTo(door.tile);
    if (!route) {
      day.unroutedTrips += roundTrips * 2;
      continue;
    }
    for (const arcCode of route.arcCodes) {
      addArcLoad(day.placed, arcCode, roundTrips);
      addArcLoad(day.placed, arcCode ^ 1, roundTrips);
    }
    day.routedTrips += roundTrips * 2;
    if (!isCommute) continue;
    const { time, tiles } = route;
    day.directCommutes.push({ residentialId: homeId, employerId: objectId, time, tiles });
  }
}

/**
 * 做一栋住宅：先只在本区里找路，到不了的再到全城找；全部算完才写状态。
 *
 * 这栋住宅没有要从门口找路的出行时返回 false。
 */
export function* assignHome(workspace: TrafficWorkspace, homeId: number): TrafficSteps<boolean> {
  const { day } = workspace;
  const locateHome = (context: DayContext): TrafficDoor => findHomeDoor(context, homeId);
  const listTrips = (): readonly DirectTrip[] => {
    const context = workspace.getContext();
    return context.listDirectTrips(lookupBuildingDenseSlot(context.inputs.places.index, homeId));
  };
  const home = locateHome(workspace.getContext());
  const trips = home.tile < 0 ? [] : listTrips();
  if (trips.length === 0) return false;
  const nearby = workspace.searchZone(home);
  if (trips.every(({ door }) => nearby.approach(door.tile))) {
    placeTrips(day, homeId, trips, [nearby]);
    return true;
  }
  const citywide = yield* workspace.searchCityFrom(locateHome);
  if (!citywide) return false;
  // 找全城的路可能隔了很久，本区的路和出行都按这时的城市重新取
  const latest = locateHome(workspace.getContext());
  placeTrips(day, homeId, listTrips(), [workspace.searchZone(latest), citywide]);
  return true;
}
