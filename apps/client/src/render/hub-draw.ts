/**
 * 4 类交通枢纽的 2.5D 等距程序化绘制（`riverPort` / `domesticAirport` / `internationalAirport` / `internationalPort`）。
 *
 * 只读地形与设施快照，在精细分块 `Graphics` 上批量绘制（零逐格 Sprite）。
 */

import { normalizeTransportHubSubtype, type TransportHubKey } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { ReadonlyFacilityRenderItem } from '../game/city-sim-bridge';
import { computeBuildingFootprintQuad, type FootprintQuad } from './building-draw';
import { adjustBrightness } from './terrain-raster';

const HUB_BAKED_COLORS: Readonly<
  Record<TransportHubKey, { readonly lift: number; readonly rgb: number }>
> = {
  riverPort: { lift: 2, rgb: 0x3b82c4 },
  domesticAirport: { lift: 3, rgb: 0x64748b },
  internationalAirport: { lift: 4, rgb: 0x475569 },
  internationalPort: { lift: 3, rgb: 0x0e7490 },
};

const HUB_PALETTE = {
  asphalt: 0x4a5562,
  asphaltLight: 0x626f7e,
  apron: 0x9aa6b2,
  apronLine: 0xf8fafc,
  runwayMark: 0xffe082,
  terminalWall: 0xe6eef5,
  terminalWallRight: 0xc2d1de,
  terminalGlass: 0x4ea8de,
  intlRoof: 0x1d4ed8,
  goldTrim: 0xf4b942,
  towerBody: 0xf1f5f9,
  woodDeck: 0xa67444,
  woodDark: 0x7a502a,
  concrete: 0xb0bac2,
  craneOrange: 0xe87b35,
  craneRed: 0xd2473a,
  bargeHull: 0x475569,
  shipHull: 0x1e3a5f,
  containerColors: [0xd94e4e, 0x2f8be6, 0xe9b949, 0x3fa75a] as const,
} as const;

/** 计算 4 类交通枢纽在缩小预画图集上的打包颜色；非枢纽返回 -1。 */
export function packBakedTransportHubColor(fac: ReadonlyFacilityRenderItem): number {
  if (fac.kind !== 'transport_facility' || fac.status === 'constructing') return -1;
  const key = normalizeTransportHubSubtype(fac.subtype, fac.level);
  if (!key) return -1;
  const spec = HUB_BAKED_COLORS[key];
  return (spec.lift << 24) | spec.rgb;
}

function traceQuad(g: Graphics, q: FootprintQuad, liftY = 0): void {
  g.moveTo(q.topX, q.topY - liftY)
    .lineTo(q.rightX, q.rightY - liftY)
    .lineTo(q.bottomX, q.bottomY - liftY)
    .lineTo(q.leftX, q.leftY - liftY)
    .closePath();
}

function drawIsoPrism(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  colors: { readonly left: number; readonly right: number; readonly roof: number },
  alpha: number,
): void {
  g.moveTo(q.leftX, q.leftY)
    .lineTo(q.bottomX, q.bottomY)
    .lineTo(q.bottomX, q.bottomY - heightPx)
    .lineTo(q.leftX, q.leftY - heightPx)
    .closePath()
    .fill({ color: colors.left, alpha });

  g.moveTo(q.bottomX, q.bottomY)
    .lineTo(q.rightX, q.rightY)
    .lineTo(q.rightX, q.rightY - heightPx)
    .lineTo(q.bottomX, q.bottomY - heightPx)
    .closePath()
    .fill({ color: colors.right, alpha });

  traceQuad(g, q, heightPx);
  g.fill({ color: colors.roof, alpha }).stroke({
    color: adjustBrightness(colors.roof, -36),
    width: 1.1,
    alpha,
  });
}

function lerpPoint(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  t: number,
): { readonly x: number; readonly y: number } {
  return { x: ax + (bx - ax) * t, y: ay + (by - ay) * t };
}

function buildSubQuad(
  terrain: TerrainData,
  rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  },
  inset = 0.08,
): FootprintQuad {
  return computeBuildingFootprintQuad(terrain, rect, inset);
}

