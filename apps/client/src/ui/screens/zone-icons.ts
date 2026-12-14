import type {
  BrushZoneType,
  EmptyZoneTileReason,
  MissingChannelKind,
  PollutionLevel,
  SatisfactionTier as SimSatisfactionTier,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { SatisfactionTier } from '../../game/start-flow-types';
import { SATISFACTION_META } from '../format';
import { tokens } from '../tokens';

const { color, radius, size } = tokens;

/** 学历四档色板（没上学=灰、小学=浅绿、中学=青绿、大学=深蓝）。 */
export const EDU_BAR_COLORS: readonly [number, number, number, number] = [
  color.eduNone,
  color.eduElementary,
  color.eduMiddle,
  color.eduUniversity,
];

/** 四类分区标准色板（住宅绿、商业蓝、工业黄、农业棕）。 */
export const ZONE_COLOR_MAP: Readonly<Record<BrushZoneType, number>> = {
  residential: color.zoneResidential,
  commercial: color.zoneCommercial,
  industrial: color.zoneIndustrial,
  agricultural: color.zoneAgriculture,
};

const SIM_SAT_TO_UI: readonly SatisfactionTier[] = ['terrible', 'poor', 'normal', 'good', 'great'];

/** 将 `libs/sim` 数值满意度档位（0..4）转换为客户端界面满意度枚举。 */
export function simSatisfactionTierToUi(tier: SimSatisfactionTier): SatisfactionTier {
  return SIM_SAT_TO_UI[tier] ?? 'normal';
}

/** 绘制四类分区图标（住宅房屋、商业店铺、工业厂房、农业麦穗）。 */
export function drawZoneTypeIcon(
  g: Graphics,
  zone: BrushZoneType,
  cx: number,
  cy: number,
  scale = 1,
): void {
  const s = scale;
  if (zone === 'residential') {
    g.poly([cx, cy - 8 * s, cx - 8 * s, cy - 1 * s, cx + 8 * s, cy - 1 * s]).fill(color.danger);
    g.rect(cx - 6 * s, cy - 1 * s, 12 * s, 9 * s).fill(color.parchment);
    g.rect(cx - 6 * s, cy - 1 * s, 12 * s, 9 * s).stroke({ color: color.brown, width: 1.1 * s });
    g.rect(cx - 2 * s, cy + 2 * s, 4 * s, 6 * s).fill(color.zoneResidential);
    return;
  }
  if (zone === 'commercial') {
    g.roundRect(cx - 7 * s, cy - 4 * s, 14 * s, 12 * s, 1.5 * s).fill(color.zoneCommercial);
    g.poly([
      cx - 8.5 * s,
      cy - 4 * s,
      cx - 6.5 * s,
      cy - 8 * s,
      cx + 6.5 * s,
      cy - 8 * s,
      cx + 8.5 * s,
      cy - 4 * s,
    ]).fill(color.cyanLight);
    g.rect(cx - 4.5 * s, cy - 1 * s, 3.5 * s, 3.5 * s).fill(color.parchment);
    g.rect(cx + 1 * s, cy - 1 * s, 3.5 * s, 3.5 * s).fill(color.parchment);
    g.rect(cx - 2 * s, cy + 3.5 * s, 4 * s, 4.5 * s).fill(color.navyDark);
    return;
  }
  if (zone === 'industrial') {
    g.rect(cx - 8 * s, cy - 2 * s, 16 * s, 10 * s).fill(color.gray);
    g.poly([
      cx - 8 * s,
      cy - 2 * s,
      cx - 3 * s,
      cy - 6 * s,
      cx - 3 * s,
      cy - 2 * s,
      cx + 2 * s,
      cy - 6 * s,
      cx + 2 * s,
      cy - 2 * s,
    ]).fill(color.zoneIndustrial);
    g.rect(cx + 3.5 * s, cy - 8.5 * s, 3.2 * s, 7 * s).fill(color.brown);
    g.circle(cx + 5 * s, cy - 10 * s, 1.8 * s).fill(color.grayLight);
    return;
  }
  g.moveTo(cx, cy + 8 * s)
    .lineTo(cx, cy - 7 * s)
    .stroke({ color: color.zoneAgriculture, width: 2 * s, cap: 'round' });
  for (const dy of [-5, -1.5, 2]) {
    g.ellipse(cx - 3.5 * s, cy + dy * s, 3 * s, 1.6 * s).fill(color.gold);
    g.ellipse(cx + 3.5 * s, cy + dy * s, 3 * s, 1.6 * s).fill(color.gold);
  }
  g.ellipse(cx, cy - 7.5 * s, 2 * s, 2.5 * s).fill(color.goldBright);
}

/** 绘制单颗五角星（支持实心金星与空心描边星）。 */
export function drawStarGlyph(
  g: Graphics,
  cx: number,
  cy: number,
  outerR: number,
  filled: boolean,
): void {
  const innerR = outerR * 0.45;
  const pts: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    pts.push(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }
  if (filled) {
    g.poly(pts).fill(color.starGold).stroke({ color: color.starGoldStroke, width: 1.1 });
  } else {
    g.poly(pts)
      .fill({ color: color.parchment, alpha: 0.4 })
      .stroke({ color: color.starGoldStroke, width: 1.5 });
  }
}

export interface StarRowOptions {
  readonly x: number;
  readonly y: number;
  readonly totalStars: number;
  readonly solidStars: number;
  readonly outerR?: number;
}

/** 横向绘制一组星级图标（前 `solidStars` 颗为实心金星，其余为空心星），返回占用总宽。 */
export function drawStarRow(g: Graphics, opts: StarRowOptions): number {
  const outerR = opts.outerR ?? 6.5;
  const count = Math.max(0, Math.min(4, opts.totalStars));
  const step = outerR * 2 + 2.5;
  for (let i = 0; i < count; i += 1) {
    drawStarGlyph(g, opts.x + outerR + i * step, opts.y, outerR, i < opts.solidStars);
  }
  return count > 0 ? Math.ceil(count * step - 2.5) : 0;
}

/** 绘制双人人口矢量图标（`onDark=true` 时采用高对比亮色适配深青底栏）。 */
export function drawPeopleIcon(
  g: Graphics,
  cx: number,
  cy: number,
  scale = 1,
  onDark = false,
): void {
  const s = scale;
  const primary = onDark ? color.goldBright : color.populationBg;
  const secondary = onDark ? color.gold : color.populationPurple;
  g.circle(cx - 3.2 * s, cy - 3 * s, 2.8 * s).fill(primary);
  g.roundRect(cx - 6.8 * s, cy + 0.4 * s, 7.2 * s, 5.8 * s, 2.5 * s).fill(primary);
  g.circle(cx + 3.2 * s, cy - 2.2 * s, 2.5 * s).fill(secondary);
  g.roundRect(cx + 0.2 * s, cy + 1 * s, 6.4 * s, 5.2 * s, 2.2 * s).fill(secondary);
}

/** 绘制公文包图标：`filled=true` 表示岗位，棕色实心；`filled=false` 表示失业空公文包。 */
export function drawBriefcaseIcon(
  g: Graphics,
  cx: number,
  cy: number,
  filled: boolean,
  scale = 1,
): void {
  const s = scale;
  const w = 13 * s;
  const h = 9.5 * s;
  const x = cx - w / 2;
  const y = cy - h / 2 + 1 * s;
  g.moveTo(cx - 2.6 * s, y)
    .lineTo(cx - 2.6 * s, y - 2.6 * s)
    .lineTo(cx + 2.6 * s, y - 2.6 * s)
    .lineTo(cx + 2.6 * s, y)
    .stroke({ color: filled ? color.brown : color.ink, width: 1.5 * s });

  if (filled) {
    g.roundRect(x, y, w, h, 2 * s).fill(color.brown);
    g.rect(x + 1 * s, y + 3.6 * s, w - 2 * s, 1.3 * s).fill(color.goldStroke);
    g.rect(cx - 1.3 * s, y + 3 * s, 2.6 * s, 2.6 * s).fill(color.gold);
  } else {
    g.roundRect(x, y, w, h, 2 * s)
      .fill({ color: color.inputBg, alpha: 0.7 })
      .stroke({ color: color.ink, width: 1.6 * s });
  }
}

/** 绘制博士帽学历图标。 */
export function drawGradCapIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([cx, cy - 5.5 * s, cx + 8 * s, cy - 1.5 * s, cx, cy + 2.5 * s, cx - 8 * s, cy - 1.5 * s])
    .fill(color.navyDark)
    .stroke({ color: color.navyBorder, width: 0.9 * s });
  g.roundRect(cx - 4.5 * s, cy + 1 * s, 9 * s, 4 * s, 1.5 * s).fill(color.navySurface);
  g.moveTo(cx + 6.5 * s, cy - 1 * s)
    .lineTo(cx + 6.5 * s, cy + 5.5 * s)
    .stroke({ color: color.gold, width: 1.5 * s });
  g.circle(cx + 6.5 * s, cy + 6 * s, 1.5 * s).fill(color.gold);
}

