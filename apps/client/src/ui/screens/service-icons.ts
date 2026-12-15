import { Graphics } from 'pixi.js';
import { tokens } from '../tokens';
import { drawUtilityIcon } from './zone-icons';

const { color } = tokens;

/** 绘制公共服务柱式大厅图标（用于 C4 服务因素、F0 公共服务与 F2 顶栏）。 */
export function drawPillarHallIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([cx, cy - 8.5 * s, cx - 9 * s, cy - 3 * s, cx + 9 * s, cy - 3 * s]).fill(color.gray);
  g.rect(cx - 8 * s, cy - 3 * s, 16 * s, 2 * s).fill(color.grayBorder);
  for (const dx of [-5.5, -1.8, 1.8, 5.5]) {
    g.rect(cx + (dx - 1) * s, cy - 1 * s, 2 * s, 6.5 * s).fill(color.grayBorder);
  }
  g.rect(cx - 9 * s, cy + 5.5 * s, 18 * s, 2.5 * s).fill(color.gray);
}

/** 绘制水、电、燃气三样组合图标（C4 水电燃气、F0 水电燃气与 F3 顶栏共用）。 */
export function drawUtilitiesTriIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  drawUtilityIcon(g, { kind: 'water', cx: cx - 7.5 * s, cy, lit: true, scale: 0.72 * s });
  drawUtilityIcon(g, { kind: 'power', cx, cy, lit: true, scale: 0.72 * s });
  drawUtilityIcon(g, { kind: 'gas', cx: cx + 7.5 * s, cy, lit: true, scale: 0.72 * s });
}

/** 绘制绿色回收三角图标（垃圾处理用地、C4 垃圾因素、F2b 分项与容量环共用）。 */
export function drawRecycleIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  const r = 6.5 * s;
  const topX = cx;
  const topY = cy - r;
  const leftX = cx - r * 0.92;
  const leftY = cy + r * 0.68;
  const rightX = cx + r * 0.92;
  const rightY = cy + r * 0.68;
  g.moveTo(topX, topY)
    .lineTo(rightX, rightY)
    .lineTo(leftX, leftY)
    .closePath()
    .stroke({ color: color.wasteGreen, width: 2.2 * s, join: 'round' });
  g.circle(topX, topY, 2 * s).fill(color.wasteGreen);
  g.circle(rightX, rightY, 2 * s).fill(color.wasteGreen);
  g.circle(leftX, leftY, 2 * s).fill(color.wasteGreen);
}

/** 绘制时钟 + 红色小车通勤图标（对齐 C4.jpg 标注 4 与 F0 交通图标）。 */
export function drawCommuteClockCarIcon(
  g: Graphics,
  cx: number,
  cy: number,
  scale = 1,
  withClock = true,
): void {
  const s = scale;
  const carY = withClock ? cy + 3 * s : cy + 1 * s;
  g.roundRect(cx - 8 * s, carY - 2 * s, 16 * s, 6 * s, 2.2 * s).fill(color.danger);
  g.poly([
    cx - 5.5 * s,
    carY - 2 * s,
    cx - 3.5 * s,
    carY - 6 * s,
    cx + 3.5 * s,
    carY - 6 * s,
    cx + 5.5 * s,
    carY - 2 * s,
  ]).fill(color.dangerLight);
  g.circle(cx - 4.8 * s, carY + 4.5 * s, 2 * s).fill(color.navyDark);
  g.circle(cx + 4.8 * s, carY + 4.5 * s, 2 * s).fill(color.navyDark);
  if (!withClock) return;
  const clockX = cx - 5.5 * s;
  const clockY = cy - 6.5 * s;
  g.circle(clockX, clockY, 4.2 * s)
    .fill(color.inputBg)
    .stroke({ color: color.populationPurple, width: 1.4 * s });
  g.moveTo(clockX, clockY)
    .lineTo(clockX, clockY - 2.4 * s)
    .moveTo(clockX, clockY)
    .lineTo(clockX + 2 * s, clockY + 1 * s)
    .stroke({ color: color.navyDark, width: 1.2 * s, cap: 'round' });
}

