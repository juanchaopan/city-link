/** 修路、拆路和换路口以后，把车挪到新的路网上：脚下的路没变的接着开，变了的留不下。 */

import type { WorldPoint } from './map-camera';
import type {
  StreetLane,
  StreetMovement,
  StreetNetwork,
  StreetRun,
  StreetVehicle,
} from './street-types';
import { sampleTrack, type TrackPath, type TrackPose, wrapAngle } from './track-path';
import { detachVehicle, poseOfVehicle } from './vehicle-motion';
import { MIN_GAP } from './vehicle-spec';

/** 车挪过去以后偏离原来的位置和朝向不超过这么多，看不出跳动。 */
const MAX_SHIFT = 0.75;
const MAX_TURN = 0.2;
const EPSILON = 1e-3;

function isSamePoint(a: WorldPoint, b: WorldPoint | undefined): boolean {
  return b !== undefined && Math.hypot(a.x - b.x, a.y - b.y) < EPSILON;
}

function isSamePath(a: TrackPath, b: TrackPath): boolean {
  if (a === b) return true;
  return (
    a.points.length === b.points.length &&
    a.points.every((point, i) => isSamePoint(point, b.points[i]))
  );
}

function findSameLane(network: StreetNetwork, { run, slot, path }: StreetLane): StreetLane | null {
  const lane = network.runsByKey.get(run.key)?.lanes.find((other) => other.slot === slot);
  return lane && isSamePath(lane.path, path) ? lane : null;
}

function findSameMovement(network: StreetNetwork, movement: StreetMovement): StreetMovement | null {
  const from = findSameLane(network, movement.from);
  const to = findSameLane(network, movement.to);
  const crossing = network.crossings.get(movement.crossing.key);
  if (!from || !to || !crossing || from.run.end !== crossing) return null;
  if (!crossing.exitsOf(from.run).some(({ run }) => run === to.run)) return null;
  const same = crossing.movementBetween(from, to);
  return isSamePath(same.path, movement.path) ? same : null;
}

/** 离车道起点多远处最靠近 `point`。 */
function projectOnto({ points, distances }: TrackPath, point: WorldPoint): number {
  let nearest = Number.POSITIVE_INFINITY;
  let found = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1] ?? point;
    const b = points[i] ?? a;
    const start = distances[i - 1] ?? 0;
    const span = (distances[i] ?? start) - start;
    const along = ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / span;
    const inside = Math.min(span, Math.max(0, along));
    const x = a.x + ((b.x - a.x) * inside) / span;
    const y = a.y + ((b.y - a.y) * inside) / span;
    const distance = Math.hypot(point.x - x, point.y - y);
    if (distance >= nearest) continue;
    nearest = distance;
    found = start + inside;
  }
  return found;
}

function isNearPose(a: TrackPose, b: TrackPose): boolean {
  const shift = Math.hypot(a.x - b.x, a.y - b.y);
  return shift < MAX_SHIFT && Math.abs(wrapAngle(a.angle - b.angle)) < MAX_TURN;
}

/** 路在中间断开或接长以后，找出车脚下的新车道。 */
function findLaneBelow(
  network: StreetNetwork,
  { nodeKeys }: StreetRun,
  pose: TrackPose,
  halfLength: number,
): { readonly lane: StreetLane; readonly at: number } | null {
  const runs = new Set<StreetRun>();
  nodeKeys.slice(1).forEach((to, i) => {
    const run = network.findRunAt(nodeKeys[i] ?? to, to);
    if (run) runs.add(run);
  });
  for (const lane of [...runs].flatMap(({ lanes }) => lanes)) {
    const at = projectOnto(lane.path, pose);
    const isInside = at >= halfLength && at + halfLength <= lane.path.length;
    if (isInside && isNearPose(sampleTrack(lane.path, at), pose)) return { lane, at };
  }
  return null;
}

