import {
  BALANCE_CONFIG_V1,
  type CityPopulationSummary,
  clampInt,
  type StarLaborBreakdown,
} from '@city-link/sim';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createActionButton } from '../components';
import { formatPopulation, MINUS_SIGN } from '../format';
import { BUBBLE_EDGE_MARGIN, type MiniCardOverlayHandle, OVERLAY_TRANSITION_MS } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  drawBriefcaseIcon,
  drawEducationFourColorBar,
  drawGradCapIcon,
  drawPeopleIcon,
  drawStarRow,
} from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const HEADER_HEIGHT = 40;
const EDU_ROW_HEIGHT = 34;
const STAR_ROW_HEIGHT = 54;
const FOOTER_HEIGHT = 58;
const TRANSITION_START_SCALE = 0.96;

export interface PopulationCardOptions {
  readonly summary: CityPopulationSummary;
  readonly anchorY: number;
  readonly viewportWidth: number;
  readonly instant?: boolean;
  readonly onViewMap: () => void;
}

/** 格式化近 1 小时人口变化文案（+32/小时、−10/小时、+0/小时）。 */
export function formatPopulationDelta1h(delta: number): string {
  const rounded = Math.trunc(delta);
  if (rounded < 0) return `${MINUS_SIGN}${formatPopulation(Math.abs(rounded))}/小时`;
  return `+${formatPopulation(rounded)}/小时`;
}

/** 无模拟会话时按城市等级与总人口构造回退人口汇总（供 C3 与 F4 共享）。 */
export function buildFallbackPopulationSummary(
  level: number,
  population: number,
): CityPopulationSummary {
  const lvIdx = clampInt(level - 1, 0, BALANCE_CONFIG_V1.experience.resComStarCaps.length - 1);
  const starCap = BALANCE_CONFIG_V1.experience.resComStarCaps[lvIdx] ?? 1;
  const byStar: StarLaborBreakdown[] = [];
  for (let s = 1; s <= starCap; s += 1) {
    byStar.push({
      star: s as 1 | 2 | 3 | 4,
      eduResidents: s === 1 ? population : 0,
      jobs: 0,
    });
  }
  return {
    totalPopulation: population,
    populationDelta1h: 0,
    residentsByEdu: [population, 0, 0, 0],
    starCap,
    byStar,
    totalJobs: 0,
    filledJobs: 0,
    emptyJobs: 0,
    unemployedCount: population,
  };
}

function drawCardShell(width: number, height: number): Graphics {
  const g = new Graphics();
  g.roundRect(0, 3, width, height, radius.l).fill({ color: color.scrim, alpha: 0.28 });
  g.roundRect(0, 0, width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.parchmentBorder, width: 2.5 });
  g.roundRect(2, 2, width - 4, HEADER_HEIGHT - 2, radius.m)
    .fill(color.navySurface)
    .rect(2, HEADER_HEIGHT - radius.m, width - 4, radius.m)
    .fill(color.navy)
    .moveTo(2, HEADER_HEIGHT)
    .lineTo(width - 2, HEADER_HEIGHT)
    .stroke({ color: color.gold, width: 1.8 });
  return g;
}

