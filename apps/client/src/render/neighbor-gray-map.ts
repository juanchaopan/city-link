import { type EdgeDirection, type NeighborTrunkLine, SYSTEM_AVATARS } from '@city-link/protocol';
import { decodeSurfaceWater, WATER_NONE, WATER_RIVER, WATER_SEA } from '@city-link/terrain/codec';
import {
  BufferImageSource,
  Container,
  type FederatedPointerEvent,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  Texture,
} from 'pixi.js';
import type { DownsampledTerrain, NeighborMapEntry } from '../game/neighbor-loader';
import {
  MAP_SIZE,
  type MapCamera,
  type ScreenPoint,
  TILE_W,
  type TilePoint,
  tileToWorld,
  type WorldPoint,
} from './map-camera';
import { TAP_SLOP_PX } from './map-gesture';
import {
  adjustBrightness,
  type DiamondPixelTarget,
  fillIsoDiamond,
  fillIsoLowerHalf,
  sampleTileElevation,
  type TileElevationSample,
} from './terrain-raster';

/** 四邻相对本城 [0..256, 0..256] 的格坐标偏移，保证四条共享边无缝贴合。 */
export const NEIGHBOR_TILE_OFFSETS: Record<EdgeDirection, TilePoint> = {
  N: { tx: 0, ty: -MAP_SIZE },
  E: { tx: MAP_SIZE, ty: 0 },
  S: { tx: 0, ty: MAP_SIZE },
  W: { tx: -MAP_SIZE, ty: 0 },
};

const GRAY_TILE_H = 4;
const GRAY_TILE_W = GRAY_TILE_H * 2;
const GRAY_TOP_PAD = 4;
const GRAY_SLAB_DEPTH = 4;
const GRAY_ELEV_STEP = 0.75;

const GRAY_LAND_LEVELS = [0xc9ced1, 0xbfc5c9, 0xb3babf, 0xa6aeb4, 0x99a2a9] as const;
const GRAY_CLIFF_COLOR = 0x7e868c;
const GRAY_RIVER_NAV = 0x9cb3c4;
const GRAY_RIVER_PLAIN = 0x92a9b9;
const GRAY_LAKE = 0x879eae;
const GRAY_SEA = 0x7c93a3;

const PLACEHOLDER_FILL = 0xc6cbcf;
const PLACEHOLDER_STROKE = 0x9ea7ad;
const BORDER_DIVIDER_COLOR = 0x8c99a0;
const HALF_LIMIT_DASH_COLOR = 0xd9be6c;

const HIGHWAY_BASE_COLOR = 0x7b8186;
const HIGHWAY_CENTER_COLOR = 0xcbd1d5;
const RAIL_BASE_COLOR = 0x5c6268;
const RAIL_SLEEPER_COLOR = 0xe8ecef;

/** 单个邻居干线渲染总点数硬上限与铁路轨枕虚线总段数硬上限（客户端纵深防御）。 */
export const MAX_RENDER_TRUNK_POINTS = 1024;
export const MAX_RAIL_SLEEPERS_PER_NEIGHBOR = 2000;

const RAIL_SLEEPER_DASH_LENGTH = 16;
const RAIL_SLEEPER_DASH_GAP = 20;

const BADGE_BG_OCCUPIED = 0x1e3f4d;
const BADGE_STROKE_OCCUPIED = 0xe9c46a;
const BADGE_BG_EMPTY = 0x3b4d56;
const BADGE_STROKE_EMPTY = 0xa3b3bc;
const BADGE_TEXT_COLOR = 0xffffff;
const BADGE_EMPTY_TEXT_COLOR = 0xdde6ea;
const SPROUT_BG_COLOR = 0x2f6e3f;
const SPROUT_TEXT_COLOR = 0xb9f5a0;
const BADGE_MIN_TOUCH_H = 44;
const BADGE_OFFSCREEN_MARGIN = 140;

const AVATAR_COLORS = [
  0xdba66e, 0x88b4c4, 0xe0aa63, 0x6f8da6, 0x9fa8ad, 0xd98757, 0xd9b8b8, 0xc78f5c, 0x8d959b,
  0x91b0ba, 0xc49c6e, 0x6e9bc2,
] as const;

