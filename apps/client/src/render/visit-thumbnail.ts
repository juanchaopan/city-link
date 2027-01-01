/**
 * 2.5D 等距城市缩略图与全景图绘制器（供 K1、K2、J1 共用）。
 *
 * 支持基于 `CTVS v1` 参观快照 + `TerrainData` 现场绘制彩色或棕灰（sepia-grayscale）缩略图；
 * 缺快照或地形时自动回退至干净的程序化等距画面，绝不白屏或崩溃。
 * 零 DOM、零逐格 Sprite，全部矢量元素合批到单个 Graphics 或单张纹理。
 */

import type { VisitFacilityRecord, VisitFarmRecord, VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { BufferImageSource, Container, Graphics, Sprite, Texture } from 'pixi.js';
import { type IsoDiamondMetrics, rasterizeTerrain, type TerrainRasterSize } from './terrain-raster';

/** 缩略图调色板：彩色（当前城 / 好友在用城）或棕灰（历史城市）。 */
export type VisitThumbnailPalette = 'color' | 'sepia';

export interface VisitThumbnailOptions {
  readonly width: number;
  readonly height: number;
  readonly visitSnapshot?: VisitSnapshotData | null;
  readonly terrain?: TerrainData | null;
  /** 调色板（默认 `'sepia'` 兼容历史城市灰阶缩略图；优先于 `grayscale`）。 */
  readonly palette?: VisitThumbnailPalette;
  readonly grayscale?: boolean;
  readonly cornerRadius?: number;
  readonly seed?: number;
}

export interface VisitThumbnailHandle {
  readonly view: Container;
  destroy(): void;
}

interface IsoProjector {
  readonly originX: number;
  readonly originY: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly gridSize: number;
}

interface BoxColors {
  readonly top: number;
  readonly left: number;
  readonly right: number;
}

const MAX_THUMB_BUILDINGS = 420;
const FALLBACK_GRID_SIZE = 256;

const ZONE_FILL_COLOR: readonly number[] = [
  0x000000, // 0 none
  0x6fc46c, // 1 residential
  0x579be2, // 2 commercial
  0xe4b94b, // 3 industrial
  0xb98a4a, // 4 agricultural
  0x78be6a, // 5 park
  0x8b7e6b, // 6 waste
];

const DEFAULT_BOX_COLORS: BoxColors = { top: 0xd9e4ec, left: 0xa5b9c9, right: 0x7f96a8 };

const BUILDING_PALETTE: Record<string, BoxColors> = {
  residential: { top: 0xe7c391, left: 0xc29969, right: 0xa47c50 },
  commercial: { top: 0x8cc2e8, left: 0x5f96bf, right: 0x457396 },
  industrial: { top: 0xe5ca74, left: 0xbda14f, right: 0x997f36 },
  agricultural: { top: 0xc6a96a, left: 0xa3874c, right: 0x866d37 },
  facility: DEFAULT_BOX_COLORS,
};

/** 将 24-bit RGB 颜色转为带微暖羊皮纸色调的灰阶（匹配 K1 / J1 / I3b 效果图）。 */
export function toSepiaGray(rgb: number): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  const luma = (r * 77 + g * 150 + b * 29) >> 8;
  const sr = Math.min(255, luma + 6);
  const sg = Math.min(255, luma + 3);
  const sb = Math.max(0, luma - 4);
  return (sr << 16) | (sg << 8) | sb;
}

/** 将 RGBA 像素缓冲原地转为带微暖羊皮纸色调的灰阶（供缩略图与 I3b 只读视图共用）。 */
export function applySepiaGrayToPixels(pixels: Uint8Array): void {
  for (let i = 0; i < pixels.length; i += 4) {
    if ((pixels[i + 3] ?? 0) === 0) continue;
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    const luma = (r * 77 + g * 150 + b * 29) >> 8;
    pixels[i] = Math.min(255, luma + 6);
    pixels[i + 1] = Math.min(255, luma + 3);
    pixels[i + 2] = Math.max(0, luma - 4);
  }
}

