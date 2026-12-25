/** 车怎么往前开：跟着前车、停在停车线后面，以及从路上开进路口再开出来。 */

import { gapBeforeTakenBend } from './bend-sharing';
import { ringGapBehind, type RingProgress } from './ring-following';
import type { StreetLane, StreetMovement, StreetVehicle } from './street-types';
import {
  createPose,
  type PoseBuffer,
  sampleTrackInto,
  type TrackPose,
  wrapAngle,
} from './track-path';
import { axleOffsetOf, placeOnAxles } from './vehicle-body';
import {
  ACCELERATION,
  CLEAR_MARGIN,
  HEADWAY,
  LANE_ALLOWANCE,
  MIN_GAP,
  STOP_LINE_GAP,
} from './vehicle-spec';
import { targetSpeed } from './vehicle-speed';

/** 一辆车前后各取一点时反复填写的两份，只在一次计算里有效。 */
const frontPoint = createPose();
const rearPoint = createPose();

export function removeFrom<T>(list: T[], item: T): void {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
}

/** 车道放不放得下一辆车。 */
export function isUsableLane({ path, slot }: StreetLane, halfLength: number): boolean {
  return path.length >= 2 * halfLength + STOP_LINE_GAP[slot] + LANE_ALLOWANCE;
}

/** 车道上的车和要开过来的车都停下来排紧以后，还剩多长。 */
export function measureRoom({ path, slot, vehicles, inbound }: StreetLane): number {
  let room = path.length - STOP_LINE_GAP[slot];
  for (const { halfLength } of vehicles) room -= 2 * halfLength + MIN_GAP;
  for (const { halfLength } of inbound) room -= 2 * halfLength + MIN_GAP;
  return room;
}

/** 车身中心沿走法开到哪里；还没到停车线时是负数，出了路口接着往后数。 */
export function positionOnMovement(vehicle: StreetVehicle, movement: StreetMovement): number {
  if (vehicle.phase === 'crossing') return vehicle.at;
  if (vehicle.phase === 'clearing') return movement.path.length + vehicle.at;
  return vehicle.at - movement.from.path.length;
}

/** 走法上的一点；两头接着来的车道和去的车道。 */
function sampleRoute({ from, path, to }: StreetMovement, at: number, out: PoseBuffer): void {
  if (at < 0) sampleTrackInto(from.path, from.path.length + at, out);
  else if (at > path.length) sampleTrackInto(to.path, at - path.length, out);
  else sampleTrackInto(path, at, out);
}

/** 车要走的线上离车身中心 `offset` 远的一点。 */
function sampleAhead(vehicle: StreetVehicle, offset: number, out: PoseBuffer): void {
  const { movement, lane, at } = vehicle;
  if (movement) sampleRoute(movement, positionOnMovement(vehicle, movement) + offset, out);
  else sampleTrackInto(lane.path, at + offset, out);
}

/** 把车身的位置和朝向填进 `out`。 */
export function placeVehicle(vehicle: StreetVehicle, out: PoseBuffer): void {
  const axle = axleOffsetOf(vehicle.halfLength);
  sampleAhead(vehicle, axle, frontPoint);
  sampleAhead(vehicle, -axle, rearPoint);
  placeOnAxles(frontPoint, rearPoint, out);
}

/** 车身的位置和朝向，每次返回新的一份，可以留着。 */
export function poseOfVehicle(vehicle: StreetVehicle): TrackPose {
  const pose = createPose();
  placeVehicle(vehicle, pose);
  return pose;
}

/** 车头和车尾所在的两处，线的朝向差多少弧度。 */
function measureBend(vehicle: StreetVehicle): number {
  sampleAhead(vehicle, vehicle.halfLength, frontPoint);
  sampleAhead(vehicle, -vehicle.halfLength, rearPoint);
  return Math.abs(wrapAngle(frontPoint.angle - rearPoint.angle));
}

/** 环岛里的一辆车开到了哪里；别的路口没有。 */
export function ringProgressOf(
  vehicle: StreetVehicle,
  movement: StreetMovement,
): RingProgress | null {
  const { ring } = movement;
  if (!ring) return null;
  return {
    span: ring,
    at: positionOnMovement(vehicle, movement),
    halfLength: vehicle.halfLength,
  };
}

/** 从同一条车道出来的前车还挡不挡路；开向别处的车让开以后就不挡了。 */
function isStillAhead(vehicle: StreetVehicle, other: StreetVehicle): boolean {
  const own = vehicle.movement;
  const ahead = other.movement;
  if (!own || !ahead || own === ahead) return true;
  const conflict = own.crossing.conflictBetween(own, ahead);
  return conflict ? positionOnMovement(other, ahead) <= conflict.otherEnd : false;
}

/** 前面没有车时最远还能开多远：停车线，和刚开进路口的前车。 */
function gapToLine(vehicle: StreetVehicle): number {
  const { lane, at, halfLength, phase } = vehicle;
  const { length } = lane.path;
  const { end } = lane.run;
  const front = at + halfLength;
  const toStop = length - STOP_LINE_GAP[lane.slot] - front;
  let gap = phase === 'entering' ? Number.POSITIVE_INFINITY : toStop;
  if (!end) return gap;
  for (const other of end.inside) {
    const { movement } = other;
    if (movement?.from !== lane || other.phase === 'entering') continue;
    if (!isStillAhead(vehicle, other)) continue;
    const rear = length + positionOnMovement(other, movement) - other.halfLength;
    gap = Math.min(gap, rear - MIN_GAP - front);
  }
  return gap;
}