const RENDER_FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

export interface NeighborGrayRaster {
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly worldScale: number;
}

export interface NeighborGrayMapOptions {
  readonly onTapNeighbor?: (entry: NeighborMapEntry, anchorScreenPos: ScreenPoint) => void;
  readonly isOverlayOpen?: () => boolean;
  readonly isInteractionDisabled?: () => boolean;
  readonly onDismissOverlay?: () => void;
  readonly onBadgePointerHandled?: (pointerId: number) => void;
  readonly now?: () => number;
}

interface RenderedNeighborSlot {
  readonly key: string;
  readonly entry: NeighborMapEntry;
  readonly worldContainer: Container;
  readonly texture: Texture | null;
  readonly badge: Container;
  readonly cancelBadgePointer: (pointerId: number | null) => void;
  readonly centerWorld: WorldPoint;
}

/** 获取指定方向邻居的格坐标偏移。 */
export function getNeighborTileOffset(edge: EdgeDirection): TilePoint {
  return NEIGHBOR_TILE_OFFSETS[edge];
}

/** 将邻居城市内部格坐标 (0..256) 换算为本城统一等距世界坐标。 */
export function neighborTileToWorld(
  edge: EdgeDirection,
  tx: number,
  ty: number,
  height = 0,
): WorldPoint {
  const offset = NEIGHBOR_TILE_OFFSETS[edge];
  return tileToWorld(offset.tx + tx, offset.ty + ty, height);
}

/** 计算指定方向邻居中心 (128, 128) 在世界坐标系中的锚点。 */
export function getNeighborCenterWorld(edge: EdgeDirection): WorldPoint {
  return neighborTileToWorld(edge, MAP_SIZE / 2, MAP_SIZE / 2, 0);
}

function resolveGrayWaterColor(water: number, navigable: boolean, dx: number, dy: number): number {
  if (water === WATER_RIVER) {
    const base = navigable ? GRAY_RIVER_NAV : GRAY_RIVER_PLAIN;
    return adjustBrightness(base, ((dx + dy) & 1) === 0 ? 5 : -4);
  }
  if (water === WATER_SEA) return GRAY_SEA;
  return GRAY_LAKE;
}

function resolveGrayTileColor(
  water: number,
  navigable: boolean,
  elevation: TileElevationSample,
  dx: number,
  dy: number,
): number {
  if (water !== WATER_NONE) {
    return resolveGrayWaterColor(water, navigable, dx, dy);
  }

  const idx = Math.max(0, Math.min(GRAY_LAND_LEVELS.length - 1, Math.round(elevation.avgH)));
  let color: number = GRAY_LAND_LEVELS[idx] ?? GRAY_LAND_LEVELS[0];
  color = adjustBrightness(color, ((dx ^ dy) & 1) === 0 ? 7 : -7);
  if (elevation.slopeMode !== 0) {
    color = adjustBrightness(color, elevation.slopeMode > 0 ? 8 : -10);
  }
  return color;
}

/**
 * 纯函数将 4 倍降采样后的 64×64 邻居地形光栅化为灰阶低饱和菱形 RGBA 缓冲。
 * 陆地采用中性灰阶与轻度格子质感（不画绿地与建筑），河流/湖/海采用低饱和灰蓝色。
 */
