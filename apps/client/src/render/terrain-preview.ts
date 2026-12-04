import type { EdgeDirection, LegacyStub, RegionMiniCell, RegionMiniMap } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import { BufferImageSource, Container, Graphics, Sprite, Text, Texture } from 'pixi.js';
import {
  FULL_TERRAIN_RASTER_SIZE,
  type IsoDiamondMetrics,
  projectTerrainEdgePoint,
  rasterizeTerrain,
  type TerrainRasterSize,
} from './terrain-raster';

export interface TerrainSpriteHandle {
  readonly view: Container;
  readonly sprite: Sprite;
  readonly metrics: IsoDiamondMetrics;
  destroy(): void;
}

export interface LegacyStubMarkerOptions {
  readonly stub: LegacyStub;
  readonly mapSize: number;
  readonly metrics: IsoDiamondMetrics;
  readonly spriteX: number;
  readonly spriteY: number;
  readonly displayScale: number;
  readonly viewportWidth: number;
}

const MINI_CARD_WIDTH = 112;
const MINI_CARD_HEIGHT = 104;
const MINI_CARD_RADIUS = 12;
const MINI_CELL_HALF_W = 11.5;
const MINI_CELL_HALF_H = 5.75;
const MINI_ORIGIN_X = MINI_CARD_WIDTH / 2;
const MINI_ORIGIN_Y = 20;

const PALETTE = {
  navy: 0x13303d,
  gold: 0xe9c46a,
  goldLight: 0xffeab0,
  goldRing: 0xf2b62f,
  goldPillBg: 0xfff3c4,
  goldPillStroke: 0xa8741c,
  goldPillText: 0x6b4308,
  cellLand: 0x8bc37a,
  cellCoastal: 0x7cb8bf,
  cellOccupied: 0xfff6dc,
  cellHeld: 0xd9c28a,
  cellStroke: 0x2d5846,
  river: 0x4aa8e0,
} as const;

const RENDER_FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

/** 将 256×256 地形光栅化为单张 GPU 纹理并封装为 1 个 Sprite，销毁时彻底释放显存。 */
export function createTerrainSprite(
  terrain: TerrainData,
  size: TerrainRasterSize = FULL_TERRAIN_RASTER_SIZE,
): TerrainSpriteHandle {
  const raster = rasterizeTerrain(terrain, size);
  const source = new BufferImageSource({
    resource: raster.pixels,
    width: raster.width,
    height: raster.height,
    format: 'rgba8unorm',
    scaleMode: 'linear',
  });
  const texture = new Texture({ source });
  const sprite = new Sprite(texture);
  const view = new Container();
  view.addChild(sprite);

  let destroyed = false;
  return {
    view,
    sprite,
    metrics: raster.metrics,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sprite.destroy({ texture: false });
      texture.destroy(true);
      view.destroy({ children: true });
    },
  };
}

function isoCellCenter(x: number, y: number): { cx: number; cy: number } {
  return {
    cx: MINI_ORIGIN_X + (x - y) * MINI_CELL_HALF_W,
    cy: MINI_ORIGIN_Y + (x + y + 1) * MINI_CELL_HALF_H,
  };
}

function isoEdgeMidpoint(x: number, y: number, edge: EdgeDirection): { ex: number; ey: number } {
  const { cx, cy } = isoCellCenter(x, y);
  if (edge === 'N') return { ex: cx + MINI_CELL_HALF_W * 0.5, ey: cy - MINI_CELL_HALF_H * 0.5 };
  if (edge === 'E') return { ex: cx + MINI_CELL_HALF_W * 0.5, ey: cy + MINI_CELL_HALF_H * 0.5 };
  if (edge === 'S') return { ex: cx - MINI_CELL_HALF_W * 0.5, ey: cy + MINI_CELL_HALF_H * 0.5 };
  return { ex: cx - MINI_CELL_HALF_W * 0.5, ey: cy - MINI_CELL_HALF_H * 0.5 };
}

function drawMiniCell(g: Graphics, cell: RegionMiniCell): void {
  const { cx, cy } = isoCellCenter(cell.x, cell.y);
  const points = [
    cx,
    cy - MINI_CELL_HALF_H,
    cx + MINI_CELL_HALF_W,
    cy,
    cx,
    cy + MINI_CELL_HALF_H,
    cx - MINI_CELL_HALF_W,
    cy,
  ];
  const fill = cell.coastal ? PALETTE.cellCoastal : PALETTE.cellLand;
  g.poly(points).fill(fill).stroke({ color: PALETTE.cellStroke, width: 1 });

  if (cell.status === 'occupied') {
    g.roundRect(cx - 3.5, cy - 2.5, 7, 5, 1).fill(PALETTE.cellOccupied);
  } else if (cell.status === 'held') {
    g.circle(cx, cy, 2.2).fill(PALETTE.cellHeld);
  }
}

