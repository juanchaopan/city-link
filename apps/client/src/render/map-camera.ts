import type { Viewport } from '../platform/types';

/** 城市网格尺寸与 16×16 渲染分块常量。 */
export const MAP_SIZE = 256;
export const CHUNK_TILES = 16;
export const CHUNKS_PER_AXIS = 16;
export const TOTAL_CHUNKS = CHUNKS_PER_AXIS * CHUNKS_PER_AXIS;

/** 标准 2:1 等距地块像素尺寸与高程步进（5 层高度 0–4）。 */
export const TILE_W = 32;
export const TILE_H = 16;
export const ELEV_STEP = 6;
export const MAX_HEIGHT_LEVEL = 4;

/** 四档目标缩放值。 */
export const ZOOM_TIERS = {
  overview: 0.12,
  district: 0.42,
  street: 0.85,
  closeup: 1.5,
} as const;

export type ZoomTier = keyof typeof ZOOM_TIERS;
export type MapRenderMode = 'baked' | 'detailed';

/** 连续缩放区间与预画图集切换滞回阈值。 */
export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 2.0;
export const BAKED_ENTER_ZOOM = 0.55;
export const DETAILED_ENTER_ZOOM = 0.6;

/** 镜头动效时长（毫秒）。 */
export const FLY_TO_DURATION_MS = 300;
export const SPRING_BACK_DURATION_MS = 220;

/** 相机允许中心格坐标范围（各边最多露出邻居半城 128 格）。 */
export const MIN_CAMERA_TILE = -128;
export const MAX_CAMERA_TILE = MAP_SIZE + 128;

/** 拖动超出允许边界时的软阻尼系数与硬拉拽上限（格）。 */
const OVERSHOOT_DAMPING = 0.35;
const MAX_OVERSHOOT_TILES = 48;
const DEFAULT_BORDER_MARGIN_TILES = 24;
const SPRING_EPSILON = 0.5;

const TIER_MID_OVERVIEW_DISTRICT = (ZOOM_TIERS.overview + ZOOM_TIERS.district) / 2;
const TIER_MID_DISTRICT_STREET = (ZOOM_TIERS.district + ZOOM_TIERS.street) / 2;
const TIER_MID_STREET_CLOSEUP = (ZOOM_TIERS.street + ZOOM_TIERS.closeup) / 2;

export interface WorldPoint {
  readonly x: number;
  readonly y: number;
}

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface TilePoint {
  readonly tx: number;
  readonly ty: number;
}

export interface WorldBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface ClampedWorldPoint extends WorldPoint {
  readonly clamped: boolean;
}

export interface MapCameraState {
  readonly worldX: number;
  readonly worldY: number;
  readonly zoom: number;
  readonly zoomTier: ZoomTier;
  readonly renderMode: MapRenderMode;
  readonly isAnimating: boolean;
}