export function rasterizeGrayNeighborTerrain(downsampled: DownsampledTerrain): NeighborGrayRaster {
  const size = downsampled.size;
  const width = size * GRAY_TILE_W;
  const height = GRAY_TOP_PAD + size * GRAY_TILE_H + GRAY_SLAB_DEPTH;
  const originX = width / 2;
  const originY = GRAY_TOP_PAD;
  const pixels = new Uint8Array(width * height * 4);

  const target: DiamondPixelTarget = {
    pixels,
    strideWidth: width,
    clipX0: 0,
    clipY0: 0,
    clipX1: width,
    clipY1: height,
  };
  const vertexStride = size + 1;
  const halfW = GRAY_TILE_H;
  const halfH = GRAY_TILE_H >> 1;
  const sample: TileElevationSample = { climate: downsampled.climate, avgH: 0, slopeMode: 0 };

  for (let dy = 0; dy < size; dy += 1) {
    const rowOffset = dy * size;
    for (let dx = 0; dx < size; dx += 1) {
      sampleTileElevation(downsampled.heights, vertexStride, dx, dy, sample);
      const surfaceByte = downsampled.surface[rowOffset + dx] ?? 0;
      const water = decodeSurfaceWater(surfaceByte);
      const nav = (downsampled.navigable[rowOffset + dx] ?? 0) !== 0;
      const rgb = resolveGrayTileColor(water, nav, sample, dx, dy);

      const topX = originX + (dx - dy) * halfW;
      const topY = originY + (dx + dy) * halfH - Math.round(sample.avgH * GRAY_ELEV_STEP);
      if (sample.avgH > 0) {
        fillIsoLowerHalf(target, topX, topY + 1, GRAY_TILE_H, GRAY_CLIFF_COLOR);
      }
      fillIsoDiamond(target, topX, topY, GRAY_TILE_H, rgb);
    }
  }

  return {
    pixels,
    width,
    height,
    originX,
    originY,
    worldScale: (MAP_SIZE * TILE_W) / width,
  };
}

function appendDashedSegmentPath(
  g: Graphics,
  a: WorldPoint,
  b: WorldPoint,
  dash: { length: number; gap: number; maxCount?: number },
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const total = Math.hypot(dx, dy);
  const limit = dash.maxCount ?? Number.POSITIVE_INFINITY;
  if (total < 1 || limit <= 0) return 0;

  const ux = dx / total;
  const uy = dy / total;
  const stride = dash.length + dash.gap;
  let count = 0;
  for (let dist = 0; dist < total && count < limit; dist += stride) {
    const end = Math.min(total, dist + dash.length);
    g.moveTo(a.x + ux * dist, a.y + uy * dist).lineTo(a.x + ux * end, a.y + uy * end);
    count += 1;
  }
  return count;
}

function drawDashedSegment(
  g: Graphics,
  a: WorldPoint,
  b: WorldPoint,
  dash: { length: number; gap: number; color: number; width: number; alpha?: number },
): void {
  const drawn = appendDashedSegmentPath(g, a, b, dash);
  if (drawn > 0) {
    g.stroke({ color: dash.color, width: dash.width, alpha: dash.alpha ?? 1, cap: 'butt' });
  }
}

function drawPolyline(g: Graphics, points: readonly WorldPoint[]): void {
  const first = points[0];
  if (!first) return;
  g.moveTo(first.x, first.y);
  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i];
    if (pt) g.lineTo(pt.x, pt.y);
  }
}

export interface TrunkLineRenderStyle {
  readonly highwayBaseColor: number;
  readonly highwayBaseWidth: number;
  readonly highwayCenterColor: number;
  readonly highwayCenterWidth: number;
  readonly railBaseColor: number;
  readonly railBaseWidth: number;
  readonly railSleeperColor: number;
  readonly railSleeperWidth: number;
  readonly sleeperDashLength?: number;
  readonly sleeperDashGap?: number;
}

const NEIGHBOR_TRUNK_LINE_STYLE: TrunkLineRenderStyle = {
  highwayBaseColor: HIGHWAY_BASE_COLOR,
  highwayBaseWidth: 50,
  highwayCenterColor: HIGHWAY_CENTER_COLOR,
  highwayCenterWidth: 8,
  railBaseColor: RAIL_BASE_COLOR,
  railBaseWidth: 26,
  railSleeperColor: RAIL_SLEEPER_COLOR,
  railSleeperWidth: 10,
  sleeperDashLength: RAIL_SLEEPER_DASH_LENGTH,
  sleeperDashGap: RAIL_SLEEPER_DASH_GAP,
};

