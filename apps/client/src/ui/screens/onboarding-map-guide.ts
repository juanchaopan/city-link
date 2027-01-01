/**
 * 地图投影引导层（A3c 推荐路线/水厂/电厂/分区虚影 + 拖动手指）与引导结束镜头拉远河船动效。
 *
 * 挂载在 `onboardingMapLayer`（地图之上、HUD 与建造按钮之下），`eventMode = 'none'` 绝不阻断任何地图操作。
 */

import { SIM_MAP_SIZE, tileXOf, tileYOf } from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import type {
  GridPoint,
  OnboardingController,
  OnboardingSpotlightTarget,
  OnboardingViewModel,
  RecommendedRoadSegment,
} from '../../game/onboarding-controller';
import type { CityMapView } from '../../render/city-map-view';
import {
  CITY_CENTER_WORLD,
  TILE_H,
  TILE_W,
  tileToWorld,
  ZOOM_TIERS,
} from '../../render/map-camera';
import { tokens } from '../tokens';
import { computePointerPulseMetrics, drawCargoBoat, drawPointerFinger } from './onboarding-draw';

const { color } = tokens;

/** A3c 推荐路线手指拖动周期（毫秒）。 */
export const ROAD_DRAG_PERIOD_MS = 1_600;
/** 点击提示手指脉冲周期（毫秒）。 */
export const MAP_TAP_PULSE_PERIOD_MS = 1_000;
/** 引导结束镜头拉远 + 河船航行动效总时长（毫秒）。 */
export const ONBOARDING_OUTRO_DURATION_MS = 2_400;
/** 引导结束拉远目标缩放倍率（聚焦穿城河段）。 */
export const ONBOARDING_OUTRO_TARGET_ZOOM = 0.62;

export interface OnboardingMapGuideHandle {
  readonly view: Container;
  sync(vm: OnboardingViewModel, options?: { readonly blockOutro?: boolean }): void;
  setOutroBlocked(blocked: boolean): void;
  redrawForCamera(): void;
  step(deltaMs: number): void;
  setPointerPhase(phase01: number | null): void;
  setOutroProgress(progress01: number): void;
  setOutroPaused(paused: boolean): void;
  destroy(): void;
}

type MapPointerMotion =
  | {
      readonly kind: 'drag';
      readonly startX: number;
      readonly startY: number;
      readonly endX: number;
      readonly endY: number;
      readonly rippleAlpha: number;
    }
  | {
      readonly kind: 'tap';
      readonly x: number;
      readonly y: number;
    };

interface OutroCameraTrack {
  readonly startX: number;
  readonly startY: number;
  readonly startZoom: number;
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZoom: number;
}

interface MapGuideRuntime {
  readonly view: Container;
  readonly guideGraphics: Graphics;
  readonly pointerGraphics: Graphics;
  readonly boatGraphics: Graphics;
  readonly getMapView: () => CityMapView | null;
  readonly getController: () => OnboardingController | null;
  currentVm: OnboardingViewModel | null;
  activePointerMotion: MapPointerMotion | null;
  pointerElapsedMs: number;
  frozenPointerPhase: number | null;
  outroActive: boolean;
  outroProgress: number;
  outroPaused: boolean;
  outroBlocked: boolean;
  outroFinishedNotified: boolean;
  outroTrack: OutroCameraTrack | null;
  suppressCameraBoatRedraw: boolean;
}

function drawIsoTileDiamond(
  g: Graphics,
  sx: number,
  sy: number,
  halfW: number,
  halfH: number,
): void {
  g.poly([sx, sy - halfH, sx + halfW, sy, sx, sy + halfH, sx - halfW, sy]);
}

function drawDashedLine(
  g: Graphics,
  start: { readonly x: number; readonly y: number },
  end: { readonly x: number; readonly y: number },
  dashPx = 10,
  gapPx = 8,
): void {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return;
  const ux = dx / dist;
  const uy = dy / dist;
  for (let d = 0; d < dist; d += dashPx + gapPx) {
    const segEnd = Math.min(dist, d + dashPx);
    g.moveTo(start.x + ux * d, start.y + uy * d).lineTo(
      start.x + ux * segEnd,
      start.y + uy * segEnd,
    );
  }
  g.stroke({ color: color.textPrimary, width: 2.5, alpha: 0.92, cap: 'round' });
}

