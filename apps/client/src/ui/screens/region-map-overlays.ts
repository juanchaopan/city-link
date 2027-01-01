/**
 * I1 / I1b 地区地图浮层与底部好友栏组件：
 * - 点击他人城市气泡（看看 + 4 选 1 好友按钮）
 * - 点击本人邀请占位小气泡（剩余时间 + 再次分享卡片）
 * - 底部好友栏（横向滑动好友头像与游戏内昵称；无好友时展示 S1 “+ 邀请好友”）+ 右下“全国”按钮
 * - 好友城市缩略图浮层（当前在用城彩色缩略图 + 全部未删历史城灰色缩略图，实时渲染并自动清理纹理）
 */

import {
  buildViolatedNicknameDisplayName,
  type FriendSummary,
  type RegionMapInviteHold,
  type RegionMapSlotCity,
} from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import {
  type FriendCityPreviewState,
  formatInviteRemainingTime,
} from '../../game/social-map-types';
import { resolveCityDisplayName } from '../../game/start-flow-types';
import { createVisitThumbnail, type VisitThumbnailHandle } from '../../render/visit-thumbnail';
import { createActionButton, createOfflineBadge } from '../components';
import { type BubbleOverlayHandle, createBubbleOverlay, type Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createSystemAvatarBadge, drawEyeIcon } from './my-city-icons';
import { createFriendActionButton, drawFoldedMapIcon } from './social-map-shared';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

export const REGION_BOTTOM_BAR_HEIGHT = 76;
const COUNTRY_BTN_W = 78;
const FRIEND_ITEM_W = 60;
const THUMB_CARD_W = 132;
const THUMB_IMG_H = 82;
const THUMB_CARD_H = 128;
const HORIZONTAL_DRAG_THRESHOLD_PX = 6;

export interface RegionCityBubbleOptions {
  readonly city: RegionMapSlotCity;
  readonly anchor: Point2D;
  readonly metrics: UiLayoutMetrics;
  readonly safeTop: number;
  readonly isOffline: boolean;
  readonly inFlight: boolean;
  readonly instant?: boolean;
  readonly onVisitGrey: (cityId: string) => void;
  readonly onVisitFull: (cityId: string) => void;
  readonly onSendFriendRequest: (playerId: string) => void;
  readonly onAcceptFriendRequest: (playerId: string) => void;
}

function createLookActionButton(width: number, isOffline: boolean, onPress: () => void): Container {
  const wrap = new Container();
  const lookBtn = createActionButton({
    label: '  看看',
    variant: 'cyan',
    width,
    height: size.minTouch,
    disabled: isOffline,
    fontSize: fontSize.caption,
    onPress,
  });
  lookBtn.label = 'region-city-bubble-look';
  lookBtn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  wrap.addChild(lookBtn);

  const eyeG = new Graphics();
  drawEyeIcon(
    eyeG,
    Math.max(18, Math.round(width / 2 - 24)),
    Math.round((size.minTouch - 3) / 2),
    6,
  );
  eyeG.eventMode = 'none';
  wrap.addChild(eyeG);

  if (isOffline) {
    const off = createOfflineBadge(16);
    off.position.set(width - 12, -4);
    wrap.addChild(off);
  }
  return wrap;
}

