import { isMallCategory } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type {
  ReadonlyBuildingRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { chunkIndexOfBuilding, computeBuildingFootprintQuad } from './building-draw';
import type { ChunkCoord } from './chunk-atlas';
import { TOTAL_CHUNKS } from './map-camera';
import { adjustBrightness } from './terrain-raster';

/** F4 人口和岗位视图五分项与关闭态。 */
export type PopulationViewMode =
  'off' | 'population' | 'jobs' | 'education' | 'unemployed' | 'mall';

/** F4b 缺失商场住宅橙色呼吸闪周期（毫秒）。 */
export const MALL_BLINK_PERIOD_MS = 1_200;

/** F4a 学历四色着色色板（没上学=灰、小学=浅绿、中学=青绿、大学=深蓝）。 */
export const EDUCATION_TIER_COLORS: readonly [number, number, number, number] = [
  0x9aa5b1, // 0: 没上学
  0x8bc34a, // 1: 小学
  0x26a69a, // 2: 中学
  0x1e5aa8, // 3: 大学
];

const MALL_STAR_COLORS: readonly [number, number, number, number] = [
  0xc9a0dc, // 1★
  0x9b5de5, // 2★
  0x7209b7, // 3★
  0x4a0e78, // 4★
];

const OVERLAY_PALETTE = {
  populationBar: 0xf28c28,
  jobsBarEmpty: 0x6ec6ff,
  jobsBarFilled: 0x2563eb,
  unemployedFill: 0xe85d22,
  unemployedBorder: 0xffc857,
  briefcaseBg: 0x2b2d42,
  mallCoveredRes: 0x2ec4b6,
  mallMissingRes: 0xf97316,
  capsuleBg: 0x13303d,
  starGold: 0xffd147,
} as const;

/** F4 人口和岗位覆盖层统计（供视觉调试与单元测试验证）。 */
export interface PopulationOverlayStats {
  readonly mode: PopulationViewMode;
  readonly renderedBuildingCount: number;
  readonly blinkAlpha: number;
  readonly frozenTimeMs: number | null;
}

function resolveDominantEduTier(residentsByEdu: readonly [number, number, number, number]): number {
  let bestTier = 0;
  let bestCount = residentsByEdu[0];
  for (let i = 1; i < 4; i += 1) {
    const count = residentsByEdu[i] ?? 0;
    if (count > bestCount) {
      bestCount = count;
      bestTier = i;
    }
  }
  return bestTier;
}

function computeBarHeightPx(value: number, maxRef: number): number {
  if (value <= 0) return 0;
  const ratio = Math.min(1, value / maxRef);
  return Math.max(6, Math.round(6 + Math.sqrt(ratio) * 40));
}

function computeBlinkAlpha(timeMs: number): number {
  const phase = ((timeMs % MALL_BLINK_PERIOD_MS) + MALL_BLINK_PERIOD_MS) % MALL_BLINK_PERIOD_MS;
  const half = MALL_BLINK_PERIOD_MS / 2;
  const tri = phase <= half ? phase / half : (MALL_BLINK_PERIOD_MS - phase) / half;
  return 0.25 + tri * 0.6;
}

function drawBarColumn(
  g: Graphics,
  bar: {
    readonly cx: number;
    readonly cy: number;
    readonly heightPx: number;
    readonly color: number;
    readonly filledHeightPx?: number;
  },
): void {
  const { cx, cy, heightPx, color } = bar;
  const filledHeightPx = bar.filledHeightPx ?? 0;
  const halfW = 3.5;
  const topY = cy - heightPx;
  g.rect(cx - halfW, topY, halfW * 2, heightPx);
  g.fill({ color, alpha: 0.92 });
  if (filledHeightPx > 0) {
    const clamped = Math.min(heightPx, filledHeightPx);
    g.rect(cx - halfW, cy - clamped, halfW * 2, clamped);
    g.fill({ color: OVERLAY_PALETTE.jobsBarFilled, alpha: 0.96 });
  }
  g.rect(cx - halfW, topY, halfW * 2, 2.5);
  g.fill({ color: adjustBrightness(color, 36), alpha: 1 });
  g.rect(cx - halfW, topY, halfW * 2, heightPx);
  g.stroke({ color: adjustBrightness(color, -45), width: 1 });
}

function traceFootprintPath(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): { centerX: number; centerY: number } {
  const q = computeBuildingFootprintQuad(terrain, b, 0.04);
  g.moveTo(q.topX, q.topY);
  g.lineTo(q.rightX, q.rightY);
  g.lineTo(q.bottomX, q.bottomY);
  g.lineTo(q.leftX, q.leftY);
  g.closePath();
  return { centerX: q.centerX, centerY: q.centerY };
}

function drawFootprintFill(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  style: { readonly fillColor: number; readonly alpha: number; readonly strokeColor?: number },
): { centerX: number; centerY: number } {
  const center = traceFootprintPath(g, terrain, b);
  g.fill({ color: style.fillColor, alpha: style.alpha });
  if (style.strokeColor !== undefined) {
    g.stroke({ color: style.strokeColor, width: 1.8, alpha: Math.min(1, style.alpha + 0.25) });
  }
  return center;
}

function drawEmptyBriefcaseBadge(g: Graphics, cx: number, cy: number): void {
  const y = cy - 18;
  g.roundRect(cx - 6, y - 4, 12, 8.5, 2);
  g.fill({ color: OVERLAY_PALETTE.briefcaseBg, alpha: 0.94 });
  g.stroke({ color: OVERLAY_PALETTE.unemployedBorder, width: 1.4 });
  g.moveTo(cx - 2.5, y - 4)
    .lineTo(cx - 2.5, y - 6.2)
    .lineTo(cx + 2.5, y - 6.2)
    .lineTo(cx + 2.5, y - 4);
  g.stroke({ color: OVERLAY_PALETTE.unemployedBorder, width: 1.2 });
}

function drawMallStarCapsule(g: Graphics, cx: number, cy: number, stars: number): void {
  const clamped = Math.max(1, Math.min(4, Math.round(stars)));
  const w = clamped * 5 + 6;
  const h = 10;
  const y = cy - 22;
  g.roundRect(cx - w / 2, y - h / 2, w, h, h / 2);
  g.fill({ color: OVERLAY_PALETTE.capsuleBg, alpha: 0.94 });
  g.stroke({ color: OVERLAY_PALETTE.starGold, width: 1.2 });
  const startX = cx - ((clamped - 1) * 5) / 2;
  for (let i = 0; i < clamped; i += 1) {
    g.circle(startX + i * 5, y, 1.8);
    g.fill({ color: OVERLAY_PALETTE.starGold });
  }
}

function drawPopulationBarBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): boolean {
  if (b.type !== 'residential' || b.totalResidents <= 0) return false;
  const q = computeBuildingFootprintQuad(terrain, b, 0.08);
  drawBarColumn(g, {
    cx: q.centerX,
    cy: q.centerY,
    heightPx: computeBarHeightPx(b.totalResidents, 160),
    color: OVERLAY_PALETTE.populationBar,
  });
  return true;
}

function drawJobsBarBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): boolean {
  if (b.type === 'residential' || b.totalJobs <= 0) return false;
  const q = computeBuildingFootprintQuad(terrain, b, 0.08);
  const heightPx = computeBarHeightPx(b.totalJobs, 160);
  drawBarColumn(g, {
    cx: q.centerX,
    cy: q.centerY,
    heightPx,
    color: OVERLAY_PALETTE.jobsBarEmpty,
    filledHeightPx: Math.round((heightPx * b.filledJobs) / b.totalJobs),
  });
  return true;
}

function drawEducationBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): boolean {
  if (b.type !== 'residential') return false;
  const color = EDUCATION_TIER_COLORS[resolveDominantEduTier(b.residentsByEdu)] ?? 0x9aa5b1;
  drawFootprintFill(g, terrain, b, {
    fillColor: color,
    alpha: 0.72,
    strokeColor: adjustBrightness(color, -35),
  });
  return true;
}

function drawUnemployedBuilding(
  g: Graphics,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): boolean {
  if (b.type !== 'residential' || b.unemployedResidents <= 0) return false;
  const center = drawFootprintFill(g, terrain, b, {
    fillColor: OVERLAY_PALETTE.unemployedFill,
    alpha: 0.66,
    strokeColor: OVERLAY_PALETTE.unemployedBorder,
  });
  drawEmptyBriefcaseBadge(g, center.centerX, center.centerY);
  return true;
}

