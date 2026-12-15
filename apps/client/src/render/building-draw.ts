import type {
  BalanceConfig,
  ZoneBrushPreview,
  ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type {
  CompletionFlashItem,
  ReadonlyBuildingRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { CHUNK_TILES, CHUNKS_PER_AXIS, ELEV_STEP, MAP_SIZE, TILE_H, TILE_W } from './map-camera';
import { drawDashedIsoDiamond, drawProgressRing, traceIsoDiamond } from './road-draw-built';
import { sampleTileHeightInfo, tileCenterToWorld } from './road-projection';
import { adjustBrightness, blendRgb } from './terrain-raster';

export interface FootprintQuad {
  readonly topX: number;
  readonly topY: number;
  readonly rightX: number;
  readonly rightY: number;
  readonly bottomX: number;
  readonly bottomY: number;
  readonly leftX: number;
  readonly leftY: number;
  readonly centerX: number;
  readonly centerY: number;
}

const ZONE_BRUSH_RGB: Readonly<Record<ZoneBrushPreview['zone'], number>> = {
  residential: 0x4caf50,
  commercial: 0x3b82f6,
  industrial: 0xeab308,
  agricultural: 0xb07d44,
};

const FARM_CATEGORY_RGB: Readonly<Record<string, number>> = {
  grain: 0xd9b84a,
  vegetable: 0x62b858,
  orchard: 0x4d9946,
  tea: 0x3d8c52,
  cashCrop: 0xc29e4c,
  livestock: 0x9c6f4a,
  pasture: 0x7cb856,
  aquaculture: 0x5aa8c9,
  greenhouse: 0xdcebf2,
  forestry: 0x2f6e40,
};

const RESIDENTIAL_ROOF_PALETTE: readonly number[] = [0xd47a57, 0xc7694e, 0x5d7a8c, 0x8a7d6d];
const COMMERCIAL_ROOF_PALETTE: readonly number[] = [0x4c8cc9, 0x3d73a8, 0x5a9db5, 0x7e8ea8];
const INDUSTRIAL_ROOF_PALETTE: readonly number[] = [0x8c877c, 0xa88f5c, 0x747c85, 0x99815a];

const CLIMATE_ROOF_TINT: Readonly<Record<Climate, { rgb: number; ratio: number }>> = {
  temperate: { rgb: 0xffffff, ratio: 0 },
  cold: { rgb: 0xddeef8, ratio: 0.28 },
  hot: { rgb: 0xf2d9b1, ratio: 0.22 },
};

const OVERLAY_COLORS = {
  dangerRed: 0xd2473a,
  selectGold: 0xffd147,
  emptyZoneCyan: 0x4dd0e1,
  flashGold: 0xffe066,
  scaffoldStroke: 0xc29b4a,
  scaffoldBase: 0xd9c698,
  smokeGray: 0x7a828c,
} as const;

/** 计算楼宇锚点所属的 16×16 渲染分块一维索引。 */
export function chunkIndexOfBuilding(
  b: Pick<ReadonlyBuildingRenderItem, 'anchorX' | 'anchorY'>,
): number {
  const cx = Math.max(0, Math.min(CHUNKS_PER_AXIS - 1, Math.floor(b.anchorX / CHUNK_TILES)));
  const cy = Math.max(0, Math.min(CHUNKS_PER_AXIS - 1, Math.floor(b.anchorY / CHUNK_TILES)));
  return cy * CHUNKS_PER_AXIS + cx;
}

/** 计算矩形建筑占地在 2.5D 世界坐标下的四个角点（可选向中心内缩 `insetRatio`）。 */
export function computeBuildingFootprintQuad(
  terrain: TerrainData,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  insetRatio = 0,
): FootprintQuad {
  const info = sampleTileHeightInfo(terrain, rect.anchorX, rect.anchorY);
  const elevPx = Math.round(info.avgH * ELEV_STEP);
  const hw = TILE_W / 2;
  const hh = TILE_H / 2;
  const ax = rect.anchorX;
  const ay = rect.anchorY;
  const w = rect.width;
  const d = rect.depth;

  const rawTopX = (ax - ay) * hw;
  const rawTopY = (ax + ay) * hh - elevPx;
  const rawRightX = (ax + w - ay) * hw;
  const rawRightY = (ax + w + ay) * hh - elevPx;
  const rawBottomX = (ax + w - (ay + d)) * hw;
  const rawBottomY = (ax + w + ay + d) * hh - elevPx;
  const rawLeftX = (ax - (ay + d)) * hw;
  const rawLeftY = (ax + ay + d) * hh - elevPx;
  const cx = (rawTopX + rawBottomX) * 0.5;
  const cy = (rawTopY + rawBottomY) * 0.5;

  if (insetRatio <= 0) {
    return {
      topX: rawTopX,
      topY: rawTopY,
      rightX: rawRightX,
      rightY: rawRightY,
      bottomX: rawBottomX,
      bottomY: rawBottomY,
      leftX: rawLeftX,
      leftY: rawLeftY,
      centerX: cx,
      centerY: cy,
    };
  }
  const s = 1 - insetRatio;
  return {
    topX: cx + (rawTopX - cx) * s,
    topY: cy + (rawTopY - cy) * s,
    rightX: cx + (rawRightX - cx) * s,
    rightY: cy + (rawRightY - cy) * s,
    bottomX: cx + (rawBottomX - cx) * s,
    bottomY: cy + (rawBottomY - cy) * s,
    leftX: cx + (rawLeftX - cx) * s,
    leftY: cy + (rawLeftY - cy) * s,
    centerX: cx,
    centerY: cy,
  };
}

function traceQuad(g: Graphics, q: FootprintQuad, liftY = 0): void {
  g.moveTo(q.topX, q.topY - liftY);
  g.lineTo(q.rightX, q.rightY - liftY);
  g.lineTo(q.bottomX, q.bottomY - liftY);
  g.lineTo(q.leftX, q.leftY - liftY);
  g.closePath();
}

function resolveBuildingHeightPx(b: ReadonlyBuildingRenderItem): number {
  const seedJitter = b.styleSeed & 3;
  const starBoost = Math.max(1, b.visualStars);
  if (b.density === 'high') return 32 + starBoost * 6 + seedJitter * 2;
  if (b.density === 'medium') return 18 + starBoost * 4 + seedJitter;
  return 9 + starBoost * 2 + (seedJitter & 1);
}

function resolveBuildingColors(
  b: ReadonlyBuildingRenderItem,
  climate: Climate,
): { baseRgb: number; wallLeftRgb: number; wallRightRgb: number; roofRgb: number } {
  const seedIdx = Math.abs(b.styleSeed) & 3;
  const starTone = (Math.max(1, b.visualStars) - 1) * 10;
  let rawRoof = RESIDENTIAL_ROOF_PALETTE[seedIdx] ?? 0xd47a57;
  let wallBase = 0xe8e0cf;
  let baseRgb = 0x7eb86c;

  if (b.type === 'commercial') {
    rawRoof = COMMERCIAL_ROOF_PALETTE[seedIdx] ?? 0x4c8cc9;
    wallBase = b.visualStars >= 3 ? 0xbcd6e8 : 0xdbe3eb;
    baseRgb = 0x9aa6b2;
  } else if (b.type === 'industrial') {
    rawRoof = INDUSTRIAL_ROOF_PALETTE[seedIdx] ?? 0x8c877c;
    wallBase = 0xc9c3b8;
    baseRgb = 0x8f8a80;
  }

  const climateTint = CLIMATE_ROOF_TINT[climate];
  const tintedRoof =
    climateTint.ratio > 0 ? blendRgb(rawRoof, climateTint.rgb, climateTint.ratio) : rawRoof;
  const roofRgb = adjustBrightness(tintedRoof, starTone);
  return {
    baseRgb,
    wallLeftRgb: adjustBrightness(wallBase, -14 + (seedIdx - 1) * 5),
    wallRightRgb: adjustBrightness(wallBase, -34 + (seedIdx - 1) * 5),
    roofRgb,
  };
}

function drawIsoPrism(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  colors: { wallLeftRgb: number; wallRightRgb: number; roofRgb: number },
  alpha = 1,
): void {
  // 西南受光面（left -> bottom）
  g.moveTo(q.leftX, q.leftY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.bottomX, q.bottomY - heightPx);
  g.lineTo(q.leftX, q.leftY - heightPx);
  g.closePath();
  g.fill({ color: colors.wallLeftRgb, alpha });

  // 东南暗面（bottom -> right）
  g.moveTo(q.bottomX, q.bottomY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.rightX, q.rightY - heightPx);
  g.lineTo(q.bottomX, q.bottomY - heightPx);
  g.closePath();
  g.fill({ color: colors.wallRightRgb, alpha });

  // 屋顶面
  traceQuad(g, q, heightPx);
  g.fill({ color: colors.roofRgb, alpha });
  g.stroke({ color: adjustBrightness(colors.roofRgb, -45), width: 1, alpha });
}

function drawWindowBands(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  stars: number,
  alpha: number,
): void {
  if (stars < 2 || heightPx < 16) return;
  const bands = Math.min(4, Math.floor((heightPx - 6) / 9));
  const winColor = stars >= 3 ? 0x6ec3e8 : 0x5c7285;
  for (let i = 1; i <= bands; i += 1) {
    const yOff = Math.round((heightPx * i) / (bands + 1));
    g.moveTo(q.leftX + 2, q.leftY - yOff);
    g.lineTo(q.bottomX - 2, q.bottomY - yOff);
    g.moveTo(q.bottomX + 2, q.bottomY - yOff);
    g.lineTo(q.rightX - 2, q.rightY - yOff);
    g.stroke({ color: winColor, width: 1.4, alpha: alpha * 0.85 });
  }
}

function drawIndustrialChimneys(
  g: Graphics,
  q: FootprintQuad,
  heightPx: number,
  pollutionTier: ReadonlyBuildingRenderItem['pollutionTier'],
  alpha: number,
): void {
  if (pollutionTier === 'none') return;
  const count = pollutionTier === 'heavy' ? 2 : 1;
  for (let i = 0; i < count; i += 1) {
    const ox = (i === 0 ? -4 : 4) * (count > 1 ? 1 : 0);
    const cx = q.centerX + ox;
    const baseY = q.centerY - heightPx - 1;
    g.rect(cx - 1.8, baseY - 8, 3.6, 8);
    g.fill({ color: 0x615d59, alpha });
    g.circle(cx + 1, baseY - 10, 2.2);
    g.fill({ color: OVERLAY_COLORS.smokeGray, alpha: alpha * 0.55 });
  }
}

function drawRoofDetails(
  g: Graphics,
  q: FootprintQuad,
  b: ReadonlyBuildingRenderItem,
  style: { readonly heightPx: number; readonly roofRgb: number; readonly alpha: number },
): void {
  const { heightPx, roofRgb, alpha } = style;
  if (b.type === 'industrial') {
    drawIndustrialChimneys(g, q, heightPx, b.pollutionTier, alpha);
    return;
  }
  const roofCenterY = q.centerY - heightPx;
  if (b.visualStars >= 4) {
    g.moveTo(q.centerX, roofCenterY - 8);
    g.lineTo(q.centerX + 4, roofCenterY);
    g.lineTo(q.centerX, roofCenterY + 2);
    g.lineTo(q.centerX - 4, roofCenterY);
    g.closePath();
    g.fill({ color: OVERLAY_COLORS.selectGold, alpha });
  } else if (b.visualStars >= 3 || (b.density === 'low' && (b.styleSeed & 1) === 0)) {
    g.moveTo(q.centerX - 5, roofCenterY);
    g.lineTo(q.centerX, roofCenterY - 4);
    g.lineTo(q.centerX + 5, roofCenterY);
    g.closePath();
    g.fill({ color: adjustBrightness(roofRgb, 20), alpha });
  }
}

function drawFarmBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  alpha: number,
): void {
  const outer = computeBuildingFootprintQuad(terrain, b, 0.04);
  const fieldRgb = FARM_CATEGORY_RGB[b.category] ?? 0xb09848;
  traceQuad(g, outer);
  g.fill({ color: fieldRgb, alpha });
  g.stroke({ color: adjustBrightness(fieldRgb, -36), width: 1.2, alpha });

  // 等距平行田垄线条
  const stripes = Math.max(2, Math.min(8, b.depth * 2));
  const stripeRgb = adjustBrightness(fieldRgb, b.category === 'greenhouse' ? 18 : -22);
  for (let i = 1; i < stripes; i += 1) {
    const t = i / stripes;
    const x0 = outer.topX + (outer.leftX - outer.topX) * t;
    const y0 = outer.topY + (outer.leftY - outer.topY) * t;
    const x1 = outer.rightX + (outer.bottomX - outer.rightX) * t;
    const y1 = outer.rightY + (outer.bottomY - outer.rightY) * t;
    g.moveTo(x0, y0).lineTo(x1, y1);
    g.stroke({ color: stripeRgb, width: 1.1, alpha: alpha * 0.85 });
  }

  // 农田角落小农舍/谷仓
  const barnQuad = computeBuildingFootprintQuad(
    terrain,
    { anchorX: b.anchorX, anchorY: b.anchorY, width: 1, depth: 1 },
    0.26,
  );
  drawIsoPrism(
    g,
    barnQuad,
    b.category === 'greenhouse' ? 5 : 7,
    {
      wallLeftRgb: b.category === 'greenhouse' ? 0xd9eff7 : 0xebe0c9,
      wallRightRgb: b.category === 'greenhouse' ? 0xb5d9e8 : 0xd4c3a3,
      roofRgb: b.category === 'greenhouse' ? 0xf2fbff : 0xb85b3f,
    },
    alpha,
  );
}

function drawConstructingSite(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): void {
  const outer = computeBuildingFootprintQuad(terrain, b, 0.08);
  traceQuad(g, outer);
  g.fill({ color: OVERLAY_COLORS.scaffoldBase, alpha: 0.82 });
  g.stroke({ color: OVERLAY_COLORS.scaffoldStroke, width: 1.6 });
  // 工地斜纹提示
  g.moveTo(outer.topX, outer.topY).lineTo(outer.bottomX, outer.bottomY);
  g.moveTo(outer.leftX, outer.leftY).lineTo(outer.rightX, outer.rightY);
  g.stroke({ color: OVERLAY_COLORS.scaffoldStroke, width: 1.2, alpha: 0.75 });
}

/** 在精细分块 `Graphics` 上绘制单栋 2.5D 模块化低多边形建筑或农田。 */
export function drawDetailedBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  climate: Climate,
): void {
  if (b.status === 'constructing') {
    drawConstructingSite(g, terrain, b);
    return;
  }
  const alpha = b.status === 'vacating' ? 0.52 : b.status === 'rebuilding' ? 0.68 : 1;
  if (b.type === 'agricultural') {
    drawFarmBuilding(g, terrain, b, alpha);
    return;
  }

  const baseQuad = computeBuildingFootprintQuad(terrain, b, 0.06);
  const bodyQuad = computeBuildingFootprintQuad(terrain, b, 0.16);
  const colors = resolveBuildingColors(b, climate);
  const heightPx = resolveBuildingHeightPx(b);

  traceQuad(g, baseQuad);
  g.fill({ color: colors.baseRgb, alpha: alpha * 0.92 });
  drawIsoPrism(g, bodyQuad, heightPx, colors, alpha);
  drawWindowBands(g, bodyQuad, heightPx, b.visualStars, alpha);
  drawRoofDetails(g, bodyQuad, b, { heightPx, roofRgb: colors.roofRgb, alpha });
}

