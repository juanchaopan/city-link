/**
 * 路口放不放行：看灯、看出口放不放得下、看路口里有没有会碰上的车，再按直行、右转、左转的次序让。
 *
 * 放行时就占住整条走法，会碰上的车都等它过去，所以路口里的车不会撞上，也不会堵死在里面。
 */

import { ringGapBehind } from './ring-following';
import { greenRemainingAt, lightColorAt } from './signal-cycle';
import { pickLaneFor } from './street-crossing';
import type {
  StreetCrossing,
  StreetLane,
  StreetMovement,
  StreetVehicle,
  Turn,
} from './street-types';
import {
  estimateTravelMs,
  isUsableLane,
  measureRoom,
  positionOnMovement,
  removeFrom,
  ringProgressOf,
} from './vehicle-motion';
import { LINE_CROSSING_SLACK_MS, MIN_GAP, STOP_LINE_GAP } from './vehicle-spec';

/** 车头离停车线这么近才请求放行。 */
const GRANT_REACH = 14;
/** 别的进路上的车离停车线这么近，就要让它。 */
const YIELD_REACH = 25;
/** 环道上的车离并进来的地方要有这么多富余，不用为进来的车减速。 */
const RING_ENTRY_MARGIN = 7;
/** 小车开进路口等左转时，车尾最多留这么长在停车线后面，再长就在停车线后面等。 */
const POCKET_OVERHANG = 0.8;
/** 在停车线后面等了这么久的车不再让别人。 */
const PATIENCE_CYCLES = 1.5;
const OPEN_PATIENCE_MS = 8_000;

const TURN_RANK: Readonly<Record<Turn, number>> = { straight: 3, right: 2, left: 1 };
const TOP_RANK = 4;

/** 一次放行请求。 */
interface Request {
  readonly vehicle: StreetVehicle;
  readonly crossing: StreetCrossing;
  readonly movement: StreetMovement;
}

/** 过了路口该进哪条车道；按再下一个路口怎么走来选，路上就不用变道。 */
function findTargetLane({ nextRun, runAfter, halfLength }: StreetVehicle): StreetLane | null {
  const lane = nextRun && pickLaneFor(nextRun, runAfter);
  return lane && isUsableLane(lane, halfLength) ? lane : null;
}

function rankOf({ waitedMs }: StreetVehicle, { turn, light }: StreetMovement): number {
  const patience = light ? light.cycleMs * PATIENCE_CYCLES : OPEN_PATIENCE_MS;
  return waitedMs > patience ? TOP_RANK : TURN_RANK[turn];
}

const isSameStage = (a: StreetMovement, b: StreetMovement): boolean =>
  a.light?.startMs === b.light?.startMs;

/** 车道上最前面、还没放行的车。 */
export function findLaneHead({ vehicles }: StreetLane): StreetVehicle | undefined {
  return vehicles.find(({ phase }) => phase !== 'entering');
}

/** 停在路口中间等左转的车；它后面的车不能再进来。 */
function hasWaitingAhead({ inside }: StreetCrossing, lane: StreetLane): boolean {
  return inside.some(({ isCommitted, movement }) => !isCommitted && movement?.from === lane);
}

/** 路口里还有会碰上的车；`reach` 是车头只开到这么远。同一条车道出来的车一前一后跟着走，不算。 */
function isHindered({ vehicle, crossing, movement }: Request, reach: number): boolean {
  return crossing.inside.some((other) => {
    const path = other.movement;
    if (other === vehicle || !path || path.from === movement.from) return false;
    // 对面等着左转的车停在碰不到的地方
    if (!other.isCommitted && isSameStage(path, movement)) return false;
    const conflict = crossing.conflictBetween(movement, path);
    if (!conflict || conflict.ownFront > reach) return false;
    return positionOnMovement(other, path) <= conflict.otherEnd;
  });
}

/** 内侧车道收回放行的车停得靠前，这时外侧右转的车尾会扫到它，先不走。 */
function isSweepBlocked({ from, turn }: StreetMovement): boolean {
  if (turn !== 'right') return false;
  return from.run.lanes.some(({ slot, path, vehicles }) => {
    const [head] = vehicles;
    if (slot === from.slot || !head) return false;
    return head.at + head.halfLength > path.length - STOP_LINE_GAP[slot];
  });
}

/** 别的进路上的这辆车快到停车线了，而且会先走。 */
function goesFirst(head: StreetVehicle, { vehicle, crossing, movement }: Request): boolean {
  const { lane, at, halfLength } = head;
  if (head.blockedMs > 0 || lane.path.length - at - halfLength > YIELD_REACH) return false;
  const target = findTargetLane(head);
  if (!target) return false;
  const path = crossing.movementBetween(lane, target);
  return (
    isSameStage(path, movement) &&
    rankOf(head, path) > rankOf(vehicle, movement) &&
    crossing.conflictBetween(movement, path) !== null
  );
}

