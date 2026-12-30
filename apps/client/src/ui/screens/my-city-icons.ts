/**
 * K1 / K2 / J1 / I3b / J2 / J3 / S2 共用的矢量图标、结束原因短语、北京时间日期与 12 种系统动物头像。
 */

import { getSystemAvatarById } from '@city-link/protocol';
import { Container, Graphics } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawHourglassIcon } from './economy-icons';

const { color, fontSize } = tokens;

const BEIJING_OFFSET_MS = 8 * 3_600_000;

/** 四种城市结束原因的一行短语（游戏内唯一用文字解释原因处）。 */
export const END_REASON_PHRASES: Readonly<Record<string, string>> = {
  border_deadline: '邻居的线头 7 天没接上',
  border_timeout: '邻居的线头 7 天没接上',
  bankrupt: '资金在红线以下过了 12 小时',
  inactive: '30 天没有打开游戏',
  player_ended: '你结束了这座城市',
  ended: '这座城市已经结束',
};

/** 按结束原因返回对应的一行中文短语。 */
export function getEndReasonPhrase(endReason: string): string {
  return END_REASON_PHRASES[endReason] ?? END_REASON_PHRASES.ended ?? endReason;
}

/** 将毫秒时间戳格式化为北京时间（UTC+8）日期 `YYYY-MM-DD`。 */
export function formatBeijingDate(timestampMs: number): string {
  const safe = Number.isFinite(timestampMs) ? timestampMs : 0;
  const shifted = new Date(safe + BEIJING_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${String(year)}-${month}-${day}`;
}

function drawBorderDeadlineIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.circle(cx, cy, r * 1.12).fill({ color: color.gold, alpha: 0.22 });
  g.circle(cx, cy, r * 0.92).stroke({ color: color.warningAmber, width: Math.max(2, r * 0.14) });
  g.circle(cx, cy, r * 0.66)
    .fill(color.inputBg)
    .stroke({ color: color.gold, width: Math.max(1.5, r * 0.1) });
  const w = r * 0.42;
  const h = r * 0.52;
  g.roundRect(cx - w / 2, cy - h / 2, w, h, Math.max(2, r * 0.12)).fill(color.navySurface);
  g.rect(cx - w * 0.3, cy - h * 0.24, w * 0.6, h * 0.22).fill(color.skyTop);
  g.circle(cx - w * 0.18, cy + h * 0.2, Math.max(1.2, r * 0.08)).fill(color.goldBright);
  g.circle(cx + w * 0.18, cy + h * 0.2, Math.max(1.2, r * 0.08)).fill(color.goldBright);
}

function drawSleepZzIcon(g: Graphics, cx: number, cy: number, r: number): void {
  const stroke = Math.max(1.8, r * 0.17);
  const s = r * 0.52;
  // 大 Z（左中）
  g.moveTo(cx - s * 0.9, cy - s * 0.1)
    .lineTo(cx + s * 0.15, cy - s * 0.1)
    .lineTo(cx - s * 0.85, cy + s * 0.85)
    .lineTo(cx + s * 0.2, cy + s * 0.85)
    .stroke({ color: color.dockView, width: stroke, cap: 'round', join: 'round' });
  // 小 z（右上）
  const sx = cx + s * 0.38;
  const sy = cy - s * 0.72;
  const sz = s * 0.56;
  g.moveTo(sx, sy)
    .lineTo(sx + sz, sy)
    .lineTo(sx, sy + sz)
    .lineTo(sx + sz, sy + sz)
    .stroke({
      color: color.cyanLight,
      width: Math.max(1.4, stroke * 0.8),
      cap: 'round',
      join: 'round',
    });
}

/** 绘制“城市结束”建筑剪影图标（用于 player_ended、K2 标题栏与 J2 结束行）。 */
export function drawEndedCityIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.rect(cx - r * 0.72, cy - r * 0.08, r * 0.38, r * 0.72).fill(0x8e5e46);
  g.rect(cx - r * 0.24, cy - r * 0.45, r * 0.48, r * 1.09).fill(0xa8483c);
  g.rect(cx + r * 0.34, cy - r * 0.18, r * 0.38, r * 0.82).fill(0x7c503c);
  g.moveTo(cx - r * 0.85, cy + r * 0.64)
    .lineTo(cx + r * 0.85, cy + r * 0.64)
    .stroke({ color: color.brown, width: Math.max(1.5, r * 0.12), cap: 'round' });
  // 窗户点缀
  const w = Math.max(1.4, r * 0.12);
  g.rect(cx - r * 0.12, cy - r * 0.26, w, w).fill(color.goldLight);
  g.rect(cx + r * 0.06, cy - r * 0.26, w, w).fill(color.goldLight);
  g.rect(cx - r * 0.12, cy + r * 0.02, w, w).fill(color.goldLight);
}

/** 按结束原因绘制对应的矢量图标（K1 大号 / J1 / I3b 小号共用）。 */
export function drawEndReasonIcon(
  g: Graphics,
  endReason: string,
  cx: number,
  cy: number,
  radiusPx: number,
): void {
  if (endReason === 'border_deadline' || endReason === 'border_timeout') {
    drawBorderDeadlineIcon(g, cx, cy, radiusPx);
    return;
  }
  if (endReason === 'bankrupt') {
    drawHourglassIcon(g, cx, cy, Math.max(0.75, radiusPx / 9));
    return;
  }
  if (endReason === 'inactive') {
    drawSleepZzIcon(g, cx, cy, radiusPx);
    return;
  }
  drawEndedCityIcon(g, cx, cy, radiusPx);
}

/** 绘制 J1 右下角金色齿轮图标。 */
export function drawGearIcon(g: Graphics, cx: number, cy: number, r: number, fill: number): void {
  const teeth = 8;
  for (let i = 0; i < teeth; i += 1) {
    const a = (i / teeth) * Math.PI * 2;
    const tx = cx + Math.cos(a) * r * 0.84;
    const ty = cy + Math.sin(a) * r * 0.84;
    g.circle(tx, ty, r * 0.22).fill(fill);
  }
  g.circle(cx, cy, r * 0.68).fill(fill);
  g.circle(cx, cy, r * 0.3).fill(color.navySurface);
}

/** 绘制 J1 历史卡片青色按钮内的眼睛图标。 */
export function drawEyeIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.ellipse(cx, cy, r * 1.05, r * 0.62)
    .fill(color.inputBg)
    .stroke({ color: color.navyDark, width: 1.5 });
  g.circle(cx, cy, r * 0.36).fill(color.navy);
  g.circle(cx - r * 0.12, cy - r * 0.12, r * 0.12).fill(color.textPrimary);
}

/** 绘制 J1 历史卡片红色长按按钮内的垃圾桶图标。 */
export function drawTrashIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.roundRect(cx - r * 0.72, cy - r * 0.68, r * 1.44, r * 0.26, 1.5).fill(color.textPrimary);
  g.roundRect(cx - r * 0.28, cy - r * 0.92, r * 0.56, r * 0.26, 1.5).fill(color.textPrimary);
  g.roundRect(cx - r * 0.58, cy - r * 0.34, r * 1.16, r * 1.16, 2).fill(color.textPrimary);
  const lineW = Math.max(1.2, r * 0.14);
  g.moveTo(cx - r * 0.22, cy - r * 0.14)
    .lineTo(cx - r * 0.22, cy + r * 0.62)
    .moveTo(cx + r * 0.22, cy - r * 0.14)
    .lineTo(cx + r * 0.22, cy + r * 0.62)
    .stroke({ color: color.dangerDark, width: lineW, cap: 'round' });
}

/** 绘制 K2 划掉的等级徽章图标（红斜线）。 */
export function drawCrossedMedalIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.poly([
    cx - r * 0.5,
    cy - r * 0.9,
    cx - r * 0.1,
    cy - r * 0.2,
    cx - r * 0.55,
    cy - r * 0.1,
  ]).fill(color.dockView);
  g.poly([
    cx + r * 0.5,
    cy - r * 0.9,
    cx + r * 0.1,
    cy - r * 0.2,
    cx + r * 0.55,
    cy - r * 0.1,
  ]).fill(color.danger);
  g.circle(cx, cy + r * 0.15, r * 0.66)
    .fill(color.gold)
    .stroke({ color: color.goldStroke, width: 1.6 });
  g.circle(cx, cy + r * 0.15, r * 0.38).fill(color.goldBright);
  g.moveTo(cx - r * 0.95, cy + r * 0.72)
    .lineTo(cx + r * 0.95, cy - r * 0.72)
    .stroke({ color: color.danger, width: 2.8, cap: 'round' });
}

/** 绘制 K2 划掉的金币图标（红斜线）。 */
export function drawCrossedCoinIcon(g: Graphics, cx: number, cy: number, r: number): void {
  g.circle(cx, cy, r * 0.78)
    .fill(color.gold)
    .stroke({ color: color.goldStroke, width: 1.8 });
  g.circle(cx, cy, r * 0.52).stroke({ color: color.goldBright, width: 1.2 });
  g.moveTo(cx - r * 0.95, cy + r * 0.72)
    .lineTo(cx + r * 0.95, cy - r * 0.72)
    .stroke({ color: color.danger, width: 2.8, cap: 'round' });
}

interface AvatarPalette {
  readonly bg: number;
  readonly fur: number;
  readonly accent: number;
  readonly earStyle: 'round' | 'pointy' | 'long' | 'none' | 'antler' | 'fin';
}

const DEFAULT_AVATAR_STYLE: AvatarPalette = {
  bg: 0xf4e4c4,
  fur: 0x9aa2a8,
  accent: 0x5c6368,
  earStyle: 'round',
};

const AVATAR_STYLES: readonly AvatarPalette[] = [
  DEFAULT_AVATAR_STYLE, // 1 考拉
  { bg: 0xd9ecdf, fur: 0xa47952, accent: 0xe9d3b0, earStyle: 'round' }, // 2 水獭
  { bg: 0xf9e5bc, fur: 0xd98f43, accent: 0xfaf0d7, earStyle: 'pointy' }, // 3 柴犬
  { bg: 0xd2e7f4, fur: 0x2c3b4c, accent: 0xf6f9fc, earStyle: 'none' }, // 4 企鹅
  { bg: 0xe2eed8, fur: 0xf5f5f5, accent: 0x2a2d32, earStyle: 'round' }, // 5 熊猫
  { bg: 0xfbe0c8, fur: 0xde6d32, accent: 0xfef4e8, earStyle: 'pointy' }, // 6 狐狸
  { bg: 0xf7e1e8, fur: 0xf7f1ec, accent: 0xee9fb2, earStyle: 'long' }, // 7 兔子
  { bg: 0xf6e2c2, fur: 0xc47335, accent: 0xf4d4ab, earStyle: 'pointy' }, // 8 松鼠
  { bg: 0xdce6eb, fur: 0x7b838c, accent: 0x3a4046, earStyle: 'round' }, // 9 浣熊
  { bg: 0xd4eaf5, fur: 0x9eb2bf, accent: 0xe8f1f5, earStyle: 'none' }, // 10 海豹
  { bg: 0xeae5d0, fur: 0xb9824f, accent: 0x734a27, earStyle: 'antler' }, // 11 鹿
  { bg: 0xcbe8f7, fur: 0x3c8ec4, accent: 0xdaf1fc, earStyle: 'fin' }, // 12 鲸鱼
];

function drawAvatarEars(
  g: Graphics,
  cx: number,
  cy: number,
  r: number,
  style: AvatarPalette,
): void {
  if (style.earStyle === 'round') {
    g.circle(cx - r * 0.44, cy - r * 0.36, r * 0.24).fill(style.accent);
    g.circle(cx + r * 0.44, cy - r * 0.36, r * 0.24).fill(style.accent);
    return;
  }
  if (style.earStyle === 'pointy') {
    g.poly([
      cx - r * 0.54,
      cy - r * 0.14,
      cx - r * 0.42,
      cy - r * 0.66,
      cx - r * 0.12,
      cy - r * 0.34,
    ]).fill(style.fur);
    g.poly([
      cx + r * 0.54,
      cy - r * 0.14,
      cx + r * 0.42,
      cy - r * 0.66,
      cx + r * 0.12,
      cy - r * 0.34,
    ]).fill(style.fur);
    return;
  }
  if (style.earStyle === 'long') {
    g.ellipse(cx - r * 0.24, cy - r * 0.52, r * 0.14, r * 0.32).fill(style.fur);
    g.ellipse(cx + r * 0.24, cy - r * 0.52, r * 0.14, r * 0.32).fill(style.fur);
    g.ellipse(cx - r * 0.24, cy - r * 0.52, r * 0.07, r * 0.2).fill(style.accent);
    g.ellipse(cx + r * 0.24, cy - r * 0.52, r * 0.07, r * 0.2).fill(style.accent);
    return;
  }
  if (style.earStyle === 'antler') {
    g.moveTo(cx - r * 0.24, cy - r * 0.38)
      .lineTo(cx - r * 0.42, cy - r * 0.72)
      .moveTo(cx + r * 0.24, cy - r * 0.38)
      .lineTo(cx + r * 0.42, cy - r * 0.72)
      .stroke({ color: style.accent, width: Math.max(1.8, r * 0.11), cap: 'round' });
    return;
  }
  if (style.earStyle === 'fin') {
    g.ellipse(cx, cy - r * 0.56, r * 0.1, r * 0.18).fill(color.cyanLight);
  }
}

/** 创建 12 种系统动物头像徽章（对齐 J3.jpg，选中时金色光环发光）。 */
export function createSystemAvatarBadge(
  avatarId: number,
  radiusPx: number,
  selected = false,
): Container {
  const avatar = getSystemAvatarById(avatarId);
  const style = AVATAR_STYLES[avatar.id - 1] ?? DEFAULT_AVATAR_STYLE;
  const root = new Container();
  root.label = `system-avatar-${String(avatar.id)}`;
  const cx = radiusPx;
  const cy = radiusPx;

  const g = new Graphics();
  if (selected) {
    g.circle(cx, cy, radiusPx + 4).fill({ color: color.goldBright, alpha: 0.48 });
    g.circle(cx, cy, radiusPx + 1.5).stroke({ color: color.starGold, width: 3 });
  }
  g.circle(cx, cy, radiusPx)
    .fill(style.bg)
    .stroke({ color: selected ? color.goldStroke : color.parchmentBorder, width: 2 });

  drawAvatarEars(g, cx, cy, radiusPx, style);
  // 头部与面颊
  g.circle(cx, cy + radiusPx * 0.06, radiusPx * 0.54).fill(style.fur);
  g.ellipse(cx, cy + radiusPx * 0.24, radiusPx * 0.34, radiusPx * 0.24).fill(style.accent);
  // 双眼与小鼻头
  const eyeR = Math.max(1.6, radiusPx * 0.085);
  g.circle(cx - radiusPx * 0.2, cy - radiusPx * 0.02, eyeR).fill(color.ink);
  g.circle(cx + radiusPx * 0.2, cy - radiusPx * 0.02, eyeR).fill(color.ink);
  g.ellipse(cx, cy + radiusPx * 0.15, radiusPx * 0.13, radiusPx * 0.09).fill(color.ink);
  root.addChild(g);

  return root;
}

/** 创建带标题和细线的分区标题行（供 J1、J3 使用）。 */
export function createSectionDivider(title: string, width: number): Container {
  const row = new Container();
  const label = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  row.addChild(label);
  const lineStart = Math.ceil(label.width) + 10;
  if (lineStart < width) {
    const lineY = Math.round(label.height / 2);
    row.addChild(
      new Graphics()
        .moveTo(lineStart, lineY)
        .lineTo(width, lineY)
        .stroke({ color: color.navyBorder, width: 1.5, alpha: 0.85 }),
    );
  }
  return row;
}
