/** H1（待处理）/ H2（通知）整屏站内信内容视图：双页签、升级奖励领奖防连点、未读点、坐标跳转与公告原地展开。 */

import { computeProtectionDaysLeft } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import { formatDeadlineSpan } from '../../game/border-selectors';
import type {
  MailViewModel,
  NoticeMailViewItem,
  PendingMailViewItem,
} from '../../game/mail-controller';
import {
  drawBorderSproutIcon,
  drawLegacyStubIcon,
  drawPortKindGlyph,
} from '../../render/border-overlay-draw';
import { createActionButton, createOfflineBadge } from '../components';
import { formatCardMoney } from '../format';
import { createEmptyStateView } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import { type AdTouchpointSnapshot, resolveDoubleRewardButtonSpec } from './ad-touchpoint-ui';
import { stopPointerDown } from './bubble-parts';
import {
  drawGiftBoxIcon,
  drawHourglassIcon,
  drawMegaphoneIcon,
  formatRelativeMailTime,
} from './economy-icons';
import { drawMoneyBagIcon, drawTreeIcon } from './service-icons';
import { createSystemAvatarBadge } from './my-city-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const TAB_HEIGHT = 40;
const CARD_GAP = 10;
const PENDING_CARD_HEIGHT = 86;
const NOTICE_CARD_HEIGHT = 72;
const ICON_BOX_SIZE = 44;

export type MailTabId = 'pending' | 'notice';

export interface MailScreenCallbacks {
  readonly onClaimReward: (mailId: string) => void;
  readonly onPressDoubleReward: (mailId: string) => void;
  readonly onPressBorderStub: (item: PendingMailViewItem) => void;
  readonly onRespondFriendRequest: (item: PendingMailViewItem, accept: boolean) => void;
  readonly onPressNotice: (item: NoticeMailViewItem) => void;
  readonly onRetry: () => void;
}

export interface MailScreenExtraState {
  readonly doubleRewardTouchpoint?: AdTouchpointSnapshot | null;
  readonly friendActionInFlightIds?: readonly string[];
}

export interface MailScreenHandle {
  readonly view: Container;
  setActiveTab(tab: MailTabId): void;
  getActiveTab(): MailTabId;
  update(
    vm: MailViewModel,
    nowMs?: number,
    doubleRewardTouchpoint?: AdTouchpointSnapshot | null,
    friendActionInFlightIds?: readonly string[],
  ): void;
  destroy(): void;
}