function mustYield(request: Request): boolean {
  const { crossing, movement } = request;
  return crossing.inboundRuns
    .flatMap(({ lanes }) => lanes)
    .some((lane) => {
      if (lane === movement.from || hasWaitingAhead(crossing, lane)) return false;
      const head = findLaneHead(lane);
      return head !== undefined && goesFirst(head, request);
    });
}

/** 环内的车先走：并进去以后前后都隔得开才进。 */
function canJoinRing({ vehicle, crossing, movement }: Request): boolean {
  const own = ringProgressOf(vehicle, movement);
  if (!own) return false;
  return crossing.inside.every((other) => {
    const placed = other.movement && ringProgressOf(other, other.movement);
    if (!placed) return true;
    return ringGapBehind(own, placed) >= MIN_GAP && ringGapBehind(placed, own) >= RING_ENTRY_MARGIN;
  });
}

/** 能不能先开到路口中间等；公交车太长，会挡住对面，在停车线后面等。 */
function canWaitInside(request: Request): boolean {
  const {
    vehicle: { kind, halfLength },
    movement: { pocketFront },
  } = request;
  if (kind !== 'car' || pocketFront === null) return false;
  return pocketFront + POCKET_OVERHANG >= 2 * halfLength && !isHindered(request, pocketFront);
}

/** 现在能直接开过去、开到中间等，还是不能进。 */
function decide(request: Request): 'go' | 'wait-inside' | 'stay' {
  const { crossing, movement } = request;
  if (isSweepBlocked(movement)) return 'stay';
  if (crossing.control === 'ring') return canJoinRing(request) ? 'go' : 'stay';
  if (!isHindered(request, Number.POSITIVE_INFINITY) && !mustYield(request)) return 'go';
  return canWaitInside(request) ? 'wait-inside' : 'stay';
}

/** 绿灯剩下的时间够不够车头过线。 */
function canPassLight(
  { light }: StreetMovement,
  { speed }: StreetVehicle,
  toLine: number,
  timeMs: number,
): boolean {
  if (!light) return true;
  const needed = estimateTravelMs(speed, toLine) + LINE_CROSSING_SLACK_MS;
  return greenRemainingAt(light, timeMs) > needed;
}

/** 给车道最前面的车放行；出口放不下时记下等了多久。 */
export function requestGrant(vehicle: StreetVehicle, timeMs: number, deltaMs: number): void {
  const { lane, at, halfLength } = vehicle;
  const crossing = lane.run.end;
  const toLine = lane.path.length - at - halfLength;
  const target = findTargetLane(vehicle);
  if (!crossing || !target || toLine > GRANT_REACH || timeMs < crossing.opensAtMs) return;
  const movement = crossing.movementBetween(lane, target);
  if (!canPassLight(movement, vehicle, toLine, timeMs) || hasWaitingAhead(crossing, lane)) return;
  const hasRoom = measureRoom(target) >= 2 * halfLength;
  vehicle.blockedMs = hasRoom ? 0 : vehicle.blockedMs + deltaMs;
  const decision = hasRoom ? decide({ vehicle, crossing, movement }) : 'stay';
  if (decision === 'stay') return;
  vehicle.phase = 'entering';
  vehicle.movement = movement;
  vehicle.isCommitted = decision === 'go';
  vehicle.waitedMs = 0;
  crossing.inside.push(vehicle);
  target.inbound.push(vehicle);
}

/** 绿灯结束时车头还没过线的车收回放行，停在停车线后面。 */
export function revokeOnRed(vehicle: StreetVehicle, timeMs: number): void {
  const { movement, lane, phase, at, halfLength } = vehicle;
  if (phase !== 'entering' || !movement?.light || at + halfLength >= lane.path.length) return;
  if (lightColorAt(movement.light, timeMs) === 'green') return;
  removeFrom(movement.from.run.end?.inside ?? [], vehicle);
  removeFrom(movement.to.inbound, vehicle);
  vehicle.phase = 'road';
  vehicle.movement = null;
  vehicle.isCommitted = true;
}

/** 在路口中间等左转的车，对面空了或变灯以后开过去。 */
export function commitWaiting(vehicle: StreetVehicle, timeMs: number): void {
  const { movement, isCommitted } = vehicle;
  const crossing = movement?.from.run.end;
  if (isCommitted || !movement || !crossing) return;
  const request: Request = { vehicle, crossing, movement };
  const isGreen = movement.light !== null && lightColorAt(movement.light, timeMs) === 'green';
  if (isHindered(request, Number.POSITIVE_INFINITY) || (isGreen && mustYield(request))) return;
  vehicle.isCommitted = true;
}