function drawMiniRivers(g: Graphics, cells: readonly RegionMiniCell[]): void {
  for (const cell of cells) {
    if (!cell.hasRiver || cell.riverEdges.length === 0) continue;
    const { cx, cy } = isoCellCenter(cell.x, cell.y);
    for (const edge of cell.riverEdges) {
      const { ex, ey } = isoEdgeMidpoint(cell.x, cell.y, edge);
      g.moveTo(cx, cy).lineTo(ex, ey).stroke({ color: PALETTE.river, width: 2.2 });
    }
  }
}

function drawMiniCurrentHighlight(g: Graphics, x: number, y: number): void {
  const { cx, cy } = isoCellCenter(x, y);
  const points = [
    cx,
    cy - MINI_CELL_HALF_H,
    cx + MINI_CELL_HALF_W,
    cy,
    cx,
    cy + MINI_CELL_HALF_H,
    cx - MINI_CELL_HALF_W,
    cy,
  ];
  g.poly(points)
    .fill({ color: PALETTE.goldLight, alpha: 0.32 })
    .stroke({ color: PALETTE.goldRing, width: 2.5 });
}

/** 绘制 A1 / A1b 右上角的本地区 4×4 等距缩略图。 */
export function createRegionMiniMap(regionMini: RegionMiniMap): Container {
  const root = new Container();
  const bg = new Graphics()
    .roundRect(0, 0, MINI_CARD_WIDTH, MINI_CARD_HEIGHT, MINI_CARD_RADIUS)
    .fill({ color: PALETTE.navy, alpha: 0.94 })
    .stroke({ color: PALETTE.gold, width: 2 });
  root.addChild(bg);

  const grid = new Graphics();
  for (const cell of regionMini.cells) {
    drawMiniCell(grid, cell);
  }
  drawMiniRivers(grid, regionMini.cells);
  drawMiniCurrentHighlight(grid, regionMini.currentX, regionMini.currentY);
  root.addChild(grid);

  const label = new Text({
    text: regionMini.regionName,
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 12,
      fontWeight: 'bold',
      fill: PALETTE.goldLight,
      padding: 4,
    },
  });
  label.anchor.set(0.5, 0);
  label.position.set(MINI_CARD_WIDTH / 2, MINI_CARD_HEIGHT - 22);
  root.addChild(label);

  return root;
}

/** 绘制 A1 地形边界上的旧线头双金圈与“保护期后要接”胶囊标注。 */
export function createLegacyStubMarker(options: LegacyStubMarkerOptions): Container {
  const { stub, mapSize, metrics, spriteX, spriteY, displayScale, viewportWidth } = options;
  const edgePt = projectTerrainEdgePoint(stub.edge, stub.cell, mapSize, metrics);
  const ax = spriteX + edgePt.x * displayScale;
  const ay = spriteY + edgePt.y * displayScale;

  const root = new Container();
  const ring = new Graphics()
    .circle(ax, ay, 13)
    .stroke({ color: PALETTE.goldRing, width: 2.5, alpha: 0.65 })
    .circle(ax, ay, 7.5)
    .fill(PALETTE.goldPillBg)
    .stroke({ color: PALETTE.goldRing, width: 2.5 });
  root.addChild(ring);

  const kindLabel = stub.kind === 'highway' ? '高速' : '铁路';
  const text = new Text({
    text: `${kindLabel}旧线头 · 保护期后要接`,
    style: {
      fontFamily: RENDER_FONT,
      fontSize: 12,
      fontWeight: 'bold',
      fill: PALETTE.goldPillText,
      padding: 4,
    },
  });

  const pillW = Math.ceil(text.width) + 26;
  const pillH = 26;
  const placeLeft = ax > viewportWidth * 0.45;
  const rawX = placeLeft ? ax - 18 - pillW : ax + 18;
  const pillX = Math.max(8, Math.min(viewportWidth - pillW - 8, rawX));
  const pillY = Math.round(ay - pillH / 2);

  const pill = new Graphics()
    .roundRect(pillX, pillY, pillW, pillH, 13)
    .fill(PALETTE.goldPillBg)
    .stroke({ color: PALETTE.goldPillStroke, width: 1.5 })
    .circle(pillX + 12, pillY + pillH / 2, 4.5)
    .stroke({ color: PALETTE.goldRing, width: 2 });
  root.addChild(pill);

  text.position.set(pillX + 20, pillY + Math.round((pillH - text.height) / 2));
  root.addChild(text);

  return root;
}