function readPayloadText(payload: Record<string, unknown>, key: string): string | undefined {
  const val = payload[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readPayloadNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const val = payload[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function createTabButton(params: {
  readonly id: MailTabId;
  readonly label: string;
  readonly width: number;
  readonly selected: boolean;
  readonly showUnreadDot: boolean;
  readonly onSelect: () => void;
}): ButtonContainer {
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, params.width, TAB_HEIGHT, radius.s)
      .fill(params.selected ? color.tabActive : color.tabInactive)
      .stroke({ color: params.selected ? color.goldBright : color.navyBorder, width: 1.5 }),
  );
  const text = createText(
    params.label,
    {
      fill: params.selected ? color.ink : color.textSecondary,
      fontSize: fontSize.button,
      fontWeight: 'bold',
    },
    false,
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(params.width / 2, TAB_HEIGHT / 2);
  visual.addChild(text);

  if (params.showUnreadDot) {
    const dot = new Graphics()
      .circle(params.width / 2 + Math.ceil(text.width) / 2 + 10, TAB_HEIGHT / 2, 4.5)
      .fill(color.netNegGray)
      .stroke({ color: color.navyDark, width: 1 });
    dot.label = 'mail-tab-notice-unread-dot';
    visual.addChild(dot);
  }

  const btn = new ButtonContainer(visual);
  btn.label = `mail-tab-${params.id}`;
  btn.hitArea = new Rectangle(0, 0, params.width, size.minTouch);
  stopPointerDown(btn);
  btn.onPress.connect(params.onSelect);
  return btn;
}

function drawCardFrame(width: number, height: number, muted = false): Graphics {
  return new Graphics()
    .roundRect(0, 2, width, height, radius.m)
    .fill({ color: color.scrim, alpha: 0.22 })
    .roundRect(0, 0, width, height, radius.m)
    .fill(muted ? color.cardBuiltBg : color.parchment)
    .stroke({ color: muted ? color.cardLockedBorder : color.gold, width: 2 });
}

function createIconBox(
  draw: (g: Graphics, cx: number, cy: number) => void,
  muted = false,
): Graphics {
  const g = new Graphics()
    .roundRect(0, 0, ICON_BOX_SIZE, ICON_BOX_SIZE, radius.s)
    .fill(muted ? color.grayLight : color.cardIconSky)
    .stroke({ color: muted ? color.grayBorder : color.navySurface, width: 1.6 });
  draw(g, ICON_BOX_SIZE / 2, ICON_BOX_SIZE / 2);
  return g;
}

function appendRewardButtons(
  card: Container,
  item: PendingMailViewItem,
  width: number,
  options: {
    readonly isOffline: boolean;
    readonly doubleRewardTouchpoint: AdTouchpointSnapshot | null;
    readonly callbacks: MailScreenCallbacks;
  },
): void {
  const { isOffline, doubleRewardTouchpoint, callbacks } = options;
  const doubleSpec = resolveDoubleRewardButtonSpec({
    touchpoint: doubleRewardTouchpoint,
    isOffline,
    isClaiming: item.isClaiming,
  });
  const claimW = 68;
  const doubleW = doubleSpec.compactFont ? 94 : 78;
  const claimBtn = createActionButton({
    label: item.isClaiming ? '领取中' : '领取',
    variant: 'green',
    width: claimW,
    height: size.minTouch,
    disabled: isOffline || item.isClaiming || doubleSpec.loading,
    loading: item.isClaiming,
    fontSize: fontSize.caption,
    onPress: () => {
      callbacks.onClaimReward(item.id);
    },
  });
  claimBtn.label = `mail-reward-claim-${item.id}`;
  claimBtn.position.set(
    width - claimW - space.s,
    Math.round((PENDING_CARD_HEIGHT - size.minTouch) / 2),
  );
  stopPointerDown(claimBtn);

  const doubleBtn = createActionButton({
    label: doubleSpec.label,
    variant: doubleSpec.variant,
    width: doubleW,
    height: size.minTouch,
    disabled: doubleSpec.disabled,
    loading: doubleSpec.loading,
    fontSize: doubleSpec.compactFont ? fontSize.xs : fontSize.caption,
    onPress: () => {
      callbacks.onPressDoubleReward(item.id);
    },
  });
  doubleBtn.label = `mail-reward-double-${item.id}`;
  doubleBtn.position.set(claimBtn.x - doubleW - space.xs, claimBtn.y);
  stopPointerDown(doubleBtn);
  card.addChild(doubleBtn, claimBtn);

  if (doubleSpec.showOfflineBadge) {
    const off = createOfflineBadge(16);
    off.label = `mail-reward-double-offline-${item.id}`;
    off.position.set(doubleBtn.x + doubleW - 12, doubleBtn.y - 4);
    card.addChild(off);
  }
}

function createLevelRewardCard(
  item: PendingMailViewItem,
  width: number,
  options: {
    readonly isOffline: boolean;
    readonly doubleRewardTouchpoint: AdTouchpointSnapshot | null;
    readonly callbacks: MailScreenCallbacks;
  },
): Container {
  const card = new Container();
  card.label = `mail-pending-card-${item.id}`;
  const muted = item.isClaimed;
  card.addChild(drawCardFrame(width, PENDING_CARD_HEIGHT, muted));

  const icon = createIconBox((g, cx, cy) => {
    drawGiftBoxIcon(g, cx, cy, 1.15, muted);
  }, muted);
  icon.position.set(space.m, Math.round((PENDING_CARD_HEIGHT - ICON_BOX_SIZE) / 2));
  card.addChild(icon);

  const textX = space.m + ICON_BOX_SIZE + space.m;
  const title = createText(
    `升到 ${String(item.rewardLevel ?? 2)} 级的奖励`,
    { fill: muted ? color.grayText : color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(textX, 16);
  const amountText = createText(
    formatCardMoney(item.rewardMoney ?? 0),
    {
      fill: muted ? color.grayText : color.brownMuted,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
    },
    false,
  );
  amountText.position.set(textX, 44);
  card.addChild(title, amountText);

  if (muted) {
    const claimed = createText(
      '已领取',
      { fill: color.grayText, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    claimed.label = `mail-reward-claimed-${item.id}`;
    claimed.anchor.set(1, 0.5);
    claimed.position.set(width - space.m, PENDING_CARD_HEIGHT / 2);
    card.addChild(claimed);
    return card;
  }
  appendRewardButtons(card, item, width, options);
  return card;
}

function resolveBorderStubTitle(payload: Record<string, unknown>): string {
  const direct = readPayloadText(payload, 'title');
  if (direct) return direct;
  const neighborName = readPayloadText(payload, 'neighborName');
  const kind = readPayloadText(payload, 'kind');
  const kindLabel = kind === 'highway' ? '高速' : kind === 'rail' ? '铁路' : '边界线头';
  return neighborName ? `${neighborName}的${kindLabel}对着你` : '边界线头等待接入';
}

function resolveBorderStubDeadlineBadge(
  payload: Record<string, unknown>,
  nowMs: number,
): { readonly text: string; readonly urgent: boolean } | null {
  const deadline = readPayloadNumber(payload, 'deadline');
  if (deadline !== undefined) {
    const span = formatDeadlineSpan(deadline, nowMs);
    return { text: span.text, urgent: span.isLastDay };
  }
  const hoursLeft = readPayloadNumber(payload, 'hoursLeft');
  if (hoursLeft !== undefined) return { text: `剩 ${String(hoursLeft)} 小时`, urgent: true };
  const daysLeft = readPayloadNumber(payload, 'daysLeft');
  if (daysLeft !== undefined) return { text: `剩 ${String(daysLeft)} 天`, urgent: daysLeft <= 1 };
  return null;
}

function buildBorderStubDeadlinePill(
  itemId: string,
  badgeInfo: { readonly text: string; readonly urgent: boolean },
): Container {
  const pill = new Container();
  pill.label = `mail-stub-deadline-${itemId}`;
  const label = createText(
    badgeInfo.text,
    {
      fill: badgeInfo.urgent ? color.textPrimary : color.brown,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  const pw = Math.ceil(label.width) + 22;
  pill.addChild(
    new Graphics()
      .roundRect(0, 0, pw, 22, 11)
      .fill(badgeInfo.urgent ? color.warningAmber : color.goldLight)
      .stroke({ color: badgeInfo.urgent ? color.warningAmber : color.goldStroke, width: 1.4 }),
  );
  label.position.set(11, 3);
  pill.addChild(label);
  return pill;
}

function createBorderStubCard(
  item: PendingMailViewItem,
  width: number,
  nowMs: number,
  callbacks: MailScreenCallbacks,
): Container {
  const card = new Container();
  card.label = `mail-pending-card-${item.id}`;
  card.addChild(drawCardFrame(width, PENDING_CARD_HEIGHT, item.isResolved));

  const kind = readPayloadText(item.payload, 'kind') === 'highway' ? 'highway' : 'rail';
  const icon = createIconBox((g, cx, cy) => {
    drawPortKindGlyph(g, kind, cx, cy, 1.3);
  }, item.isResolved);
  icon.position.set(space.m, Math.round((PENDING_CARD_HEIGHT - ICON_BOX_SIZE) / 2));
  card.addChild(icon);

  const textX = space.m + ICON_BOX_SIZE + space.m;
  const title = createText(
    resolveBorderStubTitle(item.payload),
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(textX, 16);
  card.addChild(title);

  const badgeInfo = resolveBorderStubDeadlineBadge(item.payload, nowMs);
  if (badgeInfo) {
    const pill = buildBorderStubDeadlinePill(item.id, badgeInfo);
    pill.position.set(textX, 46);
    card.addChild(pill);
  }

  const goBtn = createActionButton({
    label: '去看看',
    variant: 'cyan',
    width: 78,
    height: size.minTouch,
    fontSize: fontSize.caption,
    onPress: () => {
      callbacks.onPressBorderStub(item);
    },
  });
  goBtn.label = `mail-stub-goto-${item.id}`;
  goBtn.position.set(width - 78 - space.s, Math.round((PENDING_CARD_HEIGHT - size.minTouch) / 2));
  stopPointerDown(goBtn);
  card.addChild(goBtn);
  return card;
}

function resolveFriendRequestDisplay(
  item: PendingMailViewItem,
  nowMs: number,
): { readonly title: string; readonly subtitle: string; readonly avatarId: number } {
  const payload = item.payload;
  const avatarId =
    readPayloadNumber(payload, 'avatarId') ?? readPayloadNumber(payload, 'requesterAvatarId') ?? 1;
  const nickname =
    readPayloadText(payload, 'nickname') ??
    readPayloadText(payload, 'requesterNickname') ??
    readPayloadText(payload, 'fromNickname');
  const cityName =
    readPayloadText(payload, 'cityName') ?? readPayloadText(payload, 'requesterCityName');
  const directTitle = readPayloadText(payload, 'title');
  const title = directTitle ?? (nickname ? `${nickname} 请求加你为好友` : '好友申请');
  const rel = formatRelativeMailTime(item.createdAt, nowMs);
  const metaParts: string[] = [];
  if (cityName && !title.includes(cityName)) metaParts.push(cityName);
  metaParts.push(rel);
  return { title, subtitle: metaParts.join(' · '), avatarId };
}

function readFriendRequesterId(payload: Record<string, unknown>): string | undefined {
  return readPayloadText(payload, 'requesterPlayerId') ?? readPayloadText(payload, 'fromPlayerId');
}

function appendFriendRequestButtons(
  card: Container,
  item: PendingMailViewItem,
  width: number,
  options: {
    readonly isOffline: boolean;
    readonly friendActionInFlightIds: ReadonlySet<string>;
    readonly callbacks: MailScreenCallbacks;
  },
): void {
  const { isOffline, friendActionInFlightIds, callbacks } = options;
  const btnW = 54;
  const requesterId = readFriendRequesterId(item.payload);
  const inFlight =
    item.isClaiming || (requesterId !== undefined && friendActionInFlightIds.has(requesterId));
  const disabled = isOffline || inFlight;
  const btnY = Math.round((PENDING_CARD_HEIGHT - size.minTouch) / 2);

  const acceptBtn = createActionButton({
    label: '同意',
    variant: 'green',
    width: btnW,
    height: size.minTouch,
    disabled,
    loading: inFlight,
    fontSize: fontSize.caption,
    onPress: () => {
      callbacks.onRespondFriendRequest(item, true);
    },
  });
  acceptBtn.label = `mail-friend-accept-${item.id}`;
  acceptBtn.position.set(width - btnW - space.s, btnY);
  stopPointerDown(acceptBtn);

  const rejectBtn = createActionButton({
    label: '拒绝',
    variant: 'gray',
    width: btnW,
    height: size.minTouch,
    disabled,
    fontSize: fontSize.caption,
    onPress: () => {
      callbacks.onRespondFriendRequest(item, false);
    },
  });
  rejectBtn.label = `mail-friend-reject-${item.id}`;
  rejectBtn.position.set(acceptBtn.x - btnW - space.xs, btnY);
  stopPointerDown(rejectBtn);
  card.addChild(rejectBtn, acceptBtn);

  if (isOffline) {
    const off = createOfflineBadge(16);
    off.label = `mail-friend-offline-${item.id}`;
    off.position.set(acceptBtn.x + btnW - 12, btnY - 4);
    card.addChild(off);
  }
}

function createFriendRequestCard(
  item: PendingMailViewItem,
  width: number,
  options: {
    readonly isOffline: boolean;
    readonly nowMs: number;
    readonly friendActionInFlightIds: ReadonlySet<string>;
    readonly callbacks: MailScreenCallbacks;
  },
): Container {
  const { isOffline, nowMs, friendActionInFlightIds, callbacks } = options;
  const card = new Container();
  card.label = `mail-pending-card-${item.id}`;
  card.addChild(drawCardFrame(width, PENDING_CARD_HEIGHT, item.isResolved));

  const info = resolveFriendRequestDisplay(item, nowMs);
  const avatar = createSystemAvatarBadge(info.avatarId, ICON_BOX_SIZE / 2);
  avatar.label = `mail-friend-avatar-${item.id}`;
  avatar.position.set(space.m, Math.round((PENDING_CARD_HEIGHT - ICON_BOX_SIZE) / 2));
  card.addChild(avatar);

  const textX = space.m + ICON_BOX_SIZE + space.m;
  const title = createText(
    info.title,
    {
      fill: item.isResolved ? color.grayText : color.ink,
      fontSize: fontSize.body,
      fontWeight: 'bold',
    },
    false,
  );
  title.position.set(textX, 16);
  const sub = createText(info.subtitle, { fill: color.brownMuted, fontSize: fontSize.xs }, false);
  sub.position.set(textX, 44);
  card.addChild(title, sub);

  if (!item.isResolved) {
    appendFriendRequestButtons(card, item, width, {
      isOffline,
      friendActionInFlightIds,
      callbacks,
    });
  }
  return card;
}

const NOTICE_GLYPH_DRAWERS: Readonly<
  Partial<Record<NoticeMailViewItem['kind'], (g: Graphics, cx: number, cy: number) => void>>
> = {
  bankruptcy_protection: (g, cx, cy) => {
    drawHourglassIcon(g, cx, cy, 1.15);
  },
  money_negative: (g, cx, cy) => {
    drawMoneyBagIcon(g, cx, cy, 1.1);
  },
  protection_ending: (g, cx, cy) => {
    drawBorderSproutIcon(g, cx, cy, 1.4);
  },
  neighbor_moved_in: (g, cx, cy) => {
    drawBorderSproutIcon(g, cx, cy, 1.4);
  },
  neighbor_connected: (g, cx, cy) => {
    g.circle(cx, cy, 9).fill(color.green).stroke({ color: color.greenLight, width: 2 });
  },
  neighbor_removed: (g, cx, cy) => {
    g.circle(cx, cy, 9).stroke({ color: color.danger, width: 2.2 });
    g.moveTo(cx - 5, cy - 5)
      .lineTo(cx + 5, cy + 5)
      .stroke({ color: color.danger, width: 2 });
  },
  neighbor_ended: (g, cx, cy) => {
    g.roundRect(cx - 8, cy - 8, 16, 16, 3).fill(color.gray);
  },
  legacy_stub_started: (g, cx, cy) => {
    drawLegacyStubIcon(g, cx, cy, 1.3);
  },
  announcement: (g, cx, cy) => {
    drawMegaphoneIcon(g, cx, cy, 1.1);
  },
  build_complete: (g, cx, cy) => {
    drawTreeIcon(g, cx, cy, 1.0);
  },
};

function drawNoticeGlyph(
  g: Graphics,
  kind: NoticeMailViewItem['kind'],
  cx: number,
  cy: number,
): void {
  const drawer = NOTICE_GLYPH_DRAWERS[kind];
  if (drawer) {
    drawer(g, cx, cy);
    return;
  }
  g.roundRect(cx - 8, cy - 8, 16, 16, 4).fill(color.navySurface);
  g.circle(cx, cy, 4).fill(color.goldLight);
}

function formatNoticeSubtitle(item: NoticeMailViewItem, nowMs: number): string {
  const rel = formatRelativeMailTime(item.createdAt, nowMs);
  if (item.kind !== 'neighbor_moved_in' || !item.payload) return rel;
  const protectedUntil = readPayloadNumber(item.payload, 'protectedUntil');
  const days = computeProtectionDaysLeft(protectedUntil, nowMs);
  return days > 0 ? `${rel} · 保护期剩 ${String(days)} 天` : rel;
}

function createAnnouncementBodyBox(
  item: NoticeMailViewItem,
  width: number,
): { readonly view: Container; readonly height: number } {
  const bodyText = createText(
    item.body ?? item.title,
    {
      fill: color.ink,
      fontSize: fontSize.caption,
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: width - space.m * 2,
    },
    false,
  );
  const bodyH = Math.max(48, Math.ceil(bodyText.height) + space.m * 2);
  const bodyBox = new Container();
  bodyBox.label = `mail-announcement-body-${item.id}`;
  bodyBox.position.set(0, NOTICE_CARD_HEIGHT + 4);
  bodyBox.addChild(
    new Graphics()
      .roundRect(0, 0, width, bodyH, radius.m)
      .fill(color.inputBg)
      .stroke({ color: color.parchmentBorder, width: 1.5 }),
  );
  bodyText.position.set(space.m, space.m);
  bodyBox.addChild(bodyText);
  return { view: bodyBox, height: bodyH };
}

function createNoticeCard(params: {
  readonly item: NoticeMailViewItem;
  readonly width: number;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly onPress: () => void;
}): { readonly view: Container; readonly height: number } {
  const { item, width, nowMs, expanded, onPress } = params;
  const wrap = new Container();
  wrap.label = `mail-notice-card-${item.id}`;

  const visual = new Container();
  visual.addChild(drawCardFrame(width, NOTICE_CARD_HEIGHT, false));
  if (item.isUnread) {
    const dot = new Graphics()
      .circle(8, NOTICE_CARD_HEIGHT / 2, 4)
      .fill(color.cyan)
      .stroke({ color: color.textPrimary, width: 1.2 });
    dot.label = `mail-notice-unread-dot-${item.id}`;
    visual.addChild(dot);
  }

  const icon = createIconBox((g, cx, cy) => {
    drawNoticeGlyph(g, item.kind, cx, cy);
  });
  icon.position.set(space.m + 4, Math.round((NOTICE_CARD_HEIGHT - ICON_BOX_SIZE) / 2));
  const textX = space.m + 4 + ICON_BOX_SIZE + space.m;
  const title = createText(
    item.title,
    {
      fill: item.isUnread ? color.ink : color.brownMuted,
      fontSize: fontSize.body,
      fontWeight: item.isUnread ? 'bold' : 'normal',
    },
    false,
  );
  title.position.set(textX, 14);
  const timeText = createText(
    formatNoticeSubtitle(item, nowMs),
    { fill: color.brownMuted, fontSize: fontSize.xs },
    false,
  );
  timeText.position.set(textX, 42);
  visual.addChild(icon, title, timeText);

  const btn = new ButtonContainer(visual);
  btn.label = `mail-notice-btn-${item.id}`;
  btn.hitArea = new Rectangle(0, 0, width, NOTICE_CARD_HEIGHT);
  stopPointerDown(btn);
  btn.onPress.connect(onPress);
  wrap.addChild(btn);

  if (expanded && item.kind === 'announcement') {
    const body = createAnnouncementBodyBox(item, width);
    wrap.addChild(body.view);
    return { view: wrap, height: NOTICE_CARD_HEIGHT + 4 + body.height };
  }
  return { view: wrap, height: NOTICE_CARD_HEIGHT };
}

function createErrorOrLoadingView(
  vm: MailViewModel,
  width: number,
  onRetry: () => void,
): Container | null {
  if (vm.isLoading) {
    const box = new Container();
    box.label = 'mail-loading-state';
    const text = createText(
      '正在加载站内信…',
      { fill: color.textSecondary, fontSize: fontSize.body },
      false,
    );
    text.anchor.set(0.5, 0.5);
    text.position.set(width / 2, 60);
    box.addChild(text);
    return box;
  }
  if (vm.errorMessage) {
    const box = new Container();
    box.label = 'mail-error-state';
    const text = createText(
      vm.errorMessage,
      { fill: color.textSecondary, fontSize: fontSize.body },
      false,
    );
    text.anchor.set(0.5, 0);
    text.position.set(width / 2, 24);
    const retryBtn = createActionButton({
      label: '重试',
      variant: 'cyan',
      width: 120,
      height: size.minTouch,
      onPress: onRetry,
    });
    retryBtn.label = 'mail-retry-btn';
    retryBtn.position.set(Math.round((width - 120) / 2), 64);
    box.addChild(text, retryBtn);
    return box;
  }
  return null;
}

function bindVerticalScroll(
  viewport: Container,
  track: Container,
  scroll: { y: number; maxScroll: number; dragging: boolean; lastY: number },
): void {
  viewport.on('pointerdown', (e: FederatedPointerEvent) => {
    scroll.dragging = true;
    scroll.lastY = e.global.y;
  });
  viewport.on('globalpointermove', (e: FederatedPointerEvent) => {
    if (!scroll.dragging || scroll.maxScroll <= 0) return;
    const dy = e.global.y - scroll.lastY;
    scroll.lastY = e.global.y;
    scroll.y = Math.max(-scroll.maxScroll, Math.min(0, scroll.y + dy));
    track.y = Math.round(scroll.y);
  });
  const end = () => {
    scroll.dragging = false;
  };
  viewport.on('pointerup', end);
  viewport.on('pointerupoutside', end);
  viewport.on('pointercancel', end);
}

interface MailRenderState {
  activeTab: MailTabId;
  vm: MailViewModel;
  nowMs: number;
  doubleRewardTouchpoint: AdTouchpointSnapshot | null;
  friendActionInFlightIds: ReadonlySet<string>;
  readonly expandedAnnouncements: Set<string>;
  readonly scroll: { y: number; maxScroll: number; dragging: boolean; lastY: number };
}

function createInlineErrorRetryBar(
  message: string,
  width: number,
  onRetry: () => void,
): { readonly view: Container; readonly height: number } {
  const retryW = 72;
  const textMaxW = Math.max(80, width - retryW - space.m * 3);
  const text = createText(
    message,
    {
      fill: color.textPrimary,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      breakWords: true,
      wordWrapWidth: textMaxW,
    },
    false,
  );
  const height = Math.max(size.minTouch + space.s * 2, Math.ceil(text.height) + space.m * 2);
  const bar = new Container();
  bar.label = 'mail-inline-error-bar';
  bar.addChild(
    new Graphics()
      .roundRect(0, 0, width, height, radius.m)
      .fill({ color: color.maintenanceBg, alpha: 0.94 })
      .stroke({ color: color.warningAmber, width: 1.5 }),
  );
  text.position.set(space.m, Math.round((height - text.height) / 2));

  const retryBtn = createActionButton({
    label: '重试',
    variant: 'cyan',
    width: retryW,
    height: size.minTouch,
    fontSize: fontSize.caption,
    onPress: onRetry,
  });
  retryBtn.label = 'mail-inline-retry-btn';
  retryBtn.position.set(width - retryW - space.s, Math.round((height - size.minTouch) / 2));
  stopPointerDown(retryBtn);

  bar.addChild(text, retryBtn);
  return { view: bar, height };
}

function appendInlineErrorBarIfNeeded(
  listTrack: Container,
  vm: MailViewModel,
  innerW: number,
  onRetry: () => void,
): number {
  if (vm.isLoading || !vm.errorMessage) return 0;
  const bar = createInlineErrorRetryBar(vm.errorMessage, innerW, onRetry);
  bar.view.position.set(0, 0);
  listTrack.addChild(bar.view);
  return bar.height + CARD_GAP;
}

function populatePendingTrack(
  listTrack: Container,
  st: MailRenderState,
  innerW: number,
  callbacks: MailScreenCallbacks,
): number {
  const { vm, nowMs, doubleRewardTouchpoint, friendActionInFlightIds } = st;
  if (vm.pendingItems.length === 0) {
    const stateNode = createErrorOrLoadingView(vm, innerW, callbacks.onRetry);
    listTrack.addChild(
      stateNode ?? createEmptyStateView({ kind: 'empty_mail', width: innerW, height: 180 }),
    );
    return 180;
  }
  let y = appendInlineErrorBarIfNeeded(listTrack, vm, innerW, callbacks.onRetry);
  for (const item of vm.pendingItems) {
    const card =
      item.kind === 'level_reward'
        ? createLevelRewardCard(item, innerW, {
            isOffline: vm.isOffline,
            doubleRewardTouchpoint,
            callbacks,
          })
        : item.kind === 'border_stub'
          ? createBorderStubCard(item, innerW, nowMs, callbacks)
          : createFriendRequestCard(item, innerW, {
              isOffline: vm.isOffline,
              nowMs,
              friendActionInFlightIds,
              callbacks,
            });
    card.position.set(0, y);
    listTrack.addChild(card);
    y += PENDING_CARD_HEIGHT + CARD_GAP;
  }
  return y;
}

function populateNoticeTrack(
  listTrack: Container,
  st: MailRenderState,
  innerW: number,
  callbacks: MailScreenCallbacks,
  onRerender: () => void,
): number {
  if (st.vm.noticeItems.length === 0) {
    const stateNode = createErrorOrLoadingView(st.vm, innerW, callbacks.onRetry);
    listTrack.addChild(
      stateNode ?? createEmptyStateView({ kind: 'empty_mail', width: innerW, height: 180 }),
    );
    return 180;
  }
  let y = appendInlineErrorBarIfNeeded(listTrack, st.vm, innerW, callbacks.onRetry);
  for (const item of st.vm.noticeItems) {
    const built = createNoticeCard({
      item,
      width: innerW,
      nowMs: st.nowMs,
      expanded: st.expandedAnnouncements.has(item.id),
      onPress: () => {
        if (item.kind === 'announcement') {
          if (st.expandedAnnouncements.has(item.id)) st.expandedAnnouncements.delete(item.id);
          else st.expandedAnnouncements.add(item.id);
          onRerender();
        }
        callbacks.onPressNotice(item);
      },
    });
    built.view.position.set(0, y);
    listTrack.addChild(built.view);
    y += built.height + CARD_GAP;
  }
  return y;
}

function populateMailTabRow(params: {
  readonly tabRow: Container;
  readonly pad: number;
  readonly tabW: number;
  readonly st: MailRenderState;
  readonly onSelectTab: (tab: MailTabId) => void;
}): void {
  const { tabRow, pad, tabW, st, onSelectTab } = params;
  for (const child of tabRow.removeChildren()) child.destroy({ children: true });
  const pendingLabel = st.vm.pendingCount > 0 ? `待处理 ${String(st.vm.pendingCount)}` : '待处理';
  const pendingBtn = createTabButton({
    id: 'pending',
    label: pendingLabel,
    width: tabW,
    selected: st.activeTab === 'pending',
    showUnreadDot: false,
    onSelect: () => {
      onSelectTab('pending');
    },
  });
  pendingBtn.position.set(pad, 0);
  const noticeBtn = createTabButton({
    id: 'notice',
    label: '通知',
    width: tabW,
    selected: st.activeTab === 'notice',
    showUnreadDot: st.vm.unreadNoticeCount > 0,
    onSelect: () => {
      onSelectTab('notice');
    },
  });
  noticeBtn.position.set(pad + tabW + space.s, 0);
  tabRow.addChild(pendingBtn, noticeBtn);
}

function createMailListSkeleton(metrics: UiLayoutMetrics) {
  const view = new Container();
  view.label = 'mail-fullscreen-content';
  const pad = space.m;
  const innerW = metrics.width - pad * 2;
  const tabW = Math.floor((innerW - space.s) / 2);
  const listH = Math.max(180, metrics.height - 160);

  const tabRow = new Container();
  const listViewport = new Container();
  listViewport.position.set(pad, TAB_HEIGHT + space.m);
  listViewport.eventMode = 'static';
  listViewport.hitArea = new Rectangle(0, 0, innerW, listH);
  const listTrack = new Container();
  const mask = new Graphics().rect(0, 0, innerW, listH).fill(color.textPrimary);
  listViewport.addChild(listTrack, mask);
  listTrack.mask = mask;
  view.addChild(tabRow, listViewport);
  return { view, pad, innerW, tabW, listH, tabRow, listViewport, listTrack };
}

/** 创建 H1（待处理）/ H2（通知）整屏站内信内容区。 */
export function createMailScreenContent(
  metrics: UiLayoutMetrics,
  initialVm: MailViewModel,
  callbacks: MailScreenCallbacks,
  initialNowMs?: number,
  initialExtra?: MailScreenExtraState,
): MailScreenHandle {
  const { view, pad, innerW, tabW, listH, tabRow, listViewport, listTrack } =
    createMailListSkeleton(metrics);
  const st: MailRenderState = {
    activeTab: 'pending',
    vm: initialVm,
    nowMs: initialNowMs ?? Date.now(),
    doubleRewardTouchpoint: initialExtra?.doubleRewardTouchpoint ?? null,
    friendActionInFlightIds: new Set(initialExtra?.friendActionInFlightIds ?? []),
    expandedAnnouncements: new Set<string>(),
    scroll: { y: 0, maxScroll: 0, dragging: false, lastY: 0 },
  };
  bindVerticalScroll(listViewport, listTrack, st.scroll);

  const switchTab = (tab: MailTabId) => {
    if (st.activeTab === tab) return;
    st.activeTab = tab;
    st.scroll.y = 0;
    listTrack.y = 0;
    render();
  };
  const render = () => {
    populateMailTabRow({ tabRow, pad, tabW, st, onSelectTab: switchTab });
    for (const child of listTrack.removeChildren()) child.destroy({ children: true });
    const contentH =
      st.activeTab === 'pending'
        ? populatePendingTrack(listTrack, st, innerW, callbacks)
        : populateNoticeTrack(listTrack, st, innerW, callbacks, render);
    st.scroll.maxScroll = Math.max(0, contentH - listH);
    st.scroll.y = Math.max(-st.scroll.maxScroll, Math.min(0, st.scroll.y));
    listTrack.y = Math.round(st.scroll.y);
  };

  render();
  return {
    view,
    setActiveTab: switchTab,
    getActiveTab: () => st.activeTab,
    update(vm, nowMs, doubleRewardTouchpoint, friendActionInFlightIds) {
      st.vm = vm;
      if (nowMs !== undefined) st.nowMs = nowMs;
      if (doubleRewardTouchpoint !== undefined) {
        st.doubleRewardTouchpoint = doubleRewardTouchpoint;
      }
      if (friendActionInFlightIds !== undefined) {
        st.friendActionInFlightIds = new Set(friendActionInFlightIds);
      }
      render();
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
