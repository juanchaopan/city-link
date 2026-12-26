import type { PolicyTier, TaxRateByClass } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { EconomyOverlayData } from '../game/economy-controller';
import { computeBuildingFootprintQuad } from './building-draw';
import { MAP_SIZE } from './map-camera';
import { traceIsoDiamond } from './road-draw-built';
import { tileCenterToWorld } from './road-projection';

/** 调税地图反馈上浮淡出时长（毫秒）。 */
export const TAX_FEEDBACK_DURATION_MS = 900;

const GOLD_TIER_LOW = 0xffe8a3;
const GOLD_TIER_MID = 0xf4b942;
const GOLD_TIER_HIGH = 0xd97706;
const GOLD_STROKE = 0x92400e;
const FEEDBACK_UP_COLOR = 0x3fa75a;
const FEEDBACK_DOWN_COLOR = 0xd2473a;
const FEEDBACK_NEUTRAL_COLOR = 0xe9c46a;
const FEEDBACK_STROKE_COLOR = 0x2a1d0c;
const FEEDBACK_BASE_LIFT_PX = 12;
const FEEDBACK_TRAVEL_PX = 18;
const MAX_FEEDBACK_BUILDINGS = 48;

export interface EconomyOverlayStats {
  readonly activeCategory: EconomyOverlayData['category'] | null;
  readonly highlightedBuildingCount: number;
  readonly highlightedObjectCount: number;
  readonly activeTaxFeedbackCount: number;
}

interface ActiveTaxFeedback {
  readonly classes: ReadonlySet<keyof TaxRateByClass>;
  readonly tier: PolicyTier;
  elapsedMs: number;
}

function resolveGoldFill(intensityBps: number): number {
  if (intensityBps >= 6_600) return GOLD_TIER_HIGH;
  if (intensityBps >= 3_300) return GOLD_TIER_MID;
  return GOLD_TIER_LOW;
}

function resolveGoldAlpha(intensityBps: number): number {
  if (intensityBps >= 6_600) return 0.78;
  if (intensityBps >= 3_300) return 0.64;
  return 0.5;
}

function drawTaxFeedbackGlyph(g: Graphics, cx: number, cy: number, tier: PolicyTier): void {
  const r = 7;
  const fill =
    tier === 'low'
      ? FEEDBACK_UP_COLOR
      : tier === 'high'
        ? FEEDBACK_DOWN_COLOR
        : FEEDBACK_NEUTRAL_COLOR;
  g.circle(cx, cy, r).fill({ color: fill }).stroke({ color: FEEDBACK_STROKE_COLOR, width: 1.2 });

  if (tier === 'low') {
    g.poly([cx, cy - 4, cx + 4, cy + 2.5, cx - 4, cy + 2.5]).fill({ color: 0xffffff });
  } else if (tier === 'high') {
    g.poly([cx, cy + 4, cx + 4, cy - 2.5, cx - 4, cy - 2.5]).fill({ color: 0xffffff });
  } else {
    g.roundRect(cx - 3.5, cy - 1.2, 7, 2.4, 1).fill({ color: 0x2a1d0c });
  }
}

/**
 * C2 / C2a / C2b 经济地图着色层与调税楼顶小图标反馈层：
 * - 单 Graphics 批量绘制金色三档着色，零逐格 Sprite；
 * - 只读 `game` 经济着色数据与模拟快照，绝不修改 `game` 状态。
 */
