import type { DemolishPreview } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { MapInspectResult } from '../../game/build-controller';
import type { ReadonlyRoadRenderSnapshot } from '../../game/city-sim-bridge';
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
export type RoadInspectInfo = Extract<MapInspectResult, { kind: 'road' }>;
export type IntersectionInspectInfo = Extract<MapInspectResult, { kind: 'intersection' }>;

export interface ConstructionBubbleCallbacks {
  readonly onSpeedUpRequest?: (constructionId: number) => void;
  readonly onConfirmCancel: (constructionId: number) => void;
}

export interface ConstructionBubbleContentHandle {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
  step(deltaMs: number): void;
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

function drawGreenProgressBar(width: number, height: number, progress: number): Graphics {
  const clamped = Math.max(0, Math.min(1, progress));
  const g = new Graphics()
    .roundRect(0, 0, width, height, height / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.4 });
  const fillW = Math.round((width - 4) * clamped);
  if (fillW > 2) {
    g.roundRect(2, 2, fillW, height - 4, (height - 4) / 2).fill(color.green);
  }
  return g;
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
  getHoldProgress(): number;
}

function createHoldCancelButton(params: {
  readonly width: number;
  readonly refundFen: number;
  readonly initialHoldProgress: number;
  readonly onConfirmed: () => void;
}): HoldCancelButtonHandle {
  const { width, refundFen, onConfirmed } = params;
  const view = new Container();
  view.label = 'construction-cancel-hold-button';
  const bg = new Graphics();

  let holdElapsedMs =
    Math.max(0, Math.min(1, params.initialHoldProgress)) * CANCEL_HOLD_DURATION_MS;
  let holding = false;
  let triggered = false;
  drawHoldCancelButtonVisual(bg, width, size.minTouch, holdElapsedMs / CANCEL_HOLD_DURATION_MS);

  const label = createText(
    `按住 退 ${formatCardMoney(refundFen)}`,
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(width / 2, (size.minTouch - 3) / 2);
  view.addChild(bg, label);
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, size.minTouch);

  const resetHold = () => {
    holding = false;
    if (triggered) return;
    holdElapsedMs = 0;
    drawHoldCancelButtonVisual(bg, width, size.minTouch, 0);
  };
  view.on('pointerdown', (e) => {
    e.stopPropagation();
    if (triggered) return;
    holding = true;
    holdElapsedMs = 0;
    drawHoldCancelButtonVisual(bg, width, size.minTouch, 0);
  });
  view.on('pointerup', resetHold);
  view.on('pointerupoutside', resetHold);
  view.on('pointercancel', resetHold);

  return {
    view,
    step(deltaMs) {
      if (!holding || triggered) return;
      holdElapsedMs = Math.min(CANCEL_HOLD_DURATION_MS, holdElapsedMs + Math.max(0, deltaMs));
      drawHoldCancelButtonVisual(bg, width, size.minTouch, holdElapsedMs / CANCEL_HOLD_DURATION_MS);
      if (holdElapsedMs >= CANCEL_HOLD_DURATION_MS) {
        holding = false;
        triggered = true;
        onConfirmed();
      }
    },
    getHoldProgress: () => holdElapsedMs / CANCEL_HOLD_DURATION_MS,
  };
}

function populateConstructionInfo(
  content: Container,
  width: number,
  info: ConstructionInspectInfo,
): void {
  const title = createText(
    info.title,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m, space.m);
  const bar = drawGreenProgressBar(width - space.m * 2, 12, info.progress);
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
}

/** 创建 D8 工地气泡内容：工程名、进度条、剩余时间、金色加速按钮与按住 1 秒取消按钮。 */
export function createConstructionBubbleContent(
  info: ConstructionInspectInfo,
  callbacks: ConstructionBubbleCallbacks,
  options?: { readonly initialHoldProgress?: number },
): ConstructionBubbleContentHandle {
  const width = 266;
  const height = 140;
  const content = new Container();
  content.label = 'construction-bubble-content';
  populateConstructionInfo(content, width, info);

  const btnW = Math.floor((width - space.m * 3) / 2);
  const btnY = height - size.minTouch - space.m;
  const speedBtn = createActionButton({
    label: formatSpeedUpLabel(info.remainingMs),
    variant: 'gold',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.caption,
    onPress: () => {
      callbacks.onSpeedUpRequest?.(info.constructionId);
    },
  });
  speedBtn.label = 'construction-speedup-button';
  speedBtn.position.set(space.m, btnY);
  stopDown(speedBtn);

  const cancelBtn = createHoldCancelButton({
    width: btnW,
    refundFen: info.estimatedCancelRefund,
    initialHoldProgress: options?.initialHoldProgress ?? 0,
    onConfirmed: () => {
      callbacks.onConfirmCancel(info.constructionId);
    },
  });
  cancelBtn.view.position.set(space.m * 2 + btnW, btnY);
  content.addChild(speedBtn, cancelBtn.view);

  return {
    content,
    width,
    height,
    step: (deltaMs) => {
      cancelBtn.step(deltaMs);
    },
    getHoldProgress: () => cancelBtn.getHoldProgress(),
    destroy() {
      content.destroy({ children: true });
    },
  };
}