/** 绘制购物车图标（F4b 商场分项按钮与图例共用）。 */
export function drawCartIcon(
  g: Graphics,
  cx: number,
  cy: number,
  strokeColor: number = color.brown,
  scale = 1,
): void {
  const s = scale;
  g.moveTo(cx - 7.5 * s, cy - 5 * s)
    .lineTo(cx - 5 * s, cy - 5 * s)
    .lineTo(cx - 3 * s, cy + 2.5 * s)
    .lineTo(cx + 6 * s, cy + 2.5 * s)
    .lineTo(cx + 7.5 * s, cy - 3 * s)
    .lineTo(cx - 4.2 * s, cy - 3 * s)
    .stroke({ color: strokeColor, width: 1.7 * s, join: 'round', cap: 'round' });
  g.circle(cx - 2 * s, cy + 5.5 * s, 1.7 * s).fill(strokeColor);
  g.circle(cx + 4.5 * s, cy + 5.5 * s, 1.7 * s).fill(strokeColor);
}

/** 绘制通用满意度表情图标（E1 气泡与 HUD 共用风格）。 */
export function drawSatisfactionFaceGlyph(
  g: Graphics,
  cx: number,
  cy: number,
  r: number,
  tier: SatisfactionTier,
): void {
  const meta = SATISFACTION_META[tier];
  const k = r / 14;
  g.circle(cx, cy, r)
    .fill(meta.color)
    .stroke({ color: color.brown, width: Math.max(1.2, 1.6 * k) });
  g.circle(cx - 4 * k, cy - 2.5 * k, 1.5 * k).fill(color.brown);
  g.circle(cx + 4 * k, cy - 2.5 * k, 1.5 * k).fill(color.brown);

  const sw = Math.max(1.3, 1.8 * k);
  if (tier === 'great' || tier === 'good') {
    const smileR = (tier === 'great' ? 5 : 4) * k;
    g.moveTo(cx - smileR, cy + 2 * k)
      .arc(cx, cy + 1.5 * k, smileR, 0.2, Math.PI - 0.2)
      .stroke({ color: color.brown, width: sw, cap: 'round' });
  } else if (tier === 'normal') {
    g.moveTo(cx - 4 * k, cy + 4 * k)
      .lineTo(cx + 4 * k, cy + 4 * k)
      .stroke({ color: color.brown, width: sw, cap: 'round' });
  } else {
    g.moveTo(cx - 4 * k, cy + 6 * k)
      .arc(cx, cy + 7 * k, 4.5 * k, Math.PI + 0.25, Math.PI * 2 - 0.25)
      .stroke({ color: color.brown, width: sw, cap: 'round' });
  }
}

