/**
 * 新手引导与首次“去接上”全链路 HUD 叠加层（A3 / A3b / A3c / 跳过确认卡 / 河船结束动效 / 首次接线头提示）。
 *
 * 严格遵循 `.docs/design/onboarding.md` 与 `A3.jpg`、`A3b.jpg`、`A3c.jpg`：
 * - `maskMode === 'dimmed'`：暗色遮罩精准挖空当前高亮按钮/托盘卡片与右侧“跳过”按钮，
 *   遮罩区拦截指针穿透，挖空区通过自定义 `hitArea.contains` 放行真实点击；
 * - `maskMode === 'map_guided'`：地图投影推荐路线/沿河水厂/贴路电厂/分区虚影，不阻断地图操作，
 *   并在建造模式隐藏主 HUD 时于右侧同位保留可点“跳过”按钮；
 * - `maskMode === 'none'`：A3b 无遮罩自由建造 + 徽章下方目标小签 + 发光徽章/信封手指脉冲；
 * - `firstConnectGuide`：G2 气泡旁轻提示条与手指脉冲 + G3/D4b 底部轻提示条（带 `×` 关闭按钮）。
 */

import { Container, Graphics, type IHitArea } from 'pixi.js';
import type { FirstConnectGuideState } from '../../game/border-controller';
import type {
  OnboardingController,
  OnboardingSpotlightTarget,
  OnboardingViewModel,
} from '../../game/onboarding-controller';
import type { CityMapView } from '../../render/city-map-view';
import { tokens } from '../tokens';
import { computeCityDockTopY } from './city-dock';
import {
  computePointerPulseMetrics,
  createOnboardingSkipButton,
  drawPointerFinger,
  type OnboardingTargetRect,
} from './onboarding-draw';
import {
  createOnboardingMapGuide,
  MAP_TAP_PULSE_PERIOD_MS,
  type OnboardingMapGuideHandle,
} from './onboarding-map-guide';
import {
  createFirstConnectHintBar,
  createOnboardingGoalChipsBar,
  createOnboardingGuideBanner,
  createSkipConfirmCard,
} from './onboarding-panels';
import type { UiLayoutMetrics } from './types';

const { color, radius, space } = tokens;

const DIMMED_SCRIM_ALPHA = 0.58;
const HOLE_EXPAND_PX = 6;
const BANNER_HEIGHT_PREVIEW_RESERVE = 84;

export interface FirstConnectGuideAnchors {
  readonly bubbleRect: OnboardingTargetRect;
  readonly connectButtonRect: OnboardingTargetRect;
}

export interface OnboardingOverlayDeps {
  readonly metrics: UiLayoutMetrics;
  readonly getMapView: () => CityMapView | null;
  readonly getController: () => OnboardingController | null;
  readonly getSpotlightRect: (target: OnboardingSpotlightTarget) => OnboardingTargetRect | null;
  readonly getSkipButtonRect: () => OnboardingTargetRect;
  readonly getRow2BottomY: () => number;
  readonly getTrayTopY: () => number | null;
  readonly isInBuildMode: () => boolean;
  readonly hasActiveBuildPreview: () => boolean;
  readonly isBlockedByFullScreen: () => boolean;
  readonly getFirstConnectState: () => FirstConnectGuideState;
  readonly getFirstConnectAnchors: () => FirstConnectGuideAnchors | null;
  readonly onDismissFirstConnect: () => void;
}

export interface OnboardingOverlayHandle {
  readonly mapLayer: Container;
  readonly hudLayer: Container;
  sync(): void;
  onCameraChange(): void;
  step(deltaMs: number): void;
  setPointerPhase(phase01: number | null): void;
  setOutroProgress(progress01: number): void;
  setOutroPaused(paused: boolean): void;
  destroy(): void;
}

interface HoleRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly isCircle: boolean;
}

