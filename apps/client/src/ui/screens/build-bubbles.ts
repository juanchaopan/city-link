import type { BuildingType } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type DemolishPreview,
  type FacilityDemolishPreview,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import type { MapInspectResult } from '../../game/build-controller';
import {
  type ReadonlyRoadRenderSnapshot,
  resolveFacilityDisplayName,
} from '../../game/city-sim-bridge';
import { createActionButton } from '../components';
import { formatCardMoney, formatCountdown, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawIntersectionGlyph } from './build-icons';

const { color, fontSize, radius, size, space } = tokens;

/** D8 工地取消按钮长按确认时长（毫秒）。 */
export const CANCEL_HOLD_DURATION_MS = 1_000;
const SPEEDUP_INSTANT_THRESHOLD_MS = 30 * 60 * 1_000;

export type ConstructionInspectInfo = Extract<MapInspectResult, { kind: 'construction' }>;
export type FacilityInspectInfo = Extract<MapInspectResult, { kind: 'facility' }>;
export type RoadInspectInfo = Extract<MapInspectResult, { kind: 'road' }>;
export type IntersectionInspectInfo = Extract<MapInspectResult, { kind: 'intersection' }>;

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
  cancelHold(): void;
  getHoldProgress(): number;
  destroy(): void;
}

export interface BubbleContentResult {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
}

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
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

function drawHoldCancelButtonVisual(
  g: Graphics,
  width: number,
  height: number,
  progress01: number,
): void {
  const clamped = Math.max(0, Math.min(1, progress01));
  const bevel = 3;
  const bodyH = height - bevel;
  g.clear();
  g.roundRect(0, bevel, width, bodyH, radius.m).fill(color.dangerBorder);
  g.roundRect(0, 0, width, bodyH, radius.m)
    .fill(color.dangerLight)
    .stroke({ color: color.dangerBorder, width: 1.8 });

  const innerW = Math.round((width - 4) * clamped);
  if (innerW > 2) {
    g.roundRect(2, 2, innerW, bodyH - 4, Math.max(4, radius.m - 2)).fill(color.danger);
  }
  g.roundRect(4, 3, Math.max(0, width - 8), Math.max(6, bodyH * 0.34), radius.s).fill({
    color: color.textPrimary,
    alpha: 0.22,
  });
}

/** 格式化 D8 加速按钮文案：剩余 < 30 分钟写「▶ 立即完成」，否则写「▶ −30 分钟」。 */
export function formatSpeedUpLabel(remainingMs: number): string {
  return remainingMs < SPEEDUP_INSTANT_THRESHOLD_MS ? '▶ 立即完成' : `▶ ${MINUS_SIGN}30 分钟`;
}

interface HoldCancelButtonHandle {
  readonly view: Container;
  step(deltaMs: number): void;
  updateRefund(refundFen: number): void;
  cancelHold(): void;
  getHoldProgress(): number;
}

interface HoldButtonState {
  readonly view: Container;
  readonly bg: Graphics;
  readonly label: ReturnType<typeof createText>;
  readonly width: number;
  readonly onConfirmed: () => void;
  holdElapsedMs: number;
  holding: boolean;
  activePointerId: number | null;
  triggered: boolean;
  lastRefundFen: number;
}

function resetHoldButtonState(st: HoldButtonState): void {
  st.holding = false;
  st.activePointerId = null;
  if (st.triggered) return;
  st.holdElapsedMs = 0;
  drawHoldCancelButtonVisual(st.bg, st.width, size.minTouch, 0);
}

function bindHoldButtonEvents(st: HoldButtonState): void {
  const onPointerEnd = (e: FederatedPointerEvent) => {
    if (!st.holding) return;
    if (st.activePointerId !== null && e.pointerId !== st.activePointerId) return;
    resetHoldButtonState(st);
  };
  st.view.on('pointerdown', (e: FederatedPointerEvent) => {
    e.stopPropagation();
    if (st.triggered || st.holding) return;
    st.activePointerId = e.pointerId;
    st.holding = true;
    st.holdElapsedMs = 0;
    drawHoldCancelButtonVisual(st.bg, st.width, size.minTouch, 0);
  });
  st.view.on('pointerup', onPointerEnd);
  st.view.on('pointerupoutside', onPointerEnd);
  st.view.on('pointercancel', onPointerEnd);
  st.view.on('pointerout', onPointerEnd);
  st.view.on('pointerleave', onPointerEnd);
}

