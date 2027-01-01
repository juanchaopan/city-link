/**
 * I1 / I1b 地区地图整屏：
 * - 顶部栏（胶囊左侧）：圆形返回按钮 + `<地区名> · <气候图标><气候名>`
 * - 中间可拖拽可缩放的 4×4 等距地区地图（含城市、连线、空位“＋”、邀请留位灰色人形占位与 3/3 提示）
 * - 互斥浮层：城市气泡 / 本人留位再分享气泡 / 底部好友当前与历史城市缩略图卡片
 * - 底部好友栏（支持 S1 无好友空态）+ 右下“全国”按钮
 */

import type { VisitMode } from '@city-link/protocol';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { FriendCityPreviewState, SocialMapViewModel } from '../../game/social-map-types';
import { createNavyBackdrop } from '../components';
import type { BubbleOverlayHandle } from '../overlay';
import { type AsyncScreenStateHandle, createAsyncScreenState } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import { buildRegionMapWorld, type IsoPoint } from './region-map-draw';
import {
  createFriendPreviewPopover,
  createRegionBottomBar,
  createRegionCityBubble,
  createRegionHoldBubble,
  type FriendPreviewPopoverHandle,
} from './region-map-overlays';
import {
  attachPanZoomGestures,
  CLIMATE_META,
  computeCapsuleLeftBarRect,
  createCircularTopBackButton,
  createDismissibleNoticeBanner,
  drawClimateIcon,
  drawRegionBadgeIcon,
  type PanZoomState,
} from './social-map-shared';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, space } = tokens;

export interface RegionMapScreenCallbacks {
  readonly onBack: () => void;
  readonly onRetry: () => void;
  readonly onSelectCity: (slotId: string) => void;
  readonly onSelectHold: (slotId: string, isCrossRegion: boolean) => void;
  readonly onSelectFriend: (playerId: string) => void;
  readonly onClearSelection: () => void;
  readonly onInviteSlot: (slotId?: string) => void;
  readonly onSendFriendRequest: (playerId: string) => void;
  readonly onAcceptFriendRequest: (playerId: string) => void;
  readonly onOpenVisit: (cityId: string, mode: VisitMode) => void;
  readonly onOpenCountryMap: () => void;
  readonly onDismissNotice?: () => void;
}

export interface RegionMapScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialViewModel: SocialMapViewModel;
  readonly isOnline: () => boolean;
  readonly callbacks: RegionMapScreenCallbacks;
  readonly now?: () => number;
  readonly instant?: boolean;
}

export interface RegionMapScreenHandle extends ScreenView {
  update(vm: SocialMapViewModel): void;
}