function drawAllRailSleepers(
  g: Graphics,
  railPolylines: readonly (readonly WorldPoint[])[],
  maxSleepers: number,
  style: Pick<
    TrunkLineRenderStyle,
    'railSleeperColor' | 'railSleeperWidth' | 'sleeperDashLength' | 'sleeperDashGap'
  >,
): void {
  const dashLength = style.sleeperDashLength ?? RAIL_SLEEPER_DASH_LENGTH;
  const dashGap = style.sleeperDashGap ?? RAIL_SLEEPER_DASH_GAP;
  let remaining = maxSleepers;
  let drawnTotal = 0;

  for (const worldPts of railPolylines) {
    for (let i = 0; i < worldPts.length - 1 && remaining > 0; i += 1) {
      const a = worldPts[i];
      const b = worldPts[i + 1];
      if (!a || !b) continue;
      const drawn = appendDashedSegmentPath(g, a, b, {
        length: dashLength,
        gap: dashGap,
        maxCount: remaining,
      });
      drawnTotal += drawn;
      remaining -= drawn;
    }
    if (remaining <= 0) break;
  }

  if (drawnTotal > 0) {
    g.stroke({ color: style.railSleeperColor, width: style.railSleeperWidth, cap: 'butt' });
  }
}

function strokeSingleTrunkPolyline(
  g: Graphics,
  kind: NeighborTrunkLine['kind'],
  worldPts: readonly WorldPoint[],
  style: TrunkLineRenderStyle,
  railPolylines: WorldPoint[][],
): void {
  if (kind === 'highway') {
    drawPolyline(g, worldPts);
    g.stroke({
      color: style.highwayBaseColor,
      width: style.highwayBaseWidth,
      cap: 'round',
      join: 'round',
    });
    drawPolyline(g, worldPts);
    g.stroke({
      color: style.highwayCenterColor,
      width: style.highwayCenterWidth,
      cap: 'round',
      join: 'round',
    });
    return;
  }
  drawPolyline(g, worldPts);
  g.stroke({
    color: style.railBaseColor,
    width: style.railBaseWidth,
    cap: 'butt',
    join: 'miter',
  });
  railPolylines.push([...worldPts]);
}

/** 绘制高速与铁路干线：强制总点数与轨枕段数硬上限，并将全部轨枕虚线合并为单次 stroke。 */
export function drawTrunkLines(
  g: Graphics,
  lines: readonly NeighborTrunkLine[],
  projectTilePoint: (tx: number, ty: number) => WorldPoint,
  style: TrunkLineRenderStyle,
): void {
  let remainingPoints = MAX_RENDER_TRUNK_POINTS;
  const railPolylines: WorldPoint[][] = [];

  for (const line of lines) {
    if (line.points.length < 2) continue;
    if (remainingPoints < 2) break;
    const takeCount = Math.min(line.points.length, remainingPoints);
    remainingPoints -= takeCount;

    const worldPts: WorldPoint[] = [];
    for (let i = 0; i < takeCount; i += 1) {
      const pt = line.points[i];
      if (pt) worldPts.push(projectTilePoint(pt.x, pt.y));
    }
    if (worldPts.length < 2) continue;
    strokeSingleTrunkPolyline(g, line.kind, worldPts, style, railPolylines);
  }

  if (railPolylines.length > 0) {
    drawAllRailSleepers(g, railPolylines, MAX_RAIL_SLEEPERS_PER_NEIGHBOR, style);
  }
}

/** 绘制单邻高速与铁路干线：强制总点数与轨枕段数硬上限，并将整邻全部轨枕虚线合并为单次 stroke。 */
export function drawNeighborTrunkLines(
  g: Graphics,
  edge: EdgeDirection,
  lines: readonly NeighborTrunkLine[],
): void {
  drawTrunkLines(
    g,
    lines,
    (tx, ty) => neighborTileToWorld(edge, tx + 0.5, ty + 0.5, 0),
    NEIGHBOR_TRUNK_LINE_STYLE,
  );
}

