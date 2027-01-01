/**
 * 地区地图（I1/I1b）、全国地图（I2）、参观模式（I3/I3a/I3b/I3c）与邻居气泡（G4b）共用的
 * 矢量图标、气候标识、4 态好友操作按钮、头像气泡内容、轻提示条与拖拽缩放手势控制器。
 */

import type { Climate, FriendRelationStatus } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import { formatFriendCooldownLabel } from '../../game/social-map-types';
import { createActionButton, createOfflineBadge, resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { createSystemAvatarBadge, drawEyeIcon } from './my-city-icons';
import type { UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, radius, size, space } = tokens;

export interface ClimateDisplayMeta {
  readonly label: string;
  readonly mapFill: number;
  readonly tileBase: number;
  readonly tileLight: number;
  readonly tileForest: number;
}

export const CLIMATE_META: Readonly<Record<Climate, ClimateDisplayMeta>> = {
  cold: {
    label: '寒冷',
    mapFill: 0xd0e3ef,
    tileBase: 0xaec9bc,
    tileLight: 0xc5dcd1,
    tileForest: 0x6f9680,
  },
  temperate: {
    label: '温和',
    mapFill: 0xd4e8b4,
    tileBase: 0x9ec479,
    tileLight: 0xb7d98e,
    tileForest: 0x6ea054,
  },
  hot: {
    label: '炎热',
    mapFill: 0xf4e3b8,
    tileBase: 0xd6c484,
    tileLight: 0xe6d69c,
    tileForest: 0x8ea356,
  },
};

/** 绘制寒冷雪花 / 温和晴云 / 炎热暖阳矢量图标。 */
export function drawClimateIcon(
  g: Graphics,
  climate: Climate,
  cx: number,
  cy: number,
  r = 7,
): void {
  if (climate === 'cold') {
    for (let i = 0; i < 3; i += 1) {
      const angle = (i * Math.PI) / 3;
      const dx = Math.cos(angle) * r;
      const dy = Math.sin(angle) * r;
      g.moveTo(cx - dx, cy - dy)
        .lineTo(cx + dx, cy + dy)
        .stroke({ color: 0x72bce8, width: 1.8, cap: 'round' });
    }
    g.circle(cx, cy, r * 0.28).fill(0xd9f2ff);
    return;
  }
  if (climate === 'hot') {
    g.circle(cx, cy, r * 0.56).fill(color.sunGold);
    for (let i = 0; i < 8; i += 1) {
      const a = (i * Math.PI) / 4;
      g.moveTo(cx + Math.cos(a) * r * 0.72, cy + Math.sin(a) * r * 0.72)
        .lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r)
        .stroke({ color: color.warningAmber, width: 1.4, cap: 'round' });
    }
    return;
  }
  // temperate: 暖阳 + 小白云
  g.circle(cx - r * 0.16, cy - r * 0.12, r * 0.52).fill(color.sunGold);
  g.circle(cx + r * 0.22, cy + r * 0.22, r * 0.38).fill(color.textPrimary);
  g.circle(cx - r * 0.1, cy + r * 0.28, r * 0.3).fill(color.textPrimary);
  g.roundRect(cx - r * 0.36, cy + r * 0.16, r * 0.92, r * 0.42, r * 0.2).fill(color.textPrimary);
}

/** 绘制顶部栏城市/地区小图标（I1 顶栏）。 */
export function drawRegionBadgeIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.roundRect(cx - 8 * s, cy - 1 * s, 4.5 * s, 8 * s, 1 * s).fill(0xd89be0);
  g.roundRect(cx - 2.5 * s, cy - 7 * s, 5.5 * s, 14 * s, 1 * s).fill(color.skyTop);
  g.roundRect(cx + 3.5 * s, cy - 3 * s, 4.5 * s, 10 * s, 1 * s).fill(color.goldLight);
  g.rect(cx - 0.8 * s, cy - 4.5 * s, 1.8 * s, 2.2 * s).fill(color.navyDark);
  g.rect(cx - 0.8 * s, cy - 0.5 * s, 1.8 * s, 2.2 * s).fill(color.navyDark);
}

