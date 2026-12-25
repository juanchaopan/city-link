/** 四车道的弯道一次只过一条车道的车：弯里两条车道挨得太近，并排转会碰上。 */

import type { StreetLane, StreetVehicle } from './street-types';

/** 弯两头各多留这么长，车身摆正了才算出弯。 */
const BEND_MARGIN = 1.5;

/** 旁边车道上有没有车占着第 `index` 个弯。 */
function isTakenByNeighbor(lane: StreetLane, index: number): boolean {
  return lane.run.lanes.some((other) => {
    const bend = other === lane ? undefined : other.bends[index];
    if (!bend) return false;
    return other.vehicles.some(
      ({ at, halfLength }) =>
        at + halfLength > bend[0] - BEND_MARGIN && at - halfLength < bend[1] + BEND_MARGIN,
    );
  });
}

/** 离前面被占着的弯还有多远；没有时是无穷远。每辆车每一步都要算，所以不建数组。 */
export function gapBeforeTakenBend({ lane, at, halfLength }: StreetVehicle): number {
  let nearest = Number.POSITIVE_INFINITY;
  if (lane.run.lanes.length < 2) return nearest;
  const front = at + halfLength;
  let index = 0;
  for (const [start] of lane.bends) {
    const gap = start - BEND_MARGIN - front;
    if (gap >= 0 && gap < nearest && isTakenByNeighbor(lane, index)) nearest = gap;
    index += 1;
  }
  return nearest;
}

/** 车放在 `at` 处会不会压到弯；新出现的车都避开。 */
export function touchesBend({ run, bends }: StreetLane, at: number, halfLength: number): boolean {
  if (run.lanes.length < 2) return false;
  return bends.some(
    ([start, end]) => at + halfLength > start - BEND_MARGIN && at - halfLength < end + BEND_MARGIN,
  );
}
