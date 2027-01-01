import type { PolicyTier } from '@city-link/protocol';
import type {
  CityPopulationSummary,
  CitySatisfactionBreakdown,
  LevelUnlockItem,
  SatisfactionFactorKey,
} from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ServiceViewSubMode } from '../../game/build-catalog';
import type {
  EconomyOverlayCategory,
  EconomyViewModel,
  TaxTierScope,
} from '../../game/economy-controller';
import type { GameClockSnapshot } from '../../game/game-clock';
import type { LevelViewModel } from '../../game/level-controller';
import type {
  MailViewModel,
  NoticeMailViewItem,
  PendingMailViewItem,
} from '../../game/mail-controller';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityScreenState } from '../../game/start-flow';
import { formatGameDateLabel } from '../format';
import {
  type BubbleOverlayHandle,
  createBubbleOverlay,
  createFullScreenOverlay,
  createMiniCardOverlay,
  type FullScreenOverlayHandle,
  type MiniCardOverlayHandle,
  type OverlayStack,
  type Point2D,
  type PrimaryOverlayEntry,
} from '../overlay';
import { createEmptyStateView } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { AdTouchpointSnapshot } from './ad-touchpoint-ui';
import { computeCityDockTopY } from './city-dock';
import { resolveBadgeCanLevelUp, resolveConnectionStatus, resolveDisplayMoney } from './city-hud';
import { createEconomyMiniCard } from './economy-card';
import { createLevelMiniCard } from './level-card';
import { createMailScreenContent, type MailScreenHandle, type MailTabId } from './mail-screen';
import { buildFallbackPopulationSummary, createPopulationMiniCard } from './population-card';
import type { PopulationViewEntrySource } from './population-view';
import {
  buildFallbackSatisfactionBreakdown,
  createSatisfactionMiniCard,
  type SatisfactionFactorTarget,
} from './satisfaction-card';
import type { ActiveServiceDataViewMode, DataViewEntrySource } from './service-views';
import { createFriendProfileBubbleContent } from './social-map-shared';
import type { UiLayoutMetrics } from './types';
import { createViewTrayBody } from './view-tray';

const { color, fontSize, radius, space } = tokens;

export type CityMiniCardKind = 'level' | 'money' | 'population' | 'satisfaction' | 'build' | 'view';

export type CityFullScreenKind = 'mail' | 'my-cities' | 'region';

export interface CityOverlayMeta {
  readonly anchor?: Point2D;
  readonly neighbor?: NeighborMapEntry;
  readonly worldAnchor?: Point2D;
}

export interface CityOverlayHostOptions {
  readonly getPopulationSummary?: () => CityPopulationSummary;
  readonly getSatisfactionBreakdown?: () => CitySatisfactionBreakdown;
  readonly getEconomyViewModel?: () => EconomyViewModel | undefined;
  readonly getLevelViewModel?: () => LevelViewModel | undefined;
  readonly getMailViewModel?: () => MailViewModel | undefined;
  readonly getVideoMoneyTouchpoint?: () => AdTouchpointSnapshot | null;
  readonly getDoubleRewardTouchpoint?: () => AdTouchpointSnapshot | null;
  readonly getNowMs?: () => number;
  readonly onOpenEconomyOverlay?: (category: EconomyOverlayCategory) => void;
  readonly onSetTaxTier?: (scope: TaxTierScope, tier: PolicyTier) => void;
  readonly onPressWatchVideoMoney?: () => void;
  readonly onRequestLevelUp?: () => void;
  readonly onPressUnlockHelp?: (item: LevelUnlockItem) => void;
  readonly onPressNewCity?: () => void;
  readonly onClaimMailReward?: (mailId: string) => void;
  readonly onPressDoubleMailReward?: (mailId: string) => void;
  readonly onPressBorderStubMail?: (item: PendingMailViewItem) => void;
  readonly onRespondFriendRequest?: (item: PendingMailViewItem, accept: boolean) => void;
  readonly onPressNoticeMail?: (item: NoticeMailViewItem) => void;
  readonly onRetryMails?: () => void;
  readonly onSendFriendRequest?: (targetPlayerId: string) => void;
  readonly onAcceptFriendRequest?: (requesterPlayerId: string) => void;
  readonly onVisitNeighborCity?: (cityId: string) => void;
  readonly getFriendActionInFlightIds?: () => readonly string[];
  readonly onOpenPopulationView?: (
    source: PopulationViewEntrySource,
    mode?: 'population' | 'unemployed' | 'mall',
  ) => void;
  readonly onOpenServiceDataView?: (
    mode: ActiveServiceDataViewMode,
    options?: {
      readonly serviceSubMode?: ServiceViewSubMode;
      readonly source?: DataViewEntrySource;
    },
  ) => void;
  readonly onSelectSatisfactionFactor?: (
    key: SatisfactionFactorKey,
    target: SatisfactionFactorTarget,
  ) => void;
  readonly onShowToast?: (message: string) => void;
  readonly getSeenNewTags?: () => ReadonlySet<string> | undefined;
  readonly onMarkNewTagSeen?: (tag: string) => void;
  readonly instant?: boolean;
}

