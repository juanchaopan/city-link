/**
 * 路面几何用的坐标和折线。
 *
 * 平面上 x 朝东、y 朝南，整数是格子中心，单位是格；z 是路面的高度，单位是世界像素。
 */

/** 平面上的方向或位移。 */
export interface PlaneVector {
  readonly x: number;
  readonly y: number;
}

/** 路面上的一点。 */
export interface SurfacePoint extends PlaneVector {
  readonly z: number;
}

/** 首尾相接的一圈点。 */
export type SurfacePolygon = readonly SurfacePoint[];

/** 沿路的一段，两头是离起点的距离。 */
export type PathRange = readonly [from: number, to: number];

/** 量好长度的折线。 */
export interface SurfacePath {
  readonly points: readonly SurfacePoint[];
  /** 从起点到各个点的平面距离。 */
  readonly distances: readonly number[];
  readonly length: number;
}

/** 折线上某处的位置和前进方向。 */
export interface SurfaceSample {
  readonly point: SurfacePoint;
  readonly direction: PlaneVector;
}

const EPSILON = 1e-6;
const ORIGIN: SurfacePoint = { x: 0, y: 0, z: 0 };

/** 从一点沿 `direction` 走 `along`，再往右手边偏 `lateral`；高度不变。 */
export function offsetPoint(
  point: SurfacePoint,
  direction: PlaneVector,
  along: number,
  lateral = 0,
): SurfacePoint {
  return {
    x: point.x + direction.x * along - direction.y * lateral,
    y: point.y + direction.y * along + direction.x * lateral,
    z: point.z,
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpPoint(a: SurfacePoint, b: SurfacePoint, t: number): SurfacePoint {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t) };
}

/** 以 `control` 为控制点，从 `from` 弯到 `to` 的曲线，含两个端点。 */
export function traceCurve(
  from: SurfacePoint,
  control: SurfacePoint,
  to: SurfacePoint,
  steps: number,
): SurfacePoint[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return lerpPoint(lerpPoint(from, control, t), lerpPoint(control, to, t), t);
  });
}

/** 量出折线上每个点离起点多远；重合的点只留一个。 */
export function measureSurfacePath(points: readonly SurfacePoint[]): SurfacePath {
  const kept: SurfacePoint[] = [];
  const distances: number[] = [];
  let length = 0;
  for (const point of points) {
    const previous = kept[kept.length - 1];
    if (previous) {
      const step = Math.hypot(point.x - previous.x, point.y - previous.y);
      if (step < EPSILON) continue;
      length += step;
    }
    kept.push(point);
    distances.push(length);
  }
  return { points: kept, distances, length };
}

function directionBetween(a: SurfacePoint, b: SurfacePoint): PlaneVector {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  return length < EPSILON ? { x: 1, y: 0 } : { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
}

/** 取离起点 `distance` 的位置；超出两端时顺着头尾的方向延长，高度停在端点。 */
export function sampleSurfacePath(path: SurfacePath, distance: number): SurfaceSample {
  const { points, distances } = path;
  let index = 1;
  while (index < points.length - 1 && (distances[index] ?? 0) < distance) index += 1;
  const from = points[index - 1] ?? ORIGIN;
  const to = points[index] ?? from;
  const start = distances[index - 1] ?? 0;
  const span = (distances[index] ?? start) - start;
  const direction = directionBetween(from, to);
  const t = span < EPSILON ? 0 : Math.min(1, Math.max(0, (distance - start) / span));
  return {
    point: { ...offsetPoint(from, direction, distance - start), z: lerp(from.z, to.z, t) },
    direction,
  };
}

/** 取离起点 `distance` 的位置；正好在拐点上时方向取前后两段的平均，沿路平移的线才接得上。 */
export function sampleSurfaceBend(path: SurfacePath, distance: number): SurfaceSample {
  const before = sampleSurfacePath(path, distance - EPSILON);
  const after = sampleSurfacePath(path, distance + EPSILON);
  return { point: before.point, direction: averageDirection(before, after) };
}

/** 沿路铺一条带子，两边离路中心 `lateral` 指定的距离，右边为正。 */
export function buildStrip(
  path: SurfacePath,
  [from, to]: PathRange,
  [left, right]: PathRange,
): SurfacePolygon {
  const inner = path.distances.filter((at) => at > from + EPSILON && at < to - EPSILON);
  const samples = [
    sampleSurfacePath(path, from),
    ...inner.map((at) => sampleSurfaceBend(path, at)),
    sampleSurfacePath(path, to),
  ];
  const edge = (lateral: number): SurfacePoint[] =>
    samples.map(({ point, direction }) => offsetPoint(point, direction, 0, lateral));
  return [...edge(left), ...edge(right).reverse()];
}

function averageDirection(a: SurfaceSample, b: SurfaceSample): PlaneVector {
  const x = a.direction.x + b.direction.x;
  const y = a.direction.y + b.direction.y;
  const length = Math.hypot(x, y);
  return length < EPSILON ? a.direction : { x: x / length, y: y / length };
}

/** 点在不在多边形里。 */
export function isInsidePolygon({ x, y }: PlaneVector, polygon: SurfacePolygon): boolean {
  let isInside = false;
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length] ?? a;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) {
      isInside = !isInside;
    }
  });
  return isInside;
}

/** 点到线段的距离。 */
function distanceToSegment(p: PlaneVector, a: PlaneVector, b: PlaneVector): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared < EPSILON * EPSILON
      ? 0
      : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

/** 点到多边形的距离，在里面时是 0。 */
export function distanceToPolygon(point: PlaneVector, polygon: SurfacePolygon): number {
  if (isInsidePolygon(point, polygon)) return 0;
  return polygon.reduce(
    (nearest, a, i) =>
      Math.min(nearest, distanceToSegment(point, a, polygon[(i + 1) % polygon.length] ?? a)),
    Number.POSITIVE_INFINITY,
  );
}