/** 绘制 D5 分区画刷实时虚影（坡格画淡、异类征收楼红框描边）。 */
export function drawZoneBrushPreviewOverlay(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  preview: ZoneBrushPreview,
  byId?: ReadonlyMap<number, ReadonlyBuildingRenderItem>,
): void {
  const zoneRgb = ZONE_BRUSH_RGB[preview.zone];
  for (const tile of preview.tiles) {
    const pt = tileCenterToWorld(terrain, tile.x, tile.y, 0);
    traceIsoDiamond(g, pt.x, pt.y, 0.94);
    const fillAlpha = tile.unbuildableSlope ? 0.16 : 0.42;
    g.fill({ color: zoneRgb, alpha: fillAlpha });
    g.stroke({ color: zoneRgb, width: tile.unbuildableSlope ? 1 : 1.4, alpha: fillAlpha + 0.3 });
    if (tile.unbuildableSlope) {
      g.moveTo(pt.x - 5, pt.y).lineTo(pt.x + 5, pt.y);
      g.stroke({ color: 0xffffff, width: 1, alpha: 0.45 });
    }
  }
  if (!snapshot || preview.expropriatedBuildingIds.length === 0) return;
  drawBuildingOutlineSet(g, terrain, snapshot, new Set(preview.expropriatedBuildingIds), {
    strokeColor: OVERLAY_COLORS.dangerRed,
    fillAlpha: 0.28,
    byId,
  });
}

