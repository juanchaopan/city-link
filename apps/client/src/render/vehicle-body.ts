/** 车身怎么摆在线上、画多宽、两辆车碰没碰上。 */

import { TILE_H, TILE_W, type WorldPoint } from './map-camera';
import type { TrackPose } from './track-path';
import { AXLE_SHARE, FOOTPRINT_WIDTH, VEHICLE_WIDTH } from './vehicle-spec';

/** 路面上一平方格在画面上的面积。 */
const TILE_AREA = (TILE_W * TILE_H) / 2;

/** 画面上朝 `angle` 走一个像素，在路面上走了多少格。 */
function tilesPerPixel(angle: number): number {
  return Math.hypot(Math.cos(angle) / (TILE_W / 2), Math.sin(angle) / (TILE_H / 2)) * Math.SQRT1_2;
}

/** 车朝 `angle` 开时画多宽；横在画面上的路被压扁，车也跟着窄一点。 */
export function vehicleWidthAt(angle: number): number {
  return Math.min(VEHICLE_WIDTH, FOOTPRINT_WIDTH * TILE_AREA * tilesPerPixel(angle));
}

/** 前后轮都压在线上时的车身；转弯时车尾不会甩到旁边的车道上。`pointAt` 取离车身中心多远处的点。 */
export function placeOnAxles(
  halfLength: number,
  pointAt: (offset: number) => WorldPoint,
): TrackPose {
  const front = pointAt(halfLength * AXLE_SHARE);
  const rear = pointAt(-halfLength * AXLE_SHARE);
  return {
    x: (front.x + rear.x) / 2,
    y: (front.y + rear.y) / 2,
    angle: Math.atan2(front.y - rear.y, front.x - rear.x),
  };
}

/** 一辆车占的长方形。 */
export interface VehicleBody {
  readonly pose: TrackPose;
  readonly length: number;
  readonly width: number;
}

/** 两个长方形在 `axis` 方向上有没有空隙。 */
function hasGapAlong(axis: number, a: VehicleBody, b: VehicleBody): boolean {
  const distance = Math.abs(
    (b.pose.x - a.pose.x) * Math.cos(axis) + (b.pose.y - a.pose.y) * Math.sin(axis),
  );
  const reachOf = ({ pose, length, width }: VehicleBody): number =>
    (Math.abs(Math.cos(axis - pose.angle)) * length +
      Math.abs(Math.sin(axis - pose.angle)) * width) /
    2;
  return distance >= reachOf(a) + reachOf(b);
}

export function bodiesOverlap(a: VehicleBody, b: VehicleBody): boolean {
  const reach = (a.length + b.length + a.width + b.width) / 2;
  if (Math.hypot(b.pose.x - a.pose.x, b.pose.y - a.pose.y) >= reach) return false;
  const axes = [a, b].flatMap(({ pose: { angle } }) => [angle, angle + Math.PI / 2]);
  return !axes.some((axis) => hasGapAlong(axis, a, b));
}
