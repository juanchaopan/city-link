/**
 * K2 结束确认整屏（对齐 K2.jpg）。
 *
 * 入口：C5 满级“开新城”或 J2 设置“结束这座城市”。
 * 左上返回回到进入它的页面，什么都不改；红色长按按钮按住约 1 秒执行结束城市（支持有广告/无广告两态与断网置灰）。
 */

import type { VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { EndCurrentCityResult } from '../../game/my-city-controller';
import { createLv1EmptyLandThumbnail, createVisitThumbnail } from '../../render/visit-thumbnail';
import {
  createNavyBackdrop,
  createOfflineBadge,
  createTopBar,
  resolveTopBarY,
} from '../components';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createHoldButton, type HoldButtonHandle } from './hold-button';
import { drawCrossedCoinIcon, drawCrossedMedalIcon, drawEndedCityIcon } from './my-city-icons';
import type { ScreenView, UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

export interface CityEndConfirmScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly cityName: string;
  readonly level: number;
  readonly population: number;
  readonly isOnline: boolean;
  readonly adAvailable: boolean;
  readonly visitSnapshot?: VisitSnapshotData | null;
  readonly terrain?: TerrainData | null;
  readonly initialHoldProgress?: number;
  readonly onBack: () => void;
  readonly onConfirmEnd: () => Promise<EndCurrentCityResult>;
}

export interface CityEndConfirmScreenHandle extends ScreenView {
  readonly holdButton: HoldButtonHandle;
}

