/**
 * F7 货运视图流动箭头覆盖层与 E10 枢纽货流高亮层。
 *
 * - 只读消费 `game/trade-controller` 产出的 `FreightViewModel` 与 E10 枢纽高亮数据，绝不修改 `game` 状态；
 * - 世界层仅使用复用 `Graphics`（静态货流底线、2,000 ms 循环流动脉冲箭头、E10 枢纽高亮线），零逐格 Sprite；
 * - 屏幕层承载出口图标与去向简签（`→ 目的地`）及有过路费的接口/枢纽“过路 +¥N/天”小签，镜头移动只更新坐标；
 * - 暴露 `setAnimationPhase(phase01)` 支持测试与效果页定格在 `0.5` 稳态帧。
 */

import type { RegionResultTransitMode } from '@city-link/protocol';
import type { TransportHubKey } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics, Text } from 'pixi.js';
import type {
  FreightExitIconKind,
  FreightFlowLineItem,
  FreightIntensityTier,
  FreightTollBadgeItem,
  FreightViewModel,
} from '../game/trade-controller';
import { computeBuildingFootprintQuad } from './building-draw';
import type { MapCamera, WorldPoint } from './map-camera';
import { tileCenterToWorld } from './road-projection';

/** F7 货运流动箭头默认循环周期（毫秒）。 */
export const FREIGHT_ARROW_PERIOD_MS = 2_000;

/** 视觉回归测试与定格态默认稳态相位（50%）。 */
export const FREIGHT_DEFAULT_FROZEN_PHASE = 0.5;

const RENDER_FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
const OFFSCREEN_MARGIN = 120;
const BADGE_VIEWPORT_PAD = 8;
const MIN_ZOOM_FOR_SCALE = 0.08;
const MAX_OVERVIEW_LINE_SCALE = 9.5;

/** 4 种货运方式标准配色：公路橙、铁路紫青、水运蓝、航空金。 */
export const FREIGHT_MODE_COLORS: Readonly<Record<RegionResultTransitMode, number>> = {
  highway: 0xf08c2e,
  rail: 0x5e60ce,
  waterway: 0x2f8be6,
  air: 0xf4b942,
};

const TIER_LINE_WIDTHS: Readonly<Record<FreightIntensityTier, number>> = {
  1: 3.2,
  2: 5.5,
  3: 8.4,
};

const TIER_ARROW_SIZE: Readonly<Record<FreightIntensityTier, number>> = {
  1: 6.5,
  2: 8.5,
  3: 11,
};

const BADGE_PALETTE = {
  navyDark: 0x102731,
  gold: 0xe9c46a,
  goldBright: 0xffe885,
  ink: 0x2a1d0c,
  white: 0xffffff,
  cyan: 0x38bdf8,
} as const;

/** E10 选中交通枢纽时的货流高亮入参。 */
export interface HubFlowHighlightInput {
  readonly facilityId: number;
  readonly hubKey: TransportHubKey;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly flows: readonly FreightFlowLineItem[];
}

/** F7 货运覆盖层只读统计（供单元测试与性能校验）。 */
export interface FreightOverlayStats {
  readonly active: boolean;
  readonly subMode: FreightViewModel['subMode'] | null;
  readonly flowCount: number;
  readonly exitTagCount: number;
  readonly tollBadgeCount: number;
  readonly animationPhase: number;
  readonly frozenPhase: number | null;
  readonly hubHighlightFacilityId: number | null;
  readonly hubHighlightFlowCount: number;
}

interface ScreenAnchoredBadge {
  readonly view: Container;
  readonly worldPos: WorldPoint;
  readonly offsetY: number;
}

interface CachedCurve {
  readonly p0: WorldPoint;
  readonly ctrl: WorldPoint;
  readonly p1: WorldPoint;
  readonly color: number;
  readonly width: number;
  readonly arrowSize: number;
  readonly mode: RegionResultTransitMode;
}