function stepHoldButtonState(st: HoldButtonState, deltaMs: number): void {
  if (!st.holding || st.triggered) return;
  st.holdElapsedMs = Math.min(CANCEL_HOLD_DURATION_MS, st.holdElapsedMs + Math.max(0, deltaMs));
  drawHoldCancelButtonVisual(
    st.bg,
    st.width,
    size.minTouch,
    st.holdElapsedMs / CANCEL_HOLD_DURATION_MS,
  );
  if (st.holdElapsedMs >= CANCEL_HOLD_DURATION_MS) {
    st.holding = false;
    st.activePointerId = null;
    st.triggered = true;
    st.onConfirmed();
  }
}

function createHoldCancelButton(params: {
  readonly width: number;
  readonly refundFen: number;
  readonly initialHoldProgress: number;
  readonly onConfirmed: () => void;
}): HoldCancelButtonHandle {
  const { width, onConfirmed } = params;
  const view = new Container();
  view.label = 'construction-cancel-hold-button';
  const bg = new Graphics();
  const initialMs = Math.max(0, Math.min(1, params.initialHoldProgress)) * CANCEL_HOLD_DURATION_MS;
  drawHoldCancelButtonVisual(bg, width, size.minTouch, initialMs / CANCEL_HOLD_DURATION_MS);

  const label = createText(
    `按住 退 ${formatCardMoney(params.refundFen)}`,
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(width / 2, (size.minTouch - 3) / 2);
  view.addChild(bg, label);
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, size.minTouch);

  const st: HoldButtonState = {
    view,
    bg,
    label,
    width,
    onConfirmed,
    holdElapsedMs: initialMs,
    holding: false,
    activePointerId: null,
    triggered: false,
    lastRefundFen: params.refundFen,
  };
  bindHoldButtonEvents(st);

  return {
    view,
    step: (deltaMs) => {
      stepHoldButtonState(st, deltaMs);
    },
    updateRefund(refundFen) {
      if (refundFen === st.lastRefundFen) return;
      st.lastRefundFen = refundFen;
      label.text = `按住 退 ${formatCardMoney(refundFen)}`;
    },
    cancelHold: () => {
      resetHoldButtonState(st);
    },
    getHoldProgress: () => st.holdElapsedMs / CANCEL_HOLD_DURATION_MS,
  };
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
  const title = createText(
    info.title,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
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
  readonly label: string;
  readonly width: number;
  readonly y: number;
  readonly onPress: () => void;
}): ButtonContainer {
  const btn = createActionButton({
    label: params.label,
    variant: 'gold',
    width: params.width,
    height: size.minTouch,
    fontSize: fontSize.caption,
    onPress: params.onPress,
  });
  btn.label = 'construction-speedup-button';
  btn.position.set(space.m, params.y);
  stopDown(btn);
  return btn;
}

interface ConstructionBubbleState {
  readonly content: Container;
  readonly bar: Graphics;
  readonly barWidth: number;
  readonly timeText: ReturnType<typeof createText>;
  readonly cancelBtn: HoldCancelButtonHandle;
  readonly btnW: number;
  readonly btnY: number;
  readonly onSpeedUp: () => void;
  speedBtn: ButtonContainer;
  lastSpeedLabel: string;
  lastRemainSec: number;
  lastProgressBucket: number;
}

function applyConstructionProgressPatch(
  st: ConstructionBubbleState,
  patch: ConstructionProgressPatch,
): void {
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
  const nextSpeedLabel = formatSpeedUpLabel(patch.remainingMs);
  if (nextSpeedLabel !== st.lastSpeedLabel) {
    st.lastSpeedLabel = nextSpeedLabel;
    st.content.removeChild(st.speedBtn);
    st.speedBtn.destroy({ children: true });
    st.speedBtn = createSpeedUpButton({
      label: nextSpeedLabel,
      width: st.btnW,
      y: st.btnY,
      onPress: st.onSpeedUp,
    });
    st.content.addChild(st.speedBtn);
  }
  st.cancelBtn.updateRefund(patch.estimatedCancelRefund);
}

