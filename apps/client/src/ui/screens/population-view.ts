import type { CityPopulationSummary } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { PopulationViewMode } from '../../render/population-overlay';
import { resolveTopBarY } from '../components';
import { formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { UiLayoutMetrics } from './types';
import {
  drawBriefcaseIcon,
  drawCartIcon,
  drawEducationFourColorBar,
  drawGradCapIcon,
  drawPeopleIcon,
  EDU_BAR_COLORS,
} from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

/** F4 视图开启的五个有效分项（不含 `'off'`）。 */
export type ActivePopulationViewMode = Exclude<PopulationViewMode, 'off'>;

/** 进入 F4 人口和岗位视图的来源层，决定左上角返回回到哪一层。 */
export type PopulationViewEntrySource = 'c3' | 'view-tray' | 'map';

const TAB_ORDER: readonly ActivePopulationViewMode[] = [
  'population',
  'jobs',
  'education',
  'unemployed',
  'mall',
];

const TAB_DIAMETER = 44;
const TAB_GAP = 10;

export interface PopulationViewCallbacks {
  readonly onBack: () => void;
  readonly onPressTitlePill: () => void;
  readonly onSelectMode: (mode: ActivePopulationViewMode) => void;
}

export interface PopulationViewHandle {
  readonly view: Container;
  update(params: {
    readonly mode: ActivePopulationViewMode;
    readonly summary: CityPopulationSummary;
  }): void;
  destroy(): void;
}

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function createViewBackButton(onBack: () => void): ButtonContainer {
  const dim = size.backButton;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, dim, dim, radius.m)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const glyph = createText('<', { fill: color.goldLight, fontSize: 20, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(dim / 2 - 1, dim / 2);
  visual.addChild(glyph);

  const btn = new ButtonContainer(visual);
  btn.label = 'population-view-back';
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  stopDown(btn);
  btn.onPress.connect(() => {
    onBack();
  });
  return btn;
}

function createViewTitlePill(onPress: () => void): ButtonContainer {
  const visual = new Container();
  const label = createText(
    '人口岗位 ▾',
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(126, Math.ceil(label.width) + 52);

  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  drawPeopleIcon(g, 24, pillH / 2, 0.95, true);
  visual.addChild(g);

  label.anchor.set(0, 0.5);
  label.position.set(42, pillH / 2);
  visual.addChild(label);

  const btn = new ButtonContainer(visual);
  btn.label = 'population-view-title-pill';
  btn.hitArea = new Rectangle(0, -3, pillW, size.minTouch);
  stopDown(btn);
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function drawSubModeIcon(
  g: Graphics,
  mode: ActivePopulationViewMode,
  cx: number,
  cy: number,
): void {
  if (mode === 'population') {
    drawPeopleIcon(g, cx, cy, 1.05);
    return;
  }
  if (mode === 'jobs') {
    drawBriefcaseIcon(g, cx, cy, true, 1.05);
    return;
  }
  if (mode === 'education') {
    drawGradCapIcon(g, cx, cy, 1.05);
    return;
  }
  if (mode === 'unemployed') {
    drawBriefcaseIcon(g, cx, cy, false, 1.05);
    return;
  }
  drawCartIcon(g, cx, cy, color.brown, 1.05);
}

function createSubModeTabButton(
  mode: ActivePopulationViewMode,
  selected: boolean,
  onSelect: (mode: ActivePopulationViewMode) => void,
): ButtonContainer {
  const d = TAB_DIAMETER;
  const r = d / 2;
  const visual = new Container();
  const g = new Graphics();

  if (selected) {
    g.circle(r, r, r + 4).fill({ color: color.goldBright, alpha: 0.36 });
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.28 });
    g.circle(r, r, r).fill(color.gold).stroke({ color: color.goldBright, width: 2.5 });
    g.ellipse(r, r - 9, r * 0.56, r * 0.25).fill({ color: color.goldBright, alpha: 0.42 });
  } else {
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.22 });
    g.circle(r, r, r).fill(color.parchment).stroke({ color: color.parchmentBorder, width: 2 });
  }
  drawSubModeIcon(g, mode, r, r);
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = `population-tab-${mode}`;
  btn.hitArea = new Rectangle(0, 0, d, d);
  stopDown(btn);
  btn.onPress.connect(() => {
    onSelect(mode);
  });
  return btn;
}