export interface CityOverlayHost {
  readonly primaryLayer: Container;
  readonly fullScreenLayer: Container;
  syncFromStack(state: CityScreenState, clock: GameClockSnapshot, row2BottomY: number): void;
  refreshActiveMail(vm: MailViewModel, nowMs?: number): void;
  setActiveMailTab(tab: MailTabId): void;
  updateWorldBubbleAnchor(screenX: number, screenY: number): void;
  step(deltaMs: number): void;
  destroy(): void;
}

interface MiniCardSpec {
  readonly title: string;
  readonly anchorEdge: 'top' | 'bottom';
  readonly anchorY: number;
  readonly lines: readonly string[];
  readonly height: number;
}

function createPlaceholderBody(width: number, lines: readonly string[]): Container {
  const content = new Container();
  let y = space.m;
  for (let i = 0; i < lines.length; i += 1) {
    const isPrimary = i === 0;
    const text = createText(
      lines[i] ?? '',
      {
        fill: isPrimary ? color.ink : color.brownMuted,
        fontSize: isPrimary ? fontSize.body : fontSize.xs,
        fontWeight: isPrimary ? 'bold' : 'normal',
        wordWrap: true,
        wordWrapWidth: width - space.l * 2,
      },
      false,
    );
    text.position.set(space.l, y);
    content.addChild(text);
    y += Math.ceil(text.height) + space.s;
  }
  return content;
}

function buildFallbackEconomyViewModel(state: CityScreenState): EconomyViewModel {
  const money = resolveDisplayMoney(state);
  const inProt = Boolean(state.inBankruptcyProtection);
  return {
    money,
    displayMoney: money,
    isNegativeMoney: money < 0,
    redline: -300_000,
    inBankruptcyProtection: inProt,
    bankruptcyMode: inProt ? 'protection_12h' : 'none',
    bankruptSince: null,
    bankruptDeadline: null,
    bankruptOnlineLeftSec: null,
    bankruptcyRemainingMs: (state.bankruptcyRemainingSec ?? 0) * 1_000,
    hourlyNetIncome: state.netIncomeNegative ? -10_000 : 0,
    total24hIncome: 0,
    total24hExpense: 0,
    total24hNet: 0,
    hasChartData: false,
    hourlyHistory: [],
    incomeSegments: [],
    expenseSegments: [],
    incomeBreakdown: {
      residentialTax: 0,
      commercialTax: 0,
      industrialTax: 0,
      agriculturalTax: 0,
      toll: 0,
    },
    expenseBreakdown: {
      roads: 0,
      rail: 0,
      transit: 0,
      utilities: 0,
      publicServices: 0,
      wasteAndPark: 0,
      rewardBuildings: 0,
    },
    hasActiveCityHall: false,
    taxByClass: {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    },
    unifiedTaxTier: 'normal',
    isLevel1EmptyView: state.city.level === 1,
    visibleTaxClasses: [],
    dailyTollCap: 0,
  };
}

