/**
 * I3 / I3a / I3b（好友历史城）/ I3c 参观模式整屏：
 * - I3（mode='full'）：好友彩色 2.5D 地图 + 顶部 `正在参观 <城名>` + 对方头像（点弹 I3c）+ 只读无税无钱楼宇气泡
 * - I3a（mode='grey'）：灰色地形与干线地图 + 顶部 `看看 <城名>` + 对方头像（点弹 I3c）+ 点地图无气泡
 * - I3b（mode='history'）：好友历史城灰色 2.5D 地图 + 顶部 `<城名> · LvN` + 原因图标与北京时间结束日期（无删除按钮）
 * - I3c：点顶栏右侧头像弹出气泡（城名 · LvN、地区名、4 选 1 好友按钮，I3a 下点“实地参观”直切彩色 I3）
 */

import type { CityVisitResult } from '@city-link/protocol';
import type { SatisfactionTier as SimSatisfactionTier } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { VisitViewState } from '../../game/social-map-types';
import { resolveCityDisplayName } from '../../game/start-flow-types';
import {
  createVisitCityView,
  type VisitCityViewHandle,
  type VisitInspectTarget,
} from '../../render/visit-city-view';
import { createNavyBackdrop } from '../components';
import { formatPopulation } from '../format';
import { type BubbleOverlayHandle, createBubbleOverlay } from '../overlay';
import { type AsyncScreenStateHandle, createAsyncScreenState } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  createSystemAvatarBadge,
  drawEndReasonIcon,
  drawEyeIcon,
  formatBeijingDate,
} from './my-city-icons';
import {
  computeCapsuleLeftBarRect,
  createCircularTopBackButton,
  createDismissibleNoticeBanner,
  createFriendProfileBubbleContent,
} from './social-map-shared';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';
import {
  drawBriefcaseIcon,
  drawPeopleIcon,
  drawSatisfactionFaceGlyph,
  drawStarRow,
  drawZoneTypeIcon,
  simSatisfactionTierToUi,
} from './zone-icons';

const { color, fontSize, size, space } = tokens;

export interface VisitModeScreenCallbacks {
  readonly onBack: () => void;
  readonly onRetry: () => void;
  readonly onToggleProfilePopover: (open?: boolean) => void;
  readonly onSendFriendRequest: (playerId: string) => void;
  readonly onAcceptFriendRequest: (playerId: string) => void;
  readonly onSwitchToFull: () => void;
  readonly onDismissNotice?: () => void;
}

export interface VisitModeScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialVisit: VisitViewState;
  readonly friendActionInFlightIds: readonly string[];
  readonly notice: string | null;
  readonly isOnline: () => boolean;
  readonly callbacks: VisitModeScreenCallbacks;
  readonly instant?: boolean;
}

export interface VisitModeScreenHandle extends ScreenView {
  update(
    visit: VisitViewState,
    friendActionInFlightIds: readonly string[],
    notice: string | null,
  ): void;
  showInspectTarget(target: VisitInspectTarget | null): void;
}