function appendRegionTopBarContent(params: {
  readonly view: Container;
  readonly pillX: number;
  readonly pillW: number;
  readonly cy: number;
  readonly region: NonNullable<SocialMapViewModel['regionMap']>['region'] | undefined;
}): void {
  const { view, pillX, pillW, cy, region } = params;
  const regionName = region?.name ?? '地区地图';
  const climate = region?.climate;
  const climateLabel = climate ? CLIMATE_META[climate].label : null;

  const titlePrefix = createText(
    climateLabel ? `${regionName} ·` : regionName,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const climateText = climateLabel
    ? createText(
        climateLabel,
        { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
        false,
      )
    : null;

  const climateExtraW = climateText ? 28 + Math.ceil(climateText.width) : 0;
  const totalW = 24 + Math.ceil(titlePrefix.width) + climateExtraW;
  let cx = pillX + Math.max(12, Math.round((pillW - totalW) / 2));

  const iconsG = new Graphics();
  drawRegionBadgeIcon(iconsG, cx + 9, cy, 0.9);
  cx += 24;
  titlePrefix.anchor.set(0, 0.5);
  titlePrefix.position.set(cx, cy);
  cx += Math.ceil(titlePrefix.width) + 6;
  view.addChild(iconsG, titlePrefix);

  if (climate && climateText) {
    drawClimateIcon(iconsG, climate, cx + 9, cy, 7.5);
    climateText.anchor.set(0, 0.5);
    climateText.position.set(cx + 22, cy);
    view.addChild(climateText);
  }
}

function createRegionTopBar(
  metrics: UiLayoutMetrics,
  vm: SocialMapViewModel,
  onBack: () => void,
): { readonly view: Container; readonly bottomY: number } {
  const bar = computeCapsuleLeftBarRect(metrics);
  const view = new Container();
  view.label = 'region-map-top-bar';

  const backBtn = createCircularTopBackButton('region-map-back-btn', onBack);
  backBtn.position.set(bar.leftX, bar.topY);
  const pillX = bar.leftX + 52;
  const pillW = Math.max(120, bar.barW - 52);
  view.addChild(
    new Graphics()
      .roundRect(pillX, bar.pillY, pillW, bar.pillH, bar.pillH / 2)
      .fill({ color: color.navySurface, alpha: 0.96 })
      .stroke({ color: color.gold, width: 2 }),
    backBtn,
  );
  appendRegionTopBarContent({
    view,
    pillX,
    pillW,
    cy: bar.pillY + bar.pillH / 2,
    region: vm.regionMap?.region,
  });
  return { view, bottomY: bar.bottomY };
}

interface RegionRenderSnapshot {
  readonly region: NonNullable<SocialMapViewModel['regionMap']>['region'] | undefined;
  readonly regionMap: SocialMapViewModel['regionMap'];
  readonly regionMapLoading: boolean;
  readonly regionMapError: string | null;
  readonly invitingSlotId: string | null;
  readonly holdLimitHintVisible: boolean;
  readonly lastLimitSlotId: string | null;
  readonly isOffline: boolean;
  readonly friends: SocialMapViewModel['friends'];
  readonly selectedFriendId: string | null;
  readonly atHoldLimit: boolean;
  readonly invitingAuto: boolean;
  readonly selection: SocialMapViewModel['selection'];
  readonly selectedCityInFlight: boolean;
  readonly selectedHoldLoading: boolean;
  readonly selectedFriendPreviews: readonly (FriendCityPreviewState | undefined)[];
  readonly notice: string | null;
  readonly lastShareFeedback: SocialMapViewModel['lastShareFeedback'];
}

interface RegionMapScreenRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly options: RegionMapScreenOptions;
  readonly mapLayer: Container;
  readonly overlayLayer: Container;
  readonly bottomLayer: Container;
  readonly topBarLayer: Container;
  readonly noticeLayer: Container;
  readonly panZoom: PanZoomState;
  readonly baseCenter: IsoPoint;
  vm: SocialMapViewModel;
  lastRender: RegionRenderSnapshot | null;
  slotPositions: ReadonlyMap<string, IsoPoint>;
  activeBubble: BubbleOverlayHandle | null;
  activeFriendPopover: FriendPreviewPopoverHandle | null;
  asyncState: AsyncScreenStateHandle | null;
  lastLimitSlotId: string | null;
  topBarBottomY: number;
  bottomBarTopY: number;
}

function worldToScreen(rt: RegionMapScreenRuntime, pt: IsoPoint): IsoPoint {
  return {
    x: rt.baseCenter.x + rt.panZoom.offsetX + pt.x * rt.panZoom.scale,
    y: rt.baseCenter.y + rt.panZoom.offsetY + pt.y * rt.panZoom.scale,
  };
}

function clearOverlays(rt: RegionMapScreenRuntime): void {
  rt.activeBubble?.destroy();
  rt.activeBubble = null;
  rt.activeFriendPopover?.destroy();
  rt.activeFriendPopover = null;
  for (const ch of rt.overlayLayer.removeChildren()) ch.destroy({ children: true });
}

function mountCitySelectionBubble(
  rt: RegionMapScreenRuntime,
  selection: Extract<SocialMapViewModel['selection'], { readonly kind: 'city' }>,
  isOffline: boolean,
): void {
  const worldPt = rt.slotPositions.get(selection.slotId) ?? { x: 0, y: 0 };
  const anchor = worldToScreen(rt, worldPt);
  rt.activeBubble = createRegionCityBubble({
    city: selection.city,
    anchor: { x: anchor.x, y: anchor.y - 16 },
    metrics: rt.metrics,
    safeTop: rt.topBarBottomY,
    isOffline,
    inFlight: rt.vm.friendActionInFlightIds.includes(selection.city.playerId),
    instant: rt.options.instant,
    onVisitGrey: (cityId) => {
      rt.options.callbacks.onOpenVisit(cityId, 'grey');
    },
    onVisitFull: (cityId) => {
      rt.options.callbacks.onOpenVisit(cityId, 'full');
    },
    onSendFriendRequest: (playerId) => {
      rt.options.callbacks.onSendFriendRequest(playerId);
    },
    onAcceptFriendRequest: (playerId) => {
      rt.options.callbacks.onAcceptFriendRequest(playerId);
    },
  });
  rt.overlayLayer.addChild(rt.activeBubble.view);
}

function mountHoldSelectionBubble(
  rt: RegionMapScreenRuntime,
  selection: Extract<SocialMapViewModel['selection'], { readonly kind: 'hold' }>,
  isOffline: boolean,
): void {
  if (!selection.hold.isSelf) return;
  const worldPt = rt.slotPositions.get(selection.slotId) ?? { x: 0, y: 0 };
  const anchor = worldToScreen(rt, worldPt);
  const nowMs = rt.options.now?.() ?? rt.vm.regionMap?.serverTime ?? Date.now();
  rt.activeBubble = createRegionHoldBubble({
    slotId: selection.slotId,
    hold: selection.hold,
    nowMs,
    anchor: { x: anchor.x, y: anchor.y - 16 },
    metrics: rt.metrics,
    safeTop: rt.topBarBottomY,
    isOffline,
    loading: rt.vm.invitingSlotId === selection.slotId,
    instant: rt.options.instant,
    onReshare: (slotId) => {
      rt.options.callbacks.onInviteSlot(slotId);
    },
  });
  rt.overlayLayer.addChild(rt.activeBubble.view);
}

function mountFriendSelectionPopover(
  rt: RegionMapScreenRuntime,
  playerId: string,
  isOffline: boolean,
): void {
  const friend = rt.vm.friends.find((f) => f.playerId === playerId);
  if (!friend) return;
  rt.activeFriendPopover = createFriendPreviewPopover({
    friend,
    previews: rt.vm.friendPreviews,
    metrics: rt.metrics,
    bottomBarTopY: rt.bottomBarTopY,
    isOffline,
    onVisitCurrent: (cityId) => {
      rt.options.callbacks.onOpenVisit(cityId, 'full');
    },
    onVisitHistory: (cityId) => {
      rt.options.callbacks.onOpenVisit(cityId, 'history');
    },
  });
  rt.overlayLayer.addChild(rt.activeFriendPopover.view);
}

function mountRegionSelectionOverlay(rt: RegionMapScreenRuntime): void {
  clearOverlays(rt);
  const isOffline = !rt.options.isOnline() || rt.vm.regionMapOffline;
  const sel = rt.vm.selection;
  if (sel.kind === 'city') {
    mountCitySelectionBubble(rt, sel, isOffline);
  } else if (sel.kind === 'hold') {
    mountHoldSelectionBubble(rt, sel, isOffline);
  } else if (sel.kind === 'friend') {
    mountFriendSelectionPopover(rt, sel.playerId, isOffline);
  }
}

function syncBubbleAnchorOnPan(rt: RegionMapScreenRuntime): void {
  if (!rt.activeBubble) return;
  if (rt.vm.selection.kind === 'city' || rt.vm.selection.kind === 'hold') {
    const pt = rt.slotPositions.get(rt.vm.selection.slotId);
    if (pt) {
      const screen = worldToScreen(rt, pt);
      rt.activeBubble.updateAnchor(screen.x, screen.y - 16);
    }
  }
}

function renderRegionMapLayer(rt: RegionMapScreenRuntime): void {
  rt.asyncState?.destroy();
  rt.asyncState = null;
  for (const ch of rt.mapLayer.removeChildren()) ch.destroy({ children: true });
  rt.slotPositions = new Map();

  const { vm, options, metrics } = rt;
  if (!vm.regionMap) {
    const phase = vm.regionMapError ? 'error' : vm.regionMapLoading ? 'spinner' : 'skeleton';
    rt.asyncState = createAsyncScreenState({
      width: metrics.width - space.l * 2,
      height: 220,
      phase,
      onRetry: options.callbacks.onRetry,
    });
    rt.asyncState.view.position.set(space.l, rt.topBarBottomY + 48);
    rt.mapLayer.addChild(rt.asyncState.view);
    return;
  }

  const nowMs = options.now?.() ?? vm.regionMap.serverTime;
  const isOffline = !options.isOnline() || vm.regionMapOffline;
  const built = buildRegionMapWorld({
    regionMap: vm.regionMap,
    nowMs,
    isOffline,
    invitingSlotId: vm.invitingSlotId,
    holdLimitHintVisible: vm.holdLimitHintVisible,
    lastLimitSlotId: rt.lastLimitSlotId,
    onTapCity: (slotId) => {
      options.callbacks.onSelectCity(slotId);
    },
    onTapInvite: (slotId) => {
      rt.lastLimitSlotId = slotId;
      options.callbacks.onInviteSlot(slotId);
    },
    onTapHold: (slotId, isCross) => {
      options.callbacks.onSelectHold(slotId, isCross);
    },
  });
  built.world.position.set(
    rt.baseCenter.x + rt.panZoom.offsetX,
    rt.baseCenter.y + rt.panZoom.offsetY,
  );
  built.world.scale.set(rt.panZoom.scale, rt.panZoom.scale);
  rt.slotPositions = built.slotPositions;
  rt.mapLayer.addChild(built.world);
}

function renderRegionNoticeLayer(rt: RegionMapScreenRuntime): void {
  for (const ch of rt.noticeLayer.removeChildren()) ch.destroy({ children: true });
  const msg =
    rt.vm.notice ??
    (rt.vm.lastShareFeedback ? `已调起邀请分享：${rt.vm.lastShareFeedback.shareTitle}` : null);
  if (!msg) return;
  rt.noticeLayer.addChild(
    createDismissibleNoticeBanner({
      message: msg,
      metrics: rt.metrics,
      topY: rt.topBarBottomY + space.s,
      label: 'region-map-notice-banner',
      onDismiss: rt.options.callbacks.onDismissNotice,
    }),
  );
}

function collectSelectedFriendPreviews(
  vm: SocialMapViewModel,
): readonly (FriendCityPreviewState | undefined)[] {
  if (vm.selection.kind !== 'friend') return [];
  const playerId = vm.selection.playerId;
  const friend = vm.friends.find((item) => item.playerId === playerId);
  if (!friend) return [];
  const list: (FriendCityPreviewState | undefined)[] = [];
  if (friend.currentCity) list.push(vm.friendPreviews[friend.currentCity.cityId]);
  for (const hc of friend.historyCities) list.push(vm.friendPreviews[hc.cityId]);
  return list;
}

function arePreviewListsEqual(
  a: readonly (FriendCityPreviewState | undefined)[],
  b: readonly (FriendCityPreviewState | undefined)[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildRegionRenderSnapshot(rt: RegionMapScreenRuntime): RegionRenderSnapshot {
  const { vm } = rt;
  const isOffline = !rt.options.isOnline() || vm.regionMapOffline;
  const sel = vm.selection;
  return {
    region: vm.regionMap?.region,
    regionMap: vm.regionMap,
    regionMapLoading: vm.regionMapLoading,
    regionMapError: vm.regionMapError,
    invitingSlotId: vm.invitingSlotId,
    holdLimitHintVisible: vm.holdLimitHintVisible,
    lastLimitSlotId: rt.lastLimitSlotId,
    isOffline,
    friends: vm.friends,
    selectedFriendId: sel.kind === 'friend' ? sel.playerId : null,
    atHoldLimit: vm.regionMap !== null && vm.regionMap.activeHoldCount >= vm.regionMap.maxHoldCount,
    invitingAuto: vm.invitingSlotId === '__auto__',
    selection: sel,
    selectedCityInFlight:
      sel.kind === 'city' && vm.friendActionInFlightIds.includes(sel.city.playerId),
    selectedHoldLoading: sel.kind === 'hold' && vm.invitingSlotId === sel.slotId,
    selectedFriendPreviews: collectSelectedFriendPreviews(vm),
    notice: vm.notice,
    lastShareFeedback: vm.lastShareFeedback,
  };
}

function shouldRebuildRegionBottomBar(
  prev: RegionRenderSnapshot | null,
  next: RegionRenderSnapshot,
): boolean {
  if (!prev) return true;
  return (
    prev.friends !== next.friends ||
    prev.selectedFriendId !== next.selectedFriendId ||
    prev.atHoldLimit !== next.atHoldLimit ||
    prev.invitingAuto !== next.invitingAuto ||
    prev.isOffline !== next.isOffline
  );
}

function shouldRebuildRegionMap(
  prev: RegionRenderSnapshot | null,
  next: RegionRenderSnapshot,
): boolean {
  if (!prev) return true;
  if (
    prev.regionMap !== next.regionMap ||
    prev.invitingSlotId !== next.invitingSlotId ||
    prev.holdLimitHintVisible !== next.holdLimitHintVisible ||
    (next.holdLimitHintVisible && prev.lastLimitSlotId !== next.lastLimitSlotId) ||
    prev.isOffline !== next.isOffline
  ) {
    return true;
  }
  return (
    !next.regionMap &&
    (prev.regionMapLoading !== next.regionMapLoading || prev.regionMapError !== next.regionMapError)
  );
}

function shouldRebuildRegionOverlay(
  prev: RegionRenderSnapshot | null,
  next: RegionRenderSnapshot,
): boolean {
  if (!prev) return true;
  return (
    prev.selection !== next.selection ||
    prev.isOffline !== next.isOffline ||
    prev.selectedCityInFlight !== next.selectedCityInFlight ||
    prev.selectedHoldLoading !== next.selectedHoldLoading ||
    !arePreviewListsEqual(prev.selectedFriendPreviews, next.selectedFriendPreviews)
  );
}

function renderRegionTopBarLayer(rt: RegionMapScreenRuntime): void {
  for (const ch of rt.topBarLayer.removeChildren()) ch.destroy({ children: true });
  const topBar = createRegionTopBar(rt.metrics, rt.vm, rt.options.callbacks.onBack);
  rt.topBarBottomY = topBar.bottomY;
  rt.topBarLayer.addChild(topBar.view);
}

function renderRegionBottomBarLayer(rt: RegionMapScreenRuntime, snap: RegionRenderSnapshot): void {
  for (const ch of rt.bottomLayer.removeChildren()) ch.destroy({ children: true });
  const bottomBar = createRegionBottomBar({
    metrics: rt.metrics,
    friends: snap.friends,
    selectedFriendId: snap.selectedFriendId,
    isOffline: snap.isOffline,
    atHoldLimit: snap.atHoldLimit,
    invitingAuto: snap.invitingAuto,
    onSelectFriend: (playerId) => {
      if (rt.vm.selection.kind === 'friend' && rt.vm.selection.playerId === playerId) {
        rt.options.callbacks.onClearSelection();
      } else {
        rt.options.callbacks.onSelectFriend(playerId);
      }
    },
    onInviteAuto: () => {
      rt.options.callbacks.onInviteSlot();
    },
    onOpenCountryMap: () => {
      rt.options.callbacks.onOpenCountryMap();
    },
  });
  rt.bottomBarTopY = bottomBar.topY;
  rt.bottomLayer.addChild(bottomBar.view);
}

function shouldRebuildRegionNotice(
  prev: RegionRenderSnapshot | null,
  next: RegionRenderSnapshot,
  needTopBar: boolean,
): boolean {
  if (!prev || needTopBar) return true;
  return prev.notice !== next.notice || prev.lastShareFeedback !== next.lastShareFeedback;
}

function syncRegionLayers(rt: RegionMapScreenRuntime): void {
  const prev = rt.lastRender;
  const next = buildRegionRenderSnapshot(rt);
  const needTopBar = !prev || prev.region !== next.region;
  const needBottomBar = shouldRebuildRegionBottomBar(prev, next);
  const needMap = shouldRebuildRegionMap(prev, next);
  const needOverlay =
    needTopBar || needBottomBar || needMap || shouldRebuildRegionOverlay(prev, next);
  const needNotice = shouldRebuildRegionNotice(prev, next, needTopBar);

  if (needTopBar) renderRegionTopBarLayer(rt);
  if (needBottomBar) renderRegionBottomBarLayer(rt, next);
  if (needMap) renderRegionMapLayer(rt);
  if (needOverlay) mountRegionSelectionOverlay(rt);
  if (needNotice) renderRegionNoticeLayer(rt);
  rt.lastRender = next;
}

function createInitialRegionRuntime(
  options: RegionMapScreenOptions,
  layers: {
    readonly mapLayer: Container;
    readonly overlayLayer: Container;
    readonly bottomLayer: Container;
    readonly topBarLayer: Container;
    readonly noticeLayer: Container;
  },
): RegionMapScreenRuntime {
  const { metrics } = options;
  return {
    metrics,
    options,
    ...layers,
    panZoom: {
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      minScale: 0.72,
      maxScale: 1.75,
      maxPanX: 160,
      maxPanY: 160,
    },
    baseCenter: { x: Math.round(metrics.width / 2), y: Math.round(metrics.height * 0.45) },
    vm: options.initialViewModel,
    lastRender: null,
    slotPositions: new Map(),
    activeBubble: null,
    activeFriendPopover: null,
    asyncState: null,
    lastLimitSlotId: null,
    topBarBottomY: 96,
    bottomBarTopY: metrics.height - 120,
  };
}

function applyRegionWorldTransform(rt: RegionMapScreenRuntime): void {
  const world = rt.mapLayer.children[0];
  if (world) {
    world.position.set(rt.baseCenter.x + rt.panZoom.offsetX, rt.baseCenter.y + rt.panZoom.offsetY);
    world.scale.set(rt.panZoom.scale, rt.panZoom.scale);
  }
  syncBubbleAnchorOnPan(rt);
}

/** 创建 I1 / I1b 地区地图整屏视图。 */
export function createRegionMapScreen(options: RegionMapScreenOptions): RegionMapScreenHandle {
  const { metrics } = options;
  const view = new Container();
  view.label = 'region-map-screen';
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const hitBg = new Container();
  hitBg.label = 'region-map-hit-bg';
  hitBg.eventMode = 'static';
  hitBg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);

  const layers = {
    mapLayer: new Container(),
    overlayLayer: new Container(),
    bottomLayer: new Container(),
    topBarLayer: new Container(),
    noticeLayer: new Container(),
  };
  view.addChild(
    hitBg,
    layers.mapLayer,
    layers.overlayLayer,
    layers.bottomLayer,
    layers.topBarLayer,
    layers.noticeLayer,
  );

  const rt = createInitialRegionRuntime(options, layers);
  const panHandle = attachPanZoomGestures(hitBg, rt.panZoom, {
    onTransform: () => {
      applyRegionWorldTransform(rt);
    },
    onTapBackground: () => {
      options.callbacks.onClearSelection();
    },
  });

  syncRegionLayers(rt);
  return {
    view,
    update(nextVm) {
      rt.vm = nextVm;
      syncRegionLayers(rt);
    },
    tickFrame(deltaMs) {
      rt.activeBubble?.step(deltaMs);
      rt.asyncState?.step(deltaMs);
    },
    handleWheelZoom(event: WheelZoomInput) {
      panHandle.handleWheelZoom(event);
    },
    handlePointerCancel(pointerId) {
      panHandle.cancelPointer(pointerId);
    },
    destroy() {
      panHandle.destroy();
      clearOverlays(rt);
      rt.asyncState?.destroy();
      rt.asyncState = null;
      view.destroy({ children: true });
    },
  };
}