function resolveBorderEndpoints(edge: EdgeDirection): {
  sharedA: WorldPoint;
  sharedB: WorldPoint;
  midA: WorldPoint;
  midB: WorldPoint;
} {
  const half = MAP_SIZE / 2;
  if (edge === 'N') {
    return {
      sharedA: tileToWorld(0, 0),
      sharedB: tileToWorld(MAP_SIZE, 0),
      midA: tileToWorld(0, -half),
      midB: tileToWorld(MAP_SIZE, -half),
    };
  }
  if (edge === 'E') {
    return {
      sharedA: tileToWorld(MAP_SIZE, 0),
      sharedB: tileToWorld(MAP_SIZE, MAP_SIZE),
      midA: tileToWorld(MAP_SIZE + half, 0),
      midB: tileToWorld(MAP_SIZE + half, MAP_SIZE),
    };
  }
  if (edge === 'S') {
    return {
      sharedA: tileToWorld(0, MAP_SIZE),
      sharedB: tileToWorld(MAP_SIZE, MAP_SIZE),
      midA: tileToWorld(0, MAP_SIZE + half),
      midB: tileToWorld(MAP_SIZE, MAP_SIZE + half),
    };
  }
  return {
    sharedA: tileToWorld(0, 0),
    sharedB: tileToWorld(0, MAP_SIZE),
    midA: tileToWorld(-half, 0),
    midB: tileToWorld(-half, MAP_SIZE),
  };
}

function drawNeighborGuides(g: Graphics, edge: EdgeDirection): void {
  const { sharedA, sharedB, midA, midB } = resolveBorderEndpoints(edge);
  g.moveTo(sharedA.x, sharedA.y)
    .lineTo(sharedB.x, sharedB.y)
    .stroke({ color: BORDER_DIVIDER_COLOR, width: 10, alpha: 0.72 });
  drawDashedSegment(g, midA, midB, {
    length: 56,
    gap: 40,
    color: HALF_LIMIT_DASH_COLOR,
    width: 12,
    alpha: 0.65,
  });
}

function drawPlaceholderDiamond(g: Graphics, edge: EdgeDirection): void {
  const top = neighborTileToWorld(edge, 0, 0);
  const right = neighborTileToWorld(edge, MAP_SIZE, 0);
  const bottom = neighborTileToWorld(edge, MAP_SIZE, MAP_SIZE);
  const left = neighborTileToWorld(edge, 0, MAP_SIZE);
  g.poly([top.x, top.y, right.x, right.y, bottom.x, bottom.y, left.x, left.y])
    .fill(PLACEHOLDER_FILL)
    .stroke({ color: PLACEHOLDER_STROKE, width: 6 });
}

/** 按头像编号解析系统头像的底色与首字标识，供邻居名牌与邻居气泡共用。 */
export function resolveAvatarLabel(avatarId: number): { color: number; initial: string } {
  const idx = Math.max(0, Math.min(SYSTEM_AVATARS.length - 1, avatarId - 1));
  const avatar = SYSTEM_AVATARS[idx];
  const color = AVATAR_COLORS[idx] ?? AVATAR_COLORS[0];
  return { color, initial: avatar ? avatar.name.slice(0, 1) : '邻' };
}

type BadgeTapOptions = Pick<
  NeighborGrayMapOptions,
  | 'onTapNeighbor'
  | 'isOverlayOpen'
  | 'isInteractionDisabled'
  | 'onDismissOverlay'
  | 'onBadgePointerHandled'
>;

function dispatchBadgeTap(
  badge: Container,
  entry: NeighborMapEntry,
  options: BadgeTapOptions,
  context: { readonly pointerId: number; readonly hadOverlay: boolean },
): void {
  options.onBadgePointerHandled?.(context.pointerId);
  if (context.hadOverlay || options.isOverlayOpen?.()) {
    options.onDismissOverlay?.();
    return;
  }
  options.onTapNeighbor?.(entry, { x: badge.x, y: badge.y });
}