function populateCardHeader(card: Container, summary: CityPopulationSummary): void {
  const icon = new Graphics();
  drawPeopleIcon(icon, 24, HEADER_HEIGHT / 2, 1.05, true);
  card.addChild(icon);

  const popText = createText(
    formatPopulation(summary.totalPopulation),
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  popText.label = 'population-card-total';
  popText.anchor.set(0, 0.5);
  popText.position.set(40, HEADER_HEIGHT / 2);
  card.addChild(popText);

  const deltaText = createText(
    formatPopulationDelta1h(summary.populationDelta1h),
    {
      fill: summary.populationDelta1h < 0 ? color.dangerLight : color.goldBright,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
    },
    false,
  );
  deltaText.label = 'population-card-delta';
  deltaText.anchor.set(0, 0.5);
  deltaText.position.set(40 + Math.ceil(popText.width) + 10, HEADER_HEIGHT / 2);
  card.addChild(deltaText);
}

function drawStarLaborRows(
  g: Graphics,
  byStar: readonly StarLaborBreakdown[],
  startY: number,
  cardWidth: number,
): void {
  let maxVal = 1;
  for (const row of byStar) {
    maxVal = Math.max(maxVal, row.eduResidents, row.jobs);
  }
  const barX = 96;
  const barMaxW = Math.max(80, cardWidth - barX - space.m);
  const barH = 12;

  byStar.forEach((row, idx) => {
    const rowTop = startY + idx * STAR_ROW_HEIGHT;
    const starR = row.star >= 3 ? 4.4 : 5.5;
    drawStarRow(g, {
      x: space.m,
      y: rowTop + STAR_ROW_HEIGHT / 2 - 2,
      totalStars: row.star,
      solidStars: row.star,
      outerR: starR,
    });

    const topY = rowTop + 8;
    drawPeopleIcon(g, 76, topY + barH / 2, 0.88);
    g.roundRect(barX, topY, barMaxW, barH, barH / 2).fill({
      color: color.parchmentDark,
      alpha: 0.7,
    });
    if (row.eduResidents > 0) {
      const w = Math.max(8, Math.round((barMaxW * row.eduResidents) / maxVal));
      g.roundRect(barX, topY, w, barH, barH / 2).fill(color.barPeopleOrange);
    }

    const botY = rowTop + 30;
    drawBriefcaseIcon(g, 76, botY + barH / 2, true, 0.88);
    g.roundRect(barX, botY, barMaxW, barH, barH / 2).fill({
      color: color.parchmentDark,
      alpha: 0.7,
    });
    if (row.jobs > 0) {
      const w = Math.max(8, Math.round((barMaxW * row.jobs) / maxVal));
      g.roundRect(barX, botY, w, barH, barH / 2).fill(color.barJobsBlue);
    }
  });
}

function populateCardFooter(params: {
  readonly card: Container;
  readonly g: Graphics;
  readonly width: number;
  readonly height: number;
  readonly unemployedCount: number;
  readonly onViewMap: () => void;
}): void {
  const { card, g, width, height, unemployedCount, onViewMap } = params;
  const footerMidY = height - FOOTER_HEIGHT / 2;
  drawBriefcaseIcon(g, 26, footerMidY, false, 1.05);

  const unemployedText = createText(
    formatPopulation(unemployedCount),
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  unemployedText.label = 'population-card-unemployed';
  unemployedText.anchor.set(0, 0.5);
  unemployedText.position.set(44, footerMidY);
  card.addChild(unemployedText);

  const viewMapBtn = createActionButton({
    label: '看地图 ›',
    variant: 'cyan',
    width: 100,
    height: size.minTouch,
    fontSize: fontSize.button,
    onPress: onViewMap,
  });
  viewMapBtn.label = 'population-card-view-map';
  viewMapBtn.position.set(width - space.m - 100, Math.round(footerMidY - size.minTouch / 2));
  viewMapBtn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  card.addChild(viewMapBtn);
}

function createCardFadeDriver(card: Container, instant: boolean): (deltaMs: number) => void {
  let elapsedMs = instant ? OVERLAY_TRANSITION_MS : 0;
  const apply = (p: number) => {
    const eased = 1 - (1 - p) ** 3;
    card.alpha = eased;
    const sc = TRANSITION_START_SCALE + (1 - TRANSITION_START_SCALE) * eased;
    card.scale.set(sc, sc);
  };
  apply(instant ? 1 : 0);
  return (deltaMs) => {
    if (elapsedMs >= OVERLAY_TRANSITION_MS) return;
    elapsedMs = Math.min(OVERLAY_TRANSITION_MS, elapsedMs + Math.max(0, deltaMs));
    apply(elapsedMs / OVERLAY_TRANSITION_MS);
  };
}

/** 创建 C3 人口小卡（顶栏总人口与 1 小时变化、全城学历四色条、1★~上限双条、失业人数与「看地图 ›」按钮）。 */
export function createPopulationMiniCard(options: PopulationCardOptions): MiniCardOverlayHandle {
  const { summary, anchorY, viewportWidth, onViewMap } = options;
  const rows = summary.byStar.slice(0, Math.max(1, summary.starCap));
  const width = Math.min(344, viewportWidth - BUBBLE_EDGE_MARGIN * 2);
  const height = HEADER_HEIGHT + EDU_ROW_HEIGHT + rows.length * STAR_ROW_HEIGHT + FOOTER_HEIGHT;

  const view = new Container();
  view.label = 'population-mini-card';

  const cardX = Math.round((viewportWidth - width) / 2);
  const card = new Container();
  card.pivot.set(width / 2, height / 2);
  card.position.set(cardX + width / 2, Math.round(anchorY) + height / 2);
  card.eventMode = 'static';
  card.hitArea = new Rectangle(0, 0, width, height);
  card.on('pointerdown', (event) => {
    event.stopPropagation();
  });

  card.addChild(drawCardShell(width, height));
  populateCardHeader(card, summary);

  const bodyGraphics = new Graphics();
  const eduY = HEADER_HEIGHT + 12;
  drawGradCapIcon(bodyGraphics, 24, eduY + 7, 0.92);
  drawEducationFourColorBar(
    bodyGraphics,
    { x: 44, y: eduY, width: width - 44 - space.m, height: 14 },
    summary.residentsByEdu,
  );
  drawStarLaborRows(bodyGraphics, rows, HEADER_HEIGHT + EDU_ROW_HEIGHT + 4, width);
  card.addChild(bodyGraphics);
  populateCardFooter({
    card,
    g: bodyGraphics,
    width,
    height,
    unemployedCount: summary.unemployedCount,
    onViewMap,
  });

  view.addChild(card);
  const step = createCardFadeDriver(card, Boolean(options.instant));
  return {
    view,
    step,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