export class EconomyOverlay {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly highlightGraphics = new Graphics();
  private readonly feedbackGraphics = new Graphics();
  private overlayData: EconomyOverlayData | null = null;
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private feedback: ActiveTaxFeedback | null = null;
  private frozenTimeMs: number | null = null;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.view.label = 'city-economy-overlay';
    this.highlightGraphics.label = 'city-economy-highlight';
    this.feedbackGraphics.label = 'city-economy-tax-feedback';
    this.view.addChild(this.highlightGraphics, this.feedbackGraphics);
  }

  setOverlayData(data: EconomyOverlayData | null): void {
    if (this.destroyed || this.overlayData === data) return;
    this.overlayData = data;
    this.redrawHighlight();
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed || this.snapshot === snapshot) return;
    this.snapshot = snapshot;
    if (this.feedback) {
      this.redrawFeedbackGlyphs();
      this.applyFeedbackTransform();
    }
  }

  setFrozenTimeMs(timeMs: number | null): void {
    if (this.destroyed) return;
    this.frozenTimeMs = timeMs;
    if (timeMs !== null && this.feedback) {
      this.clearFeedback();
    }
  }

  /** 在对应分区楼顶触发 900 ms 简短箭头/圆标上浮反馈（静态定格模式关闭动画）。 */
  triggerTaxFeedback(affectedClasses: readonly (keyof TaxRateByClass)[], tier: PolicyTier): void {
    if (this.destroyed || this.frozenTimeMs !== null || affectedClasses.length === 0) return;
    this.feedback = {
      classes: new Set(affectedClasses),
      tier,
      elapsedMs: 0,
    };
    this.redrawFeedbackGlyphs();
    this.applyFeedbackTransform();
  }

  tick(deltaMs: number): void {
    if (this.destroyed || this.frozenTimeMs !== null || !this.feedback || deltaMs <= 0) return;
    this.feedback.elapsedMs += deltaMs;
    if (this.feedback.elapsedMs >= TAX_FEEDBACK_DURATION_MS) {
      this.clearFeedback();
      return;
    }
    this.applyFeedbackTransform();
  }

  private redrawHighlight(): void {
    this.highlightGraphics.clear();
    const data = this.overlayData;
    if (!data) return;

    if (data.kind === 'income_tax') {
      for (const item of data.buildings) {
        const q = computeBuildingFootprintQuad(this.terrain, item);
        this.highlightGraphics
          .poly([q.topX, q.topY, q.rightX, q.rightY, q.bottomX, q.bottomY, q.leftX, q.leftY])
          .fill({
            color: resolveGoldFill(item.intensityBps),
            alpha: resolveGoldAlpha(item.intensityBps),
          })
          .stroke({ color: GOLD_STROKE, width: 1.4, alpha: 0.85 });
      }
      return;
    }

    for (const obj of data.objects) {
      const fill = resolveGoldFill(obj.intensityBps);
      const alpha = resolveGoldAlpha(obj.intensityBps);
      for (const tileIdx of obj.tiles) {
        const tx = tileIdx % MAP_SIZE;
        const ty = Math.floor(tileIdx / MAP_SIZE);
        const center = tileCenterToWorld(this.terrain, tx, ty);
        traceIsoDiamond(this.highlightGraphics, center.x, center.y, 0.92);
        this.highlightGraphics
          .fill({ color: fill, alpha })
          .stroke({ color: GOLD_STROKE, width: 0.9, alpha: 0.65 });
      }
    }
  }

  private clearFeedback(): void {
    this.feedback = null;
    this.feedbackGraphics.clear();
    this.feedbackGraphics.y = 0;
    this.feedbackGraphics.alpha = 1;
  }

  private applyFeedbackTransform(): void {
    const fb = this.feedback;
    if (!fb) return;
    const progress = Math.max(0, Math.min(1, fb.elapsedMs / TAX_FEEDBACK_DURATION_MS));
    this.feedbackGraphics.y = -progress * FEEDBACK_TRAVEL_PX;
    this.feedbackGraphics.alpha = 1 - progress * 0.85;
  }

  private redrawFeedbackGlyphs(): void {
    this.feedbackGraphics.clear();
    const fb = this.feedback;
    const snap = this.snapshot;
    if (!fb || !snap) return;

    let drawn = 0;
    for (const b of snap.buildings) {
      if (b.status !== 'active' || !fb.classes.has(b.type)) continue;
      const center = tileCenterToWorld(
        this.terrain,
        b.anchorX + b.width / 2,
        b.anchorY + b.depth / 2,
      );
      drawTaxFeedbackGlyph(
        this.feedbackGraphics,
        center.x,
        center.y - FEEDBACK_BASE_LIFT_PX,
        fb.tier,
      );
      drawn += 1;
      if (drawn >= MAX_FEEDBACK_BUILDINGS) break;
    }
  }

  getStats(): EconomyOverlayStats {
    const data = this.overlayData;
    return {
      activeCategory: data?.category ?? null,
      highlightedBuildingCount: data?.buildings.length ?? 0,
      highlightedObjectCount: data?.objects.length ?? 0,
      activeTaxFeedbackCount: this.feedback ? this.feedback.classes.size : 0,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.overlayData = null;
    this.snapshot = null;
    this.feedback = null;
    this.view.destroy({ children: true });
  }
}
