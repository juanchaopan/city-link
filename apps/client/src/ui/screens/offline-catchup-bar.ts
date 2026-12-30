/**
 * B2a 离线补算进度条组件：
 * - 位于顶栏第二行信息条下方，右侧避让信封/我的城市竖列；
 * - 显示沙漏图标、“城市正在赶上来”和只增不减的百分比；
 * - 走满到 100% 后按设计在 200 ms 内淡出隐藏；支持确定性静态预览（62%）。
 */

import { Container, Graphics } from 'pixi.js';
import type { OfflineCatchUpUiState } from '../../game/offline-catch-up-runner';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawHourglassIcon } from './economy-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

const BAR_HEIGHT = 54;
const BAR_RIGHT_RESERVE = 62;
const BAR_MIN_WIDTH = 200;
const BAR_PAD_X = 12;
const BAR_TRACK_Y = 34;
const BAR_TRACK_HEIGHT = 10;
const BAR_FADE_OUT_MS = 200;
const ROW2_PILL_HEIGHT = 28;

export interface CatchUpBannerLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface OfflineCatchUpBarStatus {
  readonly visible: boolean;
  readonly progress: number;
  readonly fadingOut: boolean;
  readonly alpha: number;
}

export interface OfflineCatchUpBarHandle {
  readonly view: Container;
  syncState(state: OfflineCatchUpUiState | undefined): void;
  setStaticPreview(progressPercent: number | null): void;
  step(deltaMs: number): void;
  getStatus(): OfflineCatchUpBarStatus;
  destroy(): void;
}

