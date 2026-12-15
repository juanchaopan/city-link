import type { BrushZoneType } from '@city-link/sim';
import { Graphics } from 'pixi.js';
import type { BuildCategoryId } from '../../game/build-catalog';
import { tokens } from '../tokens';
import {
  drawPillarHallIcon,
  drawRecycleIcon,
  drawSolarPanelIcon,
  drawTreeIcon,
  drawUtilitiesTriIcon,
  drawWindTurbineIcon,
} from './service-icons';
import {
  drawServiceIcon,
  drawUtilityIcon,
  drawZoneTypeIcon,
  type ServiceIconKind,
} from './zone-icons';

const { color } = tokens;

function drawTwoLaneGlyph(g: Graphics, cx: number, cy: number): void {
  g.poly([cx - 14, cy + 12, cx - 5, cy - 12, cx + 5, cy - 12, cx + 14, cy + 12]).fill(
    color.roadAsphalt,
  );
  g.moveTo(cx, cy - 10)
    .lineTo(cx, cy - 3)
    .moveTo(cx, cy + 2)
    .lineTo(cx, cy + 10)
    .stroke({ color: color.textPrimary, width: 2 });
}

function drawFourLaneGlyph(g: Graphics, cx: number, cy: number): void {
  g.poly([cx - 17, cy + 12, cx - 8, cy - 12, cx + 8, cy - 12, cx + 17, cy + 12]).fill(
    color.roadAsphalt,
  );
  g.moveTo(cx - 1.5, cy - 11)
    .lineTo(cx - 1.5, cy + 11)
    .moveTo(cx + 1.5, cy - 11)
    .lineTo(cx + 1.5, cy + 11)
    .stroke({ color: color.gold, width: 1.4 });
  g.moveTo(cx - 8, cy + 2)
    .lineTo(cx - 5, cy - 6)
    .moveTo(cx + 8, cy + 2)
    .lineTo(cx + 5, cy - 6)
    .stroke({ color: color.textPrimary, width: 1.4 });
}

function drawHighwayGlyph(g: Graphics, cx: number, cy: number): void {
  g.poly([cx - 18, cy + 12, cx - 9, cy - 12, cx + 9, cy - 12, cx + 18, cy + 12]).fill(
    color.navyDark,
  );
  g.moveTo(cx - 17, cy + 12)
    .lineTo(cx - 9, cy - 12)
    .moveTo(cx + 17, cy + 12)
    .lineTo(cx + 9, cy - 12)
    .stroke({ color: color.gold, width: 2 });
  g.moveTo(cx, cy - 11)
    .lineTo(cx, cy + 11)
    .stroke({ color: color.warningAmber, width: 2 });
}

function drawRailGlyph(g: Graphics, cx: number, cy: number): void {
  g.roundRect(cx - 9, cy - 11, 18, 17, 5).fill(color.refreshBlue);
  g.roundRect(cx - 6, cy - 8, 12, 7, 2).fill(color.skyMid);
  g.circle(cx - 4, cy + 2, 1.8).fill(color.goldBright);
  g.circle(cx + 4, cy + 2, 1.8).fill(color.goldBright);
  g.moveTo(cx - 8, cy + 8)
    .lineTo(cx - 12, cy + 13)
    .moveTo(cx + 8, cy + 8)
    .lineTo(cx + 12, cy + 13)
    .stroke({ color: color.roadAsphalt, width: 2 });
}

function drawClearForestGlyph(g: Graphics, cx: number, cy: number): void {
  g.poly([cx - 5, cy - 11, cx - 12, cy + 3, cx + 2, cy + 3]).fill(color.green);
  g.rect(cx - 6.5, cy + 3, 3, 6).fill(color.brown);
  g.poly([cx + 7, cy - 8, cx + 1, cy + 4, cx + 13, cy + 4]).fill(color.greenDark);
  g.moveTo(cx - 12, cy + 10)
    .lineTo(cx + 12, cy - 10)
    .stroke({ color: color.warningAmber, width: 2.5, cap: 'round' });
}