function resolveDragPhaseProgress(phase01: number): number {
  const clamped = ((phase01 % 1) + 1) % 1;
  // 前 82% 匀速拖动，末端 18% 短暂停顿后复位
  return clamped < 0.82 ? clamped / 0.82 : 1;
}

function drawRecommendedRoadGuide(
  rt: MapGuideRuntime,
  mapView: CityMapView,
  road: RecommendedRoadSegment,
): MapPointerMotion {
  const p0 = mapView.tileToScreen(road.start.x, road.start.y, false);
  const p1 = mapView.tileToScreen(road.end.x, road.end.y, false);
  const zoom = mapView.camera.getState().zoom;
  const bandW = Math.max(18, Math.min(44, TILE_H * 1.9 * zoom));

  rt.guideGraphics
    .moveTo(p0.x, p0.y)
    .lineTo(p1.x, p1.y)
    .stroke({ color: color.goldBright, width: bandW + 5, cap: 'round', alpha: 0.82 });
  rt.guideGraphics
    .moveTo(p0.x, p0.y)
    .lineTo(p1.x, p1.y)
    .stroke({ color: color.envNeutral, width: bandW, cap: 'round', alpha: 0.62 });
  drawDashedLine(rt.guideGraphics, p0, p1);
  return { kind: 'drag', startX: p0.x, startY: p0.y, endX: p1.x, endY: p1.y, rippleAlpha: 0.45 };
}

function drawUtilityGuide(
  rt: MapGuideRuntime,
  mapView: CityMapView,
  kind: 'water' | 'power',
): MapPointerMotion | null {
  const ctrl = rt.getController();
  if (!ctrl) return null;
  const candidates =
    kind === 'water' ? ctrl.getWaterPlantCandidates() : ctrl.getPowerPlantCandidates();
  const zoom = mapView.camera.getState().zoom;
  const halfW = (TILE_W / 2) * zoom;
  const halfH = (TILE_H / 2) * zoom;
  const fillCol = kind === 'water' ? color.cyanLight : color.goldBright;
  const strokeCol = kind === 'water' ? color.gold : color.warningAmber;

  const limit = Math.min(candidates.highlightTiles.length, 160);
  for (let i = 0; i < limit; i += 1) {
    const idx = candidates.highlightTiles[i];
    if (idx === undefined) continue;
    const pt = mapView.tileToScreen(tileXOf(idx, SIM_MAP_SIZE), tileYOf(idx, SIM_MAP_SIZE), false);
    drawIsoTileDiamond(rt.guideGraphics, pt.x, pt.y, halfW, halfH);
  }
  if (limit > 0) {
    rt.guideGraphics
      .fill({ color: fillCol, alpha: 0.38 })
      .stroke({ color: strokeCol, width: 1.5, alpha: 0.85 });
  }

  const anchor = candidates.recommendedAnchor;
  if (!anchor) return null;
  const center = mapView.tileToScreen(anchor.x + 0.5, anchor.y + 0.5, false);
  return { kind: 'tap', x: center.x, y: center.y };
}