function buildFallbackLevelViewModel(state: CityScreenState): LevelViewModel {
  const level = state.city.level;
  const isMaxLevel = level >= 10;
  const nextThreshold = state.xpForNextLevel;
  const canLevelUp = resolveBadgeCanLevelUp(state);
  return {
    level,
    xp: state.city.xp,
    xpTotal: state.city.xp,
    currentLevelThreshold: 0,
    nextLevelThreshold: nextThreshold,
    displayXpCap: nextThreshold,
    canLevelUp,
    isMaxLevel,
    isOnline: resolveConnectionStatus(state) === 'online',
    isUpgrading: false,
    nextUnlocks: [],
    currentLevelUnlocks: [],
    starCaps: { residential: 1, commercial: 1, industrial: 1, agricultural: 1 },
  };
}

function buildFallbackMailViewModel(state: CityScreenState): MailViewModel {
  return {
    pendingItems: [],
    noticeItems: [],
    pendingCount: state.pendingMailCount,
    unreadNoticeCount: 0,
    isLoading: false,
    claimingMailIds: [],
    isOffline: resolveConnectionStatus(state) !== 'online',
    mailVersion: 0,
    errorMessage: null,
  };
}

function buildMiniCardSpec(_kind: 'build', metrics: UiLayoutMetrics): MiniCardSpec {
  const anchorY = computeCityDockTopY(metrics) - space.s;
  return {
    title: '建造托盘',
    anchorEdge: 'bottom',
    anchorY,
    height: 128,
    lines: ['道路、分区与公共设施建造托盘', '具体建造工具将在建造系统工单接入'],
  };
}

function buildNeighborFriendActionCallbacks(
  playerId: string | undefined,
  cityId: string,
  options?: CityOverlayHostOptions,
) {
  return {
    onSendRequest: playerId
      ? () => {
          options?.onSendFriendRequest?.(playerId);
        }
      : undefined,
    onAcceptRequest: playerId
      ? () => {
          options?.onAcceptFriendRequest?.(playerId);
        }
      : undefined,
    onVisitFull: () => {
      options?.onVisitNeighborCity?.(cityId);
    },
  };
}