/** 绘制绿树/嫩芽环境图标（用于公园、C4 环境因素、F0 环境与 F6 顶栏/图例）。 */
export function drawTreeIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.rect(cx - 2 * s, cy + 2 * s, 4 * s, 7 * s).fill(color.brown);
  g.circle(cx, cy - 2.5 * s, 6.2 * s).fill(color.green);
  g.circle(cx - 3.5 * s, cy + 0.5 * s, 4.2 * s).fill(color.greenDark);
  g.circle(cx + 3.5 * s, cy + 0.5 * s, 4.2 * s).fill(color.greenLight);
}

/** 绘制钱袋图标（用于 C4 税率因素与 E4 公共服务预算行左侧）。 */
export function drawMoneyBagIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([
    cx - 3.5 * s,
    cy - 8 * s,
    cx + 3.5 * s,
    cy - 8 * s,
    cx + 2 * s,
    cy - 4 * s,
    cx - 2 * s,
    cy - 4 * s,
  ]).fill(color.gold);
  g.circle(cx, cy + 2 * s, 6.5 * s)
    .fill(color.gold)
    .stroke({ color: color.goldStroke, width: 1.3 * s });
  g.moveTo(cx - 2.5 * s, cy - 4 * s)
    .lineTo(cx + 2.5 * s, cy - 4 * s)
    .stroke({ color: color.danger, width: 1.6 * s });
  g.moveTo(cx - 2.2 * s, cy + 0.5 * s)
    .lineTo(cx + 2.2 * s, cy + 0.5 * s)
    .moveTo(cx, cy - 1.2 * s)
    .lineTo(cx, cy + 5 * s)
    .stroke({ color: color.brown, width: 1.3 * s, cap: 'round' });
}

/** 绘制小厂房图标（用于 E7 级别旁标识与公用事业卡片）。 */
export function drawMiniPlantIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.rect(cx - 7 * s, cy - 1 * s, 14 * s, 8 * s).fill(color.gray);
  g.rect(cx - 5 * s, cy - 7 * s, 3.2 * s, 6 * s).fill(color.danger);
  g.rect(cx + 1 * s, cy - 5 * s, 3.2 * s, 4 * s).fill(color.grayBorder);
  g.rect(cx - 4 * s, cy + 1.5 * s, 3 * s, 3 * s).fill(color.goldBright);
  g.rect(cx + 1 * s, cy + 1.5 * s, 3 * s, 3 * s).fill(color.goldBright);
}

/** 绘制风电场风机图标。 */
export function drawWindTurbineIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.moveTo(cx, cy + 9 * s)
    .lineTo(cx, cy - 2 * s)
    .stroke({ color: color.grayText, width: 2.2 * s, cap: 'round' });
  for (let i = 0; i < 3; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
    g.moveTo(cx, cy - 2 * s)
      .lineTo(cx + Math.cos(a) * 8 * s, cy - 2 * s + Math.sin(a) * 8 * s)
      .stroke({ color: color.cyan, width: 2 * s, cap: 'round' });
  }
  g.circle(cx, cy - 2 * s, 2 * s).fill(color.gold);
}

/** 绘制太阳能电站光伏板图标。 */
export function drawSolarPanelIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([
    cx - 8 * s,
    cy + 4 * s,
    cx - 5 * s,
    cy - 5 * s,
    cx + 8 * s,
    cy - 5 * s,
    cx + 5 * s,
    cy + 4 * s,
  ])
    .fill(color.refreshBlueBorder)
    .stroke({ color: color.goldBright, width: 1.2 * s });
  g.moveTo(cx - 6.5 * s, cy - 0.5 * s)
    .lineTo(cx + 6.5 * s, cy - 0.5 * s)
    .moveTo(cx, cy - 5 * s)
    .lineTo(cx - 1.5 * s, cy + 4 * s)
    .stroke({ color: color.skyMid, width: 1 * s });
  g.rect(cx - 1.5 * s, cy + 4 * s, 3 * s, 4 * s).fill(color.grayText);
}