interface OverlayRuntime {
  readonly deps: OnboardingOverlayDeps;
  readonly hudLayer: Container;
  readonly scrimLayer: Container;
  readonly chromeLayer: Container;
  readonly pointerGraphics: Graphics;
  readonly firstConnectLayer: Container;
  readonly firstConnectPointer: Graphics;
  readonly mapGuide: OnboardingMapGuideHandle;
  pointerElapsedMs: number;
  frozenPointerPhase: number | null;
  pointerTargetRect: OnboardingTargetRect | null;
  firstConnectTargetRect: OnboardingTargetRect | null;
  disposed: boolean;
}

function toHoleRect(rect: OnboardingTargetRect): HoleRect {
  const isCircle = rect.shape === 'circle';
  const expand = HOLE_EXPAND_PX;
  const x = rect.x - expand;
  const y = rect.y - expand;
  const width = rect.width + expand * 2;
  const height = rect.height + expand * 2;
  const holeRadius = isCircle ? Math.max(width, height) / 2 : (rect.radius ?? radius.m) + expand;
  return { x, y, width, height, radius: holeRadius, isCircle };
}

function pointInsideHole(x: number, y: number, hole: HoleRect): boolean {
  if (hole.isCircle) {
    const cx = hole.x + hole.width / 2;
    const cy = hole.y + hole.height / 2;
    const r = Math.max(hole.width, hole.height) / 2;
    return Math.hypot(x - cx, y - cy) <= r;
  }
  return x >= hole.x && x <= hole.x + hole.width && y >= hole.y && y <= hole.y + hole.height;
}

function createCutoutHitArea(width: number, height: number, holes: readonly HoleRect[]): IHitArea {
  return {
    contains(x: number, y: number): boolean {
      if (x < 0 || y < 0 || x > width || y > height) return false;
      return !holes.some((hole) => pointInsideHole(x, y, hole));
    },
  };
}

function drawSpotlightRing(g: Graphics, hole: HoleRect): void {
  if (hole.isCircle) {
    const cx = hole.x + hole.width / 2;
    const cy = hole.y + hole.height / 2;
    const r = Math.max(hole.width, hole.height) / 2;
    g.circle(cx, cy, r + 3)
      .stroke({ color: color.goldBright, width: 3.2, alpha: 0.92 })
      .circle(cx, cy, r + 6.5)
      .stroke({ color: color.starGold, width: 1.8, alpha: 0.55 });
    return;
  }
  g.roundRect(hole.x - 1.5, hole.y - 1.5, hole.width + 3, hole.height + 3, hole.radius + 2).stroke({
    color: color.goldBright,
    width: 3,
    alpha: 0.92,
  });
}

function renderDimmedScrim(
  rt: OverlayRuntime,
  spotlightRect: OnboardingTargetRect | null,
  skipRect: OnboardingTargetRect,
): void {
  const { width, height } = rt.deps.metrics;
  const holes: HoleRect[] = [toHoleRect(skipRect)];
  const primaryHole = spotlightRect ? toHoleRect(spotlightRect) : null;
  if (primaryHole) holes.unshift(primaryHole);

  const scrim = new Graphics();
  scrim.label = 'onboarding-dimmed-scrim';
  scrim.rect(0, 0, width, height).fill({ color: color.scrim, alpha: DIMMED_SCRIM_ALPHA });
  for (const hole of holes) {
    if (hole.isCircle) {
      scrim
        .circle(
          hole.x + hole.width / 2,
          hole.y + hole.height / 2,
          Math.max(hole.width, hole.height) / 2,
        )
        .cut();
    } else {
      scrim.roundRect(hole.x, hole.y, hole.width, hole.height, hole.radius).cut();
    }
  }
  scrim.eventMode = 'static';
  scrim.hitArea = createCutoutHitArea(width, height, holes);
  scrim.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  rt.scrimLayer.addChild(scrim);

  if (primaryHole) {
    const ring = new Graphics();
    ring.label = 'onboarding-spotlight-ring';
    drawSpotlightRing(ring, primaryHole);
    rt.scrimLayer.addChild(ring);
  }
}