export interface Rect2D {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function drawEduBarSegment(
  g: Graphics,
  seg: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly r: number;
    readonly segColor: number;
    readonly isFirst: boolean;
    readonly isLast: boolean;
  },
): void {
  if (seg.isFirst || seg.isLast) {
    g.roundRect(seg.x, seg.y, seg.w, seg.h, seg.r).fill(seg.segColor);
    if (seg.isFirst && !seg.isLast && seg.w > seg.r) {
      g.rect(seg.x + seg.w - seg.r, seg.y, seg.r, seg.h).fill(seg.segColor);
    } else if (seg.isLast && !seg.isFirst && seg.w > seg.r) {
      g.rect(seg.x, seg.y, seg.r, seg.h).fill(seg.segColor);
    }
    return;
  }
  g.rect(seg.x, seg.y, seg.w, seg.h).fill(seg.segColor);
}

/** 绘制全城或单栋住宅的学历四色比例条（没上学=灰、小学=浅绿、中学=青绿、大学=深蓝）。 */
export function drawEducationFourColorBar(
  g: Graphics,
  rect: Rect2D,
  counts: readonly [number, number, number, number],
): void {
  const { x, y, width, height } = rect;
  const r = height / 2;
  g.roundRect(x, y, width, height, r)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.4 });

  const total = counts[0] + counts[1] + counts[2] + counts[3];
  const innerX = x + 1.5;
  const innerY = y + 1.5;
  const innerW = Math.max(0, width - 3);
  const innerH = Math.max(2, height - 3);
  const innerR = innerH / 2;
  if (total <= 0 || innerW <= 0) {
    g.roundRect(innerX, innerY, innerW, innerH, innerR).fill(color.eduNone);
    return;
  }

  const active = [0, 1, 2, 3].filter((i) => (counts[i] ?? 0) > 0);
  let cursor = innerX;
  active.forEach((tier, idx) => {
    const isLast = idx === active.length - 1;
    const rawW = ((counts[tier] ?? 0) / total) * innerW;
    const segW = isLast ? Math.max(0, innerX + innerW - cursor) : Math.max(3, Math.round(rawW));
    const clampedW = Math.min(segW, innerX + innerW - cursor);
    if (clampedW <= 0) return;
    drawEduBarSegment(g, {
      x: cursor,
      y: innerY,
      w: clampedW,
      h: innerH,
      r: innerR,
      segColor: EDU_BAR_COLORS[tier] ?? color.eduNone,
      isFirst: idx === 0,
      isLast,
    });
    cursor += clampedW;
  });

  g.roundRect(x, y, width, height, r).stroke({ color: color.parchmentBorder, width: 1.4 });
}

