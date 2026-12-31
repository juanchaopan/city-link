/**
 * I3b 历史城市只读参观整屏（对齐 I3b.jpg）。
 *
 * 展示历史城市结束那一刻的灰色 2.5D 地图，隐藏全部 HUD 数值与底部按钮；
 * 顶部胶囊左侧条含返回、`城名 · LvN`、原因图标 + 北京时间结束日期；
 * 点楼只弹只读气泡（建筑种类/星级/人口或岗位，无税、无钱、无操作按钮）。
 */

import type { HistoryCitySummary } from '@city-link/protocol';
import type { VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { resolveCityDisplayName } from '../../game/start-flow-types';
import {
  createVisitCityView,
  type VisitCityViewHandle,
  type VisitInspectTarget,
} from '../../render/visit-city-view';
import { resolveTopBarY } from '../components';
import { formatPopulation } from '../format';
import { type BubbleOverlayHandle, createBubbleOverlay } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawStarGlyph } from './economy-icons';
import { drawEndReasonIcon, formatBeijingDate } from './my-city-icons';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, size, space } = tokens;

export interface HistoryVisitScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly summary: HistoryCitySummary;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
  readonly avatarId?: number;
  readonly instant?: boolean;
  readonly onBack: () => void;
}

export interface HistoryVisitScreenHandle extends ScreenView {
  readonly cityView: VisitCityViewHandle;
  showInspectTarget(target: VisitInspectTarget | null): void;
}

