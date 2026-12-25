/** 前面空着的时候车开多快：直路上最快，路上的弯、路口和环岛里慢下来。 */

import type { StreetVehicle } from './street-types';
import { type TrackPose, wrapAngle } from './track-path';
import { BRAKING, CRUISE_SPEED, MAX_SPIN, MIN_TURNING_SPEED, TURNING_SPEED } from './vehicle-spec';

/** 弯越急开得越慢，车头转得就不会太快；直着过去不减速。 */
function bendSpeedOf(halfLength: number, poseAt: (offset: number) => TrackPose): number {
  const turned = Math.abs(wrapAngle(poseAt(halfLength).angle - poseAt(-halfLength).angle));
  return Math.max(MIN_TURNING_SPEED, (MAX_SPIN * 2 * halfLength) / turned);
}

/** 再开 `distance` 这么远要慢到 `limit`，这时最快开多快。 */
const slowingSpeed = (limit: number, distance: number): number =>
  Math.sqrt(limit ** 2 + 2 * BRAKING * Math.max(0, distance));

/** 到路上的弯之前就慢下来，车尾出了弯再加速。 */
function speedOnRoad({ lane: { bends }, at, halfLength }: StreetVehicle): number {
  const limits = bends
    .filter(([, end]) => at - halfLength <= end)
    .map(([start]) => slowingSpeed(TURNING_SPEED, start - at - halfLength));
  return Math.min(Number.POSITIVE_INFINITY, ...limits);
}

/** 过路口时最快开多快；转弯的车到停车线时已经慢下来，车头出了路口再加速。 */
function speedOnMovement({ phase, movement, lane, at, halfLength }: StreetVehicle): number {
  if (!movement || phase === 'clearing') return Number.POSITIVE_INFINITY;
  if (movement.turn === 'straight' && !movement.ring) return Number.POSITIVE_INFINITY;
  const toLine = phase === 'entering' ? lane.path.length - at - halfLength : 0;
  return slowingSpeed(TURNING_SPEED, toLine);
}

/** `poseAt` 取车要走的线上离车身中心多远处的一点。 */
export function targetSpeed(vehicle: StreetVehicle, poseAt: (offset: number) => TrackPose): number {
  const { kind, phase, halfLength } = vehicle;
  const onRoad = phase === 'crossing' ? Number.POSITIVE_INFINITY : speedOnRoad(vehicle);
  return Math.min(
    CRUISE_SPEED[kind],
    onRoad,
    speedOnMovement(vehicle),
    bendSpeedOf(halfLength, poseAt),
  );
}
