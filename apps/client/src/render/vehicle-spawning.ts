/** 该有多少辆车，新的车出现在哪里。 */

import { touchesBend } from './bend-sharing';
import type { WorldBounds } from './map-camera';
import { pickLaneFor } from './street-crossing';
import type { StreetLane, StreetRun, StreetVehicle } from './street-types';
import { sampleTrack } from './track-path';
import { isInBounds } from './traffic-paths';
import { isUsableLane, measureRoom, positionOnMovement } from './vehicle-motion';
import { pickNextRun, pickWeighted, type Random } from './vehicle-routes';
import { MIN_GAP, VEHICLE_LENGTH, type VehicleKind } from './vehicle-spec';

/** 全城同时最多画多少辆。 */
export const MAX_VEHICLES = 100;
/** 装满的车道上平均隔多远一辆（世界像素）。 */
const FULL_LANE_SPACING = 40;
/** 新出现的车前后至少空出多远。 */
const SPAWN_CLEARANCE = 10;
const PAINT_COUNT = 0x1_0000;

/** 视野里该有多少辆车：每条路按长度、车道数和负荷占容量的比例算，合计不超过上限。 */
export function countVehiclesForRuns(runs: readonly StreetRun[]): number {
  const wanted = runs.reduce((sum, { size, lanes, traffic: { load, capacity } }) => {
    const fullness = capacity > 0 ? Math.min(1, load / capacity) : 0;
    return sum + ((size * lanes.length) / FULL_LANE_SPACING) * fullness;
  }, 0);
  return Math.min(MAX_VEHICLES, Math.ceil(wanted));
}

/** 车道上 `at` 处前后空不空：前后的车、要开进来的车和还没开出去的车都让开。 */
function hasSpawnRoom(lane: StreetLane, at: number, halfLength: number): boolean {
  const { path, inbound, vehicles, run } = lane;
  if (at + halfLength > path.length || measureRoom(lane) < 2 * halfLength) return false;
  const reserved = inbound.reduce((sum, car) => sum + 2 * car.halfLength + MIN_GAP, 0);
  if (at - halfLength < (reserved > 0 ? reserved + SPAWN_CLEARANCE : 0)) return false;
  if (touchesBend(lane, at, halfLength)) return false;
  const isClearOf = (other: StreetVehicle, otherAt: number): boolean =>
    Math.abs(otherAt - at) >= other.halfLength + halfLength + SPAWN_CLEARANCE;
  const isExitClear = (run.end?.inside ?? []).every((other) => {
    const { movement, phase } = other;
    if (movement?.from !== lane || phase === 'entering') return true;
    return isClearOf(other, path.length + positionOnMovement(other, movement));
  });
  return isExitClear && vehicles.every((other) => isClearOf(other, other.at));
}

/** 在一条看得见的路上随机放一辆车；挑中的位置放不下时返回 null。 */
export function spawnVehicle(
  visibleRuns: readonly StreetRun[],
  bounds: WorldBounds,
  random: Random,
): StreetVehicle | null {
  const run = pickWeighted(visibleRuns, ({ traffic, size }) => traffic.load * size, random);
  if (!run) return null;
  const { busTrips, load } = run.traffic;
  const kind: VehicleKind = random() * (busTrips + load) < busTrips ? 'bus' : 'car';
  const paint = Math.floor(random() * PAINT_COUNT);
  const halfLength = VEHICLE_LENGTH[kind] / 2;
  const nextRun = pickNextRun(run, halfLength, random);
  const runAfter = pickNextRun(nextRun, halfLength, random);
  const lane = pickLaneFor(run, nextRun);
  const at = random() * (lane?.path.length ?? 0);
  if (!lane || !isUsableLane(lane, halfLength) || !hasSpawnRoom(lane, at, halfLength)) return null;
  if (!isInBounds(bounds, sampleTrack(lane.path, at))) return null;
  const vehicle: StreetVehicle = {
    kind,
    paint,
    halfLength,
    phase: 'road',
    lane,
    at,
    speed: 0,
    movement: null,
    isCommitted: true,
    nextRun,
    runAfter,
    waitedMs: 0,
    blockedMs: 0,
    ageMs: 0,
    vanishMs: null,
  };
  const behind = lane.vehicles.findIndex((other) => other.at < at);
  lane.vehicles.splice(behind < 0 ? lane.vehicles.length : behind, 0, vehicle);
  return vehicle;
}