/** 绘制折叠地图图标（I1 右下“全国”与 I2 顶栏共用）。 */
export function drawFoldedMapIcon(g: Graphics, cx: number, cy: number, scale = 1): void {
  const s = scale;
  g.poly([
    cx - 9 * s,
    cy - 6 * s,
    cx - 3 * s,
    cy - 8 * s,
    cx - 3 * s,
    cy + 6 * s,
    cx - 9 * s,
    cy + 8 * s,
  ]).fill(color.parchment);
  g.poly([
    cx - 3 * s,
    cy - 8 * s,
    cx + 3 * s,
    cy - 5.5 * s,
    cx + 3 * s,
    cy + 8.5 * s,
    cx - 3 * s,
    cy + 6 * s,
  ]).fill(color.greenLight);
  g.poly([
    cx + 3 * s,
    cy - 5.5 * s,
    cx + 9 * s,
    cy - 8 * s,
    cx + 9 * s,
    cy + 6 * s,
    cx + 3 * s,
    cy + 8.5 * s,
  ]).fill(color.skyTop);
  g.poly([
    cx - 9 * s,
    cy - 6 * s,
    cx - 3 * s,
    cy - 8 * s,
    cx + 3 * s,
    cy - 5.5 * s,
    cx + 9 * s,
    cy - 8 * s,
    cx + 9 * s,
    cy + 6 * s,
    cx + 3 * s,
    cy + 8.5 * s,
    cx - 3 * s,
    cy + 6 * s,
    cx - 9 * s,
    cy + 8 * s,
  ]).stroke({ color: color.navyDark, width: 1.3 * s, join: 'round' });
}