function computeBannerY(rt: OverlayRuntime, bannerHeight: number): number {
  const { metrics } = rt.deps;
  const trayTopY = rt.deps.getTrayTopY();
  if (trayTopY !== null) {
    return Math.max(space.m, trayTopY - bannerHeight - space.s);
  }
  if (rt.deps.isInBuildMode()) {
    const bottomReserve = rt.deps.hasActiveBuildPreview()
      ? BANNER_HEIGHT_PREVIEW_RESERVE
      : space.xl + 4;
    return metrics.height - metrics.bottom - bannerHeight - bottomReserve;
  }
  return computeCityDockTopY(metrics) - bannerHeight - space.m;
}

function mountGuideBannerAndSkipControls(
  rt: OverlayRuntime,
  vm: OnboardingViewModel,
  skipRect: OnboardingTargetRect,
): void {
  const { metrics } = rt.deps;
  if (vm.bannerText.length > 0) {
    const bannerW = Math.min(358, metrics.width - space.l * 2);
    const banner = createOnboardingGuideBanner({
      width: bannerW,
      text: vm.bannerText,
      majorStep: vm.majorStep,
    });
    banner.view.position.set(
      Math.round((metrics.width - bannerW) / 2),
      Math.round(computeBannerY(rt, banner.height)),
    );
    rt.chromeLayer.addChild(banner.view);
  }

  // 建造模式隐藏了主 HUD，在此于右侧胶囊下方原位渲染可点“跳过”胶囊
  if (vm.showSkipButton && rt.deps.isInBuildMode()) {
    const buildSkip = createOnboardingSkipButton(() => {
      rt.deps.getController()?.requestSkip();
    }, 'onboarding-build-skip-button');
    buildSkip.position.set(skipRect.x, skipRect.y);
    rt.chromeLayer.addChild(buildSkip);
  }

  if (vm.skipConfirmVisible) {
    const card = createSkipConfirmCard({
      metrics,
      anchorRect: skipRect,
      onContinue: () => {
        rt.deps.getController()?.cancelSkip();
      },
      onConfirmSkip: () => {
        rt.deps.getController()?.confirmSkip();
      },
    });
    rt.chromeLayer.addChild(card);
  }
}

function mountGoalChipsIfVisible(rt: OverlayRuntime, vm: OnboardingViewModel): void {
  if (!vm.goalChips.visible) return;
  const bar = createOnboardingGoalChipsBar(vm.goalChips);
  bar.position.set(space.s + 2, rt.deps.getRow2BottomY() + space.s);
  rt.chromeLayer.addChild(bar);
}

function positionHudPointerAtTarget(
  g: Graphics,
  rect: OnboardingTargetRect | null,
  phase01: number,
): void {
  if (!rect) {
    g.visible = false;
    return;
  }
  const tipX = rect.x + rect.width * 0.68;
  const tipY = rect.y + rect.height * 0.68;
  g.position.set(Math.round(tipX), Math.round(tipY));
  drawPointerFinger(g, computePointerPulseMetrics(phase01));
  g.visible = true;
}

function resolveHudPointerPhase(rt: OverlayRuntime): number {
  if (rt.frozenPointerPhase !== null) return rt.frozenPointerPhase;
  return (rt.pointerElapsedMs % MAP_TAP_PULSE_PERIOD_MS) / MAP_TAP_PULSE_PERIOD_MS;
}

function computeFirstConnectG2BarPos(
  metrics: UiLayoutMetrics,
  bubbleRect: OnboardingTargetRect,
  barWidth: number,
  barHeight: number,
): { readonly x: number; readonly y: number } {
  const safeTop = Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0) + space.s;
  const x = Math.max(
    space.s,
    Math.min(metrics.width - barWidth - space.s, bubbleRect.x + (bubbleRect.width - barWidth) / 2),
  );
  const aboveY = bubbleRect.y - barHeight - space.s;
  const belowY = bubbleRect.y + bubbleRect.height + space.s;
  const maxY = metrics.height - metrics.bottom - barHeight - space.m;
  const y = aboveY >= safeTop ? aboveY : Math.min(maxY, belowY);
  return { x: Math.round(x), y: Math.round(y) };
}

