/** 两条穿过路口的走法在哪里会碰上：沿两条线各放一辆车，逐段比对。 */

import type { WorldPoint } from './map-camera';
import type { MovementConflict } from './street-types';
import { createPose, sampleTrack, type TrackPath } from './track-path';
import {
  axleOffsetOf,
  bodiesOverlap,
  placeOnAxles,
  type VehicleBody,
  vehicleWidthAt,
} from './vehicle-body';
import { VEHICLE_LENGTH, type VehicleKind } from './vehicle-spec';

/** 每隔这么远放一辆，车身长宽各放大一点补上两次之间的误差。 */
const SAMPLE_STEP = 1;
const LENGTH_MARGIN = 1.2;
const WIDTH_MARGIN = 0.15;
/** 认形状时，坐标精确到多少分之一像素。 */
const SHAPE_PRECISION = 50;

interface SampledBody extends VehicleBody {
  readonly at: number;
}

/** 一条走线，和它是哪一种形状。 */
interface ShapedPath {
  readonly origin: WorldPoint;
  readonly shapeId: number;
}

/** 从车头刚过停车线，到车尾离开路口。 */
function placeBodies(path: TrackPath, kind: VehicleKind): readonly SampledBody[] {
  const reach = VEHICLE_LENGTH[kind] / 2;
  const axle = axleOffsetOf(reach);
  const count = Math.ceil((path.length + 2 * reach) / SAMPLE_STEP);
  return Array.from({ length: count + 1 }, (_, i) => {
    const at = -reach + i * SAMPLE_STEP;
    const pose = createPose();
    placeOnAxles(sampleTrack(path, at + axle), sampleTrack(path, at - axle), pose);
    const width = vehicleWidthAt(pose.angle) + WIDTH_MARGIN;
    return { at, pose, length: VEHICLE_LENGTH[kind] + LENGTH_MARGIN, width };
  });
}

/** 从 `origin` 到 `point` 有多远，写成认形状用的文字。 */
function describeOffset(origin: WorldPoint, point: WorldPoint): string {
  const dx = Math.round((point.x - origin.x) * SHAPE_PRECISION);
  const dy = Math.round((point.y - origin.y) * SHAPE_PRECISION);
  return `${String(dx)},${String(dy)}`;
}

/** 碰不碰按最长的车算。城里的路口大多一个样，形状和相对位置都相同的两条走法只比一次。 */
export class ConflictFinder {
  private readonly found = new Map<string, MovementConflict | null>();
  private readonly shapeIds = new Map<string, number>();
  private readonly shaped = new WeakMap<TrackPath, ShapedPath>();
  private readonly bodies: Readonly<
    Record<VehicleKind, WeakMap<TrackPath, readonly SampledBody[]>>
  > = { car: new WeakMap(), bus: new WeakMap() };

  /** 两条走法不碰时返回 null。 */
  find(own: TrackPath, other: TrackPath): MovementConflict | null {
    const a = this.shapeOf(own);
    const b = this.shapeOf(other);
    const offset = describeOffset(a.origin, b.origin);
    const key = `${String(a.shapeId)}|${String(b.shapeId)}|${offset}`;
    const known = this.found.get(key);
    if (known !== undefined) return known;
    const conflict = this.compare(own, other);
    this.found.set(key, conflict);
    return conflict;
  }

  /** 每条走线只描述一次形状，之后按编号认。 */
  private shapeOf(path: TrackPath): ShapedPath {
    const known = this.shaped.get(path);
    if (known) return known;
    const origin = sampleTrack(path, 0);
    const outline = path.points.map((point) => describeOffset(origin, point)).join(' ');
    const shapeId = this.shapeIds.get(outline) ?? this.shapeIds.size;
    this.shapeIds.set(outline, shapeId);
    const shaped: ShapedPath = { origin, shapeId };
    this.shaped.set(path, shaped);
    return shaped;
  }

  private compare(own: TrackPath, other: TrackPath): MovementConflict | null {
    const others = this.bodiesOf(other, 'bus');
    const owns = this.bodiesOf(own, 'bus');
    const touching = others.filter((b) => owns.some((a) => bodiesOverlap(a, b)));
    const last = touching[touching.length - 1];
    if (!last) return null;
    const firstCar = this.bodiesOf(own, 'car').find((a) =>
      touching.some((b) => bodiesOverlap(a, b)),
    );
    return {
      ownFront: firstCar ? firstCar.at + VEHICLE_LENGTH.car / 2 : Number.POSITIVE_INFINITY,
      otherEnd: last === others[others.length - 1] ? Number.POSITIVE_INFINITY : last.at,
    };
  }

  private bodiesOf(path: TrackPath, kind: VehicleKind): readonly SampledBody[] {
    const known = this.bodies[kind].get(path) ?? placeBodies(path, kind);
    this.bodies[kind].set(path, known);
    return known;
  }
}
