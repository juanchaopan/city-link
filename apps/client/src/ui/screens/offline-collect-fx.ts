/**
 * B2f 离线收益“收下”动效层：
 * - 沿用 B6a 飞金币视觉：净额为正时 0..600 ms 从卡片中央沿虚线弧线飞 3 枚金币至顶部资金格；
 * - 顶部资金格旁飘字显示净变动（正值 +¥N，负值 −¥N 且不飞金币）；
 * - 金币到达后（或负净额从 0 ms 起）用 600 ms 把顶部资金从 fromMoney 滚到 toMoney；
 * - 0 ms 起在升星楼上同步闪现金色五角星，动效全部结束后回调 onFinished 触发订阅授权（B5）。
 */

import { Container, Graphics } from 'pixi.js';
import type { OfflineCollectFxEvent } from '../../game/offline-card-model';
import { formatCardMoney } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  type AdPendingFxPoint,
  createGoldCoinNode,
  drawDashedBezierArc,
  evalQuadraticBezier,
  type QuadraticCurve,
} from './ad-pending-fx';
import { drawStarGlyph } from './economy-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize } = tokens;

export const OFFLINE_COIN_FLIGHT_MS = 600;
export const OFFLINE_MONEY_ROLL_MS = 600;
const STAR_FLASH_MS = 700;
const COIN_COUNT = 3;
const COIN_STAGGER_DELAYS: readonly number[] = [0, 0.2, 0.4];
const COIN_SINGLE_SPAN = 0.6;
const FLOAT_RISE_PX = 16;

export interface OfflineCollectFxStaticFrameOptions {
  readonly netAmount: number;
  readonly progress01: number;
  readonly shouldFlyCoins?: boolean;
  readonly starPoints?: readonly AdPendingFxPoint[];
  readonly flashBuildingIds?: readonly number[];
}

export interface OfflineCollectFxStatus {
  readonly active: boolean;
  readonly staticMode: boolean;
  readonly flyingCoins: boolean;
  readonly moneyRolling: boolean;
  readonly elapsedMs: number;
  readonly netAmount: number;
}

export interface OfflineCollectFxHandle {
  readonly view: Container;
  play(event: OfflineCollectFxEvent): void;
  update(deltaMs: number): void;
  setStaticFrame(options: OfflineCollectFxStaticFrameOptions | null): void;
  isMoneyRollActive(): boolean;
  getStatus(): OfflineCollectFxStatus;
  destroy(): void;
}

export interface OfflineCollectFxOptions {
  readonly metrics: UiLayoutMetrics;
  readonly getTargetPoint: () => AdPendingFxPoint;
  readonly getBuildingScreenPoint?: (buildingId: number) => AdPendingFxPoint | null;
  readonly onMoneyRoll: (moneyFen: number) => void;
  readonly onFinished: () => void;
}

function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return 1 - inv * inv * inv;
}

function buildCollectCurve(metrics: UiLayoutMetrics, target: AdPendingFxPoint): QuadraticCurve {
  const sx = Math.round(metrics.width * 0.44);
  const sy = Math.round(metrics.height * 0.56);
  const cx = Math.round(Math.min(sx, target.x) - metrics.width * 0.12);
  const cy = Math.round((sy + target.y) * 0.5);
  return { sx, sy, cx, cy, ex: target.x, ey: target.y };
}

function formatNetFloatText(netAmount: number): string {
  if (netAmount > 0) return `+${formatCardMoney(netAmount)}`;
  return formatCardMoney(netAmount);
}