/** 创建 I1 地区地图点击他人城市弹出的气泡（头像 + 城名 · LvN + 青色“看看” + 右侧 4 选 1 好友按钮）。 */
export function createRegionCityBubble(options: RegionCityBubbleOptions): BubbleOverlayHandle {
  const { city, metrics, isOffline, inFlight } = options;
  const width = 248;
  const height = 108;
  const content = new Container();
  content.label = 'region-city-bubble-content';

  const avatar = createSystemAvatarBadge(city.avatarId, 14);
  avatar.position.set(space.m, space.m);
  const displayName = resolveCityDisplayName(city, city.avatarId);
  const title = createText(
    `${displayName} · Lv${String(city.level)}`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m + 34, 17);
  content.addChild(avatar, title);

  const btnW = Math.floor((width - space.m * 3) / 2);
  const lookWrap = createLookActionButton(btnW, isOffline, () => {
    options.onVisitGrey(city.cityId);
  });
  lookWrap.position.set(space.m, 50);

  const friendWrap = createFriendActionButton({
    friendStatus: city.friendStatus,
    cooldownDaysLeft: city.friendCooldownDaysLeft,
    width: btnW,
    height: size.minTouch,
    isOffline,
    loading: inFlight,
    labelPrefix: 'region-city-bubble-friend',
    onSendRequest: () => {
      options.onSendFriendRequest(city.playerId);
    },
    onAcceptRequest: () => {
      options.onAcceptFriendRequest(city.playerId);
    },
    onVisitFull: () => {
      options.onVisitFull(city.cityId);
    },
  });
  friendWrap.position.set(space.m * 2 + btnW, 50);
  content.addChild(lookWrap, friendWrap);

  const bubble = createBubbleOverlay({
    content,
    width,
    height,
    anchor: options.anchor,
    viewport: { width: metrics.width, height: metrics.height },
    safeTop: options.safeTop,
    instant: options.instant,
  });
  bubble.view.label = 'region-city-bubble';
  return bubble;
}

/** 创建 I1b 点击自己发出的邀请留位占位格弹出的小气泡（剩余时间 + 绿色“再次分享卡片”）。 */
export function createRegionHoldBubble(options: {
  readonly slotId: string;
  readonly hold: RegionMapInviteHold;
  readonly nowMs: number;
  readonly anchor: Point2D;
  readonly metrics: UiLayoutMetrics;
  readonly safeTop: number;
  readonly isOffline: boolean;
  readonly loading: boolean;
  readonly instant?: boolean;
  readonly onReshare: (slotId: string) => void;
}): BubbleOverlayHandle {
  const width = 204;
  const height = 98;
  const content = new Container();
  content.label = 'region-hold-bubble-content';

  const remLabel = createText(
    `留给朋友 · ${formatInviteRemainingTime(options.hold.expiresAt, options.nowMs)}`,
    { fill: color.ink, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  remLabel.anchor.set(0.5, 0);
  remLabel.position.set(width / 2, space.m);
  content.addChild(remLabel);

  const btnW = width - space.m * 2;
  const reshareBtn = createActionButton({
    label: options.loading ? '分享中…' : '再次分享卡片',
    variant: 'green',
    width: btnW,
    height: size.minTouch,
    disabled: options.isOffline || options.loading,
    loading: options.loading,
    fontSize: fontSize.caption,
    onPress: () => {
      options.onReshare(options.slotId);
    },
  });
  reshareBtn.label = 'region-hold-reshare-btn';
  reshareBtn.position.set(space.m, 42);
  reshareBtn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  content.addChild(reshareBtn);

  if (options.isOffline) {
    const off = createOfflineBadge(16);
    off.position.set(space.m + btnW - 12, 38);
    content.addChild(off);
  }

  const bubble = createBubbleOverlay({
    content,
    width,
    height,
    anchor: options.anchor,
    viewport: { width: options.metrics.width, height: options.metrics.height },
    safeTop: options.safeTop,
    instant: options.instant,
  });
  bubble.view.label = 'region-hold-bubble';
  return bubble;
}

export interface FriendPreviewPopoverHandle {
  readonly view: Container;
  destroy(): void;
}

function createThumbLoadingPlaceholder(w: number, h: number): Container {
  const box = new Container();
  box.label = 'friend-thumb-loading';
  box.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, radius.s)
      .fill(color.skeletonBase)
      .circle(w / 2, h / 2, 12)
      .stroke({ color: color.navyDark, width: 3, alpha: 0.6 })
      .moveTo(w / 2, h / 2 - 12)
      .arc(w / 2, h / 2, 12, -Math.PI / 2, Math.PI * 0.65)
      .stroke({ color: color.gold, width: 3, cap: 'round' }),
  );
  return box;
}

interface FriendCityCardInput {
  readonly cityId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly palette: 'color' | 'sepia';
  readonly preview: FriendCityPreviewState | undefined;
  readonly isOffline: boolean;
  readonly onPress: () => void;
}

