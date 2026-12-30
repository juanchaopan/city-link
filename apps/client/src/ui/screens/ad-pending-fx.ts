/**
 * B6a 主界面看视频领钱“到账中”动效层：
 * - 在顶部资金槽下方绘制金色金币图标 + `+¥N` 飘字；
 * - 沿虚线贝塞尔弧线绘制从屏幕中下方飞向顶部资金槽的 3 枚金币（预分配节点，每帧零分配）；
 * - 支持实时 `update(dtMs)` 推进，并支持 `setStaticFrame` 冻结确定性关键帧供效果页截图回归。
 */

import { Container, Graphics } from 'pixi.js';
import type { PendingAdMoneyPhase, PendingAdMoneyState } from '../../game/rewarded-ad-controller';
import { formatCardMoney } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { UiLayoutMetrics } from './types';

const { color, fontSize } = tokens;

const COIN_FLIGHT_PERIOD_MS = 850;
const FLOAT_RISE_DURATION_MS = 280;
const FLOAT_RISE_PX = 12;
const CREDITED_FADE_MS = 450;
const TIMEOUT_FADE_MS = 380;
const COIN_COUNT = 3;
const COIN_OFFSETS: readonly number[] = [0, 0.28, 0.56];
const ARC_DASH_STEPS = 22;

export interface AdPendingFxPoint {
  readonly x: number;
  readonly y: number;
}

export interface AdPendingStaticFrameOptions {
  readonly amount: number;
  readonly progress01: number;
}

export interface AdPendingFxStatus {
  readonly visible: boolean;
  readonly phase: PendingAdMoneyPhase | 'idle';
  readonly amount: number;
  readonly staticMode: boolean;
}

export interface AdPendingFxHandle {
  readonly view: Container;
  syncState(state: PendingAdMoneyState | null): void;
  update(dtMs: number): void;
  setStaticFrame(options: AdPendingStaticFrameOptions | null): void;
  getStatus(): AdPendingFxStatus;
  destroy(): void;
}

export interface QuadraticCurve {
  readonly sx: number;
  readonly sy: number;
  readonly cx: number;
  readonly cy: number;
  readonly ex: number;
  readonly ey: number;
}

/** 计算二次贝塞尔曲线在参数 t ∈ [0, 1] 上的点坐标。 */
export function evalQuadraticBezier(curve: QuadraticCurve, t: number): AdPendingFxPoint {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return {
    x: inv * inv * curve.sx + 2 * inv * clamped * curve.cx + clamped * clamped * curve.ex,
    y: inv * inv * curve.sy + 2 * inv * clamped * curve.cy + clamped * clamped * curve.ey,
  };
}

function buildFlightCurve(metrics: UiLayoutMetrics, target: AdPendingFxPoint): QuadraticCurve {
  const sx = Math.round(metrics.width * 0.34);
  const sy = Math.round(metrics.height * 0.68);
  const cx = Math.round(Math.min(sx, target.x) - metrics.width * 0.14);
  const cy = Math.round((sy + target.y) * 0.5);
  return { sx, sy, cx, cy, ex: target.x, ey: target.y };
}

/** 沿二次贝塞尔弧线绘制飞金币金色虚线轨迹。 */
export function drawDashedBezierArc(g: Graphics, curve: QuadraticCurve): void {
  g.clear();
  for (let i = 0; i < ARC_DASH_STEPS; i += 2) {
    const t0 = i / ARC_DASH_STEPS;
    const t1 = Math.min(1, (i + 1.15) / ARC_DASH_STEPS);
    const p0 = evalQuadraticBezier(curve, t0);
    const p1 = evalQuadraticBezier(curve, t1);
    g.moveTo(p0.x, p0.y)
      .lineTo(p1.x, p1.y)
      .stroke({ color: color.goldLight, width: 2.2, alpha: 0.82, cap: 'round' });
  }
}

