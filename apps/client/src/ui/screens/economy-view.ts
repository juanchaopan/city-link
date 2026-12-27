/** C2 / C2a / C2b 钱从哪来/花在哪视图界面：左上返回（回 C1）、标题金额胶囊、左下金色三档图例与空态说明。 */

import { Container, Graphics, Rectangle } from 'pixi.js';
import type { EconomyOverlayData } from '../../game/economy-controller';
import { createTopBarBackButton, resolveTopBarY } from '../components';
import { formatCardMoney, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawEconomyCategoryIcon } from './economy-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const LEGEND_HEIGHT = 34;
const SWATCH_W = 24;
const SWATCH_H = 10;

export interface EconomyViewCallbacks {
  readonly onBack: () => void;
}

export interface EconomyViewHandle {
  readonly view: Container;
  update(data: EconomyOverlayData): void;
  destroy(): void;
}

function formatOverlayTitleText(data: EconomyOverlayData): string {
  if (data.kind === 'toll') {
    const dailyToll = data.tollSources?.totalDailyToll ?? data.totalHourlyAmount * 24;
    return `${data.title} · 每天 +${formatCardMoney(dailyToll)}`;
  }
  if (data.kind === 'maintenance') {
    return `${data.title} · 每小时 ${MINUS_SIGN}${formatCardMoney(data.totalHourlyAmount)}`;
  }
  return `${data.title} · 每小时 +${formatCardMoney(data.totalHourlyAmount)}`;
}

function createEconomyTitlePill(data: EconomyOverlayData): Container {
  const pill = new Container();
  pill.label = 'economy-view-title-pill';
  const label = createText(
    formatOverlayTitleText(data),
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(150, Math.ceil(label.width) + 48);
  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  drawEconomyCategoryIcon(g, data.category, 22, pillH / 2, 0.88);
  label.anchor.set(0, 0.5);
  label.position.set(38, pillH / 2);
  pill.addChild(g, label);
  pill.eventMode = 'static';
  pill.hitArea = new Rectangle(0, 0, pillW, pillH);
  stopPointerDown(pill);
  return pill;
}

function createGoldLegendPill(data: EconomyOverlayData, metrics: UiLayoutMetrics): Container {
  const legend = new Container();
  legend.label = 'economy-view-legend';
  const width = 182;
  const g = new Graphics()
    .roundRect(0, 2, width, LEGEND_HEIGHT, LEGEND_HEIGHT / 2)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, width, LEGEND_HEIGHT, LEGEND_HEIGHT / 2)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.8 });
  drawEconomyCategoryIcon(g, data.category, 19, LEGEND_HEIGHT / 2, 0.82);

  const lowText = createText('少', { fill: color.textSecondary, fontSize: fontSize.xs }, false);
  lowText.anchor.set(0, 0.5);
  lowText.position.set(34, LEGEND_HEIGHT / 2);

  const swatches = [color.economyGoldLow, color.economyGoldMid, color.economyGoldHigh];
  swatches.forEach((swatch, idx) => {
    g.roundRect(
      54 + idx * 30,
      (LEGEND_HEIGHT - SWATCH_H) / 2,
      SWATCH_W,
      SWATCH_H,
      SWATCH_H / 2,
    ).fill(swatch);
  });

  const highText = createText('多', { fill: color.textSecondary, fontSize: fontSize.xs }, false);
  highText.anchor.set(0, 0.5);
  highText.position.set(148, LEGEND_HEIGHT / 2);

  legend.addChild(g, lowText, highText);
  legend.eventMode = 'static';
  legend.hitArea = new Rectangle(0, 0, width, LEGEND_HEIGHT);
  stopPointerDown(legend);
  legend.position.set(space.m, metrics.height - metrics.bottom - LEGEND_HEIGHT - space.m);
  return legend;
}

function createEmptyHintBanner(message: string, metrics: UiLayoutMetrics, topY: number): Container {
  const wrap = new Container();
  wrap.label = 'economy-view-empty-hint';
  const text = createText(
    message,
    { fill: color.goldLight, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const w = Math.min(metrics.width - space.l * 2, Math.ceil(text.width) + space.xl);
  const h = 34;
  wrap.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, radius.m)
      .fill({ color: color.navyDark, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(w / 2, h / 2);
  wrap.addChild(text);
  wrap.position.set(Math.round((metrics.width - w) / 2), topY + size.backButton + space.m);
  return wrap;
}

/** 创建 C2 / C2a / C2b 经济着色覆盖视图界面（左上返回只回 C1）。 */
export function createEconomyViewUi(
  metrics: UiLayoutMetrics,
  callbacks: EconomyViewCallbacks,
): EconomyViewHandle {
  const view = new Container();
  view.label = 'economy-view-root';
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;

  const backButton = createTopBarBackButton('economy-view-back', callbacks.onBack);
  backButton.position.set(leftX, topY);
  const contentLayer = new Container();
  view.addChild(backButton, contentLayer);

  return {
    view,
    update(data) {
      for (const child of contentLayer.removeChildren()) child.destroy({ children: true });
      const titlePill = createEconomyTitlePill(data);
      titlePill.position.set(
        leftX + size.backButton + space.s,
        topY + Math.round((size.backButton - size.topBarHeight) / 2),
      );
      contentLayer.addChild(titlePill);
      contentLayer.addChild(createGoldLegendPill(data, metrics));
      if (data.emptyMessage) {
        contentLayer.addChild(createEmptyHintBanner(data.emptyMessage, metrics, topY));
      }
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
