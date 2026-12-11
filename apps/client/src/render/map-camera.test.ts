import { describe, expect, it } from 'vitest';
import {
  BAKED_ENTER_ZOOM,
  CITY_CENTER_WORLD,
  clampCameraTarget,
  DETAILED_ENTER_ZOOM,
  ELEV_STEP,
  FLY_TO_DURATION_MS,
  isViewportNearBorder,
  MAP_SIZE,
  MapCamera,
  MAX_CAMERA_TILE,
  MAX_ZOOM,
  MIN_CAMERA_TILE,
  MIN_ZOOM,
  resolveRenderMode,
  resolveZoomTier,
  SPRING_BACK_DURATION_MS,
  tileToWorld,
  worldToTile,
  ZOOM_TIERS,
} from './map-camera';

describe('map-camera 等距投影、四档缩放、滞回与回弹', () => {
  it('无旋转 2:1 等距正反投影与城市中心坐标精确对齐', () => {
    expect(CITY_CENTER_WORLD).toEqual({ x: 0, y: 2048 });
    expect(tileToWorld(0, 0)).toEqual({ x: 0, y: 0 });
    expect(tileToWorld(MAP_SIZE, 0)).toEqual({ x: 4096, y: 2048 });
    expect(tileToWorld(MAP_SIZE, MAP_SIZE)).toEqual({ x: 0, y: 4096 });
    expect(tileToWorld(0, MAP_SIZE)).toEqual({ x: -4096, y: 2048 });

    const elevated = tileToWorld(100, 80, 3);
    const flat = tileToWorld(100, 80, 0);
    expect(elevated.x).toBe(flat.x);
    expect(elevated.y).toBe(flat.y - 3 * ELEV_STEP);

    for (const [tx, ty] of [
      [0, 0],
      [128, 128],
      [255.5, 12.25],
      [-64, 300],
    ] as const) {
      const world = tileToWorld(tx, ty, 0);
      const back = worldToTile(world.x, world.y);
      expect(back.tx).toBeCloseTo(tx, 6);
      expect(back.ty).toBeCloseTo(ty, 6);
    }
  });

  it('四档缩放归类与 0.55 / 0.60 滞回阈值正确防抖', () => {
    expect(resolveZoomTier(ZOOM_TIERS.overview)).toBe('overview');
    expect(resolveZoomTier(ZOOM_TIERS.district)).toBe('district');
    expect(resolveZoomTier(ZOOM_TIERS.street)).toBe('street');
    expect(resolveZoomTier(ZOOM_TIERS.closeup)).toBe('closeup');

    expect(resolveRenderMode(BAKED_ENTER_ZOOM - 0.01, 'detailed')).toBe('baked');
    expect(resolveRenderMode(0.57, 'baked')).toBe('baked');
    expect(resolveRenderMode(0.57, 'detailed')).toBe('detailed');
    expect(resolveRenderMode(DETAILED_ENTER_ZOOM, 'baked')).toBe('detailed');
    expect(resolveRenderMode(0.55, 'detailed')).toBe('detailed');
  });

  it('越界上限允许露出邻居半城 [-128, 384]，拖动越界加阻尼且松手 220ms 回弹', () => {
    const inside = tileToWorld(MIN_CAMERA_TILE, MAX_CAMERA_TILE);
    expect(clampCameraTarget(inside.x, inside.y).clamped).toBe(false);

    const outside = tileToWorld(MIN_CAMERA_TILE - 40, MAX_CAMERA_TILE + 60);
    const clamped = clampCameraTarget(outside.x, outside.y);
    expect(clamped.clamped).toBe(true);
    const clampedTile = worldToTile(clamped.x, clamped.y);
    expect(clampedTile.tx).toBeCloseTo(MIN_CAMERA_TILE, 5);
    expect(clampedTile.ty).toBeCloseTo(MAX_CAMERA_TILE, 5);

    const camera = new MapCamera({ width: 390, height: 844 });
    const borderWorld = tileToWorld(MAX_CAMERA_TILE, 128);
    camera.setInstant(borderWorld.x, borderWorld.y, 1.0);

    // 向东拖动超过上限：应受阻尼限制（远小于纯 1:1 位移）。
    camera.panByScreenDelta(-640, -320);
    const afterDrag = camera.getState();
    const afterTile = worldToTile(afterDrag.worldX, afterDrag.worldY);
    expect(afterTile.tx).toBeGreaterThan(MAX_CAMERA_TILE);
    expect(afterTile.tx).toBeLessThan(MAX_CAMERA_TILE + 30);

    expect(camera.releaseDrag()).toBe(true);
    expect(camera.getState().isAnimating).toBe(true);

    camera.step(SPRING_BACK_DURATION_MS / 2);
    expect(camera.getState().isAnimating).toBe(true);
    const midTile = worldToTile(camera.getState().worldX, camera.getState().worldY);
    expect(midTile.tx).toBeLessThan(afterTile.tx);

    camera.step(SPRING_BACK_DURATION_MS);
    expect(camera.getState().isAnimating).toBe(false);
    const finalTile = worldToTile(camera.getState().worldX, camera.getState().worldY);
    expect(finalTile.tx).toBeCloseTo(MAX_CAMERA_TILE, 4);
  });

  it('默认定位城市中心 district 档，围绕屏幕点缩放不漂移，300ms 飞回全城', () => {
    const camera = new MapCamera({ width: 390, height: 844 });
    const initial = camera.getState();
    expect(initial.worldX).toBe(0);
    expect(initial.worldY).toBe(2048);
    expect(initial.zoom).toBe(ZOOM_TIERS.district);
    expect(initial.renderMode).toBe('baked');

    const anchorScreen = { x: 110, y: 260 };
    const worldBefore = camera.screenToWorld(anchorScreen.x, anchorScreen.y);
    camera.zoomAroundScreenPoint(anchorScreen.x, anchorScreen.y, ZOOM_TIERS.street);
    const worldAfter = camera.screenToWorld(anchorScreen.x, anchorScreen.y);
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 4);
    expect(worldAfter.y).toBeCloseTo(worldBefore.y, 4);
    expect(camera.getState().renderMode).toBe('detailed');

    // 连续缩放严格限制在 [MIN_ZOOM, MAX_ZOOM] 区间内。
    camera.zoomAroundScreenPoint(195, 422, 99);
    expect(camera.getState().zoom).toBe(MAX_ZOOM);
    camera.zoomAroundScreenPoint(195, 422, 0.001);
    expect(camera.getState().zoom).toBe(MIN_ZOOM);

    camera.setInstant(1200, 1400, ZOOM_TIERS.closeup);
    camera.flyToOverview();
    expect(camera.getState().isAnimating).toBe(true);
    camera.step(FLY_TO_DURATION_MS / 2);
    expect(camera.getState().zoom).toBeLessThan(ZOOM_TIERS.closeup);
    expect(camera.getState().zoom).toBeGreaterThan(ZOOM_TIERS.overview);

    camera.step(FLY_TO_DURATION_MS);
    const done = camera.getState();
    expect(done.isAnimating).toBe(false);
    expect(done.worldX).toBeCloseTo(CITY_CENTER_WORLD.x, 4);
    expect(done.worldY).toBeCloseTo(CITY_CENTER_WORLD.y, 4);
    expect(done.zoom).toBeCloseTo(ZOOM_TIERS.overview, 4);
    expect(done.renderMode).toBe('baked');
  });

  it('视野靠近边界检测在城心近景为 false、靠边或拉远全城为 true', () => {
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.street);
    expect(isViewportNearBorder(camera.getViewportWorldBounds())).toBe(false);

    const northEdge = tileToWorld(128, 10);
    camera.setInstant(northEdge.x, northEdge.y, ZOOM_TIERS.street);
    expect(isViewportNearBorder(camera.getViewportWorldBounds())).toBe(true);

    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.overview);
    expect(isViewportNearBorder(camera.getViewportWorldBounds())).toBe(true);
  });
});