function drawBuildingBadgeGlyph(g: Graphics, cx: number, cy: number, accent: number): void {
  g.roundRect(cx - 10, cy - 10, 20, 20, 3).fill(color.parchmentDark);
  g.roundRect(cx - 10, cy - 10, 20, 20, 3).stroke({ color: color.brown, width: 1.2 });
  g.rect(cx - 6, cy - 6, 4, 4).fill(accent);
  g.rect(cx + 2, cy - 6, 4, 4).fill(accent);
  g.rect(cx - 3, cy + 2, 6, 8).fill(accent);
}

function drawTrophyGlyph(g: Graphics, cx: number, cy: number): void {
  g.roundRect(cx - 7, cy - 10, 14, 11, 4).fill(color.gold);
  g.rect(cx - 2, cy + 1, 4, 6).fill(color.goldStroke);
  g.roundRect(cx - 7, cy + 7, 14, 3.5, 1.5).fill(color.goldStroke);
  g.circle(cx - 8, cy - 5, 3).stroke({ color: color.gold, width: 1.6 });
  g.circle(cx + 8, cy - 5, 3).stroke({ color: color.gold, width: 1.6 });
}

/** 绘制推土机拆除矢量图标（用于托盘最右按钮与建造模式拆除顶栏）。 */
export function drawBulldozerGlyph(g: Graphics, cx: number, cy: number): void {
  g.roundRect(cx - 8, cy - 6, 13, 9, 2).fill(color.gold);
  g.roundRect(cx - 6, cy - 4, 6, 5, 1).fill(color.skyMid);
  g.roundRect(cx - 9, cy + 3, 15, 4.5, 2).fill(color.navyDark);
  g.moveTo(cx + 5, cy + 3)
    .lineTo(cx + 10, cy + 3)
    .stroke({ color: color.goldStroke, width: 2 });
  g.poly([cx + 9, cy - 3, cx + 13, cy - 1, cx + 12, cy + 6, cx + 9, cy + 6]).fill(color.goldLight);
}

const ZONE_ITEM_GLYPHS: Partial<Record<string, BrushZoneType>> = {
  zone_residential: 'residential',
  zone_commercial: 'commercial',
  zone_industrial: 'industrial',
  zone_agriculture: 'agricultural',
};

const SERVICE_ITEM_GLYPHS: Partial<Record<string, ServiceIconKind>> = {
  police_station: 'police',
  fire_station: 'fire',
  hospital: 'hospital',
  elementary_school: 'elementary',
  middle_school: 'middle',
};

function drawUtilityItemGlyph(g: Graphics, itemId: string, cx: number, cy: number): boolean {
  if (itemId.startsWith('water_plant')) {
    drawUtilityIcon(g, { kind: 'water', cx, cy, lit: true, scale: 1.35 });
    return true;
  }
  if (itemId.startsWith('groundwater_plant')) {
    g.circle(cx, cy + 5, 7).stroke({ color: color.brown, width: 1.8 });
    drawUtilityIcon(g, { kind: 'water', cx, cy: cy - 2, lit: true, scale: 1.1 });
    return true;
  }
  if (itemId.startsWith('thermal_power_plant')) {
    drawUtilityIcon(g, { kind: 'power', cx, cy, lit: true, scale: 1.35 });
    return true;
  }
  if (itemId.startsWith('wind_power_plant')) {
    drawWindTurbineIcon(g, cx, cy, 1.15);
    return true;
  }
  if (itemId.startsWith('solar_power_plant')) {
    drawSolarPanelIcon(g, cx, cy, 1.15);
    return true;
  }
  if (itemId.startsWith('gas_plant')) {
    drawUtilityIcon(g, { kind: 'gas', cx, cy, lit: true, scale: 1.35 });
    return true;
  }
  return false;
}

const DIRECT_ITEM_GLYPHS: Readonly<Record<string, (g: Graphics, cx: number, cy: number) => void>> =
  {
    two_lane: drawTwoLaneGlyph,
    four_lane: drawFourLaneGlyph,
    highway: drawHighwayGlyph,
    clear_forest: drawClearForestGlyph,
    park: (g, cx, cy) => {
      drawTreeIcon(g, cx, cy, 1.15);
    },
    waste_land: (g, cx, cy) => {
      drawRecycleIcon(g, cx, cy, 1.25);
    },
  };