/** 在车道上最远还能开多远。 */
function gapOnLane(vehicle: StreetVehicle): number {
  const { lane, at, halfLength } = vehicle;
  const leader = lane.vehicles[lane.vehicles.indexOf(vehicle) - 1];
  const gap = leader
    ? leader.at - leader.halfLength - MIN_GAP - at - halfLength
    : gapToLine(vehicle);
  return Math.min(gap, gapBeforeTakenBend(vehicle));
}

/** 环岛里跟着环道上的前车，出了环道跟着去同一条车道的前车。 */
function gapOnRing(vehicle: StreetVehicle, own: StreetMovement, other: StreetVehicle): number {
  const { movement } = other;
  const progress = ringProgressOf(vehicle, own);
  const ahead = movement && ringProgressOf(other, movement);
  if (!progress || !ahead) return Number.POSITIVE_INFINITY;
  const gap = ringGapBehind(progress, ahead);
  if (own.to !== movement.to) return gap - MIN_GAP;
  const lead = own.path.length - progress.at - (movement.path.length - ahead.at);
  const outGap = lead - vehicle.halfLength - other.halfLength;
  return (lead > 0 ? Math.min(gap, outGap) : gap) - MIN_GAP;
}

/** 路口里另一辆车让这辆车最远还能开多远；会碰上的走法在放行时已经排除，只跟同一条车道出来的。 */
function gapBehind(vehicle: StreetVehicle, own: StreetMovement, other: StreetVehicle): number {
  const { movement } = other;
  if (!movement || other === vehicle) return Number.POSITIVE_INFINITY;
  if (own.ring) return gapOnRing(vehicle, own, other);
  const lead = positionOnMovement(other, movement) - positionOnMovement(vehicle, own);
  const isLeader = own.from === movement.from && lead > 0 && isStillAhead(vehicle, other);
  if (!isLeader) return Number.POSITIVE_INFINITY;
  return lead - vehicle.halfLength - other.halfLength - MIN_GAP;
}

/** 放行以后在路口里最远还能开多远。 */
function gapInCrossing(vehicle: StreetVehicle, movement: StreetMovement): number {
  const front = positionOnMovement(vehicle, movement) + vehicle.halfLength;
  const { crossing, to, path, pocketFront } = movement;
  const last = to.vehicles[to.vehicles.length - 1];
  let gap = Number.POSITIVE_INFINITY;
  if (last) gap = path.length + last.at - last.halfLength - MIN_GAP - front;
  if (!vehicle.isCommitted && pocketFront !== null) gap = Math.min(gap, pocketFront - front);
  for (const other of crossing.inside) {
    gap = Math.min(gap, gapBehind(vehicle, movement, other));
  }
  return gap;
}

function findGap(vehicle: StreetVehicle): number {
  const { phase, movement } = vehicle;
  const onLane = phase === 'crossing' ? Number.POSITIVE_INFINITY : gapOnLane(vehicle);
  const isGranted = movement !== null && phase !== 'clearing';
  return isGranted ? Math.min(onLane, gapInCrossing(vehicle, movement)) : onLane;
}

/** 过了停车线进路口，出了路口上路，车尾也离开后不再占着路口；返回是不是刚完全离开。 */
function advancePhase(vehicle: StreetVehicle): boolean {
  const { movement } = vehicle;
  if (!movement) return false;
  const { crossing, from, to, path } = movement;
  if (vehicle.phase === 'entering' && vehicle.at >= from.path.length) {
    vehicle.at -= from.path.length;
    vehicle.phase = 'crossing';
    vehicle.lane = to;
    removeFrom(from.vehicles, vehicle);
  }
  if (vehicle.phase === 'crossing' && vehicle.at >= path.length) {
    vehicle.at -= path.length;
    vehicle.phase = 'clearing';
    removeFrom(to.inbound, vehicle);
    to.vehicles.push(vehicle);
  }
  if (vehicle.phase !== 'clearing' || vehicle.at < vehicle.halfLength + CLEAR_MARGIN) return false;
  removeFrom(crossing.inside, vehicle);
  vehicle.phase = 'road';
  vehicle.movement = null;
  return true;
}

/** 往前开一小步；返回是不是刚完全离开一个路口。 */
export function moveVehicle(vehicle: StreetVehicle, deltaMs: number): boolean {
  const seconds = deltaMs / 1_000;
  const gap = Math.max(0, findGap(vehicle));
  const target = targetSpeed(vehicle, measureBend(vehicle));
  const wanted = Math.min(vehicle.speed + ACCELERATION * seconds, target);
  vehicle.speed = Math.min(wanted, gap / HEADWAY);
  vehicle.at += vehicle.speed * seconds;
  return advancePhase(vehicle);
}

/** 从现在的速度加速，开这么远要多久（毫秒）。 */
export function estimateTravelMs(speed: number, distance: number): number {
  const reached = Math.sqrt(speed ** 2 + 2 * ACCELERATION * distance);
  return ((reached - speed) / ACCELERATION) * 1_000;
}

/** 把车从所在的车道和路口上拿掉。 */
export function detachVehicle(vehicle: StreetVehicle): void {
  const { lane, movement } = vehicle;
  removeFrom(lane.vehicles, vehicle);
  if (!movement) return;
  removeFrom(movement.to.inbound, vehicle);
  removeFrom(movement.crossing.inside, vehicle);
}