function drawSingleBuildingOutline(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  style: { readonly strokeColor: number; readonly fillAlpha: number },
): void {
  const q = computeBuildingFootprintQuad(terrain, b, 0.02);
  traceQuad(g, q);
  g.fill({ color: style.strokeColor, alpha: style.fillAlpha });
  g.stroke({ color: style.strokeColor, width: 2.2 });
}

/** 绘制一组楼宇的彩色描边高亮（红色用于征收/拆除，金色用于选中）。 */
export function drawBuildingOutlineSet(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  buildingIds: ReadonlySet<number>,
  style: {
    readonly strokeColor: number;
    readonly fillAlpha: number;
    readonly byId?: ReadonlyMap<number, ReadonlyBuildingRenderItem>;
  },
): void {
  if (buildingIds.size === 0) return;
  if (style.byId) {
    for (const id of buildingIds) {
      const b = style.byId.get(id);
      if (b) drawSingleBuildingOutline(g, terrain, b, style);
    }
    return;
  }
  for (const b of snapshot.buildings) {
    if (!buildingIds.has(b.id)) continue;
    drawSingleBuildingOutline(g, terrain, b, style);
  }
}

/** 绘制推土机“分区 + 楼”拆除预览红框。 */
export function drawZoneDemolishPreviewOverlay(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  preview: ZoneOrBuildingDemolishPreview,
  byId?: ReadonlyMap<number, ReadonlyBuildingRenderItem>,
): void {
  for (const tile of preview.zoneTiles) {
    const pt = tileCenterToWorld(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE), 0);
    traceIsoDiamond(g, pt.x, pt.y, 0.95);
    g.fill({ color: OVERLAY_COLORS.dangerRed, alpha: 0.24 });
    drawDashedIsoDiamond(g, pt.x, pt.y, OVERLAY_COLORS.dangerRed, 0.96);
  }
  if (snapshot && preview.buildingIds.length > 0) {
    drawBuildingOutlineSet(g, terrain, snapshot, new Set(preview.buildingIds), {
      strokeColor: OVERLAY_COLORS.dangerRed,
      fillAlpha: 0.3,
      byId,
    });
  }
}