interface CameraAnimation {
  readonly startX: number;
  readonly startY: number;
  readonly startZoom: number;
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZoom: number;
  readonly durationMs: number;
  elapsedMs: number;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** 将格坐标与高度层投影到无旋转 2:1 等距世界坐标。 */
export function tileToWorld(tx: number, ty: number, height = 0): WorldPoint {
  return {
    x: (tx - ty) * (TILE_W / 2),
    y: (tx + ty) * (TILE_H / 2) - height * ELEV_STEP,
  };
}

/** 城市中心（128, 128）对应的世界坐标 (0, 2048)。 */
export const CITY_CENTER_WORLD: WorldPoint = tileToWorld(MAP_SIZE / 2, MAP_SIZE / 2, 0);

/** 将等距世界坐标（地面高度 0）反投影回浮点格坐标。 */
export function worldToTile(wx: number, wy: number): TilePoint {
  return {
    tx: wx / TILE_W + wy / TILE_H,
    ty: wy / TILE_H - wx / TILE_W,
  };
}

/** 带 0.55 / 0.60 滞回阈值的渲染模式判定，避免缩放临界抖动。 */
export function resolveRenderMode(zoom: number, currentMode: MapRenderMode): MapRenderMode {
  if (zoom < BAKED_ENTER_ZOOM) return 'baked';
  if (zoom >= DETAILED_ENTER_ZOOM) return 'detailed';
  return currentMode;
}

/** 将连续缩放值归类到最接近的四档语义缩放档位。 */
export function resolveZoomTier(zoom: number): ZoomTier {
  if (zoom < TIER_MID_OVERVIEW_DISTRICT) return 'overview';
  if (zoom < TIER_MID_DISTRICT_STREET) return 'district';
  if (zoom < TIER_MID_STREET_CLOSEUP) return 'street';
  return 'closeup';
}

/** 将相机目标点限制在允许露出邻居半城的格坐标范围 [-128, 384] 内。 */
export function clampCameraTarget(worldX: number, worldY: number): ClampedWorldPoint {
  const tile = worldToTile(worldX, worldY);
  const clampedTx = clamp(tile.tx, MIN_CAMERA_TILE, MAX_CAMERA_TILE);
  const clampedTy = clamp(tile.ty, MIN_CAMERA_TILE, MAX_CAMERA_TILE);
  const clamped = clampedTx !== tile.tx || clampedTy !== tile.ty;
  if (!clamped) {
    return { x: worldX, y: worldY, clamped: false };
  }
  const world = tileToWorld(clampedTx, clampedTy, 0);
  return { x: world.x, y: world.y, clamped: true };
}

/** 检测当前世界视口包围盒是否接近或越过本城 0..256 边界（用于触发邻居按需加载）。 */
export function isViewportNearBorder(
  bounds: WorldBounds,
  marginTiles = DEFAULT_BORDER_MARGIN_TILES,
): boolean {
  const c0 = worldToTile(bounds.minX, bounds.minY);
  const c1 = worldToTile(bounds.maxX, bounds.minY);
  const c2 = worldToTile(bounds.minX, bounds.maxY);
  const c3 = worldToTile(bounds.maxX, bounds.maxY);

  const minTx = Math.min(c0.tx, c1.tx, c2.tx, c3.tx);
  const maxTx = Math.max(c0.tx, c1.tx, c2.tx, c3.tx);
  const minTy = Math.min(c0.ty, c1.ty, c2.ty, c3.ty);
  const maxTy = Math.max(c0.ty, c1.ty, c2.ty, c3.ty);

  return (
    minTx <= marginTiles ||
    maxTx >= MAP_SIZE - marginTiles ||
    minTy <= marginTiles ||
    maxTy >= MAP_SIZE - marginTiles
  );
}

function applyAxisDamping(current: number, delta: number): number {
  const next = current + delta;
  const hardMin = MIN_CAMERA_TILE - MAX_OVERSHOOT_TILES;
  const hardMax = MAX_CAMERA_TILE + MAX_OVERSHOOT_TILES;

  if (next < MIN_CAMERA_TILE && delta < 0) {
    const insidePart = Math.min(0, MIN_CAMERA_TILE - current);
    const overPart = delta - insidePart;
    return clamp(current + insidePart + overPart * OVERSHOOT_DAMPING, hardMin, hardMax);
  }
  if (next > MAX_CAMERA_TILE && delta > 0) {
    const insidePart = Math.max(0, MAX_CAMERA_TILE - current);
    const overPart = delta - insidePart;
    return clamp(current + insidePart + overPart * OVERSHOOT_DAMPING, hardMin, hardMax);
  }
  return clamp(next, hardMin, hardMax);
}

/** 256×256 等距地图无旋转镜头控制器：支持四档缩放、滞回切换、越界阻尼回弹与飞回全城。 */
export class MapCamera {
  private viewportWidth: number;
  private viewportHeight: number;
  private worldX: number;
  private worldY: number;
  private zoom: number;
  private renderMode: MapRenderMode;
  private animation: CameraAnimation | null = null;

  constructor(viewport: Pick<Viewport, 'width' | 'height'>) {
    this.viewportWidth = Math.max(1, viewport.width);
    this.viewportHeight = Math.max(1, viewport.height);
    this.worldX = CITY_CENTER_WORLD.x;
    this.worldY = CITY_CENTER_WORLD.y;
    this.zoom = ZOOM_TIERS.district;
    this.renderMode = resolveRenderMode(this.zoom, 'baked');
  }

  setViewport(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
  }

  getViewport(): { readonly width: number; readonly height: number } {
    return { width: this.viewportWidth, height: this.viewportHeight };
  }

  getState(): MapCameraState {
    return {
      worldX: this.worldX,
      worldY: this.worldY,
      zoom: this.zoom,
      zoomTier: resolveZoomTier(this.zoom),
      renderMode: this.renderMode,
      isAnimating: this.animation !== null,
    };
  }

  screenToWorld(sx: number, sy: number): WorldPoint {
    return {
      x: this.worldX + (sx - this.viewportWidth / 2) / this.zoom,
      y: this.worldY + (sy - this.viewportHeight / 2) / this.zoom,
    };
  }

  worldToScreen(wx: number, wy: number): ScreenPoint {
    return {
      x: (wx - this.worldX) * this.zoom + this.viewportWidth / 2,
      y: (wy - this.worldY) * this.zoom + this.viewportHeight / 2,
    };
  }