function buildNeighborBubbleContent(
  entry: NeighborMapEntry,
  cardW: number,
  state: CityScreenState,
  options?: CityOverlayHostOptions,
): { readonly content: Container; readonly height: number } {
  const latestEntry = state.neighbors.find((item) => item.edge === entry.edge) ?? entry;
  if (latestEntry.status !== 'occupied' || !latestEntry.city) {
    const content = new Container();
    const emptyText = createText(
      '空白位置 · 暂无城市入住',
      { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
      false,
    );
    emptyText.anchor.set(0.5, 0.5);
    emptyText.position.set(cardW / 2, 28);
    content.addChild(emptyText);
    return { content, height: 56 };
  }

  const city = latestEntry.city;
  const inFlightList = options?.getFriendActionInFlightIds?.() ?? [];
  const inFlight = city.playerId !== undefined && inFlightList.includes(city.playerId);
  return createFriendProfileBubbleContent({
    avatarId: city.avatarId,
    cityName: city.name,
    level: city.level,
    friendStatus: city.friendStatus ?? 'none',
    cooldownDaysLeft: city.friendCooldownDaysLeft,
    width: cardW,
    isOffline: resolveConnectionStatus(state) !== 'online',
    loading: inFlight,
    labelPrefix: 'neighbor-bubble',
    ...buildNeighborFriendActionCallbacks(city.playerId, city.cityId, options),
  });
}

function buildMailFullScreenContent(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  options?: CityOverlayHostOptions,
): MailScreenHandle {
  const vm = options?.getMailViewModel?.() ?? buildFallbackMailViewModel(state);
  return createMailScreenContent(
    metrics,
    vm,
    {
      onClaimReward: (mailId) => {
        options?.onClaimMailReward?.(mailId);
      },
      onPressDoubleReward: (mailId) => {
        options?.onPressDoubleMailReward?.(mailId);
      },
      onPressBorderStub: (item) => {
        options?.onPressBorderStubMail?.(item);
      },
      onRespondFriendRequest: (item, accept) => {
        options?.onRespondFriendRequest?.(item, accept);
      },
      onPressNotice: (item) => {
        options?.onPressNoticeMail?.(item);
      },
      onRetry: () => {
        options?.onRetryMails?.();
      },
    },
    options?.getNowMs?.(),
    {
      doubleRewardTouchpoint: options?.getDoubleRewardTouchpoint?.(),
      friendActionInFlightIds: options?.getFriendActionInFlightIds?.(),
    },
  );
}

function buildMyCitiesFullScreenContent(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  onReturnToMap: () => void,
): Container {
  const content = new Container();
  content.label = 'my-cities-fullscreen-content';
  const pad = space.m;
  const innerW = metrics.width - pad * 2;

  const cardH = 84;
  const cardVisual = new Container();
  cardVisual.addChild(
    new Graphics()
      .roundRect(0, 0, innerW, cardH, radius.m)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const nameText = createText(
    `${state.city.name} · Lv${String(state.city.level)}`,
    { fill: color.goldLight, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  nameText.position.set(space.l, space.m);
  const subText = createText(
    `${state.city.regionName} · 点击回到地图`,
    { fill: color.textSecondary, fontSize: fontSize.caption },
    false,
  );
  subText.position.set(space.l, space.m + 28);
  cardVisual.addChild(nameText, subText);

  const currentCardBtn = new ButtonContainer(cardVisual);
  currentCardBtn.label = 'my-cities-current-card';
  currentCardBtn.position.set(pad, 0);
  currentCardBtn.hitArea = new Rectangle(0, 0, innerW, cardH);
  currentCardBtn.onPress.connect(() => {
    onReturnToMap();
  });
  content.addChild(currentCardBtn);

  const emptyHistory = createEmptyStateView({ kind: 'no_history', width: innerW, height: 168 });
  emptyHistory.position.set(pad, cardH + space.l);
  content.addChild(emptyHistory);
  return content;
}

function buildRegionFullScreenContent(metrics: UiLayoutMetrics, state: CityScreenState): Container {
  const content = new Container();
  content.label = 'region-fullscreen-content';
  const pad = space.m;
  const innerW = metrics.width - pad * 2;

  const mapCardH = 180;
  const mapCard = new Container();
  mapCard.position.set(pad, 0);
  mapCard.addChild(
    new Graphics()
      .roundRect(0, 0, innerW, mapCardH, radius.m)
      .fill(color.navySurface)
      .stroke({ color: color.navyBorder, width: 1.5 }),
  );
  const regionTitle = createText(
    `${state.city.regionName} · 4×4 地区地图`,
    { fill: color.goldLight, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  regionTitle.anchor.set(0.5, 0.5);
  regionTitle.position.set(innerW / 2, mapCardH / 2 - 14);
  const regionHint = createText(
    '地区地图与跨城航线将在后续工单接入',
    { fill: color.textSecondary, fontSize: fontSize.caption },
    false,
  );
  regionHint.anchor.set(0.5, 0.5);
  regionHint.position.set(innerW / 2, mapCardH / 2 + 16);
  mapCard.addChild(regionTitle, regionHint);
  content.addChild(mapCard);

  const noFriends = createEmptyStateView({ kind: 'no_friends', width: innerW });
  noFriends.position.set(pad, mapCardH + space.l);
  content.addChild(noFriends);
  return content;
}

function createBubbleFromSpec(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  spec: { content: Container; width: number; height: number; anchor: Point2D },
): BubbleOverlayHandle {
  return createBubbleOverlay({
    ...spec,
    viewport: { width: metrics.width, height: metrics.height },
    safeTop: Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0),
    onOutOfView: () => {
      stack.dismissPrimaryOverlay();
    },
  });
}

function createCheckedBubbleFromSpec(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  spec: { content: Container; width: number; height: number; anchor: Point2D },
): BubbleOverlayHandle | null {
  const handle = createBubbleFromSpec(metrics, stack, spec);
  if (handle.isOutOfView()) {
    handle.destroy();
    stack.dismissPrimaryOverlay();
    return null;
  }
  return handle;
}

function mountBubbleForEntry(params: {
  readonly entry: PrimaryOverlayEntry;
  readonly metrics: UiLayoutMetrics;
  readonly stack: OverlayStack;
  readonly state: CityScreenState;
  readonly clock: GameClockSnapshot;
  readonly row2BottomY: number;
  readonly options?: CityOverlayHostOptions;
}): BubbleOverlayHandle | null {
  const { entry, metrics, stack, state, clock, row2BottomY, options } = params;
  const meta = (entry.meta ?? {}) as CityOverlayMeta;
  if (entry.id === 'game-date') {
    const dateText = createText(
      formatGameDateLabel(clock),
      { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
      false,
    );
    const width = Math.max(152, Math.ceil(dateText.width) + space.l * 2);
    const height = 38;
    const content = new Container();
    dateText.anchor.set(0.5, 0.5);
    dateText.position.set(width / 2, height / 2);
    content.addChild(dateText);
    return createCheckedBubbleFromSpec(metrics, stack, {
      content,
      width,
      height,
      anchor: meta.anchor ?? { x: metrics.width / 2, y: row2BottomY },
    });
  }
  if (entry.id === 'neighbor' && meta.neighbor) {
    const width = 224;
    const built = buildNeighborBubbleContent(meta.neighbor, width, state, options);
    return createCheckedBubbleFromSpec(metrics, stack, {
      content: built.content,
      width,
      height: built.height,
      anchor: meta.anchor ?? { x: metrics.width / 2, y: metrics.height / 2 },
    });
  }
  return null;
}

interface MountMiniCardContext {
  readonly entry: PrimaryOverlayEntry;
  readonly metrics: UiLayoutMetrics;
  readonly stack: OverlayStack;
  readonly state: CityScreenState;
  readonly row2BottomY: number;
  readonly options?: CityOverlayHostOptions;
}

function mountViewTrayCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const { entry, metrics, stack, state, options } = ctx;
  const meta = (entry.meta ?? {}) as CityOverlayMeta;
  const width = Math.min(344, metrics.width - space.l * 2);
  return createMiniCardOverlay({
    title: '视图',
    content: createViewTrayBody(width, state.city.level, {
      onOpenDataView: (mode) => {
        stack.dismissPrimaryOverlay();
        options?.onOpenServiceDataView?.(mode, { source: 'view-tray' });
      },
      onOpenPopulationView: () => {
        stack.dismissPrimaryOverlay();
        options?.onOpenPopulationView?.('view-tray', 'population');
      },
      onShowToast: (message) => {
        options?.onShowToast?.(message);
      },
      seenNewTags: options?.getSeenNewTags?.(),
      onMarkNewSeen: (tag) => {
        options?.onMarkNewTagSeen?.(tag);
      },
    }),
    width,
    height: 184,
    anchorEdge: 'bottom',
    anchorY: computeCityDockTopY(metrics) - space.s,
    viewportWidth: metrics.width,
    centerX: meta.anchor?.x,
    instant: options?.instant,
  });
}

function mountPlaceholderCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const { entry, metrics, options } = ctx;
  const meta = (entry.meta ?? {}) as CityOverlayMeta;
  const width = Math.min(344, metrics.width - space.l * 2);
  const spec = buildMiniCardSpec('build', metrics);
  return createMiniCardOverlay({
    title: spec.title,
    content: createPlaceholderBody(width, spec.lines),
    width,
    height: spec.height,
    anchorEdge: spec.anchorEdge,
    anchorY: spec.anchorY,
    viewportWidth: metrics.width,
    centerX: meta.anchor?.x,
    instant: options?.instant,
  });
}

function resolveTopCardAnchorY(ctx: MountMiniCardContext): number {
  const inBankruptcy =
    ctx.state.inBankruptcyProtection === true ||
    Boolean(ctx.options?.getEconomyViewModel?.()?.inBankruptcyProtection);
  return ctx.row2BottomY + space.s + (inBankruptcy ? 16 : 0);
}

function mountEconomyCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const opts = ctx.options;
  const vm = opts?.getEconomyViewModel?.() ?? buildFallbackEconomyViewModel(ctx.state);
  return createEconomyMiniCard({
    viewModel: vm,
    cityLevel: ctx.state.city.level,
    isOnline: resolveConnectionStatus(ctx.state) === 'online',
    videoTouchpoint: opts?.getVideoMoneyTouchpoint?.() ?? null,
    anchorY: resolveTopCardAnchorY(ctx),
    viewportWidth: ctx.metrics.width,
    instant: opts?.instant,
    onOpenOverlay: (category) => {
      opts?.onOpenEconomyOverlay?.(category);
    },
    onSetTaxTier: (scope, tier) => {
      opts?.onSetTaxTier?.(scope, tier);
    },
    onPressWatchVideo: () => {
      opts?.onPressWatchVideoMoney?.();
    },
  });
}

function mountLevelCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const opts = ctx.options;
  const vm = opts?.getLevelViewModel?.() ?? buildFallbackLevelViewModel(ctx.state);
  return createLevelMiniCard({
    viewModel: vm,
    anchorY: resolveTopCardAnchorY(ctx),
    viewportWidth: ctx.metrics.width,
    instant: opts?.instant,
    onRequestLevelUp: () => {
      opts?.onRequestLevelUp?.();
    },
    onPressHelp: (item) => {
      opts?.onPressUnlockHelp?.(item);
    },
    onPressNewCity: () => {
      opts?.onPressNewCity?.();
    },
  });
}

function mountPopulationCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const opts = ctx.options;
  const summary =
    opts?.getPopulationSummary?.() ??
    buildFallbackPopulationSummary(ctx.state.city.level, ctx.state.population);
  return createPopulationMiniCard({
    summary,
    anchorY: resolveTopCardAnchorY(ctx),
    viewportWidth: ctx.metrics.width,
    instant: opts?.instant,
    onViewMap: () => {
      ctx.stack.dismissPrimaryOverlay();
      opts?.onOpenPopulationView?.('c3', 'population');
    },
  });
}

function mountSatisfactionCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const opts = ctx.options;
  const breakdown =
    opts?.getSatisfactionBreakdown?.() ??
    buildFallbackSatisfactionBreakdown(ctx.state.satisfactionTier, ctx.state.population);
  return createSatisfactionMiniCard({
    breakdown,
    cityLevel: ctx.state.city.level,
    anchorY: resolveTopCardAnchorY(ctx),
    viewportWidth: ctx.metrics.width,
    instant: opts?.instant,
    onSelectFactor: (key, target) => {
      opts?.onSelectSatisfactionFactor?.(key, target);
    },
  });
}

