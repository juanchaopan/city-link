/**
 * J4 帮助页 12 个系统的程序化矢量示意图与步骤小图标绘制器（对齐 J4.jpg）。
 */

import { Container, Graphics } from 'pixi.js';
import type { HelpPageId } from '../../game/help-catalog';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawStarGlyph } from './economy-icons';

const { color, fontSize, radius } = tokens;

function addDiagramTag(
  root: Container,
  text: string,
  x: number,
  y: number,
  fill: number = color.ink,
): void {
  const lbl = createText(text, { fill, fontSize: fontSize.xs, fontWeight: 'bold' }, false);
  lbl.anchor.set(0.5, 0.5);
  lbl.position.set(x, y);
  root.addChild(lbl);
}

function drawDiagramBase(w: number, h: number, riverBottom = false): Graphics {
  const g = new Graphics();
  g.roundRect(0, 0, w, h, radius.s).fill(0x9ec878);
  if (riverBottom) {
    g.poly([0, h * 0.78, w * 0.62, h * 0.75, w, h * 0.64, w, h, 0, h]).fill(0x4ba8de);
    g.moveTo(0, h * 0.78)
      .lineTo(w * 0.62, h * 0.75)
      .lineTo(w, h * 0.64)
      .stroke({ color: 0x87d5f7, width: 2 });
  }
  g.roundRect(0, 0, w, h, radius.s).stroke({ color: color.parchmentBorder, width: 1.8 });
  return g;
}

function drawRoadsDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.poly([w * 0.68, 0, w * 0.82, 0, w * 0.74, h, w * 0.6, h]).fill(0x4ba8de);
  // 十字路与跨河桥
  g.moveTo(w * 0.08, h * 0.5)
    .lineTo(w * 0.92, h * 0.5)
    .moveTo(w * 0.36, h * 0.12)
    .lineTo(w * 0.36, h * 0.88)
    .stroke({ color: color.roadAsphalt, width: 16, cap: 'round' });
  g.circle(w * 0.36, h * 0.5, 16)
    .fill(color.roadAsphalt)
    .stroke({ color: color.goldLight, width: 2 });
  g.circle(w * 0.36, h * 0.5, 7).fill(0x9ec878);
  g.roundRect(w * 0.6, h * 0.42, w * 0.22, 16, 3).stroke({ color: color.goldLight, width: 2 });
  root.addChild(g);
  addDiagramTag(root, '环岛路口', w * 0.36, h * 0.82);
  addDiagramTag(root, '跨河桥', w * 0.74, h * 0.24);
}

function drawZonesDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.moveTo(w * 0.08, h * 0.52)
    .lineTo(w * 0.92, h * 0.52)
    .stroke({ color: color.roadAsphalt, width: 14 });
  const blocks: readonly [number, number, number, string][] = [
    [w * 0.12, h * 0.14, color.zoneResidential, '住宅'],
    [w * 0.36, h * 0.14, color.zoneCommercial, '商业'],
    [w * 0.6, h * 0.14, color.zoneIndustrial, '工业'],
    [w * 0.36, h * 0.62, color.zoneAgriculture, '农业'],
  ];
  for (const [bx, by, fill] of blocks) {
    g.roundRect(bx, by, w * 0.2, h * 0.28, 5)
      .fill({ color: fill, alpha: 0.75 })
      .stroke({ color: color.ink, width: 1.4 });
    g.roundRect(bx + 8, by + 6, w * 0.11, h * 0.16, 3).fill(color.parchment);
  }
  drawStarGlyph(g, w * 0.22, h * 0.28, 7);
  root.addChild(g);
  for (const [bx, by, , name] of blocks) {
    addDiagramTag(root, name, bx + w * 0.1, by + h * 0.21);
  }
}

function drawServicesDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.circle(w * 0.38, h * 0.5, h * 0.38)
    .fill({ color: color.cyanLight, alpha: 0.34 })
    .stroke({ color: color.cyan, width: 2.2 });
  g.roundRect(w * 0.32, h * 0.4, 34, 28, 5)
    .fill(color.inputBg)
    .stroke({ color: color.navySurface, width: 2 });
  g.moveTo(w * 0.32 + 17, h * 0.4 + 6)
    .lineTo(w * 0.32 + 17, h * 0.4 + 22)
    .moveTo(w * 0.32 + 9, h * 0.4 + 14)
    .lineTo(w * 0.32 + 25, h * 0.4 + 14)
    .stroke({ color: color.danger, width: 3 });
  g.circle(w * 0.76, h * 0.5, 22)
    .fill({ color: color.wasteGreen, alpha: 0.32 })
    .stroke({ color: color.wasteGreen, width: 3 });
  root.addChild(g);
  addDiagramTag(root, '服务覆盖圈', w * 0.38, h * 0.84);
  addDiagramTag(root, '垃圾容量', w * 0.76, h * 0.84);
}

function drawUtilitiesDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, true);
  g.moveTo(w * 0.2, h * 0.62)
    .lineTo(w * 0.2, h * 0.42)
    .lineTo(w * 0.82, h * 0.42)
    .stroke({ color: color.utilityWater, width: 5, cap: 'round' });
  g.moveTo(w * 0.48, h * 0.26)
    .lineTo(w * 0.48, h * 0.42)
    .stroke({ color: color.utilityPower, width: 5, cap: 'round' });
  g.roundRect(w * 0.12, h * 0.56, 36, 26, 5)
    .fill(color.utilityWater)
    .stroke({ color: color.navyDark, width: 1.8 });
  g.roundRect(w * 0.41, h * 0.14, 36, 26, 5)
    .fill(color.utilityPower)
    .stroke({ color: color.brown, width: 1.8 });
  g.roundRect(w * 0.72, h * 0.28, 44, 32, 5)
    .fill(color.parchment)
    .stroke({ color: color.brown, width: 1.8 });
  root.addChild(g);
  addDiagramTag(root, '水厂', w * 0.2, h * 0.69, color.textPrimary);
  addDiagramTag(root, '电厂', w * 0.49, h * 0.27, color.brown);
  addDiagramTag(root, '片区', w * 0.79, h * 0.44);
}

function drawTransitDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.roundRect(w * 0.14, h * 0.2, w * 0.34, h * 0.56, 14).stroke({
    color: color.warningAmber,
    width: 4,
  });
  g.circle(w * 0.14, h * 0.48, 6)
    .fill(color.inputBg)
    .stroke({ color: color.warningAmber, width: 2 });
  g.circle(w * 0.48, h * 0.48, 6)
    .fill(color.inputBg)
    .stroke({ color: color.warningAmber, width: 2 });
  g.moveTo(w * 0.56, h * 0.24)
    .lineTo(w * 0.88, h * 0.76)
    .stroke({ color: color.dockView, width: 5, cap: 'round' });
  g.moveTo(w * 0.56, h * 0.76)
    .lineTo(w * 0.88, h * 0.24)
    .stroke({ color: color.danger, width: 5, cap: 'round' });
  g.circle(w * 0.72, h * 0.5, 9)
    .fill(color.inputBg)
    .stroke({ color: color.ink, width: 2.5 });
  root.addChild(g);
  addDiagramTag(root, '公交环线', w * 0.31, h * 0.88);
  addDiagramTag(root, '地铁换乘站', w * 0.72, h * 0.88);
}

function drawRailDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, true);
  // 邻居区域虚线边界（严格还原 J4.jpg 布局）
  const borderX = w * 0.8;
  g.rect(borderX, 2, w - borderX - 2, h - 4).fill({ color: 0xc8c4b8, alpha: 0.78 });
  for (let y = 6; y < h - 6; y += 10) {
    g.moveTo(borderX, y)
      .lineTo(borderX, Math.min(h - 6, y + 6))
      .stroke({ color: color.textPrimary, width: 2 });
  }
  // 城镇楼块
  g.roundRect(w * 0.14, h * 0.14, 22, 16, 2)
    .fill(color.parchment)
    .stroke({ color: color.brownMuted, width: 1.2 });
  g.roundRect(w * 0.25, h * 0.18, 20, 14, 2)
    .fill(color.parchment)
    .stroke({ color: color.brownMuted, width: 1.2 });
  g.roundRect(w * 0.37, h * 0.12, 24, 18, 2)
    .fill(color.parchment)
    .stroke({ color: color.brownMuted, width: 1.2 });
  // 货运站（含站房与小型货运车头图标，还原 J4.jpg）
  const stX = w * 0.12;
  const stY = h * 0.38;
  g.roundRect(stX, stY, 54, 34, 5).fill(color.grayLight).stroke({ color: color.brown, width: 1.8 });
  const tx = stX + 27;
  const ty = stY + 17;
  g.roundRect(tx - 10, ty - 8, 20, 14, 3).fill(color.navySurface);
  g.rect(tx - 7, ty - 5, 14, 5).fill(color.skyTop);
  g.circle(tx - 5, ty + 3, 1.8).fill(color.goldBright);
  g.circle(tx + 5, ty + 3, 1.8).fill(color.goldBright);
  g.moveTo(tx - 8, ty + 8)
    .lineTo(tx + 8, ty + 8)
    .stroke({ color: color.brown, width: 1.8, cap: 'round' });
  // 笔直铁路 + 枕木
  const trackY = stY + 17;
  g.moveTo(stX + 54, trackY)
    .lineTo(borderX, trackY)
    .stroke({ color: color.roadAsphalt, width: 6 });
  for (let x = stX + 58; x < borderX - 4; x += 9) {
    g.moveTo(x, trackY - 5)
      .lineTo(x, trackY + 5)
      .stroke({ color: color.parchment, width: 2 });
  }
  // 边界接口金色光环
  g.circle(borderX, trackY, 15).fill({ color: color.gold, alpha: 0.32 });
  g.circle(borderX, trackY, 9).fill(color.inputBg).stroke({ color: color.warningAmber, width: 3 });
  root.addChild(g);
  addDiagramTag(root, '货运站', stX + 27, stY + 46);
  addDiagramTag(root, '边界接口', borderX - 30, trackY + 24);
  addDiagramTag(root, '邻居', borderX + (w - borderX) / 2, 18);
}

function drawHighwaysDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.moveTo(w * 0.06, h * 0.42)
    .lineTo(w * 0.94, h * 0.42)
    .stroke({ color: color.navyDark, width: 18 });
  g.moveTo(w * 0.06, h * 0.42)
    .lineTo(w * 0.94, h * 0.42)
    .stroke({ color: color.gold, width: 2 });
  // 普通路 + 自动匝道光环
  g.moveTo(w * 0.32, h * 0.88)
    .lineTo(w * 0.32, h * 0.56)
    .stroke({ color: color.roadAsphalt, width: 12 });
  g.moveTo(w * 0.32, h * 0.56)
    .quadraticCurveTo(w * 0.34, h * 0.45, w * 0.46, h * 0.42)
    .stroke({ color: color.goldBright, width: 5 });
  // 立交桥
  g.circle(w * 0.72, h * 0.42, 20).stroke({ color: color.navyDark, width: 7 });
  g.moveTo(w * 0.72, h * 0.1)
    .lineTo(w * 0.72, h * 0.86)
    .stroke({ color: color.navySurface, width: 12 });
  root.addChild(g);
  addDiagramTag(root, '自动匝道', w * 0.32, h * 0.88);
  addDiagramTag(root, '高速立交', w * 0.72, h * 0.88);
}

function drawWaterwayDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.poly([0, h * 0.46, w, h * 0.36, w, h * 0.78, 0, h * 0.88]).fill(0x4aa8de);
  g.roundRect(w * 0.16, h * 0.3, 48, 26, 4)
    .fill(color.parchment)
    .stroke({ color: color.brown, width: 2 });
  // 货船
  g.poly([w * 0.54, h * 0.58, w * 0.74, h * 0.55, w * 0.7, h * 0.67, w * 0.56, h * 0.69])
    .fill(color.danger)
    .stroke({ color: color.textPrimary, width: 1.5 });
  g.rect(w * 0.58, h * 0.51, 14, 7).fill(color.gold);
  root.addChild(g);
  addDiagramTag(root, '内河码头', w * 0.25, h * 0.2);
  addDiagramTag(root, '直出地区货船', w * 0.68, h * 0.84, color.textPrimary);
}

function drawAirPortDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, true);
  // 跑道与飞机
  g.roundRect(w * 0.1, h * 0.24, w * 0.42, 22, 4).fill(color.roadAsphalt);
  g.moveTo(w * 0.14, h * 0.24 + 11)
    .lineTo(w * 0.48, h * 0.24 + 11)
    .stroke({ color: color.textPrimary, width: 2 });
  g.poly([w * 0.36, h * 0.12, w * 0.52, h * 0.17, w * 0.36, h * 0.22]).fill(color.inputBg);
  // 沿海国际港
  g.roundRect(w * 0.64, h * 0.42, 54, 30, 4)
    .fill(color.cyanDark)
    .stroke({ color: color.gold, width: 2 });
  g.rect(w * 0.68, h * 0.48, 12, 8).fill(color.danger);
  g.rect(w * 0.82, h * 0.48, 12, 8).fill(color.gold);
  root.addChild(g);
  addDiagramTag(root, '机场跑道', w * 0.31, h * 0.52);
  addDiagramTag(root, '沿海国际港', w * 0.76, h * 0.3);
}

function drawBordersDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  const bx = w * 0.68;
  g.rect(bx, 2, w - bx - 2, h - 4).fill({ color: 0xc5c2b7, alpha: 0.75 });
  g.moveTo(w * 0.12, h * 0.5)
    .lineTo(bx, h * 0.5)
    .stroke({ color: color.goldBright, width: 12 });
  g.moveTo(w * 0.12, h * 0.5)
    .lineTo(bx, h * 0.5)
    .stroke({ color: color.roadAsphalt, width: 7 });
  g.circle(bx, h * 0.5, 16).fill({ color: color.gold, alpha: 0.35 });
  g.circle(bx, h * 0.5, 9)
    .fill(color.inputBg)
    .stroke({ color: color.warningAmber, width: 3 });
  root.addChild(g);
  addDiagramTag(root, '主路网连通', w * 0.36, h * 0.3);
  addDiagramTag(root, '边界线头', bx, h * 0.78);
}

function drawEconomyDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.roundRect(w * 0.08, h * 0.16, w * 0.84, 24, 8).fill(color.parchment);
  g.roundRect(w * 0.08, h * 0.16, w * 0.52, 24, 8).fill(color.green);
  g.roundRect(w * 0.62, h * 0.16, w * 0.3, 24, 8).fill(color.warningAmber);
  // 橙色破产红线虚线
  const redY = h * 0.68;
  for (let x = w * 0.08; x < w * 0.92; x += 14) {
    g.moveTo(x, redY)
      .lineTo(Math.min(w * 0.92, x + 8), redY)
      .stroke({ color: color.warningAmber, width: 3 });
  }
  root.addChild(g);
  addDiagramTag(root, '收入 / 支出', w * 0.5, h * 0.44);
  addDiagramTag(root, '破产红线', w * 0.5, h * 0.82, color.brown);
}

function drawRewardsDiagram(root: Container, w: number, h: number): void {
  const g = drawDiagramBase(w, h, false);
  g.circle(w * 0.28, h * 0.5, 26)
    .fill(color.navySurface)
    .stroke({ color: color.starGold, width: 4 });
  g.roundRect(w * 0.58, h * 0.28, 44, 44, 8)
    .fill(color.goldBright)
    .stroke({ color: color.goldStroke, width: 2.2 });
  drawStarGlyph(g, w * 0.58 + 22, h * 0.28 + 22, 13);
  root.addChild(g);
  addDiagramTag(root, 'Lv+', w * 0.28, h * 0.5, color.goldBright);
  addDiagramTag(root, '奖励地标', w * 0.58 + 22, h * 0.84);
}

const DIAGRAM_DRAWERS: Record<HelpPageId, (root: Container, w: number, h: number) => void> = {
  roads: drawRoadsDiagram,
  zones: drawZonesDiagram,
  services: drawServicesDiagram,
  utilities: drawUtilitiesDiagram,
  transit: drawTransitDiagram,
  rail: drawRailDiagram,
  highways: drawHighwaysDiagram,
  waterway: drawWaterwayDiagram,
  air_port: drawAirPortDiagram,
  borders: drawBordersDiagram,
  economy: drawEconomyDiagram,
  rewards: drawRewardsDiagram,
};

/** 为 J4 帮助页绘制指定系统的程序化矢量示意图。 */
export function createHelpDiagram(kind: HelpPageId, width: number, height: number): Container {
  const root = new Container();
  root.label = `help-diagram-${kind}`;
  const content = new Container();
  DIAGRAM_DRAWERS[kind](content, width, height);
  const clipMask = new Graphics().roundRect(0, 0, width, height, radius.s).fill(0xffffff);
  content.mask = clipMask;
  const border = new Graphics()
    .roundRect(0, 0, width, height, radius.s)
    .stroke({ color: color.parchmentBorder, width: 1.8 });
  root.addChild(content, clipMask, border);
  return root;
}

/** 为帮助页每一步绘制紧凑矢量小图标（匹配 J4.jpg 编号右侧图标）。 */
export function drawHelpStepIcon(g: Graphics, cx: number, cy: number, stepIndex: number): void {
  if (stepIndex === 0) {
    g.roundRect(cx - 10, cy - 8, 20, 16, 4)
      .fill(color.skyMid)
      .stroke({ color: color.navySurface, width: 1.5 });
    g.moveTo(cx - 6, cy + 3)
      .lineTo(cx + 6, cy - 3)
      .stroke({ color: color.roadAsphalt, width: 3, cap: 'round' });
    return;
  }
  if (stepIndex === 1) {
    g.roundRect(cx - 10, cy - 8, 20, 16, 4)
      .fill(color.goldLight)
      .stroke({ color: color.goldStroke, width: 1.5 });
    g.rect(cx - 5, cy - 3, 10, 7).fill(color.cyan);
    return;
  }
  g.circle(cx, cy, 9).fill(color.gold).stroke({ color: color.goldStroke, width: 1.5 });
  g.circle(cx, cy, 4).fill(color.inputBg);
}