function buildCompactParchmentCard(width: number, height: number): Container {
  const card = new Container();
  card.label = 'population-view-compact-card';
  card.addChild(
    new Graphics()
      .roundRect(0, 2, width, height, radius.m)
      .fill({ color: color.scrim, alpha: 0.28 })
      .roundRect(0, 0, width, height, radius.m)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.2 }),
  );
  card.eventMode = 'static';
  card.hitArea = new Rectangle(0, 0, width, height);
  stopDown(card);
  return card;
}

function buildFullMetricsCompactCard(summary: CityPopulationSummary, maxWidth: number): Container {
  const width = Math.min(280, maxWidth);
  const height = 66;
  const card = buildCompactParchmentCard(width, height);
  const g = new Graphics();

  let cursorX = 14;
  const rowY = 20;
  drawPeopleIcon(g, cursorX + 7, rowY, 0.85);
  cursorX += 18;
  const popText = createText(
    formatPopulation(summary.totalPopulation),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  popText.anchor.set(0, 0.5);
  popText.position.set(cursorX, rowY);
  cursorX += Math.ceil(popText.width) + 6;

  g.circle(cursorX, rowY, 1.8).fill(color.brownMuted);
  cursorX += 8;

  drawBriefcaseIcon(g, cursorX + 7, rowY, true, 0.85);
  cursorX += 18;
  const jobsText = createText(
    formatPopulation(summary.totalJobs),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  jobsText.anchor.set(0, 0.5);
  jobsText.position.set(cursorX, rowY);
  cursorX += Math.ceil(jobsText.width) + 6;

  g.circle(cursorX, rowY, 1.8).fill(color.brownMuted);
  cursorX += 8;

  drawBriefcaseIcon(g, cursorX + 7, rowY, false, 0.85);
  cursorX += 18;
  const unempText = createText(
    formatPopulation(summary.unemployedCount),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  unempText.anchor.set(0, 0.5);
  unempText.position.set(cursorX, rowY);

  drawEducationFourColorBar(
    g,
    { x: 12, y: 40, width: width - 24, height: 14 },
    summary.residentsByEdu,
  );
  card.addChild(g, popText, jobsText, unempText);
  return card;
}

function buildEducationBottomWidgets(
  summary: CityPopulationSummary,
  metrics: UiLayoutMetrics,
): Container {
  const group = new Container();
  const bottomY = metrics.height - metrics.bottom - space.m;

  const legendW = 98;
  const legendH = 30;
  const cardW = Math.min(220, metrics.width - space.m * 3 - legendW);
  const cardH = 62;

  const card = buildCompactParchmentCard(cardW, cardH);
  card.position.set(space.m, bottomY - cardH);

  const g = new Graphics();
  drawPeopleIcon(g, 20, 20, 0.88);
  const popText = createText(
    formatPopulation(summary.totalPopulation),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  popText.anchor.set(0, 0.5);
  popText.position.set(34, 20);
  drawEducationFourColorBar(
    g,
    { x: 12, y: 38, width: cardW - 24, height: 14 },
    summary.residentsByEdu,
  );
  card.addChild(g, popText);

  const legend = new Container();
  legend.label = 'population-view-edu-legend';
  const lg = new Graphics()
    .roundRect(0, 0, legendW, legendH, legendH / 2)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.6 });
  EDU_BAR_COLORS.forEach((swatch, idx) => {
    lg.roundRect(12 + idx * 20, 9, 14, 12, 6).fill(swatch);
  });
  legend.addChild(lg);
  legend.position.set(metrics.width - space.m - legendW, bottomY - legendH);
  legend.eventMode = 'static';
  legend.hitArea = new Rectangle(0, 0, legendW, legendH);
  stopDown(legend);

  group.addChild(card, legend);
  return group;
}

function buildMallLegendCapsule(metrics: UiLayoutMetrics): Container {
  const w = 178;
  const h = 36;
  const legend = new Container();
  legend.label = 'population-view-mall-legend';
  const g = new Graphics()
    .roundRect(0, 2, w, h, h / 2)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, w, h, h / 2)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.8 });

  drawCartIcon(g, 22, h / 2, color.goldBright, 0.9);
  // 商场星级色块（低星浅紫 → 高星深紫）
  g.roundRect(42, 12, 18, 12, 6).fill(color.mallStarLow);
  g.roundRect(66, 12, 18, 12, 6).fill(color.mallStarHigh);
  // 分隔线
  g.moveTo(96, 9)
    .lineTo(96, h - 9)
    .stroke({ color: color.navyBorder, width: 1.4 });
  // 住宅商场覆盖色块（青绿=有商场、橙色=缺商场）
  g.roundRect(108, 12, 22, 12, 6).fill(color.mallCoveredTeal);
  g.roundRect(138, 12, 22, 12, 6).fill(color.mallMissingOrange);

  legend.addChild(g);
  legend.position.set(space.m, metrics.height - metrics.bottom - h - space.m);
  legend.eventMode = 'static';
  legend.hitArea = new Rectangle(0, 0, w, h);
  stopDown(legend);
  return legend;
}