function buildConstructionBubbleState(
  info: ConstructionInspectInfo,
  callbacks: ConstructionBubbleCallbacks,
  initialHoldProgress: number,
): ConstructionBubbleState {
  const width = 266;
  const height = 140;
  const content = new Container();
  content.label = 'construction-bubble-content';
  const { bar, barWidth, timeText } = populateConstructionInfo(content, width, info);
  const btnW = Math.floor((width - space.m * 3) / 2);
  const btnY = height - size.minTouch - space.m;
  const onSpeedUp = () => {
    callbacks.onSpeedUpRequest?.(info.constructionId);
  };
  const initialSpeedLabel = formatSpeedUpLabel(info.remainingMs);
  const speedBtn = createSpeedUpButton({
    label: initialSpeedLabel,
    width: btnW,
    y: btnY,
    onPress: onSpeedUp,
  });
  const cancelBtn = createHoldCancelButton({
    width: btnW,
    refundFen: info.estimatedCancelRefund,
    initialHoldProgress,
    onConfirmed: () => {
      callbacks.onConfirmCancel(info.constructionId);
    },
  });
  cancelBtn.view.position.set(space.m * 2 + btnW, btnY);
  content.addChild(speedBtn, cancelBtn.view);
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
    lastSpeedLabel: initialSpeedLabel,
    lastRemainSec: Math.max(0, Math.ceil(info.remainingMs / 1_000)),
    lastProgressBucket: Math.round(info.progress * 100),
  };
}