function createComparisonCard(params: {
  readonly width: number;
  readonly height: number;
  readonly thumbView: Container;
  readonly thumbH: number;
  readonly title: string;
  readonly subtitle: string;
  readonly label: string;
}): Container {
  const { width, height, thumbView, thumbH, title, subtitle, label } = params;
  const card = new Container();
  card.label = label;
  card.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.5 }),
  );
  const pad = 8;
  thumbView.position.set(pad, pad);
  card.addChild(thumbView);
  card.addChild(
    new Graphics()
      .roundRect(pad, pad, width - pad * 2, thumbH, radius.s)
      .stroke({ color: color.brown, width: 1.4 }),
  );

  const titleText = createText(
    title,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  titleText.position.set(pad + 2, pad + thumbH + 10);
  const subText = createText(
    subtitle,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  subText.position.set(pad + 2, pad + thumbH + 34);
  card.addChild(titleText, subText);
  return card;
}

function createCarryOverPanel(width: number, cityName: string): Container {
  const height = 98;
  const panel = new Container();
  panel.label = 'end-confirm-carry-panel';
  panel.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.5 }),
  );

  const heading = createText(
    '带到新城的',
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  heading.position.set(space.l, space.m);
  panel.addChild(heading);

  const chipLabel = createText(
    `${cityName} ✓`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const chipW = Math.max(92, Math.ceil(chipLabel.width) + 26);
  const chipH = 34;
  const rowY = 48;
  const chipX = Math.max(space.l, Math.round(width * 0.14));
  panel.addChild(
    new Graphics()
      .roundRect(chipX, rowY, chipW, chipH, radius.s)
      .fill(color.parchmentDark)
      .stroke({ color: color.goldStroke, width: 1.4 }),
  );
  chipLabel.anchor.set(0.5, 0.5);
  chipLabel.position.set(chipX + chipW / 2, rowY + chipH / 2);
  panel.addChild(chipLabel);

  const iconsG = new Graphics();
  const medalX = chipX + chipW + 32;
  const iconY = rowY + chipH / 2;
  drawCrossedMedalIcon(iconsG, medalX, iconY, 15);
  drawCrossedCoinIcon(iconsG, medalX + 46, iconY, 15);
  panel.addChild(iconsG);

  return panel;
}

function buildComparisonRow(
  options: CityEndConfirmScreenOptions,
  contentW: number,
  ownedThumbnails: { destroy(): void }[],
): Container {
  const row = new Container();
  row.label = 'end-confirm-comparison-row';
  const arrowGap = 32;
  const cardW = Math.floor((contentW - arrowGap) / 2);
  const thumbW = cardW - 16;
  const thumbH = Math.min(126, Math.max(94, Math.round(thumbW * 0.8)));
  const cardH = thumbH + 72;

  const leftThumb = createVisitThumbnail({
    width: thumbW,
    height: thumbH,
    visitSnapshot: options.visitSnapshot,
    terrain: options.terrain,
    grayscale: false,
    cornerRadius: radius.s,
  });
  const rightThumb = createLv1EmptyLandThumbnail(thumbW, thumbH, radius.s);
  ownedThumbnails.push(leftThumb, rightThumb);

  const leftCard = createComparisonCard({
    width: cardW,
    height: cardH,
    thumbView: leftThumb.view,
    thumbH,
    title: options.cityName,
    subtitle: `Lv${String(options.level)} · ${formatPopulation(options.population)} 人`,
    label: 'end-confirm-current-card',
  });
  const rightCard = createComparisonCard({
    width: cardW,
    height: cardH,
    thumbView: rightThumb.view,
    thumbH,
    title: '新城',
    subtitle: 'Lv1 · 空地',
    label: 'end-confirm-new-card',
  });
  rightCard.position.set(cardW + arrowGap, 0);

  const arrow = createText(
    '→',
    { fill: color.goldLight, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  arrow.anchor.set(0.5, 0.5);
  arrow.position.set(cardW + arrowGap / 2, Math.round(cardH / 2));

  row.addChild(leftCard, arrow, rightCard);
  return row;
}

function resolveHoldLabels(
  options: Pick<CityEndConfirmScreenOptions, 'isOnline' | 'adAvailable'>,
): {
  readonly buttonText: string;
  readonly caption: string;
} {
  if (!options.isOnline) {
    return { buttonText: '按住结束', caption: '需联网才能结束城市' };
  }
  if (options.adAvailable) {
    return { buttonText: '▶ 按住结束', caption: '按住约 1 秒，再看一次视频' };
  }
  return { buttonText: '按住结束', caption: '按住就结束，不限次数' };
}

function extractEndConfirmFailureMessage(res: EndCurrentCityResult): string | undefined {
  if (res.status === 'failed' || res.status === 'disabled' || res.status === 'unavailable') {
    return res.message;
  }
  return undefined;
}

function mountEndHoldActionArea(
  view: Container,
  options: CityEndConfirmScreenOptions,
  geom: { readonly pad: number; readonly contentW: number; readonly actionY: number },
  isDestroyed: () => boolean,
): HoldButtonHandle {
  const labels = resolveHoldLabels(options);
  const statusText = createText(
    labels.caption,
    { fill: color.textSecondary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  statusText.label = 'end-confirm-caption';
  statusText.anchor.set(0.5, 0);

  let submitting = false;
  const reset = (message?: string) => {
    submitting = false;
    holdButton.cancelHold();
    holdButton.setText(labels.buttonText);
    if (!message) return;
    statusText.text = message;
    statusText.style.fill = color.dangerLight;
  };

  const holdButton = createHoldButton({
    name: 'end-confirm-hold-btn',
    text: labels.buttonText,
    width: geom.contentW,
    initialProgress: options.initialHoldProgress,
    disabled: !options.isOnline,
    onConfirmed: () => {
      if (submitting || isDestroyed()) return;
      submitting = true;
      holdButton.setText('正在结束…');
      void options
        .onConfirmEnd()
        .then((res) => {
          if (!isDestroyed() && res.status !== 'ended') reset(extractEndConfirmFailureMessage(res));
        })
        .catch(() => {
          if (!isDestroyed()) reset('结束城市失败，请稍后重试');
        });
    },
  });

  holdButton.view.position.set(geom.pad, geom.actionY);
  view.addChild(holdButton.view);
  if (!options.isOnline) {
    const offBadge = createOfflineBadge(20);
    offBadge.label = 'end-confirm-offline-badge';
    offBadge.position.set(geom.pad + geom.contentW - 14, geom.actionY - 6);
    view.addChild(offBadge);
  }
  statusText.position.set(Math.round(options.metrics.width / 2), geom.actionY + 54);
  view.addChild(statusText);
  return holdButton;
}

function attachEndConfirmHeaderIcon(topBarView: Container, metrics: UiLayoutMetrics): void {
  const leftMargin = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const barWidth = Math.max(120, metrics.width - leftMargin - rightReserve);
  const titleX = leftMargin + tokens.size.backButton + space.s;
  const titleW = Math.max(96, barWidth - tokens.size.backButton - space.s);
  const headerIcon = new Graphics();
  drawEndedCityIcon(headerIcon, 0, 0, 9);
  headerIcon.position.set(
    Math.round(titleX + titleW / 2 - 62),
    Math.round(resolveTopBarY(metrics) + tokens.size.backButton / 2),
  );
  topBarView.addChild(headerIcon);
}

/** 创建 K2 结束城市确认整屏。 */
export function createCityEndConfirmScreen(
  options: CityEndConfirmScreenOptions,
): CityEndConfirmScreenHandle {
  const { metrics } = options;
  const view = new Container();
  view.label = 'city-end-confirm-screen';

  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const topBar = createTopBar({
    title: '结束这座城市',
    metrics,
    showBack: true,
    onBack: options.onBack,
  });
  attachEndConfirmHeaderIcon(topBar.view, metrics);
  view.addChild(bg, topBar.view);

  const pad = space.l;
  const contentW = Math.max(240, metrics.width - pad * 2);
  const ownedThumbnails: { destroy(): void }[] = [];
  const comparison = buildComparisonRow(options, contentW, ownedThumbnails);
  comparison.position.set(pad, topBar.bottomY + space.l);
  const carryPanel = createCarryOverPanel(contentW, options.cityName);
  carryPanel.position.set(pad, comparison.y + comparison.height + space.l);
  view.addChild(comparison, carryPanel);

  let destroyed = false;
  const actionY = Math.max(
    carryPanel.y + carryPanel.height + space.xl,
    metrics.height - metrics.bottom - 122,
  );
  const holdButton = mountEndHoldActionArea(
    view,
    options,
    { pad, contentW, actionY },
    () => destroyed,
  );

  return {
    view,
    holdButton,
    tickFrame(deltaMs) {
      holdButton.step(deltaMs);
    },
    handlePointerCancel() {
      holdButton.cancelHold();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const thumb of ownedThumbnails) thumb.destroy();
      view.destroy({ children: true });
    },
  };
}