function bindBadgeTap(
  badge: Container,
  entry: NeighborMapEntry,
  options: BadgeTapOptions,
): (pointerId: number | null) => void {
  if (!options.onTapNeighbor && !options.onDismissOverlay) {
    return () => undefined;
  }
  let activePointerId: number | null = null;
  let downX = 0;
  let downY = 0;
  let maxTravelPx = 0;
  let startedWithOverlayOpen = false;

  const reset = (pointerId: number | null) => {
    if (pointerId !== null && pointerId !== activePointerId) return;
    activePointerId = null;
    maxTravelPx = 0;
    startedWithOverlayOpen = false;
  };

  badge.on('pointerdown', (event: FederatedPointerEvent) => {
    if (options.isInteractionDisabled?.() || activePointerId !== null) return;
    activePointerId = event.pointerId;
    downX = event.global.x;
    downY = event.global.y;
    maxTravelPx = 0;
    startedWithOverlayOpen = options.isOverlayOpen?.() ?? false;
  });

  badge.on('globalpointermove', (event: FederatedPointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    const dist = Math.hypot(event.global.x - downX, event.global.y - downY);
    if (dist > maxTravelPx) maxTravelPx = dist;
  });

  badge.on('pointerup', (event: FederatedPointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    const dist = Math.max(maxTravelPx, Math.hypot(event.global.x - downX, event.global.y - downY));
    const hadOverlay = startedWithOverlayOpen;
    reset(null);
    if (dist > TAP_SLOP_PX || options.isInteractionDisabled?.()) return;
    event.stopPropagation();
    dispatchBadgeTap(badge, entry, options, { pointerId: event.pointerId, hadOverlay });
  });

  badge.on('pointerupoutside', (event: FederatedPointerEvent) => {
    reset(event.pointerId);
  });
  badge.on('pointercancel', (event: FederatedPointerEvent) => {
    reset(event.pointerId);
  });
  return reset;
}

function createEmptyNeighborBadge(
  entry: NeighborMapEntry,
  tapOptions: BadgeTapOptions,
): { readonly badge: Container; readonly cancelBadgePointer: (pointerId: number | null) => void } {
  const root = new Container();
  root.label = `neighbor-badge-${entry.edge}`;
  const label = new Text({
    text: '空白',
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 13,
      fontWeight: 'bold',
      fill: BADGE_EMPTY_TEXT_COLOR,
      padding: 4,
    },
  });
  const pillW = Math.max(58, Math.ceil(label.width) + 24);
  const pillH = 28;
  const bg = new Graphics()
    .roundRect(-pillW / 2, -pillH / 2, pillW, pillH, pillH / 2)
    .fill({ color: BADGE_BG_EMPTY, alpha: 0.9 })
    .stroke({ color: BADGE_STROKE_EMPTY, width: 1.5 });
  root.addChild(bg);

  label.anchor.set(0.5, 0.5);
  root.addChild(label);

  root.eventMode = 'static';
  root.cursor = 'pointer';
  root.hitArea = new Rectangle(
    -Math.max(pillW, BADGE_MIN_TOUCH_H) / 2,
    -BADGE_MIN_TOUCH_H / 2,
    Math.max(pillW, BADGE_MIN_TOUCH_H),
    BADGE_MIN_TOUCH_H,
  );
  const cancelBadgePointer = bindBadgeTap(root, entry, tapOptions);
  return { badge: root, cancelBadgePointer };
}

function addSproutTag(root: Container, centerX: number): void {
  const sproutBg = new Graphics()
    .circle(centerX, 0, 11)
    .fill(SPROUT_BG_COLOR)
    .stroke({ color: SPROUT_TEXT_COLOR, width: 1 });
  const sproutText = new Text({
    text: '芽',
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 12,
      fontWeight: 'bold',
      fill: SPROUT_TEXT_COLOR,
      padding: 2,
    },
  });
  sproutText.anchor.set(0.5, 0.5);
  sproutText.position.set(centerX, 0);
  root.addChild(sproutBg, sproutText);
}

function addAvatarMedallion(
  root: Container,
  avatarId: number,
  centerX: number,
  radius: number,
): void {
  const avatarMeta = resolveAvatarLabel(avatarId);
  const avatarRing = new Graphics()
    .circle(centerX, 0, radius)
    .fill(avatarMeta.color)
    .stroke({ color: BADGE_STROKE_OCCUPIED, width: 2.5 });
  const avatarText = new Text({
    text: avatarMeta.initial,
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 14,
      fontWeight: 'bold',
      fill: BADGE_BG_OCCUPIED,
      padding: 4,
    },
  });
  avatarText.anchor.set(0.5, 0.5);
  avatarText.position.set(centerX, 0);
  root.addChild(avatarRing, avatarText);
}

