/**
 * 边界接口气泡组件（G2 / G2a / G2b / G2c / G5 / G6）与首次“去接上”一步引导。
 *
 * 严格只读消费 `BorderPortDisplayItem`，不重复编写边界业务规则。
 */

import type { BorderPortKind } from '@city-link/protocol';
import { Container, Graphics } from 'pixi.js';
import type { BorderConnectButtonState, BorderPortDisplayItem } from '../../game/border-selectors';
import { type BorderPortTradeInfo, formatDailyTollBadgeText } from '../../game/trade-controller';
import {
  drawBorderSproutIcon,
  drawFreezeProgressRing,
  drawLegacyStubIcon,
  drawPortKindGlyph,
} from '../../render/border-overlay-draw';
import { resolveAvatarLabel } from '../../render/neighbor-gray-map';
import { createActionButton, createOfflineBadge } from '../components';
import { formatCountdown, formatPopulation } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { type BubbleContentResult, stopPointerDown } from './bubble-parts';
import { drawCrateIcon } from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

const BUBBLE_MIN_WIDTH = 228;
const BUBBLE_MAX_WIDTH = 264;

export interface BorderPortBubbleCallbacks {
  readonly onPressConnect?: (port: BorderPortDisplayItem) => void;
  readonly onDismissFirstConnectGuide?: () => void;
}

export interface BorderPortBubbleOptions {
  readonly nowMs?: number;
  readonly showFirstConnectGuide?: boolean;
  readonly tradeInfo?: BorderPortTradeInfo;
}

function formatPortKindLabel(kind: BorderPortKind): string {
  return kind === 'highway' ? '高速' : '铁路';
}

