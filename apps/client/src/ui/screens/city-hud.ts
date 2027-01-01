import { splitGraphemes } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { GameClockSnapshot } from '../../game/game-clock';
import {
  type CityScreenState,
  computeProtectionDaysLeft,
  type ConnectionStatus,
  formatMaintenanceMessage,
  type SatisfactionTier,
} from '../../game/start-flow';
import { drawBorderSproutIcon } from '../../render/border-overlay-draw';
import {
  createMaintenanceWrenchIcon,
  createOfflineBadge,
  createSyncPendingBadge,
  resolveTopBarY,
} from '../components';
import {
  formatCountdown,
  formatGameTimeHM,
  formatPopulation,
  formatTopMoney,
  SATISFACTION_META,
} from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createCityBottomDock, DOCK_CIRCLE_DIAMETER, DOCK_TOTAL_HEIGHT } from './city-dock';
import { drawHourglassIcon } from './economy-icons';
import {
  createOnboardingSkipButton,
  ONBOARDING_SKIP_BTN_HEIGHT,
  ONBOARDING_SKIP_BTN_WIDTH,
  type OnboardingTargetRect,
} from './onboarding-draw';
import type { UiLayoutMetrics } from './types';
import { drawSatisfactionFaceGlyph } from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const HUD_BADGE_DIAMETER = 48;
const HUD_BADGE_OFFSET_X = 42;
const HUD_PLATE_HEIGHT = 44;
const HUD_PLATE_PAD_LEFT = 14;
const HUD_PLATE_PAD_RIGHT = 8;
const HUD_SPROUT_GAP = 6;
const HUD_OFFLINE_DIAMETER = 20;
const HUD_OFFLINE_GAP = 6;
const ROW2_PILL_HEIGHT = 28;
const ROW2_PILL_GAP = 6;
const SIDE_BUTTON_SIZE = size.minTouch;
const SIDE_BUTTON_GAP = 10;
const MAINTENANCE_BAR_HEIGHT = 34;
const MAINTENANCE_ICON_SIZE = 18;
const MAINTENANCE_RIGHT_RESERVE = 60;
const MAINTENANCE_MIN_WIDTH = 180;
/** 顶栏可升级徽章金色脉冲呼吸周期（毫秒）。 */
export const LEVEL_BADGE_GLOW_PERIOD_MS = 1_400;

export type CityStatusIndicator = 'none' | 'offline' | 'pending_sync';

export interface CityHudPlateLayout {
  readonly topY: number;
  readonly leftX: number;
  readonly plateX: number;
  readonly plateY: number;
  readonly plateW: number;
  readonly plateH: number;
  readonly nameMaxWidth: number;
}

export interface MaintenanceBannerLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HudAnchorPoint {
  readonly x: number;
  readonly y: number;
}

export type CityHudOnboardingTarget =
  'build_button' | 'level_badge' | 'mail_button' | 'skip_button';

export interface CityHudCallbacks {
  readonly onPressLevel?: (anchor: HudAnchorPoint) => void;
  readonly onPressTime?: (anchor: HudAnchorPoint) => void;
  readonly onPressMoney?: (anchor: HudAnchorPoint) => void;
  readonly onPressPopulation?: (anchor: HudAnchorPoint) => void;
  readonly onPressSatisfaction?: (anchor: HudAnchorPoint) => void;
  readonly onPressMail?: () => void;
  readonly onPressSkipOnboarding?: () => void;
  readonly onPressMyCities?: () => void;
  readonly onPressBuild?: () => void;
  readonly onPressView?: () => void;
  readonly onPressRegion?: () => void;
  readonly onPressOverview?: () => void;
}

export interface CityHudHandle {
  readonly view: Container;
  readonly structureKey: string;
  readonly row2BottomY: number;
  getMoneyPillTargetPoint(): HudAnchorPoint;
  getOnboardingTargetRect(target: CityHudOnboardingTarget): OnboardingTargetRect | null;
  setOnboardingSkipVisible(visible: boolean): void;
  updateMoney(moneyFen: number): void;
  updateBankruptcy(inProtection: boolean, remainingSec: number): void;
  setPendingMoneySpinner(active: boolean): void;
  updateClock(clock: GameClockSnapshot): void;
  showMoneyFloat(text: string): void;
  step(deltaMs: number): void;
  setBadgeGlowProgress(phase01: number | null): void;
  setTrayFocusMode(trayOpen: boolean): void;
}

/** 按实测宽度以字素为单位截断文本并追加省略号，不拆分代理对或组合表情。 */
export function truncateTextToWidth(
  text: string,
  maxWidth: number,
  measure: (candidate: string) => number,
): string {
  if (maxWidth <= 0) return '';
  if (measure(text) <= maxWidth) return text;
  const ellipsis = '…';
  if (measure(ellipsis) > maxWidth) return '';

  const graphemes = splitGraphemes(text);
  let low = 0;
  let high = graphemes.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${graphemes.slice(0, mid).join('')}${ellipsis}`;
    if (measure(candidate) <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${graphemes.slice(0, low).join('')}${ellipsis}`;
}

/** 归一化当前联网状态：优先采用同步控制器上报的 connectionStatus，兼容旧 offline 布尔位。 */
export function resolveConnectionStatus(state: CityScreenState): ConnectionStatus {
  if (state.connectionStatus) return state.connectionStatus;
  return state.offline ? 'offline' : 'online';
}

/** 判定城市名右侧状态位：断网/维护显示断线图标，在线有待同步批次或上传中显示待同步标记。 */
export function resolveCityStatusIndicator(state: CityScreenState): CityStatusIndicator {
  const conn = resolveConnectionStatus(state);
  if (conn === 'offline' || conn === 'maintenance') {
    return 'offline';
  }
  if ((state.pendingBatchCount ?? 0) > 0 || Boolean(state.isSyncing)) {
    return 'pending_sync';
  }
  return 'none';
}

/** 计算顶栏应显示的新手保护期剩余天数：优先根据 `protectedUntil > now` 实时判定，到期归零自动隐藏。 */
export function resolveProtectionDaysLeft(state: CityScreenState, nowMs?: number): number {
  const effectiveNow = nowMs ?? state.clockNowMs;
  if (state.city.protectedUntil > 0 && effectiveNow !== undefined) {
    return computeProtectionDaysLeft(state.city.protectedUntil, effectiveNow);
  }
  return Math.max(0, state.protectionDaysLeft);
}

/** 顶部资金优先展示平滑过渡中的 displayMoney，缺失时回退至逻辑资金 money。 */
export function resolveDisplayMoney(state: CityScreenState): number {
  return state.displayMoney ?? state.money;
}