export type ServiceIconKind = 'police' | 'fire' | 'hospital' | 'elementary' | 'middle';

const SERVICE_LIT_COLORS: Readonly<Record<ServiceIconKind, number>> = {
  police: color.refreshBlue,
  fire: color.danger,
  hospital: color.green,
  elementary: color.warningAmber,
  middle: color.cyan,
};

function drawHospitalOrSchoolIcon(
  g: Graphics,
  kind: 'hospital' | 'elementary' | 'middle',
  cx: number,
  cy: number,
  style: { readonly tone: number; readonly alpha: number; readonly lit: boolean },
): void {
  const { tone, alpha, lit } = style;
  if (kind === 'hospital') {
    g.roundRect(cx - 6.5, cy - 6.5, 13, 13, 2.5).fill({ color: tone, alpha });
    g.rect(cx - 1.5, cy - 4, 3, 8).fill({ color: color.textPrimary, alpha: lit ? 1 : 0.7 });
    g.rect(cx - 4, cy - 1.5, 8, 3).fill({ color: color.textPrimary, alpha: lit ? 1 : 0.7 });
    return;
  }
  if (kind === 'elementary') {
    g.poly([cx, cy - 7, cx - 7, cy - 2, cx + 7, cy - 2]).fill({ color: tone, alpha });
    g.rect(cx - 5.5, cy - 2, 11, 8.5).fill({ color: tone, alpha });
    g.rect(cx - 1.5, cy + 1.5, 3, 5).fill({ color: color.parchment, alpha: lit ? 1 : 0.65 });
    return;
  }
  g.poly([cx, cy - 6.5, cx + 7, cy - 3, cx, cy + 0.5, cx - 7, cy - 3]).fill({ color: tone, alpha });
  g.roundRect(cx - 4.5, cy, 9, 4.5, 1.2).fill({ color: tone, alpha });
}

