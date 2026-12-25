/** 两条穿过路口的走法在哪里会碰上：沿两条线各放一辆车，逐段比对。 */

import type { WorldPoint } from './map-camera';
import type { MovementConflict } from './street-types';
import { sampleTrack, type TrackPath } from './track-path';
import { bodiesOverlap, placeOnAxles, type VehicleBody, vehicleWidthAt } from './vehicle-body';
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

/** 从车头刚过停车线，到车尾离开路口。 */
function placeBodies(path: TrackPath, kind: VehicleKind): readonly SampledBody[] {
  const reach = VEHICLE_LENGTH[kind] / 2;
  const count = Math.ceil((path.length + 2 * reach) / SAMPLE_STEP);
  return Array.from({ length: count + 1 }, (_, i) => {
    const at = -reach + i * SAMPLE_STEP;
    const pose = placeOnAxles(reach, (offset) => sampleTrack(path, at + offset));
    const width = vehicleWidthAt(pose.angle) + WIDTH_MARGIN;
    return { at, pose, length: VEHICLE_LENGTH[kind] + LENGTH_MARGIN, width };
  });
}

/** 走线的形状：每个点相对 `origin` 的位置。 */
function describeShape({ points }: TrackPath, origin: WorldPoint): string {
  const round = (value: number): string => String(Math.round(value * SHAPE_PRECISION));
  return points.map(({ x, y }) => `${round(x - origin.x)},${round(y - origin.y)}`).join(' ');
}

/** 碰不碰按最长的车算。城里的路口大多一个样，形状相同的两条走法只比一次。 */
export class ConflictFinder {
  private readonly found = new Map<string, MovementConflict | null>();
  private readonly bodies: Readonly<
    Record<VehicleKind, WeakMap<TrackPath, readonly SampledBody[]>>
  > = { car: new WeakMap(), bus: new WeakMap() };

  /** 两条走法不碰时返回 null。 */
  find(own: TrackPath, other: TrackPath): MovementConflict | null {
    const origin = sampleTrack(own, 0);
    const shape = `${describeShape(own, origin)}|${describeShape(other, origin)}`;
    const known = this.found.get(shape);
    if (known !== undefined) return known;
    const conflict = this.compare(own, other);
    this.found.set(shape, conflict);
    return conflict;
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