function pickTone(rgb: number, grayscale: boolean): number {
  return grayscale ? toSepiaGray(rgb) : rgb;
}

function pickBoxColors(key: string, grayscale: boolean): BoxColors {
  const base = BUILDING_PALETTE[key] ?? DEFAULT_BOX_COLORS;
  if (!grayscale) return base;
  return {
    top: toSepiaGray(base.top),
    left: toSepiaGray(base.left),
    right: toSepiaGray(base.right),
  };
}

function projectIso(proj: IsoProjector, tx: number, ty: number): { x: number; y: number } {
  const u = tx / proj.gridSize;
  const v = ty / proj.gridSize;
  return {
    x: proj.originX + (u - v) * proj.halfWidth,
    y: proj.originY + (u + v) * proj.halfHeight,
  };
}

function drawIsoPrism(
  g: Graphics,
  proj: IsoProjector,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  elevPx: number,
  colors: BoxColors,
): void {
  const p0 = projectIso(proj, rect.x, rect.y);
  const p1 = projectIso(proj, rect.x + rect.w, rect.y);
  const p2 = projectIso(proj, rect.x + rect.w, rect.y + rect.h);
  const p3 = projectIso(proj, rect.x, rect.y + rect.h);

  // 左侧立面（SW）
  g.poly([p3.x, p3.y - elevPx, p2.x, p2.y - elevPx, p2.x, p2.y, p3.x, p3.y]).fill(colors.left);

  // 右侧立面（SE）
  g.poly([p1.x, p1.y - elevPx, p2.x, p2.y - elevPx, p2.x, p2.y, p1.x, p1.y]).fill(colors.right);

  // 顶面
  g.poly([p0.x, p0.y - elevPx, p1.x, p1.y - elevPx, p2.x, p2.y - elevPx, p3.x, p3.y - elevPx]).fill(
    colors.top,
  );
}

function strokeProjectedLine(
  g: Graphics,
  proj: IsoProjector,
  tiles: readonly number[],
  gridSize: number,
  style: { readonly color: number; readonly width: number; readonly cap: 'round' | 'butt' },
): void {
  if (tiles.length < 2) return;
  const first = tiles[0] ?? 0;
  const start = projectIso(proj, (first % gridSize) + 0.5, Math.floor(first / gridSize) + 0.5);
  g.moveTo(start.x, start.y);
  for (let i = 1; i < tiles.length; i += 1) {
    const tile = tiles[i] ?? 0;
    const pt = projectIso(proj, (tile % gridSize) + 0.5, Math.floor(tile / gridSize) + 0.5);
    g.lineTo(pt.x, pt.y);
  }
  g.stroke({ color: style.color, width: style.width, cap: style.cap, join: 'round' });
}

function drawSnapshotRoadsAndRails(
  g: Graphics,
  proj: IsoProjector,
  snapshot: VisitSnapshotData,
  grayscale: boolean,
): void {
  const gs = snapshot.gridSize;
  const roadColor = pickTone(0x4d565e, grayscale);
  const highwayColor = pickTone(0x3a434a, grayscale);
  for (const road of snapshot.roads) {
    const isHwy = road.grade === 'highway';
    strokeProjectedLine(g, proj, road.tiles, gs, {
      color: isHwy ? highwayColor : roadColor,
      width: isHwy ? 2.4 : 1.5,
      cap: 'round',
    });
  }
  const railColor = pickTone(0x696058, grayscale);
  for (const rail of snapshot.rails) {
    strokeProjectedLine(g, proj, rail.tiles, gs, { color: railColor, width: 1.4, cap: 'butt' });
  }
}

