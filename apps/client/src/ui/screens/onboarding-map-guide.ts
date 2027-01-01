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
  sync(vm: OnboardingViewModel): void;
  redrawForCamera(): void;
  step(deltaMs: number): void;
  setPointerPhase(phase01: number | null): void;
  setOutroProgress(progress01: number): void;
  setOutroPaused(paused: boolean): void;
  getOutroProgress(): number;
  destroy(): void;
}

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
  pointerElapsedMs: number;
  frozenPointerPhase: number | null;
  outroActive: boolean;
  outroProgress: number;
  outroPaused: boolean;
  outroFinishedNotified: boolean;
  outroTrack: OutroCameraTrack | null;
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
  phase01: number,
): void {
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

  const t = resolveDragPhaseProgress(phase01);
  const fx = p0.x + (p1.x - p0.x) * t;
  const fy = p0.y + (p1.y - p0.y) * t;
  rt.pointerGraphics.position.set(fx, fy);
  drawPointerFinger(rt.pointerGraphics, { scale: 1, rippleRadius: 12, rippleAlpha: 0.45 });
  rt.pointerGraphics.visible = true;
}

function drawUtilityGuide(
  rt: MapGuideRuntime,
  mapView: CityMapView,
  kind: 'water' | 'power',
  phase01: number,
): void {
  const ctrl = rt.getController();
  if (!ctrl) return;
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
  if (!anchor) return;
  const center = mapView.tileToScreen(anchor.x + 0.5, anchor.y + 0.5, false);
  rt.pointerGraphics.position.set(center.x, center.y);
  drawPointerFinger(rt.pointerGraphics, computePointerPulseMetrics(phase01));
  rt.pointerGraphics.visible = true;
}

function resolveZoneGuideOrigin(
  ctrl: OnboardingController,
  isIndustrial: boolean,
): GridPoint | null {
  const road = ctrl.getRecommendedRoad();
  if (!road) return null;
  const offset = isIndustrial ? 2 : -3;
  if (road.orientation === 'horizontal') {
    return {
      x: Math.max(1, Math.min(SIM_MAP_SIZE - 5, road.start.x + 1)),
      y: Math.max(1, Math.min(SIM_MAP_SIZE - 4, road.start.y + offset)),
    };
  }
  return {
    x: Math.max(1, Math.min(SIM_MAP_SIZE - 4, road.start.x + offset)),
    y: Math.max(1, Math.min(SIM_MAP_SIZE - 5, road.start.y + 1)),
  };
}

function drawZoneGuide(
  rt: MapGuideRuntime,
  mapView: CityMapView,
  isIndustrial: boolean,
  phase01: number,
): void {
  const ctrl = rt.getController();
  if (!ctrl) return;
  const origin = resolveZoneGuideOrigin(ctrl, isIndustrial);
  if (!origin) return;
  const zoom = mapView.camera.getState().zoom;
  const halfW = (TILE_W / 2) * zoom;
  const halfH = (TILE_H / 2) * zoom;
  const fillCol = isIndustrial ? color.zoneIndustrial : color.zoneResidential;
  const strokeCol = isIndustrial ? color.goldBright : color.greenLight;

  for (let dy = 0; dy < 3; dy += 1) {
    for (let dx = 0; dx < 4; dx += 1) {
      const pt = mapView.tileToScreen(origin.x + dx, origin.y + dy, false);
      drawIsoTileDiamond(rt.guideGraphics, pt.x, pt.y, halfW, halfH);
    }
  }
  rt.guideGraphics
    .fill({ color: fillCol, alpha: 0.34 })
    .stroke({ color: strokeCol, width: 1.6, alpha: 0.85 });

  const startPt = mapView.tileToScreen(origin.x, origin.y, false);
  const endPt = mapView.tileToScreen(origin.x + 3, origin.y + 2, false);
  const t = resolveDragPhaseProgress(phase01);
  rt.pointerGraphics.position.set(
    startPt.x + (endPt.x - startPt.x) * t,
    startPt.y + (endPt.y - startPt.y) * t,
  );
  drawPointerFinger(rt.pointerGraphics, { scale: 1, rippleRadius: 12, rippleAlpha: 0.4 });
  rt.pointerGraphics.visible = true;
}