function drawMiniCrane(
  g: Graphics,
  cx: number,
  cy: number,
  opts: {
    readonly height: number;
    readonly boom: number;
    readonly color: number;
    readonly alpha: number;
  },
): void {
  const { height, boom, color, alpha } = opts;
  g.moveTo(cx - 3.5, cy)
    .lineTo(cx - 1.8, cy - height)
    .lineTo(cx + 1.8, cy - height)
    .lineTo(cx + 3.5, cy)
    .stroke({ color, width: 1.9, alpha, join: 'round' });
  g.moveTo(cx - boom * 0.45, cy - height + 2)
    .lineTo(cx + boom, cy - height - 2)
    .stroke({ color, width: 2.1, alpha, cap: 'round' });
  g.moveTo(cx + boom * 0.72, cy - height - 1)
    .lineTo(cx + boom * 0.72, cy - height + 7)
    .stroke({ color: 0xf8fafc, width: 1.1, alpha });
  g.rect(cx + boom * 0.72 - 2.5, cy - height + 6, 5, 3.2).fill({ color: 0xf59e0b, alpha });
}

function drawRiverPortHub(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.03);
  traceQuad(g, baseQuad);
  g.fill({ color: HUB_PALETTE.concrete, alpha: alpha * 0.94 }).stroke({
    color: 0x64748b,
    width: 1.2,
    alpha,
  });

  // 临水木质泊位栈桥条
  const pierRect = {
    anchorX: fac.anchorX,
    anchorY: fac.anchorY + Math.max(0, fac.depth - 1),
    width: fac.width,
    depth: 1,
  };
  const pierQuad = buildSubQuad(terrain, pierRect, 0.08);
  traceQuad(g, pierQuad);
  g.fill({ color: HUB_PALETTE.woodDeck, alpha }).stroke({
    color: HUB_PALETTE.woodDark,
    width: 1.1,
    alpha,
  });

  // 货棚与吊机
  const shedQuad = buildSubQuad(
    terrain,
    { anchorX: fac.anchorX, anchorY: fac.anchorY, width: Math.max(1, fac.width - 1), depth: 1 },
    0.16,
  );
  drawIsoPrism(g, shedQuad, 11, { left: 0xd9cbb8, right: 0xbba990, roof: 0x3b82c4 }, alpha);
  drawMiniCrane(g, baseQuad.centerX + 8, baseQuad.centerY - 2, {
    height: 15,
    boom: 11,
    color: HUB_PALETTE.craneOrange,
    alpha,
  });

  // 停靠驳船轮廓
  const bx = pierQuad.centerX - 6;
  const by = pierQuad.centerY + 2;
  g.poly([
    bx - 10,
    by,
    bx - 6,
    by - 4,
    bx + 8,
    by - 3,
    bx + 11,
    by + 1,
    bx + 5,
    by + 4,
    bx - 7,
    by + 3,
  ])
    .fill({ color: HUB_PALETTE.bargeHull, alpha })
    .stroke({ color: 0xe2e8f0, width: 1, alpha });
  g.rect(bx - 4, by - 3, 6, 3.5).fill({ color: 0xe9b949, alpha });
}

function drawDashedRunwayCenter(
  g: Graphics,
  p0: { readonly x: number; readonly y: number },
  p1: { readonly x: number; readonly y: number },
  dashes: number,
  alpha: number,
): void {
  for (let i = 0; i < dashes; i += 1) {
    const t0 = (i + 0.15) / dashes;
    const t1 = (i + 0.65) / dashes;
    const a = lerpPoint(p0.x, p0.y, p1.x, p1.y, t0);
    const b = lerpPoint(p0.x, p0.y, p1.x, p1.y, t1);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: HUB_PALETTE.apronLine, width: 1.5, alpha });
  }
}

function drawRunwayStrip(
  g: Graphics,
  terrain: TerrainData,
  rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  },
  dashes: number,
  alpha: number,
): void {
  const q = buildSubQuad(terrain, rect, 0.08);
  traceQuad(g, q);
  g.fill({ color: HUB_PALETTE.asphalt, alpha }).stroke({
    color: HUB_PALETTE.runwayMark,
    width: 1.1,
    alpha: alpha * 0.85,
  });
  const start = lerpPoint(q.topX, q.topY, q.leftX, q.leftY, 0.5);
  const end = lerpPoint(q.rightX, q.rightY, q.bottomX, q.bottomY, 0.5);
  drawDashedRunwayCenter(g, start, end, dashes, alpha);
}