function mountMiniCardForEntry(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  if (ctx.entry.id === 'money') return mountEconomyCard(ctx);
  if (ctx.entry.id === 'level') return mountLevelCard(ctx);
  if (ctx.entry.id === 'population') return mountPopulationCard(ctx);
  if (ctx.entry.id === 'satisfaction') return mountSatisfactionCard(ctx);
  if (ctx.entry.id === 'view') return mountViewTrayCard(ctx);
  return mountPlaceholderCard(ctx);
}

interface MountedFullScreen {
  readonly overlay: FullScreenOverlayHandle;
  readonly mailHandle: MailScreenHandle | null;
}

function buildFullScreenOverlayForEntry(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  state: CityScreenState,
  options?: CityOverlayHostOptions,
): MountedFullScreen | null {
  const list = stack.getState().fullScreens;
  const top = list[list.length - 1];
  if (!top) return null;

  let mailHandle: MailScreenHandle | null = null;
  let content: Container;
  if (top.id === 'mail') {
    mailHandle = buildMailFullScreenContent(metrics, state, options);
    const initialTab = (top.meta as { readonly tab?: MailTabId } | undefined)?.tab;
    if (initialTab) mailHandle.setActiveTab(initialTab);
    content = mailHandle.view;
  } else if (top.id === 'my-cities') {
    content = buildMyCitiesFullScreenContent(metrics, state, () => {
      stack.clearFullScreens();
    });
  } else {
    content = buildRegionFullScreenContent(metrics, state);
  }

  const overlay = createFullScreenOverlay({
    title: top.title,
    metrics,
    content,
    onBack: () => {
      stack.popFullScreen();
    },
    instant: options?.instant,
  });
  return { overlay, mailHandle };
}