function renderFirstConnectGuide(rt: OverlayRuntime): void {
  clearLayer(rt.firstConnectLayer);
  rt.firstConnectTargetRect = null;
  rt.firstConnectPointer.visible = false;
  if (rt.deps.isBlockedByFullScreen()) return;

  const guide = rt.deps.getFirstConnectState();
  if (guide.stage !== 'g2_button' && guide.stage !== 'g3_d4b_place') return;

  const { metrics } = rt.deps;
  const maxWidth = Math.min(352, metrics.width - space.l * 2);
  if (guide.stage === 'g2_button') {
    const anchors = rt.deps.getFirstConnectAnchors();
    if (!anchors) return;
    const bar = createFirstConnectHintBar({
      stage: 'g2_button',
      maxWidth,
      onDismiss: rt.deps.onDismissFirstConnect,
    });
    const pos = computeFirstConnectG2BarPos(metrics, anchors.bubbleRect, bar.width, bar.height);
    bar.view.position.set(pos.x, pos.y);
    rt.firstConnectLayer.addChild(bar.view);
    rt.firstConnectTargetRect = anchors.connectButtonRect;
    positionHudPointerAtTarget(
      rt.firstConnectPointer,
      rt.firstConnectTargetRect,
      resolveHudPointerPhase(rt),
    );
    return;
  }

  const bar = createFirstConnectHintBar({
    stage: 'g3_d4b_place',
    maxWidth,
    onDismiss: rt.deps.onDismissFirstConnect,
  });
  const bottomReserve = rt.deps.hasActiveBuildPreview()
    ? BANNER_HEIGHT_PREVIEW_RESERVE
    : space.xl + 4;
  bar.view.position.set(
    Math.round((metrics.width - bar.width) / 2),
    Math.round(metrics.height - metrics.bottom - bar.height - bottomReserve),
  );
  rt.firstConnectLayer.addChild(bar.view);
}

function clearLayer(layer: Container): void {
  for (const ch of layer.removeChildren()) ch.destroy({ children: true });
}

function renderActiveOnboardingHud(rt: OverlayRuntime, vm: OnboardingViewModel): void {
  const skipRect = rt.deps.getSkipButtonRect();
  const spotlightRect =
    vm.spotlightTarget !== 'none' ? rt.deps.getSpotlightRect(vm.spotlightTarget) : null;
  if (vm.maskMode === 'dimmed') {
    renderDimmedScrim(rt, spotlightRect, skipRect);
  }
  mountGoalChipsIfVisible(rt, vm);
  mountGuideBannerAndSkipControls(rt, vm, skipRect);

  const needsHudPointer =
    !vm.skipConfirmVisible && vm.maskMode !== 'map_guided' && spotlightRect !== null;
  if (needsHudPointer) {
    rt.pointerTargetRect = spotlightRect;
    positionHudPointerAtTarget(rt.pointerGraphics, spotlightRect, resolveHudPointerPhase(rt));
  }
}

function syncOnboardingVisuals(rt: OverlayRuntime): void {
  if (rt.disposed) return;
  clearLayer(rt.scrimLayer);
  clearLayer(rt.chromeLayer);
  rt.pointerTargetRect = null;
  rt.pointerGraphics.visible = false;

  const blocked = rt.deps.isBlockedByFullScreen();
  const vm = rt.deps.getController()?.getViewModel() ?? null;
  if (vm) rt.mapGuide.sync(vm, { blockOutro: blocked });
  if (vm?.active && !blocked) {
    renderActiveOnboardingHud(rt, vm);
  }
  renderFirstConnectGuide(rt);
}

