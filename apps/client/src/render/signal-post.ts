/** 一根红绿灯长什么样：杆子立在人行道上，悬臂伸到车道上方，每条车道一个灯头，对着开过来的车。 */

import type { Graphics, Texture } from 'pixi.js';
import type { WorldPoint } from './map-camera';
import type { SurfacePoint } from './plane-geometry';
import type { RoadKind } from './road-spec';
import { ROAD_SECTION } from './road-spec';
import { surfaceToWorld } from './road-surface-draw';
import type { ApproachSignal, LightWindow } from './signal-cycle';
import type { SignalPole } from './signal-pole';

/** 灯杆高多少、灯箱多大（世界像素），跟着镜头一起放大缩小。 */
export const POLE_HEIGHT = 6.3;
export const LAMP_BOX = { width: 1.7, height: 3.4 } as const;
const POLE_WIDTH = 0.65;
const BOX_RADIUS = 0.34;
/** 悬臂至少伸出这么长（格）。 */
const MIN_ARM = 0.16;
/** 灯头正面朝着画面的程度，不到这么多就只看得见背面。 */
const FACING_LIMIT = 0.1;
export const LAMP_COLOR = { pole: 0x3c5a70, box: 0x2f3238 } as const;

/** 一个灯头。 */
export interface SignalHead {
  /** 灯箱上边的中点。 */
  readonly at: WorldPoint;
  readonly light: LightWindow;
}

/** 一条进路的灯杆，位置都在画面上。 */
export interface SignalPost {
  readonly base: SurfacePoint;
  readonly foot: WorldPoint;
  readonly top: WorldPoint;
  readonly armEnd: WorldPoint;
  /** 外侧车道的灯头在前；内侧的只管左转。 */
  readonly heads: readonly SignalHead[];
  /** 看得见灯头的正面；背对画面时只有黑色的灯箱。 */
  readonly isFacingViewer: boolean;
}

export function createSignalPost(
  pole: SignalPole,
  kind: RoadKind,
  { through, left }: ApproachSignal,
): SignalPost {
  const { base, inward, reach, travel } = pole;
  const overAt = (extent: number): WorldPoint => {
    const { x, y } = surfaceToWorld({
      x: base.x + inward.x * extent,
      y: base.y + inward.y * extent,
      z: base.z,
    });
    return { x, y: y - POLE_HEIGHT };
  };
  const extents = ROAD_SECTION[kind].laneCenters.map((lane) => reach - lane);
  return {
    base,
    foot: surfaceToWorld(base),
    top: overAt(0),
    armEnd: overAt(Math.max(MIN_ARM, ...extents)),
    heads: extents.map((extent, lane) => ({
      at: overAt(extent),
      light: lane === 0 ? through : (left ?? through),
    })),
    isFacingViewer: travel.x + travel.y < -FACING_LIMIT,
  };
}

/** 画一根灯杆；`lensOf` 取灯头正面的小图，灯变色时只换小图的内容，不用重画。 */
export function drawSignalPost(
  g: Graphics,
  { foot, top, armEnd, heads, isFacingViewer }: SignalPost,
  lensOf: (light: LightWindow) => Texture,
): void {
  const { width, height } = LAMP_BOX;
  g.moveTo(foot.x, foot.y).lineTo(top.x, top.y).lineTo(armEnd.x, armEnd.y);
  g.stroke({ color: LAMP_COLOR.pole, width: POLE_WIDTH, cap: 'round', join: 'round' });
  for (const { at } of heads) {
    g.roundRect(at.x - width / 2, at.y, width, height, BOX_RADIUS);
  }
  g.fill({ color: LAMP_COLOR.box });
  if (!isFacingViewer) return;
  for (const { at, light } of heads) {
    g.texture(lensOf(light), 0xffffff, at.x - width / 2, at.y, width, height);
  }
}