/** 绘制卡片主图标。 */
export function drawCatalogItemGlyph(
  g: Graphics,
  itemId: string,
  category: BuildCategoryId,
  cx: number,
  cy: number,
): void {
  const zoneGlyph = ZONE_ITEM_GLYPHS[itemId];
  if (zoneGlyph) {
    drawZoneTypeIcon(g, zoneGlyph, cx, cy, 1.1);
    return;
  }
  const serviceGlyph = SERVICE_ITEM_GLYPHS[itemId];
  if (serviceGlyph) {
    drawServiceIcon(g, serviceGlyph, cx, cy, true);
    return;
  }
  const direct = DIRECT_ITEM_GLYPHS[itemId];
  if (direct) {
    direct(g, cx, cy);
    return;
  }
  if (drawUtilityItemGlyph(g, itemId, cx, cy)) return;
  if (itemId.startsWith('rail_')) {
    drawRailGlyph(g, cx, cy);
    return;
  }
  drawCategoryIcon(g, category, cx, cy);
}

/** 绘制 8 个建造托盘分类的图标（下排分类栏与部分卡片共用）。 */
export function drawCategoryIcon(
  g: Graphics,
  category: BuildCategoryId,
  cx: number,
  cy: number,
): void {
  switch (category) {
    case 'roads':
      drawTwoLaneGlyph(g, cx, cy);
      return;
    case 'zones':
      drawBuildingBadgeGlyph(g, cx, cy, color.green);
      return;
    case 'services':
      drawPillarHallIcon(g, cx, cy, 0.92);
      return;
    case 'utilities':
      drawUtilitiesTriIcon(g, cx, cy, 0.85);
      return;
    case 'transit':
      g.roundRect(cx - 9, cy - 7, 18, 13, 3).fill(color.warningAmber);
      g.rect(cx - 6, cy - 4, 12, 5).fill(color.skyMid);
      g.circle(cx - 5, cy + 6, 2.2).fill(color.navyDark);
      g.circle(cx + 5, cy + 6, 2.2).fill(color.navyDark);
      return;
    case 'hubs':
      g.moveTo(cx, cy - 9)
        .lineTo(cx, cy + 8)
        .moveTo(cx - 6, cy - 4)
        .lineTo(cx + 6, cy - 4)
        .stroke({ color: color.textPrimary, width: 2, cap: 'round' });
      g.moveTo(cx - 7, cy + 3)
        .arc(cx, cy + 3, 7, Math.PI, 0, true)
        .stroke({ color: color.textPrimary, width: 2, cap: 'round' });
      return;
    case 'parks':
      g.circle(cx, cy - 3, 7).fill(color.green);
      g.rect(cx - 2, cy + 3, 4, 6).fill(color.brown);
      return;
    case 'rewards':
      drawTrophyGlyph(g, cx, cy);
      return;
  }
}

/** 绘制小锁图标（未解锁卡片中央与锁定提示小签共用）。 */
export function drawLockIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.moveTo(cx - 4 * s, cy - 1 * s)
    .arc(cx, cy - 4 * s, 4 * s, Math.PI, 0)
    .stroke({ color: color.grayText, width: 2 * s });
  g.roundRect(cx - 6 * s, cy - 1 * s, 12 * s, 9 * s, 2 * s)
    .fill(color.gold)
    .stroke({ color: color.goldStroke, width: 1.2 * s });
  g.circle(cx, cy + 3 * s, 1.5 * s).fill(color.brown);
}

/** 绘制路口图标（红绿灯或环岛），用于 E8 路口气泡与 D3 提示。 */
export function drawIntersectionGlyph(
  g: Graphics,
  cx: number,
  cy: number,
  kind: 'signal' | 'roundabout',
): void {
  if (kind === 'roundabout') {
    g.circle(cx, cy, 7).stroke({ color: color.danger, width: 2.2 });
    g.circle(cx, cy, 3).fill(color.green);
    return;
  }
  g.roundRect(cx - 4.5, cy - 9, 9, 18, 3)
    .fill(color.navyDark)
    .stroke({ color: color.grayBorder, width: 1 });
  g.circle(cx, cy - 5, 2.1).fill(color.danger);
  g.circle(cx, cy, 2.1).fill(color.starGold);
  g.circle(cx, cy + 5, 2.1).fill(color.green);
}