function createOccupiedNeighborBadge(
  entry: NeighborMapEntry,
  isProtected: boolean,
  tapOptions: BadgeTapOptions,
): { readonly badge: Container; readonly cancelBadgePointer: (pointerId: number | null) => void } {
  const city = entry.city;
  if (!city) return createEmptyNeighborBadge(entry, tapOptions);

  const root = new Container();
  root.label = `neighbor-badge-${entry.edge}`;

  const title = new Text({
    text: `${city.name} · Lv${String(city.level)}`,
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 14,
      fontWeight: 'bold',
      fill: BADGE_TEXT_COLOR,
      padding: 4,
    },
  });
  const avatarRadius = 18;
  const sproutWidth = isProtected ? 26 : 0;
  const pillH = 34;
  const pillW = avatarRadius * 2 + Math.ceil(title.width) + 22 + sproutWidth;
  const leftX = -pillW / 2;

  const pill = new Graphics()
    .roundRect(leftX + 10, -pillH / 2, pillW - 10, pillH, pillH / 2)
    .fill({ color: BADGE_BG_OCCUPIED, alpha: 0.95 })
    .stroke({ color: BADGE_STROKE_OCCUPIED, width: 2 });
  root.addChild(pill);

  addAvatarMedallion(root, city.avatarId, leftX + avatarRadius, avatarRadius);

  title.anchor.set(0, 0.5);
  title.position.set(leftX + avatarRadius * 2 + 8, 0);
  root.addChild(title);

  if (isProtected) {
    addSproutTag(root, leftX + pillW - 14);
  }

  const touchW = Math.max(pillW, BADGE_MIN_TOUCH_H);
  root.eventMode = 'static';
  root.cursor = 'pointer';
  root.hitArea = new Rectangle(-touchW / 2, -BADGE_MIN_TOUCH_H / 2, touchW, BADGE_MIN_TOUCH_H);
  const cancelBadgePointer = bindBadgeTap(root, entry, tapOptions);
  return { badge: root, cancelBadgePointer };
}

function buildEntryCacheKey(entry: NeighborMapEntry, isProtected: boolean): string {
  const cityKey = entry.city
    ? `${entry.city.cityId}:${entry.city.name}:${String(entry.city.level)}:${String(entry.city.avatarId)}:${String(entry.city.trunkLines.length)}:${String(isProtected)}`
    : 'empty';
  return `${entry.edge}:${entry.slotId}:${entry.status}:${entry.terrainStatus}:${entry.terrain ? 't' : 'n'}:${cityKey}`;
}

function buildRenderedSlot(
  entry: NeighborMapEntry,
  key: string,
  isProtected: boolean,
  tapOptions: BadgeTapOptions,
): RenderedNeighborSlot {
  const worldContainer = new Container();
  worldContainer.label = `neighbor-world-${entry.edge}`;
  let texture: Texture | null = null;

  if (entry.terrain) {
    const raster = rasterizeGrayNeighborTerrain(entry.terrain);
    const source = new BufferImageSource({
      resource: raster.pixels,
      width: raster.width,
      height: raster.height,
      format: 'rgba8unorm',
      scaleMode: 'linear',
    });
    texture = new Texture({ source });
    const sprite = new Sprite(texture);
    const originWorld = neighborTileToWorld(entry.edge, 0, 0, 0);
    sprite.position.set(
      originWorld.x - raster.originX * raster.worldScale,
      originWorld.y - raster.originY * raster.worldScale,
    );
    sprite.scale.set(raster.worldScale, raster.worldScale);
    worldContainer.addChild(sprite);
  } else {
    const placeholder = new Graphics();
    drawPlaceholderDiamond(placeholder, entry.edge);
    worldContainer.addChild(placeholder);
  }

  const overlay = new Graphics();
  if (entry.status === 'occupied' && entry.city && entry.city.trunkLines.length > 0) {
    drawNeighborTrunkLines(overlay, entry.edge, entry.city.trunkLines);
  }
  drawNeighborGuides(overlay, entry.edge);
  worldContainer.addChild(overlay);

  const badgeResult =
    entry.status === 'occupied' && entry.city
      ? createOccupiedNeighborBadge(entry, isProtected, tapOptions)
      : createEmptyNeighborBadge(entry, tapOptions);

  return {
    key,
    entry,
    worldContainer,
    texture,
    badge: badgeResult.badge,
    cancelBadgePointer: badgeResult.cancelBadgePointer,
    centerWorld: getNeighborCenterWorld(entry.edge),
  };
}

