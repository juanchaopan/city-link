import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { GameClockSnapshot } from '../../game/game-clock';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityScreenState } from '../../game/start-flow';
import { resolveAvatarLabel } from '../../render/neighbor-gray-map';
import { createActionButton } from '../components';
import {
  formatCardMoney,
  formatGameDateLabel,
  formatPopulation,
  SATISFACTION_META,
} from '../format';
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
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

export type CityMiniCardKind = 'level' | 'money' | 'population' | 'satisfaction' | 'build' | 'view';

export type CityFullScreenKind = 'mail' | 'my-cities' | 'region';

export interface CityOverlayMeta {
  readonly anchor?: Point2D;
  readonly neighbor?: NeighborMapEntry;
  readonly worldAnchor?: Point2D;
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

function buildTopMiniCardSpec(
  kind: 'level' | 'money' | 'population' | 'satisfaction',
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
    population: {
      title: '城市人口',
      lines: [
        `总人口：${formatPopulation(state.population)}`,
        '学历分布与星级岗位统计将在后续工单接入',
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
  kind: CityMiniCardKind,
  state: CityScreenState,
  row2BottomY: number,
  metrics: UiLayoutMetrics,
): MiniCardSpec {
  if (kind === 'build' || kind === 'view') {
    const anchorY = computeCityDockTopY(metrics) - space.s;
    return kind === 'build'
      ? {
          title: '建造托盘',
          anchorEdge: 'bottom',
          anchorY,
          height: 128,
          lines: ['道路、分区与公共设施建造托盘', '具体建造工具将在建造系统工单接入'],
        }
      : {
          title: '城市视图',
          anchorEdge: 'bottom',
          anchorY,
          height: 128,
          lines: ['交通、服务、水电与人口叠加视图', '各专题视图将在视图系统工单接入'],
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

function mountMiniCardForEntry(
  entry: PrimaryOverlayEntry,
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  row2BottomY: number,
): MiniCardOverlayHandle {
  const meta = (entry.meta ?? {}) as CityOverlayMeta;
  const spec = buildMiniCardSpec(entry.id as CityMiniCardKind, state, row2BottomY, metrics);
  const width = Math.min(324, metrics.width - space.l * 2);
  return createMiniCardOverlay({
    title: spec.title,
    content: createPlaceholderBody(width, spec.lines),
    width,
    height: spec.height,
    anchorEdge: spec.anchorEdge,
    anchorY: spec.anchorY,
    viewportWidth: metrics.width,
    centerX: meta.anchor?.x,
  });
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

/** 创建主界面浮层宿主：同步渲染 OverlayStack 中的气泡、小卡与多层整屏。 */
export function createCityOverlayHost(
  metrics: UiLayoutMetrics,
  stack: OverlayStack,
): CityOverlayHost {
  const primaryLayer = new Container();
  primaryLayer.label = 'city-primary-overlay-layer';
  const fullScreenLayer = new Container();
  fullScreenLayer.label = 'city-fullscreen-overlay-layer';

  let activeBubble: BubbleOverlayHandle | null = null;
  let activeMiniCard: MiniCardOverlayHandle | null = null;
  let activeFullScreen: FullScreenOverlayHandle | null = null;

  const clearPrimary = () => {
    activeBubble?.destroy();
    activeBubble = null;
    activeMiniCard?.destroy();
    activeMiniCard = null;
    primaryLayer.removeChildren();
  };

  const clearFullScreen = () => {
    activeFullScreen?.destroy();
    activeFullScreen = null;
    fullScreenLayer.removeChildren();
  };

  return {
    primaryLayer,
    fullScreenLayer,
    syncFromStack(state, clock, row2BottomY) {
      clearPrimary();
      const primary = stack.getState().primary;
      if (primary?.kind === 'bubble') {
        activeBubble = mountBubbleForEntry(primary, metrics, stack, clock, row2BottomY);
        if (activeBubble) {
          primaryLayer.addChild(activeBubble.view);
        } else if (!stack.hasPrimary()) {
          return;
        }
      } else if (primary?.kind === 'mini-card') {
        activeMiniCard = mountMiniCardForEntry(primary, metrics, state, row2BottomY);
        primaryLayer.addChild(activeMiniCard.view);
      }

      clearFullScreen();
      activeFullScreen = buildFullScreenOverlayForEntry(metrics, stack, state);
      if (activeFullScreen) fullScreenLayer.addChild(activeFullScreen.view);
    },
    updateWorldBubbleAnchor(screenX, screenY) {
      activeBubble?.updateAnchor(screenX, screenY);
    },
    step(deltaMs) {
      activeBubble?.step(deltaMs);
      activeMiniCard?.step(deltaMs);
      activeFullScreen?.step(deltaMs);
    },
    destroy() {
      clearPrimary();
      clearFullScreen();
    },
  };
}