/** 绘制 E1 住宅气泡中的五种公共服务图标（全部支持亮/暗状态，#31 默认暗显）。 */
export function drawServiceIcon(
  g: Graphics,
  kind: ServiceIconKind,
  cx: number,
  cy: number,
  lit: boolean,
): void {
  const tone = lit ? SERVICE_LIT_COLORS[kind] : color.iconInactive;
  const alpha = lit ? 1 : 0.45;
  if (kind === 'police') {
    g.poly([
      cx,
      cy - 7,
      cx + 6,
      cy - 4.5,
      cx + 5,
      cy + 2.5,
      cx,
      cy + 7,
      cx - 5,
      cy + 2.5,
      cx - 6,
      cy - 4.5,
    ]).fill({ color: tone, alpha });
    return;
  }
  if (kind === 'fire') {
    g.roundRect(cx - 7, cy - 3.5, 11, 7, 1.5).fill({ color: tone, alpha });
    g.roundRect(cx + 3, cy - 2, 4, 5.5, 1).fill({ color: tone, alpha });
    const wheel = lit ? color.navyDark : color.iconInactive;
    g.circle(cx - 4, cy + 4.5, 1.8).fill({ color: wheel, alpha });
    g.circle(cx + 4, cy + 4.5, 1.8).fill({ color: wheel, alpha });
    return;
  }
  drawHospitalOrSchoolIcon(g, kind, cx, cy, { tone, alpha, lit });
}

export interface UtilityIconOptions {
  readonly kind: 'water' | 'power' | 'gas';
  readonly cx: number;
  readonly cy: number;
  readonly lit: boolean;
  readonly scale?: number;
}

/** 绘制水滴 / 闪电 / 燃气火苗单图标（支持亮/暗显示）。 */
export function drawUtilityIcon(g: Graphics, opts: UtilityIconOptions): void {
  const { kind, cx, cy, lit } = opts;
  const s = opts.scale ?? 1;
  const alpha = lit ? 1 : 0.38;
  if (kind === 'water') {
    const fill = lit ? color.utilityWater : color.iconInactive;
    g.moveTo(cx, cy - 7 * s)
      .bezierCurveTo(cx + 6 * s, cy - 1 * s, cx + 6 * s, cy + 6.5 * s, cx, cy + 6.5 * s)
      .bezierCurveTo(cx - 6 * s, cy + 6.5 * s, cx - 6 * s, cy - 1 * s, cx, cy - 7 * s)
      .fill({ color: fill, alpha });
    return;
  }
  if (kind === 'power') {
    const fill = lit ? color.utilityPower : color.iconInactive;
    g.poly([
      cx + 1 * s,
      cy - 7 * s,
      cx - 5 * s,
      cy + 0.5 * s,
      cx,
      cy + 0.5 * s,
      cx - 1.5 * s,
      cy + 7 * s,
      cx + 5 * s,
      cy - 1 * s,
      cx + 0.5 * s,
      cy - 1 * s,
    ]).fill({ color: fill, alpha });
    return;
  }
  const fill = lit ? color.utilityGas : color.iconInactive;
  g.moveTo(cx, cy - 7 * s)
    .bezierCurveTo(cx + 5.5 * s, cy - 2 * s, cx + 5.5 * s, cy + 6 * s, cx, cy + 6.5 * s)
    .bezierCurveTo(cx - 5.5 * s, cy + 6 * s, cx - 5.5 * s, cy - 2 * s, cx, cy - 7 * s)
    .fill({ color: fill, alpha });
  if (lit) {
    g.circle(cx, cy + 2 * s, 2.2 * s).fill(color.starGold);
  }
}

/** 绘制工业污染档位云雾图标。 */
export function drawPollutionIcon(g: Graphics, cx: number, cy: number, tier: PollutionLevel): void {
  if (tier === 'none') return;
  const fill =
    tier === 'heavy'
      ? color.pollutionHeavy
      : tier === 'medium'
        ? color.pollutionMedium
        : color.pollutionLight;
  g.circle(cx, cy, 8).fill(fill);
  g.circle(cx - 2.2, cy + 1, 2.6).fill(color.parchment);
  g.circle(cx + 1.5, cy - 0.8, 3).fill(color.parchment);
  g.circle(cx + 3.2, cy + 1.5, 2.2).fill(color.parchment);
}

