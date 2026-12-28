import { Container, Graphics } from 'pixi.js';
import type { MapInspectResult } from '../../game/build-controller';
import { classifyTrafficLoad, type TrafficLoadLevel } from '../../game/traffic-load-levels';
import { createActionButton, createOfflineBadge } from '../components';
import { formatCardMoney, formatCountdown, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  type AdButtonRenderSpec,
  type AdTouchpointSnapshot,
  resolveSpeedUpButtonSpec,
} from './ad-touchpoint-ui';
import {
  type BubbleContentResult,
  createBubbleTitle,
  resolveRoadFacilityLabel,
  resolveRoadGradeLabel,
  stopPointerDown,
} from './bubble-parts';
import { createHoldButton, HOLD_CONFIRM_DURATION_MS, type HoldButtonHandle } from './hold-button';
import { createTrafficRouteButton } from './zone-icons';

export type { BubbleContentResult } from './bubble-parts';
export { createDemolishBubbleContent, resolveDemolishBubbleTitle } from './demolish-bubble';

const { color, fontSize, size, space } = tokens;

/** D8 工地取消按钮长按确认时长（毫秒）。 */
export const CANCEL_HOLD_DURATION_MS = HOLD_CONFIRM_DURATION_MS;
const SPEEDUP_INSTANT_THRESHOLD_MS = 30 * 60 * 1_000;
const CONSTRUCTION_BUBBLE_WIDTH = 266;
const CONSTRUCTION_BUBBLE_HEIGHT = 140;
const BPS_SCALE = 10_000;

export type ConstructionInspectInfo = Extract<MapInspectResult, { kind: 'construction' }>;
export type FacilityInspectInfo = Extract<MapInspectResult, { kind: 'facility' }>;
export type RoadInspectInfo = Extract<MapInspectResult, { kind: 'road' }>;

export interface ConstructionBubbleCallbacks {
  readonly onSpeedUpRequest?: (constructionId: number) => void;
  readonly onConfirmCancel: (constructionId: number) => void;
}

export interface ConstructionProgressPatch {
  readonly progress: number;
  readonly remainingMs: number;
  readonly estimatedCancelRefund: number;
}

export interface ConstructionBubbleContentHandle {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
  step(deltaMs: number): void;
  updateProgress(patch: ConstructionProgressPatch): void;
  updateSpeedUpTouchpoint(touchpoint: AdTouchpointSnapshot | null): void;
  cancelHold(): void;
  getHoldProgress(): number;
  destroy(): void;
}

function redrawGreenProgressBar(
  g: Graphics,
  width: number,
  height: number,
  progress: number,
): void {
  const clamped = Math.max(0, Math.min(1, progress));
  g.clear();
  g.roundRect(0, 0, width, height, height / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.4 });
  const fillW = Math.round((width - 4) * clamped);
  if (fillW > 2) {
    g.roundRect(2, 2, fillW, height - 4, (height - 4) / 2).fill(color.green);
  }
}

/** 格式化 D8 加速按钮文案：剩余 < 30 分钟写「▶ 立即完成」，否则写「▶ −30 分钟」。 */
export function formatSpeedUpLabel(remainingMs: number): string {
  return remainingMs < SPEEDUP_INSTANT_THRESHOLD_MS ? '▶ 立即完成' : `▶ ${MINUS_SIGN}30 分钟`;
}

function formatCancelLabel(refundFen: number): string {
  return `按住 退 ${formatCardMoney(refundFen)}`;
}

