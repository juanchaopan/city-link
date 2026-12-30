/**
 * B2 / B2b / B2c / B2d / B2e 离线收益弹窗卡片：
 * - 严格按设计第 1 节呈现标题（欢迎回来 / 网络恢复了）、副标题（离开了 / 断网了）、冻结小签、
 *   钱袋、滚动税额与 ×2 金印、维护费（−¥N）、过路费（已到账）、翻倍/延长按钮（含直接领取与用完灰态）和收下按钮；
 * - 支持初弹 800 ms 滚数、翻倍/延长 500 ms 滚数与 ×2 盖章、失败轻抖与收下等待确认变灰；
 * - 打开期间由半透明遮罩阻塞地图输入。
 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type {
  OfflineCardActionButtonState,
  OfflineCardViewModel,
} from '../../game/offline-card-model';
import { createActionButton, createOfflineBadge, createParchmentPanel } from '../components';
import { formatCardMoney, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawCommuteClockCarIcon } from './service-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const INTRO_ROLL_MS = 800;
const UPDATE_ROLL_MS = 500;
const STAMP_ANIM_MS = 220;
const SHAKE_ANIM_MS = 360;
const SHAKE_AMPLITUDE_PX = 6;
const CARD_MAX_WIDTH = 336;
const CARD_SIDE_MARGIN = 44;
const ACTION_BTN_HEIGHT = 46;
const ACTION_BTN_GAP = 10;
const FREE_BTN_GAP = 8;
const STAMP_ROTATION_RAD = 0.22;

export interface OfflineReturnCardCallbacks {
  readonly onPressDouble: () => void;
  readonly onPressExtend: () => void;
  readonly onPressCollect: () => void;
  readonly instant?: boolean;
}

export interface OfflineCardAnimationState {
  readonly visible: boolean;
  readonly displayedTaxAmount: number;
  readonly targetTaxAmount: number;
  readonly taxRollActive: boolean;
  readonly stampVisible: boolean;
  readonly shakingButton: 'double' | 'extend' | null;
  readonly shakeOffsetX: number;
}

export interface OfflineReturnCardHost {
  readonly view: Container;
  syncViewModel(vm: OfflineCardViewModel | null): void;
  step(deltaMs: number): void;
  getAnimationState(): OfflineCardAnimationState;
  destroy(): void;
}

function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return 1 - inv * inv * inv;
}

function isFreeStyleButton(btn: OfflineCardActionButtonState): boolean {
  return btn.mode === 'free_claim' || btn.disabledReason === 'limit_reached';
}

function drawIceCubeIcon(g: Graphics, cx: number, cy: number): void {
  g.roundRect(cx - 5.5, cy - 5.5, 11, 11, 2.4)
    .fill(color.skyTop)
    .stroke({ color: color.cyan, width: 1.2 });
  g.roundRect(cx - 3.5, cy - 3.5, 5, 4, 1).fill({ color: color.skyMid, alpha: 0.9 });
  g.rect(cx + 1.5, cy + 1, 2, 2.5).fill({ color: color.textPrimary, alpha: 0.6 });
}

function drawBigMoneyBag(): Container {
  const bag = new Container();
  bag.label = 'offline-card-money-bag';
  const g = new Graphics();
  g.ellipse(0, 22, 18, 5).fill({ color: color.brown, alpha: 0.16 });
  g.poly([-8, -22, 8, -22, 4.5, -13, -4.5, -13])
    .fill(color.gold)
    .stroke({ color: color.goldStroke, width: 1.5 });
  g.ellipse(0, 5, 19, 17.5).fill(color.gold).stroke({ color: color.goldStroke, width: 1.8 });
  g.ellipse(-5.5, -1, 7, 9).fill({ color: color.goldLight, alpha: 0.55 });
  g.roundRect(-6.5, -14.5, 13, 3.6, 1.8)
    .fill(color.warningAmber)
    .stroke({ color: color.brown, width: 1.1 });
  bag.addChild(g);

  const emblem = createText('¥', { fill: color.brown, fontSize: 19, fontWeight: 'bold' }, false);
  emblem.anchor.set(0.5, 0.5);
  emblem.position.set(0, 6);
  bag.addChild(emblem);
  return bag;
}

function createFreezeTagPill(text: string): Container {
  const pill = new Container();
  pill.label = 'offline-card-freeze-tag';
  const label = createText(
    text,
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const h = 22;
  const w = Math.ceil(label.width) + 26;
  const bg = new Graphics()
    .roundRect(0, 0, w, h, h / 2)
    .fill({ color: color.parchmentDark, alpha: 0.9 })
    .stroke({ color: color.parchmentBorder, width: 1.1 });
  drawIceCubeIcon(bg, 12, h / 2);
  label.anchor.set(0, 0.5);
  label.position.set(21, h / 2);
  pill.addChild(bg, label);
  return pill;
}

function createSubtitleRow(vm: OfflineCardViewModel, cardW: number, y: number): Container {
  const row = new Container();
  row.position.set(0, y);

  const subtitle = createText(
    vm.subtitleText,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  subtitle.label = 'offline-card-subtitle';
  subtitle.anchor.set(0, 0.5);

  const freezePill =
    vm.showFreezeTag && vm.freezeTagText ? createFreezeTagPill(vm.freezeTagText) : null;
  const gap = freezePill ? space.s : 0;
  const totalW = Math.ceil(subtitle.width) + gap + (freezePill ? Math.ceil(freezePill.width) : 0);
  const startX = Math.round((cardW - totalW) / 2);

  subtitle.position.set(startX, 11);
  row.addChild(subtitle);
  if (freezePill) {
    freezePill.position.set(startX + Math.ceil(subtitle.width) + gap, 0);
    row.addChild(freezePill);
  }
  return row;
}

function createDoubleStampBadge(): Container {
  const stamp = new Container();
  stamp.label = 'offline-card-double-stamp';
  const w = 44;
  const h = 28;
  const g = new Graphics()
    .roundRect(-w / 2, -h / 2 + 2, w, h, radius.s)
    .fill({ color: color.goldDark, alpha: 0.4 })
    .roundRect(-w / 2, -h / 2, w, h, radius.s)
    .fill(color.gold)
    .stroke({ color: color.brown, width: 1.8 })
    .roundRect(-w / 2 + 3, -h / 2 + 2, w - 6, 9, 4)
    .fill({ color: color.goldBright, alpha: 0.5 });
  const text = createText(
    '×2',
    { fill: color.brown, fontSize: fontSize.heading - 2, fontWeight: 'bold' },
    false,
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(0, 0);
  stamp.addChild(g, text);
  stamp.rotation = STAMP_ROTATION_RAD;
  return stamp;
}

function drawButtonShell(width: number, height: number, disabled: boolean): Graphics {
  const fill = disabled ? color.grayLight : color.gold;
  const highlight = disabled ? color.textPrimary : color.goldBright;
  const shadow = disabled ? color.gray : color.goldDark;
  const border = disabled ? color.grayBorder : color.goldStroke;
  const bodyH = height - 3;
  return new Graphics()
    .roundRect(0, 3, width, bodyH, radius.m)
    .fill(shadow)
    .roundRect(0, 0, width, bodyH, radius.m)
    .fill(fill)
    .stroke({ color: border, width: 2 })
    .roundRect(4, 3, Math.max(0, width - 8), Math.max(6, bodyH * 0.36), radius.s)
    .fill({ color: highlight, alpha: disabled ? 0.2 : 0.35 });
}

function drawPlayVideoBadge(g: Graphics, cx: number, cy: number, muted: boolean): void {
  const bg = muted ? color.grayText : color.brown;
  const tri = muted ? color.grayLight : color.goldBright;
  g.roundRect(cx - 10, cy - 7, 20, 14, 3.5).fill(bg);
  g.poly([cx - 3, cy - 4, cx + 5, cy, cx - 3, cy + 4]).fill(tri);
}

function drawBusySpinner(g: Graphics, cx: number, cy: number, strokeColor: number): void {
  const r = 7;
  g.circle(cx, cy, r).stroke({ color: strokeColor, width: 2.4, alpha: 0.28 });
  g.moveTo(cx, cy - r)
    .arc(cx, cy, r, -Math.PI / 2, Math.PI * 0.6)
    .stroke({ color: strokeColor, width: 2.4, cap: 'round' });
}

function createOptionalRemainingLabel(
  btn: OfflineCardActionButtonState,
  fill: number,
): ReturnType<typeof createText> | null {
  if (btn.busy || !btn.remainingText) return null;
  const sub = createText(
    btn.remainingText,
    { fill, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  sub.anchor.set(0, 0.5);
  return sub;
}

function populateFreeButtonContent(
  visual: Container,
  btn: OfflineCardActionButtonState,
  width: number,
  centerY: number,
): void {
  const muted = btn.disabled && !btn.busy;
  const primaryColor = muted ? color.grayText : color.brown;
  const mainLabel = createText(
    btn.label,
    { fill: primaryColor, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  mainLabel.anchor.set(0, 0.5);
  const subLabel = createOptionalRemainingLabel(btn, muted ? color.gray : color.brownMuted);
  const subW = subLabel ? Math.ceil(subLabel.width) + 8 : 0;
  const iconW = btn.busy ? 22 : 0;
  const contentW = iconW + Math.ceil(mainLabel.width) + subW;
  let cursorX = Math.max(12, Math.round((width - contentW) / 2));

  if (btn.busy) {
    const spin = new Graphics();
    drawBusySpinner(spin, cursorX + 7, centerY, primaryColor);
    visual.addChild(spin);
    cursorX += iconW;
  }
  mainLabel.position.set(cursorX, centerY);
  visual.addChild(mainLabel);
  if (subLabel) {
    subLabel.position.set(cursorX + Math.ceil(mainLabel.width) + 8, centerY + 0.5);
    visual.addChild(subLabel);
  }
}

function populateVideoButtonContent(
  visual: Container,
  btn: OfflineCardActionButtonState,
  width: number,
  centerY: number,
): void {
  const muted = btn.disabled && !btn.busy;
  const textColor = muted ? color.grayText : color.brown;
  const compact = width < 160 && btn.label.length > 6;
  const mainLabel = createText(
    btn.label,
    { fill: textColor, fontSize: compact ? fontSize.caption : fontSize.button, fontWeight: 'bold' },
    false,
  );
  mainLabel.anchor.set(0, 0.5);

  const iconW = btn.busy ? 20 : 24;
  const contentW = iconW + Math.ceil(mainLabel.width);
  const startX = Math.max(10, Math.round((width - contentW) / 2));
  const iconG = new Graphics();
  if (btn.busy) {
    drawBusySpinner(iconG, startX + 7, centerY, textColor);
  } else {
    drawPlayVideoBadge(iconG, startX + 10, centerY, muted);
  }
  visual.addChild(iconG);
  mainLabel.position.set(startX + iconW, centerY);
  visual.addChild(mainLabel);
}

function createOfflineCardActionButton(params: {
  readonly label: string;
  readonly state: OfflineCardActionButtonState;
  readonly width: number;
  readonly onPress: () => void;
}): ButtonContainer {
  const { state, width, onPress } = params;
  const height = Math.max(size.minTouch, ACTION_BTN_HEIGHT);
  const visual = new Container();
  const isGray = state.disabled && !state.busy;
  visual.addChild(drawButtonShell(width, height, isGray));

  const centerY = (height - 3) / 2;
  if (isFreeStyleButton(state)) {
    populateFreeButtonContent(visual, state, width, centerY);
  } else {
    populateVideoButtonContent(visual, state, width, centerY);
  }
  if (isGray) {
    visual.alpha = 0.85;
  }
  if (state.disabledReason === 'offline') {
    const offBadge = createOfflineBadge(18);
    offBadge.position.set(width - 14, -4);
    visual.addChild(offBadge);
  }

  const button = new ButtonContainer(visual);
  button.label = params.label;
  button.enabled = !state.disabled && !state.busy;
  button.hitArea = new Rectangle(0, 0, width, height);
  button.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  button.onPress.connect(() => {
    onPress();
  });
  return button;
}

function createTollsRow(tollsAmount: number, cardW: number, y: number): Container {
  const row = new Container();
  row.label = 'offline-card-tolls-row';
  row.position.set(0, y);

  const label = createText(
    `过路费 +${formatCardMoney(tollsAmount)} 已到账`,
    { fill: color.brown, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  label.label = 'offline-card-tolls';
  label.anchor.set(0, 0.5);

  const iconW = 20;
  const totalW = iconW + Math.ceil(label.width);
  const startX = Math.round((cardW - totalW) / 2);
  const icon = new Graphics();
  drawCommuteClockCarIcon(icon, startX + 8, 9, 0.72, false);
  label.position.set(startX + iconW, 10);
  row.addChild(icon, label);
  return row;
}

function computeActionAreaLayout(vm: OfflineCardViewModel): {
  readonly stacked: boolean;
  readonly rows: number;
  readonly height: number;
} {
  const showDouble = vm.doubleButton.visible;
  const showExtend = vm.extendButton.visible;
  if (!showDouble && !showExtend) {
    return { stacked: false, rows: 0, height: 0 };
  }
  const stacked =
    showDouble &&
    showExtend &&
    (isFreeStyleButton(vm.doubleButton) || isFreeStyleButton(vm.extendButton));
  const rows = stacked ? 2 : 1;
  const height = rows === 2 ? ACTION_BTN_HEIGHT * 2 + FREE_BTN_GAP : ACTION_BTN_HEIGHT;
  return { stacked, rows, height };
}

function computeCardHeight(vm: OfflineCardViewModel): number {
  let y = 42 + space.m; // header + top pad
  y += 22 + 12; // subtitle row
  y += 48 + 8; // money bag
  y += 44 + 4; // hero tax number
  if (vm.showMaintenance) y += 20;
  if (vm.showTolls) y += 22;
  y += 14; // gap before buttons
  const actions = computeActionAreaLayout(vm);
  if (actions.height > 0) {
    y += actions.height + ACTION_BTN_GAP;
  }
  y += ACTION_BTN_HEIGHT + space.l; // collect button + bottom pad
  return y;
}

interface MountedCardRefs {
  readonly root: Container;
  readonly taxText: ReturnType<typeof createText>;
  readonly stamp: Container | null;
  readonly cardW: number;
  readonly taxCenterY: number;
  readonly doubleBtn: ButtonContainer | null;
  readonly extendBtn: ButtonContainer | null;
  readonly doubleBaseX: number;
  readonly extendBaseX: number;
}

function positionStampBesideTax(
  stamp: Container | null,
  taxText: ReturnType<typeof createText>,
  cardW: number,
  taxCenterY: number,
): void {
  if (!stamp) return;
  const halfW = Math.ceil(taxText.width) / 2;
  const x = Math.min(cardW - 30, Math.round(cardW / 2 + halfW + 26));
  stamp.position.set(x, taxCenterY - 8);
}

interface MountedActionButtonsResult {
  readonly doubleBtn: ButtonContainer | null;
  readonly extendBtn: ButtonContainer | null;
  readonly doubleBaseX: number;
  readonly extendBaseX: number;
  readonly nextY: number;
}

interface MountActionButtonsParams {
  readonly panelView: Container;
  readonly vm: OfflineCardViewModel;
  readonly contentPadding: number;
  readonly contentWidth: number;
  readonly startY: number;
  readonly callbacks: OfflineReturnCardCallbacks;
}

function mountSideBySideActionButtons(
  params: MountActionButtonsParams,
): MountedActionButtonsResult {
  const { panelView, vm, contentPadding, contentWidth, startY, callbacks } = params;
  const halfW = Math.floor((contentWidth - ACTION_BTN_GAP) / 2);
  const doubleBtn = createOfflineCardActionButton({
    label: 'offline-card-double-btn',
    state: vm.doubleButton,
    width: halfW,
    onPress: callbacks.onPressDouble,
  });
  const doubleBaseX = contentPadding;
  doubleBtn.position.set(doubleBaseX, startY);

  const extendBtn = createOfflineCardActionButton({
    label: 'offline-card-extend-btn',
    state: vm.extendButton,
    width: contentWidth - halfW - ACTION_BTN_GAP,
    onPress: callbacks.onPressExtend,
  });
  const extendBaseX = contentPadding + halfW + ACTION_BTN_GAP;
  extendBtn.position.set(extendBaseX, startY);
  panelView.addChild(doubleBtn, extendBtn);
  return {
    doubleBtn,
    extendBtn,
    doubleBaseX,
    extendBaseX,
    nextY: startY + ACTION_BTN_HEIGHT + ACTION_BTN_GAP,
  };
}

function mountActionButtonsInCard(params: MountActionButtonsParams): MountedActionButtonsResult {
  const { panelView, vm, contentPadding, contentWidth, startY, callbacks } = params;
  const layout = computeActionAreaLayout(vm);
  if (vm.doubleButton.visible && vm.extendButton.visible && !layout.stacked) {
    return mountSideBySideActionButtons(params);
  }
  let doubleBtn: ButtonContainer | null = null;
  let extendBtn: ButtonContainer | null = null;
  let y = startY;
  if (vm.doubleButton.visible) {
    doubleBtn = createOfflineCardActionButton({
      label: 'offline-card-double-btn',
      state: vm.doubleButton,
      width: contentWidth,
      onPress: callbacks.onPressDouble,
    });
    doubleBtn.position.set(contentPadding, y);
    panelView.addChild(doubleBtn);
    y += ACTION_BTN_HEIGHT + (vm.extendButton.visible ? FREE_BTN_GAP : ACTION_BTN_GAP);
  }
  if (vm.extendButton.visible) {
    extendBtn = createOfflineCardActionButton({
      label: 'offline-card-extend-btn',
      state: vm.extendButton,
      width: contentWidth,
      onPress: callbacks.onPressExtend,
    });
    extendBtn.position.set(contentPadding, y);
    panelView.addChild(extendBtn);
    y += ACTION_BTN_HEIGHT + ACTION_BTN_GAP;
  }
  return {
    doubleBtn,
    extendBtn,
    doubleBaseX: contentPadding,
    extendBaseX: contentPadding,
    nextY: y,
  };
}

function createBlockingScrim(metrics: UiLayoutMetrics): Graphics {
  const scrim = new Graphics()
    .rect(0, 0, metrics.width, metrics.height)
    .fill({ color: color.scrim, alpha: 0.56 });
  scrim.label = 'offline-return-card-scrim';
  scrim.eventMode = 'static';
  scrim.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  scrim.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  return scrim;
}

function populateCardAmounts(
  panelView: Container,
  vm: OfflineCardViewModel,
  displayedTaxAmount: number,
  cardW: number,
  startY: number,
) {
  let y = startY;
  panelView.addChild(createSubtitleRow(vm, cardW, y));
  y += 34;

  const bag = drawBigMoneyBag();
  bag.position.set(Math.round(cardW / 2), y + 24);
  panelView.addChild(bag);
  y += 56;

  const taxCenterY = y + 20;
  const taxText = createText(
    formatCardMoney(displayedTaxAmount),
    { fill: color.goldDark, fontSize: 36, fontWeight: 'bold' },
    false,
  );
  taxText.label = 'offline-card-tax-amount';
  taxText.anchor.set(0.5, 0.5);
  taxText.position.set(Math.round(cardW / 2), taxCenterY);
  panelView.addChild(taxText);

  const stamp = vm.doubled ? createDoubleStampBadge() : null;
  if (stamp) {
    positionStampBesideTax(stamp, taxText, cardW, taxCenterY);
    panelView.addChild(stamp);
  }
  y += 48;

  if (vm.showMaintenance) {
    const maint = createText(
      `维护费 ${MINUS_SIGN}${formatCardMoney(vm.maintenanceAmount)}`,
      { fill: color.grayText, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    maint.label = 'offline-card-maintenance';
    maint.anchor.set(0.5, 0);
    maint.position.set(Math.round(cardW / 2), y);
    panelView.addChild(maint);
    y += 20;
  }
  if (vm.showTolls) {
    panelView.addChild(createTollsRow(vm.tollsAmount, cardW, y));
    y += 22;
  }
  return { taxText, stamp, taxCenterY, nextY: y + 14 };
}

function buildOfflineCardNode(params: {
  readonly metrics: UiLayoutMetrics;
  readonly vm: OfflineCardViewModel;
  readonly displayedTaxAmount: number;
  readonly callbacks: OfflineReturnCardCallbacks;
}): MountedCardRefs {
  const { metrics, vm, displayedTaxAmount, callbacks } = params;
  const root = new Container();
  root.label = 'offline-return-card-overlay';
  root.addChild(createBlockingScrim(metrics));

  const cardW = Math.min(CARD_MAX_WIDTH, metrics.width - CARD_SIDE_MARGIN);
  const cardH = computeCardHeight(vm);
  const panel = createParchmentPanel({ title: vm.titleText, width: cardW, height: cardH });
  panel.view.label = 'offline-return-card-panel';
  panel.view.position.set(
    Math.round((metrics.width - cardW) / 2),
    Math.round((metrics.height - cardH) / 2),
  );
  root.addChild(panel.view);

  const amounts = populateCardAmounts(panel.view, vm, displayedTaxAmount, cardW, panel.contentTop);
  const buttons = mountActionButtonsInCard({
    panelView: panel.view,
    vm,
    contentPadding: panel.contentPadding,
    contentWidth: panel.contentWidth,
    startY: amounts.nextY,
    callbacks,
  });

  const collectBtn = createActionButton({
    label: '收下',
    variant: 'green',
    width: panel.contentWidth,
    height: ACTION_BTN_HEIGHT,
    disabled: vm.collectDisabled,
    onPress: callbacks.onPressCollect,
  });
  collectBtn.label = 'offline-card-collect-btn';
  collectBtn.position.set(panel.contentPadding, buttons.nextY);
  collectBtn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  panel.view.addChild(collectBtn);

  return {
    root,
    taxText: amounts.taxText,
    stamp: amounts.stamp,
    cardW,
    taxCenterY: amounts.taxCenterY,
    doubleBtn: buttons.doubleBtn,
    extendBtn: buttons.extendBtn,
    doubleBaseX: buttons.doubleBaseX,
    extendBaseX: buttons.extendBaseX,
  };
}

interface CardHostRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly callbacks: OfflineReturnCardCallbacks;
  readonly view: Container;
  mounted: MountedCardRefs | null;
  lastClaimId: string | null;
  lastDoubled: boolean;
  lastShakeNonce: number;
  rollFromTax: number;
  rollTargetTax: number;
  displayedTax: number;
  rollElapsedMs: number;
  rollDurationMs: number;
  stampElapsedMs: number;
  stampAnimating: boolean;
  shakingButton: 'double' | 'extend' | null;
  shakeElapsedMs: number;
  shakeOffsetX: number;
}

function clearMountedCard(rt: CardHostRuntime): void {
  if (rt.mounted) {
    rt.mounted.root.destroy({ children: true });
    rt.mounted = null;
  }
  rt.view.removeChildren();
  rt.lastClaimId = null;
  rt.lastDoubled = false;
  rt.lastShakeNonce = 0;
  rt.rollElapsedMs = 0;
  rt.rollDurationMs = 0;
  rt.stampAnimating = false;
  rt.shakingButton = null;
  rt.shakeElapsedMs = 0;
  rt.shakeOffsetX = 0;
}

function applyTaxRollTarget(
  rt: CardHostRuntime,
  taxAmount: number,
  isNewClaim: boolean,
  instant: boolean,
): void {
  if (isNewClaim) {
    rt.rollFromTax = instant ? taxAmount : 0;
    rt.rollTargetTax = taxAmount;
    rt.displayedTax = rt.rollFromTax;
    rt.rollElapsedMs = 0;
    rt.rollDurationMs = instant ? 0 : INTRO_ROLL_MS;
    rt.stampAnimating = false;
    return;
  }
  if (taxAmount === rt.rollTargetTax) return;
  rt.rollFromTax = rt.displayedTax;
  rt.rollTargetTax = taxAmount;
  rt.rollElapsedMs = 0;
  rt.rollDurationMs = instant ? 0 : UPDATE_ROLL_MS;
  if (instant) rt.displayedTax = taxAmount;
}

function updateRollTargets(rt: CardHostRuntime, vm: OfflineCardViewModel): void {
  const isNewClaim = rt.lastClaimId !== vm.claimId;
  const instant = Boolean(rt.callbacks.instant);
  applyTaxRollTarget(rt, vm.taxAmount, isNewClaim, instant);
  if (!isNewClaim && !rt.lastDoubled && vm.doubled && !instant) {
    rt.stampAnimating = true;
    rt.stampElapsedMs = 0;
  }
  if (vm.shakeFeedback && vm.shakeFeedback.nonce !== rt.lastShakeNonce) {
    rt.lastShakeNonce = vm.shakeFeedback.nonce;
    rt.shakingButton = vm.shakeFeedback.button;
    rt.shakeElapsedMs = 0;
    rt.shakeOffsetX = 0;
  }
  rt.lastClaimId = vm.claimId;
  rt.lastDoubled = vm.doubled;
}

function syncCardViewModel(rt: CardHostRuntime, vm: OfflineCardViewModel | null): void {
  if (!vm) {
    clearMountedCard(rt);
    return;
  }
  updateRollTargets(rt, vm);
  if (rt.mounted) {
    rt.mounted.root.destroy({ children: true });
    rt.mounted = null;
    rt.view.removeChildren();
  }
  rt.mounted = buildOfflineCardNode({
    metrics: rt.metrics,
    vm,
    displayedTaxAmount: rt.displayedTax,
    callbacks: rt.callbacks,
  });
  if (rt.stampAnimating && rt.mounted.stamp) {
    rt.mounted.stamp.scale.set(1.55, 1.55);
  }
  rt.view.addChild(rt.mounted.root);
}

function stepTaxRoll(rt: CardHostRuntime, deltaMs: number): void {
  if (!rt.mounted || rt.rollDurationMs <= 0) return;
  rt.rollElapsedMs = Math.min(rt.rollDurationMs, rt.rollElapsedMs + deltaMs);
  const ratio = easeOutCubic(rt.rollElapsedMs / rt.rollDurationMs);
  const nextVal = Math.round(rt.rollFromTax + (rt.rollTargetTax - rt.rollFromTax) * ratio);
  if (nextVal !== rt.displayedTax) {
    rt.displayedTax = nextVal;
    rt.mounted.taxText.text = formatCardMoney(nextVal);
    positionStampBesideTax(
      rt.mounted.stamp,
      rt.mounted.taxText,
      rt.mounted.cardW,
      rt.mounted.taxCenterY,
    );
  }
  if (rt.rollElapsedMs >= rt.rollDurationMs) {
    rt.displayedTax = rt.rollTargetTax;
    rt.rollDurationMs = 0;
  }
}

function stepStampAnim(rt: CardHostRuntime, deltaMs: number): void {
  if (!rt.stampAnimating || !rt.mounted?.stamp) return;
  rt.stampElapsedMs = Math.min(STAMP_ANIM_MS, rt.stampElapsedMs + deltaMs);
  const sc = 1.55 - 0.55 * easeOutCubic(rt.stampElapsedMs / STAMP_ANIM_MS);
  rt.mounted.stamp.scale.set(sc, sc);
  if (rt.stampElapsedMs >= STAMP_ANIM_MS) rt.stampAnimating = false;
}

function stepButtonShake(rt: CardHostRuntime, deltaMs: number): void {
  if (!rt.shakingButton || !rt.mounted) return;
  rt.shakeElapsedMs = Math.min(SHAKE_ANIM_MS, rt.shakeElapsedMs + deltaMs);
  const t = rt.shakeElapsedMs / SHAKE_ANIM_MS;
  rt.shakeOffsetX =
    t >= 1 ? 0 : Math.round(Math.sin(t * Math.PI * 4) * SHAKE_AMPLITUDE_PX * (1 - t));
  const targetBtn = rt.shakingButton === 'double' ? rt.mounted.doubleBtn : rt.mounted.extendBtn;
  const baseX = rt.shakingButton === 'double' ? rt.mounted.doubleBaseX : rt.mounted.extendBaseX;
  if (targetBtn) targetBtn.x = baseX + rt.shakeOffsetX;
  if (t >= 1) {
    rt.shakingButton = null;
    rt.shakeOffsetX = 0;
  }
}

function stepStampAndShake(rt: CardHostRuntime, deltaMs: number): void {
  stepStampAnim(rt, deltaMs);
  stepButtonShake(rt, deltaMs);
}

/** 创建离线收益卡片宿主。 */
export function createOfflineReturnCardHost(
  metrics: UiLayoutMetrics,
  callbacks: OfflineReturnCardCallbacks,
): OfflineReturnCardHost {
  const view = new Container();
  view.label = 'offline-return-card-layer';

  const rt: CardHostRuntime = {
    metrics,
    callbacks,
    view,
    mounted: null,
    lastClaimId: null,
    lastDoubled: false,
    lastShakeNonce: 0,
    rollFromTax: 0,
    rollTargetTax: 0,
    displayedTax: 0,
    rollElapsedMs: 0,
    rollDurationMs: 0,
    stampElapsedMs: 0,
    stampAnimating: false,
    shakingButton: null,
    shakeElapsedMs: 0,
    shakeOffsetX: 0,
  };

  return {
    view,
    syncViewModel: (vm) => {
      syncCardViewModel(rt, vm);
    },
    step(deltaMs) {
      if (deltaMs <= 0 || !rt.mounted) return;
      stepTaxRoll(rt, deltaMs);
      stepStampAndShake(rt, deltaMs);
    },
    getAnimationState: () => ({
      visible: rt.mounted !== null,
      displayedTaxAmount: rt.displayedTax,
      targetTaxAmount: rt.rollTargetTax,
      taxRollActive: rt.rollDurationMs > 0,
      stampVisible: rt.mounted?.stamp !== null && rt.mounted !== null,
      shakingButton: rt.shakingButton,
      shakeOffsetX: rt.shakeOffsetX,
    }),
    destroy() {
      clearMountedCard(rt);
      view.destroy({ children: true });
    },
  };
}