/** 绘制空分区轮廓高亮（E12）或一组格子的统一高亮框。 */
export function drawTileSetHighlight(
  g: Graphics,
  terrain: TerrainData,
  tiles: readonly number[],
  strokeColor: number,
  fillAlpha: number,
): void {
  for (const tile of tiles) {
    const pt = tileCenterToWorld(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE), 0);
    traceIsoDiamond(g, pt.x, pt.y, 0.96);
    g.fill({ color: strokeColor, alpha: fillAlpha });
    g.stroke({ color: strokeColor, width: 1.6, alpha: 0.9 });
  }
}

function drawSingleDynamicBuildingStatus(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  simNowMs: number,
  config: BalanceConfig,
): void {
  if (b.status === 'constructing' || b.status === 'rebuilding') {
    const durMs =
      b.status === 'constructing'
        ? config.time.constructionSec.buildingNewGrowth * 1_000
        : config.time.constructionSec.buildingRebuildByDensity[b.density] * 1_000;
    const elapsed = Math.max(0, simNowMs - b.statusSince);
    const progress = Math.min(1, elapsed / Math.max(1, durMs));
    const q = computeBuildingFootprintQuad(terrain, b, 0.04);
    drawProgressRing(g, q.centerX, q.centerY - 12, progress);
    return;
  }
  if (b.status === 'vacating' || b.status === 'demolishing') {
    const q = computeBuildingFootprintQuad(terrain, b, 0.02);
    traceQuad(g, q);
    g.fill({ color: OVERLAY_COLORS.dangerRed, alpha: 0.22 });
    g.stroke({ color: OVERLAY_COLORS.dangerRed, width: 2 });
  }
}

