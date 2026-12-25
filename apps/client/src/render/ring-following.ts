/** 环岛里谁跟在谁后面：把还没并进来的车也折算到环道一圈的位置上，前后隔开。 */

import type { RingSpan } from './street-types';

/** 一辆车在环岛里开到了哪里。 */
export interface RingProgress {
  readonly span: RingSpan;
  /** 车身中心沿走法的位置。 */
  readonly at: number;
  readonly halfLength: number;
}

/** 离开环道以后，车尾再开这么远才不挡后面的车。 */
const DIVERGE_CLEARANCE = 6.5;

const lapPositionOf = ({ span, at }: RingProgress): number =>
  span.mergePosition + at - span.mergeAt;

/** 前车会不会在后车并进来以前就离开，或者早已离开。 */
function leavesBefore(own: RingProgress, ahead: RingProgress, distance: number): boolean {
  const past = ahead.at - ahead.span.divergeAt;
  if (past > ahead.halfLength + DIVERGE_CLEARANCE) return true;
  const toOwnMerge = own.span.mergeAt - own.at - distance;
  return toOwnMerge > 0 && -past < toOwnMerge;
}

/** 后车会不会在碰到前车以前就离开环道。 */
function turnsOffBefore(own: RingProgress, ahead: RingProgress, distance: number): boolean {
  const remaining = own.span.divergeAt - own.at;
  const toAheadMerge = ahead.span.mergeAt - ahead.at;
  if (toAheadMerge > 0) return distance + toAheadMerge > remaining;
  return distance > remaining + own.halfLength + ahead.halfLength + DIVERGE_CLEARANCE;
}

/** 沿环道往前到 `ahead` 的车尾还有多远；两辆车不会走到一起时是无穷远。 */
export function ringGapBehind(own: RingProgress, ahead: RingProgress): number {
  const { lapLength } = own.span;
  const offset = lapPositionOf(ahead) - lapPositionOf(own);
  const distance = ((offset % lapLength) + lapLength) % lapLength;
  if (leavesBefore(own, ahead, distance) || turnsOffBefore(own, ahead, distance)) {
    return Number.POSITIVE_INFINITY;
  }
  return distance - own.halfLength - ahead.halfLength;
}