function drawAvatarDot(parent: Container, avatarId: number, cx: number, cy: number, r = 11): void {
  const meta = resolveAvatarLabel(avatarId);
  const g = new Graphics()
    .circle(cx, cy, r)
    .fill(meta.color)
    .stroke({ color: color.goldStroke, width: 1.5 });
  const initial = createText(
    meta.initial,
    { fill: color.navyDark, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  initial.anchor.set(0.5, 0.5);
  initial.position.set(cx, cy);
  parent.addChild(g, initial);
}

function buildNeighborKindHeader(
  port: BorderPortDisplayItem,
  suffixText?: string,
  showGreenDot = false,
): { readonly row: Container; readonly width: number } {
  const row = new Container();
  row.label = 'border-bubble-header';
  let x = 0;

  if (port.neighborCityId !== null) {
    drawAvatarDot(row, port.neighborAvatarId ?? 1, 11, 11, 11);
    x += 26;
    const nameText = createText(
      `${port.neighborName ?? '邻居'} ·`,
      { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
      false,
    );
    nameText.position.set(x, 2);
    row.addChild(nameText);
    x += Math.ceil(nameText.width) + 6;
  }

  const kindIcon = new Graphics();
  drawPortKindGlyph(kindIcon, port.kind, x + 8, 11, 0.95);
  row.addChild(kindIcon);
  x += 20;

  const kindText = createText(
    suffixText ? `${formatPortKindLabel(port.kind)} ${suffixText}` : formatPortKindLabel(port.kind),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  kindText.position.set(x, 2);
  row.addChild(kindText);
  x += Math.ceil(kindText.width);

  if (showGreenDot) {
    const dot = new Graphics().circle(x + 10, 11, 5).fill(color.green);
    dot.label = 'border-bubble-connected-dot';
    row.addChild(dot);
    x += 18;
  }

  return { row, width: x };
}

function resolveCountdownPillTheme(options: {
  readonly isOrange?: boolean;
  readonly isDarkWaiting?: boolean;
}) {
  if (options.isDarkWaiting) {
    return { textFill: color.textPrimary, bgFill: color.navySurface, stroke: color.gold };
  }
  if (options.isOrange) {
    return { textFill: color.textPrimary, bgFill: color.warningAmber, stroke: color.warningAmber };
  }
  return { textFill: color.brown, bgFill: color.goldLight, stroke: color.goldStroke };
}

function buildCountdownPill(
  text: string,
  options: {
    readonly isOrange?: boolean;
    readonly isDarkWaiting?: boolean;
    readonly sprout?: boolean;
  },
): { readonly view: Container; readonly width: number } {
  const pill = new Container();
  pill.label = 'border-bubble-status-pill';
  const theme = resolveCountdownPillTheme(options);
  const label = createText(
    text,
    { fill: theme.textFill, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const leftPad = options.sprout ? 24 : options.isDarkWaiting ? 12 : 22;
  const w = leftPad + Math.ceil(label.width) + 12;
  const h = 24;
  const g = new Graphics()
    .roundRect(0, 0, w, h, h / 2)
    .fill(theme.bgFill)
    .stroke({ color: theme.stroke, width: 1.4 });
  if (options.sprout) {
    drawBorderSproutIcon(g, 12, h / 2, 0.85);
  } else if (!options.isDarkWaiting) {
    g.circle(11, h / 2, 5.5)
      .fill(options.isOrange ? color.goldBright : color.gold)
      .stroke({ color: options.isOrange ? color.textPrimary : color.goldStroke, width: 1.4 });
  }
  label.position.set(leftPad, Math.round((h - label.height) / 2));
  pill.addChild(g, label);
  return { view: pill, width: w };
}

function buildFirstConnectGuideHint(width: number): {
  readonly view: Container;
  readonly height: number;
} {
  const hint = new Container();
  hint.label = 'border-first-connect-guide';
  const label = createText(
    '首次接线：点下方按钮去接上邻居线头 ↓',
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.max(width, Math.ceil(label.width) + 18);
  const h = 26;
  hint.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, radius.s)
      .fill(color.goldBright)
      .stroke({ color: color.goldStroke, width: 1.5 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(w / 2, h / 2);
  hint.addChild(label);
  return { view: hint, height: h };
}

function buildConnectButtonNode(
  btnState: BorderConnectButtonState,
  width: number,
  onPress?: () => void,
): Container {
  const wrap = new Container();
  wrap.label = 'border-connect-action-wrap';
  const isOffline = btnState.disabledReason === 'OFFLINE_REQUIRED';
  const btn = createActionButton({
    label: btnState.label,
    variant: btnState.enabled ? 'green' : 'gray',
    width,
    height: size.minTouch,
    fontSize: fontSize.button,
    disabled: !btnState.enabled,
    onPress,
  });
  btn.label = 'border-connect-button';
  stopPointerDown(btn);
  wrap.addChild(btn);

  if (isOffline) {
    const offBadge = createOfflineBadge(20);
    offBadge.label = 'border-connect-offline-badge';
    offBadge.position.set(width - 28, Math.round((size.minTouch - 20) / 2));
    wrap.addChild(offBadge);
  }
  return wrap;
}

/** G5：两边都接好的接口气泡（每天经过货量 + 有则显示“过路 +¥N/天”小签，无断开按钮）。 */
function createConnectedBubbleContent(
  port: BorderPortDisplayItem,
  tradeInfo?: BorderPortTradeInfo,
): BubbleContentResult {
  const content = new Container();
  content.label = 'border-bubble-g5';
  const header = buildNeighborKindHeader(port, undefined, true);
  header.row.position.set(space.m, space.m);
  content.addChild(header.row);

  const dailyCargo = tradeInfo ? tradeInfo.dailyCargoUnits : port.dailyFreight;
  const dailyToll = tradeInfo ? tradeInfo.tollAmount : port.dailyToll;

  const cargoIcon = new Graphics();
  drawCrateIcon(cargoIcon, space.m + 8, 52);
  content.addChild(cargoIcon);

  const freightLine = createText(
    `每天 ${formatPopulation(dailyCargo)}`,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  freightLine.label = 'border-g5-freight-text';
  freightLine.position.set(space.m + 22, 44);
  content.addChild(freightLine);

  const hasToll = dailyToll > 0;
  const tollTag = new Container();
  tollTag.label = 'border-g5-toll-pill';
  const tollLabel = createText(
    formatDailyTollBadgeText(dailyToll),
    {
      fill: hasToll ? color.navyDark : color.brownMuted,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  tollLabel.label = 'border-g5-toll-text';
  const pillW = Math.ceil(tollLabel.width) + 16;
  tollTag.addChild(
    new Graphics()
      .roundRect(0, 0, pillW, 22, 11)
      .fill(hasToll ? color.goldLight : color.parchmentDark)
      .stroke({ color: hasToll ? color.goldStroke : color.parchmentBorder, width: 1.2 }),
  );
  tollLabel.position.set(8, 3);
  tollTag.addChild(tollLabel);
  tollTag.position.set(space.m, 70);
  content.addChild(tollTag);

  const width = Math.max(
    BUBBLE_MIN_WIDTH,
    Math.ceil(Math.max(header.width, 22 + freightLine.width, pillW)) + space.m * 2,
  );
  return { content, width, height: 104 };
}

function createEmptyOutgoingBubbleContent(port: BorderPortDisplayItem): BubbleContentResult {
  const content = new Container();
  content.label = 'border-bubble-g6';
  const row = new Container();
  row.position.set(space.m, space.m);
  const g = new Graphics();
  g.circle(11, 11, 9).fill(color.grayLight).stroke({ color: color.grayBorder, width: 1.6 });
  drawPortKindGlyph(g, port.kind, 11, 11, 0.72);
  if (port.isLegacyStub) drawLegacyStubIcon(g, 32, 11, 0.95);
  row.addChild(g);

  const title = createText(
    `${formatPortKindLabel(port.kind)} · 空白位置`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(port.isLegacyStub ? 46 : 26, 2);
  row.addChild(title);
  content.addChild(row);

  const desc = createText(
    port.countdownText,
    {
      fill: color.brownMuted,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: BUBBLE_MAX_WIDTH - space.m * 2,
    },
    false,
  );
  desc.label = 'border-g6-empty-text';
  desc.position.set(space.m, 42);
  content.addChild(desc);
  return { content, width: BUBBLE_MAX_WIDTH, height: 42 + Math.ceil(desc.height) + space.m };
}

/** G6：你修出去的接口气泡（等对方接 / 对空白 + 旧线头小图标）。 */
function createOutgoingBubbleContent(port: BorderPortDisplayItem): BubbleContentResult {
  if (port.neighborCityId === null) return createEmptyOutgoingBubbleContent(port);
  const content = new Container();
  content.label = 'border-bubble-g6';
  const header = buildNeighborKindHeader(port, '⋯');
  header.row.position.set(space.m, space.m);
  content.addChild(header.row);

  const prefix = createText(
    '对方',
    { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  prefix.position.set(space.m, 46);
  const pillText = port.countdownText.startsWith('对方')
    ? port.countdownText.slice(2)
    : port.countdownText;
  const pill = buildCountdownPill(pillText, {
    isDarkWaiting: port.neighborSide.state !== 'running',
  });
  pill.view.position.set(space.m + Math.ceil(prefix.width) + 6, 42);
  content.addChild(prefix, pill.view);

  const rowW = Math.ceil(prefix.width) + 6 + pill.width;
  const width = Math.max(BUBBLE_MIN_WIDTH, Math.ceil(Math.max(header.width, rowW)) + space.m * 2);
  return { content, width, height: 78 };
}

function appendFrozenProgressBlock(
  content: Container,
  port: BorderPortDisplayItem,
  width: number,
  startY: number,
  nowMs: number,
): number {
  const row = new Container();
  row.label = 'border-g2b-frozen-block';
  row.position.set(space.m, startY);

  const ring = new Graphics();
  drawFreezeProgressRing(ring, 12, 12, 11, port.freezeProgress ?? 0.45);
  const statusText = createText(
    '期限已冻结',
    { fill: color.greenDark, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  statusText.label = 'border-g2b-frozen-text';
  statusText.position.set(30, 3);
  row.addChild(ring, statusText);

  const barW = width - space.m * 2;
  const pct = Math.max(0.05, Math.min(1, port.freezeProgress ?? 0.45));
  const bar = new Graphics()
    .roundRect(0, 30, barW, 10, 5)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.2 })
    .roundRect(2, 32, Math.max(6, Math.round((barW - 4) * pct)), 6, 3)
    .fill(color.green);
  row.addChild(bar);

  let height = 46;
  if (port.ourSide.connectFinish !== null) {
    const remainSec = Math.max(0, Math.ceil((port.ourSide.connectFinish - nowMs) / 1_000));
    const remainLabel = createText(
      `预计完工 ${formatCountdown(remainSec)}`,
      { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    remainLabel.label = 'border-g2b-remaining-text';
    remainLabel.position.set(0, 46);
    row.addChild(remainLabel);
    height = 66;
  }

  content.addChild(row);
  return startY + height;
}

function resolveIncomingBubbleLabel(port: BorderPortDisplayItem): string {
  if (port.displayStatus === 'incoming_frozen') return 'border-bubble-g2b';
  if (port.connectButton.disabledReason === 'OFFLINE_REQUIRED') return 'border-bubble-g2c';
  if (port.displayStatus === 'incoming_waiting') return 'border-bubble-g2a';
  return 'border-bubble-g2';
}

function appendIncomingConnectSection(params: {
  readonly content: Container;
  readonly port: BorderPortDisplayItem;
  readonly width: number;
  readonly startY: number;
  readonly showGuide: boolean;
  readonly callbacks: BorderPortBubbleCallbacks;
}): { readonly width: number; readonly bottomY: number } {
  const { content, port, showGuide, callbacks } = params;
  let width = params.width;
  let cursorY = params.startY;
  if (showGuide) {
    const guide = buildFirstConnectGuideHint(width - space.m * 2);
    width = Math.max(width, Math.ceil(guide.view.width) + space.m * 2);
    guide.view.position.set(space.m, cursorY);
    content.addChild(guide.view);
    cursorY += guide.height + 6;
  }
  if (port.connectButton.visible) {
    const btnWrap = buildConnectButtonNode(port.connectButton, width - space.m * 2, () => {
      if (showGuide) callbacks.onDismissFirstConnectGuide?.();
      callbacks.onPressConnect?.(port);
    });
    btnWrap.position.set(space.m, cursorY);
    content.addChild(btnWrap);
    cursorY += size.minTouch;
  }
  return { width, bottomY: cursorY };
}

/** G2 / G2a / G2b / G2c：对着你的线头气泡。 */
function createIncomingBubbleContent(
  port: BorderPortDisplayItem,
  callbacks: BorderPortBubbleCallbacks,
  options: BorderPortBubbleOptions,
): BubbleContentResult {
  const content = new Container();
  content.label = resolveIncomingBubbleLabel(port);
  const header = buildNeighborKindHeader(port);
  header.row.position.set(space.m, space.m);
  content.addChild(header.row);

  let width = Math.max(BUBBLE_MIN_WIDTH, Math.ceil(header.width) + space.m * 2);
  if (port.displayStatus === 'incoming_frozen') {
    const bottomY = appendFrozenProgressBlock(
      content,
      port,
      width,
      42,
      options.nowMs ?? Date.now(),
    );
    return { content, width, height: bottomY + space.m };
  }

  const pill = buildCountdownPill(port.countdownText, {
    isOrange: port.isUrgentOrange,
    isDarkWaiting: port.displayStatus === 'incoming_waiting',
    sprout: port.waitingReason === 'protection',
  });
  pill.view.position.set(space.m, 42);
  content.addChild(pill.view);
  width = Math.max(width, pill.width + space.m * 2);

  const showGuide =
    (options.showFirstConnectGuide ?? port.showFirstConnectGuide) &&
    port.connectButton.visible &&
    port.connectButton.enabled;
  const section = appendIncomingConnectSection({
    content,
    port,
    width,
    startY: 74,
    showGuide,
    callbacks,
  });
  return { content, width: section.width, height: section.bottomY + space.m };
}

/** 创建边界接口气泡（自动分派至 G5 / G6 / G2 / G2a / G2b / G2c）。 */
export function createBorderPortBubbleContent(
  port: BorderPortDisplayItem,
  callbacks: BorderPortBubbleCallbacks = {},
  options: BorderPortBubbleOptions = {},
): BubbleContentResult {
  if (port.displayStatus === 'connected') {
    return createConnectedBubbleContent(port, options.tradeInfo);
  }
  if (
    port.displayStatus === 'outgoing_waiting' ||
    port.displayStatus === 'outgoing_empty' ||
    port.displayStatus === 'outgoing_empty_legacy'
  ) {
    return createOutgoingBubbleContent(port);
  }
  return createIncomingBubbleContent(port, callbacks, options);
}