function destroyRenderedSlot(slot: RenderedNeighborSlot): void {
  slot.worldContainer.removeFromParent();
  slot.worldContainer.destroy({ children: true, texture: false });
  slot.texture?.destroy(true);
  slot.badge.removeFromParent();
  slot.badge.destroy({ children: true });
}

/** 地图四邻 4 倍降采样灰色画面（G4）与屏幕空间邻居名牌浮标管理器。 */
export class NeighborGrayMap {
  readonly worldLayer = new Container();
  readonly badgeLayer = new Container();
  private readonly tapOptions: BadgeTapOptions;
  private readonly now: () => number;
  private readonly slots = new Map<EdgeDirection, RenderedNeighborSlot>();
  private destroyed = false;

  constructor(options: NeighborGrayMapOptions = {}) {
    this.tapOptions = {
      onTapNeighbor: options.onTapNeighbor,
      isOverlayOpen: options.isOverlayOpen,
      isInteractionDisabled: options.isInteractionDisabled,
      onDismissOverlay: options.onDismissOverlay,
      onBadgePointerHandled: options.onBadgePointerHandled,
    };
    this.now = options.now ?? (() => Date.now());
  }

  private upsertSlot(entry: NeighborMapEntry, nowMs: number): void {
    const isProtected =
      entry.status === 'occupied' && entry.city !== undefined && entry.city.protectedUntil > nowMs;
    const nextKey = buildEntryCacheKey(entry, isProtected);
    const existing = this.slots.get(entry.edge);
    if (
      existing?.key === nextKey &&
      existing.entry.terrain === entry.terrain &&
      existing.entry.city === entry.city
    ) {
      return;
    }
    if (existing) {
      destroyRenderedSlot(existing);
    }
    const rendered = buildRenderedSlot(entry, nextKey, isProtected, this.tapOptions);
    this.slots.set(entry.edge, rendered);
    this.worldLayer.addChild(rendered.worldContainer);
    this.badgeLayer.addChild(rendered.badge);
  }

  /** 复位指定指针（或全部指针）在邻居名牌上的按压跟踪态。 */
  cancelPointer(pointerId: number | null): void {
    if (this.destroyed) return;
    for (const slot of this.slots.values()) {
      slot.cancelBadgePointer(pointerId);
    }
  }

  /** 更新最多 4 个相邻位置的数据，按需增量重建变更方向的灰阶纹理、干线与浮标。 */
  setNeighbors(entries: readonly NeighborMapEntry[]): void {
    if (this.destroyed) return;
    const nowMs = this.now();
    const activeEdges = new Set<EdgeDirection>();

    for (const entry of entries) {
      activeEdges.add(entry.edge);
      this.upsertSlot(entry, nowMs);
    }

    for (const [edge, slot] of this.slots) {
      if (!activeEdges.has(edge)) {
        destroyRenderedSlot(slot);
        this.slots.delete(edge);
      }
    }
  }

  /** 根据当前镜头将邻居中心浮标投影到屏幕坐标并剔除视野外浮标。 */
  updateScreenLayout(camera: MapCamera): void {
    if (this.destroyed) return;
    const { width, height } = camera.getViewport();
    for (const slot of this.slots.values()) {
      const screen = camera.worldToScreen(slot.centerWorld.x, slot.centerWorld.y);
      const inView =
        screen.x >= -BADGE_OFFSCREEN_MARGIN &&
        screen.x <= width + BADGE_OFFSCREEN_MARGIN &&
        screen.y >= -BADGE_OFFSCREEN_MARGIN &&
        screen.y <= height + BADGE_OFFSCREEN_MARGIN;
      slot.badge.visible = inView;
      if (inView) {
        slot.badge.position.set(Math.round(screen.x), Math.round(screen.y));
      }
    }
  }

  getSlotCount(): number {
    return this.slots.size;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const slot of this.slots.values()) {
      destroyRenderedSlot(slot);
    }
    this.slots.clear();
    this.worldLayer.destroy({ children: true });
    this.badgeLayer.destroy({ children: true });
  }
}