function resolvePointerPhase(rt: MapGuideRuntime, target: OnboardingSpotlightTarget): number {
  if (rt.frozenPointerPhase !== null) return rt.frozenPointerPhase;
  const isDrag =
    target === 'map_road_guide' ||
    target === 'map_zone_residential' ||
    target === 'map_zone_industrial';
  const period = isDrag ? ROAD_DRAG_PERIOD_MS : MAP_TAP_PULSE_PERIOD_MS;
  return (rt.pointerElapsedMs % period) / period;
}

type MapGuideDrawer = (rt: MapGuideRuntime, mapView: CityMapView, phase01: number) => void;

const MAP_GUIDE_DRAWERS: Readonly<Partial<Record<OnboardingSpotlightTarget, MapGuideDrawer>>> = {
  map_road_guide: (rt, mapView, phase01) => {
    const road = rt.getController()?.getRecommendedRoad();
    if (road) drawRecommendedRoadGuide(rt, mapView, road, phase01);
  },
  map_water_plant: (rt, mapView, phase01) => {
    drawUtilityGuide(rt, mapView, 'water', phase01);
  },
  map_power_plant: (rt, mapView, phase01) => {
    drawUtilityGuide(rt, mapView, 'power', phase01);
  },
  map_zone_residential: (rt, mapView, phase01) => {
    drawZoneGuide(rt, mapView, false, phase01);
  },
  map_zone_industrial: (rt, mapView, phase01) => {
    drawZoneGuide(rt, mapView, true, phase01);
  },
};

function renderMapGuideOverlay(rt: MapGuideRuntime): void {
  rt.guideGraphics.clear();
  rt.pointerGraphics.visible = false;
  const vm = rt.currentVm;
  const mapView = rt.getMapView();
  if (!vm?.active || vm.maskMode !== 'map_guided' || !mapView) return;
  const drawer = MAP_GUIDE_DRAWERS[vm.spotlightTarget];
  if (drawer) drawer(rt, mapView, resolvePointerPhase(rt, vm.spotlightTarget));
}

function sampleBoatPath(
  path: readonly GridPoint[],
  progress01: number,
): { readonly current: GridPoint; readonly ahead: GridPoint } | null {
  if (path.length === 0) return null;
  if (path.length === 1) {
    const only = path[0];
    return only ? { current: only, ahead: { x: only.x + 1, y: only.y } } : null;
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
    ahead: b,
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
  const aheadScreen = mapView.tileToScreen(sample.ahead.x, sample.ahead.y, false);
  const angleRad = Math.atan2(aheadScreen.y - curScreen.y, aheadScreen.x - curScreen.x);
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
    mapView.setCameraInstant(
      startX + (targetX - startX) * eased,
      startY + (targetY - startY) * eased,
      startZoom + (targetZoom - startZoom) * eased,
    );
  }
  drawOutroBoat(rt);
}

function syncOutroState(rt: MapGuideRuntime, vm: OnboardingViewModel): void {
  if (vm.outroActive && !rt.outroActive) {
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
  if (rt.frozenPointerPhase !== null) return;
  if (!rt.currentVm?.active || rt.currentVm.maskMode !== 'map_guided') return;
  rt.pointerElapsedMs += deltaMs;
  renderMapGuideOverlay(rt);
}

function stepMapOutro(rt: MapGuideRuntime, deltaMs: number): void {
  if (!rt.outroActive || rt.outroPaused) return;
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
    pointerElapsedMs: 0,
    frozenPointerPhase: null,
    outroActive: false,
    outroProgress: 0,
    outroPaused: false,
    outroFinishedNotified: false,
    outroTrack: null,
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
    sync(vm) {
      rt.currentVm = vm;
      syncOutroState(rt, vm);
      renderMapGuideOverlay(rt);
    },
    redrawForCamera() {
      renderMapGuideOverlay(rt);
      if (rt.outroActive) drawOutroBoat(rt);
    },
    step: (deltaMs) => {
      stepMapGuideFrame(rt, deltaMs);
    },
    setPointerPhase(phase01) {
      rt.frozenPointerPhase = phase01;
      renderMapGuideOverlay(rt);
    },
    setOutroProgress(progress01) {
      rt.outroProgress = Math.max(0, Math.min(1, progress01));
      applyOutroFrame(rt);
    },
    setOutroPaused(paused) {
      rt.outroPaused = paused;
    },
    getOutroProgress: () => rt.outroProgress,
    destroy() {
      rt.view.destroy({ children: true });
    },
  };
}
