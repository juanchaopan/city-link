/**
 * J4 系统帮助整屏（对齐 J4.jpg）。
 *
 * - 入口：J2 设置“帮助”、C5 等级小卡小签 `?`、建造托盘卡片角 `?`；
 * - 顶部 `<` 返回回到进入它的那一层 + 标题胶囊 `帮助 · <系统名>`；
 * - 12 页快速切换横向条；
 * - 主羊皮纸卡：上方程序化矢量示意图 + 中部 1/2/3 步（编号 + 图标 + 一句话）+ 底部青色相关页跳转签。
 */

import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import {
  getHelpPage,
  HELP_PAGE_ORDER,
  type HelpPageDefinition,
  type HelpPageId,
} from '../../game/help-catalog';
import { createActionButton, createNavyBackdrop, createTopBar } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createHelpDiagram, drawHelpStepIcon } from './help-diagrams';
import type { ScreenView, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

export interface HelpScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialPageId: HelpPageId;
  readonly showPageTabs?: boolean;
  readonly onBack: () => void;
}

export interface HelpScreenHandle extends ScreenView {
  getCurrentPageId(): HelpPageId;
  selectPage(pageId: HelpPageId): void;
}

function createPageTabButton(
  pageId: HelpPageId,
  selected: boolean,
  onSelect: () => void,
): { readonly btn: ButtonContainer; readonly width: number } {
  const page = getHelpPage(pageId);
  const txt = createText(
    page.title,
    {
      fill: selected ? color.brown : color.goldLight,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  const w = Math.ceil(txt.width) + 20;
  const h = 32;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, h / 2)
      .fill(selected ? color.gold : color.navySurface)
      .stroke({ color: selected ? color.goldBright : color.navyBorder, width: 1.5 }),
  );
  txt.anchor.set(0.5, 0.5);
  txt.position.set(w / 2, h / 2);
  visual.addChild(txt);

  const btn = new ButtonContainer(visual);
  btn.label = `help-tab-${pageId}`;
  btn.hitArea = new Rectangle(0, -6, w, size.minTouch);
  btn.onPress.connect(onSelect);
  return { btn, width: w };
}

function createTabStrip(
  width: number,
  currentPageId: HelpPageId,
  onSelect: (id: HelpPageId) => void,
): Container {
  const viewport = new Container();
  viewport.label = 'help-page-tabs';
  viewport.eventMode = 'static';
  viewport.hitArea = new Rectangle(0, 0, width, 40);

  const track = new Container();
  let x = 0;
  let activeLeft = 0;
  let activeW = 0;
  for (const id of HELP_PAGE_ORDER) {
    const tab = createPageTabButton(id, id === currentPageId, () => {
      onSelect(id);
    });
    tab.btn.position.set(x, 4);
    track.addChild(tab.btn);
    if (id === currentPageId) {
      activeLeft = x;
      activeW = tab.width;
    }
    x += tab.width + 8;
  }

  const maxScroll = Math.max(0, x - 8 - width);
  let scrollX =
    maxScroll > 0 ? Math.max(-maxScroll, Math.min(0, -(activeLeft - (width - activeW) / 2))) : 0;
  track.x = Math.round(scrollX);

  const mask = new Graphics().rect(0, 0, width, 40).fill(0xffffff);
  viewport.addChild(track, mask);
  track.mask = mask;

  let dragging = false;
  let lastX = 0;
  viewport.on('pointerdown', (e: FederatedPointerEvent) => {
    dragging = true;
    lastX = e.global.x;
  });
  viewport.on('globalpointermove', (e: FederatedPointerEvent) => {
    if (!dragging || maxScroll <= 0) return;
    const dx = e.global.x - lastX;
    lastX = e.global.x;
    scrollX = Math.max(-maxScroll, Math.min(0, scrollX + dx));
    track.x = Math.round(scrollX);
  });
  const end = () => {
    dragging = false;
  };
  viewport.on('pointerup', end);
  viewport.on('pointerupoutside', end);
  viewport.on('pointercancel', end);
  return viewport;
}

