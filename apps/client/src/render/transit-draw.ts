/** 公交线、地铁线、站牌和站上小图标的画法。 */

import type { FlowTier, TransitMode } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import { TILE_H, type WorldPoint } from './map-camera';
import { tilesToWorldPath, traceDashedPath, tracePath } from './path-geometry';

/** 十二种线路颜色。 */
const TRANSIT_LINE_COLORS = [
  0xf08c2e, 0x7a4fd0, 0x2f86d6, 0x2fa866, 0xd94a6a, 0x16a3a8, 0xb8862b, 0x9a3fa8, 0x5a7d2a,
  0xc7502e, 0x3d5bb8, 0x8a5a44,
] as const;

/** 从第几种颜色开始数：公交 1 号线是橙色，地铁 1 号线是紫色，编号相同也分得开。 */
const FIRST_COLOR: Readonly<Record<TransitMode, number>> = { bus: 0, metro: 1 };

const MARK_COLOR = {
  white: 0xffffff,
  ink: 0x1d2b38,
  danger: 0xd2473a,
  muted: 0x8c97a1,
} as const;

const RIBBON_WIDTH: Readonly<Record<TransitMode, number>> = { bus: 5, metro: 7 };
/** 公交客流三档的线宽。 */
const USAGE_WIDTH: Readonly<Record<FlowTier, number>> = { 0: 3, 1: 6, 2: 10 };
const RIBBON_OUTLINE = 2.6;
/** 站牌离地面多高，牌面多大。 */
const STOP_SIGN_LIFT = 15;
const STOP_SIGN_SIZE = 12;
/** 断链图标画在站上方多高。 */
const BROKEN_LINK_LIFT = 30;

/** 地铁站占 2×2 格，线按锚点格记；画的时候往下移半格，正好穿过占地中心。 */
export const METRO_PATH_LIFT = -TILE_H / 2;

/** 地铁线的折线，穿过各站占地的中心。 */
export function metroTilesToWorldPath(
  terrain: TerrainData,
  tiles: ArrayLike<number>,
): WorldPoint[] {
  return tilesToWorldPath(terrain, tiles, () => METRO_PATH_LIFT);
}

/** 一条线的颜色；地图、线路牌和气泡共用。 */
export function transitLineColorOf(line: {
  readonly mode: TransitMode;
  readonly colorIndex: number;
}): number {
  const index = (line.colorIndex + FIRST_COLOR[line.mode]) % TRANSIT_LINE_COLORS.length;
  return TRANSIT_LINE_COLORS[index] ?? TRANSIT_LINE_COLORS[0];
}

/** 地图上线的颜色；暂停的线画成灰色。 */
export function resolveRibbonColor(line: {
  readonly mode: TransitMode;
  readonly colorIndex: number;
  readonly suspended: boolean;
}): number {
  return line.suspended ? MARK_COLOR.muted : transitLineColorOf(line);
}

/** 一条线怎么画。 */
export interface RibbonStyle {
  readonly mode: TransitMode;
  readonly color: number;
  readonly alpha?: number;
  /** 按客流画粗细时的档位。 */
  readonly tier?: FlowTier;
}

/** 画一条带白边的线；地铁中间再加白色虚线。 */
export function drawTransitRibbon(
  g: Graphics,
  points: readonly WorldPoint[],
  { mode, color, alpha = 1, tier }: RibbonStyle,
): void {
  const width = tier === undefined ? RIBBON_WIDTH[mode] : USAGE_WIDTH[tier];
  tracePath(g, points);
  g.stroke({
    color: MARK_COLOR.white,
    width: width + RIBBON_OUTLINE,
    alpha,
    cap: 'round',
    join: 'round',
  });
  tracePath(g, points);
  g.stroke({ color, width, alpha, cap: 'round', join: 'round' });
  if (mode !== 'metro') return;
  traceDashedPath(g, points, 6, 6);
  g.stroke({ color: MARK_COLOR.white, width: 1.4, alpha });
}

/** 白色圆角站牌，牌上是公交车图标。 */
export function drawBusStopSign(g: Graphics, ground: WorldPoint, color: number): void {
  const { x } = ground;
  const y = ground.y - STOP_SIGN_LIFT;
  const half = STOP_SIGN_SIZE / 2;
  g.rect(x - 0.8, y, 1.6, STOP_SIGN_LIFT).fill({ color: MARK_COLOR.ink });
  g.roundRect(x - half, y - half, STOP_SIGN_SIZE, STOP_SIGN_SIZE, 3)
    .fill({ color: MARK_COLOR.white })
    .stroke({ color, width: 1.6 });
  g.roundRect(x - 3.4, y - 3.4, 6.8, 5.8, 1.2).fill({ color });
  g.rect(x - 2.4, y - 2.4, 4.8, 2).fill({ color: MARK_COLOR.white });
  g.circle(x - 1.9, y + 2.8, 1).fill({ color: MARK_COLOR.ink });
  g.circle(x + 1.9, y + 2.8, 1).fill({ color: MARK_COLOR.ink });
}

/** 白色圆盘地铁站；换乘站的圆盘更大，里面多一圈。 */
export function drawMetroStationDisc(
  g: Graphics,
  { x, y }: WorldPoint,
  { color, isInterchange }: { readonly color: number; readonly isInterchange: boolean },
): void {
  const radius = isInterchange ? 9 : 6.5;
  g.circle(x, y, radius)
    .fill({ color: MARK_COLOR.white })
    .stroke({ color: MARK_COLOR.ink, width: 2 });
  if (isInterchange) g.circle(x, y, 4.6).stroke({ color, width: 2.2 });
}

/** 站上方的断链图标：红圈里两截断开的链环。 */
export function drawBrokenLinkIcon(g: Graphics, station: WorldPoint): void {
  const { x } = station;
  const y = station.y - BROKEN_LINK_LIFT;
  g.circle(x, y, 8)
    .fill({ color: MARK_COLOR.danger })
    .stroke({ color: MARK_COLOR.white, width: 1.6 });
  g.roundRect(x - 5.6, y - 2, 4.4, 4, 2).stroke({ color: MARK_COLOR.white, width: 1.3 });
  g.roundRect(x + 1.2, y - 2, 4.4, 4, 2).stroke({ color: MARK_COLOR.white, width: 1.3 });
  g.moveTo(x - 0.8, y + 3.4).lineTo(x + 0.8, y - 3.4);
  g.stroke({ color: MARK_COLOR.white, width: 1.1 });
}

/** 不能放的地方画的禁止图标。 */
export function drawProhibitedIcon(g: Graphics, { x, y }: WorldPoint): void {
  g.circle(x, y, 8)
    .fill({ color: MARK_COLOR.white, alpha: 0.94 })
    .stroke({ color: MARK_COLOR.danger, width: 2.6 });
  g.moveTo(x - 5, y - 5)
    .lineTo(x + 5, y + 5)
    .stroke({ color: MARK_COLOR.danger, width: 2.6 });
}