  getViewportWorldBounds(): WorldBounds {
    const halfW = this.viewportWidth / (2 * this.zoom);
    const halfH = this.viewportHeight / (2 * this.zoom);
    return {
      minX: this.worldX - halfW,
      maxX: this.worldX + halfW,
      minY: this.worldY - halfH,
      maxY: this.worldY + halfH,
    };
  }

  /** 按屏幕像素增量平移镜头，越过邻居半城上限后施加阻尼。 */
  panByScreenDelta(dx: number, dy: number): void {
    this.animation = null;
    const rawWx = this.worldX - dx / this.zoom;
    const rawWy = this.worldY - dy / this.zoom;
    const curTile = worldToTile(this.worldX, this.worldY);
    const rawTile = worldToTile(rawWx, rawWy);

    const nextTx = applyAxisDamping(curTile.tx, rawTile.tx - curTile.tx);
    const nextTy = applyAxisDamping(curTile.ty, rawTile.ty - curTile.ty);
    const nextWorld = tileToWorld(nextTx, nextTy, 0);
    this.worldX = nextWorld.x;
    this.worldY = nextWorld.y;
  }

  /** 围绕指定屏幕点平滑缩放，保持该屏幕点对应的世界坐标固定不漂移。 */
  zoomAroundScreenPoint(screenX: number, screenY: number, nextZoom: number): void {
    this.animation = null;
    const clampedZoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (clampedZoom === this.zoom) return;

    const anchorWorld = this.screenToWorld(screenX, screenY);
    this.zoom = clampedZoom;
    this.renderMode = resolveRenderMode(this.zoom, this.renderMode);
    this.worldX = anchorWorld.x - (screenX - this.viewportWidth / 2) / this.zoom;
    this.worldY = anchorWorld.y - (screenY - this.viewportHeight / 2) / this.zoom;
  }

  /** 拖动松手后调用：若当前超出允许边界，则启动 220 ms 弹性回弹动画。 */
  releaseDrag(): boolean {
    const clamped = clampCameraTarget(this.worldX, this.worldY);
    const dist = Math.hypot(clamped.x - this.worldX, clamped.y - this.worldY);
    if (!clamped.clamped || dist < SPRING_EPSILON) {
      if (clamped.clamped) {
        this.worldX = clamped.x;
        this.worldY = clamped.y;
      }
      return false;
    }

    this.animation = {
      startX: this.worldX,
      startY: this.worldY,
      startZoom: this.zoom,
      targetX: clamped.x,
      targetY: clamped.y,
      targetZoom: this.zoom,
      durationMs: SPRING_BACK_DURATION_MS,
      elapsedMs: 0,
    };
    return true;
  }

  /** 平滑飞行至指定世界坐标与缩放档位。 */
  flyTo(worldX: number, worldY: number, zoom: number, durationMs = FLY_TO_DURATION_MS): void {
    const clamped = clampCameraTarget(worldX, worldY);
    const clampedZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    if (durationMs <= 0) {
      this.setInstant(clamped.x, clamped.y, clampedZoom);
      return;
    }

    this.animation = {
      startX: this.worldX,
      startY: this.worldY,
      startZoom: this.zoom,
      targetX: clamped.x,
      targetY: clamped.y,
      targetZoom: clampedZoom,
      durationMs,
      elapsedMs: 0,
    };
  }

  /** 300 ms 飞回全城档与城市中心。 */
  flyToOverview(): void {
    this.flyTo(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.overview, FLY_TO_DURATION_MS);
  }

  /** 立即定位镜头（用于首帧、视觉回归快照与整屏跳转定位）。 */
  setInstant(worldX: number, worldY: number, zoom: number): void {
    this.animation = null;
    const clamped = clampCameraTarget(worldX, worldY);
    this.worldX = clamped.x;
    this.worldY = clamped.y;
    this.zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.renderMode = resolveRenderMode(this.zoom, this.renderMode);
  }

  /** 推进飞行或回弹动画并更新渲染模式，返回镜头是否发生变化。 */
  step(deltaMs: number): boolean {
    const anim = this.animation;
    if (!anim) return false;

    anim.elapsedMs += Math.max(0, deltaMs);
    const t = Math.min(1, anim.elapsedMs / anim.durationMs);
    const eased = 1 - (1 - t) ** 3;

    this.worldX = anim.startX + (anim.targetX - anim.startX) * eased;
    this.worldY = anim.startY + (anim.targetY - anim.startY) * eased;
    this.zoom = anim.startZoom + (anim.targetZoom - anim.startZoom) * eased;
    this.renderMode = resolveRenderMode(this.zoom, this.renderMode);

    if (t >= 1) {
      this.worldX = anim.targetX;
      this.worldY = anim.targetY;
      this.zoom = anim.targetZoom;
      this.renderMode = resolveRenderMode(this.zoom, this.renderMode);
      this.animation = null;
    }
    return true;
  }
}
