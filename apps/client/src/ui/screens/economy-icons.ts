/** 经济、等级与站内信界面共用的矢量小图标与辅助绘制函数（零魔法数字，使用 tokens）。 */

import type { TaxRateByClass } from '@city-link/protocol';
import type { LevelUnlockItem, LevelUnlockKind } from '@city-link/sim';
import type { Graphics } from 'pixi.js';
import type { BuildCategoryId } from '../../game/build-catalog';
import type { EconomyOverlayCategory } from '../../game/economy-controller';
import { tokens } from '../tokens';
import { drawCatalogItemGlyph } from './build-icons';
import {
  drawCommuteClockCarIcon,
  drawMoneyBagIcon,
  drawPillarHallIcon,
  drawRecycleIcon,
  drawRewardTrophyIcon,
  drawUtilitiesTriIcon,
} from './service-icons';

const { color } = tokens;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface StarGlyphColors {
  readonly fill?: number;
  readonly stroke?: number;
}

/** 绘制沙漏图标（严格用于破产保护倒计时：顶栏资金格、C1b 红线旁、H2 通知）。 */
export function drawHourglassIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.roundRect(cx - 5.5 * s, cy - 7 * s, 11 * s, 1.8 * s, 0.8 * s).fill(color.gold);
  g.roundRect(cx - 5.5 * s, cy + 5.2 * s, 11 * s, 1.8 * s, 0.8 * s).fill(color.gold);
  g.poly([cx - 4.5 * s, cy - 5.2 * s, cx + 4.5 * s, cy - 5.2 * s, cx, cy]).fill(color.goldBright);
  g.poly([cx, cy, cx + 4.5 * s, cy + 5.2 * s, cx - 4.5 * s, cy + 5.2 * s]).fill(color.warningAmber);
  g.moveTo(cx - 4.5 * s, cy - 5.2 * s)
    .lineTo(cx + 4.5 * s, cy + 5.2 * s)
    .moveTo(cx + 4.5 * s, cy - 5.2 * s)
    .lineTo(cx - 4.5 * s, cy + 5.2 * s)
    .stroke({ color: color.brown, width: 1.1 * s });
}

/** 绘制升级奖励礼盒图标（用于 B3 仪式与 H1 升级奖励卡片）。 */
export function drawGiftBoxIcon(
  g: Graphics,
  cx: number,
  cy: number,
  scale = 1,
  muted = false,
): void {
  const s = scale;
  const boxFill = muted ? color.grayLight : color.gold;
  const lidFill = muted ? color.gray : color.goldLight;
  const ribbonFill = muted ? color.grayText : color.danger;
  const stroke = muted ? color.grayBorder : color.brown;
  g.roundRect(cx - 7.5 * s, cy - 3 * s, 15 * s, 10.5 * s, 2 * s)
    .fill(boxFill)
    .stroke({ color: stroke, width: 1.3 * s });
  g.roundRect(cx - 8.5 * s, cy - 6.5 * s, 17 * s, 4 * s, 1.5 * s)
    .fill(lidFill)
    .stroke({ color: stroke, width: 1.3 * s });
  g.rect(cx - 1.8 * s, cy - 6.5 * s, 3.6 * s, 14 * s).fill(ribbonFill);
  g.circle(cx - 3.2 * s, cy - 8 * s, 2.5 * s).stroke({ color: ribbonFill, width: 1.6 * s });
  g.circle(cx + 3.2 * s, cy - 8 * s, 2.5 * s).stroke({ color: ribbonFill, width: 1.6 * s });
}

/** 绘制五角星图标（星级上限与 B3 飞行星共用）。 */
export function drawStarGlyph(
  g: Graphics,
  cx: number,
  cy: number,
  outerR: number,
  palette?: StarGlyphColors,
): void {
  const fill = palette?.fill ?? color.starGold;
  const stroke = palette?.stroke ?? color.starGoldStroke;
  const innerR = outerR * 0.46;
  const pts: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? outerR : innerR;
    pts.push(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }
  g.poly(pts).fill(fill).stroke({ color: stroke, width: 1.3, join: 'round' });
}