interface MallDrawTargets {
  readonly staticGraphics: Graphics;
  readonly flashGraphics: Graphics;
  readonly flashStrokeGraphics: Graphics;
  hasFlash: boolean;
}

function drawBuildingInPopulationMode(
  targets: MallDrawTargets,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
  mode: Exclude<PopulationViewMode, 'off'>,
): boolean {
  if (mode === 'population') return drawPopulationBarBuilding(targets.staticGraphics, terrain, b);
  if (mode === 'jobs') return drawJobsBarBuilding(targets.staticGraphics, terrain, b);
  if (mode === 'education') return drawEducationBuilding(targets.staticGraphics, terrain, b);
  if (mode === 'unemployed') return drawUnemployedBuilding(targets.staticGraphics, terrain, b);
  return drawMallModeBuilding(targets, terrain, b);
}

function drawMallModeBuilding(
  targets: MallDrawTargets,
  terrain: TerrainData,
  b: ReadonlyBuildingRenderItem,
): boolean {
  if (b.type === 'commercial' && isMallCategory(b.category)) {
    const idx = Math.max(0, Math.min(3, b.stars - 1));
    const fillColor = MALL_STAR_COLORS[idx] ?? MALL_STAR_COLORS[0];
    const center = drawFootprintFill(targets.staticGraphics, terrain, b, {
      fillColor,
      alpha: 0.8,
      strokeColor: OVERLAY_PALETTE.starGold,
    });
    drawMallStarCapsule(targets.staticGraphics, center.centerX, center.centerY, b.stars);
    return true;
  }
  if (b.type === 'residential') {
    if (b.hasNearbyMall) {
      drawFootprintFill(targets.staticGraphics, terrain, b, {
        fillColor: OVERLAY_PALETTE.mallCoveredRes,
        alpha: 0.68,
        strokeColor: 0x168077,
      });
    } else {
      traceFootprintPath(targets.flashGraphics, terrain, b);
      targets.flashGraphics.fill({ color: OVERLAY_PALETTE.mallMissingRes, alpha: 1 });
      traceFootprintPath(targets.flashStrokeGraphics, terrain, b);
      targets.flashStrokeGraphics.stroke({
        color: OVERLAY_PALETTE.unemployedBorder,
        width: 1.8,
        alpha: 1,
      });
      targets.hasFlash = true;
    }
    return true;
  }
  return false;
}

/**
 * F4 人口和岗位视图覆盖层（支持 `off | population | jobs | education | unemployed | mall`）。
 *
 * 严格按可见分块裁剪并批量绘制于共享 `Graphics`（零逐楼 Sprite）；F4b 缺商场住宅拆出独立闪烁层，
 * `tick()` 仅 O(1) 调整透明度而不清屏重绘，支持固定时钟冻结以配合 F4b 视觉快照测试。
 */