function buildSingleFriendCityCard(
  input: FriendCityCardInput,
  ownedThumbs: VisitThumbnailHandle[],
  wasDragged: () => boolean,
): ButtonContainer {
  const visual = new Container();
  const imgW = THUMB_CARD_W - 12;
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, THUMB_CARD_W, THUMB_CARD_H, radius.s)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 1.5 }),
  );

  if (input.preview?.status === 'loading') {
    const loader = createThumbLoadingPlaceholder(imgW, THUMB_IMG_H);
    loader.position.set(6, 6);
    visual.addChild(loader);
  } else {
    const thumb = createVisitThumbnail({
      width: imgW,
      height: THUMB_IMG_H,
      palette: input.palette,
      visitSnapshot: input.preview?.snapshot ?? null,
      terrain: input.preview?.terrain ?? null,
      cornerRadius: 6,
    });
    ownedThumbs.push(thumb);
    thumb.view.position.set(6, 6);
    visual.addChild(thumb.view);
  }

  const title = createText(
    input.title,
    { fill: color.ink, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  title.position.set(8, THUMB_IMG_H + 10);
  const sub = createText(input.subtitle, { fill: color.brownMuted, fontSize: fontSize.xs }, false);
  sub.position.set(8, THUMB_IMG_H + 28);
  visual.addChild(title, sub);

  const btn = new ButtonContainer(visual);
  btn.label = `friend-city-card-${input.cityId}`;
  btn.enabled = !input.isOffline;
  btn.hitArea = new Rectangle(0, 0, THUMB_CARD_W, THUMB_CARD_H);
  btn.onPress.connect(() => {
    if (wasDragged()) return;
    input.onPress();
  });
  return btn;
}

function collectFriendCityCards(
  friend: FriendSummary,
  previews: Readonly<Record<string, FriendCityPreviewState>>,
  isOffline: boolean,
  callbacks: {
    readonly onVisitCurrent: (cityId: string) => void;
    readonly onVisitHistory: (cityId: string) => void;
  },
): FriendCityCardInput[] {
  const cards: FriendCityCardInput[] = [];
  if (friend.currentCity) {
    const cur = friend.currentCity;
    const name = resolveCityDisplayName(cur, friend.avatarId);
    cards.push({
      cityId: cur.cityId,
      title: `${name} · Lv${String(cur.level)}`,
      subtitle: '现在',
      palette: 'color',
      preview: previews[cur.cityId],
      isOffline,
      onPress: () => {
        callbacks.onVisitCurrent(cur.cityId);
      },
    });
  }
  for (const hc of friend.historyCities) {
    const name = resolveCityDisplayName(hc, friend.avatarId);
    cards.push({
      cityId: hc.cityId,
      title: `${name} · Lv${String(hc.level)}`,
      subtitle: '已结束',
      palette: 'sepia',
      preview: previews[hc.cityId],
      isOffline,
      onPress: () => {
        callbacks.onVisitHistory(hc.cityId);
      },
    });
  }
  return cards;
}

function bindHorizontalDrag(
  viewport: Container,
  track: Container,
  maxScroll: number,
): { readonly wasDragged: () => boolean } {
  if (maxScroll <= 0) {
    return { wasDragged: () => false };
  }
  let dragging = false;
  let startX = 0;
  let lastX = 0;
  let totalTravel = 0;
  let scrollX = 0;
  let dragged = false;
  viewport.on('pointerdown', (e: FederatedPointerEvent) => {
    e.stopPropagation();
    dragging = true;
    dragged = false;
    startX = e.global.x;
    lastX = e.global.x;
    totalTravel = 0;
  });
  viewport.on('globalpointermove', (e: FederatedPointerEvent) => {
    if (!dragging) return;
    const dx = e.global.x - lastX;
    lastX = e.global.x;
    totalTravel += Math.abs(dx);
    if (
      Math.abs(e.global.x - startX) > HORIZONTAL_DRAG_THRESHOLD_PX ||
      totalTravel > HORIZONTAL_DRAG_THRESHOLD_PX
    ) {
      dragged = true;
    }
    scrollX = Math.max(-maxScroll, Math.min(0, scrollX + dx));
    track.x = Math.round(scrollX);
  });
  const end = () => {
    dragging = false;
  };
  viewport.on('pointerup', end);
  viewport.on('pointerupoutside', end);
  viewport.on('pointercancel', end);
  return { wasDragged: () => dragged };
}

function populateFriendCardTrack(params: {
  readonly view: Container;
  readonly cards: readonly FriendCityCardInput[];
  readonly ownedThumbs: VisitThumbnailHandle[];
  readonly boxW: number;
  readonly boxH: number;
  readonly contentW: number;
}): void {
  const { view, cards, ownedThumbs, boxW, boxH, contentW } = params;
  const pad = space.m;
  if (cards.length === 0) {
    const emptyText = createText(
      '暂无可参观的城市',
      { fill: color.brownMuted, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    emptyText.anchor.set(0.5, 0.5);
    emptyText.position.set(boxW / 2, boxH / 2);
    view.addChild(emptyText);
    return;
  }
  const innerW = boxW - pad * 2;
  const listViewport = new Container();
  listViewport.label = 'friend-cards-viewport';
  listViewport.position.set(pad, pad);
  listViewport.eventMode = 'static';
  listViewport.hitArea = new Rectangle(0, 0, innerW, THUMB_CARD_H);
  const track = new Container();
  track.label = 'friend-cards-track';
  const drag = bindHorizontalDrag(listViewport, track, Math.max(0, contentW - innerW));
  cards.forEach((c, idx) => {
    const cardBtn = buildSingleFriendCityCard(c, ownedThumbs, drag.wasDragged);
    cardBtn.position.set(idx * (THUMB_CARD_W + space.s), 0);
    track.addChild(cardBtn);
  });
  const mask = new Graphics().rect(0, 0, innerW, THUMB_CARD_H).fill(0xffffff);
  listViewport.addChild(track, mask);
  track.mask = mask;
  view.addChild(listViewport);
}

/** 创建 I1 好友栏上方弹出的好友当前/历史城市缩略图卡片浮层。 */
export function createFriendPreviewPopover(options: {
  readonly friend: FriendSummary;
  readonly previews: Readonly<Record<string, FriendCityPreviewState>>;
  readonly metrics: UiLayoutMetrics;
  readonly bottomBarTopY: number;
  readonly isOffline: boolean;
  readonly onVisitCurrent: (cityId: string) => void;
  readonly onVisitHistory: (cityId: string) => void;
}): FriendPreviewPopoverHandle {
  const { friend, previews, metrics, bottomBarTopY, isOffline } = options;
  const ownedThumbs: VisitThumbnailHandle[] = [];
  const cards = collectFriendCityCards(friend, previews, isOffline, {
    onVisitCurrent: options.onVisitCurrent,
    onVisitHistory: options.onVisitHistory,
  });

  const maxCardW = metrics.width - space.m * 2;
  const contentW =
    cards.length > 0 ? cards.length * THUMB_CARD_W + (cards.length - 1) * space.s : 180;
  const boxW = Math.min(maxCardW, Math.max(192, contentW + space.m * 2));
  const boxH = THUMB_CARD_H + space.m * 2;

  const view = new Container();
  view.label = 'region-friend-preview-popover';
  view.position.set(space.m, bottomBarTopY - boxH - space.s);
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, boxW, boxH);
  view.on('pointerdown', (e) => {
    e.stopPropagation();
  });

  view.addChild(
    new Graphics()
      .roundRect(0, 3, boxW, boxH, radius.l)
      .fill({ color: color.scrim, alpha: 0.28 })
      .roundRect(0, 0, boxW, boxH, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.gold, width: 2.2 }),
  );
  populateFriendCardTrack({ view, cards, ownedThumbs, boxW, boxH, contentW });

  return {
    view,
    destroy() {
      for (const h of ownedThumbs) h.destroy();
      ownedThumbs.length = 0;
      view.destroy({ children: true });
    },
  };
}

function resolveFriendLabel(friend: FriendSummary): string {
  const nick = friend.nickname?.trim();
  if (nick && nick.length > 0) return nick;
  if (friend.currentCity) return resolveCityDisplayName(friend.currentCity, friend.avatarId);
  return buildViolatedNicknameDisplayName(friend.avatarId);
}

function createCountryNavButton(isOffline: boolean, onPress: () => void): Container {
  const wrap = new Container();
  wrap.label = 'region-country-btn-wrap';
  const h = REGION_BOTTOM_BAR_HEIGHT;
  const visual = new Container();
  const fill = isOffline ? color.gray : color.cyan;
  const border = isOffline ? color.grayBorder : color.cyanLight;
  visual.addChild(
    new Graphics()
      .roundRect(0, 2, COUNTRY_BTN_W, h - 2, radius.l)
      .fill({ color: color.scrim, alpha: 0.3 })
      .roundRect(0, 0, COUNTRY_BTN_W, h - 2, radius.l)
      .fill(fill)
      .stroke({ color: border, width: 2 }),
  );
  const iconG = new Graphics();
  drawFoldedMapIcon(iconG, COUNTRY_BTN_W / 2, 26, 1.35);
  visual.addChild(iconG);
  const label = createText(
    '全国',
    {
      fill: isOffline ? color.grayLight : color.textPrimary,
      fontSize: fontSize.body,
      fontWeight: 'bold',
    },
    false,
  );
  label.anchor.set(0.5, 0);
  label.position.set(COUNTRY_BTN_W / 2, 46);
  visual.addChild(label);

  const btn = new ButtonContainer(visual);
  btn.label = 'region-open-country-btn';
  btn.enabled = !isOffline;
  btn.hitArea = new Rectangle(0, 0, COUNTRY_BTN_W, h);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(onPress);
  wrap.addChild(btn);

  if (isOffline) {
    const off = createOfflineBadge(18);
    off.label = 'region-country-offline-badge';
    off.position.set(COUNTRY_BTN_W - 14, -4);
    wrap.addChild(off);
  }
  return wrap;
}

function populateFriendsScrollStrip(
  bar: Container,
  params: {
    readonly friends: readonly FriendSummary[];
    readonly selectedFriendId: string | null;
    readonly startX: number;
    readonly availW: number;
    readonly onSelectFriend: (playerId: string) => void;
  },
): void {
  const { friends, selectedFriendId, startX, availW, onSelectFriend } = params;
  const stripViewport = new Container();
  stripViewport.label = 'region-friends-strip-viewport';
  stripViewport.position.set(startX, 6);
  stripViewport.eventMode = 'static';
  stripViewport.hitArea = new Rectangle(0, 0, availW, REGION_BOTTOM_BAR_HEIGHT - 12);

  const track = new Container();
  track.label = 'region-friends-strip-track';
  const drag = bindHorizontalDrag(
    stripViewport,
    track,
    Math.max(0, friends.length * FRIEND_ITEM_W - availW),
  );
  friends.forEach((friend, idx) => {
    const item = new Container();
    const avatar = createSystemAvatarBadge(
      friend.avatarId,
      20,
      friend.playerId === selectedFriendId,
    );
    avatar.position.set(Math.round((FRIEND_ITEM_W - 40) / 2), 2);
    const name = createText(
      resolveFriendLabel(friend).slice(0, 5),
      { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    name.anchor.set(0.5, 0);
    name.position.set(FRIEND_ITEM_W / 2, 44);
    item.addChild(avatar, name);

    const btn = new ButtonContainer(item);
    btn.label = `region-friend-avatar-${friend.playerId}`;
    btn.position.set(idx * FRIEND_ITEM_W, 0);
    btn.hitArea = new Rectangle(0, 0, FRIEND_ITEM_W, REGION_BOTTOM_BAR_HEIGHT - 12);
    btn.onPress.connect(() => {
      if (drag.wasDragged()) return;
      onSelectFriend(friend.playerId);
    });
    track.addChild(btn);
  });

  const mask = new Graphics().rect(0, 0, availW, REGION_BOTTOM_BAR_HEIGHT - 12).fill(0xffffff);
  stripViewport.addChild(track, mask);
  track.mask = mask;
  bar.addChild(stripViewport);
}

function populateEmptyFriendInviteButton(
  bar: Container,
  params: {
    readonly contentX: number;
    readonly availW: number;
    readonly isOffline: boolean;
    readonly atHoldLimit: boolean;
    readonly invitingAuto: boolean;
    readonly onInviteAuto: () => void;
  },
): void {
  const { contentX, availW, isOffline, atHoldLimit, invitingAuto, onInviteAuto } = params;
  const inviteW = Math.min(136, availW);
  const inviteBtn = createActionButton({
    label: invitingAuto ? '邀请中…' : '+ 邀请好友',
    variant: atHoldLimit ? 'gray' : 'green',
    width: inviteW,
    height: size.minTouch,
    disabled: isOffline || invitingAuto,
    loading: invitingAuto,
    fontSize: fontSize.caption,
    onPress: onInviteAuto,
  });
  inviteBtn.label = 'region-empty-invite-btn';
  inviteBtn.position.set(contentX, Math.round((REGION_BOTTOM_BAR_HEIGHT - size.minTouch) / 2));
  inviteBtn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  bar.addChild(inviteBtn);
  if (isOffline) {
    const off = createOfflineBadge(16);
    off.label = 'region-empty-invite-offline-badge';
    off.position.set(contentX + inviteW - 12, inviteBtn.y - 4);
    bar.addChild(off);
  }
}

function createFriendsBarShell(leftBarW: number): {
  readonly bar: Container;
  readonly contentX: number;
  readonly availW: number;
} {
  const bar = new Container();
  bar.label = 'region-friends-bar';
  bar.position.set(space.m, 0);
  bar.eventMode = 'static';
  bar.hitArea = new Rectangle(0, 0, leftBarW, REGION_BOTTOM_BAR_HEIGHT);
  bar.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  bar.addChild(
    new Graphics()
      .roundRect(0, 0, leftBarW, REGION_BOTTOM_BAR_HEIGHT, radius.l)
      .fill({ color: color.navyDark, alpha: 0.94 })
      .stroke({ color: color.gold, width: 2 }),
  );
  const title = createText(
    '好友',
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.anchor.set(0, 0.5);
  title.position.set(space.m, REGION_BOTTOM_BAR_HEIGHT / 2);
  bar.addChild(title);
  const contentX = space.m + Math.ceil(title.width) + space.s;
  return { bar, contentX, availW: Math.max(84, leftBarW - contentX - space.s) };
}

/** 创建 I1 底部左侧好友栏（支持横向滑动与 S1 无好友空态“+ 邀请好友”）及右下“全国”按钮。 */
export function createRegionBottomBar(options: {
  readonly metrics: UiLayoutMetrics;
  readonly friends: readonly FriendSummary[];
  readonly selectedFriendId: string | null;
  readonly isOffline: boolean;
  readonly atHoldLimit: boolean;
  readonly invitingAuto: boolean;
  readonly onSelectFriend: (playerId: string) => void;
  readonly onInviteAuto: () => void;
  readonly onOpenCountryMap: () => void;
}): { readonly view: Container; readonly topY: number } {
  const { metrics, friends, selectedFriendId, isOffline, atHoldLimit, invitingAuto } = options;
  const topY = metrics.height - metrics.bottom - REGION_BOTTOM_BAR_HEIGHT - space.m;
  const view = new Container();
  view.label = 'region-bottom-bar';
  view.position.set(0, topY);

  const leftBarW = metrics.width - space.m * 2 - COUNTRY_BTN_W - space.s;
  const { bar, contentX, availW } = createFriendsBarShell(leftBarW);

  if (friends.length === 0) {
    populateEmptyFriendInviteButton(bar, {
      contentX,
      availW,
      isOffline,
      atHoldLimit,
      invitingAuto,
      onInviteAuto: options.onInviteAuto,
    });
  } else {
    populateFriendsScrollStrip(bar, {
      friends,
      selectedFriendId,
      startX: contentX,
      availW,
      onSelectFriend: options.onSelectFriend,
    });
  }

  const countryBtn = createCountryNavButton(isOffline, options.onOpenCountryMap);
  countryBtn.position.set(metrics.width - space.m - COUNTRY_BTN_W, 0);
  view.addChild(bar, countryBtn);
  return { view, topY };
}
