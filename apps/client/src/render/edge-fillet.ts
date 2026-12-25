/** 两条路的边线都可能带弯时，找出它们在哪里相交，并在交点外面补一段圆角。 */

import { type SurfacePoint, traceCurve } from './plane-geometry';

const CURVE_STEPS = 6;

interface EdgeCrossing {
  readonly point: SurfacePoint;
  /** 交点后面是第几个点。 */
  readonly nextOnA: number;
  readonly nextOnB: number;
}

function crossSegments(
  [a, b]: readonly [SurfacePoint, SurfacePoint],
  [c, d]: readonly [SurfacePoint, SurfacePoint],
): SurfacePoint | null {
  const ab = { x: b.x - a.x, y: b.y - a.y };
  const cd = { x: d.x - c.x, y: d.y - c.y };
  const cross = ab.x * cd.y - ab.y * cd.x;
  if (cross === 0) return null;
  const t = ((c.x - a.x) * cd.y - (c.y - a.y) * cd.x) / cross;
  const s = ((c.x - a.x) * ab.y - (c.y - a.y) * ab.x) / cross;
  if (t < 0 || t > 1 || s < 0 || s > 1) return null;
  return { x: a.x + ab.x * t, y: a.y + ab.y * t, z: a.z + (b.z - a.z) * t };
}

/** 沿第一条边线往外走，最先碰到第二条边线的地方。 */
function findCrossing(
  edgeA: readonly SurfacePoint[],
  edgeB: readonly SurfacePoint[],
): EdgeCrossing | null {
  for (let i = 1; i < edgeA.length; i += 1) {
    const [a, b] = [edgeA[i - 1], edgeA[i]];
    for (let j = 1; j < edgeB.length; j += 1) {
      const [c, d] = [edgeB[j - 1], edgeB[j]];
      const point = a && b && c && d ? crossSegments([a, b], [c, d]) : null;
      if (point) return { point, nextOnA: i, nextOnB: j };
    }
  }
  return null;
}

/** 从 `from` 出发，沿边线剩下的点再走 `distance`；边线不够长时停在尽头。 */
function walkAlong(
  from: SurfacePoint,
  rest: readonly SurfacePoint[],
  distance: number,
): SurfacePoint {
  let current = from;
  let left = distance;
  for (const next of rest) {
    const step = Math.hypot(next.x - current.x, next.y - current.y);
    if (step >= left) {
      const t = left / step;
      return {
        x: current.x + (next.x - current.x) * t,
        y: current.y + (next.y - current.y) * t,
        z: current.z + (next.z - current.z) * t,
      };
    }
    left -= step;
    current = next;
  }
  return current;
}

/** 两条边线都从路口往外走；返回交点外面 `reach` 远的圆角，不相交时为 null。 */
export function traceEdgeFillet(
  edgeA: readonly SurfacePoint[],
  edgeB: readonly SurfacePoint[],
  reach: number,
): readonly SurfacePoint[] | null {
  const crossing = findCrossing(edgeA, edgeB);
  if (!crossing) return null;
  const { point, nextOnA, nextOnB } = crossing;
  return traceCurve(
    walkAlong(point, edgeA.slice(nextOnA), reach),
    point,
    walkAlong(point, edgeB.slice(nextOnB), reach),
    CURVE_STEPS,
  );
}
