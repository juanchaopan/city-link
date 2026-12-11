/**
 * 程序化 2.5D 等距图集生成器（1024×1024，远低于 ADR-0010 单张 ≤ 4096×4096 上限）。
 * 使用平台提供的 2D 画布绘制地形块（5 层高度/水/林/路）、16 种建筑变体与 4 色小车，
 * 拆分为共享单一纹理源（TextureSource）的子纹理，确保 ParticleContainer 单批合批绘制。
 */

import { CanvasSource, Rectangle, Texture } from 'pixi.js';
import type { ProbeEnv } from './env-types';

export const ISO_TILE_W = 32;
export const ISO_TILE_H = 16;
export const ISO_ELEV_STEP = 6;
export const ATLAS_SIZE = 1024;

export interface ProbeAtlas {
  source: CanvasSource;
  width: number;
  height: number;
  /** 0..4 = 5 层陆地高度, 5 = 森林, 6 = 河/湖, 7 = 海, 8 = 道路, 9 = 高速。 */
  tiles: Texture[];
  /** 16 种建筑造型（覆盖住/商/工/农 × 低/中/高密度不同高度）。 */
  buildings: Texture[];
  /** 4 种小车精灵。 */
  cars: Texture[];
  destroy(): void;
}

function drawIsoDiamond(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  w: number,
  h: number,
  topColor: string,
  leftColor: string,
  rightColor: string,
  skirtH: number,
): void {
  const hw = w / 2;
  const hh = h / 2;
  // 顶面菱形
  ctx.fillStyle = topColor;
  ctx.beginPath();
  ctx.moveTo(cx, topY);
  ctx.lineTo(cx + hw, topY + hh);
  ctx.lineTo(cx, topY + h);
  ctx.lineTo(cx - hw, topY + hh);
  ctx.closePath();
  ctx.fill();

  if (skirtH > 0) {
    // 左立面
    ctx.fillStyle = leftColor;
    ctx.beginPath();
    ctx.moveTo(cx - hw, topY + hh);
    ctx.lineTo(cx, topY + h);
    ctx.lineTo(cx, topY + h + skirtH);
    ctx.lineTo(cx - hw, topY + hh + skirtH);
    ctx.closePath();
    ctx.fill();

    // 右立面
    ctx.fillStyle = rightColor;
    ctx.beginPath();
    ctx.moveTo(cx + hw, topY + hh);
    ctx.lineTo(cx, topY + h);
    ctx.lineTo(cx, topY + h + skirtH);
    ctx.lineTo(cx + hw, topY + hh + skirtH);
    ctx.closePath();
    ctx.fill();
  }
}

function drawIsoBuilding(
  ctx: CanvasRenderingContext2D,
  cx: number,
  baseBottomY: number,
  w: number,
  h: number,
  towerH: number,
  roofColor: string,
  leftColor: string,
  rightColor: string,
  windowColor: string,
): void {
  const topY = baseBottomY - h - towerH;
  drawIsoDiamond(ctx, cx, topY, w, h, roofColor, leftColor, rightColor, towerH);

  // 绘制简化窗格条纹，便于肉眼在手机上直观辨认清晰度与密度层次
  if (towerH >= 14) {
    ctx.fillStyle = windowColor;
    const floors = Math.min(6, Math.floor((towerH - 6) / 6));
    for (let f = 0; f < floors; f++) {
      const y = topY + h + 3 + f * 6;
      ctx.fillRect(cx - w * 0.34, y - 2, w * 0.24, 2);
      ctx.fillRect(cx + w * 0.1, y - 2, w * 0.24, 2);
    }
  }
}