function resolveRoadGradeLabel(grade: string, elevated: boolean): string {
  if (grade === 'two_lane') return '两车道';
  if (grade === 'four_lane') return '四车道';
  return elevated ? '高架高速' : '高速公路';
}

function resolveSingleRoadDemolishTitle(
  roadSegmentIds: readonly number[],
  snapshot: ReadonlyRoadRenderSnapshot | null,
): string {
  if (roadSegmentIds.length > 1) return `已选 ${String(roadSegmentIds.length)} 段路`;
  const seg = snapshot?.roads.find((r) => r.id === roadSegmentIds[0]);
  return seg ? resolveRoadGradeLabel(seg.grade, seg.elevated) : '路段';
}

/** 计算 D9 / D9b 拆除气泡标题。 */
export function resolveDemolishBubbleTitle(
  preview: DemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
): string {
  const rCount = preview.roadSegmentIds.length;
  const bCount = preview.buildingIds.length;
  const fCount = preview.facilityIds.length;
  const kinds = (rCount > 0 ? 1 : 0) + (bCount > 0 ? 1 : 0) + (fCount > 0 ? 1 : 0);
  if (kinds !== 1) return `已选 ${String(rCount + bCount + fCount)} 项`;
  if (bCount > 0) return bCount === 1 ? '住宅 + 分区' : `已选 ${String(bCount)} 栋楼`;
  if (rCount > 0) return resolveSingleRoadDemolishTitle(preview.roadSegmentIds, snapshot);
  return fCount === 1 ? '交通设施' : `已选 ${String(fCount)} 处设施`;
}

/** 创建 D9 / D9b 拆除选中气泡内容：标题、受影响失路楼栋数与人口、红色「拆」按钮。 */
export function createDemolishBubbleContent(
  preview: DemolishPreview,
  snapshot: ReadonlyRoadRenderSnapshot | null,
  onConfirmDemolish: () => void,
): BubbleContentResult {
  const width = 204;
  const content = new Container();
  content.label = 'demolish-bubble-content';

  const title = createText(
    resolveDemolishBubbleTitle(preview, snapshot),
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.label = 'demolish-bubble-title';
  title.position.set(space.m, space.m);
  content.addChild(title);

  let cursorY = 38;
  const affectedBuildings = preview.disconnectedBuildingCount;
  const affectedPop = preview.totalAffectedPopulation;
  if (affectedBuildings > 0 || affectedPop > 0) {
    const parts: string[] = [];
    if (affectedBuildings > 0) parts.push(`🏠 失路 ×${String(affectedBuildings)}`);
    if (affectedPop > 0) parts.push(`👥 ${String(affectedPop)}`);
    const impact = createText(
      parts.join('  '),
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    impact.label = 'demolish-impact-text';
    impact.position.set(space.m, cursorY);
    content.addChild(impact);
    cursorY += 24;
  }

  const btnW = width - space.m * 2;
  const confirmBtn = createActionButton({
    label: '拆',
    variant: 'danger',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.title,
    disabled: !preview.canConfirm,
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

/** 创建 E3 路段检查气泡内容：道路等级、车道数与负荷条。 */
export function createRoadInspectBubbleContent(
  info: RoadInspectInfo,
  onPressFlow?: () => void,
): BubbleContentResult {
  const width = 204;
  const height = 112;
  const content = new Container();
  content.label = 'road-inspect-bubble-content';

  const gradeName = resolveRoadGradeLabel(info.road.grade, info.road.elevated);
  const title = createText(
    `${gradeName} · ${String(info.lanes)} 车道`,
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m, space.m);
  content.addChild(title);

  const bar = drawLoadBar(width - space.m * 2, 12, info.loadRatioBps);
  bar.position.set(space.m, 40);
  content.addChild(bar);

  const loadPct = Math.round(Math.max(0, Math.min(100, info.loadRatioBps / 100)));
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
  if (onPressFlow) {
    flowBtn.onPress.connect(() => {
      onPressFlow();
    });
  }
  content.addChild(flowBtn);

  return { content, width, height };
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