function drawSnapshotZonesSampled(
  g: Graphics,
  proj: IsoProjector,
  snapshot: VisitSnapshotData,
  grayscale: boolean,
): void {
  const gs = snapshot.gridSize;
  const step = 4;
  for (let ty = 0; ty < gs; ty += step) {
    for (let tx = 0; tx < gs; tx += step) {
      const code = snapshot.zones[ty * gs + tx] ?? 0;
      if (code <= 0 || code >= ZONE_FILL_COLOR.length) continue;
      const fill = pickTone(ZONE_FILL_COLOR[code] ?? 0x88aa77, grayscale);
      const p0 = projectIso(proj, tx, ty);
      const p1 = projectIso(proj, tx + step, ty);
      const p2 = projectIso(proj, tx + step, ty + step);
      const p3 = projectIso(proj, tx, ty + step);
      g.poly([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]).fill({ color: fill, alpha: 0.6 });
    }
  }
}

interface DrawableItem {
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly elevPx: number;
  readonly paletteKey: string;
}

function collectDrawableSnapshotItems(
  snapshot: VisitSnapshotData,
  elevScale: number,
): DrawableItem[] {
  const items: DrawableItem[] = [];
  const stride = Math.max(1, Math.ceil(snapshot.buildings.length / MAX_THUMB_BUILDINGS));
  for (let i = 0; i < snapshot.buildings.length; i += stride) {
    const b = snapshot.buildings[i];
    if (!b) continue;
    const densityBoost = b.density === 'high' ? 2.1 : b.density === 'medium' ? 1.45 : 0.9;
    items.push({
      depth: b.anchorX + b.anchorY,
      x: b.anchorX,
      y: b.anchorY,
      w: Math.max(2, b.width),
      h: Math.max(2, b.height),
      elevPx: Math.max(2, (1.8 + b.stars * 1.1) * densityBoost * elevScale),
      paletteKey: b.type,
    });
  }
  for (const f of snapshot.farms.slice(0, 80) as readonly VisitFarmRecord[]) {
    items.push({
      depth: f.anchorX + f.anchorY,
      x: f.anchorX,
      y: f.anchorY,
      w: Math.max(2, f.width),
      h: Math.max(2, f.height),
      elevPx: Math.max(1.5, 1.5 * elevScale),
      paletteKey: 'agricultural',
    });
  }
  for (const fac of snapshot.facilities.slice(0, 120) as readonly VisitFacilityRecord[]) {
    items.push({
      depth: fac.anchorX + fac.anchorY,
      x: fac.anchorX,
      y: fac.anchorY,
      w: Math.max(2, fac.width),
      h: Math.max(2, fac.height),
      elevPx: Math.max(2.5, (2.4 + fac.level * 0.4) * elevScale),
      paletteKey: 'facility',
    });
  }
  items.sort((a, b) => a.depth - b.depth);
  return items;
}

function drawSnapshotStructures(
  g: Graphics,
  proj: IsoProjector,
  snapshot: VisitSnapshotData,
  grayscale: boolean,
): void {
  drawSnapshotZonesSampled(g, proj, snapshot, grayscale);
  drawSnapshotRoadsAndRails(g, proj, snapshot, grayscale);
  const elevScale = Math.max(0.55, Math.min(1.8, proj.halfWidth / 150));
  const items = collectDrawableSnapshotItems(snapshot, elevScale);
  for (const item of items) {
    drawIsoPrism(
      g,
      proj,
      { x: item.x, y: item.y, w: item.w, h: item.h },
      item.elevPx,
      pickBoxColors(item.paletteKey, grayscale),
    );
  }
}