export function createProbeAtlas(env: ProbeEnv): ProbeAtlas {
  const canvas = env.createCanvas2D(ATLAS_SIZE, ATLAS_SIZE);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建 2D 图集上下文');
  }
  ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);

  // 1. 地形与道路瓦片（每格槽 48×48，放在第 0 行 y=0..48）
  const tileSpecs: readonly [string, string, string, number][] = [
    ['#86b96d', '#6d9858', '#5c8449', 8], // 高度 0 平原
    ['#98c577', '#7aa45e', '#698f4f', 10], // 高度 1 缓坡
    ['#a9ca82', '#87a866', '#749257', 12], // 高度 2 丘陵
    ['#b8be94', '#949a73', '#7f8562', 14], // 高度 3 高地
    ['#c6c2b2', '#9e9b8d', '#868376', 16], // 高度 4 山峰
    ['#4f8f54', '#3d7242', '#315e35', 10], // 5 森林
    ['#4a9fd4', '#3885b8', '#2f729f', 6], // 6 河流/湖泊
    ['#2b78b3', '#226193', '#1c517c', 6], // 7 海洋
    ['#6b7280', '#4b5563', '#374151', 6], // 8 城市道路
    ['#475569', '#334155', '#1e293b', 8], // 9 高速公路
  ];

  const tileFrames: Rectangle[] = [];
  for (let i = 0; i < tileSpecs.length; i++) {
    const [topC, leftC, rightC, skirt] = tileSpecs[i]!;
    const ox = i * 48;
    const oy = 0;
    drawIsoDiamond(ctx, ox + 24, oy + 8, ISO_TILE_W, ISO_TILE_H, topC, leftC, rightC, skirt);
    if (i === 5) {
      // 树冠点缀
      ctx.fillStyle = '#2d6a36';
      ctx.beginPath();
      ctx.arc(ox + 20, oy + 12, 5, 0, Math.PI * 2);
      ctx.arc(ox + 28, oy + 14, 4.5, 0, Math.PI * 2);
      ctx.fill();
    } else if (i === 8 || i === 9) {
      // 道路中线
      ctx.strokeStyle = i === 9 ? '#fbbf24' : '#e5e7eb';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ox + 16, oy + 12);
      ctx.lineTo(ox + 32, oy + 20);
      ctx.stroke();
    }
    tileFrames.push(new Rectangle(ox, oy, 48, 48));
  }

  // 2. 16 种建筑造型（每槽 64×96，放两行 y=64 与 y=160）
  const buildingPalettes: readonly [string, string, string, string, number][] = [
    // 住宅（暖白/砖红/天蓝）
    ['#f5e6cc', '#d6c3a5', '#bfa989', '#fde68a', 12],
    ['#f3d5b5', '#d4a373', '#b5835a', '#fef3c7', 22],
    ['#e2e8f0', '#cbd5e1', '#94a3b8', '#bae6fd', 36],
    ['#dbeafe', '#93c5fd', '#60a5fa', '#e0f2fe', 52],
    // 商业（蓝青/玻璃幕墙）
    ['#bfdbfe', '#60a5fa', '#3b82f6', '#e0f2fe', 16],
    ['#a5f3fc', '#38bdf8', '#0284c7', '#f0f9ff', 28],
    ['#99f6e4', '#2dd4bf', '#0d9488', '#ccfbf1', 42],
    ['#c7d2fe', '#6366f1', '#4338ca', '#e0e7ff', 60],
    // 工业（灰褐/橙黄厂房）
    ['#fed7aa', '#d97706', '#b45309', '#ffedd5', 14],
    ['#e5e7eb', '#9ca3af', '#6b7280', '#fef08a', 20],
    ['#d6d3d1', '#78716c', '#57534e', '#fed7aa', 28],
    ['#fca5a5', '#b91c1c', '#991b1b', '#fee2e2', 34],
    // 农业与公共设施（浅绿/米黄）
    ['#fef08a', '#eab308', '#ca8a04', '#fef9c3', 10],
    ['#d9f99d', '#84cc16', '#65a30d', '#ecfccb', 14],
    ['#fbcfe8', '#ec4899', '#be185d', '#fce7f3', 26],
    ['#ddd6fe', '#8b5cf6', '#6d28d9', '#ede9fe', 40],
  ];

  const buildingFrames: Rectangle[] = [];
  for (let i = 0; i < buildingPalettes.length; i++) {
    const [roof, left, right, win, h] = buildingPalettes[i]!;
    const col = i % 8;
    const row = Math.floor(i / 8);
    const ox = col * 64;
    const oy = 64 + row * 96;
    drawIsoBuilding(ctx, ox + 32, oy + 90, 30, 15, h, roof, left, right, win);
    buildingFrames.push(new Rectangle(ox, oy, 64, 96));
  }

  // 3. 4 色移动小车（每槽 16×16，放在 y=272）
  const carColors = ['#ef4444', '#facc15', '#38bdf8', '#f8fafc'];
  const carFrames: Rectangle[] = [];
  for (let i = 0; i < carColors.length; i++) {
    const ox = i * 16;
    const oy = 272;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(ox + 3, oy + 8, 10, 5);
    ctx.fillStyle = carColors[i]!;
    ctx.fillRect(ox + 4, oy + 5, 8, 5);
    carFrames.push(new Rectangle(ox, oy, 16, 16));
  }

  const source = new CanvasSource({
    resource: canvas,
    scaleMode: 'linear',
    antialias: false,
  });

  const tiles = tileFrames.map((frame) => new Texture({ source, frame }));
  const buildings = buildingFrames.map((frame) => new Texture({ source, frame }));
  const cars = carFrames.map((frame) => new Texture({ source, frame }));

  return {
    source,
    width: ATLAS_SIZE,
    height: ATLAS_SIZE,
    tiles,
    buildings,
    cars,
    destroy() {
      for (const t of tiles) t.destroy(false);
      for (const b of buildings) b.destroy(false);
      for (const c of cars) c.destroy(false);
      source.destroy();
    },
  };
}
