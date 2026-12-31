/**
 * K1 城市结束整屏（对齐 K1.jpg）。
 *
 * - 整屏背景为城市最后一眼灰色全景（优先由 `CTVS v1` 参观快照 + 地形渲染，缺失时程序化灰阶兜底）；
 * - 居中羊皮纸卡片：标题 `<城名>结束了`、居中结束原因矢量图标、一行原因短语、
 *   `<YYYY-MM-DD 北京日期> · LvN · M 人`、绿色主按钮“开新城”、青色次按钮“看历史城市”；
 * - 无关闭按钮；每次打开游戏停在此页直到点“开新城”。
 */

import { Container, Graphics, Rectangle } from 'pixi.js';
import type { CityEndedScreenState } from '../../game/start-flow';
import { createVisitThumbnail } from '../../render/visit-thumbnail';
import { createActionButton, createParchmentPanel } from '../components';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawEndReasonIcon, formatBeijingDate, getEndReasonPhrase } from './my-city-icons';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, space } = tokens;

export interface CityEndedScreenActions extends Pick<
  StartFlowUiActions,
  | 'onStartNewCity'
  | 'getMyCityController'
  | 'myCityController'
  | 'getClientSettingsStore'
  | 'clientSettingsStore'
  | 'getNotifySubscribeController'
  | 'notifySubscribeController'
  | 'onRequestCustomTextInput'
  | 'onDismissTextInput'
> {
  readonly onOpenHistoryCities?: () => void;
}

function addEndedReasonDetails(
  panel: ReturnType<typeof createParchmentPanel>,
  cx: number,
  state: CityEndedScreenState,
): void {
  const iconG = new Graphics();
  iconG.label = `city-ended-reason-icon-${state.endedCity.endReason}`;
  drawEndReasonIcon(iconG, state.endedCity.endReason, cx, panel.contentTop + 34, 26);

  const reasonLabel = createText(
    getEndReasonPhrase(state.endedCity.endReason),
    {
      fill: color.ink,
      fontSize: fontSize.title,
      fontWeight: 'bold',
      wordWrap: true,
      wordWrapWidth: panel.contentWidth,
      align: 'center',
    },
    false,
  );
  reasonLabel.label = 'city-ended-reason-text';
  reasonLabel.anchor.set(0.5, 0);
  reasonLabel.position.set(cx, panel.contentTop + 72);

  const dateStr = formatBeijingDate(state.endedCity.endedAt);
  const level = state.endedCity.level ?? 1;
  const population = state.endedCity.population ?? 0;
  const subtitleText = createText(
    `${dateStr} · Lv${String(level)} · ${formatPopulation(population)} 人`,
    { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  subtitleText.label = 'city-ended-meta-text';
  subtitleText.anchor.set(0.5, 0);
  subtitleText.position.set(cx, panel.contentTop + 102);
  panel.view.addChild(iconG, reasonLabel, subtitleText);

  if (state.errorText) {
    const err = createText(
      state.errorText,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    err.label = 'city-ended-error-text';
    err.anchor.set(0.5, 0);
    err.position.set(cx, panel.contentTop + 124);
    panel.view.addChild(err);
  }
}

function populateCityEndedPanel(
  panel: ReturnType<typeof createParchmentPanel>,
  panelSize: { readonly w: number; readonly h: number },
  state: CityEndedScreenState,
  callbacks: { readonly onStartNewCity: () => void; readonly onOpenHistory: () => void },
): void {
  addEndedReasonDetails(panel, Math.round(panelSize.w / 2), state);
  const startBtnY = panelSize.h - space.l - 48 - space.s - 48;
  const startBtn = createActionButton({
    label: state.loadingNewCity ? '准备中…' : '开新城',
    variant: 'green',
    width: panel.contentWidth,
    height: 48,
    loading: state.loadingNewCity,
    disabled: state.loadingNewCity,
    onPress: callbacks.onStartNewCity,
  });
  startBtn.label = 'city-ended-new-city-btn';
  startBtn.position.set(panel.contentPadding, startBtnY);

  const historyBtn = createActionButton({
    label: '看历史城市',
    variant: 'cyan',
    width: panel.contentWidth,
    height: 48,
    disabled: state.loadingNewCity,
    onPress: callbacks.onOpenHistory,
  });
  historyBtn.label = 'city-ended-history-btn';
  historyBtn.position.set(panel.contentPadding, panelSize.h - space.l - 48);
  panel.view.addChild(startBtn, historyBtn);
}

export interface CityEndedScreenView extends ScreenView {
  updateState(next: CityEndedScreenState): void;
}

export interface HistoryOverlayBridge {
  open(): void;
  updateState?(next: CityEndedScreenState): void;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
  destroy(): void;
}

function createEndedPanorama(metrics: UiLayoutMetrics, state: CityEndedScreenState) {
  return createVisitThumbnail({
    width: metrics.width,
    height: metrics.height,
    visitSnapshot: state.visitSnapshot ?? null,
    terrain: state.terrain ?? null,
    grayscale: true,
    seed: state.endedCity.endedAt % 113,
  });
}

function shouldRebuildEndedPanorama(
  prev: CityEndedScreenState,
  next: CityEndedScreenState,
): boolean {
  return (
    prev.visitSnapshot !== next.visitSnapshot ||
    prev.terrain !== next.terrain ||
    prev.endedCity.endedAt !== next.endedCity.endedAt
  );
}

function buildEndedCardKey(state: CityEndedScreenState): string {
  const c = state.endedCity;
  return JSON.stringify([
    c.name,
    c.endReason,
    c.endedAt,
    c.level ?? 1,
    c.population ?? 0,
    state.loadingNewCity,
    state.errorText,
  ]);
}

function buildEndedCardPanel(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  onStartNewCity: () => void,
  onOpenHistory: () => void,
): Container {
  const panelW = Math.min(344, metrics.width - 42);
  const panelH = state.errorText ? 314 : 296;
  const panel = createParchmentPanel({
    title: `${state.endedCity.name}结束了`,
    width: panelW,
    height: panelH,
  });
  panel.view.label = 'city-ended-panel';
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2),
  );
  populateCityEndedPanel(panel, { w: panelW, h: panelH }, state, { onStartNewCity, onOpenHistory });
  return panel.view;
}

function buildCityEndedShell(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  actions: CityEndedScreenActions,
  mountHistoryOverlay?: (layer: Container) => HistoryOverlayBridge,
) {
  const view = new Container();
  view.label = 'city-ended-screen';

  const panoramaLayer = new Container();
  const panorama = createEndedPanorama(metrics, state);
  panoramaLayer.addChild(panorama.view);

  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.24 });
  scrim.eventMode = 'static';
  scrim.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);

  const overlayLayer = new Container();
  overlayLayer.label = 'city-ended-history-overlay-layer';
  const historyHost = mountHistoryOverlay?.(overlayLayer) ?? null;

  const openHistory = () => {
    if (actions.onOpenHistoryCities) actions.onOpenHistoryCities();
    else historyHost?.open();
  };
  const panelLayer = new Container();
  panelLayer.addChild(buildEndedCardPanel(metrics, state, actions.onStartNewCity, openHistory));
  view.addChild(panoramaLayer, scrim, panelLayer, overlayLayer);
  return { view, panoramaLayer, panorama, panelLayer, historyHost, openHistory };
}

