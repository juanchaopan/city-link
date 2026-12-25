/** 车往哪条路开：按负荷随机选出口，提前选好两个路口，进路口时就能对准要用的车道。 */

import { pickLaneFor } from './street-crossing';
import type { StreetLane, StreetRun, StreetVehicle } from './street-types';
import { isUsableLane, measureRoom } from './vehicle-motion';

export type Random = () => number;

/** 按权重随机挑一个；权重都是 0 时没有。 */
export function pickWeighted<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  random: Random,
): T | null {
  const total = items.reduce((sum, item) => sum + weightOf(item), 0);
  if (total <= 0) return null;
  let rest = random() * total;
  return items.find((item) => (rest -= weightOf(item)) < 0) ?? null;
}

/** 从一条路的尽头能开去、开得进、有车流的路。 */
function listNextRuns(run: StreetRun, halfLength: number): StreetRun[] {
  const exits = run.end?.exitsOf(run) ?? [];
  return exits
    .map((exit) => exit.run)
    .filter(({ traffic, lanes: [lane] }) => {
      return traffic.load > 0 && lane !== undefined && isUsableLane(lane, halfLength);
    });
}

const loadOf = ({ traffic }: StreetRun): number => traffic.load;

/** 随机选下一条路；没有路可走时为 null。 */
export function pickNextRun(
  run: StreetRun | null,
  halfLength: number,
  random: Random,
): StreetRun | null {
  return run && pickWeighted(listNextRuns(run, halfLength), loadOf, random);
}

/** 从 `lane` 不变道就能开去的路；左转车道只能左转。 */
function listRunsFromLane(lane: StreetLane, halfLength: number): StreetRun[] {
  return listNextRuns(lane.run, halfLength).filter((run) => pickLaneFor(lane.run, run) === lane);
}

/** 路网换了以后核对选好的路：还能走就不变，不能走就重新选。 */
export function refreshRoute(
  vehicle: StreetVehicle,
  runsByKey: ReadonlyMap<string, StreetRun>,
  random: Random,
): void {
  const { lane, movement, halfLength } = vehicle;
  const chooseFrom = (from: StreetLane, chosen: StreetRun | null): StreetRun | null => {
    const options = listRunsFromLane(from, halfLength);
    const kept = options.find((run) => run === (chosen && runsByKey.get(chosen.key)));
    return kept ?? pickWeighted(options, loadOf, random);
  };
  if (movement) {
    vehicle.nextRun = movement.to.run;
    vehicle.runAfter = chooseFrom(movement.to, vehicle.runAfter);
    return;
  }
  vehicle.nextRun = chooseFrom(lane, vehicle.nextRun);
  vehicle.runAfter = pickNextRun(vehicle.nextRun, halfLength, random);
}

/** 出口一直放不下时换一个放得下的；都放不下就接着等。 */
export function avoidBlockedExit(vehicle: StreetVehicle, random: Random): void {
  const { lane, nextRun, halfLength } = vehicle;
  const options = listRunsFromLane(lane, halfLength).filter(
    (run) => run !== nextRun && run.lanes.every((other) => measureRoom(other) >= 2 * halfLength),
  );
  const chosen = pickWeighted(options, loadOf, random);
  if (!chosen) return;
  vehicle.nextRun = chosen;
  vehicle.runAfter = pickNextRun(chosen, halfLength, random);
}