/** 计算顶栏城市名牌尺寸与城市名可用最大宽度，优先保障保护期嫩芽标与状态图标完整展示。 */
export function computeCityHudPlateLayout(
  metrics: UiLayoutMetrics,
  reserved: { sproutWidth: number; hasOffline: boolean; statusWidth?: number },
): CityHudPlateLayout {
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;
  const overlapsCapsule = metrics.capsuleRight > 0 && topY < metrics.capsuleBottom;
  const rightReserve = overlapsCapsule ? metrics.capsuleRight + space.s : space.s + 2;
  const maxRowW = Math.max(180, metrics.width - leftX - rightReserve);
  const plateX = leftX + HUD_BADGE_OFFSET_X;
  const plateW = Math.max(124, maxRowW - HUD_BADGE_OFFSET_X);

  let rightBudget = HUD_PLATE_PAD_RIGHT;
  if (reserved.sproutWidth > 0) {
    rightBudget += HUD_SPROUT_GAP + Math.ceil(reserved.sproutWidth);
  }
  const effectiveStatusW = reserved.statusWidth ?? (reserved.hasOffline ? HUD_OFFLINE_DIAMETER : 0);
  if (effectiveStatusW > 0) {
    const gap = reserved.sproutWidth > 0 ? HUD_OFFLINE_GAP : HUD_SPROUT_GAP;
    rightBudget += gap + Math.ceil(effectiveStatusW);
  }

  const nameMaxWidth = Math.max(40, plateW - HUD_PLATE_PAD_LEFT - rightBudget);
  return {
    topY,
    leftX,
    plateX,
    plateY: topY + 2,
    plateW,
    plateH: HUD_PLATE_HEIGHT,
    nameMaxWidth,
  };
}

/** 计算 N3 顶部维护条排布：位于第二行信息下方，右侧预留空间避让信封/我的城市竖列。 */
export function computeMaintenanceBannerLayout(
  metrics: UiLayoutMetrics,
  row2Y: number,
): MaintenanceBannerLayout {
  const x = space.s + 2;
  const y = row2Y + ROW2_PILL_HEIGHT + space.s;
  const width = Math.max(MAINTENANCE_MIN_WIDTH, metrics.width - x - MAINTENANCE_RIGHT_RESERVE);
  return { x, y, width, height: MAINTENANCE_BAR_HEIGHT };
}