/** 绘制在建/重建楼宇进度环、搬空/拆除红框与 600 ms 升星闪光淡出（支持非活跃子集与可见分块裁剪）。 */
export function drawDynamicBuildingStatusOverlay(
  g: Graphics,
  terrain: TerrainData,
  snapshot: ReadonlyRoadRenderSnapshot,
  config: BalanceConfig,
  options?: {
    readonly buildings?: readonly ReadonlyBuildingRenderItem[];
    readonly visibilityMask?: Uint8Array;
  },
): void {
  const targets = options?.buildings ?? snapshot.buildings;
  const visMask = options?.visibilityMask;
  for (const b of targets) {
    if (visMask && visMask[chunkIndexOfBuilding(b)] !== 1) continue;
    drawSingleDynamicBuildingStatus(g, terrain, b, snapshot.simNowMs, config);
  }
  drawStarFlashes(g, terrain, snapshot.starUpgradeFlashes);
}

function drawStarFlashes(
  g: Graphics,
  terrain: TerrainData,
  flashes: readonly CompletionFlashItem[],
): void {
  for (const flash of flashes) {
    if (flash.intensity <= 0) continue;
    const alpha = Math.min(0.85, flash.intensity * 0.85);
    for (const tile of flash.tiles) {
      const pt = tileCenterToWorld(terrain, tile % MAP_SIZE, Math.floor(tile / MAP_SIZE), 0);
      traceIsoDiamond(g, pt.x, pt.y, 0.98);
      g.fill({ color: OVERLAY_COLORS.flashGold, alpha });
      g.stroke({ color: OVERLAY_COLORS.selectGold, width: 1.6, alpha });
    }
  }
}

