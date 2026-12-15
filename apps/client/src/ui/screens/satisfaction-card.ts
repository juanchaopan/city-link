import {
  type CitySatisfactionBreakdown,
  SATISFACTION_FACTOR_KEYS,
  type SatisfactionFactorKey,
  type SatisfactionFactorSummary,
  type SatisfactionTier as SimSatisfactionTier,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { SatisfactionTier } from '../../game/start-flow';
import { SATISFACTION_META } from '../format';
import { BUBBLE_EDGE_MARGIN, createMiniCardOverlay, type MiniCardOverlayHandle } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  drawCommuteClockCarIcon,
  drawMoneyBagIcon,
  drawPillarHallIcon,
  drawRecycleIcon,
  drawRewardTrophyIcon,
  drawSatisfactionArrow,
  drawTreeIcon,
  drawUtilitiesTriIcon,
} from './service-icons';
import {
  drawBriefcaseIcon,
  drawCartIcon,
  drawSatisfactionFaceGlyph,
  simSatisfactionTierToUi,
} from './zone-icons';

const { color, fontSize, size } = tokens;

const CARD_BODY_HEIGHT = 278;
const CARD_HEADER_HEIGHT = 38;
const FACTOR_RING_RADIUS_X = 114;
const FACTOR_RING_RADIUS_Y = 98;
const FACTOR_CIRCLE_RADIUS = 23;
const CENTER_FACE_RADIUS = 30;

/** C4 满意度小卡环形九因素固定展示顺序（从正上方顺时针排布，对齐 C4.jpg）。 */
export const SATISFACTION_CARD_FACTOR_ORDER: readonly SatisfactionFactorKey[] = [
  'service',
  'utilities',
  'waste',
  'commute',
  'environment',
  'jobs',
  'shopping',
  'tax',
  'reward',
];

/** 点击 C4 某项因素的跳转目标。 */
export type SatisfactionFactorTarget =
  | { readonly kind: 'data-view'; readonly view: 'service'; readonly subMode: 'police' | 'waste' }
  | { readonly kind: 'data-view'; readonly view: 'utilities' | 'environment' }
  | { readonly kind: 'population-view'; readonly mode: 'unemployed' | 'mall' }
  | { readonly kind: 'coming-soon'; readonly message: string }
  | { readonly kind: 'none' };

export interface SatisfactionCardOptions {
  readonly breakdown: CitySatisfactionBreakdown;
  readonly cityLevel?: number;
  readonly anchorY: number;
  readonly viewportWidth: number;
  readonly instant?: boolean;
  readonly onSelectFactor: (key: SatisfactionFactorKey, target: SatisfactionFactorTarget) => void;
}

const UI_TO_SIM_TIER: Readonly<Record<SatisfactionTier, SimSatisfactionTier>> = {
  terrible: 0,
  poor: 1,
  normal: 2,
  good: 3,
  great: 4,
};

/** 无模拟会话时按顶栏满意度档位构造回退 C4 汇总（全中性无箭头）。 */
export function buildFallbackSatisfactionBreakdown(
  tier: SatisfactionTier,
  population: number,
): CitySatisfactionBreakdown {
  const simTier = UI_TO_SIM_TIER[tier];
  const factors: SatisfactionFactorSummary[] = SATISFACTION_FACTOR_KEYS.map((key) => ({
    key,
    delta: 0,
    direction: 'neutral',
    arrows: 0,
  }));
  const byKey = Object.fromEntries(factors.map((f) => [f.key, f])) as Record<
    SatisfactionFactorKey,
    SatisfactionFactorSummary
  >;
  return { score: 500, tier: simTier, totalPopulation: population, factors, byKey };
}

/** 按 C4 设计表解析每个因素的点击去向（奖励建筑不可点；通勤/税预留 #33/#34 轻提示）。 */
export function resolveSatisfactionFactorTarget(
  key: SatisfactionFactorKey,
): SatisfactionFactorTarget {
  switch (key) {
    case 'service':
      return { kind: 'data-view', view: 'service', subMode: 'police' };
    case 'waste':
      return { kind: 'data-view', view: 'service', subMode: 'waste' };
    case 'utilities':
      return { kind: 'data-view', view: 'utilities' };
    case 'environment':
      return { kind: 'data-view', view: 'environment' };
    case 'jobs':
      return { kind: 'population-view', mode: 'unemployed' };
    case 'shopping':
      return { kind: 'population-view', mode: 'mall' };
    case 'commute':
      return { kind: 'coming-soon', message: '交通视图将于后续版本开放' };
    case 'tax':
      return { kind: 'coming-soon', message: '资金与税率小卡将于后续版本开放' };
    case 'reward':
      return { kind: 'none' };
  }
}

/** 按当前城市等级过滤已解锁的 C4 因素（公共服务与垃圾 Lv2 解锁，对齐 C4.jpg 标注 2）。 */
export function getVisibleSatisfactionFactors(cityLevel: number): readonly SatisfactionFactorKey[] {
  return SATISFACTION_CARD_FACTOR_ORDER.filter((key) => {
    if ((key === 'service' || key === 'waste') && cityLevel < 2) return false;
    return true;
  });
}