function populateConstructionInfo(
  content: Container,
  width: number,
  info: ConstructionInspectInfo,
): {
  readonly bar: Graphics;
  readonly barWidth: number;
  readonly timeText: ReturnType<typeof createText>;
} {
  const title = createBubbleTitle(info.title);
  title.position.set(space.m, space.m);
  const barWidth = width - space.m * 2;
  const bar = new Graphics();
  redrawGreenProgressBar(bar, barWidth, 12, info.progress);
  bar.position.set(space.m, 38);
  const remainSec = Math.max(0, Math.ceil(info.remainingMs / 1_000));
  const timeText = createText(
    `⏱ ${formatCountdown(remainSec)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  timeText.label = 'construction-remaining-text';
  timeText.position.set(space.m, 56);
  content.addChild(title, bar, timeText);
  return { bar, barWidth, timeText };
}

function createSpeedUpButton(params: {
  readonly spec: AdButtonRenderSpec;
  readonly width: number;
  readonly y: number;
  readonly onPress: () => void;
}): Container {
  const wrap = new Container();
  wrap.label = 'construction-speedup-wrap';
  wrap.position.set(space.m, params.y);
  const btn = createActionButton({
    label: params.spec.label,
    variant: params.spec.variant,
    width: params.width,
    height: size.minTouch,
    disabled: params.spec.disabled,
    loading: params.spec.loading,
    fontSize: params.spec.compactFont ? fontSize.xs : fontSize.caption,
    onPress: params.onPress,
  });
  btn.label = 'construction-speedup-button';
  stopPointerDown(btn);
  wrap.addChild(btn);
  if (params.spec.showOfflineBadge) {
    const off = createOfflineBadge(16);
    off.label = 'construction-speedup-offline-badge';
    off.position.set(params.width - 12, -4);
    wrap.addChild(off);
  }
  return wrap;
}

interface ConstructionBubbleState {
  readonly content: Container;
  readonly bar: Graphics;
  readonly barWidth: number;
  readonly timeText: ReturnType<typeof createText>;
  readonly cancelBtn: HoldButtonHandle;
  readonly btnW: number;
  readonly btnY: number;
  readonly onSpeedUp: () => void;
  speedBtn: Container;
  speedUpTouchpoint: AdTouchpointSnapshot | null;
  lastRemainingMs: number;
  lastSpeedSpecKey: string;
  lastRemainSec: number;
  lastProgressBucket: number;
}

function syncSpeedUpButton(st: ConstructionBubbleState): void {
  const spec = resolveSpeedUpButtonSpec(st.lastRemainingMs, st.speedUpTouchpoint);
  const nextKey = JSON.stringify(spec);
  if (nextKey === st.lastSpeedSpecKey) return;
  st.lastSpeedSpecKey = nextKey;
  st.content.removeChild(st.speedBtn);
  st.speedBtn.destroy({ children: true });
  st.speedBtn = createSpeedUpButton({
    spec,
    width: st.btnW,
    y: st.btnY,
    onPress: st.onSpeedUp,
  });
  st.content.addChild(st.speedBtn);
}

function applyConstructionProgressPatch(
  st: ConstructionBubbleState,
  patch: ConstructionProgressPatch,
): void {
  st.lastRemainingMs = patch.remainingMs;
  const nextBucket = Math.round(patch.progress * 100);
  if (nextBucket !== st.lastProgressBucket) {
    st.lastProgressBucket = nextBucket;
    redrawGreenProgressBar(st.bar, st.barWidth, 12, patch.progress);
  }
  const nextSec = Math.max(0, Math.ceil(patch.remainingMs / 1_000));
  if (nextSec !== st.lastRemainSec) {
    st.lastRemainSec = nextSec;
    st.timeText.text = `⏱ ${formatCountdown(nextSec)}`;
  }
  syncSpeedUpButton(st);
  st.cancelBtn.setText(formatCancelLabel(patch.estimatedCancelRefund));
}

function mountCancelHoldButton(params: {
  readonly content: Container;
  readonly info: ConstructionInspectInfo;
  readonly width: number;
  readonly y: number;
  readonly initialProgress: number;
  readonly disabledOffline: boolean;
  readonly onConfirmCancel: (constructionId: number) => void;
}): HoldButtonHandle {
  const cancelBtn = createHoldButton({
    name: 'construction-cancel-hold-button',
    text: params.disabledOffline
      ? '需联网取消'
      : formatCancelLabel(params.info.estimatedCancelRefund),
    width: params.width,
    initialProgress: params.initialProgress,
    disabled: params.disabledOffline,
    onConfirmed: () => {
      params.onConfirmCancel(params.info.constructionId);
    },
  });
  const x = space.m * 2 + params.width;
  cancelBtn.view.position.set(x, params.y);
  params.content.addChild(cancelBtn.view);
  if (params.disabledOffline) {
    const off = createOfflineBadge(18);
    off.label = 'construction-cancel-offline-badge';
    off.position.set(x + params.width - 14, params.y - 4);
    params.content.addChild(off);
  }
  return cancelBtn;
}

function buildConstructionBubbleState(
  info: ConstructionInspectInfo,
  callbacks: ConstructionBubbleCallbacks,
  options: {
    readonly initialHoldProgress: number;
    readonly cancelDisabledOffline: boolean;
    readonly speedUpTouchpoint: AdTouchpointSnapshot | null;
  },
): ConstructionBubbleState {
  const width = CONSTRUCTION_BUBBLE_WIDTH;
  const content = new Container();
  content.label = 'construction-bubble-content';
  const { bar, barWidth, timeText } = populateConstructionInfo(content, width, info);
  const btnW = Math.floor((width - space.m * 3) / 2);
  const btnY = CONSTRUCTION_BUBBLE_HEIGHT - size.minTouch - space.m;
  const onSpeedUp = () => {
    callbacks.onSpeedUpRequest?.(info.constructionId);
  };
  const initialSpec = resolveSpeedUpButtonSpec(info.remainingMs, options.speedUpTouchpoint);
  const speedBtn = createSpeedUpButton({
    spec: initialSpec,
    width: btnW,
    y: btnY,
    onPress: onSpeedUp,
  });
  content.addChild(speedBtn);
  const cancelBtn = mountCancelHoldButton({
    content,
    info,
    width: btnW,
    y: btnY,
    initialProgress: options.initialHoldProgress,
    disabledOffline: options.cancelDisabledOffline,
    onConfirmCancel: callbacks.onConfirmCancel,
  });
  return {
    content,
    bar,
    barWidth,
    timeText,
    cancelBtn,
    btnW,
    btnY,
    onSpeedUp,
    speedBtn,
    speedUpTouchpoint: options.speedUpTouchpoint,
    lastRemainingMs: info.remainingMs,
    lastSpeedSpecKey: JSON.stringify(initialSpec),
    lastRemainSec: Math.max(0, Math.ceil(info.remainingMs / 1_000)),
    lastProgressBucket: Math.round(info.progress * 100),
  };
}

/** 创建 D8 工地气泡内容：工程名、进度条、剩余时间、金色加速按钮与按住 1 秒取消按钮（边界线头断网置灰）。 */
export function createConstructionBubbleContent(
  info: ConstructionInspectInfo,
  callbacks: ConstructionBubbleCallbacks,
  options?: {
    readonly initialHoldProgress?: number;
    readonly cancelDisabledOffline?: boolean;
    readonly speedUpTouchpoint?: AdTouchpointSnapshot | null;
  },
): ConstructionBubbleContentHandle {
  const st = buildConstructionBubbleState(info, callbacks, {
    initialHoldProgress: options?.initialHoldProgress ?? 0,
    cancelDisabledOffline: Boolean(options?.cancelDisabledOffline),
    speedUpTouchpoint: options?.speedUpTouchpoint ?? null,
  });
  return {
    content: st.content,
    width: CONSTRUCTION_BUBBLE_WIDTH,
    height: CONSTRUCTION_BUBBLE_HEIGHT,
    step: (deltaMs) => {
      st.cancelBtn.step(deltaMs);
    },
    updateProgress: (patch) => {
      applyConstructionProgressPatch(st, patch);
    },
    updateSpeedUpTouchpoint(touchpoint) {
      st.speedUpTouchpoint = touchpoint;
      syncSpeedUpButton(st);
    },
    cancelHold: () => {
      st.cancelBtn.cancelHold();
    },
    getHoldProgress: () => st.cancelBtn.getHoldProgress(),
    destroy() {
      st.content.destroy({ children: true });
    },
  };
}

const LOAD_BAR_COLORS: Readonly<Record<TrafficLoadLevel, number>> = {
  smooth: color.green,
  busy: color.warningAmber,
  jammed: color.danger,
};

/** 负荷条：分色的界线和交通视图一致，超过容量时画满。 */
function drawLoadBar(width: number, height: number, loadRatioBps: number): Graphics {
  const ratio = Math.max(0, Math.min(1, loadRatioBps / BPS_SCALE));
  const g = new Graphics()
    .roundRect(0, 0, width, height, height / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.5 });
  const fillW = Math.max(ratio > 0 ? 8 : 0, Math.round((width - 4) * ratio));
  if (fillW > 2) {
    g.roundRect(2, 2, fillW, height - 4, (height - 4) / 2).fill(
      LOAD_BAR_COLORS[classifyTrafficLoad(loadRatioBps, BPS_SCALE)],
    );
  }
  return g;
}

function buildTransportInspectBubbleContent(params: {
  readonly label: string;
  readonly titleText: string;
  readonly loadRatioBps: number;
  readonly onPressFlow?: () => void;
}): BubbleContentResult {
  const width = 204;
  const height = 112;
  const content = new Container();
  content.label = params.label;

  const title = createBubbleTitle(params.titleText);
  title.position.set(space.m, space.m);

  const bar = drawLoadBar(width - space.m * 2, 12, params.loadRatioBps);
  bar.label = 'transport-load-bar';
  bar.position.set(space.m, 40);

  const loadPct = Math.round(Math.max(0, params.loadRatioBps) / 100);
  const loadLabel = createText(
    `负荷 ${String(loadPct)}%`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  loadLabel.position.set(space.m, 64);

  const flowBtn = createTrafficRouteButton('road-inspect-flow-button', params.onPressFlow);
  flowBtn.position.set(width - space.m - size.minTouch, height - space.m - size.minTouch);
  content.addChild(title, bar, loadLabel, flowBtn);
  return { content, width, height };
}

/** 创建 E3 路段检查气泡内容：道路等级、车道数与负荷条。 */
export function createRoadInspectBubbleContent(
  info: RoadInspectInfo,
  onPressFlow?: () => void,
): BubbleContentResult {
  const gradeName = resolveRoadGradeLabel(info.road.grade, info.road.elevated);
  return buildTransportInspectBubbleContent({
    label: 'road-inspect-bubble-content',
    titleText: `${gradeName} · ${String(info.lanes)} 车道`,
    loadRatioBps: info.loadRatioBps,
    onPressFlow,
  });
}

/** 创建匝道、立交的气泡内容：名字、车道数、最挤一段的负荷和车流按钮。 */
export function createFacilityInspectBubbleContent(
  info: FacilityInspectInfo,
  options: { readonly loadRatioBps?: number; readonly onPressFlow?: () => void } = {},
): BubbleContentResult {
  const lanes = info.facility.subtype === 'interchange' ? 4 : 2;
  return buildTransportInspectBubbleContent({
    label: 'facility-inspect-bubble-content',
    titleText: `${resolveRoadFacilityLabel(info.facility.subtype)} · ${String(lanes)} 车道`,
    loadRatioBps: options.loadRatioBps ?? 0,
    onPressFlow: options.onPressFlow,
  });
}