/** 创建 I1 / I2 / I3 / I3a / I3b 共用的圆形深青金边 `<` 返回按钮（44×44 点击区）。 */
export function createCircularTopBackButton(label: string, onBack: () => void): ButtonContainer {
  const dim = size.backButton;
  const r = dim / 2;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .circle(r, r + 1.5, r - 2)
      .fill({ color: color.scrim, alpha: 0.3 })
      .circle(r, r, r - 2)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const glyph = createText('<', { fill: color.goldLight, fontSize: 20, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(r - 1, r);
  visual.addChild(glyph);

  const btn = new ButtonContainer(visual);
  btn.label = label;
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(onBack);
  return btn;
}

/** 计算顶部栏位于微信胶囊左侧的可用矩形区域。 */
export function computeCapsuleLeftBarRect(metrics: UiLayoutMetrics): {
  readonly topY: number;
  readonly leftX: number;
  readonly barW: number;
  readonly pillY: number;
  readonly pillH: number;
  readonly bottomY: number;
} {
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const barW = Math.max(176, metrics.width - leftX - rightReserve);
  const pillH = size.topBarHeight;
  const pillY = topY + Math.round((size.backButton - pillH) / 2);
  const bottomY = Math.max(
    topY + size.backButton,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
  return { topY, leftX, barW, pillY, pillH, bottomY };
}

export interface FriendActionButtonOptions {
  readonly friendStatus: FriendRelationStatus;
  readonly cooldownDaysLeft?: number;
  readonly width: number;
  readonly height?: number;
  readonly isOffline?: boolean;
  readonly loading?: boolean;
  /** 已处于 I3 彩色实地参观页内时，已好友态不显示重复切入按钮。 */
  readonly alreadyVisitingFull?: boolean;
  readonly labelPrefix?: string;
  readonly onSendRequest?: () => void;
  readonly onAcceptRequest?: () => void;
  readonly onVisitFull?: () => void;
}

interface ResolvedFriendButtonSpec {
  readonly label: string;
  readonly variant: 'green' | 'gray';
  readonly disabled: boolean;
  readonly showEye: boolean;
  readonly showOfflineBadge: boolean;
  readonly onPress?: () => void;
}

function makeDisabledSpec(label: string): ResolvedFriendButtonSpec {
  return { label, variant: 'gray', disabled: true, showEye: false, showOfflineBadge: false };
}

function resolveFriendButtonSpec(options: FriendActionButtonOptions): ResolvedFriendButtonSpec {
  const isOffline = Boolean(options.isOffline);
  const blocked = isOffline || Boolean(options.loading);
  const status = options.friendStatus;

  if (status === 'pending_sent') return makeDisabledSpec('已申请');
  if (status === 'cooldown') {
    return makeDisabledSpec(formatFriendCooldownLabel(options.cooldownDaysLeft ?? 1));
  }
  if (status === 'accepted') {
    if (options.alreadyVisitingFull) return makeDisabledSpec('已是好友');
    return {
      label: '实地参观',
      variant: 'green',
      disabled: blocked,
      showEye: true,
      showOfflineBadge: isOffline,
      onPress: options.onVisitFull,
    };
  }
  const isReceived = status === 'pending_received';
  return {
    label: isReceived ? '同意好友' : '加好友',
    variant: 'green',
    disabled: blocked,
    showEye: false,
    showOfflineBadge: isOffline,
    onPress: isReceived
      ? (options.onAcceptRequest ?? options.onSendRequest)
      : options.onSendRequest,
  };
}

/** 创建 I1 城市气泡、I3c 头像气泡与 G4b 邻居气泡共用的 4 选 1 好友操作按钮。 */
export function createFriendActionButton(options: FriendActionButtonOptions): Container {
  const wrap = new Container();
  const prefix = options.labelPrefix ?? 'friend-action';
  wrap.label = `${prefix}-wrap`;
  const spec = resolveFriendButtonSpec(options);
  const h = Math.max(size.minTouch, options.height ?? size.minTouch);
  const compactFont = spec.label.length >= 6 ? fontSize.xs : fontSize.caption;

  const btn = createActionButton({
    label: spec.showEye ? `  ${spec.label}` : spec.label,
    variant: spec.variant,
    width: options.width,
    height: h,
    disabled: spec.disabled,
    loading: Boolean(options.loading),
    fontSize: compactFont,
    onPress: spec.onPress,
  });
  btn.label = `${prefix}-btn`;
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  wrap.addChild(btn);

  if (spec.showEye && !options.loading) {
    const eyeG = new Graphics();
    drawEyeIcon(
      eyeG,
      Math.max(18, Math.round(options.width * 0.5 - 38)),
      Math.round((h - 3) / 2),
      6.5,
    );
    eyeG.eventMode = 'none';
    wrap.addChild(eyeG);
  }
  if (spec.showOfflineBadge) {
    const badge = createOfflineBadge(16);
    badge.label = `${prefix}-offline-badge`;
    badge.position.set(options.width - 12, -4);
    wrap.addChild(badge);
  }
  return wrap;
}

export interface FriendProfileBubbleOptions {
  readonly avatarId: number;
  readonly cityName: string;
  readonly level: number;
  readonly regionName?: string;
  readonly friendStatus: FriendRelationStatus;
  readonly cooldownDaysLeft?: number;
  readonly width: number;
  readonly isOffline?: boolean;
  readonly loading?: boolean;
  readonly alreadyVisitingFull?: boolean;
  readonly labelPrefix?: string;
  readonly onSendRequest?: () => void;
  readonly onAcceptRequest?: () => void;
  readonly onVisitFull?: () => void;
}

/** 创建 G4b / I3c 头像气泡内容区（系统动物头像 + 城名 · LvN + 可选地区名 + 4 选 1 好友按钮）。 */
export function createFriendProfileBubbleContent(options: FriendProfileBubbleOptions): {
  readonly content: Container;
  readonly height: number;
} {
  const content = new Container();
  const prefix = options.labelPrefix ?? 'profile-bubble';
  content.label = `${prefix}-content`;

  const avatar = createSystemAvatarBadge(options.avatarId, 16);
  avatar.position.set(space.m, space.m);
  content.addChild(avatar);

  const title = createText(
    `${options.cityName} · Lv${String(options.level)}`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m + 40, options.regionName ? 12 : 20);
  content.addChild(title);

  let btnY = 54;
  if (options.regionName) {
    const regionLabel = createText(
      options.regionName,
      { fill: color.brownMuted, fontSize: fontSize.xs },
      false,
    );
    regionLabel.position.set(space.m + 40, 32);
    content.addChild(regionLabel);
    btnY = 58;
  }

  const actionBtn = createFriendActionButton({
    friendStatus: options.friendStatus,
    cooldownDaysLeft: options.cooldownDaysLeft,
    width: options.width - space.m * 2,
    height: size.minTouch,
    isOffline: options.isOffline,
    loading: options.loading,
    alreadyVisitingFull: options.alreadyVisitingFull,
    labelPrefix: prefix,
    onSendRequest: options.onSendRequest,
    onAcceptRequest: options.onAcceptRequest,
    onVisitFull: options.onVisitFull,
  });
  actionBtn.position.set(space.m, btnY);
  content.addChild(actionBtn);

  return { content, height: btnY + size.minTouch + space.m };
}

/** 创建可点击消隐的顶部轻提示条（用于老玩家邀请码反馈、原留位被占提示与联网提示，不遮挡核心操作）。 */
export function createDismissibleNoticeBanner(options: {
  readonly message: string;
  readonly metrics: UiLayoutMetrics;
  readonly topY?: number;
  readonly label?: string;
  readonly onDismiss?: () => void;
}): Container {
  const { message, metrics, onDismiss } = options;
  const maxW = Math.min(340, metrics.width - space.l * 2);
  const text = createText(
    message,
    {
      fill: color.goldBright,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      wordWrap: true,
      wordWrapWidth: maxW - space.l * 2,
    },
    false,
  );
  const pillW = Math.min(maxW, Math.max(148, Math.ceil(text.width) + space.l * 2));
  const pillH = Math.max(34, Math.ceil(text.height) + space.m);

  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 2, pillW, pillH, radius.pill)
      .fill({ color: color.scrim, alpha: 0.3 })
      .roundRect(0, 0, pillW, pillH, radius.pill)
      .fill({ color: color.navy, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.6 }),
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(pillW / 2, pillH / 2);
  visual.addChild(text);

  const btn = new ButtonContainer(visual);
  btn.label = options.label ?? 'social-notice-banner';
  btn.hitArea = new Rectangle(0, 0, pillW, Math.max(size.minTouch, pillH));
  const y = options.topY ?? Math.max(resolveTopBarY(metrics) + size.backButton + space.s, 96);
  btn.position.set(Math.round((metrics.width - pillW) / 2), y);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  if (onDismiss) {
    btn.onPress.connect(onDismiss);
  }
  return btn;
}

export interface PanZoomState {
  offsetX: number;
  offsetY: number;
  scale: number;
  readonly minScale: number;
  readonly maxScale: number;
  readonly maxPanX: number;
  readonly maxPanY: number;
}

export interface PanZoomHandle {
  handleWheelZoom(event: WheelZoomInput): void;
  cancelPointer(pointerId: number | null): void;
  destroy(): void;
}

function clampPanZoom(st: PanZoomState): void {
  st.scale = Math.max(st.minScale, Math.min(st.maxScale, st.scale));
  const limX = st.maxPanX * st.scale;
  const limY = st.maxPanY * st.scale;
  st.offsetX = Math.max(-limX, Math.min(limX, st.offsetX));
  st.offsetY = Math.max(-limY, Math.min(limY, st.offsetY));
}

interface PanZoomGestureTracker {
  readonly pointers: Map<number, { x: number; y: number }>;
  dragMoved: boolean;
  lastPinchDist: number;
}

function measurePinchDistance(pointers: Map<number, { x: number; y: number }>): number {
  const vals = Array.from(pointers.values());
  const a = vals[0];
  const b = vals[1];
  return a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
}

function applyPanZoomMove(
  tracker: PanZoomGestureTracker,
  st: PanZoomState,
  e: FederatedPointerEvent,
  onTransform: () => void,
): void {
  const prev = tracker.pointers.get(e.pointerId);
  if (!prev) return;
  const dx = e.global.x - prev.x;
  const dy = e.global.y - prev.y;
  tracker.pointers.set(e.pointerId, { x: e.global.x, y: e.global.y });
  if (Math.hypot(dx, dy) > 3) tracker.dragMoved = true;

  if (tracker.pointers.size >= 2) {
    const dist = measurePinchDistance(tracker.pointers);
    if (tracker.lastPinchDist > 8 && dist > 8) {
      st.scale *= dist / tracker.lastPinchDist;
      clampPanZoom(st);
      onTransform();
    }
    tracker.lastPinchDist = dist;
    return;
  }
  st.offsetX += dx;
  st.offsetY += dy;
  clampPanZoom(st);
  onTransform();
}

/** 为地区地图（I1）与全国地图（I2）提供统一的单指拖拽、双指捏合与滚轮缩放手势。 */
export function attachPanZoomGestures(
  hitTarget: Container,
  st: PanZoomState,
  callbacks: {
    readonly onTransform: () => void;
    readonly onTapBackground?: () => void;
  },
): PanZoomHandle {
  const tracker: PanZoomGestureTracker = {
    pointers: new Map(),
    dragMoved: false,
    lastPinchDist: 0,
  };

  const onDown = (e: FederatedPointerEvent) => {
    tracker.pointers.set(e.pointerId, { x: e.global.x, y: e.global.y });
    tracker.dragMoved = false;
    if (tracker.pointers.size === 2) tracker.lastPinchDist = measurePinchDistance(tracker.pointers);
  };
  const onMove = (e: FederatedPointerEvent) => {
    applyPanZoomMove(tracker, st, e, callbacks.onTransform);
  };
  const onUp = (e: FederatedPointerEvent) => {
    const wasSingle = tracker.pointers.size === 1 && tracker.pointers.has(e.pointerId);
    tracker.pointers.delete(e.pointerId);
    if (tracker.pointers.size < 2) tracker.lastPinchDist = 0;
    if (wasSingle && !tracker.dragMoved) callbacks.onTapBackground?.();
  };

  hitTarget.on('pointerdown', onDown);
  hitTarget.on('globalpointermove', onMove);
  hitTarget.on('pointerup', onUp);
  hitTarget.on('pointerupoutside', onUp);
  hitTarget.on('pointercancel', onUp);

  return {
    handleWheelZoom(event) {
      st.scale *= event.deltaY < 0 ? 1.1 : 0.9;
      clampPanZoom(st);
      callbacks.onTransform();
    },
    cancelPointer(pointerId) {
      if (pointerId === null) tracker.pointers.clear();
      else tracker.pointers.delete(pointerId);
      tracker.lastPinchDist = 0;
    },
    destroy() {
      hitTarget.off('pointerdown', onDown);
      hitTarget.off('globalpointermove', onMove);
      hitTarget.off('pointerup', onUp);
      hitTarget.off('pointerupoutside', onUp);
      hitTarget.off('pointercancel', onUp);
      tracker.pointers.clear();
    },
  };
}
