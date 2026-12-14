import type { CityPopulationSummary } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { GameClockSnapshot } from '../../game/game-clock';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityScreenState } from '../../game/start-flow';
import { resolveAvatarLabel } from '../../render/neighbor-gray-map';
import { createActionButton } from '../components';
import { formatCardMoney, formatGameDateLabel, SATISFACTION_META } from '../format';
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
import { computeCityDockTopY } from './city-dock';
import { resolveDisplayMoney } from './city-hud';
import { buildFallbackPopulationSummary, createPopulationMiniCard } from './population-card';
import type { PopulationViewEntrySource } from './population-view';
import type { UiLayoutMetrics } from './types';
import { drawPeopleIcon } from './zone-icons';

const { color, fontSize, radius, size, space } = tokens;

export type CityMiniCardKind = 'level' | 'money' | 'population' | 'satisfaction' | 'build' | 'view';

export type CityFullScreenKind = 'mail' | 'my-cities' | 'region';

export interface CityOverlayMeta {
  readonly anchor?: Point2D;
  readonly neighbor?: NeighborMapEntry;
  readonly worldAnchor?: Point2D;
}

export interface CityOverlayHostOptions {
  readonly getPopulationSummary?: () => CityPopulationSummary;
  readonly onOpenPopulationView?: (source: PopulationViewEntrySource) => void;
  readonly instant?: boolean;
}

export interface CityOverlayHost {
  readonly primaryLayer: Container;
  readonly fullScreenLayer: Container;
  syncFromStack(state: CityScreenState, clock: GameClockSnapshot, row2BottomY: number): void;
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

const VIEW_TRAY_ITEMS: readonly {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
}[] = [
  { id: 'population', label: '人口岗位', enabled: true },
  { id: 'traffic', label: '交通', enabled: false },
  { id: 'services', label: '公共服务', enabled: false },
  { id: 'utilities', label: '水电燃气', enabled: false },
  { id: 'satisfaction', label: '满意度', enabled: false },
  { id: 'environment', label: '环境', enabled: false },
  { id: 'freight', label: '货运', enabled: false },
  { id: 'metro', label: '地铁', enabled: false },
];

function createViewTrayItemButton(params: {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly enabled: boolean;
  readonly onPress?: () => void;
}): ButtonContainer {
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, params.width, params.height, radius.s)
    .fill(params.enabled ? color.cyan : color.cardLockedBg)
    .stroke({
      color: params.enabled ? color.gold : color.cardLockedBorder,
      width: params.enabled ? 1.8 : 1.2,
    });
  if (params.id === 'population') {
    drawPeopleIcon(g, params.width / 2, 16, 0.9);
  }
  visual.addChild(g);

  const txt = createText(
    params.label,
    {
      fill: params.enabled ? color.textPrimary : color.grayText,
      fontSize: fontSize.xs,
      fontWeight: 'bold',
    },
    false,
  );
  txt.anchor.set(0.5, 0.5);
  txt.position.set(params.width / 2, params.id === 'population' ? 34 : params.height / 2);
  visual.addChild(txt);

  const btn = new ButtonContainer(visual);
  btn.label = `view-tray-${params.id}`;
  btn.enabled = params.enabled;
  btn.hitArea = new Rectangle(0, 0, params.width, Math.max(size.minTouch, params.height));
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (params.enabled && params.onPress) {
    const onPress = params.onPress;
    btn.onPress.connect(() => {
      onPress();
    });
  }
  return btn;
}

function buildViewTrayBody(width: number, onOpenPopulation: () => void): Container {
  const content = new Container();
  content.label = 'view-tray-body';
  const pad = space.m;
  const gap = space.s;
  const cols = 4;
  const itemW = Math.floor((width - pad * 2 - gap * (cols - 1)) / cols);
  const itemH = 46;

  VIEW_TRAY_ITEMS.forEach((item, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const btn = createViewTrayItemButton({
      id: item.id,
      label: item.label,
      width: itemW,
      height: itemH,
      enabled: item.enabled,
      onPress: item.id === 'population' ? onOpenPopulation : undefined,
    });
    btn.position.set(pad + col * (itemW + gap), pad + row * (itemH + gap));
    content.addChild(btn);
  });
  return content;
}

function buildTopMiniCardSpec(
  kind: 'level' | 'money' | 'satisfaction',
  state: CityScreenState,
  anchorY: number,
): MiniCardSpec {
  const specs: Record<typeof kind, { title: string; lines: readonly string[] }> = {
    level: {
      title: `城市等级 · Lv${String(state.city.level)}`,
      lines: [
        state.xpForNextLevel > 0
          ? `经验进度：${String(state.city.xp)} / ${String(state.xpForNextLevel)}`
          : '当前已达满级',
        '详细解锁清单与升级预览将在经济与等级面板中接入',
      ],
    },
    money: {
      title: '城市资金',
      lines: [
        `当前可用：${formatCardMoney(resolveDisplayMoney(state))}`,
        '收支明细、24 小时曲线与税率调节将在后续工单接入',
      ],
    },
    satisfaction: {
      title: `满意度 · ${SATISFACTION_META[state.satisfactionTier].label}`,
      lines: [
        `整体评价：${SATISFACTION_META[state.satisfactionTier].label}`,
        '各项加减分因素将在后续工单接入',
      ],
    },
  };
  return { ...specs[kind], anchorEdge: 'top', anchorY, height: 124 };
}