/** 绘制货运纸箱图标（用于 F0 货运项）。 */
export function drawFreightBoxIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.roundRect(cx - 7 * s, cy - 6 * s, 14 * s, 12 * s, 2 * s)
    .fill(color.zoneAgriculture)
    .stroke({ color: color.brown, width: 1.2 * s });
  g.moveTo(cx - 7 * s, cy - 1 * s)
    .lineTo(cx + 7 * s, cy - 1 * s)
    .moveTo(cx, cy - 6 * s)
    .lineTo(cx, cy - 1 * s)
    .stroke({ color: color.parchment, width: 1.4 * s });
}

/** 绘制地铁车头图标（用于 F0 地铁项）。 */
export function drawMetroIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.roundRect(cx - 6.5 * s, cy - 8 * s, 13 * s, 14 * s, 4 * s).fill(color.navySurface);
  g.roundRect(cx - 4.5 * s, cy - 5.5 * s, 9 * s, 5.5 * s, 1.5 * s).fill(color.skyMid);
  g.circle(cx - 3 * s, cy + 3 * s, 1.5 * s).fill(color.goldBright);
  g.circle(cx + 3 * s, cy + 3 * s, 1.5 * s).fill(color.goldBright);
}

/** 绘制奖励建筑奖杯图标（用于 C4 奖励建筑与 E11 气泡）。 */
export function drawRewardTrophyIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.roundRect(cx - 6 * s, cy - 8 * s, 12 * s, 9.5 * s, 3 * s).fill(color.gold);
  g.rect(cx - 1.8 * s, cy + 1.5 * s, 3.6 * s, 4.5 * s).fill(color.goldStroke);
  g.roundRect(cx - 5.5 * s, cy + 6 * s, 11 * s, 2.8 * s, 1.2 * s).fill(color.goldStroke);
  g.circle(cx - 6.8 * s, cy - 4 * s, 2.4 * s).stroke({ color: color.gold, width: 1.4 * s });
  g.circle(cx + 6.8 * s, cy - 4 * s, 2.4 * s).stroke({ color: color.gold, width: 1.4 * s });
}

const ARROW_PIXEL_SIZES: readonly [number, number, number] = [12, 18, 24];

/** 绘制 C4 满意度三档加减分箭头（绿色向上加分 / 红色向下减分，尺寸 12 / 18 / 24 px）。 */
export function drawSatisfactionArrow(
  g: Graphics,
  params: {
    readonly cx: number;
    readonly cy: number;
    readonly direction: 'positive' | 'negative' | 'neutral';
    readonly arrows: 0 | 1 | 2 | 3;
  },
): void {
  if (params.direction === 'neutral' || params.arrows === 0) return;
  const dim = ARROW_PIXEL_SIZES[params.arrows - 1] ?? 12;
  const halfW = dim * 0.42;
  const halfH = dim * 0.42;
  const fill = params.direction === 'positive' ? color.green : color.danger;
  const stroke = params.direction === 'positive' ? color.greenDark : color.dangerDark;
  const { cx, cy } = params;
  if (params.direction === 'positive') {
    g.poly([cx, cy - halfH, cx + halfW, cy + halfH, cx - halfW, cy + halfH])
      .fill(fill)
      .stroke({ color: stroke, width: 1.2, join: 'round' });
    return;
  }
  g.poly([cx, cy + halfH, cx + halfW, cy - halfH, cx - halfW, cy - halfH])
    .fill(fill)
    .stroke({ color: stroke, width: 1.2, join: 'round' });
}