function buildStepsSection(
  page: HelpPageDefinition,
  innerW: number,
): { readonly view: Container; readonly height: number } {
  const container = new Container();
  container.label = 'help-steps-list';
  let y = 0;
  page.steps.forEach((step, idx) => {
    const badgeR = 13;
    const g = new Graphics()
      .circle(badgeR, y + 14, badgeR)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 1.8 });
    drawHelpStepIcon(g, badgeR * 2 + 20, y + 14, idx);
    container.addChild(g);

    const num = createText(
      String(idx + 1),
      { fill: color.goldLight, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    num.anchor.set(0.5, 0.5);
    num.position.set(badgeR, y + 14);
    container.addChild(num);

    const textX = badgeR * 2 + 38;
    const body = createText(
      step.text,
      {
        fill: color.ink,
        fontSize: fontSize.body,
        fontWeight: 'bold',
        lineHeight: 20,
        wordWrap: true,
        breakWords: true,
        wordWrapWidth: Math.max(120, innerW - textX),
      },
      false,
    );
    body.position.set(textX, y + 2);
    container.addChild(body);
    y += Math.max(36, Math.ceil(body.height) + 12);
  });
  return { view: container, height: y };
}

function buildRelatedButtonsRow(
  page: HelpPageDefinition,
  innerW: number,
  onSelect: (id: HelpPageId) => void,
): Container {
  const row = new Container();
  row.label = 'help-related-row';
  const count = page.relatedIds.length;
  if (count === 0) return row;
  const gap = 8;
  const btnW = Math.floor((innerW - gap * (count - 1)) / count);
  page.relatedIds.forEach((relId, idx) => {
    const relPage = getHelpPage(relId);
    const labelText = `${relPage.title} ›`;
    const btn = createActionButton({
      label: labelText,
      variant: 'cyan',
      width: btnW,
      height: size.minTouch,
      fontSize: relPage.title.length >= 6 ? 10.5 : fontSize.xs,
      onPress: () => {
        onSelect(relId);
      },
    });
    btn.label = `help-related-${relId}`;
    btn.position.set(idx * (btnW + gap), 0);
    row.addChild(btn);
  });
  return row;
}

function buildHelpCard(
  page: HelpPageDefinition,
  cardW: number,
  onSelectPage: (id: HelpPageId) => void,
): Container {
  const innerPad = space.m;
  const innerW = cardW - innerPad * 2;
  const diagramH = 152;
  const steps = buildStepsSection(page, innerW);
  const cardH = innerPad + diagramH + space.m + steps.height + space.s + size.minTouch + innerPad;

  const card = new Container();
  card.label = `help-card-${page.id}`;
  card.addChild(
    new Graphics()
      .roundRect(0, 2, cardW, cardH, radius.l)
      .fill({ color: color.scrim, alpha: 0.22 })
      .roundRect(0, 0, cardW, cardH, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.5 }),
  );

  const diagram = createHelpDiagram(page.diagramKind, innerW, diagramH);
  diagram.position.set(innerPad, innerPad);
  steps.view.position.set(innerPad, innerPad + diagramH + space.m);
  const related = buildRelatedButtonsRow(page, innerW, onSelectPage);
  related.position.set(innerPad, cardH - innerPad - size.minTouch);
  card.addChild(diagram, steps.view, related);
  return card;
}

/** 创建 J4 系统帮助整屏（12 页图解、矢量示意图、三步说明与相关页跳转）。 */
export function createHelpScreen(options: HelpScreenOptions): HelpScreenHandle {
  const { metrics, showPageTabs = true } = options;
  const view = new Container();
  view.label = 'help-screen';

  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const dynamicLayer = new Container();
  view.addChild(bg, dynamicLayer);

  let currentPageId: HelpPageId = options.initialPageId;
  let destroyed = false;

  const renderPage = (pageId: HelpPageId) => {
    currentPageId = pageId;
    if (destroyed) return;
    for (const ch of dynamicLayer.removeChildren()) ch.destroy({ children: true });
    const page = getHelpPage(pageId);
    const topBar = createTopBar({
      title: `帮助 · ${page.title}`,
      metrics,
      showBack: true,
      onBack: options.onBack,
    });
    dynamicLayer.addChild(topBar.view);

    const pad = space.m;
    const cardW = Math.max(240, metrics.width - pad * 2);
    let y = topBar.bottomY + space.s;
    if (showPageTabs) {
      const strip = createTabStrip(cardW, pageId, renderPage);
      strip.position.set(pad, y);
      dynamicLayer.addChild(strip);
      y += 46;
    }
    const card = buildHelpCard(page, cardW, renderPage);
    card.position.set(pad, y);
    dynamicLayer.addChild(card);
  };

  renderPage(currentPageId);
  return {
    view,
    getCurrentPageId: () => currentPageId,
    selectPage: renderPage,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view.destroy({ children: true });
    },
  };
}