/** 创建带阴影与 ¥ 标识的金色飞行金币节点（B6a 与 B2f 共用）。 */
export function createGoldCoinNode(radiusPx: number, label: string): Container {
  const node = new Container();
  node.label = label;
  const g = new Graphics()
    .circle(0, 1.5, radiusPx)
    .fill({ color: color.scrim, alpha: 0.28 })
    .circle(0, 0, radiusPx)
    .fill(color.gold)
    .stroke({ color: color.goldDark, width: 1.8 })
    .circle(0, 0, Math.max(3, radiusPx - 3.2))
    .stroke({ color: color.goldBright, width: 1.3 });
  const glyph = createText(
    '¥',
    {
      fill: color.brown,
      fontSize: Math.max(9, Math.round(radiusPx * 1.05)),
      fontWeight: 'bold',
    },
    false,
  );
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(0, 0.5);
  node.addChild(g, glyph);
  return node;
}

function rebuildFloatBadgeContent(badge: Container, amount: number): void {
  for (const child of badge.removeChildren()) {
    child.destroy({ children: true });
  }
  const coin = createGoldCoinNode(8.5, 'ad-pending-float-coin');
  coin.position.set(9, 10);

  const moneyText = `+${formatCardMoney(amount)}`;
  const shadow = createText(
    moneyText,
    { fill: color.navyDark, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  shadow.position.set(24, 2);

  const label = createText(
    moneyText,
    { fill: color.goldBright, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  label.label = 'ad-pending-float-text';
  label.position.set(23, 1);

  badge.addChild(coin, shadow, label);
}

interface FxRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly getTargetPoint: () => AdPendingFxPoint;
  readonly onFadeFinished?: () => void;
  readonly view: Container;
  readonly arc: Graphics;
  readonly coins: readonly Container[];
  readonly floatBadge: Container;
  phase: PendingAdMoneyPhase | 'idle';
  amount: number;
  lastRenderedAmount: number;
  elapsedMs: number;
  fadeElapsedMs: number;
  staticProgress01: number | null;
  lastTargetKey: string;
}

function syncArcAndCoinPositions(rt: FxRuntime, progress01: number): void {
  const target = rt.getTargetPoint();
  const targetKey = `${String(Math.round(target.x))}:${String(Math.round(target.y))}`;
  const curve = buildFlightCurve(rt.metrics, target);
  if (targetKey !== rt.lastTargetKey) {
    rt.lastTargetKey = targetKey;
    drawDashedBezierArc(rt.arc, curve);
  }

  for (let i = 0; i < COIN_COUNT; i += 1) {
    const coin = rt.coins[i];
    if (!coin) continue;
    const offset = COIN_OFFSETS[i] ?? 0;
    const t = (progress01 + offset) % 1;
    const pt = evalQuadraticBezier(curve, t);
    coin.position.set(Math.round(pt.x), Math.round(pt.y));
    const scale = 0.78 + 0.32 * (1 - t);
    coin.scale.set(scale, scale);
    coin.alpha = t < 0.08 ? t / 0.08 : t > 0.9 ? (1 - t) / 0.1 : 1;
  }

  const riseRatio =
    rt.staticProgress01 !== null ? 1 : Math.min(1, rt.elapsedMs / FLOAT_RISE_DURATION_MS);
  const floatY = target.y + 24 + Math.round((1 - riseRatio) * FLOAT_RISE_PX);
  const badgeX = Math.max(12, Math.round(target.x - 42));
  rt.floatBadge.position.set(badgeX, floatY);
}

function applyVisibleAmount(rt: FxRuntime, amount: number): void {
  rt.amount = amount;
  if (rt.lastRenderedAmount !== amount) {
    rt.lastRenderedAmount = amount;
    rebuildFloatBadgeContent(rt.floatBadge, amount);
  }
}

function hideFxRuntime(rt: FxRuntime): void {
  rt.phase = 'idle';
  rt.view.visible = false;
  rt.view.alpha = 1;
  rt.fadeElapsedMs = 0;
}

function applySyncedPendingState(rt: FxRuntime, state: PendingAdMoneyState | null): void {
  if (rt.staticProgress01 !== null) return;
  if (state === null) {
    if (rt.phase === 'pending') {
      rt.phase = 'faded_out';
      rt.fadeElapsedMs = 0;
    } else if (rt.phase === 'idle') {
      hideFxRuntime(rt);
    }
    return;
  }

  applyVisibleAmount(rt, state.amount);
  if (state.phase === 'pending') {
    if (rt.phase !== 'pending') {
      rt.elapsedMs = 0;
    }
    rt.phase = 'pending';
    rt.fadeElapsedMs = 0;
    rt.view.visible = true;
    rt.view.alpha = 1;
    syncArcAndCoinPositions(rt, (rt.elapsedMs % COIN_FLIGHT_PERIOD_MS) / COIN_FLIGHT_PERIOD_MS);
    return;
  }
  if (rt.phase !== state.phase) {
    rt.phase = state.phase;
    rt.fadeElapsedMs = 0;
    rt.view.visible = true;
  }
}

function stepFxRuntime(rt: FxRuntime, dtMs: number): void {
  if (rt.staticProgress01 !== null || rt.phase === 'idle' || dtMs <= 0) return;
  rt.elapsedMs += dtMs;
  const progress01 = (rt.elapsedMs % COIN_FLIGHT_PERIOD_MS) / COIN_FLIGHT_PERIOD_MS;
  syncArcAndCoinPositions(rt, progress01);

  if (rt.phase === 'credited' || rt.phase === 'faded_out') {
    const duration = rt.phase === 'credited' ? CREDITED_FADE_MS : TIMEOUT_FADE_MS;
    rt.fadeElapsedMs += dtMs;
    rt.view.alpha = Math.max(0, 1 - rt.fadeElapsedMs / duration);
    if (rt.fadeElapsedMs >= duration) {
      const wasCredited = rt.phase === 'credited';
      hideFxRuntime(rt);
      if (wasCredited) rt.onFadeFinished?.();
    }
  }
}

function applyStaticFrameInRuntime(rt: FxRuntime, frame: AdPendingStaticFrameOptions | null): void {
  if (frame === null) {
    rt.staticProgress01 = null;
    hideFxRuntime(rt);
    return;
  }
  rt.staticProgress01 = ((frame.progress01 % 1) + 1) % 1;
  rt.phase = 'pending';
  rt.lastTargetKey = '';
  applyVisibleAmount(rt, frame.amount);
  rt.view.visible = true;
  rt.view.alpha = 1;
  syncArcAndCoinPositions(rt, rt.staticProgress01);
}

/** 创建主界面 B6a 到账中飞金币与飘字层（不拦截交互，支持确定性静态关键帧）。 */
export function createAdPendingFxLayer(
  metrics: UiLayoutMetrics,
  getTargetPoint: () => AdPendingFxPoint,
  options?: { readonly onFadeFinished?: () => void },
): AdPendingFxHandle {
  const view = new Container();
  view.label = 'ad-pending-fx-layer';
  view.eventMode = 'none';
  view.interactiveChildren = false;
  view.visible = false;

  const arc = new Graphics();
  arc.label = 'ad-pending-fx-arc';
  const coins = Array.from({ length: COIN_COUNT }, (_, i) =>
    createGoldCoinNode(10, `ad-pending-fx-coin-${String(i)}`),
  );
  const floatBadge = new Container();
  floatBadge.label = 'ad-pending-float-badge';
  view.addChild(arc, ...coins, floatBadge);

  const rt: FxRuntime = {
    metrics,
    getTargetPoint,
    onFadeFinished: options?.onFadeFinished,
    view,
    arc,
    coins,
    floatBadge,
    phase: 'idle',
    amount: 0,
    lastRenderedAmount: -1,
    elapsedMs: 0,
    fadeElapsedMs: 0,
    staticProgress01: null,
    lastTargetKey: '',
  };

  return {
    view,
    syncState: (state) => {
      applySyncedPendingState(rt, state);
    },
    update: (dtMs) => {
      stepFxRuntime(rt, dtMs);
    },
    setStaticFrame: (frame) => {
      applyStaticFrameInRuntime(rt, frame);
    },
    getStatus: () => ({
      visible: rt.view.visible,
      phase: rt.phase,
      amount: rt.amount,
      staticMode: rt.staticProgress01 !== null,
    }),
    destroy() {
      view.destroy({ children: true });
    },
  };
}