/** 创建 K1 城市结束整屏（支持传入子页面宿主以便“看历史城市”直通 J1 并返回 K1）。 */
export function createCityEndedScreen(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  actions: CityEndedScreenActions,
  mountHistoryOverlay?: (layer: Container) => HistoryOverlayBridge,
): CityEndedScreenView {
  const shell = buildCityEndedShell(metrics, state, actions, mountHistoryOverlay);
  let panorama = shell.panorama;
  let currentState = state;
  let lastCardKey = buildEndedCardKey(state);
  let destroyed = false;

  return {
    view: shell.view,
    updateState(next) {
      if (destroyed) return;
      const prev = currentState;
      currentState = next;
      if (shouldRebuildEndedPanorama(prev, next)) {
        shell.panoramaLayer.removeChildren();
        panorama.destroy();
        panorama = createEndedPanorama(metrics, next);
        shell.panoramaLayer.addChild(panorama.view);
      }
      const nextCardKey = buildEndedCardKey(next);
      if (nextCardKey !== lastCardKey) {
        lastCardKey = nextCardKey;
        for (const ch of shell.panelLayer.removeChildren()) ch.destroy({ children: true });
        shell.panelLayer.addChild(
          buildEndedCardPanel(metrics, next, actions.onStartNewCity, shell.openHistory),
        );
      }
      shell.historyHost?.updateState?.(next);
    },
    tickFrame(deltaMs) {
      shell.historyHost?.tickFrame(deltaMs);
    },
    handleWheelZoom(event) {
      shell.historyHost?.handleWheelZoom(event);
    },
    handlePointerCancel(pointerId) {
      shell.historyHost?.handlePointerCancel(pointerId);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      shell.historyHost?.destroy();
      shell.panoramaLayer.removeChildren();
      panorama.destroy();
      shell.view.destroy({ children: true });
    },
  };
}