function createBadgeText(text: string, fill: number, fontSize = 11): Text {
  return new Text({
    text,
    style: {
      fontFamily: RENDER_FONT,
      fontSize,
      fontWeight: 'bold',
      fill,
      padding: 2,
    },
  });
}

/** 绘制货运出口小图标（高速、铁路、内河码头、国内/国际机场、国际港），供 F7 与 C2b 共用。 */
export function drawFreightExitMiniIcon(
  g: Graphics,
  kind: FreightExitIconKind,
  cx: number,
  cy: number,
): void {
  if (kind === 'highway') {
    g.poly([cx - 5, cy + 5, cx - 2, cy - 5, cx + 2, cy - 5, cx + 5, cy + 5]).fill(0xf08c2e);
    g.moveTo(cx, cy - 3.5)
      .lineTo(cx, cy + 3.5)
      .stroke({ color: BADGE_PALETTE.white, width: 1.2 });
    return;
  }
  if (kind === 'rail') {
    g.roundRect(cx - 4.5, cy - 5.5, 9, 9.5, 2).fill(0x818cf8);
    g.rect(cx - 2.8, cy - 3.8, 5.6, 3.2).fill(BADGE_PALETTE.goldBright);
    g.moveTo(cx - 4, cy + 5.5)
      .lineTo(cx + 4, cy + 5.5)
      .stroke({ color: BADGE_PALETTE.white, width: 1.3 });
    return;
  }
  if (kind === 'river_port' || kind === 'international_port') {
    g.poly([cx - 6, cy + 1, cx + 6, cy + 1, cx + 4, cy + 5, cx - 4, cy + 5]).fill(0x38bdf8);
    g.poly([cx, cy - 5.5, cx + 4.5, cy + 0.5, cx, cy + 0.5]).fill(BADGE_PALETTE.white);
    if (kind === 'international_port') {
      g.rect(cx - 4.5, cy - 2, 4, 3).fill(0xf08c2e);
    }
    return;
  }
  // 国内机场 / 国际机场
  g.poly([
    cx,
    cy - 5.5,
    cx + 1.6,
    cy - 1,
    cx + 6,
    cy + 1,
    cx + 1.6,
    cy + 2,
    cx + 1,
    cy + 5.5,
    cx,
    cy + 4,
    cx - 1,
    cy + 5.5,
    cx - 1.6,
    cy + 2,
    cx - 6,
    cy + 1,
    cx - 1.6,
    cy - 1,
  ]).fill(kind === 'international_airport' ? BADGE_PALETTE.goldBright : BADGE_PALETTE.white);
}

function createExitDestinationTag(flow: FreightFlowLineItem): Container {
  const tag = new Container();
  tag.label = `freight-exit-tag-${flow.toPortKey}`;
  const label = createBadgeText(`→ ${flow.destinationLabel}`, BADGE_PALETTE.white, 11);
  const h = 22;
  const w = Math.max(66, Math.ceil(label.width) + 30);
  const g = new Graphics()
    .roundRect(-w / 2, -h / 2, w, h, h / 2)
    .fill({ color: BADGE_PALETTE.navyDark, alpha: 0.94 })
    .stroke({ color: FREIGHT_MODE_COLORS[flow.mode], width: 1.6 });
  drawFreightExitMiniIcon(g, flow.exitIconKind, -w / 2 + 12, 0);
  label.anchor.set(0, 0.5);
  label.position.set(-w / 2 + 23, 0);
  tag.addChild(g, label);
  return tag;
}