/** 绘制小房子/商铺/厂房/稻穗分区小标（C1 税率行与分段条共用）。 */
export function drawTaxClassIcon(
  g: Graphics,
  cls: keyof TaxRateByClass,
  cx: number,
  cy: number,
  scale = 1,
): void {
  const s = scale;
  if (cls === 'residential') {
    g.poly([cx, cy - 7 * s, cx - 7 * s, cy - 1 * s, cx + 7 * s, cy - 1 * s]).fill(color.danger);
    g.rect(cx - 5.5 * s, cy - 1 * s, 11 * s, 7.5 * s).fill(color.parchment);
    g.rect(cx - 2 * s, cy + 2 * s, 4 * s, 4.5 * s).fill(color.brown);
    return;
  }
  if (cls === 'commercial') {
    g.roundRect(cx - 6.5 * s, cy - 6.5 * s, 13 * s, 13 * s, 2 * s).fill(color.zoneCommercial);
    g.rect(cx - 4.5 * s, cy - 4 * s, 3.5 * s, 3.5 * s).fill(color.skyMid);
    g.rect(cx + 1 * s, cy - 4 * s, 3.5 * s, 3.5 * s).fill(color.skyMid);
    g.rect(cx - 2 * s, cy + 1.5 * s, 4 * s, 5 * s).fill(color.parchment);
    return;
  }
  if (cls === 'industrial') {
    g.rect(cx - 6.5 * s, cy - 1 * s, 13 * s, 7.5 * s).fill(color.zoneIndustrial);
    g.rect(cx - 4.5 * s, cy - 7 * s, 3 * s, 6 * s).fill(color.brown);
    g.rect(cx + 1.5 * s, cy - 5 * s, 3 * s, 4 * s).fill(color.gray);
    return;
  }
  g.roundRect(cx - 6.5 * s, cy + 1 * s, 13 * s, 5.5 * s, 2 * s).fill(color.zoneAgriculture);
  g.moveTo(cx, cy + 4 * s)
    .lineTo(cx, cy - 6.5 * s)
    .stroke({ color: color.goldBright, width: 1.8 * s, cap: 'round' });
  g.circle(cx - 2.5 * s, cy - 3 * s, 2 * s).fill(color.gold);
  g.circle(cx + 2.5 * s, cy - 1.5 * s, 2 * s).fill(color.gold);
}

type CategoryIconDrawer = (g: Graphics, cx: number, cy: number, scale: number) => void;

const drawRoadCategoryIcon: CategoryIconDrawer = (g, cx, cy, s) => {
  g.roundRect(cx - 6.5 * s, cy - 5.5 * s, 13 * s, 11 * s, 2 * s).fill(color.roadAsphalt);
  g.moveTo(cx - 3.5 * s, cy)
    .lineTo(cx + 3.5 * s, cy)
    .stroke({ color: color.goldBright, width: 1.6 * s });
};

const drawTransitCategoryIcon: CategoryIconDrawer = (g, cx, cy, s) => {
  g.roundRect(cx - 5.5 * s, cy - 6.5 * s, 11 * s, 12 * s, 3 * s).fill(color.navySurface);
  g.roundRect(cx - 3.5 * s, cy - 4 * s, 7 * s, 4.5 * s, 1 * s).fill(color.skyMid);
};

const ECONOMY_CATEGORY_DRAWERS: Readonly<
  Record<EconomyOverlayCategory | 'other', CategoryIconDrawer>