function drawZoneGuide(
  rt: MapGuideRuntime,
  mapView: CityMapView,
  isIndustrial: boolean,
): MapPointerMotion | null {
  const ctrl = rt.getController();
  if (!ctrl) return null;
  const candidate = ctrl.getZoneGuideCandidate(isIndustrial ? 'industrial' : 'residential');
  if (!candidate || candidate.tiles.length === 0) return null;
  const zoom = mapView.camera.getState().zoom;
  const halfW = (TILE_W / 2) * zoom;
  const halfH = (TILE_H / 2) * zoom;
  const fillCol = isIndustrial ? color.zoneIndustrial : color.zoneResidential;
  const strokeCol = isIndustrial ? color.goldBright : color.greenLight;

  for (const idx of candidate.tiles) {
    const pt = mapView.tileToScreen(tileXOf(idx, SIM_MAP_SIZE), tileYOf(idx, SIM_MAP_SIZE), false);
    drawIsoTileDiamond(rt.guideGraphics, pt.x, pt.y, halfW, halfH);
  }
  rt.guideGraphics
    .fill({ color: fillCol, alpha: 0.34 })
    .stroke({ color: strokeCol, width: 1.6, alpha: 0.85 });

  const startPt = mapView.tileToScreen(candidate.start.x, candidate.start.y, false);
  const endPt = mapView.tileToScreen(candidate.end.x, candidate.end.y, false);
  return {
    kind: 'drag',
    startX: startPt.x,
    startY: startPt.y,
    endX: endPt.x,
    endY: endPt.y,
    rippleAlpha: 0.4,
  };
}

function resolvePointerPhase(rt: MapGuideRuntime, motion: MapPointerMotion): number {
  if (rt.frozenPointerPhase !== null) return rt.frozenPointerPhase;
  const period = motion.kind === 'drag' ? ROAD_DRAG_PERIOD_MS : MAP_TAP_PULSE_PERIOD_MS;
  return (rt.pointerElapsedMs % period) / period;
}

function renderPointerFrame(rt: MapGuideRuntime): void {
  const motion = rt.activePointerMotion;
  if (!motion) {
    rt.pointerGraphics.visible = false;
    return;
  }
  const phase01 = resolvePointerPhase(rt, motion);
  if (motion.kind === 'drag') {
    const t = resolveDragPhaseProgress(phase01);
    rt.pointerGraphics.position.set(
      motion.startX + (motion.endX - motion.startX) * t,
      motion.startY + (motion.endY - motion.startY) * t,
    );
  } else {
    rt.pointerGraphics.position.set(motion.x, motion.y);
    drawPointerFinger(rt.pointerGraphics, computePointerPulseMetrics(phase01));
  }
  rt.pointerGraphics.visible = true;
}

type StaticMapGuideDrawer = (rt: MapGuideRuntime, mapView: CityMapView) => MapPointerMotion | null;

const STATIC_MAP_GUIDE_DRAWERS: Readonly<
  Partial<Record<OnboardingSpotlightTarget, StaticMapGuideDrawer>>
> = {
  map_road_guide: (rt, mapView) => {
    const road = rt.getController()?.getRecommendedRoad();
    return road ? drawRecommendedRoadGuide(rt, mapView, road) : null;
  },
  map_water_plant: (rt, mapView) => drawUtilityGuide(rt, mapView, 'water'),
  map_power_plant: (rt, mapView) => drawUtilityGuide(rt, mapView, 'power'),
  map_zone_residential: (rt, mapView) => drawZoneGuide(rt, mapView, false),
  map_zone_industrial: (rt, mapView) => drawZoneGuide(rt, mapView, true),
};

function renderStaticGuideOverlay(rt: MapGuideRuntime): void {
  rt.guideGraphics.clear();
  rt.activePointerMotion = null;
  rt.pointerGraphics.visible = false;
  const vm = rt.currentVm;
  const mapView = rt.getMapView();
  if (!vm?.active || vm.maskMode !== 'map_guided' || !mapView) return;
  const drawer = STATIC_MAP_GUIDE_DRAWERS[vm.spotlightTarget];
  if (drawer) {
    rt.activePointerMotion = drawer(rt, mapView);
    if (rt.activePointerMotion?.kind === 'drag') {
      drawPointerFinger(rt.pointerGraphics, {
        scale: 1,
        rippleRadius: 12,
        rippleAlpha: rt.activePointerMotion.rippleAlpha,
      });
    }
    renderPointerFrame(rt);
  }
}

export interface BoatPathSample {
  readonly current: GridPoint;
  readonly from: GridPoint;
  readonly to: GridPoint;
}