/** 创建 D8 工地气泡内容：工程名、进度条、剩余时间、金色加速按钮与按住 1 秒取消按钮。 */
export function createConstructionBubbleContent(
  info: ConstructionInspectInfo,
  callbacks: ConstructionBubbleCallbacks,
  options?: { readonly initialHoldProgress?: number },
): ConstructionBubbleContentHandle {
  const st = buildConstructionBubbleState(info, callbacks, options?.initialHoldProgress ?? 0);
  return {
    content: st.content,
    width: 266,
    height: 140,
    step: (deltaMs) => {
      st.cancelBtn.step(deltaMs);
    },
    updateProgress: (patch) => {
      applyConstructionProgressPatch(st, patch);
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

function resolveRoadGradeLabel(grade: string, elevated: boolean): string {
  if (grade === 'two_lane') return '两车道';
  if (grade === 'four_lane') return '四车道';
  return elevated ? '高架高速' : '高速公路';
}

/** 按选中的段数写标题：一条路上选了两段也算两段，只选一段时写道路等级。 */
function resolveRoadDemolishTitle(
  sections: NonNullable<DemolishPreview['roadSections']>,
  snapshot: ReadonlyRoadRenderSnapshot | null,
): string {
  if (sections.length > 1) return `已选 ${String(sections.length)} 段路`;
  const road = snapshot?.roads.find(({ id }) => id === sections[0]?.roadId);
  return road ? resolveRoadGradeLabel(road.grade, road.elevated) : '路段';
}

const BUILDING_TYPE_LABELS: Record<BuildingType, string> = {
  residential: '住宅',
  commercial: '商业',
  industrial: '工业',
  agricultural: '农业',
};

function resolveSingleBuildingDemolishTitle(
  buildingId: number | undefined,
  snapshot: ReadonlyRoadRenderSnapshot | null,
): string {
  const bld =
    buildingId !== undefined ? snapshot?.buildings.find((b) => b.id === buildingId) : null;
  const prefix = bld ? BUILDING_TYPE_LABELS[bld.type] : '建筑';
  return `${prefix} + 分区`;
}

function resolveSingleFacilityLabel(subtype: string | undefined): string {
  if (subtype === 'ramp') return '高速匝道';
  if (subtype === 'interchange') return '高速立交';
  return '交通设施';
}

function resolveFacilityDemolishTitle(
  facilityIds: readonly number[],
  snapshot: ReadonlyRoadRenderSnapshot | null,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  if (facilityPreview?.valid && facilityPreview.facility) {
    return resolveFacilityDisplayName(facilityPreview.facility, BALANCE_CONFIG_V1);
  }
  if (facilityIds.length !== 1) return `已选 ${String(facilityIds.length)} 处设施`;
  const fac = snapshot?.facilities.find((f) => f.id === facilityIds[0]);
  if (fac) return resolveFacilityDisplayName(fac, BALANCE_CONFIG_V1);
  return resolveSingleFacilityLabel(undefined);
}

function resolveZoneOnlyDemolishTitle(
  zonePreview: ZoneOrBuildingDemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
): string {
  const bCount = zonePreview.buildingIds.length;
  const zCount = zonePreview.zoneTiles.length;
  if (bCount === 1) {
    return resolveSingleBuildingDemolishTitle(zonePreview.buildingIds[0], snapshot);
  }
  if (bCount > 1) {
    return zCount > 0
      ? `已选 ${String(bCount)} 栋楼 · ${String(zCount)} 格分区`
      : `已选 ${String(bCount)} 栋楼`;
  }
  return `取消分区 · ${String(zCount)} 格`;
}

function resolveNonZoneDemolishTitle(
  preview: DemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  extraZoneCount: number,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  const roadSections = preview.roadSections ?? [];
  const rCount = roadSections.length;
  const bCount = preview.buildingIds.length;
  const fCount = preview.facilityIds.length;
  const zOnly = bCount === 0 ? extraZoneCount : 0;
  const kinds = Number(rCount > 0) + Number(bCount > 0) + Number(fCount > 0) + Number(zOnly > 0);
  if (kinds !== 1) return `已选 ${String(rCount + bCount + fCount + zOnly)} 项`;
  if (bCount > 0) {
    return bCount === 1
      ? resolveSingleBuildingDemolishTitle(preview.buildingIds[0], snapshot)
      : `已选 ${String(bCount)} 栋楼`;
  }
  if (rCount > 0) return resolveRoadDemolishTitle(roadSections, snapshot);
  return resolveFacilityDemolishTitle(preview.facilityIds, snapshot, facilityPreview);
}

/** 计算 D9 / D9b 拆除气泡标题（支持路段、设施、单栋「楼 + 分区」与批量框选分区/楼）。 */
export function resolveDemolishBubbleTitle(
  preview: DemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  const hasRoadOrFac = preview.roadSegmentIds.length > 0 || preview.facilityIds.length > 0;
  if (zonePreview?.valid && !hasRoadOrFac) {
    return resolveZoneOnlyDemolishTitle(zonePreview, snapshot);
  }
  const extraZones = zonePreview?.valid ? zonePreview.zoneTiles.length : 0;
  return resolveNonZoneDemolishTitle(preview, snapshot, extraZones, facilityPreview);
}

function formatFacilityImpactLine(
  facImpact: NonNullable<FacilityDemolishPreview['impact']>,
): string | null {
  const parts: string[] = [];
  if (facImpact.affectedBuildingCount > 0) {
    parts.push(`🏠 影响 ×${String(facImpact.affectedBuildingCount)}`);
  }
  if (facImpact.affectedZoneTileCount > 0) {
    parts.push(`📐 ${String(facImpact.affectedZoneTileCount)} 格`);
  }
  if (facImpact.affectedPopulation > 0) {
    parts.push(`👥 ${String(facImpact.affectedPopulation)}`);
  }
  return parts.length > 0 ? parts.join('  ') : null;
}

function formatDemolishImpactLine(
  preview: DemolishPreview,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): string | null {
  const facImpact = facilityPreview?.valid ? facilityPreview.impact : undefined;
  if (facImpact) return formatFacilityImpactLine(facImpact);
  const parts: string[] = [];
  const affectedBuildings = preview.disconnectedBuildingCount;
  const affectedPop = Math.max(preview.totalAffectedPopulation, zonePreview?.affectedCount ?? 0);
  if (affectedBuildings > 0) parts.push(`🏠 失路 ×${String(affectedBuildings)}`);
  if (affectedPop > 0) parts.push(`👥 ${String(affectedPop)}`);
  return parts.length > 0 ? parts.join('  ') : null;
}

/** 创建 D9 / D9b 拆除选中气泡内容：标题、受影响失路/失覆楼栋与分区数、红色「拆」按钮。 */
export function createDemolishBubbleContent(
  preview: DemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  onConfirmDemolish: () => void,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): BubbleContentResult {
  const titleText = resolveDemolishBubbleTitle(preview, snapshot, zonePreview, facilityPreview);
  const title = createText(
    titleText,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'demolish-bubble-title';
  const impactLine = formatDemolishImpactLine(preview, zonePreview, facilityPreview);
  const impact = impactLine
    ? createText(
        impactLine,
        { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
        false,
      )
    : null;
  const minContentW = Math.max(Math.ceil(title.width), impact ? Math.ceil(impact.width) : 0);
  const width = Math.max(204, minContentW + space.m * 2);
  const content = new Container();
  content.label = 'demolish-bubble-content';

  title.position.set(space.m, space.m);
  content.addChild(title);

  let cursorY = 38;
  if (impact) {
    impact.label = 'demolish-impact-text';
    impact.position.set(space.m, cursorY);
    content.addChild(impact);
    cursorY += 24;
  }

  const btnW = width - space.m * 2;
  const canConfirm =
    preview.canConfirm || Boolean(zonePreview?.canConfirm) || Boolean(facilityPreview?.canConfirm);
  const confirmBtn = createActionButton({
    label: '拆',
    variant: 'danger',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.title,
    disabled: !canConfirm,
    onPress: onConfirmDemolish,
  });
  confirmBtn.label = 'demolish-confirm-button';
  confirmBtn.position.set(space.m, cursorY + 2);
  stopDown(confirmBtn);
  content.addChild(confirmBtn);

  return { content, width, height: cursorY + size.minTouch + space.m + 2 };
}

function drawLoadBar(width: number, height: number, loadRatioBps: number): Graphics {
  const ratio = Math.max(0, Math.min(1, loadRatioBps / 10_000));
  const fillColor = ratio >= 0.8 ? color.danger : ratio >= 0.5 ? color.warningAmber : color.green;
  const g = new Graphics()
    .roundRect(0, 0, width, height, height / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.5 });
  const fillW = Math.max(ratio > 0 ? 8 : 0, Math.round((width - 4) * ratio));
  if (fillW > 2) {
    g.roundRect(2, 2, fillW, height - 4, (height - 4) / 2).fill(fillColor);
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

  const title = createText(
    params.titleText,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m, space.m);
  content.addChild(title);

  const bar = drawLoadBar(width - space.m * 2, 12, params.loadRatioBps);
  bar.position.set(space.m, 40);
  content.addChild(bar);

  const loadPct = Math.round(Math.max(0, Math.min(100, params.loadRatioBps / 100)));
  const loadLabel = createText(
    `负荷 ${String(loadPct)}%`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  loadLabel.position.set(space.m, 64);
  content.addChild(loadLabel);

  const flowBtnVisual = new Container();
  const dim = size.minTouch;
  const g = new Graphics()
    .roundRect(0, 0, dim, dim, radius.m)
    .fill(color.cyan)
    .stroke({ color: color.navyDark, width: 1.8 });
  g.moveTo(10, 28)
    .lineTo(22, 16)
    .lineTo(34, 24)
    .stroke({ color: color.goldBright, width: 2.4, cap: 'round', join: 'round' });
  g.circle(12, 28, 3).fill(color.textPrimary);
  g.circle(34, 24, 3).fill(color.textPrimary);
  flowBtnVisual.addChild(g);

  const flowBtn = new ButtonContainer(flowBtnVisual);
  flowBtn.label = 'road-inspect-flow-button';
  flowBtn.position.set(width - space.m - dim, height - space.m - dim);
  flowBtn.hitArea = new Rectangle(0, 0, dim, dim);
  stopDown(flowBtn);
  if (params.onPressFlow) {
    const onPressFlow = params.onPressFlow;
    flowBtn.onPress.connect(() => {
      onPressFlow();
    });
  }
  content.addChild(flowBtn);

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

/** 创建已建匝道/立交设施检查气泡内容（对齐 ui-map.md 第 7 节：车道与负荷条 + 车流按钮）。 */
export function createFacilityInspectBubbleContent(
  info: FacilityInspectInfo,
  onPressFlow?: () => void,
): BubbleContentResult {
  const isInterchange = info.facility.subtype === 'interchange';
  const name = resolveSingleFacilityLabel(info.facility.subtype);
  const lanes = isInterchange ? 4 : 2;
  return buildTransportInspectBubbleContent({
    label: 'facility-inspect-bubble-content',
    titleText: `${name} · ${String(lanes)} 车道`,
    loadRatioBps: 0,
    onPressFlow,
  });
}

/** 创建 E8 路口检查气泡内容：当前红绿灯/环岛状态 + 付费切换按钮（资金不足置灰）。 */
export function createIntersectionBubbleContent(
  info: IntersectionInspectInfo,
  onToggle: (tileIndex: number) => void,
): BubbleContentResult {
  const width = 216;
  const height = 104;
  const content = new Container();
  content.label = 'intersection-bubble-content';

  const isSignal = info.intersection.kind === 'signal';
  const currentName = isSignal ? '红绿灯' : '环岛';
  const targetName = isSignal ? '环岛' : '红绿灯';

  const icon = new Graphics();
  drawIntersectionGlyph(icon, 22, 24, info.intersection.kind);
  content.addChild(icon);

  const title = createText(
    currentName,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.position.set(38, 14);
  content.addChild(title);

  const btnW = width - space.m * 2;
  const toggleBtn = createActionButton({
    label: `换成 ${targetName} · ${formatCardMoney(info.toggleCost)}`,
    variant: 'cyan',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.caption,
    disabled: !info.canAffordToggle,
    onPress: () => {
      onToggle(info.tileIndex);
    },
  });
  toggleBtn.label = 'intersection-toggle-button';
  toggleBtn.position.set(space.m, 48);
  stopDown(toggleBtn);
  content.addChild(toggleBtn);

  return { content, width, height };
}