function resolveBakedBuildingRoofRgb(b: ReadonlyBuildingRenderItem): number {
  const seedIdx = Math.abs(b.styleSeed) & 3;
  if (b.type === 'commercial') return COMMERCIAL_ROOF_PALETTE[seedIdx] ?? 0x4c8cc9;
  if (b.type === 'industrial') return INDUSTRIAL_ROOF_PALETTE[seedIdx] ?? 0x8c877c;
  return RESIDENTIAL_ROOF_PALETTE[seedIdx] ?? 0xd47a57;
}

function packBakedBuildingValue(b: ReadonlyBuildingRenderItem): number {
  if (b.status === 'constructing') return -1;
  if (b.type === 'agricultural') {
    const rgb = FARM_CATEGORY_RGB[b.category] ?? 0xb09848;
    return (1 << 24) | (rgb & 0xff_ffff);
  }
  const liftPx = b.density === 'high' ? 4 : b.density === 'medium' ? 2 : 1;
  return ((liftPx & 0x7f) << 24) | (resolveBakedBuildingRoofRgb(b) & 0xff_ffff);
}

const BAKED_BUILDING_TILE_COUNT = MAP_SIZE * MAP_SIZE;

/** 将矩形占地写入预画图集颜色查找表（供楼宇与设施共用）。 */
export function fillBakedRectFootprint(
  byTile: Int32Array,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  packed: number,
): void {
  for (let dy = 0; dy < rect.depth; dy += 1) {
    const row = (rect.anchorY + dy) * MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx += 1) {
      const idx = row + rect.anchorX + dx;
      if (idx >= 0 && idx < BAKED_BUILDING_TILE_COUNT) {
        byTile[idx] = packed;
      }
    }
  }
}

/** 构造预画分块图集 O(1) 稳定楼宇 2.5D 轮廓查找回调（定长 Int32Array，支持外部复用零分配）。 */
export function buildBakedBuildingColorLookup(
  snapshot: ReadonlyRoadRenderSnapshot | null,
  reusableTable?: Int32Array,
): (tileIndex: number) => number {
  if (!snapshot || snapshot.buildings.length === 0) {
    return () => -1;
  }
  const byTile =
    reusableTable?.length === BAKED_BUILDING_TILE_COUNT
      ? reusableTable
      : new Int32Array(BAKED_BUILDING_TILE_COUNT);
  byTile.fill(-1);
  for (const b of snapshot.buildings) {
    const packed = packBakedBuildingValue(b);
    if (packed >= 0) fillBakedRectFootprint(byTile, b, packed);
  }
  return (tileIndex) => byTile[tileIndex] ?? -1;
}
