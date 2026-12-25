/** 车沿着走的线：在世界坐标里量好长度，每个点有朝向，位置和朝向都连续变化。 */

import type { WorldPoint } from './map-camera';
import { type MeasuredPath, measurePath } from './path-geometry';

/** 线上某处的位置和朝向（弧度）。 */
export interface TrackPose extends WorldPoint {
  readonly angle: number;
}

/** 由调用方留着反复填写的位置和朝向；每帧要算几百次，不能每次都新建。 */
export interface PoseBuffer {
  x: number;
  y: number;
  angle: number;
}

/** 量好长度的线，朝向在相邻两点之间平滑过渡。 */
export interface TrackPath extends MeasuredPath {
  readonly angles: readonly number[];
}

const FULL_TURN = Math.PI * 2;
const CURVE_STEPS = 16;
/** 转弯曲线的控制点从两头往两条切线的交点走这么远。 */
const HANDLE_SHARE = 0.6;
/** 两条切线接近平行时，控制点离两头这么远，按两头的距离算。 */
const PARALLEL_HANDLE_SHARE = 0.45;
const PARALLEL_LIMIT = 0.05;
const EPSILON = 1e-6;

export function createPose(): PoseBuffer {
  return { x: 0, y: 0, angle: 0 };
}

/** 把角度差收到正负半圈以内。 */
export function wrapAngle(angle: number): number {
  return angle - FULL_TURN * Math.round(angle / FULL_TURN);
}

function angleBetween(a: WorldPoint, b: WorldPoint): number {
  return Math.atan2(b.y - a.y, b.x - a.x);
}

function dropRepeats(points: readonly WorldPoint[]): WorldPoint[] {
  const kept: WorldPoint[] = [];
  for (const point of points) {
    const last = kept[kept.length - 1];
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) > EPSILON) kept.push(point);
  }
  return kept;
}

/** 两头的朝向不给时，取第一段和最后一段的走向；中间的点取前后两段的平均方向。 */
export function createTrackPath(
  points: readonly WorldPoint[],
  ends: { readonly start?: number; readonly end?: number } = {},
): TrackPath {
  const path = measurePath(dropRepeats(points));
  const segments = path.points
    .slice(1)
    .map((point, i) => angleBetween(path.points[i] ?? point, point));
  const angles = path.points.map((_, i) => {
    const before = segments[i - 1];
    const after = segments[i];
    if (before === undefined) return ends.start ?? after ?? 0;
    if (after === undefined) return ends.end ?? before;
    return before + wrapAngle(after - before) / 2;
  });
  return { ...path, angles };
}

/** 离起点 `distance` 的一段是哪两个点之间；返回后一个点的下标。 */
function findSegment({ distances }: TrackPath, distance: number): number {
  let low = 1;
  let high = Math.max(1, distances.length - 1);
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((distances[middle] ?? 0) < distance) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 把离起点 `distance` 的位置和朝向填进 `out`；超出两头时顺着头尾的朝向延长。 */
export function sampleTrackInto(path: TrackPath, distance: number, out: PoseBuffer): void {
  const { points, distances, angles, length } = path;
  const inside = Math.min(length, Math.max(0, distance));
  const index = findSegment(path, inside);
  const from = points[index - 1] ?? { x: 0, y: 0 };
  const to = points[index] ?? from;
  const start = distances[index - 1] ?? 0;
  const span = (distances[index] ?? start) - start;
  const t = span > 0 ? (inside - start) / span : 0;
  const startAngle = angles[index - 1] ?? 0;
  const angle = startAngle + wrapAngle((angles[index] ?? startAngle) - startAngle) * t;
  const beyond = distance - inside;
  out.x = from.x + (to.x - from.x) * t + Math.cos(angle) * beyond;
  out.y = from.y + (to.y - from.y) * t + Math.sin(angle) * beyond;
  out.angle = angle;
}

/** 取离起点 `distance` 的位置和朝向，每次返回新的一份。 */
export function sampleTrack(path: TrackPath, distance: number): TrackPose {
  const pose = createPose();
  sampleTrackInto(path, distance, pose);
  return pose;
}

/** 两头的控制点各离端点多远：朝两条切线的交点走一段；切线平行或交点在背后时按两头的距离算。 */
function measureHandles(from: TrackPose, to: TrackPose): readonly [out: number, back: number] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const chord = Math.hypot(dx, dy);
  const fallback = chord * PARALLEL_HANDLE_SHARE;
  const cross = Math.sin(to.angle - from.angle);
  if (Math.abs(cross) < PARALLEL_LIMIT) return [fallback, fallback];
  const ahead = (dx * Math.sin(to.angle) - dy * Math.cos(to.angle)) / cross;
  const behind = (dy * Math.cos(from.angle) - dx * Math.sin(from.angle)) / cross;
  if (ahead <= 0 || behind <= 0) return [fallback, fallback];
  return [Math.min(ahead, chord) * HANDLE_SHARE, Math.min(behind, chord) * HANDLE_SHARE];
}

function bezierAt([a, b, c, d]: readonly [number, number, number, number], t: number): number {
  const s = 1 - t;
  return s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d;
}

/** 从一个位置和朝向平滑地弯到另一个，含两头的点。 */
export function tracePoseCurve(from: TrackPose, to: TrackPose): WorldPoint[] {
  const [out, back] = measureHandles(from, to);
  const xs = [
    from.x,
    from.x + Math.cos(from.angle) * out,
    to.x - Math.cos(to.angle) * back,
    to.x,
  ] as const;
  const ys = [
    from.y,
    from.y + Math.sin(from.angle) * out,
    to.y - Math.sin(to.angle) * back,
    to.y,
  ] as const;
  return Array.from({ length: CURVE_STEPS + 1 }, (_, i) => {
    const t = i / CURVE_STEPS;
    return { x: bezierAt(xs, t), y: bezierAt(ys, t) };
  });
}