/** 创建 F4 / F4a / F4b 人口和岗位视图浮层（无资金栏；支持 5 分项切换与左下角人口缩小卡/图例）。 */
export function createPopulationViewUi(
  metrics: UiLayoutMetrics,
  callbacks: PopulationViewCallbacks,
): PopulationViewHandle {
  const view = new Container();
  view.label = 'population-view-root';

  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;

  const backBtn = createViewBackButton(callbacks.onBack);
  backBtn.position.set(leftX, topY);
  const titlePill = createViewTitlePill(callbacks.onPressTitlePill);
  titlePill.position.set(
    leftX + size.backButton + space.s,
    topY + Math.round((size.backButton - size.topBarHeight) / 2),
  );

  const tabLayer = new Container();
  tabLayer.label = 'population-view-tabs';
  const bottomLayer = new Container();
  bottomLayer.label = 'population-view-bottom';

  view.addChild(backBtn, titlePill, tabLayer, bottomLayer);

  const tabRowY = Math.max(
    topY + size.backButton + space.s,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : 0,
  );
  const totalTabsW = TAB_ORDER.length * TAB_DIAMETER + (TAB_ORDER.length - 1) * TAB_GAP;
  const tabStartX = Math.max(space.s, Math.round((metrics.width - totalTabsW) / 2));

  return {
    view,
    update({ mode, summary }) {
      for (const child of tabLayer.removeChildren()) child.destroy({ children: true });
      for (const child of bottomLayer.removeChildren()) child.destroy({ children: true });

      TAB_ORDER.forEach((tabMode, idx) => {
        const btn = createSubModeTabButton(tabMode, tabMode === mode, callbacks.onSelectMode);
        btn.position.set(tabStartX + idx * (TAB_DIAMETER + TAB_GAP), tabRowY);
        tabLayer.addChild(btn);
      });

      if (mode === 'education') {
        bottomLayer.addChild(buildEducationBottomWidgets(summary, metrics));
      } else if (mode === 'mall') {
        bottomLayer.addChild(buildMallLegendCapsule(metrics));
      } else {
        const card = buildFullMetricsCompactCard(summary, metrics.width - space.m * 2);
        card.position.set(space.m, metrics.height - metrics.bottom - 66 - space.m);
        bottomLayer.addChild(card);
      }
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
