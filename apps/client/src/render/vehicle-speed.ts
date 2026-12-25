/** 前面空着的时候车开多快：直路上最快，路上的弯、路口和环岛里慢下来。 */

import type { StreetVehicle } from './street-types';
import { BRAKING, CRUISE_SPEED, MAX_SPIN, MIN_TURNING_SPEED, TURNING_SPEED } from './vehicle-spec';

/** 弯越急开得越慢，车头转得就不会太快；直着过去不减速。 */
function bendSpeedOf(halfLength: number, turned: number): number {
  return Math.max(MIN_TURNING_SPEED, (MAX_SPIN * 2 * halfLength) / turned);
}

/** 再开 `distance` 这么远要慢到 `limit`，这时最快开多快。 */
const slowingSpeed = (limit: number, distance: number): number =>
  Math.sqrt(limit ** 2 + 2 * BRAKING * Math.max(0, distance));

/** 到路上的弯之前就慢下来，车尾出了弯再加速。每辆车每一步都要算，所以不建数组。 */
function speedOnRoad({ lane: { bends }, at, halfLength }: StreetVehicle): number {
  let speed = Number.POSITIVE_INFINITY;
  for (const [start, end] of bends) {
    if (at - halfLength > end) continue;
    speed = Math.min(speed, slowingSpeed(TURNING_SPEED, start - at - halfLength));
  }
  return speed;
}

/** 过路口时最快开多快；转弯的车到停车线时已经慢下来，车头出了路口再加速。 */
function speedOnMovement({ phase, movement, lane, at, halfLength }: StreetVehicle): number {
  if (!movement || phase === 'clearing') return Number.POSITIVE_INFINITY;
  if (movement.turn === 'straight' && !movement.ring) return Number.POSITIVE_INFINITY;
  const toLine = phase === 'entering' ? lane.path.length - at - halfLength : 0;
  return slowingSpeed(TURNING_SPEED, toLine);
}

/** `turned` 是车头和车尾所在的两处，线的朝向差多少弧度。 */
export function targetSpeed(vehicle: StreetVehicle, turned: number): number {
  const { kind, phase, halfLength } = vehicle;
  const onRoad = phase === 'crossing' ? Number.POSITIVE_INFINITY : speedOnRoad(vehicle);
  return Math.min(
    CRUISE_SPEED[kind],
    onRoad,
    speedOnMovement(vehicle),
    bendSpeedOf(halfLength, turned),
  );
}