function drawFactorGlyph(g: Graphics, key: SatisfactionFactorKey, cx: number, cy: number): void {
  switch (key) {
    case 'service':
      drawPillarHallIcon(g, cx, cy, 1.05);
      return;
    case 'utilities':
      drawUtilitiesTriIcon(g, cx, cy, 1.0);
      return;
    case 'waste':
      drawRecycleIcon(g, cx, cy, 1.25);
      return;
    case 'commute':
      drawCommuteClockCarIcon(g, cx, cy, 1.05, true);
      return;
    case 'environment':
      drawTreeIcon(g, cx, cy, 1.15);
      return;
    case 'jobs':
      drawBriefcaseIcon(g, cx, cy, true, 1.15);
      return;
    case 'shopping':
      drawCartIcon(g, cx, cy, color.brown, 1.15);
      return;
    case 'tax':
      drawMoneyBagIcon(g, cx, cy, 1.1);
      return;
    case 'reward':
      drawRewardTrophyIcon(g, cx, cy, 1.1);
      return;
  }
}

function createFactorNode(params: {
  readonly summary: SatisfactionFactorSummary;
  readonly cx: number;
  readonly cy: number;
  readonly onSelect: (key: SatisfactionFactorKey, target: SatisfactionFactorTarget) => void;
}): Container {
  const { summary, cx, cy, onSelect } = params;
  const r = FACTOR_CIRCLE_RADIUS;
  const target = resolveSatisfactionFactorTarget(summary.key);
  const clickable = target.kind !== 'none';

  const visual = new Container();
  const g = new Graphics();
  g.circle(r, r + 1.5, r).fill({ color: color.scrim, alpha: 0.14 });
  g.circle(r, r, r).fill(color.inputBg).stroke({ color: color.parchmentBorder, width: 2 });
  drawFactorGlyph(g, summary.key, r, r);
  drawSatisfactionArrow(g, {
    cx: r + r * 0.85,
    cy: r + r * 0.58,
    direction: summary.direction,
    arrows: summary.arrows,
  });
  visual.addChild(g);

  if (!clickable) {
    visual.label = `satisfaction-factor-${summary.key}`;
    visual.position.set(Math.round(cx - r), Math.round(cy - r));
    return visual;
  }

  const btn = new ButtonContainer(visual);
  btn.label = `satisfaction-factor-${summary.key}`;
  btn.position.set(Math.round(cx - r), Math.round(cy - r));
  const hitDim = Math.max(size.minTouch, r * 2);
  const pad = Math.floor((hitDim - r * 2) / 2);
  btn.hitArea = new Rectangle(-pad, -pad, hitDim, hitDim);
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  btn.onPress.connect(() => {
    onSelect(summary.key, target);
  });
  return btn;
}

function buildSatisfactionCardBody(
  width: number,
  breakdown: CitySatisfactionBreakdown,
  cityLevel: number,
  onSelectFactor: SatisfactionCardOptions['onSelectFactor'],
): Container {
  const content = new Container();
  content.label = 'satisfaction-card-body';

  const cx = width / 2;
  const cy = CARD_BODY_HEIGHT / 2;
  const uiTier = simSatisfactionTierToUi(breakdown.tier);
  const meta = SATISFACTION_META[uiTier];

  const centerG = new Graphics();
  drawSatisfactionFaceGlyph(centerG, cx, cy - 12, CENTER_FACE_RADIUS, uiTier);
  content.addChild(centerG);

  const tierLabel = createText(
    meta.label,
    { fill: meta.color, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  tierLabel.label = 'satisfaction-card-tier-label';
  tierLabel.anchor.set(0.5, 0);
  tierLabel.position.set(cx, cy + 24);
  content.addChild(tierLabel);

  const visibleKeys = getVisibleSatisfactionFactors(cityLevel);
  const rx = Math.min(FACTOR_RING_RADIUS_X, Math.round(width * 0.34));
  const ry = FACTOR_RING_RADIUS_Y;

  visibleKeys.forEach((key, idx) => {
    const angle = -Math.PI / 2 + (idx * Math.PI * 2) / visibleKeys.length;
    const fx = cx + Math.cos(angle) * rx;
    const fy = cy + Math.sin(angle) * ry;
    const summary = breakdown.byKey[key];
    content.addChild(
      createFactorNode({
        summary,
        cx: fx,
        cy: fy,
        onSelect: onSelectFactor,
      }),
    );
  });

  return content;
}

/** 创建 C4 满意度小卡：中央大表情+五档固定词（无分数），环绕 9 项加减分因素圆钮。 */
export function createSatisfactionMiniCard(
  options: SatisfactionCardOptions,
): MiniCardOverlayHandle {
  const width = Math.min(344, options.viewportWidth - BUBBLE_EDGE_MARGIN * 2);
  const content = buildSatisfactionCardBody(
    width,
    options.breakdown,
    options.cityLevel ?? 2,
    options.onSelectFactor,
  );
  const handle = createMiniCardOverlay({
    title: '满意度',
    content,
    width,
    height: CARD_HEADER_HEIGHT + CARD_BODY_HEIGHT,
    anchorEdge: 'top',
    anchorY: options.anchorY,
    viewportWidth: options.viewportWidth,
    instant: options.instant,
  });
  handle.view.label = 'satisfaction-mini-card';
  return handle;
}