function populateHistoryTopBarBody(
  view: Container,
  bar: ReturnType<typeof computeCapsuleLeftBarRect>,
  cityName: string,
  meta: CityVisitResult | null,
): void {
  const title = createText(
    meta ? `${cityName} · Lv${String(meta.level)}` : cityName,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.label = 'visit-mode-title';
  title.anchor.set(0, 0.5);
  title.position.set(bar.leftX + size.backButton + 8, bar.pillY + bar.pillH / 2);
  view.addChild(title);

  if (meta?.endedAt === undefined) return;
  const dateText = createText(
    formatBeijingDate(meta.endedAt),
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const chipW = Math.ceil(dateText.width) + 28;
  const chipH = 26;
  const chipX = bar.leftX + bar.barW - chipW - 6;
  const chipY = bar.pillY + Math.round((bar.pillH - chipH) / 2);
  const chipG = new Graphics()
    .roundRect(chipX, chipY, chipW, chipH, chipH / 2)
    .fill(color.parchment)
    .stroke({ color: color.goldStroke, width: 1.4 });
  drawEndReasonIcon(chipG, meta.endReason ?? 'ended', chipX + 13, chipY + chipH / 2, 7.5);
  dateText.anchor.set(0, 0.5);
  dateText.position.set(chipX + 23, chipY + chipH / 2);
  view.addChild(chipG, dateText);
}

function populateLiveVisitTopBarBody(params: {
  readonly view: Container;
  readonly bar: ReturnType<typeof computeCapsuleLeftBarRect>;
  readonly visit: VisitViewState;
  readonly cityName: string;
  readonly onToggleProfile: () => void;
}): void {
  const { view, bar, visit, cityName, onToggleProfile } = params;
  const eyeG = new Graphics();
  drawEyeIcon(eyeG, bar.leftX + size.backButton + 14, bar.pillY + bar.pillH / 2, 6.5);
  const prefix = visit.mode === 'grey' ? '看看' : '正在参观';
  const title = createText(
    visit.meta ? `${prefix} ${cityName}` : `${prefix}…`,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.label = 'visit-mode-title';
  title.anchor.set(0, 0.5);
  title.position.set(bar.leftX + size.backButton + 26, bar.pillY + bar.pillH / 2);
  view.addChild(eyeG, title);

  if (!visit.meta) return;
  const avatarVisual = createSystemAvatarBadge(
    visit.meta.ownerAvatarId,
    18,
    visit.profilePopoverOpen,
  );
  const avatarBtn = new ButtonContainer(avatarVisual);
  avatarBtn.label = 'visit-profile-avatar-btn';
  avatarBtn.position.set(bar.leftX + bar.barW - 40, bar.topY + 4);
  avatarBtn.hitArea = new Rectangle(-4, -4, size.minTouch, size.minTouch);
  avatarBtn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  avatarBtn.onPress.connect(onToggleProfile);
  view.addChild(avatarBtn);
}

function buildVisitTopBarBanner(params: {
  readonly metrics: UiLayoutMetrics;
  readonly visit: VisitViewState;
  readonly onBack: () => void;
  readonly onToggleProfile: () => void;
}): { readonly view: Container; readonly bottomY: number; readonly avatarAnchorX: number } {
  const { metrics, visit, onBack, onToggleProfile } = params;
  const bar = computeCapsuleLeftBarRect(metrics);
  const view = new Container();
  view.label = 'visit-mode-top-bar';

  const pillBg = new Graphics()
    .roundRect(bar.leftX + 16, bar.pillY, bar.barW - 16, bar.pillH, bar.pillH / 2)
    .fill({ color: color.navy, alpha: 0.94 })
    .stroke({ color: color.gold, width: 2 });
  const backBtn = createCircularTopBackButton('visit-mode-back-btn', onBack);
  backBtn.position.set(bar.leftX, bar.topY);
  view.addChild(pillBg, backBtn);

  const meta = visit.meta;
  const cityName = meta
    ? resolveCityDisplayName(
        { name: meta.cityName, nameStatus: meta.cityNameStatus },
        meta.ownerAvatarId,
      )
    : '加载中…';
  if (visit.mode === 'history') {
    populateHistoryTopBarBody(view, bar, cityName, meta);
  } else {
    populateLiveVisitTopBarBody({ view, bar, visit, cityName, onToggleProfile });
  }
  return { view, bottomY: bar.bottomY, avatarAnchorX: bar.leftX + bar.barW - 22 };
}

function drawInspectLeadingIcon(g: Graphics, target: VisitInspectTarget): void {
  const cx = space.m + 9;
  const cy = space.s + 11;
  if (target.kind === 'farm') {
    drawZoneTypeIcon(g, 'agricultural', cx, cy, 0.95);
    return;
  }
  if (target.kind === 'building') {
    const zoneKind =
      target.title === '商业建筑'
        ? 'commercial'
        : target.title === '工业建筑'
          ? 'industrial'
          : 'residential';
    drawZoneTypeIcon(g, zoneKind, cx, cy, 0.95);
    return;
  }
  g.roundRect(cx - 7, cy - 7, 14, 14, 3).fill(color.navySurface);
  g.circle(cx, cy, 3.5).fill(color.goldBright);
}

const SHORT_INSPECT_TITLES: Readonly<Record<string, string>> = {
  住宅建筑: '住宅',
  商业建筑: '商业',
  工业建筑: '工业',
};

/** 构造 I3 只读楼宇气泡内容（标题 + 星级 + 满意度表情 + 人口/岗位；严禁税、钱、库存和按钮）。 */
function buildReadonlyVisitInspectContent(target: VisitInspectTarget): {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
} {
  const content = new Container();
  content.label = 'visit-readonly-inspect-content';
  const iconsG = new Graphics();
  drawInspectLeadingIcon(iconsG, target);

  const title = createText(
    SHORT_INSPECT_TITLES[target.title] ?? target.title,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(space.m + 22, space.s + 2);
  content.addChild(iconsG, title);

  let row1EndX = space.m + 22 + Math.ceil(title.width) + 8;
  if (target.stars && target.stars > 0) {
    row1EndX +=
      drawStarRow(iconsG, {
        x: row1EndX,
        y: space.s + 11,
        totalStars: target.stars,
        solidStars: target.stars,
        outerR: 6,
      }) + 10;
  }

  const moodFaceX = Math.max(row1EndX + 12, 134);
  if (target.satisfactionMood !== undefined) {
    const clamped = Math.max(0, Math.min(4, Math.round(target.satisfactionMood)));
    drawSatisfactionFaceGlyph(
      iconsG,
      moodFaceX,
      space.s + 12,
      10,
      simSatisfactionTierToUi(clamped as SimSatisfactionTier),
    );
  }

  let height = 42;
  if (target.populationOrJobs && target.populationOrJobs > 0) {
    const row2Y = 36;
    if (target.isResidential) drawPeopleIcon(iconsG, space.m + 8, row2Y + 8, 0.9, false);
    else drawBriefcaseIcon(iconsG, space.m + 8, row2Y + 8, true, 0.9);
    const countText = createText(
      formatPopulation(target.populationOrJobs),
      { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
      false,
    );
    countText.position.set(space.m + 22, row2Y);
    content.addChild(countText);
    height = 64;
  }
  return { content, width: Math.max(158, moodFaceX + 20), height };
}

interface VisitModeRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly options: VisitModeScreenOptions;
  readonly mapLayer: Container;
  readonly inspectLayer: Container;
  readonly profileLayer: Container;
  readonly topBarLayer: Container;
  readonly noticeLayer: Container;
  visit: VisitViewState;
  friendActionInFlightIds: readonly string[];
  notice: string | null;
  cityView: VisitCityViewHandle | null;
  cityViewKey: string;
  inspectBubble: {
    readonly target: VisitInspectTarget;
    readonly handle: BubbleOverlayHandle;
  } | null;
  profileBubble: BubbleOverlayHandle | null;
  asyncState: AsyncScreenStateHandle | null;
  topBarBottomY: number;
  avatarAnchorX: number;
}

function buildCityViewIdentityKey(visit: VisitViewState): string {
  if (!visit.meta || visit.loading || visit.error) return '';
  return [
    visit.cityId,
    visit.mode,
    String(visit.meta.syncSeq),
    visit.terrain ? 't1' : 't0',
    visit.visitSnapshot ? 's1' : 's0',
  ].join(':');
}

function clearInspectBubble(rt: VisitModeRuntime): void {
  rt.inspectBubble?.handle.destroy();
  rt.inspectBubble = null;
  for (const ch of rt.inspectLayer.removeChildren()) ch.destroy({ children: true });
}

function clearProfileBubble(rt: VisitModeRuntime): void {
  rt.profileBubble?.destroy();
  rt.profileBubble = null;
  for (const ch of rt.profileLayer.removeChildren()) ch.destroy({ children: true });
}

function showVisitInspectTarget(rt: VisitModeRuntime, target: VisitInspectTarget | null): void {
  clearInspectBubble(rt);
  if (!target || rt.visit.mode === 'grey') return;
  const built = buildReadonlyVisitInspectContent(target);
  const handle = createBubbleOverlay({
    content: built.content,
    width: built.width,
    height: built.height,
    anchor: { x: target.screenX, y: target.screenY },
    viewport: { width: rt.metrics.width, height: rt.metrics.height },
    safeTop: rt.topBarBottomY + 8,
    instant: rt.options.instant,
    onOutOfView: () => {
      clearInspectBubble(rt);
    },
  });
  handle.view.label = 'visit-readonly-inspect-bubble';
  rt.inspectBubble = { target, handle };
  rt.inspectLayer.addChild(handle.view);
}

function syncProfilePopover(rt: VisitModeRuntime): void {
  clearProfileBubble(rt);
  const meta: CityVisitResult | null = rt.visit.meta;
  if (!meta || !rt.visit.profilePopoverOpen || rt.visit.mode === 'history') return;

  const width = 224;
  const displayName = resolveCityDisplayName(
    { name: meta.cityName, nameStatus: meta.cityNameStatus },
    meta.ownerAvatarId,
  );
  const built = createFriendProfileBubbleContent({
    avatarId: meta.ownerAvatarId,
    cityName: displayName,
    level: meta.level,
    regionName: meta.regionName,
    friendStatus: meta.friendStatus,
    cooldownDaysLeft: meta.friendCooldownDaysLeft,
    width,
    isOffline: !rt.options.isOnline(),
    loading: rt.friendActionInFlightIds.includes(meta.playerId),
    alreadyVisitingFull: rt.visit.mode === 'full',
    labelPrefix: 'visit-profile',
    onSendRequest: () => {
      rt.options.callbacks.onSendFriendRequest(meta.playerId);
    },
    onAcceptRequest: () => {
      rt.options.callbacks.onAcceptFriendRequest(meta.playerId);
    },
    onVisitFull: () => {
      rt.options.callbacks.onSwitchToFull();
    },
  });

  const handle = createBubbleOverlay({
    content: built.content,
    width,
    height: built.height,
    anchor: { x: rt.avatarAnchorX, y: rt.topBarBottomY - 6 },
    viewport: { width: rt.metrics.width, height: rt.metrics.height },
    safeTop: rt.topBarBottomY,
    instant: rt.options.instant,
  });
  handle.view.label = 'visit-profile-popover';
  rt.profileBubble = handle;
  rt.profileLayer.addChild(handle.view);
}

function mountVisitCityCanvas(rt: VisitModeRuntime, meta: CityVisitResult): void {
  const { visit, metrics, options } = rt;
  const viewMode = visit.mode === 'grey' ? 'grey_trunk' : 'full';
  const cityView = createVisitCityView({
    viewport: { width: metrics.width, height: metrics.height },
    terrain: visit.terrain,
    visitSnapshot: viewMode === 'grey_trunk' ? null : visit.visitSnapshot,
    palette: visit.mode === 'full' ? 'color' : 'sepia',
    mode: viewMode,
    trunkLines: meta.trunkLines,
    isOverlayOpen: () => rt.inspectBubble !== null || rt.visit.profilePopoverOpen,
    onDismissOverlay: () => {
      if (rt.visit.profilePopoverOpen) options.callbacks.onToggleProfilePopover(false);
      else clearInspectBubble(rt);
    },
    onSelectTarget: (target) => {
      showVisitInspectTarget(rt, target);
    },
    onCameraChange: () => {
      if (!rt.inspectBubble) return;
      const pos = cityView.camera.worldToScreen(
        rt.inspectBubble.target.worldX,
        rt.inspectBubble.target.worldY,
      );
      rt.inspectBubble.handle.updateAnchor(pos.x, pos.y);
    },
  });
  rt.cityView = cityView;
  rt.mapLayer.addChild(cityView.view);
}

function resetVisitMapLayer(rt: VisitModeRuntime, nextKey: string): void {
  clearInspectBubble(rt);
  rt.cityView?.destroy();
  rt.cityView = null;
  rt.cityViewKey = nextKey;
  rt.asyncState?.destroy();
  rt.asyncState = null;
  for (const ch of rt.mapLayer.removeChildren()) ch.destroy({ children: true });
}

function syncVisitMapLayer(rt: VisitModeRuntime): void {
  const nextKey = buildCityViewIdentityKey(rt.visit);
  if (nextKey && nextKey === rt.cityViewKey && rt.cityView) return;

  resetVisitMapLayer(rt, nextKey);
  const { visit, metrics, options } = rt;
  if (!visit.meta || visit.loading || visit.error) {
    rt.asyncState = createAsyncScreenState({
      width: metrics.width - space.l * 2,
      height: 220,
      phase: visit.error ? 'error' : 'spinner',
      onRetry: options.callbacks.onRetry,
    });
    rt.asyncState.view.position.set(space.l, rt.topBarBottomY + 56);
    rt.mapLayer.addChild(rt.asyncState.view);
    return;
  }
  mountVisitCityCanvas(rt, visit.meta);
}

function renderVisitScreen(rt: VisitModeRuntime): void {
  for (const ch of rt.topBarLayer.removeChildren()) ch.destroy({ children: true });
  const topBar = buildVisitTopBarBanner({
    metrics: rt.metrics,
    visit: rt.visit,
    onBack: rt.options.callbacks.onBack,
    onToggleProfile: () => {
      rt.options.callbacks.onToggleProfilePopover();
    },
  });
  rt.topBarBottomY = topBar.bottomY;
  rt.avatarAnchorX = topBar.avatarAnchorX;
  rt.topBarLayer.addChild(topBar.view);

  syncVisitMapLayer(rt);
  syncProfilePopover(rt);

  for (const ch of rt.noticeLayer.removeChildren()) ch.destroy({ children: true });
  const msg = rt.notice ?? rt.visit.error;
  if (msg) {
    rt.noticeLayer.addChild(
      createDismissibleNoticeBanner({
        message: msg,
        metrics: rt.metrics,
        topY: rt.topBarBottomY + space.s,
        label: 'visit-mode-notice-banner',
        onDismiss: rt.options.callbacks.onDismissNotice,
      }),
    );
  }
}

function createInitialVisitRuntime(
  options: VisitModeScreenOptions,
  layers: {
    readonly mapLayer: Container;
    readonly inspectLayer: Container;
    readonly profileLayer: Container;
    readonly topBarLayer: Container;
    readonly noticeLayer: Container;
  },
): VisitModeRuntime {
  return {
    metrics: options.metrics,
    options,
    ...layers,
    visit: options.initialVisit,
    friendActionInFlightIds: options.friendActionInFlightIds,
    notice: options.notice,
    cityView: null,
    cityViewKey: '',
    inspectBubble: null,
    profileBubble: null,
    asyncState: null,
    topBarBottomY: 96,
    avatarAnchorX: options.metrics.width - 120,
  };
}

/** 创建 I3 / I3a / I3b / I3c 参观模式整屏视图。 */
export function createVisitModeScreen(options: VisitModeScreenOptions): VisitModeScreenHandle {
  const { metrics } = options;
  const view = new Container();
  view.label = 'visit-mode-screen';
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const mapLayer = new Container();
  const inspectLayer = new Container();
  const profileLayer = new Container();
  const topBarLayer = new Container();
  const noticeLayer = new Container();
  view.addChild(mapLayer, inspectLayer, profileLayer, topBarLayer, noticeLayer);

  const rt = createInitialVisitRuntime(options, {
    mapLayer,
    inspectLayer,
    profileLayer,
    topBarLayer,
    noticeLayer,
  });
  renderVisitScreen(rt);

  return {
    view,
    update(visit, friendActionInFlightIds, notice) {
      rt.visit = visit;
      rt.friendActionInFlightIds = friendActionInFlightIds;
      rt.notice = notice;
      renderVisitScreen(rt);
    },
    showInspectTarget(target) {
      showVisitInspectTarget(rt, target);
    },
    tickFrame(deltaMs) {
      rt.cityView?.update(deltaMs);
      rt.inspectBubble?.handle.step(deltaMs);
      rt.profileBubble?.step(deltaMs);
      rt.asyncState?.step(deltaMs);
    },
    handleWheelZoom(event: WheelZoomInput) {
      rt.cityView?.handleWheelZoom(event);
    },
    destroy() {
      clearInspectBubble(rt);
      clearProfileBubble(rt);
      rt.asyncState?.destroy();
      rt.asyncState = null;
      rt.cityView?.destroy();
      rt.cityView = null;
      view.destroy({ children: true });
    },
  };
}