> = {
  residentialTax: (g, cx, cy, s) => {
    drawTaxClassIcon(g, 'residential', cx, cy, s);
  },
  commercialTax: (g, cx, cy, s) => {
    drawTaxClassIcon(g, 'commercial', cx, cy, s);
  },
  industrialTax: (g, cx, cy, s) => {
    drawTaxClassIcon(g, 'industrial', cx, cy, s);
  },
  agriculturalTax: (g, cx, cy, s) => {
    drawTaxClassIcon(g, 'agricultural', cx, cy, s);
  },
  toll: (g, cx, cy, s) => {
    drawCommuteClockCarIcon(g, cx, cy, s * 0.9, false);
  },
  roads: drawRoadCategoryIcon,
  rail: drawTransitCategoryIcon,
  transit: drawTransitCategoryIcon,
  utilities: (g, cx, cy, s) => {
    drawUtilitiesTriIcon(g, cx, cy, s * 0.78);
  },
  publicServices: (g, cx, cy, s) => {
    drawPillarHallIcon(g, cx, cy, s * 0.85);
  },
  wasteAndPark: (g, cx, cy, s) => {
    drawRecycleIcon(g, cx, cy, s * 0.95);
  },
  rewardBuildings: (g, cx, cy, s) => {
    drawRewardTrophyIcon(g, cx, cy, s * 0.88);
  },
  other: (g, cx, cy, s) => {
    drawMoneyBagIcon(g, cx, cy, s * 0.85);
  },
};

/** 绘制 C1 / C2 各类收支分项图标。 */
export function drawEconomyCategoryIcon(
  g: Graphics,
  category: EconomyOverlayCategory | 'other',
  cx: number,
  cy: number,
  scale = 1,
): void {
  ECONOMY_CATEGORY_DRAWERS[category](g, cx, cy, scale);
}

const UNLOCK_KIND_TO_BUILD_CATEGORY: Readonly<Record<LevelUnlockKind, BuildCategoryId>> = {
  road: 'roads',
  zone: 'zones',
  density: 'zones',
  utility: 'utilities',
  public_service: 'services',
  transport: 'transit',
  hub: 'hubs',
  star_cap: 'rewards',
  reward_building: 'rewards',
};

/** 绘制 C5 等级小卡与 B3 升级仪式共用的解锁项图标。 */
export function drawLevelUnlockGlyph(
  g: Graphics,
  item: LevelUnlockItem,
  cx: number,
  cy: number,
  grayscale = false,
): void {
  if (item.kind === 'star_cap') {
    drawStarGlyph(
      g,
      cx,
      cy,
      15,
      grayscale ? { fill: color.gray, stroke: color.grayBorder } : undefined,
    );
    return;
  }
  if (item.kind === 'reward_building') {
    drawRewardTrophyIcon(g, cx, cy, 1.2);
    return;
  }
  drawCatalogItemGlyph(g, item.id, UNLOCK_KIND_TO_BUILD_CATEGORY[item.kind], cx, cy);
}

/** 格式化站内信相对时间（刚刚 / N 分钟前 / N 小时前 / 昨天 / N 天前）。 */
export function formatRelativeMailTime(createdAtMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - createdAtMs);
  if (diff < MINUTE_MS) return '刚刚';
  if (diff < HOUR_MS) return `${String(Math.floor(diff / MINUTE_MS))} 分钟前`;
  if (diff < DAY_MS) return `${String(Math.floor(diff / HOUR_MS))} 小时前`;
  const days = Math.floor(diff / DAY_MS);
  return days === 1 ? '昨天' : `${String(days)} 天前`;
}

/** 绘制公告喇叭图标（H2 系统公告卡片用）。 */
export function drawMegaphoneIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([
    cx - 6 * s,
    cy - 2 * s,
    cx + 4 * s,
    cy - 6.5 * s,
    cx + 4 * s,
    cy + 5.5 * s,
    cx - 6 * s,
    cy + 1.5 * s,
  ]).fill(color.danger);
  g.rect(cx - 5 * s, cy + 1.5 * s, 2.5 * s, 5 * s).fill(color.navyDark);
  g.moveTo(cx + 6.5 * s, cy - 3 * s)
    .lineTo(cx + 8.5 * s, cy - 4.5 * s)
    .moveTo(cx + 6.5 * s, cy + 1.5 * s)
    .lineTo(cx + 8.5 * s, cy + 3 * s)
    .stroke({ color: color.goldStroke, width: 1.5 * s, cap: 'round' });
}