function drawDashedCircleRing(g: Graphics, cx: number, cy: number, radiusPx: number): void {
  g.circle(cx, cy, radiusPx).fill(color.channelMissingBg);
  const segCount = 12;
  const step = (Math.PI * 2) / segCount;
  for (let i = 0; i < segCount; i += 1) {
    const a0 = i * step;
    const a1 = a0 + step * 0.56;
    g.moveTo(cx + Math.cos(a0) * radiusPx, cy + Math.sin(a0) * radiusPx)
      .arc(cx, cy, radiusPx, a0, a1)
      .stroke({ color: color.channelMissingBorder, width: 1.6 });
  }
}

function drawChannelSymbol(
  g: Graphics,
  cx: number,
  cy: number,
  kind: Exclude<MissingChannelKind, null>,
): void {
  if (kind === 'riverPort') {
    g.moveTo(cx, cy - 6.5)
      .lineTo(cx, cy + 6)
      .moveTo(cx - 4.5, cy - 2.5)
      .lineTo(cx + 4.5, cy - 2.5)
      .stroke({ color: color.navySurface, width: 1.8, cap: 'round' });
    g.moveTo(cx - 5.5, cy + 2)
      .arc(cx, cy + 2, 5.5, Math.PI, 0, true)
      .stroke({ color: color.navySurface, width: 1.8, cap: 'round' });
    return;
  }
  if (kind === 'rail') {
    g.roundRect(cx - 5.5, cy - 6.5, 11, 10, 2.5).fill(color.refreshBlue);
    g.rect(cx - 3.5, cy - 4.5, 7, 4).fill(color.skyMid);
    g.moveTo(cx - 4, cy + 4.5)
      .lineTo(cx - 6, cy + 7.5)
      .moveTo(cx + 4, cy + 4.5)
      .lineTo(cx + 6, cy + 7.5)
      .stroke({ color: color.roadAsphalt, width: 1.6 });
    return;
  }
  if (kind === 'airport' || kind === 'internationalAirport') {
    g.poly([
      cx,
      cy - 7,
      cx + 2,
      cy - 1,
      cx + 7.5,
      cy + 1,
      cx + 2,
      cy + 2.5,
      cx + 1.5,
      cy + 6.5,
      cx,
      cy + 5,
      cx - 1.5,
      cy + 6.5,
      cx - 2,
      cy + 2.5,
      cx - 7.5,
      cy + 1,
      cx - 2,
      cy - 1,
    ]).fill(color.navySurface);
    return;
  }
  g.circle(cx - 4.5, cy - 5, 2.6).fill(color.brown);
  g.circle(cx + 4.5, cy - 5, 2.6).fill(color.brown);
  g.circle(cx, cy + 0.5, 6).fill(color.brownMuted);
  g.circle(cx - 2.2, cy - 0.5, 1.1).fill(color.ink);
  g.circle(cx + 2.2, cy - 0.5, 1.1).fill(color.ink);
  g.ellipse(cx, cy + 2.2, 2.2, 1.5).fill(color.parchment);
}

/** 绘制 E2 缺失通道虚线圈图标（码头锚 / 铁路火车 / 飞机 / 邻居头像占位）。 */
export function drawMissingChannelBadge(
  g: Graphics,
  cx: number,
  cy: number,
  radiusPx: number,
  kind: Exclude<MissingChannelKind, null>,
): void {
  drawDashedCircleRing(g, cx, cy, radiusPx);
  drawChannelSymbol(g, cx, cy, kind);
}