function drawProceduralFallbackCity(
  g: Graphics,
  width: number,
  height: number,
  grayscale: boolean,
  seed: number,
): void {
  const proj: IsoProjector = {
    originX: width * 0.5,
    originY: -height * 0.12,
    halfWidth: width * 0.78,
    halfHeight: height * 0.78,
    gridSize: 16,
  };

  // 草地基底 + 斜向河流
  g.rect(0, 0, width, height).fill(pickTone(0x98c276, grayscale));
  const r0 = projectIso(proj, 0, 11.5);
  const r1 = projectIso(proj, 16, 10.5);
  const r2 = projectIso(proj, 16, 13.5);
  const r3 = projectIso(proj, 0, 14.5);
  g.poly([r0.x, r0.y, r1.x, r1.y, r2.x, r2.y, r3.x, r3.y]).fill(pickTone(0x52a6d8, grayscale));

  // 等距路网
  const roadColor = pickTone(0x5c6670, grayscale);
  for (let i = 2; i <= 14; i += 3) {
    const a = projectIso(proj, i, 1);
    const b = projectIso(proj, i, 10.5);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: roadColor, width: 2 });
    const c = projectIso(proj, 1, i);
    const d = projectIso(proj, 15, i);
    if (i < 11) g.moveTo(c.x, c.y).lineTo(d.x, d.y).stroke({ color: roadColor, width: 2 });
  }

  // 确定性 2.5D 街区建筑
  const kinds = ['residential', 'commercial', 'industrial', 'facility'] as const;
  const elevBase = Math.max(4, Math.min(18, width * 0.045));
  for (let gy = 2; gy <= 8; gy += 3) {
    for (let gx = 2; gx <= 11; gx += 3) {
      const hash = ((gx * 37 + gy * 73 + seed * 19) >>> 0) % 100;
      const key = kinds[hash % kinds.length] ?? 'residential';
      const tall = 0.7 + (hash % 5) * 0.35;
      drawIsoPrism(
        g,
        proj,
        { x: gx + 0.3, y: gy + 0.3, w: 2.1, h: 2.1 },
        elevBase * tall,
        pickBoxColors(key, grayscale),
      );
    }
  }
}

function buildTerrainBackedLayer(params: {
  readonly terrain: TerrainData;
  readonly width: number;
  readonly height: number;
  readonly grayscale: boolean;
}): { readonly sprite: Sprite; readonly texture: Texture; readonly projector: IsoProjector } {
  const { terrain, width, height, grayscale } = params;
  const maxW = width > 300 || height > 400 ? 768 : 512;
  const maxH = height > 400 ? 512 : 288;
  const rasterSize: TerrainRasterSize = {
    width: Math.min(maxW, Math.max(192, Math.round(width * 1.6))),
    height: Math.min(maxH, Math.max(108, Math.round(height * 1.2))),
  };
  const raster = rasterizeTerrain(terrain, rasterSize);
  if (grayscale) {
    applySepiaGrayToPixels(raster.pixels);
  }
  const source = new BufferImageSource({
    resource: raster.pixels,
    width: raster.width,
    height: raster.height,
    format: 'rgba8unorm',
    scaleMode: 'linear',
  });
  const texture = new Texture({ source });
  const sprite = new Sprite(texture);

  // 居中裁切放大以填满缩略图画框，避免四周大片留白
  const coverScale = Math.max(width / raster.width, height / raster.height) * 1.32;
  const drawW = raster.width * coverScale;
  const drawH = raster.height * coverScale;
  const offsetX = Math.round((width - drawW) / 2);
  const offsetY = Math.round((height - drawH) / 2);
  sprite.scale.set(coverScale, coverScale);
  sprite.position.set(offsetX, offsetY);

  const m: IsoDiamondMetrics = raster.metrics;
  const projector: IsoProjector = {
    originX: offsetX + m.originX * coverScale,
    originY: offsetY + m.originY * coverScale,
    halfWidth: m.halfWidth * coverScale,
    halfHeight: m.halfHeight * coverScale,
    gridSize: terrain.header.mapSize || FALLBACK_GRID_SIZE,
  };
  return { sprite, texture, projector };
}