/** 路口里的车和车尾还在路口里的车，走法一点没变才留得下。 */
function moveInCrossing(
  network: StreetNetwork,
  vehicle: StreetVehicle,
  movement: StreetMovement,
): boolean {
  const same = findSameMovement(network, movement);
  if (!same) return false;
  vehicle.movement = same;
  vehicle.lane = vehicle.phase === 'entering' ? same.from : same.to;
  if (vehicle.phase !== 'crossing') vehicle.lane.vehicles.push(vehicle);
  if (vehicle.phase !== 'clearing') same.to.inbound.push(vehicle);
  same.crossing.inside.push(vehicle);
  return true;
}

function moveOnRoad(network: StreetNetwork, vehicle: StreetVehicle, pose: TrackPose): boolean {
  const { lane, halfLength, at } = vehicle;
  const same = findSameLane(network, lane);
  const place = same ? { lane: same, at } : findLaneBelow(network, lane.run, pose, halfLength);
  if (!place) return false;
  vehicle.lane = place.lane;
  vehicle.at = place.at;
  place.lane.vehicles.push(vehicle);
  return true;
}

/** 前后挨得太近时，后面的一辆留不下。 */
function dropCrowded(lanes: Iterable<StreetLane>): Set<StreetVehicle> {
  const crowded = new Set<StreetVehicle>();
  for (const { vehicles } of lanes) {
    vehicles.sort((a, b) => b.at - a.at);
    vehicles.forEach((vehicle, i) => {
      const ahead = vehicles[i - 1];
      if (!ahead) return;
      const gap = ahead.at - vehicle.at - ahead.halfLength - vehicle.halfLength;
      if (gap < MIN_GAP / 2) crowded.add(vehicle);
    });
  }
  for (const vehicle of crowded) detachVehicle(vehicle);
  return crowded;
}

/** 留不下的车，和它原来的位置。 */
export interface LostVehicle {
  readonly vehicle: StreetVehicle;
  readonly pose: TrackPose;
  /** 原来在哪个路口里；在路上时没有。 */
  readonly crossingKey: string | undefined;
}

/**
 * 把车都挪到新路网上，返回留不下的车；它们不再占任何车道和路口。
 *
 * 新旧两份路网共用没变的路和路口，所以先把车全部拿下来，再一辆辆放回去。
 */
export function migrateVehicles(
  vehicles: readonly StreetVehicle[],
  network: StreetNetwork,
): LostVehicle[] {
  for (const vehicle of vehicles) detachVehicle(vehicle);
  const moved = vehicles.map((vehicle) => {
    const { movement } = vehicle;
    const pose = poseOfVehicle(vehicle);
    const isPlaced = movement
      ? moveInCrossing(network, vehicle, movement)
      : moveOnRoad(network, vehicle, pose);
    return { vehicle, pose, isPlaced, crossingKey: movement?.crossing.key };
  });
  const lanes = moved.flatMap(({ vehicle, isPlaced }) => (isPlaced ? [vehicle.lane] : []));
  const crowded = dropCrowded(new Set(lanes));
  return moved.filter(({ vehicle, isPlaced }) => !isPlaced || crowded.has(vehicle));
}

/** 换了样子的路口，和有车留不下的路口，等淡出的车看不见了再放行。 */
export function holdChangedCrossings(
  previous: StreetNetwork,
  next: StreetNetwork,
  { lost, untilMs }: { readonly lost: readonly LostVehicle[]; readonly untilMs: number },
): void {
  const emptied = new Set(lost.flatMap(({ crossingKey }) => crossingKey ?? []));
  for (const key of new Set([...next.changedCrossingKeys, ...emptied])) {
    const before = previous.crossings.get(key);
    // 没有车要等，也没有放行的时刻要接过来
    if (!before && lost.length === 0) continue;
    const crossing = next.crossings.get(key);
    if (!crossing) continue;
    const isSame = before?.signature === crossing.signature && !emptied.has(key);
    if (isSame) crossing.opensAtMs = before.opensAtMs;
    else if (lost.length > 0) crossing.opensAtMs = untilMs;
  }
}
