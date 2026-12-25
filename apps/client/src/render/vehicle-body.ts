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

/**
 * 两个长方形碰没碰上：在四条边的方向上都没有空隙才算。
 *
 * 比对两条走法时要算几千次，所以只用数字，不建数组。
 */
export function bodiesOverlap(a: VehicleBody, b: VehicleBody): boolean {
  const dx = b.pose.x - a.pose.x;
  const dy = b.pose.y - a.pose.y;
  const reach = (a.length + b.length + a.width + b.width) / 2;
  if (dx * dx + dy * dy >= reach * reach) return false;
  const cosA = Math.cos(a.pose.angle);
  const sinA = Math.sin(a.pose.angle);
  const cosB = Math.cos(b.pose.angle);
  const sinB = Math.sin(b.pose.angle);
  const alike = Math.abs(cosA * cosB + sinA * sinB);
  const across = Math.abs(cosA * sinB - sinA * cosB);
  return (
    2 * Math.abs(dx * cosA + dy * sinA) < a.length + b.length * alike + b.width * across &&
    2 * Math.abs(dy * cosA - dx * sinA) < a.width + b.length * across + b.width * alike &&
    2 * Math.abs(dx * cosB + dy * sinB) < b.length + a.length * alike + a.width * across &&
    2 * Math.abs(dy * cosB - dx * sinB) < b.width + a.length * across + a.width * alike
  );
}