interface OverlayHostState {
  activeBubble: BubbleOverlayHandle | null;
  activeMiniCard: MiniCardOverlayHandle | null;
  activeFullScreen: FullScreenOverlayHandle | null;
  activeMailHandle: MailScreenHandle | null;
}

function clearOverlayPrimary(st: OverlayHostState, primaryLayer: Container): void {
  st.activeBubble?.destroy();
  st.activeBubble = null;
  st.activeMiniCard?.destroy();
  st.activeMiniCard = null;
  primaryLayer.removeChildren();
}

function clearOverlayFullScreen(st: OverlayHostState, fullScreenLayer: Container): void {
  st.activeMailHandle = null;
  st.activeFullScreen?.destroy();
  st.activeFullScreen = null;
  fullScreenLayer.removeChildren();
}

function syncPrimaryLayer(
  st: OverlayHostState,
  primaryLayer: Container,
  params: {
    readonly metrics: UiLayoutMetrics;
    readonly stack: OverlayStack;
    readonly state: CityScreenState;
    readonly clock: GameClockSnapshot;
    readonly row2BottomY: number;
    readonly options?: CityOverlayHostOptions;
  },
): boolean {
  clearOverlayPrimary(st, primaryLayer);
  const primary = params.stack.getState().primary;
  if (primary?.kind === 'bubble') {
    st.activeBubble = mountBubbleForEntry({
      entry: primary,
      metrics: params.metrics,
      stack: params.stack,
      state: params.state,
      clock: params.clock,
      row2BottomY: params.row2BottomY,
      options: params.options,
    });
    if (st.activeBubble) primaryLayer.addChild(st.activeBubble.view);
    else if (!params.stack.hasPrimary()) return false;
  } else if (primary?.kind === 'mini-card') {
    st.activeMiniCard = mountMiniCardForEntry({ entry: primary, ...params });
    primaryLayer.addChild(st.activeMiniCard.view);
  }
  return true;
}