function updateOverlayPointers(rt: OverlayRuntime, phase01: number): void {
  if (rt.pointerTargetRect) {
    positionHudPointerAtTarget(rt.pointerGraphics, rt.pointerTargetRect, phase01);
  }
  if (rt.firstConnectTargetRect) {
    positionHudPointerAtTarget(rt.firstConnectPointer, rt.firstConnectTargetRect, phase01);
  }
}

function stepOverlayFrame(rt: OverlayRuntime, deltaMs: number): void {
  if (rt.disposed || deltaMs <= 0) return;
  const blocked = rt.deps.isBlockedByFullScreen();
  rt.mapGuide.setOutroBlocked(blocked);
  if (!blocked) {
    rt.mapGuide.step(deltaMs);
  }
  if (rt.frozenPointerPhase !== null) return;
  if (!rt.pointerTargetRect && !rt.firstConnectTargetRect) return;
  rt.pointerElapsedMs = (rt.pointerElapsedMs + deltaMs) % MAP_TAP_PULSE_PERIOD_MS;
  updateOverlayPointers(rt, resolveHudPointerPhase(rt));
}

function createOverlayRuntime(deps: OnboardingOverlayDeps): OverlayRuntime {
  const hudLayer = new Container();
  hudLayer.label = 'onboarding-hud-overlay';
  const scrimLayer = new Container();
  scrimLayer.label = 'onboarding-scrim-layer';
  const chromeLayer = new Container();
  chromeLayer.label = 'onboarding-chrome-layer';
  const pointerGraphics = new Graphics();
  pointerGraphics.label = 'onboarding-hud-pointer';
  pointerGraphics.eventMode = 'none';
  pointerGraphics.visible = false;
  const firstConnectLayer = new Container();
  firstConnectLayer.label = 'onboarding-first-connect-layer';
  const firstConnectPointer = new Graphics();
  firstConnectPointer.label = 'onboarding-first-connect-pointer';
  firstConnectPointer.eventMode = 'none';
  firstConnectPointer.visible = false;
  hudLayer.addChild(
    scrimLayer,
    chromeLayer,
    pointerGraphics,
    firstConnectLayer,
    firstConnectPointer,
  );
  return {
    deps,
    hudLayer,
    scrimLayer,
    chromeLayer,
    pointerGraphics,
    firstConnectLayer,
    firstConnectPointer,
    mapGuide: createOnboardingMapGuide({
      getMapView: deps.getMapView,
      getController: deps.getController,
    }),
    pointerElapsedMs: 0,
    frozenPointerPhase: null,
    pointerTargetRect: null,
    firstConnectTargetRect: null,
    disposed: false,
  };
}

/** 创建新手引导与首次“去接上”双层叠加组件（地图引导层 + HUD 遮罩/卡片/手指层）。 */
export function createOnboardingOverlay(deps: OnboardingOverlayDeps): OnboardingOverlayHandle {
  const rt = createOverlayRuntime(deps);
  return {
    mapLayer: rt.mapGuide.view,
    hudLayer: rt.hudLayer,
    sync: () => {
      syncOnboardingVisuals(rt);
    },
    onCameraChange() {
      rt.mapGuide.redrawForCamera();
      if (rt.deps.getFirstConnectState().stage === 'g2_button') {
        renderFirstConnectGuide(rt);
      }
    },
    step: (deltaMs) => {
      stepOverlayFrame(rt, deltaMs);
    },
    setPointerPhase(phase01) {
      rt.frozenPointerPhase = phase01;
      rt.mapGuide.setPointerPhase(phase01);
      updateOverlayPointers(rt, resolveHudPointerPhase(rt));
    },
    setOutroProgress: (t) => {
      rt.mapGuide.setOutroProgress(t);
    },
    setOutroPaused: (paused) => {
      rt.mapGuide.setOutroPaused(paused);
    },
    destroy() {
      rt.disposed = true;
      rt.mapGuide.destroy();
      rt.hudLayer.destroy({ children: true });
    },
  };
}