/** 计算 B2a 进度条排布：位于顶栏第二行信息条下方，右侧让开信封与我的城市按钮。 */
export function computeCatchUpBannerLayout(
  metrics: UiLayoutMetrics,
  row2BottomY: number,
): CatchUpBannerLayout {
  const x = space.s + 2;
  const y = row2BottomY + space.s;
  const width = Math.max(BAR_MIN_WIDTH, metrics.width - x - BAR_RIGHT_RESERVE);
  return { x, y, width, height: BAR_HEIGHT };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function drawTrackFill(fillGraphics: Graphics, trackWidth: number, progress: number): void {
  fillGraphics.clear();
  const innerW = Math.round(((trackWidth - 2) * clampPercent(progress)) / 100);
  if (innerW <= 0) return;
  const fillH = BAR_TRACK_HEIGHT - 2;
  const r = Math.min(fillH / 2, innerW / 2);
  fillGraphics.roundRect(1, 1, innerW, fillH, r).fill(color.gold);
  if (innerW >= 6) {
    fillGraphics
      .roundRect(2, 2, innerW - 2, Math.max(2, Math.round(fillH * 0.42)), Math.min(2, r))
      .fill({ color: color.goldBright, alpha: 0.55 });
  }
}

interface BarRuntime {
  readonly view: Container;
  readonly fillGraphics: Graphics;
  readonly percentText: ReturnType<typeof createText>;
  readonly trackWidth: number;
  visible: boolean;
  progress: number;
  fadingOut: boolean;
  fadeElapsedMs: number;
  staticPreview: boolean;
}

function applyBarProgress(rt: BarRuntime, nextPercent: number): void {
  const clamped = clampPercent(nextPercent);
  rt.progress = clamped;
  rt.percentText.text = `${String(clamped)}%`;
  drawTrackFill(rt.fillGraphics, rt.trackWidth, clamped);
}

function hideBar(rt: BarRuntime): void {
  rt.visible = false;
  rt.fadingOut = false;
  rt.fadeElapsedMs = 0;
  rt.progress = 0;
  rt.view.visible = false;
  rt.view.alpha = 1;
}

function beginFadeOut(rt: BarRuntime): void {
  if (!rt.visible || rt.fadingOut) return;
  rt.fadingOut = true;
  rt.fadeElapsedMs = 0;
}

function syncCatchUpState(rt: BarRuntime, state: OfflineCatchUpUiState | undefined): void {
  if (rt.staticPreview) return;
  if (!state) {
    beginFadeOut(rt);
    return;
  }
  if (state.active) {
    const base = rt.visible && !rt.fadingOut ? rt.progress : 0;
    rt.visible = true;
    rt.fadingOut = false;
    rt.fadeElapsedMs = 0;
    rt.view.visible = true;
    rt.view.alpha = 1;
    applyBarProgress(rt, Math.max(base, clampPercent(state.progress)));
    return;
  }
  if (rt.visible && state.phase === 'completed') {
    applyBarProgress(rt, 100);
  }
  beginFadeOut(rt);
}

function stepBarFade(rt: BarRuntime, deltaMs: number): void {
  if (rt.staticPreview || !rt.fadingOut || deltaMs <= 0) return;
  rt.fadeElapsedMs += deltaMs;
  const ratio = Math.min(1, rt.fadeElapsedMs / BAR_FADE_OUT_MS);
  rt.view.alpha = Math.max(0, 1 - ratio);
  if (ratio >= 1) {
    hideBar(rt);
  }
}

function buildCatchUpVisuals(layout: CatchUpBannerLayout) {
  const view = new Container();
  view.label = 'offline-catchup-bar';
  view.position.set(layout.x, layout.y);
  view.eventMode = 'none';
  view.interactiveChildren = false;
  view.visible = false;

  const panel = new Graphics()
    .roundRect(0, 2, layout.width, layout.height, radius.m)
    .fill({ color: color.scrim, alpha: 0.3 })
    .roundRect(0, 0, layout.width, layout.height, radius.m)
    .fill({ color: color.navy, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.6 })
    .roundRect(3, 2, layout.width - 6, 12, radius.s)
    .fill({ color: color.navySurface, alpha: 0.45 });
  drawHourglassIcon(panel, BAR_PAD_X + 7, 17, 0.9);
  view.addChild(panel);

  const titleText = createText(
    '城市正在赶上来',
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  titleText.label = 'offline-catchup-title';
  titleText.anchor.set(0, 0.5);
  titleText.position.set(BAR_PAD_X + 20, 17);

  const percentText = createText(
    '0%',
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  percentText.label = 'offline-catchup-percent';
  percentText.anchor.set(1, 0.5);
  percentText.position.set(layout.width - BAR_PAD_X, 17);

  const trackWidth = Math.max(40, layout.width - BAR_PAD_X * 2);
  const track = new Graphics()
    .roundRect(0, 0, trackWidth, BAR_TRACK_HEIGHT, BAR_TRACK_HEIGHT / 2)
    .fill(color.navyDark)
    .stroke({ color: color.navyBorder, width: 1.2 });
  track.position.set(BAR_PAD_X, BAR_TRACK_Y);

  const fillGraphics = new Graphics();
  fillGraphics.label = 'offline-catchup-fill';
  fillGraphics.position.set(BAR_PAD_X, BAR_TRACK_Y);

  view.addChild(titleText, percentText, track, fillGraphics);
  return { view, percentText, fillGraphics, trackWidth };
}

/** 创建 B2a 离线补算进度条句柄。 */
export function createOfflineCatchUpBar(
  metrics: UiLayoutMetrics,
  row2BottomY = metrics.top + ROW2_PILL_HEIGHT + 52,
): OfflineCatchUpBarHandle {
  const layout = computeCatchUpBannerLayout(metrics, row2BottomY);
  const { view, percentText, fillGraphics, trackWidth } = buildCatchUpVisuals(layout);
  const rt: BarRuntime = {
    view,
    fillGraphics,
    percentText,
    trackWidth,
    visible: false,
    progress: 0,
    fadingOut: false,
    fadeElapsedMs: 0,
    staticPreview: false,
  };

  return {
    view,
    syncState: (state) => {
      syncCatchUpState(rt, state);
    },
    setStaticPreview(progressPercent) {
      if (progressPercent === null) {
        rt.staticPreview = false;
        hideBar(rt);
        return;
      }
      rt.staticPreview = true;
      rt.visible = true;
      rt.fadingOut = false;
      rt.fadeElapsedMs = 0;
      rt.view.visible = true;
      rt.view.alpha = 1;
      applyBarProgress(rt, progressPercent);
    },
    step: (deltaMs) => {
      stepBarFade(rt, deltaMs);
    },
    getStatus: () => ({
      visible: rt.visible,
      progress: rt.progress,
      fadingOut: rt.fadingOut,
      alpha: rt.view.alpha,
    }),
    destroy() {
      view.destroy({ children: true });
    },
  };
}
