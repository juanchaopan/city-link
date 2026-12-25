/** 红绿灯的周期：哪几条进路一起放行、各在一轮里的什么时候；灯色只由时间和路口决定。 */

import type { RoadPlan } from './road-approach';
import type { RoadJunction, RoadLeg } from './road-network';

export type LightColor = 'red' | 'yellow' | 'green';

/** 一次放行依次是绿灯、黄灯和全红。 */
const GREEN_MS = 4_000;
const YELLOW_MS = 1_000;
const ALL_RED_MS = 2_000;
const STAGE_MS = GREEN_MS + YELLOW_MS + ALL_RED_MS;

/** 一个灯头在一轮里从什么时候开始放行。 */
export interface LightWindow {
  readonly cycleMs: number;
  readonly startMs: number;
}

/** 一条进路的灯。 */
export interface ApproachSignal {
  /** 直行和右转；没有单独的左转灯时也管左转。 */
  readonly through: LightWindow;
  /** 四车道内侧管左转的灯；两车道没有。 */
  readonly left: LightWindow | null;
}

const HALF_TURN = 4;
const TOUCH = 1e-6;

/** 两条进路在同一条直线上，从两边对着开。 */
function isFacing(a: RoadLeg, b: RoadLeg): boolean {
  const isOpposite = Math.abs(a.direction - b.direction) === HALF_TURN;
  const dx = b.from.x - a.from.x;
  const dy = b.from.y - a.from.y;
  return isOpposite && Math.abs(dx * a.unit.y - dy * a.unit.x) < TOUCH;
}

/** 相对的两条一组，不成对的单独一组；从东西向开始顺时针排，次序固定。 */
function groupApproaches(legs: readonly RoadLeg[]): RoadLeg[][] {
  const waiting = [...legs].sort(
    (a, b) =>
      (a.direction % HALF_TURN) - (b.direction % HALF_TURN) ||
      a.direction - b.direction ||
      a.from.key - b.from.key,
  );
  const groups: RoadLeg[][] = [];
  for (let first = waiting.shift(); first; first = waiting.shift()) {
    const leg = first;
    const facing = waiting.findIndex((other) => isFacing(leg, other));
    groups.push(facing < 0 ? [leg] : [leg, ...waiting.splice(facing, 1)]);
  }
  return groups;
}

const isWide = ({ kind }: RoadLeg): boolean => kind === 'four_lane';

/** 从一个路口出去的每条进路；合并的路口整个算一个，中间的连接段不算。 */
export function listSignalLegs(
  { approaches }: RoadPlan,
  { nodes }: RoadJunction,
): readonly RoadLeg[] {
  return nodes.flatMap(({ legs }) => legs).filter((leg) => approaches.has(leg));
}

/** 排一个路口的一轮；`legs` 是从路口出去的每条进路。 */
export function planSignalCycle(legs: readonly RoadLeg[]): ReadonlyMap<RoadLeg, ApproachSignal> {
  const groups = groupApproaches(legs);
  const stageCount = groups.reduce((sum, group) => sum + (group.some(isWide) ? 2 : 1), 0);
  const cycleMs = stageCount * STAGE_MS;
  const signals = new Map<RoadLeg, ApproachSignal>();
  let startMs = 0;
  for (const group of groups) {
    const through: LightWindow = { cycleMs, startMs };
    startMs += STAGE_MS;
    const left: LightWindow = { cycleMs, startMs };
    if (group.some(isWide)) startMs += STAGE_MS;
    for (const leg of group) signals.set(leg, { through, left: isWide(leg) ? left : null });
  }
  return signals;
}

/** 离这一次放行开始过了多久。 */
function elapsedInCycle({ cycleMs, startMs }: LightWindow, timeMs: number): number {
  return (((timeMs - startMs) % cycleMs) + cycleMs) % cycleMs;
}

/** 某一时刻亮哪个灯。 */
export function lightColorAt(window: LightWindow, timeMs: number): LightColor {
  const elapsed = elapsedInCycle(window, timeMs);
  if (elapsed < GREEN_MS) return 'green';
  return elapsed < GREEN_MS + YELLOW_MS ? 'yellow' : 'red';
}

/** 绿灯还剩多久；不是绿灯时是 0。 */
export function greenRemainingAt(window: LightWindow, timeMs: number): number {
  return Math.max(0, GREEN_MS - elapsedInCycle(window, timeMs));
}