/** 创建主界面浮层宿主：同步渲染 OverlayStack 中的气泡、小卡与多层整屏。 */
export function createCityOverlayHost(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  options?: CityOverlayHostOptions,
): CityOverlayHost {
  const primaryLayer = new Container();
  primaryLayer.label = 'city-primary-overlay-layer';
  const fullScreenLayer = new Container();
  fullScreenLayer.label = 'city-fullscreen-overlay-layer';
  const st: OverlayHostState = {
    activeBubble: null,
    activeMiniCard: null,
    activeFullScreen: null,
    activeMailHandle: null,
  };

  return {
    primaryLayer,
    fullScreenLayer,
    syncFromStack(state, clock, row2BottomY) {
      if (
        !syncPrimaryLayer(st, primaryLayer, { metrics, stack, state, clock, row2BottomY, options })
      )
        return;
      clearOverlayFullScreen(st, fullScreenLayer);
      const mounted = buildFullScreenOverlayForEntry(metrics, stack, state, options);
      if (mounted) {
        st.activeFullScreen = mounted.overlay;
        st.activeMailHandle = mounted.mailHandle;
        fullScreenLayer.addChild(mounted.overlay.view);
      }
    },
    refreshActiveMail(vm, nowMs) {
      st.activeMailHandle?.update(
        vm,
        nowMs,
        options?.getDoubleRewardTouchpoint?.(),
        options?.getFriendActionInFlightIds?.(),
      );
    },
    setActiveMailTab(tab) {
      st.activeMailHandle?.setActiveTab(tab);
    },
    updateWorldBubbleAnchor(screenX, screenY) {
      st.activeBubble?.updateAnchor(screenX, screenY);
    },
    step(deltaMs) {
      st.activeBubble?.step(deltaMs);
      st.activeMiniCard?.step(deltaMs);
      st.activeFullScreen?.step(deltaMs);
    },
    destroy() {
      clearOverlayPrimary(st, primaryLayer);
      clearOverlayFullScreen(st, fullScreenLayer);
    },
  };
}