function populateThumbnailContent(
  content: Container,
  params: {
    readonly width: number;
    readonly height: number;
    readonly visitSnapshot: VisitSnapshotData | null;
    readonly terrain: TerrainData | null;
    readonly grayscale: boolean;
    readonly seed: number;
  },
): Texture | null {
  const { width, height, visitSnapshot, terrain, grayscale, seed } = params;
  content.addChild(new Graphics().rect(0, 0, width, height).fill(pickTone(0x9fc88a, grayscale)));
  if (terrain) {
    const backed = buildTerrainBackedLayer({ terrain, width, height, grayscale });
    content.addChild(backed.sprite);
    if (visitSnapshot) {
      const overlay = new Graphics();
      drawSnapshotStructures(overlay, backed.projector, visitSnapshot, grayscale);
      content.addChild(overlay);
    }
    return backed.texture;
  }
  const overlay = new Graphics();
  if (visitSnapshot) {
    const proj: IsoProjector = {
      originX: width / 2,
      originY: -height * 0.1,
      halfWidth: width * 0.85,
      halfHeight: height * 0.85,
      gridSize: visitSnapshot.gridSize || FALLBACK_GRID_SIZE,
    };
    drawSnapshotStructures(overlay, proj, visitSnapshot, grayscale);
  } else {
    drawProceduralFallbackCity(overlay, width, height, grayscale, seed);
  }
  content.addChild(overlay);
  return null;
}

/** 创建 2.5D 等距城市缩略图或全景图（支持彩色与棕灰两态，缺快照/地形时自动兜底）。 */
export function createVisitThumbnail(options: VisitThumbnailOptions): VisitThumbnailHandle {
  const { width, height } = options;
  const grayscale =
    options.palette !== undefined ? options.palette === 'sepia' : (options.grayscale ?? true);
  const cornerRadius = options.cornerRadius ?? 0;

  const view = new Container();
  view.label = grayscale ? 'visit-thumbnail-gray' : 'visit-thumbnail-color';
  const content = new Container();
  view.addChild(content);

  let ownedTexture = populateThumbnailContent(content, {
    width,
    height,
    visitSnapshot: options.visitSnapshot ?? null,
    terrain: options.terrain ?? null,
    grayscale,
    seed: options.seed ?? 17,
  });

  const mask = new Graphics();
  if (cornerRadius > 0) {
    mask.roundRect(0, 0, width, height, cornerRadius).fill(0xffffff);
  } else {
    mask.rect(0, 0, width, height).fill(0xffffff);
  }
  view.addChild(mask);
  content.mask = mask;

  let destroyed = false;
  return {
    view,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      content.mask = null;
      ownedTexture?.destroy(true);
      ownedTexture = null;
      view.destroy({ children: true });
    },
  };
}

/** 创建 K2 右侧“新城 · Lv1 · 空地”的清新绿地河流缩略图（对齐 K2.jpg）。 */
export function createLv1EmptyLandThumbnail(
  width: number,
  height: number,
  cornerRadius = 8,
): VisitThumbnailHandle {
  const view = new Container();
  view.label = 'lv1-empty-land-thumbnail';

  const g = new Graphics();
  g.roundRect(0, 0, width, height, cornerRadius).fill(0x9ec872);
  // 轻柔草地纹理斜带
  g.poly([0, 0, width * 0.55, 0, 0, height * 0.45]).fill({ color: 0xb1d684, alpha: 0.55 });
  // 对角线蓝河与河岸柔边
  const riverYLeft = height * 0.68;
  const riverYRight = height * 0.24;
  const riverW = Math.max(12, Math.round(height * 0.14));
  g.poly([
    -4,
    riverYLeft - riverW * 0.62,
    width + 4,
    riverYRight - riverW * 0.62,
    width + 4,
    riverYRight + riverW * 0.62,
    -4,
    riverYLeft + riverW * 0.62,
  ]).fill(0x7ca963);
  g.poly([
    -4,
    riverYLeft - riverW * 0.48,
    width + 4,
    riverYRight - riverW * 0.48,
    width + 4,
    riverYRight + riverW * 0.48,
    -4,
    riverYLeft + riverW * 0.48,
  ]).fill(0x4aa8de);
  g.moveTo(0, riverYLeft - riverW * 0.14)
    .lineTo(width, riverYRight - riverW * 0.14)
    .stroke({ color: 0x84d2f6, width: 2, alpha: 0.7 });

  const mask = new Graphics().roundRect(0, 0, width, height, cornerRadius).fill(0xffffff);
  view.addChild(g, mask);
  g.mask = mask;

  return {
    view,
    destroy() {
      g.mask = null;
      view.destroy({ children: true });
    },
  };
}
