/** 车穿过路口的走线：普通路口一条曲线，合并的大路口沿中间的连接段走，环岛沿环道逆时针绕。 */

import type { WorldPoint } from './map-camera';
import { offsetPoint } from './plane-geometry';
import { pointAlong } from './road-center-line';
import type { RoadLeg, RoadNetwork, RoadNode } from './road-network';
import { ROAD_SECTION } from './road-spec';
import { surfaceToWorld } from './road-surface-draw';
import { traceRingArc } from './roundabout-geometry';
import type { LaneSlot, RingSpan, StreetLane, Turn } from './street-types';
import {
  createTrackPath,
  sampleTrack,
  tracePoseCurve,
  type TrackPath,
  type TrackPose,
  wrapAngle,
} from './track-path';

/** 方向变化不到这么多算直行。 */
const STRAIGHT_LIMIT = (Math.PI * 2) / 9;
const DIRECTION_COUNT = 8;
const HALF_TURN = DIRECTION_COUNT / 2;
const FULL_TURN = Math.PI * 2;
/** 车在进路的方向转过这么大的角的地方并进环道，出去时对称。 */
const RING_JOIN_ANGLE = 0.35;
/** 量走向时沿路取这么短的一截。 */
const HEADING_STEP = 0.02;

/** 从 `entry` 开进路口、从 `exit` 开出去是往哪边转；两条腿都从路口往外指。 */
export function turnBetweenLegs(entry: RoadLeg, exit: RoadLeg): Turn {
  const steps = (exit.direction - entry.direction + HALF_TURN + DIRECTION_COUNT) % DIRECTION_COUNT;
  if (steps === 0) return 'straight';
  return steps < HALF_TURN ? 'right' : 'left';
}

/** 按画面上的走向判断往哪边转；高速和匝道没有八方向的编号。 */
export function turnBetweenLanes(from: StreetLane, to: StreetLane): Turn {
  const change = wrapAngle(startPoseOf(to).angle - endPoseOf(from).angle);
  if (Math.abs(change) < STRAIGHT_LIMIT) return 'straight';
  return change > 0 ? 'right' : 'left';
}

function endPoseOf({ path }: StreetLane): TrackPose {
  return sampleTrack(path, path.length);
}

function startPoseOf({ path }: StreetLane): TrackPose {
  return sampleTrack(path, 0);
}

/** 依次经过几个位置和朝向的走线。 */
function createCurveThrough(poses: readonly [TrackPose, ...TrackPose[]]): TrackPath {
  const [first] = poses;
  const last = poses[poses.length - 1] ?? first;
  const points = poses.slice(1).flatMap((pose, i) => tracePoseCurve(poses[i] ?? first, pose));
  return createTrackPath(points, { start: first.angle, end: last.angle });
}

/** 两个点之间依次经过的连接段；同一个点时是空的，走不通时是 null。 */
export function findInnerRoute(
  { innerLegs }: RoadNetwork,
  from: RoadNode,
  to: RoadNode,
): readonly RoadLeg[] | null {
  const routes = new Map<RoadNode, readonly RoadLeg[]>([[from, []]]);
  for (const [node, route] of routes) {
    if (node === to) return route;
    for (const leg of node.legs) {
      if (innerLegs.has(leg) && !routes.has(leg.to)) routes.set(leg.to, [...route, leg]);
    }
  }
  return null;
}

/** 连接段中点上、这条车道该在的位置。 */
function innerPose(leg: RoadLeg, slot: LaneSlot): TrackPose {
  const [outer = 0, inner = outer] = ROAD_SECTION[leg.kind].laneCenters;
  const lateral = slot === 'inner' ? inner : outer;
  const at = (along: number): WorldPoint =>
    surfaceToWorld(offsetPoint(pointAlong(leg, along), leg.unit, 0, lateral));
  const middle = leg.length / 2;
  const [behind, ahead] = [at(middle - HEADING_STEP), at(middle + HEADING_STEP)];
  return { ...at(middle), angle: Math.atan2(ahead.y - behind.y, ahead.x - behind.x) };
}

/** 从停车线穿过路口的走线。 */
export function traceCrossing(
  from: StreetLane,
  to: StreetLane,
  innerRoute: readonly RoadLeg[] = [],
): TrackPath {
  return createCurveThrough([
    endPoseOf(from),
    ...innerRoute.map((leg) => innerPose(leg, from.slot)),
    startPoseOf(to),
  ]);
}

/** 环道的中心，和一圈在画面上怎么量长度。 */
export interface RingTrack {
  readonly center: RoadNode;
  /** 从正东开始逆时针走一圈。 */
  readonly lap: TrackPath;
}

export function createRingTrack(center: RoadNode): RingTrack {
  return { center, lap: createTrackPath(traceRingArc(center, 0, FULL_TURN).map(surfaceToWorld)) };
}

const wrapSweep = (angle: number): number => ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;

/** 从正东逆时针走到 `angle` 有多远。 */
function measureLapPosition({ lap }: RingTrack, angle: number): number {
  const steps = lap.distances.length - 1;
  const step = (wrapSweep(-angle) / FULL_TURN) * steps;
  const index = Math.floor(step);
  const from = lap.distances[index] ?? 0;
  return from + ((lap.distances[index + 1] ?? lap.length) - from) * (step - index);
}

const angleOf = ({ unit }: RoadLeg): number => Math.atan2(unit.y, unit.x);

/** 从停车线并进环道、绕到出口再出去的走线；从 `entry` 这条腿进，从 `exit` 出。 */
export function traceRingCrossing(
  ring: RingTrack,
  [from, entry]: readonly [StreetLane, RoadLeg],
  [to, exit]: readonly [StreetLane, RoadLeg],
): { readonly path: TrackPath; readonly span: RingSpan } {
  const mergeAngle = angleOf(entry) - RING_JOIN_ANGLE;
  const sweep = wrapSweep(angleOf(entry) - angleOf(exit)) - 2 * RING_JOIN_ANGLE;
  const arc = traceRingArc(ring.center, mergeAngle, sweep).map(surfaceToWorld);
  const onRing = createTrackPath(arc);
  const start = endPoseOf(from);
  const end = startPoseOf(to);
  const entryCurve = tracePoseCurve(start, sampleTrack(onRing, 0));
  const exitCurve = tracePoseCurve(sampleTrack(onRing, onRing.length), end);
  const mergeAt = createTrackPath(entryCurve).length;
  return {
    path: createTrackPath([...entryCurve, ...arc, ...exitCurve], {
      start: start.angle,
      end: end.angle,
    }),
    span: {
      mergeAt,
      divergeAt: mergeAt + onRing.length,
      mergePosition: measureLapPosition(ring, mergeAngle),
      lapLength: ring.lap.length,
    },
  };
}