function drawControlTower(
  g: Graphics,
  cx: number,
  cy: number,
  towerH: number,
  alpha: number,
): void {
  g.rect(cx - 3.2, cy - towerH, 6.4, towerH).fill({ color: HUB_PALETTE.towerBody, alpha });
  g.rect(cx + 0.2, cy - towerH, 3, towerH).fill({ color: HUB_PALETTE.terminalWallRight, alpha });
  g.poly([
    cx - 6.5,
    cy - towerH - 5,
    cx + 6.5,
    cy - towerH - 5,
    cx + 4.5,
    cy - towerH + 1,
    cx - 4.5,
    cy - towerH + 1,
  ])
    .fill({ color: HUB_PALETTE.terminalGlass, alpha })
    .stroke({ color: 0xf8fafc, width: 1, alpha });
  g.moveTo(cx, cy - towerH - 5)
    .lineTo(cx, cy - towerH - 11)
    .stroke({ color: HUB_PALETTE.goldTrim, width: 1.4, alpha });
  g.circle(cx, cy - towerH - 11.5, 1.8).fill({ color: HUB_PALETTE.craneRed, alpha });
}

function drawParkedPlane(g: Graphics, cx: number, cy: number, scale: number, alpha: number): void {
  const s = scale;
  g.moveTo(cx - 7 * s, cy + 3 * s)
    .lineTo(cx + 7 * s, cy - 3 * s)
    .stroke({ color: 0xf8fafc, width: 2.6 * s, cap: 'round', alpha });
  g.moveTo(cx - 4 * s, cy - 4 * s)
    .lineTo(cx + 4 * s, cy + 4 * s)
    .stroke({ color: 0xe2e8f0, width: 2 * s, cap: 'round', alpha });
  g.circle(cx + 6 * s, cy - 2.5 * s, 1.4 * s).fill({ color: 0x3b82f6, alpha });
}

function drawAirportRunways(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  isInternational: boolean,
  alpha: number,
): void {
  drawRunwayStrip(
    g,
    terrain,
    {
      anchorX: fac.anchorX,
      anchorY: fac.anchorY + Math.max(2, fac.depth - 2),
      width: fac.width,
      depth: 2,
    },
    isInternational ? 8 : 6,
    alpha,
  );
  if (isInternational && fac.depth >= 6) {
    drawRunwayStrip(
      g,
      terrain,
      {
        anchorX: fac.anchorX + 1,
        anchorY: fac.anchorY + fac.depth - 4,
        width: Math.max(4, fac.width - 2),
        depth: 1,
      },
      6,
      alpha * 0.9,
    );
  }
}

function drawAirportTerminals(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  isInternational: boolean,
  alpha: number,
): void {
  const termW = Math.max(3, Math.floor(fac.width * 0.5));
  const termX = fac.anchorX + Math.floor((fac.width - termW) / 2);
  const termQuad = buildSubQuad(
    terrain,
    { anchorX: termX, anchorY: fac.anchorY + 1, width: termW, depth: 2 },
    0.1,
  );
  const roofColor = isInternational ? HUB_PALETTE.intlRoof : HUB_PALETTE.terminalGlass;
  const termH = isInternational ? 22 : 16;
  drawIsoPrism(
    g,
    termQuad,
    termH,
    { left: HUB_PALETTE.terminalWall, right: HUB_PALETTE.terminalWallRight, roof: roofColor },
    alpha,
  );
  if (!isInternational) return;
  const wingColors = {
    left: HUB_PALETTE.terminalWall,
    right: HUB_PALETTE.terminalWallRight,
    roof: HUB_PALETTE.terminalGlass,
  };
  drawIsoPrism(
    g,
    buildSubQuad(
      terrain,
      { anchorX: fac.anchorX + 1, anchorY: fac.anchorY + 1, width: 2, depth: 1 },
      0.12,
    ),
    13,
    wingColors,
    alpha,
  );
  drawIsoPrism(
    g,
    buildSubQuad(
      terrain,
      { anchorX: fac.anchorX + fac.width - 3, anchorY: fac.anchorY + 1, width: 2, depth: 1 },
      0.12,
    ),
    13,
    wingColors,
    alpha,
  );
  traceQuad(g, termQuad, termH);
  g.stroke({ color: HUB_PALETTE.goldTrim, width: 1.8, alpha });
}