function buildMiniCardSpec(
  kind: Exclude<CityMiniCardKind, 'population' | 'view'>,
  state: CityScreenState,
  row2BottomY: number,
  metrics: UiLayoutMetrics,
): MiniCardSpec {
  if (kind === 'build') {
    const anchorY = computeCityDockTopY(metrics) - space.s;
    return {
      title: '建造托盘',
      anchorEdge: 'bottom',
      anchorY,
      height: 128,
      lines: ['道路、分区与公共设施建造托盘', '具体建造工具将在建造系统工单接入'],
    };
  }
  return buildTopMiniCardSpec(kind, state, row2BottomY + space.s);
}

function populateNeighborHeader(
  content: Container,
  city: NonNullable<NeighborMapEntry['city']>,
): void {
  const avatarMeta = resolveAvatarLabel(city.avatarId);

  content.addChild(
    new Graphics()
      .circle(26, 26, 15)
      .fill(avatarMeta.color)
      .stroke({ color: color.goldStroke, width: 2 }),
  );
  const initial = createText(
    avatarMeta.initial,
    { fill: color.navyDark, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  initial.anchor.set(0.5, 0.5);
  initial.position.set(26, 26);

  const title = createText(
    `${city.name} · Lv${String(city.level)}`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  title.position.set(48, 17);
  content.addChild(initial, title);
}

function buildNeighborBubbleContent(
  entry: NeighborMapEntry,
  cardW: number,
): { readonly content: Container; readonly height: number } {
  const content = new Container();
  if (entry.status !== 'occupied' || !entry.city) {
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

  populateNeighborHeader(content, entry.city);
  const btnW = Math.floor((cardW - space.m * 3) / 2);
  const addFriendBtn = createActionButton({
    label: '加好友',
    variant: 'green',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.caption,
  });
  addFriendBtn.label = 'neighbor-bubble-add-friend';
  addFriendBtn.position.set(space.m, 50);

  const visitBtn = createActionButton({
    label: '实地参观',
    variant: 'cyan',
    width: btnW,
    height: size.minTouch,
    fontSize: fontSize.caption,
  });
  visitBtn.label = 'neighbor-bubble-visit';
  visitBtn.position.set(space.m * 2 + btnW, 50);

  content.addChild(addFriendBtn, visitBtn);
  return { content, height: 106 };
}

function createMailTabButton(params: {
  readonly id: 'pending' | 'notice';
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
}): ButtonContainer {
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, params.width, params.height, radius.s)
      .fill(params.selected ? color.tabActive : color.tabInactive)
      .stroke({ color: params.selected ? color.goldBright : color.navyBorder, width: 1.5 }),
  );
  const label = createText(
    params.label,
    {
      fill: params.selected ? color.ink : color.textSecondary,
      fontSize: fontSize.button,
      fontWeight: 'bold',
    },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(params.width / 2, params.height / 2);
  visual.addChild(label);

  const btn = new ButtonContainer(visual);
  btn.label = `mail-tab-${params.id}`;
  btn.hitArea = new Rectangle(0, 0, params.width, size.minTouch);
  btn.onPress.connect(() => {
    params.onSelect();
  });
  return btn;
}

function buildMailFullScreenContent(metrics: UiLayoutMetrics): Container {
  const content = new Container();
  content.label = 'mail-fullscreen-content';
  const pad = space.m;
  const innerW = metrics.width - pad * 2;
  const tabW = Math.floor((innerW - space.s) / 2);
  const tabH = 40;

  let activeTab: 'pending' | 'notice' = 'pending';
  const tabRow = new Container();
  const bodySlot = new Container();
  bodySlot.position.set(pad, tabH + space.m);
  content.addChild(tabRow, bodySlot);

  const render = () => {
    for (const child of tabRow.removeChildren()) child.destroy({ children: true });
    for (const child of bodySlot.removeChildren()) child.destroy({ children: true });

    const items: readonly { id: 'pending' | 'notice'; label: string }[] = [
      { id: 'pending', label: '待处理' },
      { id: 'notice', label: '通知' },
    ];
    items.forEach((tab, idx) => {
      const btn = createMailTabButton({
        id: tab.id,
        label: tab.label,
        width: tabW,
        height: tabH,
        selected: tab.id === activeTab,
        onSelect: () => {
          if (activeTab === tab.id) return;
          activeTab = tab.id;
          render();
        },
      });
      btn.position.set(pad + idx * (tabW + space.s), 0);
      tabRow.addChild(btn);
    });

    bodySlot.addChild(createEmptyStateView({ kind: 'empty_mail', width: innerW, height: 168 }));
  };

  render();
  return content;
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

function mountBubbleForEntry(
  entry: PrimaryOverlayEntry,
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  clock: GameClockSnapshot,
  row2BottomY: number,
): BubbleOverlayHandle | null {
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
    const built = buildNeighborBubbleContent(meta.neighbor, width);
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

function mountViewOrDefaultMiniCard(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  const { entry, metrics, stack, state, row2BottomY, options } = ctx;
  const kind = entry.id as Exclude<CityMiniCardKind, 'population'>;
  const meta = (entry.meta ?? {}) as CityOverlayMeta;
  const width = Math.min(324, metrics.width - space.l * 2);
  if (kind === 'view') {
    return createMiniCardOverlay({
      title: '城市视图',
      content: buildViewTrayBody(width, () => {
        stack.dismissPrimaryOverlay();
        options?.onOpenPopulationView?.('view-tray');
      }),
      width,
      height: 162,
      anchorEdge: 'bottom',
      anchorY: computeCityDockTopY(metrics) - space.s,
      viewportWidth: metrics.width,
      centerX: meta.anchor?.x,
      instant: options?.instant,
    });
  }
  const spec = buildMiniCardSpec(kind, state, row2BottomY, metrics);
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

function mountMiniCardForEntry(ctx: MountMiniCardContext): MiniCardOverlayHandle {
  if (ctx.entry.id === 'population') {
    const summary =
      ctx.options?.getPopulationSummary?.() ??
      buildFallbackPopulationSummary(ctx.state.city.level, ctx.state.population);
    return createPopulationMiniCard({
      summary,
      anchorY: ctx.row2BottomY + space.s,
      viewportWidth: ctx.metrics.width,
      instant: ctx.options?.instant,
      onViewMap: () => {
        ctx.stack.dismissPrimaryOverlay();
        ctx.options?.onOpenPopulationView?.('c3');
      },
    });
  }
  return mountViewOrDefaultMiniCard(ctx);
}

function buildFullScreenOverlayForEntry(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
  state: CityScreenState,
): FullScreenOverlayHandle | null {
  const list = stack.getState().fullScreens;
  const top = list[list.length - 1];
  if (!top) return null;

  const content =
    top.id === 'mail'
      ? buildMailFullScreenContent(metrics)
      : top.id === 'my-cities'
        ? buildMyCitiesFullScreenContent(metrics, state, () => {
            stack.clearFullScreens();
          })
        : buildRegionFullScreenContent(metrics, state);

  return createFullScreenOverlay({
    title: top.title,
    metrics,
    content,
    onBack: () => {
      stack.popFullScreen();
    },
  });
}

interface OverlayHostState {
  activeBubble: BubbleOverlayHandle | null;
  activeMiniCard: MiniCardOverlayHandle | null;
  activeFullScreen: FullScreenOverlayHandle | null;
}

function clearOverlayPrimary(st: OverlayHostState, primaryLayer: Container): void {
  st.activeBubble?.destroy();
  st.activeBubble = null;
  st.activeMiniCard?.destroy();
  st.activeMiniCard = null;
  primaryLayer.removeChildren();
}

function clearOverlayFullScreen(st: OverlayHostState, fullScreenLayer: Container): void {
  st.activeFullScreen?.destroy();
  st.activeFullScreen = null;
  fullScreenLayer.removeChildren();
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
  const st: OverlayHostState = { activeBubble: null, activeMiniCard: null, activeFullScreen: null };

  return {
    primaryLayer,
    fullScreenLayer,
    syncFromStack(state, clock, row2BottomY) {
      clearOverlayPrimary(st, primaryLayer);
      const primary = stack.getState().primary;
      if (primary?.kind === 'bubble') {
        st.activeBubble = mountBubbleForEntry(primary, metrics, stack, clock, row2BottomY);
        if (st.activeBubble) primaryLayer.addChild(st.activeBubble.view);
        else if (!stack.hasPrimary()) return;
      } else if (primary?.kind === 'mini-card') {
        st.activeMiniCard = mountMiniCardForEntry({
          entry: primary,
          metrics,
          stack,
          state,
          row2BottomY,
          options,
        });
        primaryLayer.addChild(st.activeMiniCard.view);
      }
      clearOverlayFullScreen(st, fullScreenLayer);
      st.activeFullScreen = buildFullScreenOverlayForEntry(metrics, stack, state);
      if (st.activeFullScreen) fullScreenLayer.addChild(st.activeFullScreen.view);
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