/** 按进度采样河船所在位置与当前河段起终点，供末帧切线朝向计算。 */
export function sampleBoatPath(
  path: readonly GridPoint[],
  progress01: number,
): BoatPathSample | null {
  if (path.length === 0) return null;
  if (path.length === 1) {
    const only = path[0];
    return only ? { current: only, from: only, to: { x: only.x + 1, y: only.y } } : null;
  }
  const clamped = Math.max(0, Math.min(1, progress01));
  const scaled = clamped * (path.length - 1);
  const idx = Math.min(path.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = path[idx];
  const b = path[idx + 1];
  if (!a || !b) return null;
  return {
    current: { x: a.x + (b.x - a.x) * frac, y: a.y + (b.y - a.y) * frac },
    from: a,
    to: b,
  };
}

function initOutroTrack(rt: MapGuideRuntime, path: readonly GridPoint[]): void {
  const mapView = rt.getMapView();
  if (!mapView) {
    rt.outroTrack = null;
    return;
  }
  const cam = mapView.camera.getState();
  const midPt = path[Math.floor(path.length / 2)];
  const targetWorld = midPt ? tileToWorld(midPt.x, midPt.y, 0) : CITY_CENTER_WORLD;
  const targetZoom =
    cam.zoom > ONBOARDING_OUTRO_TARGET_ZOOM + 0.06
      ? ONBOARDING_OUTRO_TARGET_ZOOM
      : Math.max(ZOOM_TIERS.overview, cam.zoom * ONBOARDING_OUTRO_TARGET_ZOOM);
  rt.outroTrack = {
    startX: cam.worldX,
    startY: cam.worldY,
    startZoom: cam.zoom,
    targetX: targetWorld.x,
    targetY: targetWorld.y,
    targetZoom,
  };
}

function drawOutroBoat(rt: MapGuideRuntime): void {
  rt.boatGraphics.clear();
  const vm = rt.currentVm;
  const mapView = rt.getMapView();
  if (!rt.outroActive || !vm?.outroActive || !mapView) return;

  const t = Math.max(0, Math.min(1, rt.outroProgress));
  const sample = sampleBoatPath(vm.outroBoatPath, t);
  if (!sample) return;
  const curScreen = mapView.tileToScreen(sample.current.x, sample.current.y, false);
  const fromScreen = mapView.tileToScreen(sample.from.x, sample.from.y, false);
  const toScreen = mapView.tileToScreen(sample.to.x, sample.to.y, false);
  const angleRad = Math.atan2(toScreen.y - fromScreen.y, toScreen.x - fromScreen.x);
  const boatScale = Math.max(0.85, Math.min(1.25, mapView.camera.getState().zoom * 1.6));
  drawCargoBoat(rt.boatGraphics, {
    cx: curScreen.x,
    cy: curScreen.y,
    angleRad,
    wakePhase01: (t * 4) % 1,
    scale: boatScale,
  });
}

function applyOutroFrame(rt: MapGuideRuntime): void {
  const vm = rt.currentVm;
  const mapView = rt.getMapView();
  if (!rt.outroActive || !vm?.outroActive || !mapView) {
    rt.boatGraphics.clear();
    return;
  }
  const t = Math.max(0, Math.min(1, rt.outroProgress));
  if (rt.outroTrack) {
    const eased = 1 - (1 - t) ** 3;
    const { startX, startY, startZoom, targetX, targetY, targetZoom } = rt.outroTrack;
    rt.suppressCameraBoatRedraw = true;
    try {
      mapView.setCameraInstant(
        startX + (targetX - startX) * eased,
        startY + (targetY - startY) * eased,
        startZoom + (targetZoom - startZoom) * eased,
      );
    } finally {
      rt.suppressCameraBoatRedraw = false;
    }
  }
  drawOutroBoat(rt);
}

function syncOutroState(rt: MapGuideRuntime, vm: OnboardingViewModel): void {
  if (vm.outroActive && !rt.outroActive) {
    // 全屏浮层打开期间暂缓启动，回到主城后再从 0.0 完整播放
    if (rt.outroBlocked) return;
    rt.outroActive = true;
    rt.outroProgress = 0;
    rt.outroFinishedNotified = false;
    initOutroTrack(rt, vm.outroBoatPath);
    applyOutroFrame(rt);
  } else if (!vm.outroActive && rt.outroActive) {
    rt.outroActive = false;
    rt.outroTrack = null;
    rt.boatGraphics.clear();
  }
}

function stepMapPointer(rt: MapGuideRuntime, deltaMs: number): void {
  if (rt.frozenPointerPhase !== null || !rt.activePointerMotion) return;
  rt.pointerElapsedMs += deltaMs;
  renderPointerFrame(rt);
}

function stepMapOutro(rt: MapGuideRuntime, deltaMs: number): void {
  if (!rt.outroActive || rt.outroPaused || rt.outroBlocked) return;
  rt.outroProgress = Math.min(1, rt.outroProgress + deltaMs / ONBOARDING_OUTRO_DURATION_MS);
  applyOutroFrame(rt);
  if (rt.outroProgress >= 1 && !rt.outroFinishedNotified) {
    rt.outroFinishedNotified = true;
    rt.getController()?.finishOutro();
  }
}

function stepMapGuideFrame(rt: MapGuideRuntime, deltaMs: number): void {
  if (deltaMs <= 0) return;
  stepMapPointer(rt, deltaMs);
  stepMapOutro(rt, deltaMs);
}

function createMapGuideRuntime(deps: {
  readonly getMapView: () => CityMapView | null;
  readonly getController: () => OnboardingController | null;
}): MapGuideRuntime {
  const view = new Container();
  view.label = 'onboarding-map-guide-root';
  view.eventMode = 'none';
  const guideGraphics = new Graphics();
  guideGraphics.label = 'onboarding-map-guide-graphics';
  const pointerGraphics = new Graphics();
  pointerGraphics.label = 'onboarding-map-pointer';
  pointerGraphics.visible = false;
  const boatGraphics = new Graphics();
  boatGraphics.label = 'onboarding-outro-boat';
  view.addChild(guideGraphics, pointerGraphics, boatGraphics);
  return {
    view,
    guideGraphics,
    pointerGraphics,
    boatGraphics,
    getMapView: deps.getMapView,
    getController: deps.getController,
    currentVm: null,
    activePointerMotion: null,
    pointerElapsedMs: 0,
    frozenPointerPhase: null,
    outroActive: false,
    outroProgress: 0,
    outroPaused: false,
    outroBlocked: false,
    outroFinishedNotified: false,
    outroTrack: null,
    suppressCameraBoatRedraw: false,
  };
}

/** 创建地图投影引导与结束河船动效层。 */
export function createOnboardingMapGuide(deps: {
  readonly getMapView: () => CityMapView | null;
  readonly getController: () => OnboardingController | null;
}): OnboardingMapGuideHandle {
  const rt = createMapGuideRuntime(deps);
  return {
    view: rt.view,
    sync(vm, options) {
      rt.currentVm = vm;
      if (options?.blockOutro !== undefined) {
        rt.outroBlocked = options.blockOutro;
      }
      syncOutroState(rt, vm);
      renderStaticGuideOverlay(rt);
    },
    setOutroBlocked(blocked) {
      rt.outroBlocked = blocked;
      if (!blocked && rt.currentVm) {
        syncOutroState(rt, rt.currentVm);
      }
    },
    redrawForCamera() {
      renderStaticGuideOverlay(rt);
      if (rt.outroActive && !rt.suppressCameraBoatRedraw) {
        drawOutroBoat(rt);
      }
    },
    step: (deltaMs) => {
      stepMapGuideFrame(rt, deltaMs);
    },
    setPointerPhase(phase01) {
      rt.frozenPointerPhase = phase01;
      renderPointerFrame(rt);
    },
    setOutroProgress(progress01) {
      rt.outroProgress = Math.max(0, Math.min(1, progress01));
      applyOutroFrame(rt);
    },
    setOutroPaused(paused) {
      rt.outroPaused = paused;
    },
    destroy() {
      rt.view.destroy({ children: true });
    },
  };
}