export class PopulationOverlay {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly graphics = new Graphics();
  private readonly flashGraphics = new Graphics();
  private readonly flashStrokeGraphics = new Graphics();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private readonly nextVisibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private mode: PopulationViewMode = 'off';
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private hasVisibleChunks = false;
  private hasFlashContent = false;
  private elapsedMs = 0;
  private frozenTimeMs: number | null = null;
  private renderedBuildingCount = 0;
  private dirty = false;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.view.label = 'city-population-overlay';
    this.view.visible = false;
    this.graphics.label = 'city-population-overlay-graphics';
    this.flashGraphics.label = 'city-population-overlay-flash-fill';
    this.flashStrokeGraphics.label = 'city-population-overlay-flash-stroke';
    this.view.addChild(this.graphics, this.flashGraphics, this.flashStrokeGraphics);
  }

  getMode(): PopulationViewMode {
    return this.mode;
  }

  /** 切换 F4 人口和岗位视图分项模式。 */
  setMode(mode: PopulationViewMode): void {
    if (this.destroyed || this.mode === mode) return;
    this.mode = mode;
    this.view.visible = mode !== 'off';
    this.dirty = true;
    this.redrawIfNeeded();
  }

  /** 设置只读模拟快照。 */
  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.snapshot = snapshot;
    if (this.mode !== 'off') {
      this.dirty = true;
      this.redrawIfNeeded();
    }
  }

  /** 固定呼吸闪烁时钟（传入 `null` 恢复实时动画；例如冻结在 `600 ms` 捕获 F4b 峰值帧）。 */
  setFrozenTimeMs(timeMs: number | null): void {
    if (this.destroyed) return;
    this.frozenTimeMs = timeMs;
    if (this.mode === 'mall') {
      this.applyMallBlinkAlpha();
    }
  }

  /** 更新可见分块集合；仅在分块掩码有增减或首次初始化时重绘视野内覆盖层。 */
  update(visibleChunks: readonly ChunkCoord[]): void {
    if (this.destroyed) return;
    const isFirstInit = !this.hasVisibleChunks;
    this.nextVisibilityMask.fill(0);
    for (const chunk of visibleChunks) {
      this.nextVisibilityMask[chunk.index] = 1;
    }
    let changed = isFirstInit;
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      const nextVal = this.nextVisibilityMask[i] ?? 0;
      if (this.visibilityMask[i] !== nextVal) {
        this.visibilityMask[i] = nextVal;
        changed = true;
      }
    }
    this.hasVisibleChunks = true;
    if (!changed || this.mode === 'off') return;
    this.dirty = true;
    this.redrawIfNeeded();
  }

  /** 帧步进：仅在 F4b 商场模式且未冻结时钟时 O(1) 调整呼吸透明度，不触发几何体重绘。 */
  tick(deltaMs: number): void {
    if (this.destroyed || this.mode !== 'mall' || this.frozenTimeMs !== null) return;
    if (deltaMs <= 0) return;
    this.elapsedMs = (this.elapsedMs + deltaMs) % MALL_BLINK_PERIOD_MS;
    this.applyMallBlinkAlpha();
  }

  private applyMallBlinkAlpha(): void {
    const effectiveTime = this.frozenTimeMs ?? this.elapsedMs;
    const blinkAlpha = computeBlinkAlpha(effectiveTime);
    this.flashGraphics.alpha = blinkAlpha;
    this.flashStrokeGraphics.alpha = Math.min(1, blinkAlpha + 0.25);
  }

  private clearFlashLayersIfNeeded(): void {
    if (!this.hasFlashContent) return;
    this.flashGraphics.clear();
    this.flashStrokeGraphics.clear();
    this.hasFlashContent = false;
  }

  private redrawIfNeeded(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.graphics.clear();
    this.clearFlashLayersIfNeeded();
    this.renderedBuildingCount = 0;

    if (this.mode === 'off' || !this.snapshot || this.snapshot.buildings.length === 0) {
      return;
    }
    const targets: MallDrawTargets = {
      staticGraphics: this.graphics,
      flashGraphics: this.flashGraphics,
      flashStrokeGraphics: this.flashStrokeGraphics,
      hasFlash: false,
    };
    let count = 0;
    for (const b of this.snapshot.buildings) {
      if (this.hasVisibleChunks && this.visibilityMask[chunkIndexOfBuilding(b)] !== 1) {
        continue;
      }
      if (drawBuildingInPopulationMode(targets, this.terrain, b, this.mode)) {
        count += 1;
      }
    }
    this.hasFlashContent = targets.hasFlash;
    if (this.mode === 'mall') {
      this.applyMallBlinkAlpha();
    }
    this.renderedBuildingCount = count;
  }

  getStats(): PopulationOverlayStats {
    const effectiveTime = this.frozenTimeMs ?? this.elapsedMs;
    return {
      mode: this.mode,
      renderedBuildingCount: this.renderedBuildingCount,
      blinkAlpha: computeBlinkAlpha(effectiveTime),
      frozenTimeMs: this.frozenTimeMs,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.graphics.destroy();
    this.flashGraphics.destroy();
    this.flashStrokeGraphics.destroy();
    this.view.destroy({ children: true });
  }
}