/** 构造深底金边“过路 +¥N/天”标准小签（F7 货运视图与 C2b 过路费视图共用样式）。 */
export function createDailyTollBadgeNode(badgeText: string, labelName: string): Container {
  const pill = new Container();
  pill.label = labelName;
  const amountText = badgeText.startsWith('过路 ') ? badgeText.slice(3) : badgeText;
  const tagTxt = createBadgeText('过路', BADGE_PALETTE.ink, 10);
  const valTxt = createBadgeText(amountText, BADGE_PALETTE.goldBright, 11);
  const tagW = Math.ceil(tagTxt.width) + 10;
  const h = 22;
  const w = tagW + Math.ceil(valTxt.width) + 16;
  const left = -w / 2;

  const g = new Graphics()
    .roundRect(left, -h / 2, w, h, h / 2)
    .fill({ color: BADGE_PALETTE.navyDark, alpha: 0.95 })
    .stroke({ color: BADGE_PALETTE.gold, width: 1.6 })
    .roundRect(left + 3, -h / 2 + 3, tagW, h - 6, (h - 6) / 2)
    .fill(BADGE_PALETTE.goldBright);

  tagTxt.anchor.set(0.5, 0.5);
  tagTxt.position.set(left + 3 + tagW / 2, 0);
  valTxt.anchor.set(0, 0.5);
  valTxt.position.set(left + 3 + tagW + 5, 0);
  pill.addChild(g, tagTxt, valTxt);
  return pill;
}

function buildCurveForFlow(terrain: TerrainData, flow: FreightFlowLineItem): CachedCurve {
  const p0 = tileCenterToWorld(terrain, flow.fromX, flow.fromY);
  const p1 = tileCenterToWorld(terrain, flow.toX, flow.toY);
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dist = Math.hypot(dx, dy);
  const lift =
    flow.mode === 'air'
      ? Math.max(42, dist * 0.28)
      : flow.mode === 'waterway'
        ? 0
        : Math.min(24, dist * 0.12);
  const ctrl: WorldPoint = {
    x: (p0.x + p1.x) / 2,
    y: (p0.y + p1.y) / 2 - lift,
  };
  return {
    p0,
    ctrl,
    p1,
    color: FREIGHT_MODE_COLORS[flow.mode],
    width: TIER_LINE_WIDTHS[flow.thicknessTier],
    arrowSize: TIER_ARROW_SIZE[flow.thicknessTier],
    mode: flow.mode,
  };
}

function evalQuadBezier(
  c: CachedCurve,
  t: number,
): { readonly x: number; readonly y: number; readonly tx: number; readonly ty: number } {
  const u = 1 - t;
  const x = u * u * c.p0.x + 2 * u * t * c.ctrl.x + t * t * c.p1.x;
  const y = u * u * c.p0.y + 2 * u * t * c.ctrl.y + t * t * c.p1.y;
  const tx = 2 * u * (c.ctrl.x - c.p0.x) + 2 * t * (c.p1.x - c.ctrl.x);
  const ty = 2 * u * (c.ctrl.y - c.p0.y) + 2 * t * (c.p1.y - c.ctrl.y);
  return { x, y, tx, ty };
}

function drawCurveStroke(g: Graphics, c: CachedCurve, alpha: number, scale = 1): void {
  const width = c.width * scale;
  g.moveTo(c.p0.x, c.p0.y)
    .quadraticCurveTo(c.ctrl.x, c.ctrl.y, c.p1.x, c.p1.y)
    .stroke({ color: 0x0f172a, width: width + 2.4 * scale, alpha: alpha * 0.45, cap: 'round' });
  g.moveTo(c.p0.x, c.p0.y)
    .quadraticCurveTo(c.ctrl.x, c.ctrl.y, c.p1.x, c.p1.y)
    .stroke({ color: c.color, width, alpha, cap: 'round' });
}