/** 绘制 E12 空分区格单个缺失原因图标（带红斜杠或趋势图/小工地）。 */
export function drawEmptyZoneReasonGlyph(
  g: Graphics,
  cx: number,
  cy: number,
  reason: EmptyZoneTileReason,
): void {
  const drawSlash = () => {
    g.moveTo(cx - 9, cy + 9)
      .lineTo(cx + 9, cy - 9)
      .stroke({ color: color.danger, width: 2.2, cap: 'round' });
  };

  if (reason === 'missingRoad') {
    g.poly([cx - 8, cy + 7, cx - 3, cy - 7, cx + 3, cy - 7, cx + 8, cy + 7]).fill(
      color.roadAsphalt,
    );
    g.moveTo(cx, cy - 5)
      .lineTo(cx, cy + 5)
      .stroke({ color: color.textPrimary, width: 1.5 });
    drawSlash();
    return;
  }
  if (reason === 'missingWater') {
    drawUtilityIcon(g, { kind: 'water', cx, cy, lit: true, scale: 1.15 });
    drawSlash();
    return;
  }
  if (reason === 'missingPower') {
    drawUtilityIcon(g, { kind: 'power', cx, cy, lit: true, scale: 1.15 });
    drawSlash();
    return;
  }
  if (reason === 'lowDemand') {
    g.roundRect(cx - 9, cy - 8, 18, 16, 2).stroke({ color: color.parchmentBorder, width: 1 });
    g.moveTo(cx - 7, cy - 4)
      .lineTo(cx - 2, cy)
      .lineTo(cx + 2, cy - 2)
      .lineTo(cx + 7, cy + 5)
      .stroke({ color: color.danger, width: 2, cap: 'round', join: 'round' });
    g.poly([cx + 7, cy + 5, cx + 3, cy + 5.5, cx + 6.5, cy + 1.5]).fill(color.danger);
    return;
  }
  if (reason === 'onSlope') {
    g.poly([cx - 9, cy + 7, cx + 9, cy + 7, cx + 9, cy - 6]).fill(color.zoneAgriculture);
    drawSlash();
    return;
  }
  g.moveTo(cx - 6, cy + 7)
    .lineTo(cx - 6, cy - 7)
    .lineTo(cx + 7, cy - 7)
    .stroke({ color: color.warningAmber, width: 2.4, cap: 'round', join: 'round' });
  g.moveTo(cx + 4, cy - 7)
    .lineTo(cx + 4, cy + 1)
    .stroke({ color: color.brown, width: 1.5 });
  g.rect(cx + 1, cy + 1, 6, 4.5).fill(color.gold);
  g.rect(cx - 9, cy + 6, 7, 2.5).fill(color.brown);
}

/** 绘制农田产出货箱图标（E6）。 */
export function drawCrateIcon(g: Graphics, cx: number, cy: number): void {
  g.roundRect(cx - 6.5, cy - 6, 13, 12, 2)
    .fill(color.zoneAgriculture)
    .stroke({ color: color.brown, width: 1.2 });
  g.moveTo(cx - 6, cy - 1)
    .lineTo(cx + 6, cy - 1)
    .moveTo(cx, cy - 6)
    .lineTo(cx, cy + 6)
    .stroke({ color: color.parchmentDark, width: 1.2 });
}

/** 创建 E1 / E2 右下角通用青色「车 + 路线」按钮（44×44 触控区）。 */
export function createTrafficRouteButton(label: string, onPress?: () => void): ButtonContainer {
  const dim = size.minTouch;
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 2, dim, dim - 2, radius.m)
    .fill(color.cyanDark)
    .roundRect(0, 0, dim, dim - 2, radius.m)
    .fill(color.cyan)
    .stroke({ color: color.navyDark, width: 1.8 });
  g.roundRect(4, 3, dim - 8, 12, 6).fill({ color: color.cyanLight, alpha: 0.25 });
  g.moveTo(11, 29)
    .lineTo(20, 21)
    .lineTo(31, 17)
    .stroke({ color: color.goldBright, width: 2.4, cap: 'round', join: 'round' });
  g.circle(32, 16.5, 2.6).fill(color.goldBright);
  g.roundRect(10, 25, 11, 6, 2).fill(color.textPrimary);
  g.circle(12.5, 31.5, 1.8).fill(color.navyDark);
  g.circle(18.5, 31.5, 1.8).fill(color.navyDark);
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = label;
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (onPress) {
    btn.onPress.connect(() => {
      onPress();
    });
  }
  return btn;
}