function drawAirportBaseAndTerminal(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  isInternational: boolean,
  alpha: number,
): void {
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.02);
  traceQuad(g, baseQuad);
  g.fill({ color: HUB_PALETTE.apron, alpha: alpha * 0.94 }).stroke({
    color: isInternational ? HUB_PALETTE.goldTrim : 0x64748b,
    width: isInternational ? 1.6 : 1.2,
    alpha,
  });

  drawAirportRunways(g, terrain, fac, isInternational, alpha);
  drawAirportTerminals(g, terrain, fac, isInternational, alpha);

  const towerQuad = buildSubQuad(
    terrain,
    { anchorX: fac.anchorX + fac.width - 2, anchorY: fac.anchorY, width: 1, depth: 1 },
    0.1,
  );
  drawControlTower(g, towerQuad.centerX, towerQuad.centerY, isInternational ? 30 : 23, alpha);
  drawParkedPlane(
    g,
    baseQuad.centerX - 16,
    baseQuad.centerY + 2,
    isInternational ? 1.25 : 1,
    alpha,
  );
  if (isInternational) {
    drawParkedPlane(g, baseQuad.centerX + 14, baseQuad.centerY - 4, 1.15, alpha);
  }
}

function drawContainerYardStacks(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 2; col += 1) {
      const cell = buildSubQuad(
        terrain,
        { anchorX: fac.anchorX + col, anchorY: fac.anchorY + row, width: 1, depth: 1 },
        0.18,
      );
      const color =
        HUB_PALETTE.containerColors[(row * 2 + col) % HUB_PALETTE.containerColors.length] ??
        0xd94e4e;
      drawIsoPrism(
        g,
        cell,
        7 + ((row + col) % 2) * 3,
        { left: adjustBrightness(color, -18), right: adjustBrightness(color, -38), roof: color },
        alpha,
      );
    }
  }
}

function drawInternationalPortHub(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): void {
  const baseQuad = computeBuildingFootprintQuad(terrain, fac, 0.02);
  traceQuad(g, baseQuad);
  g.fill({ color: HUB_PALETTE.concrete, alpha: alpha * 0.95 }).stroke({
    color: 0x0e7490,
    width: 1.5,
    alpha,
  });

  // 集装箱堆场
  drawContainerYardStacks(g, terrain, fac, alpha);

  // 远洋泊位岸壁与大型货轮轮廓
  const berthQuad = buildSubQuad(
    terrain,
    {
      anchorX: fac.anchorX,
      anchorY: fac.anchorY + Math.max(0, fac.depth - 1),
      width: fac.width,
      depth: 1,
    },
    0.05,
  );
  traceQuad(g, berthQuad);
  g.fill({ color: HUB_PALETTE.asphaltLight, alpha });

  const sx = berthQuad.centerX;
  const sy = berthQuad.centerY + 3;
  g.poly([
    sx - 18,
    sy,
    sx - 13,
    sy - 6,
    sx + 14,
    sy - 5,
    sx + 19,
    sy + 1,
    sx + 12,
    sy + 6,
    sx - 14,
    sy + 5,
  ])
    .fill({ color: HUB_PALETTE.shipHull, alpha })
    .stroke({ color: 0xe2e8f0, width: 1.2, alpha });
  g.rect(sx - 9, sy - 5, 7, 4).fill({ color: HUB_PALETTE.craneRed, alpha });
  g.rect(sx - 1, sy - 5, 7, 4).fill({ color: 0x2f8be6, alpha });
  g.rect(sx + 8, sy - 7, 4, 6).fill({ color: 0xf8fafc, alpha });

  // 双座大型红白集装箱岸桥
  drawMiniCrane(g, baseQuad.centerX - 8, baseQuad.centerY + 2, {
    height: 22,
    boom: 15,
    color: HUB_PALETTE.craneRed,
    alpha,
  });
  drawMiniCrane(g, baseQuad.centerX + 10, baseQuad.centerY + 5, {
    height: 22,
    boom: 15,
    color: HUB_PALETTE.craneRed,
    alpha,
  });
}

/** 绘制 4 类交通枢纽（内河码头、国内机场、国际机场、国际港）；非枢纽直接忽略。 */
export function drawTransportHubFacility(
  g: Graphics,
  terrain: TerrainData,
  fac: ReadonlyFacilityRenderItem,
  alpha: number,
): boolean {
  if (fac.kind !== 'transport_facility') return false;
  const key = normalizeTransportHubSubtype(fac.subtype, fac.level);
  if (!key) return false;
  if (key === 'riverPort') {
    drawRiverPortHub(g, terrain, fac, alpha);
  } else if (key === 'domesticAirport') {
    drawAirportBaseAndTerminal(g, terrain, fac, false, alpha);
  } else if (key === 'internationalAirport') {
    drawAirportBaseAndTerminal(g, terrain, fac, true, alpha);
  } else {
    drawInternationalPortHub(g, terrain, fac, alpha);
  }
  return true;
}