function drawChevronAt(
  g: Graphics,
  pt: { readonly x: number; readonly y: number; readonly tx: number; readonly ty: number },
  size: number,
  color: number,
  strokeScale = 1,
): void {
  const len = Math.hypot(pt.tx, pt.ty);
  if (len < 1e-4) return;
  const ux = pt.tx / len;
  const uy = pt.ty / len;
  const nx = -uy;
  const ny = ux;
  const tipX = pt.x + ux * size;
  const tipY = pt.y + uy * size;
  const backX = pt.x - ux * (size * 0.7);
  const backY = pt.y - uy * (size * 0.7);
  const wing = size * 0.68;
  g.poly([
    tipX,
    tipY,
    backX + nx * wing,
    backY + ny * wing,
    pt.x - ux * (size * 0.25),
    pt.y - uy * (size * 0.25),
    backX - nx * wing,
    backY - ny * wing,
  ])
    .fill({ color: BADGE_PALETTE.white, alpha: 0.96 })
    .stroke({ color, width: 1.4 * strokeScale, join: 'round' });
}

function drawDirectionalHubAccent(
  g: Graphics,
  q: ReturnType<typeof computeBuildingFootprintQuad>,
  hubKey: TransportHubKey,
): void {
  if (hubKey === 'domesticAirport' || hubKey === 'internationalAirport') {
    const endX = q.centerX + 56;
    const endY = q.centerY - 72;
    const ctrlX = q.centerX + 18;
    const ctrlY = q.centerY - 58;
    g.moveTo(q.centerX, q.centerY - 12)
      .quadraticCurveTo(ctrlX, ctrlY, endX, endY)
      .stroke({ color: FREIGHT_MODE_COLORS.air, width: 4.5, alpha: 0.92, cap: 'round' });
    drawChevronAt(
      g,
      { x: endX, y: endY, tx: endX - ctrlX, ty: endY - ctrlY },
      8.5,
      FREIGHT_MODE_COLORS.air,
    );
    return;
  }
  const color = FREIGHT_MODE_COLORS.waterway;
  const dx = hubKey === 'internationalPort' ? 46 : 38;
  const dy = hubKey === 'internationalPort' ? 24 : 20;
  g.moveTo(q.centerX - dx, q.centerY - dy)
    .lineTo(q.centerX + dx, q.centerY + dy)
    .stroke({ color, width: 4.5, alpha: 0.88, cap: 'round' });
  drawChevronAt(g, { x: q.centerX + dx, y: q.centerY + dy, tx: dx, ty: dy }, 8, color);
}

/**
 * F7 货运视图叠加层 + E10 枢纽货流高亮层。
 */
export class FreightOverlay {
  readonly worldLayer = new Container();
  readonly screenLayer = new Container();
  private readonly terrain: TerrainData;
  private readonly staticLines = new Graphics();
  private readonly animatedArrows = new Graphics();
  private readonly hubHighlightGraphics = new Graphics();
  private readonly exitTagLayer = new Container();
  private readonly tollBadgeLayer = new Container();
  private readonly badges: ScreenAnchoredBadge[] = [];
  private cachedCurves: CachedCurve[] = [];
  private model: FreightViewModel | null = null;
  private hubHighlight: HubFlowHighlightInput | null = null;
  private elapsedMs = 0;
  private frozenPhase: number | null = null;
  private exitTagCount = 0;
  private tollBadgeCount = 0;
  private lineScale = 1;
  private lastCamera: MapCamera | null = null;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.worldLayer.label = 'city-freight-overlay-world';
    this.worldLayer.eventMode = 'none';
    this.staticLines.label = 'city-freight-static-lines';
    this.animatedArrows.label = 'city-freight-animated-arrows';
    this.hubHighlightGraphics.label = 'city-hub-flow-highlight';
    this.worldLayer.addChild(this.staticLines, this.animatedArrows, this.hubHighlightGraphics);