function stopDownPropagation(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

/** 计算可升级徽章外圈脉冲强度（0..1，峰值在 phase = 0.5）。 */
export function computeLevelBadgeGlowIntensity(phase01: number): number {
  const clamped = ((phase01 % 1) + 1) % 1;
  return 0.5 - 0.5 * Math.cos(clamped * Math.PI * 2);
}

interface LevelBadgeHandle {
  readonly view: ButtonContainer;
  step(deltaMs: number): void;
  setGlowProgress(phase01: number | null): void;
}

/** 判定城市是否可升级（10 级满级返回 false，优先采用显式 canLevelUp，回退至 xp 阈值比较）。 */
export function resolveBadgeCanLevelUp(state: CityScreenState): boolean {
  if (state.city.level >= 10) return false;
  if (state.canLevelUp !== undefined) return state.canLevelUp;
  return state.xpForNextLevel > 0 && state.city.xp >= state.xpForNextLevel;
}

/** 按本级经验区间计算顶栏徽章金色环进度（0..1；10 级或已达升级门槛返回 1）。 */
export function computeBadgeProgress(level: number, xp: number, canLevelUp: boolean): number {
  if (level >= 10 || canLevelUp) return 1;
  const thresholds = BALANCE_CONFIG_V1.experience.levelThresholds;
  const currentLevelThreshold = thresholds[level - 1] ?? 0;
  const nextLevelThreshold = thresholds[level] ?? 0;
  const span = nextLevelThreshold - currentLevelThreshold;
  if (span <= 0) return 1;
  return Math.max(0, Math.min(1, (xp - currentLevelThreshold) / span));
}

function drawBadgeLevelPill(visual: Container, level: number, offlineBlocked: boolean): void {
  const r = HUD_BADGE_DIAMETER / 2;
  const lvLabel = createText(
    `Lv${String(level)}`,
    {
      fill: offlineBlocked ? color.grayText : color.brown,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  const pillW = Math.max(30, Math.ceil(lvLabel.width) + 8);
  const pillH = 16;
  const pillY = HUD_BADGE_DIAMETER - pillH + 2;
  visual.addChild(
    new Graphics()
      .roundRect(Math.round(r - pillW / 2), pillY, pillW, pillH, pillH / 2)
      .fill(offlineBlocked ? color.grayLight : color.gold)
      .stroke({ color: offlineBlocked ? color.grayBorder : color.brown, width: 1.2 }),
  );
  lvLabel.anchor.set(0.5, 0.5);
  lvLabel.position.set(r, pillY + pillH / 2);
  visual.addChild(lvLabel);
}

function drawLevelBadgeEmblem(
  visual: Container,
  params: { readonly level: number; readonly progress: number; readonly offlineBlocked: boolean },
): void {
  const { level, progress, offlineBlocked } = params;
  const r = HUD_BADGE_DIAMETER / 2;
  const isFull = progress >= 1;
  const palette = offlineBlocked
    ? {
        outer: color.gray,
        border: color.grayBorder,
        inner: color.grayText,
        skyA: color.grayLight,
        skyB: color.grayLight,
        arc: color.grayBorder,
      }
    : {
        outer: color.navyDark,
        border: color.navyBorder,
        inner: color.navySurface,
        skyA: color.skyHorizon,
        skyB: color.skyTop,
        arc: isFull ? color.goldBright : color.gold,
      };
  const g = new Graphics()
    .circle(r, r, r)
    .fill(palette.outer)
    .stroke({ color: palette.border, width: 3 })
    .circle(r, r, r - 4)
    .fill(palette.inner);
  g.rect(r - 10, r - 2, 5, 11).fill(palette.skyA);
  g.rect(r - 3, r - 8, 6, 17).fill(palette.skyB);
  g.rect(r + 5, r - 4, 5, 13).fill(palette.skyA);
  if (progress > 0) {
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + Math.PI * 2 * progress;
    g.moveTo(r + (r - 1.5) * Math.cos(startAngle), r + (r - 1.5) * Math.sin(startAngle))
      .arc(r, r, r - 1.5, startAngle, endAngle)
      .stroke({ color: palette.arc, width: isFull ? 3.5 : 3, cap: 'round' });
  }
  visual.addChild(g);
  drawBadgeLevelPill(visual, level, offlineBlocked);
}

function createBadgeGlowRing(r: number): Graphics {
  const glowRing = new Graphics();
  glowRing.label = 'city-level-badge-glow';
  glowRing
    .circle(r, r, r + 5)
    .fill({ color: color.goldBright, alpha: 0.42 })
    .circle(r, r, r + 2.5)
    .stroke({ color: color.starGold, width: 2.5 });
  glowRing.pivot.set(r, r);
  glowRing.position.set(r, r);
  return glowRing;
}

function createLevelBadge(
  state: CityScreenState,
  disconnected: boolean,
  onPress?: () => void,
): LevelBadgeHandle {
  const r = HUD_BADGE_DIAMETER / 2;
  const canLevelUp = resolveBadgeCanLevelUp(state);
  const progress = computeBadgeProgress(state.city.level, state.city.xp, canLevelUp);
  const offlineBlocked = canLevelUp && disconnected;

  const visual = new Container();
  const glowRing = canLevelUp && !offlineBlocked ? createBadgeGlowRing(r) : null;
  if (glowRing) visual.addChild(glowRing);
  drawLevelBadgeEmblem(visual, { level: state.city.level, progress, offlineBlocked });
  if (offlineBlocked) {
    visual.alpha = 0.88;
    const offBadge = createOfflineBadge(16);
    offBadge.label = 'city-level-offline-badge';
    offBadge.position.set(HUD_BADGE_DIAMETER - 13, -3);
    visual.addChild(offBadge);
  }

  let elapsedMs = 0;
  let frozenPhase: number | null = state.badgeGlowFrozenPhase ?? null;
  const applyGlow = (phase01: number) => {
    if (!glowRing) return;
    const intensity = computeLevelBadgeGlowIntensity(phase01);
    glowRing.alpha = 0.28 + intensity * 0.72;
    const sc = 0.96 + intensity * 0.1;
    glowRing.scale.set(sc, sc);
  };
  if (glowRing) applyGlow(frozenPhase ?? 0.5);

  const button = new ButtonContainer(visual);
  button.label = 'city-level-badge';
  button.hitArea = new Rectangle(0, 0, HUD_BADGE_DIAMETER, HUD_BADGE_DIAMETER);
  stopDownPropagation(button);
  if (onPress) button.onPress.connect(onPress);
  return {
    view: button,
    step(deltaMs) {
      if (!glowRing || frozenPhase !== null || deltaMs <= 0) return;
      elapsedMs = (elapsedMs + deltaMs) % LEVEL_BADGE_GLOW_PERIOD_MS;
      applyGlow(elapsedMs / LEVEL_BADGE_GLOW_PERIOD_MS);
    },
    setGlowProgress(phase01) {
      frozenPhase = phase01;
      if (phase01 !== null) applyGlow(phase01);
    },
  };
}

function createSproutTag(daysLeft: number): Container {
  const tag = new Container();
  tag.label = 'city-sprout-tag';
  const label = createText(
    `剩 ${String(daysLeft)} 天`,
    { fill: color.sproutText, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const iconPad = 18;
  const w = iconPad + Math.ceil(label.width) + 8;
  const h = 20;
  const bg = new Graphics()
    .roundRect(0, 0, w, h, h / 2)
    .fill({ color: color.sproutBg, alpha: 0.92 })
    .stroke({ color: color.sproutText, width: 1, alpha: 0.45 });
  drawBorderSproutIcon(bg, 10, h / 2 + 0.5, 0.85);
  tag.addChild(bg);
  label.position.set(iconPad, Math.round((h - label.height) / 2));
  tag.addChild(label);
  return tag;
}

interface TimeRowHandle {
  readonly view: ButtonContainer;
  update(clock: GameClockSnapshot): void;
}

function drawDayNightIcon(g: Graphics, isNight: boolean): void {
  g.clear();
  if (isNight) {
    g.circle(6, 6, 5).fill(color.moonBlue);
    g.circle(8.2, 4.8, 4.2).fill(color.navy);
  } else {
    g.circle(6, 6, 4.2).fill(color.sunGold);
    g.circle(6, 6, 5.5).stroke({ color: color.goldBright, width: 1, alpha: 0.7 });
  }
}

function createTimeRowButton(clock: GameClockSnapshot, onPress?: () => void): TimeRowHandle {
  const visual = new Container();
  const icon = new Graphics();
  drawDayNightIcon(icon, clock.isNight);
  icon.position.set(0, 2);
  visual.addChild(icon);

  let lastHM = formatGameTimeHM(clock);
  let lastIsNight = clock.isNight;
  const text = createText(
    lastHM,
    { fill: color.textSecondary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  text.position.set(16, 0);
  visual.addChild(text);

  const button = new ButtonContainer(visual);
  button.label = 'city-time-button';
  button.hitArea = new Rectangle(-4, -14, 74, size.minTouch);
  stopDownPropagation(button);
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }

  return {
    view: button,
    update(nextClock) {
      const nextHM = formatGameTimeHM(nextClock);
      if (nextHM !== lastHM) {
        lastHM = nextHM;
        text.text = nextHM;
      }
      if (nextClock.isNight !== lastIsNight) {
        lastIsNight = nextClock.isNight;
        drawDayNightIcon(icon, nextClock.isNight);
      }
    },
  };
}

export interface MoneyPillBankruptcyState {
  readonly inProtection: boolean;
  readonly remainingSec: number;
}

const MONEY_SPINNER_PERIOD_MS = 900;

export interface MoneyPillHandle {
  readonly view: ButtonContainer;
  getWidth(): number;
  update(moneyFen: number): void;
  updateBankruptcy(inProtection: boolean, remainingSec: number): void;
  setPendingSpinner(active: boolean): void;
  stepSpinner(deltaMs: number): void;
}

function createCoinMedallion(): Container {
  const coin = new Container();
  const coinR = ROW2_PILL_HEIGHT / 2;
  coin.addChild(
    new Graphics()
      .circle(coinR, coinR, coinR)
      .fill(color.gold)
      .stroke({ color: color.goldDark, width: 1.8 })
      .circle(coinR, coinR, coinR - 4)
      .stroke({ color: color.goldBright, width: 1.2 }),
  );
  const coinGlyph = createText(
    '¥',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  coinGlyph.anchor.set(0.5, 0.5);
  coinGlyph.position.set(coinR, coinR);
  coin.addChild(coinGlyph);
  return coin;
}

function createMoneyPlusBadge(): Container {
  const plusBtn = new Container();
  plusBtn.label = 'city-money-plus';
  plusBtn.addChild(
    new Graphics().circle(9, 9, 9).fill(color.gold).stroke({ color: color.brown, width: 1.4 }),
  );
  const plusGlyph = createText(
    '+',
    { fill: color.brown, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  plusGlyph.anchor.set(0.5, 0.5);
  plusGlyph.position.set(9, 8.5);
  plusBtn.addChild(plusGlyph);
  return plusBtn;
}

function buildBankruptcyCornerBadge(remainingSec: number): Container {
  const badge = new Container();
  badge.label = 'city-bankruptcy-badge';
  const text = createText(
    formatCountdown(remainingSec),
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  text.label = 'city-bankruptcy-countdown';
  const h = 18;
  const w = Math.ceil(text.width) + 24;
  const g = new Graphics()
    .roundRect(0, 0, w, h, h / 2)
    .fill(color.dangerDark)
    .stroke({ color: color.warningAmber, width: 1.2 });
  drawHourglassIcon(g, 10, h / 2, 0.72);
  text.anchor.set(0, 0.5);
  text.position.set(19, h / 2);
  badge.addChild(g, text);
  return badge;
}

function createBankruptcySlot(getPillWidth: () => number) {
  const slot = new Container();
  slot.label = 'city-bankruptcy-slot';
  let active = false;
  let lastCountdownStr = '';
  const reposition = () => {
    const child = slot.children[0];
    if (!child) return;
    child.position.set(
      Math.max(12, getPillWidth() - Math.ceil(child.width) + 4),
      ROW2_PILL_HEIGHT - 3,
    );
  };
  return {
    view: slot,
    reposition: () => {
      if (active) reposition();
    },
    update(nextActive: boolean, remainingSec: number) {
      active = nextActive;
      if (!nextActive) {
        lastCountdownStr = '';
        for (const ch of slot.removeChildren()) ch.destroy({ children: true });
        return;
      }
      const nextStr = formatCountdown(remainingSec);
      if (nextStr === lastCountdownStr && slot.children.length > 0) {
        reposition();
        return;
      }
      lastCountdownStr = nextStr;
      for (const ch of slot.removeChildren()) ch.destroy({ children: true });
      slot.addChild(buildBankruptcyCornerBadge(remainingSec));
      reposition();
    },
  };
}

function createPendingMoneySpinner(): Graphics {
  const spinner = new Graphics();
  spinner.label = 'city-money-pending-spinner';
  const r = 6;
  spinner.circle(0, 0, r).stroke({ color: color.goldLight, width: 2, alpha: 0.28 });
  spinner
    .moveTo(0, -r)
    .arc(0, 0, r, -Math.PI / 2, Math.PI * 0.65)
    .stroke({ color: color.goldBright, width: 2.2, cap: 'round' });
  spinner.visible = false;
  return spinner;
}

function layoutMoneyPillVisual(parts: {
  readonly bg: Graphics;
  readonly text: ReturnType<typeof createText>;
  readonly negArrow: Graphics | null;
  readonly pendingSpinner: Graphics;
  readonly plusBtn: Container;
  readonly button: ButtonContainer;
  readonly isNegative: boolean;
}): number {
  const { bg, text, negArrow, pendingSpinner, plusBtn, button, isNegative } = parts;
  text.position.set(ROW2_PILL_HEIGHT + 4, Math.round((ROW2_PILL_HEIGHT - text.height) / 2));
  let cursor = ROW2_PILL_HEIGHT + 4 + Math.ceil(text.width) + 4;
  if (negArrow) {
    negArrow.position.set(cursor, Math.round((ROW2_PILL_HEIGHT - 6) / 2));
    cursor += 11;
  }
  if (pendingSpinner.visible) {
    pendingSpinner.position.set(cursor + 7, Math.round(ROW2_PILL_HEIGHT / 2));
    cursor += 18;
  }
  plusBtn.position.set(cursor, Math.round((ROW2_PILL_HEIGHT - 18) / 2));
  const width = Math.max(88, cursor + 22);
  bg.clear()
    .roundRect(10, 0, width - 10, ROW2_PILL_HEIGHT, ROW2_PILL_HEIGHT / 2)
    .fill({ color: color.navy, alpha: 0.92 })
    .stroke({ color: isNegative ? color.grayBorder : color.gold, width: 1.5 });
  button.hitArea = new Rectangle(0, -8, width, size.minTouch);
  return width;
}

function createMoneyPillVisualParts(moneyFen: number, netIncomeNegative: boolean) {
  const visual = new Container();
  const bg = new Graphics();
  visual.addChild(bg, createCoinMedallion());
  const isNegative = moneyFen < 0;
  const text = createText(
    formatTopMoney(moneyFen),
    {
      fill: isNegative ? color.netNegGray : color.textPrimary,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
    },
    false,
  );
  text.label = 'city-money-text';
  const negArrow = netIncomeNegative ? new Graphics() : null;
  if (negArrow) {
    negArrow.label = 'city-net-negative-indicator';
    negArrow.poly([0, 0, 8, 0, 4, 6]).fill(color.netNegGray);
    visual.addChild(negArrow);
  }
  const pendingSpinner = createPendingMoneySpinner();
  const plusBtn = createMoneyPlusBadge();
  visual.addChild(text, pendingSpinner, plusBtn);
  return { visual, bg, text, negArrow, pendingSpinner, plusBtn };
}

function stepMoneySpinnerRotation(pendingSpinner: Graphics, deltaMs: number): void {
  if (!pendingSpinner.visible || deltaMs <= 0) return;
  pendingSpinner.rotation =
    (pendingSpinner.rotation + (deltaMs / MONEY_SPINNER_PERIOD_MS) * Math.PI * 2) % (Math.PI * 2);
}

/** 创建主界面与建造模式共用的顶部资金胶囊（负资变灰、破产角标挂沙漏倒计时、到账中数字与 + 之间转圈）。 */
export function createMoneyPill(
  moneyFen: number,
  netIncomeNegative: boolean,
  onPress?: () => void,
  bankruptcy?: MoneyPillBankruptcyState,
): MoneyPillHandle {
  const { visual, bg, text, negArrow, pendingSpinner, plusBtn } = createMoneyPillVisualParts(
    moneyFen,
    netIncomeNegative,
  );
  let lastText = text.text;
  let lastNegative = moneyFen < 0;
  let currentWidth = 0;
  const bankruptcySlot = createBankruptcySlot(() => currentWidth);
  visual.addChild(bankruptcySlot.view);

  const button = new ButtonContainer(visual);
  button.label = 'city-money-pill';
  stopDownPropagation(button);
  if (onPress) button.onPress.connect(onPress);

  const relayout = () => {
    currentWidth = layoutMoneyPillVisual({
      bg,
      text,
      negArrow,
      pendingSpinner,
      plusBtn,
      button,
      isNegative: lastNegative,
    });
    bankruptcySlot.reposition();
  };
  relayout();
  if (bankruptcy?.inProtection) bankruptcySlot.update(true, bankruptcy.remainingSec);

  return {
    view: button,
    getWidth: () => currentWidth,
    update(nextMoneyFen) {
      const formatted = formatTopMoney(nextMoneyFen);
      const nextNegative = nextMoneyFen < 0;
      if (formatted === lastText && nextNegative === lastNegative) return;
      lastText = formatted;
      lastNegative = nextNegative;
      text.text = formatted;
      text.style.fill = nextNegative ? color.netNegGray : color.textPrimary;
      relayout();
    },
    updateBankruptcy: (active, remainingSec) => {
      bankruptcySlot.update(active, remainingSec);
    },
    setPendingSpinner(active) {
      if (pendingSpinner.visible === active) return;
      pendingSpinner.visible = active;
      if (!active) pendingSpinner.rotation = 0;
      relayout();
    },
    stepSpinner: (deltaMs) => {
      stepMoneySpinnerRotation(pendingSpinner, deltaMs);
    },
  };
}

function createPopulationPill(
  population: number,
  onPress?: () => void,
): {
  readonly view: ButtonContainer;
  readonly width: number;
} {
  const visual = new Container();
  const r = ROW2_PILL_HEIGHT / 2;
  const text = createText(
    formatPopulation(population),
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const width = Math.max(54, ROW2_PILL_HEIGHT + Math.ceil(text.width) + 12);

  visual.addChild(
    new Graphics()
      .roundRect(10, 0, width - 10, ROW2_PILL_HEIGHT, r)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );
  // 紫色双人圆形图标
  const icon = new Graphics()
    .circle(r, r, r)
    .fill(color.gold)
    .stroke({ color: color.goldDark, width: 1.6 })
    .circle(r, r, r - 2.5)
    .fill(color.goldLight);
  icon.circle(r - 3.5, r - 2.5, 2.6).fill(color.populationBg);
  icon.roundRect(r - 7, r + 0.5, 7, 5, 2.5).fill(color.populationBg);
  icon.circle(r + 3.5, r - 2, 2.4).fill(color.populationPurple);
  icon.roundRect(r + 0.5, r + 1, 6.5, 4.5, 2).fill(color.populationPurple);
  visual.addChild(icon);

  text.position.set(ROW2_PILL_HEIGHT + 4, Math.round((ROW2_PILL_HEIGHT - text.height) / 2));
  visual.addChild(text);

  const button = new ButtonContainer(visual);
  button.label = 'city-population-pill';
  button.hitArea = new Rectangle(0, -8, width, size.minTouch);
  stopDownPropagation(button);
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return { view: button, width };
}

function createSatisfactionPill(
  tier: SatisfactionTier,
  onPress?: () => void,
): {
  readonly view: ButtonContainer;
  readonly width: number;
} {
  const meta = SATISFACTION_META[tier];
  const visual = new Container();
  const r = ROW2_PILL_HEIGHT / 2;
  const text = createText(
    meta.label,
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const width = Math.max(58, ROW2_PILL_HEIGHT + Math.ceil(text.width) + 10);

  visual.addChild(
    new Graphics()
      .roundRect(10, 0, width - 10, ROW2_PILL_HEIGHT, r)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );
  const face = new Graphics();
  drawSatisfactionFaceGlyph(face, r, r, r, tier);
  visual.addChild(face);

  text.position.set(ROW2_PILL_HEIGHT + 3, Math.round((ROW2_PILL_HEIGHT - text.height) / 2));
  visual.addChild(text);

  const button = new ButtonContainer(visual);
  button.label = 'city-satisfaction-pill';
  button.hitArea = new Rectangle(0, -8, width, size.minTouch);
  stopDownPropagation(button);
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return { view: button, width };
}

function drawMailCountBadge(
  visual: Container,
  dim: number,
  pendingMailCount: number,
  muted: boolean,
): void {
  const countStr = pendingMailCount > 99 ? '99+' : String(pendingMailCount);
  const badgeText = createText(
    countStr,
    {
      fill: muted ? color.grayLight : color.textPrimary,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  const badgeH = 20;
  const badgeW = Math.max(badgeH, Math.ceil(badgeText.width) + 8);
  const badge = new Container();
  badge.label = 'city-mail-badge';
  badge.addChild(
    new Graphics()
      .roundRect(0, 0, badgeW, badgeH, badgeH / 2)
      .fill(muted ? color.grayText : color.mailBadge)
      .stroke({ color: muted ? color.grayLight : color.textPrimary, width: 1.2 }),
  );
  badgeText.anchor.set(0.5, 0.5);
  badgeText.position.set(badgeW / 2, badgeH / 2);
  badge.addChild(badgeText);
  badge.position.set(dim - badgeW + 4, -5);
  visual.addChild(badge);
}

function drawMailButtonShell(dim: number, disabled: boolean): Graphics {
  const g = new Graphics()
    .roundRect(0, 0, dim, dim, radius.m)
    .fill(disabled ? color.gray : color.navySurface)
    .stroke({ color: disabled ? color.grayBorder : color.gold, width: 2 });
  g.roundRect(10, 14, 24, 16, 2.5).fill(disabled ? color.grayLight : color.parchment);
  g.moveTo(10, 15)
    .lineTo(22, 23)
    .lineTo(34, 15)
    .stroke({ color: disabled ? color.grayText : color.navySurface, width: 1.8 });
  return g;
}

function createSideMailButton(
  pendingMailCount: number,
  disconnected: boolean,
  onPress?: () => void,
  interactionLocked = false,
): ButtonContainer {
  const dim = SIDE_BUTTON_SIZE;
  const visual = new Container();
  const disabled = disconnected || interactionLocked;
  visual.addChild(drawMailButtonShell(dim, disabled));

  if (disabled) visual.alpha = 0.85;
  if (disconnected) {
    const offline = createOfflineBadge(18);
    offline.label = 'city-mail-offline-badge';
    offline.position.set(dim - 14, -4);
    visual.addChild(offline);
  } else if (pendingMailCount > 0) {
    drawMailCountBadge(visual, dim, pendingMailCount, interactionLocked);
  }

  const button = new ButtonContainer(visual);
  button.label = 'city-mail-button';
  button.enabled = !disabled;
  button.hitArea = new Rectangle(0, 0, dim, dim);
  stopDownPropagation(button);
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return button;
}

function createSideMyCitiesButton(
  onPress?: () => void,
  interactionLocked = false,
): ButtonContainer {
  const dim = SIDE_BUTTON_SIZE;
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, dim, dim, radius.m)
    .fill(interactionLocked ? color.gray : color.navySurface)
    .stroke({ color: interactionLocked ? color.grayBorder : color.gold, width: 2 });
  g.roundRect(10, 14, 11, 16, 2).fill(interactionLocked ? color.grayLight : color.parchment);
  g.roundRect(23, 14, 11, 16, 2).fill(interactionLocked ? color.grayBorder : color.parchmentDark);
  g.moveTo(22, 13)
    .lineTo(22, 31)
    .stroke({ color: interactionLocked ? color.grayText : color.navyDark, width: 2 });
  visual.addChild(g);
  if (interactionLocked) {
    visual.alpha = 0.85;
  }

  const button = new ButtonContainer(visual);
  button.label = 'city-my-cities-button';
  button.enabled = !interactionLocked;
  button.hitArea = new Rectangle(0, 0, dim, dim);
  stopDownPropagation(button);
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return button;
}

function createStatusBadgeForHud(state: CityScreenState): Container | null {
  const indicator = resolveCityStatusIndicator(state);
  if (indicator === 'offline') {
    const badge = createOfflineBadge(HUD_OFFLINE_DIAMETER);
    badge.label = 'city-status-offline';
    return badge;
  }
  if (indicator === 'pending_sync') {
    const badge = createSyncPendingBadge(state.pendingBatchCount ?? 0, HUD_OFFLINE_DIAMETER);
    badge.label = 'city-status-pending';
    return badge;
  }
  return null;
}

function createMaintenanceBanner(
  bannerLayout: MaintenanceBannerLayout,
  maintenanceUntil?: string,
): Container {
  const banner = new Container();
  banner.label = 'city-maintenance-banner';
  banner.position.set(bannerLayout.x, bannerLayout.y);

  banner.addChild(
    new Graphics()
      .roundRect(0, 0, bannerLayout.width, bannerLayout.height, radius.m)
      .fill({ color: color.maintenanceBg, alpha: 0.92 })
      .stroke({ color: color.maintenanceBorder, width: 1.5 }),
  );

  const icon = createMaintenanceWrenchIcon(MAINTENANCE_ICON_SIZE);
  const label = createText(
    formatMaintenanceMessage(maintenanceUntil),
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const contentW = MAINTENANCE_ICON_SIZE + space.s + Math.ceil(label.width);
  const startX = Math.max(space.m, Math.round((bannerLayout.width - contentW) / 2));

  icon.position.set(startX, Math.round((bannerLayout.height - MAINTENANCE_ICON_SIZE) / 2));
  banner.addChild(icon);

  label.position.set(
    startX + MAINTENANCE_ICON_SIZE + space.s,
    Math.round((bannerLayout.height - label.height) / 2),
  );
  banner.addChild(label);
  return banner;
}

function createTruncatedCityName(name: string, maxWidth: number): ReturnType<typeof createText> {
  const nameText = createText(
    name,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  nameText.label = 'city-name-text';
  nameText.text = truncateTextToWidth(name, maxWidth, (candidate) => {
    nameText.text = candidate;
    return Math.ceil(nameText.width);
  });
  return nameText;
}

function populateTopRow(
  hud: Container,
  layout: CityHudPlateLayout,
  state: CityScreenState,
  clock: GameClockSnapshot,
  extras: {
    sprout: Container | null;
    statusBadge: Container | null;
    statusWidth: number;
    callbacks?: CityHudCallbacks;
  },
): { readonly timeRow: TimeRowHandle; readonly levelBadge: LevelBadgeHandle } {
  hud.addChild(
    new Graphics()
      .roundRect(layout.plateX, layout.plateY, layout.plateW, layout.plateH, radius.m)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 }),
  );

  let cursorX = layout.plateX + HUD_PLATE_PAD_LEFT;
  const displayName = state.displayCityName ?? state.city.name;
  const nameText = createTruncatedCityName(displayName, layout.nameMaxWidth);
  nameText.position.set(cursorX, layout.plateY + 4);
  hud.addChild(nameText);
  cursorX += Math.ceil(nameText.width) + HUD_SPROUT_GAP;

  if (extras.sprout) {
    extras.sprout.position.set(cursorX, layout.plateY + 4);
    hud.addChild(extras.sprout);
    cursorX += Math.ceil(extras.sprout.width) + HUD_OFFLINE_GAP;
  }
  if (extras.statusBadge) {
    const maxBadgeX = layout.plateX + layout.plateW - extras.statusWidth - HUD_OFFLINE_GAP;
    extras.statusBadge.position.set(Math.min(cursorX, maxBadgeX), layout.plateY + 3);
    hud.addChild(extras.statusBadge);
  }

  const timeAnchor: HudAnchorPoint = {
    x: layout.plateX + HUD_PLATE_PAD_LEFT + 34,
    y: layout.plateY + layout.plateH,
  };
  const timeRow = createTimeRowButton(clock, () => {
    extras.callbacks?.onPressTime?.(timeAnchor);
  });
  timeRow.view.position.set(layout.plateX + HUD_PLATE_PAD_LEFT, layout.plateY + 24);
  hud.addChild(timeRow.view);

  const disconnected = resolveConnectionStatus(state) !== 'online';
  const levelBadge = createLevelBadge(state, disconnected, () => {
    extras.callbacks?.onPressLevel?.({
      x: layout.leftX + HUD_BADGE_DIAMETER / 2,
      y: layout.topY + HUD_BADGE_DIAMETER,
    });
  });
  levelBadge.view.position.set(layout.leftX, layout.topY);
  hud.addChild(levelBadge.view);
  return { timeRow, levelBadge };
}

interface Row2MetricsHandle {
  readonly row2Y: number;
  readonly row2BottomY: number;
  getMoneyPillTargetPoint(): HudAnchorPoint;
  updateMoney(moneyFen: number): void;
  updateBankruptcy(inProtection: boolean, remainingSec: number): void;
  setPendingMoneySpinner(active: boolean): void;
  stepSpinner(deltaMs: number): void;
  showMoneyFloat(text: string): void;
  stepMoneyFloat(deltaMs: number): void;
  setSecondaryVisible(visible: boolean): void;
}

function layoutRow2Pills(
  row2Container: Container,
  pills: {
    readonly money: MoneyPillHandle;
    readonly pop: { readonly view: ButtonContainer; readonly width: number };
    readonly sat: { readonly view: ButtonContainer; readonly width: number };
  },
  geom: { readonly baseX: number; readonly row2Y: number; readonly maxWidth: number },
): void {
  pills.money.view.position.set(0, 0);
  pills.pop.view.position.set(pills.money.getWidth() + ROW2_PILL_GAP, 0);
  pills.sat.view.position.set(pills.pop.view.x + pills.pop.width + ROW2_PILL_GAP, 0);
  const totalW = pills.sat.view.x + pills.sat.width;
  const scale = totalW > geom.maxWidth ? geom.maxWidth / totalW : 1;
  row2Container.scale.set(scale, scale);
  row2Container.position.set(
    geom.baseX,
    geom.row2Y + Math.round((ROW2_PILL_HEIGHT * (1 - scale)) / 2),
  );
}

function buildRow2Pills(
  state: CityScreenState,
  row2BottomY: number,
  toScreenX: (localX: number) => number,
  callbacks?: CityHudCallbacks,
) {
  const money = createMoneyPill(
    resolveDisplayMoney(state),
    state.netIncomeNegative,
    () => {
      callbacks?.onPressMoney?.({ x: toScreenX(money.getWidth() / 2), y: row2BottomY });
    },
    {
      inProtection: Boolean(state.inBankruptcyProtection),
      remainingSec: state.bankruptcyRemainingSec ?? 0,
    },
  );
  const pop = createPopulationPill(state.population, () => {
    callbacks?.onPressPopulation?.({ x: toScreenX(pop.view.x + pop.width / 2), y: row2BottomY });
  });
  const sat = createSatisfactionPill(state.satisfactionTier, () => {
    callbacks?.onPressSatisfaction?.({ x: toScreenX(sat.view.x + sat.width / 2), y: row2BottomY });
  });
  return { money, pop, sat };
}

const MONEY_FLOAT_DURATION_MS = 1_600;

function createMoneyFloatSlot(getMoneyWidth: () => number) {
  const view = new Container();
  view.label = 'city-money-float-layer';
  let remainingMs = 0;
  return {
    view,
    show(text: string) {
      for (const ch of view.removeChildren()) ch.destroy({ children: true });
      const label = createText(
        text,
        { fill: color.greenLight, fontSize: fontSize.body, fontWeight: 'bold' },
        false,
      );
      label.label = 'city-money-float-text';
      label.position.set(getMoneyWidth() + 6, Math.round((ROW2_PILL_HEIGHT - label.height) / 2));
      view.addChild(label);
      view.alpha = 1;
      view.y = 0;
      remainingMs = MONEY_FLOAT_DURATION_MS;
    },
    step(deltaMs: number) {
      if (remainingMs <= 0) return;
      remainingMs = Math.max(0, remainingMs - Math.max(0, deltaMs));
      const progress = 1 - remainingMs / MONEY_FLOAT_DURATION_MS;
      view.y = -Math.round(progress * 18);
      view.alpha = Math.max(0, 1 - progress * progress);
      if (remainingMs === 0) {
        for (const ch of view.removeChildren()) ch.destroy({ children: true });
      }
    },
  };
}

function buildRow2MetricsHandle(params: {
  readonly row2Y: number;
  readonly row2BottomY: number;
  readonly baseX: number;
  readonly row2Container: Container;
  readonly pills: ReturnType<typeof buildRow2Pills>;
  readonly moneyFloat: ReturnType<typeof createMoneyFloatSlot>;
  readonly relayout: () => void;
}): Row2MetricsHandle {
  const { row2Y, row2BottomY, baseX, row2Container, pills, moneyFloat, relayout } = params;
  return {
    row2Y,
    row2BottomY,
    getMoneyPillTargetPoint: () => ({
      x: baseX + (pills.money.getWidth() / 2) * row2Container.scale.x,
      y: row2Y + Math.round(ROW2_PILL_HEIGHT / 2),
    }),
    updateMoney: (moneyFen) => {
      pills.money.update(moneyFen);
      relayout();
    },
    updateBankruptcy: (inProtection, remainingSec) => {
      pills.money.updateBankruptcy(inProtection, remainingSec);
    },
    setPendingMoneySpinner: (active) => {
      pills.money.setPendingSpinner(active);
      relayout();
    },
    stepSpinner: (deltaMs) => {
      pills.money.stepSpinner(deltaMs);
    },
    showMoneyFloat: (text) => {
      moneyFloat.show(text);
    },
    stepMoneyFloat: (deltaMs) => {
      moneyFloat.step(deltaMs);
    },
    setSecondaryVisible: (visible) => {
      pills.pop.view.visible = visible;
      pills.sat.view.visible = visible;
    },
  };
}

function populateRow2Metrics(
  hud: Container,
  metrics: UiLayoutMetrics,
  layout: CityHudPlateLayout,
  state: CityScreenState,
  callbacks?: CityHudCallbacks,
): Row2MetricsHandle {
  const baseX = layout.leftX + HUD_BADGE_OFFSET_X;
  const row2Y = Math.max(
    layout.plateY + layout.plateH + 6,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
  const row2BottomY = row2Y + ROW2_PILL_HEIGHT;
  const maxWidth = Math.max(120, metrics.width - space.s - SIDE_BUTTON_SIZE - space.s - baseX);
  const row2Container = new Container();
  row2Container.label = 'city-hud-row2';
  const pills = buildRow2Pills(
    state,
    row2BottomY,
    (localX) => baseX + localX * row2Container.scale.x,
    callbacks,
  );
  const relayout = () => {
    layoutRow2Pills(row2Container, pills, { baseX, row2Y, maxWidth });
  };
  relayout();
  const moneyFloat = createMoneyFloatSlot(() => pills.money.getWidth());
  row2Container.addChild(pills.money.view, pills.pop.view, pills.sat.view, moneyFloat.view);
  hud.addChild(row2Container);
  return buildRow2MetricsHandle({
    row2Y,
    row2BottomY,
    baseX,
    row2Container,
    pills,
    moneyFloat,
    relayout,
  });
}

/** 计算右侧胶囊下方“跳过”按钮坐标（位于信封正下方，供主城与建造模式共用同一坐标）。 */
export function computeCitySideSkipRect(
  metrics: UiLayoutMetrics,
  topFallbackY: number,
): OnboardingTargetRect {
  const sideTopY = Math.max(
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : topFallbackY,
    topFallbackY,
  );
  return {
    x: metrics.width - space.s - ONBOARDING_SKIP_BTN_WIDTH,
    y: sideTopY + SIDE_BUTTON_SIZE + SIDE_BUTTON_GAP,
    width: ONBOARDING_SKIP_BTN_WIDTH,
    height: ONBOARDING_SKIP_BTN_HEIGHT,
    shape: 'roundRect',
    radius: ONBOARDING_SKIP_BTN_HEIGHT / 2,
  };
}

interface RightSideButtonsHandle {
  readonly mailRect: OnboardingTargetRect;
  readonly skipRect: OnboardingTargetRect;
  setSkipVisible(visible: boolean): void;
}

function populateRightSideButtons(params: {
  readonly hud: Container;
  readonly topChrome: Container;
  readonly metrics: UiLayoutMetrics;
  readonly topFallbackY: number;
  readonly state: CityScreenState;
  readonly callbacks?: CityHudCallbacks;
}): RightSideButtonsHandle {
  const { hud, topChrome, metrics, topFallbackY, state, callbacks } = params;
  const disconnected = resolveConnectionStatus(state) !== 'online';
  const locked = Boolean(state.cityInteractionLocked);
  const sideX = metrics.width - space.s - SIDE_BUTTON_SIZE;
  const sideTopY = Math.max(
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : topFallbackY,
    topFallbackY,
  );
  const mailBtn = createSideMailButton(
    state.pendingMailCount,
    disconnected,
    callbacks?.onPressMail,
    locked,
  );
  mailBtn.position.set(sideX, sideTopY);

  const skipRect = computeCitySideSkipRect(metrics, topFallbackY);
  const skipBtn = createOnboardingSkipButton(callbacks?.onPressSkipOnboarding);
  skipBtn.position.set(skipRect.x, skipRect.y);
  skipBtn.enabled = !locked;
  skipBtn.alpha = locked ? 0.85 : 1;
  skipBtn.visible = false;

  const myCitiesNormalY = sideTopY + SIDE_BUTTON_SIZE + SIDE_BUTTON_GAP;
  const myCitiesShiftedY = skipRect.y + ONBOARDING_SKIP_BTN_HEIGHT + SIDE_BUTTON_GAP;
  const myCitiesBtn = createSideMyCitiesButton(callbacks?.onPressMyCities, locked);
  myCitiesBtn.position.set(sideX, myCitiesNormalY);

  topChrome.addChild(mailBtn, myCitiesBtn);
  hud.addChild(skipBtn);

  return {
    mailRect: {
      x: sideX,
      y: sideTopY,
      width: SIDE_BUTTON_SIZE,
      height: SIDE_BUTTON_SIZE,
      shape: 'roundRect',
      radius: radius.m,
    },
    skipRect,
    setSkipVisible(visible) {
      skipBtn.visible = visible;
      myCitiesBtn.y = visible ? myCitiesShiftedY : myCitiesNormalY;
    },
  };
}

/** 计算影响 HUD 结构的字段键，键不变时仅原地更新资金与游戏时间，不重建容器树。 */
export function buildCityHudStructureKey(state: CityScreenState): string {
  return JSON.stringify([
    state.city.level,
    state.city.xp,
    state.xpForNextLevel,
    resolveBadgeCanLevelUp(state),
    state.displayCityName ?? state.city.name,
    resolveProtectionDaysLeft(state),
    resolveConnectionStatus(state),
    state.maintenanceUntil ?? '',
    state.pendingBatchCount ?? 0,
    Boolean(state.isSyncing),
    state.population,
    state.satisfactionTier,
    state.netIncomeNegative,
    state.pendingMailCount,
    state.hasNewBuildCards,
    Boolean(state.cityInteractionLocked),
  ]);
}

function populateTopChrome(
  topChrome: Container,
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  clock: GameClockSnapshot,
  callbacks?: CityHudCallbacks,
): {
  readonly layout: CityHudPlateLayout;
  readonly timeRow: TimeRowHandle;
  readonly levelBadge: LevelBadgeHandle;
} {
  const protectionDays = resolveProtectionDaysLeft(state);
  const sprout = protectionDays > 0 ? createSproutTag(protectionDays) : null;
  const statusBadge = createStatusBadgeForHud(state);
  const statusWidth = statusBadge ? Math.ceil(statusBadge.width) : 0;
  const layout = computeCityHudPlateLayout(metrics, {
    sproutWidth: sprout ? sprout.width : 0,
    hasOffline: resolveCityStatusIndicator(state) === 'offline',
    statusWidth,
  });
  const { timeRow, levelBadge } = populateTopRow(topChrome, layout, state, clock, {
    sprout,
    statusBadge,
    statusWidth,
    callbacks,
  });
  return { layout, timeRow, levelBadge };
}

function buildHudOnboardingTargets(
  layout: CityHudPlateLayout,
  sideButtons: RightSideButtonsHandle,
  dock: Container,
): Readonly<Record<CityHudOnboardingTarget, OnboardingTargetRect | null>> {
  const buildBtn = dock.children.find((child) => child.label === 'city-dock-build') ?? null;
  return {
    build_button: buildBtn
      ? {
          x: buildBtn.x,
          y: buildBtn.y,
          width: DOCK_CIRCLE_DIAMETER,
          height: DOCK_TOTAL_HEIGHT,
          shape: 'circle',
        }
      : null,
    level_badge: {
      x: layout.leftX,
      y: layout.topY,
      width: HUD_BADGE_DIAMETER,
      height: HUD_BADGE_DIAMETER,
      shape: 'circle',
    },
    mail_button: sideButtons.mailRect,
    skip_button: sideButtons.skipRect,
  };
}

function mountCityHudChrome(
  hud: Container,
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  clock: GameClockSnapshot,
  callbacks?: CityHudCallbacks,
) {
  const topChrome = new Container();
  topChrome.label = 'city-hud-top-chrome';
  hud.addChild(topChrome);

  const { layout, timeRow, levelBadge } = populateTopChrome(
    topChrome,
    metrics,
    state,
    clock,
    callbacks,
  );
  const row2 = populateRow2Metrics(hud, metrics, layout, state, callbacks);
  const connectionStatus = resolveConnectionStatus(state);
  if (connectionStatus === 'maintenance') {
    topChrome.addChild(
      createMaintenanceBanner(
        computeMaintenanceBannerLayout(metrics, row2.row2Y),
        state.maintenanceUntil,
      ),
    );
  }
  const sideButtons = populateRightSideButtons({
    hud,
    topChrome,
    metrics,
    topFallbackY: row2.row2Y,
    state,
    callbacks,
  });
  const dock = createCityBottomDock(metrics, connectionStatus, {
    hasNewBuildCards: state.hasNewBuildCards,
    interactionLocked: Boolean(state.cityInteractionLocked),
    callbacks: {
      onBuild: callbacks?.onPressBuild,
      onView: callbacks?.onPressView,
      onRegion: callbacks?.onPressRegion,
      onOverview: callbacks?.onPressOverview,
    },
  });
  hud.addChild(dock);
  const overviewBtn = dock.children.find((child) => child.label === 'city-dock-overview') ?? null;
  const targetRects = buildHudOnboardingTargets(layout, sideButtons, dock);
  return { topChrome, timeRow, levelBadge, row2, overviewBtn, sideButtons, targetRects };
}

/** 创建主界面完整顶栏（第一行、第二行、右侧信封/跳过/我的城市、维护条）与底部栏。 */
export function createCityHud(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  clock: GameClockSnapshot,
  callbacks?: CityHudCallbacks,
): CityHudHandle {
  const hud = new Container();
  hud.label = 'city-hud-root';
  const { topChrome, timeRow, levelBadge, row2, overviewBtn, sideButtons, targetRects } =
    mountCityHudChrome(hud, metrics, state, clock, callbacks);
  return {
    view: hud,
    structureKey: buildCityHudStructureKey(state),
    row2BottomY: row2.row2BottomY,
    getMoneyPillTargetPoint: () => row2.getMoneyPillTargetPoint(),
    getOnboardingTargetRect: (target) => targetRects[target],
    setOnboardingSkipVisible: (visible) => {
      sideButtons.setSkipVisible(visible);
    },
    updateMoney: (moneyFen) => {
      row2.updateMoney(moneyFen);
    },
    updateBankruptcy: (inProtection, remainingSec) => {
      row2.updateBankruptcy(inProtection, remainingSec);
    },
    setPendingMoneySpinner: (active) => {
      row2.setPendingMoneySpinner(active);
    },
    updateClock: (nextClock) => {
      timeRow.update(nextClock);
    },
    showMoneyFloat: (text) => {
      row2.showMoneyFloat(text);
    },
    step: (deltaMs) => {
      levelBadge.step(deltaMs);
      row2.stepSpinner(deltaMs);
      row2.stepMoneyFloat(deltaMs);
    },
    setBadgeGlowProgress: (phase01) => {
      levelBadge.setGlowProgress(phase01);
    },
    setTrayFocusMode: (trayOpen) => {
      const visible = !trayOpen;
      topChrome.visible = visible;
      row2.setSecondaryVisible(visible);
      if (overviewBtn) overviewBtn.visible = visible;
    },
  };
}