function createCircularVisitBackButton(onBack: () => void): ButtonContainer {
  const dim = size.backButton;
  const r = dim / 2;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .circle(r, r, r - 2)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const glyph = createText('<', { fill: color.goldLight, fontSize: 20, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(r - 1, r);
  visual.addChild(glyph);

  const btn = new ButtonContainer(visual);
  btn.label = 'history-visit-back-btn';
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(onBack);
  return btn;
}

function createHistoryVisitTopBanner(
  metrics: UiLayoutMetrics,
  summary: HistoryCitySummary,
  onBack: () => void,
  avatarId: number,
): Container {
  const banner = new Container();
  banner.label = 'history-visit-top-banner';
  const topY = resolveTopBarY(metrics);
  const leftMargin = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const barW = Math.max(168, metrics.width - leftMargin - rightReserve);
  const pillH = size.topBarHeight;
  const pillY = topY + Math.round((size.backButton - pillH) / 2);

  const pillBg = new Graphics()
    .roundRect(leftMargin + 16, pillY, barW - 16, pillH, pillH / 2)
    .fill({ color: color.navy, alpha: 0.94 })
    .stroke({ color: color.gold, width: 2 });
  banner.addChild(pillBg);

  const backBtn = createCircularVisitBackButton(onBack);
  backBtn.position.set(leftMargin, topY);
  banner.addChild(backBtn);

  const dateText = createText(
    formatBeijingDate(summary.endedAt),
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const dateChipW = Math.ceil(dateText.width) + 28;
  const dateChipH = 26;
  const dateChipX = leftMargin + barW - dateChipW - 6;
  const dateChipY = pillY + Math.round((pillH - dateChipH) / 2);

  const chipG = new Graphics()
    .roundRect(dateChipX, dateChipY, dateChipW, dateChipH, dateChipH / 2)
    .fill(color.parchment)
    .stroke({ color: color.goldStroke, width: 1.4 });
  drawEndReasonIcon(chipG, summary.endReason, dateChipX + 13, dateChipY + dateChipH / 2, 7.5);
  banner.addChild(chipG);

  dateText.anchor.set(0, 0.5);
  dateText.position.set(dateChipX + 23, dateChipY + dateChipH / 2);
  banner.addChild(dateText);

  const displayName = resolveCityDisplayName(summary, avatarId);
  const titleText = createText(
    `${displayName} · Lv${String(summary.level)}`,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  titleText.label = 'history-visit-title';
  titleText.anchor.set(0, 0.5);
  titleText.position.set(leftMargin + size.backButton + 8, pillY + pillH / 2);
  banner.addChild(titleText);

  return banner;
}

function buildReadonlyInspectContent(target: VisitInspectTarget): {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
} {
  const content = new Container();
  content.label = 'history-visit-inspect-content';

  const title = createText(
    target.title,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m, space.s + 2);
  content.addChild(title);

  let maxW = Math.ceil(title.width) + space.m * 2;
  let y = space.s + Math.ceil(title.height) + 6;

  if (target.stars !== undefined && target.stars > 0) {
    const starsG = new Graphics();
    for (let i = 0; i < target.stars; i += 1) {
      drawStarGlyph(starsG, space.m + 7 + i * 16, y + 6, 6);
    }
    content.addChild(starsG);
    maxW = Math.max(maxW, space.m * 2 + target.stars * 16);
    y += 18;
  }

  if (target.populationOrJobs !== undefined && target.populationOrJobs > 0) {
    const labelStr = target.isResidential
      ? `居民 ${formatPopulation(target.populationOrJobs)} 人`
      : `岗位 ${formatPopulation(target.populationOrJobs)} 个`;
    const popText = createText(
      labelStr,
      { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    popText.position.set(space.m, y);
    content.addChild(popText);
    maxW = Math.max(maxW, Math.ceil(popText.width) + space.m * 2);
    y += Math.ceil(popText.height) + 4;
  }

  return { content, width: Math.max(128, maxW), height: Math.max(46, y + space.s) };
}

function createVisitBubbleController(
  metrics: UiLayoutMetrics,
  bubbleLayer: Container,
  instant?: boolean,
) {
  let active: { readonly target: VisitInspectTarget; readonly handle: BubbleOverlayHandle } | null =
    null;
  const dismiss = () => {
    if (!active) return;
    active.handle.destroy();
    active = null;
    bubbleLayer.removeChildren();
  };
  return {
    hasBubble: () => active !== null,
    dismiss,
    show(target: VisitInspectTarget | null) {
      dismiss();
      if (!target) return;
      const built = buildReadonlyInspectContent(target);
      const safeTop = Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0) + 44;
      const handle = createBubbleOverlay({
        content: built.content,
        width: built.width,
        height: built.height,
        anchor: { x: target.screenX, y: target.screenY },
        viewport: { width: metrics.width, height: metrics.height },
        safeTop,
        instant,
        onOutOfView: dismiss,
      });
      handle.view.label = 'history-visit-inspect-bubble';
      active = { target, handle };
      bubbleLayer.addChild(handle.view);
    },
    syncAnchor(project: (wx: number, wy: number) => { readonly x: number; readonly y: number }) {
      if (!active) return;
      const pos = project(active.target.worldX, active.target.worldY);
      active.handle.updateAnchor(pos.x, pos.y);
    },
    step(deltaMs: number) {
      active?.handle.step(deltaMs);
    },
  };
}

/** 创建 I3b 历史城市只读灰色参观页面。 */
export function createHistoryVisitScreen(
  options: HistoryVisitScreenOptions,
): HistoryVisitScreenHandle {
  const { metrics, summary } = options;
  const view = new Container();
  view.label = 'history-visit-screen';
  const bubbleLayer = new Container();
  bubbleLayer.label = 'history-visit-bubble-layer';
  const bubbles = createVisitBubbleController(metrics, bubbleLayer, options.instant);

  const cityView = createVisitCityView({
    viewport: { width: metrics.width, height: metrics.height },
    terrain: options.terrain,
    visitSnapshot: options.visitSnapshot,
    isOverlayOpen: bubbles.hasBubble,
    onDismissOverlay: bubbles.dismiss,
    onSelectTarget: (target) => {
      bubbles.show(target);
    },
    onCameraChange: () => {
      bubbles.syncAnchor((wx, wy) => cityView.camera.worldToScreen(wx, wy));
    },
  });

  view.addChild(
    cityView.view,
    bubbleLayer,
    createHistoryVisitTopBanner(metrics, summary, options.onBack, options.avatarId ?? 1),
  );
  return {
    view,
    cityView,
    showInspectTarget: (target) => {
      bubbles.show(target);
    },
    tickFrame(deltaMs) {
      cityView.update(deltaMs);
      bubbles.step(deltaMs);
    },
    handleWheelZoom(event: WheelZoomInput) {
      cityView.handleWheelZoom(event);
    },
    destroy() {
      bubbles.dismiss();
      cityView.destroy();
      view.destroy({ children: true });
    },
  };
}