    this.screenLayer.label = 'city-freight-overlay-screen';
    this.screenLayer.eventMode = 'none';
    this.exitTagLayer.label = 'city-freight-exit-tags';
    this.tollBadgeLayer.label = 'city-freight-toll-badges';
    this.screenLayer.addChild(this.exitTagLayer, this.tollBadgeLayer);
  }

  /** 设置或清除 F7 货运视图模型（传 `null` 关闭 F7 覆盖层）。 */
  setFreightViewModel(model: FreightViewModel | null): void {
    if (this.destroyed || this.model === model) return;
    this.model = model;
    this.rebuildFreightGeometry();
    this.rebuildScreenBadges();
    this.redrawArrows();
    if (this.lastCamera) this.updateScreenLayout(this.lastCamera);
  }

  /** 设置确定性流动箭头相位（`0..1`，传 `0.5` 定格 50% 稳态帧；传 `null` 恢复 2,000 ms 循环）。 */
  setAnimationPhase(phase01: number | null): void {
    if (this.destroyed) return;
    this.frozenPhase = phase01 === null ? null : ((phase01 % 1) + 1) % 1;
    this.redrawArrows();
  }

  /** 设置或清除 E10 选中枢纽的货运线路高亮。 */
  setHubHighlight(highlight: HubFlowHighlightInput | null): void {
    if (this.destroyed) return;
    this.hubHighlight = highlight;
    this.redrawHubHighlight();
  }

  tick(deltaMs: number): void {
    if (this.destroyed || this.frozenPhase !== null || this.cachedCurves.length === 0) return;
    const dt = Math.max(0, deltaMs);
    if (dt === 0) return;
    this.elapsedMs = (this.elapsedMs + dt) % FREIGHT_ARROW_PERIOD_MS;
    this.redrawArrows();
  }

  updateScreenLayout(camera: MapCamera): void {
    if (this.destroyed) return;
    this.lastCamera = camera;
    const zoom = camera.getState().zoom;
    const nextScale = Math.min(
      MAX_OVERVIEW_LINE_SCALE,
      Math.max(1, 0.78 / Math.max(MIN_ZOOM_FOR_SCALE, zoom)),
    );
    if (Math.abs(nextScale - this.lineScale) > 0.05) {
      this.lineScale = nextScale;
      if (this.cachedCurves.length > 0) {
        this.redrawStaticLines();
        this.redrawArrows();
      }
    }
    if (this.badges.length === 0) return;
    const { width, height } = camera.getViewport();
    for (const badge of this.badges) {
      const screen = camera.worldToScreen(badge.worldPos.x, badge.worldPos.y);
      const vis =
        screen.x >= -OFFSCREEN_MARGIN &&
        screen.x <= width + OFFSCREEN_MARGIN &&
        screen.y >= -OFFSCREEN_MARGIN &&
        screen.y <= height + OFFSCREEN_MARGIN;
      badge.view.visible = vis;
      if (vis) {
        const halfW = Math.ceil(badge.view.width / 2);
        const clampedX = Math.max(
          halfW + BADGE_VIEWPORT_PAD,
          Math.min(width - halfW - BADGE_VIEWPORT_PAD, screen.x),
        );
        const clampedY = Math.max(16, Math.min(height - 16, screen.y + badge.offsetY));
        badge.view.position.set(Math.round(clampedX), Math.round(clampedY));
      }
    }
  }

  private resolvePhase(): number {
    if (this.frozenPhase !== null) return this.frozenPhase;
    return (this.elapsedMs % FREIGHT_ARROW_PERIOD_MS) / FREIGHT_ARROW_PERIOD_MS;
  }

  private redrawStaticLines(): void {
    this.staticLines.clear();
    for (const curve of this.cachedCurves) {
      drawCurveStroke(this.staticLines, curve, 0.88, this.lineScale);
    }
  }

  private rebuildFreightGeometry(): void {
    this.cachedCurves = [];
    if (!this.model?.unlocked) {
      this.staticLines.clear();
      return;
    }
    for (const flow of this.model.flows) {
      this.cachedCurves.push(buildCurveForFlow(this.terrain, flow));
    }
    this.redrawStaticLines();
  }

  private redrawArrows(): void {
    this.animatedArrows.clear();
    if (this.cachedCurves.length === 0) return;
    const basePhase = this.resolvePhase();
    const arrowScale = Math.min(MAX_OVERVIEW_LINE_SCALE * 0.88, this.lineScale);
    for (const curve of this.cachedCurves) {
      for (const offset of [0, 0.5] as const) {
        const t = (basePhase + offset) % 1;
        const clampedT = 0.08 + t * 0.84;
        drawChevronAt(
          this.animatedArrows,
          evalQuadBezier(curve, clampedT),
          curve.arrowSize * arrowScale,
          curve.color,
          arrowScale,
        );
      }
    }
  }

  private clearScreenBadges(): void {
    for (const child of this.exitTagLayer.removeChildren()) child.destroy({ children: true });
    for (const child of this.tollBadgeLayer.removeChildren()) child.destroy({ children: true });
    this.badges.length = 0;
    this.exitTagCount = 0;
    this.tollBadgeCount = 0;
  }

  private rebuildScreenBadges(): void {
    this.clearScreenBadges();
    const model = this.model;
    if (!model?.unlocked) return;

    const seenExits = new Set<string>();
    for (const flow of model.flows) {
      if (seenExits.has(flow.toPortKey)) continue;
      seenExits.add(flow.toPortKey);
      const node = createExitDestinationTag(flow);
      this.exitTagLayer.addChild(node);
      this.badges.push({
        view: node,
        worldPos: tileCenterToWorld(this.terrain, flow.toX, flow.toY),
        offsetY: -24,
      });
      this.exitTagCount += 1;
    }

    for (const toll of model.tollBadges) {
      this.appendTollBadge(toll);
    }
  }

  private appendTollBadge(toll: FreightTollBadgeItem): void {
    const node = createDailyTollBadgeNode(toll.badgeText, `freight-toll-badge-${toll.portKey}`);
    this.tollBadgeLayer.addChild(node);
    this.badges.push({
      view: node,
      worldPos: tileCenterToWorld(this.terrain, toll.x, toll.y),
      offsetY: 22,
    });
    this.tollBadgeCount += 1;
  }

  private redrawHubHighlight(): void {
    this.hubHighlightGraphics.clear();
    const hl = this.hubHighlight;
    if (!hl) return;

    const q = computeBuildingFootprintQuad(this.terrain, hl, 0.02);
    this.hubHighlightGraphics
      .moveTo(q.topX, q.topY)
      .lineTo(q.rightX, q.rightY)
      .lineTo(q.bottomX, q.bottomY)
      .lineTo(q.leftX, q.leftY)
      .closePath()
      .fill({ color: BADGE_PALETTE.goldBright, alpha: 0.16 })
      .stroke({ color: BADGE_PALETTE.gold, width: 2.6 });

    if (
      hl.flows.length === 0 ||
      hl.hubKey === 'domesticAirport' ||
      hl.hubKey === 'internationalAirport'
    ) {
      drawDirectionalHubAccent(this.hubHighlightGraphics, q, hl.hubKey);
    }
    for (const flow of hl.flows) {
      const curve = buildCurveForFlow(this.terrain, flow);
      drawCurveStroke(this.hubHighlightGraphics, curve, 0.94);
      drawChevronAt(
        this.hubHighlightGraphics,
        evalQuadBezier(curve, FREIGHT_DEFAULT_FROZEN_PHASE),
        curve.arrowSize,
        curve.color,
      );
    }
  }

  getStats(): FreightOverlayStats {
    return {
      active: this.model !== null,
      subMode: this.model?.subMode ?? null,
      flowCount: this.cachedCurves.length,
      exitTagCount: this.exitTagCount,
      tollBadgeCount: this.tollBadgeCount,
      animationPhase: this.resolvePhase(),
      frozenPhase: this.frozenPhase,
      hubHighlightFacilityId: this.hubHighlight?.facilityId ?? null,
      hubHighlightFlowCount: this.hubHighlight?.flows.length ?? 0,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearScreenBadges();
    this.cachedCurves = [];
    this.model = null;
    this.hubHighlight = null;
    this.worldLayer.destroy({ children: true });
    this.screenLayer.destroy({ children: true });
  }
}