function rebuildNetFloatBadge(badge: Container, netAmount: number): void {
  for (const child of badge.removeChildren()) {
    child.destroy({ children: true });
  }
  const textStr = formatNetFloatText(netAmount);
  const fillColor = netAmount < 0 ? color.dangerLight : color.goldBright;
  const textX = netAmount > 0 ? 23 : 4;

  if (netAmount > 0) {
    const coin = createGoldCoinNode(8.5, 'offline-collect-float-coin');
    coin.position.set(9, 10);
    badge.addChild(coin);
  }

  const shadow = createText(
    textStr,
    { fill: color.navyDark, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  shadow.position.set(textX + 1, 2);

  const label = createText(
    textStr,
    { fill: fillColor, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  label.label = 'offline-collect-float-text';
  label.position.set(textX, 1);

  badge.addChild(shadow, label);
}

function drawStarBurstLayer(
  layer: Graphics,
  points: readonly AdPendingFxPoint[],
  intensity01: number,
): void {
  layer.clear();
  if (intensity01 <= 0 || points.length === 0) return;
  const alpha = Math.min(1, intensity01);
  const radiusPx = 11 + 3 * Math.sin(alpha * Math.PI);
  for (const pt of points) {
    layer.circle(pt.x, pt.y, radiusPx + 5).fill({ color: color.goldBright, alpha: alpha * 0.34 });
    drawStarGlyph(layer, pt.x, pt.y, radiusPx);
  }
  layer.alpha = alpha;
}

interface CollectFxRuntime {
  readonly options: OfflineCollectFxOptions;
  readonly view: Container;
  readonly arc: Graphics;
  readonly coins: readonly Container[];
  readonly floatBadge: Container;
  readonly stars: Graphics;
  active: boolean;
  staticMode: boolean;
  shouldFlyCoins: boolean;
  netAmount: number;
  fromMoney: number;
  toMoney: number;
  elapsedMs: number;
  totalDurationMs: number;
  rollStartMs: number;
  starPoints: readonly AdPendingFxPoint[];
  lastTargetKey: string;
}

function hideCollectFx(rt: CollectFxRuntime): void {
  rt.active = false;
  rt.staticMode = false;
  rt.elapsedMs = 0;
  rt.view.visible = false;
  rt.view.alpha = 1;
  rt.arc.visible = false;
  rt.stars.clear();
  for (const coin of rt.coins) coin.visible = false;
}

function updateSingleCoinPosition(
  coin: Container,
  curve: QuadraticCurve,
  localT: number,
  arcAlpha: number,
): void {
  if (localT < 0 || localT > 1 || arcAlpha <= 0) {
    coin.visible = false;
    return;
  }
  const pt = evalQuadraticBezier(curve, localT);
  coin.visible = true;
  coin.position.set(Math.round(pt.x), Math.round(pt.y));
  const scale = 0.8 + 0.3 * (1 - localT);
  coin.scale.set(scale, scale);
  coin.alpha = (localT < 0.08 ? localT / 0.08 : 1) * arcAlpha;
}

function updateCoinsForFlight(
  rt: CollectFxRuntime,
  flightProgress01: number,
  arcAlpha: number,
): void {
  const target = rt.options.getTargetPoint();
  const key = `${String(Math.round(target.x))}:${String(Math.round(target.y))}`;
  const curve = buildCollectCurve(rt.options.metrics, target);
  if (key !== rt.lastTargetKey) {
    rt.lastTargetKey = key;
    drawDashedBezierArc(rt.arc, curve);
  }
  const showCoins = rt.shouldFlyCoins && arcAlpha > 0;
  rt.arc.visible = showCoins;
  rt.arc.alpha = arcAlpha;

  for (let i = 0; i < COIN_COUNT; i += 1) {
    const coin = rt.coins[i];
    if (!coin) continue;
    const delay = COIN_STAGGER_DELAYS[i] ?? 0;
    const localT = showCoins ? (flightProgress01 - delay) / COIN_SINGLE_SPAN : -1;
    updateSingleCoinPosition(coin, curve, localT, showCoins ? arcAlpha : 0);
  }
}

function updateFloatBadgePosition(
  rt: CollectFxRuntime,
  riseProgress01: number,
  fadeAlpha: number,
): void {
  const target = rt.options.getTargetPoint();
  const floatY = target.y + 24 - Math.round(riseProgress01 * FLOAT_RISE_PX);
  const badgeX = Math.max(12, Math.round(target.x - 18));
  rt.floatBadge.position.set(badgeX, floatY);
  rt.floatBadge.alpha = fadeAlpha;
}

function resolveBuildingStarPoints(
  rt: CollectFxRuntime,
  ids: readonly number[],
): AdPendingFxPoint[] {
  const getter = rt.options.getBuildingScreenPoint;
  if (!getter) return [];
  const points: AdPendingFxPoint[] = [];
  for (const id of ids) {
    const pt = getter(id);
    if (pt) points.push(pt);
  }
  return points;
}

function startCollectFx(rt: CollectFxRuntime, event: OfflineCollectFxEvent): void {
  rt.staticMode = false;
  rt.active = true;
  rt.shouldFlyCoins = event.shouldFlyCoins;
  rt.netAmount = event.netAmount;
  rt.fromMoney = event.fromMoney;
  rt.toMoney = event.toMoney;
  rt.elapsedMs = 0;
  rt.rollStartMs = event.shouldFlyCoins ? OFFLINE_COIN_FLIGHT_MS : 0;
  rt.totalDurationMs = rt.rollStartMs + OFFLINE_MONEY_ROLL_MS;
  rt.starPoints = resolveBuildingStarPoints(rt, event.flashBuildingIds);
  rt.lastTargetKey = '';
  rebuildNetFloatBadge(rt.floatBadge, event.netAmount);

  rt.view.visible = true;
  rt.view.alpha = 1;
  rt.options.onMoneyRoll(event.fromMoney);
  updateCoinsForFlight(rt, 0, event.shouldFlyCoins ? 1 : 0);
  updateFloatBadgePosition(rt, 0, 1);
  drawStarBurstLayer(rt.stars, rt.starPoints, 1);
}

function stepCollectFx(rt: CollectFxRuntime, deltaMs: number): void {
  if (!rt.active || rt.staticMode || deltaMs <= 0) return;
  rt.elapsedMs += deltaMs;

  if (rt.shouldFlyCoins) {
    const flightT = Math.min(1, rt.elapsedMs / OFFLINE_COIN_FLIGHT_MS);
    const arcAlpha =
      rt.elapsedMs <= OFFLINE_COIN_FLIGHT_MS
        ? 1
        : Math.max(0, 1 - (rt.elapsedMs - OFFLINE_COIN_FLIGHT_MS) / 220);
    updateCoinsForFlight(rt, flightT, arcAlpha);
  } else {
    updateCoinsForFlight(rt, 1, 0);
  }

  const starIntensity = Math.max(0, 1 - rt.elapsedMs / STAR_FLASH_MS);
  drawStarBurstLayer(rt.stars, rt.starPoints, starIntensity);

  const riseT = Math.min(1, rt.elapsedMs / rt.totalDurationMs);
  const fadeAlpha = riseT > 0.72 ? Math.max(0, 1 - (riseT - 0.72) / 0.28) : 1;
  updateFloatBadgePosition(rt, riseT, fadeAlpha);

  if (rt.elapsedMs >= rt.rollStartMs) {
    const rollT = easeOutCubic(
      Math.min(1, (rt.elapsedMs - rt.rollStartMs) / OFFLINE_MONEY_ROLL_MS),
    );
    const currentMoney = Math.round(rt.fromMoney + (rt.toMoney - rt.fromMoney) * rollT);
    rt.options.onMoneyRoll(currentMoney);
  }

  if (rt.elapsedMs >= rt.totalDurationMs) {
    rt.options.onMoneyRoll(rt.toMoney);
    hideCollectFx(rt);
    rt.options.onFinished();
  }
}

function applyStaticCollectFrame(
  rt: CollectFxRuntime,
  frame: OfflineCollectFxStaticFrameOptions | null,
): void {
  if (!frame) {
    hideCollectFx(rt);
    return;
  }
  rt.active = true;
  rt.staticMode = true;
  rt.shouldFlyCoins = frame.shouldFlyCoins ?? frame.netAmount > 0;
  rt.netAmount = frame.netAmount;
  rt.elapsedMs = Math.round(frame.progress01 * OFFLINE_COIN_FLIGHT_MS);
  rt.rollStartMs = rt.shouldFlyCoins ? OFFLINE_COIN_FLIGHT_MS : 0;
  rt.totalDurationMs = rt.rollStartMs + OFFLINE_MONEY_ROLL_MS;
  rt.starPoints =
    frame.starPoints ??
    (frame.flashBuildingIds ? resolveBuildingStarPoints(rt, frame.flashBuildingIds) : []);
  rt.lastTargetKey = '';
  rebuildNetFloatBadge(rt.floatBadge, frame.netAmount);
  rt.view.visible = true;
  rt.view.alpha = 1;
  updateCoinsForFlight(rt, frame.progress01, rt.shouldFlyCoins ? 1 : 0);
  updateFloatBadgePosition(rt, 0.25, 1);
  drawStarBurstLayer(rt.stars, rt.starPoints, 0.92);
}

function createCollectFxRuntime(options: OfflineCollectFxOptions): CollectFxRuntime {
  const view = new Container();
  view.label = 'offline-collect-fx-layer';
  view.eventMode = 'none';
  view.interactiveChildren = false;
  view.visible = false;

  const stars = new Graphics();
  stars.label = 'offline-collect-fx-stars';
  const arc = new Graphics();
  arc.label = 'offline-collect-fx-arc';
  const coins = Array.from({ length: COIN_COUNT }, (_, i) =>
    createGoldCoinNode(10, `offline-collect-fx-coin-${String(i)}`),
  );
  const floatBadge = new Container();
  floatBadge.label = 'offline-collect-float-badge';
  view.addChild(stars, arc, ...coins, floatBadge);

  return {
    options,
    view,
    arc,
    coins,
    floatBadge,
    stars,
    active: false,
    staticMode: false,
    shouldFlyCoins: false,
    netAmount: 0,
    fromMoney: 0,
    toMoney: 0,
    elapsedMs: 0,
    totalDurationMs: OFFLINE_MONEY_ROLL_MS,
    rollStartMs: 0,
    starPoints: [],
    lastTargetKey: '',
  };
}

/** 创建 B2f 离线收下动效层（非交互，支持实时推进与确定性静态关键帧）。 */
export function createOfflineCollectFxLayer(
  options: OfflineCollectFxOptions,
): OfflineCollectFxHandle {
  const rt = createCollectFxRuntime(options);
  return {
    view: rt.view,
    play: (event) => {
      startCollectFx(rt, event);
    },
    update: (deltaMs) => {
      stepCollectFx(rt, deltaMs);
    },
    setStaticFrame: (frame) => {
      applyStaticCollectFrame(rt, frame);
    },
    isMoneyRollActive: () => rt.active && !rt.staticMode,
    getStatus: () => ({
      active: rt.active,
      staticMode: rt.staticMode,
      flyingCoins: rt.active && rt.shouldFlyCoins && rt.elapsedMs <= OFFLINE_COIN_FLIGHT_MS,
      moneyRolling: rt.active && !rt.staticMode && rt.elapsedMs >= rt.rollStartMs,
      elapsedMs: rt.elapsedMs,
      netAmount: rt.netAmount,
    }),
    destroy() {
      rt.view.destroy({ children: true });
    },
  };
}
