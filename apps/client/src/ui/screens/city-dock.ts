import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ConnectionStatus } from '../../game/start-flow';
import { createOfflineBadge } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

/** 主城底栏圆形入口按钮直径与整体高度（含底部标签），供引导挖空对齐复用。 */
export const DOCK_CIRCLE_DIAMETER = 56;
const DOCK_LABEL_WIDTH = 52;
const DOCK_LABEL_HEIGHT = 20;
const DOCK_LABEL_OFFSET_Y = 44;
export const DOCK_TOTAL_HEIGHT = DOCK_LABEL_OFFSET_Y + DOCK_LABEL_HEIGHT;
const DOCK_ITEM_GAP = 36;
const DOCK_BOTTOM_MARGIN = space.m;
const DOCK_OFFLINE_DIAMETER = 20;
const DOCK_OFFLINE_OFFSET_X = DOCK_CIRCLE_DIAMETER - 14;
const DOCK_OFFLINE_OFFSET_Y = -4;
const OVERVIEW_BUTTON_SIZE = size.minTouch;

export type CityDockButtonId = 'build' | 'view' | 'region';

export interface CityDockItemState {
  readonly id: CityDockButtonId;
  readonly label: string;
  readonly requiresNetwork: boolean;
  readonly disabled: boolean;
  readonly showOfflineBadge: boolean;
  readonly showNewStar: boolean;
}

export interface CityDockCallbacks {
  readonly onBuild?: () => void;
  readonly onView?: () => void;
  readonly onRegion?: () => void;
  readonly onOverview?: () => void;
}

export interface CityDockOptions {
  readonly hasNewBuildCards?: boolean;
  readonly interactionLocked?: boolean;
  readonly callbacks?: CityDockCallbacks;
}

interface DockPalette {
  readonly fill: number;
  readonly highlight: number;
  readonly border: number;
  readonly iconPrimary: number;
  readonly iconAccent: number;
  readonly labelBg: number;
  readonly labelBorder: number;
  readonly labelText: number;
}

const DOCK_PALETTES: Record<CityDockButtonId, DockPalette> = {
  build: {
    fill: color.dockBuild,
    highlight: color.dockBuildLight,
    border: color.gold,
    iconPrimary: color.textPrimary,
    iconAccent: color.brown,
    labelBg: color.navyDark,
    labelBorder: color.gold,
    labelText: color.textPrimary,
  },
  view: {
    fill: color.dockView,
    highlight: color.dockViewLight,
    border: color.gold,
    iconPrimary: color.parchment,
    iconAccent: color.green,
    labelBg: color.navyDark,
    labelBorder: color.gold,
    labelText: color.textPrimary,
  },
  region: {
    fill: color.dockRegion,
    highlight: color.dockRegionLight,
    border: color.gold,
    iconPrimary: color.textPrimary,
    iconAccent: color.goldLight,
    labelBg: color.navyDark,
    labelBorder: color.gold,
    labelText: color.textPrimary,
  },
};

const DISABLED_DOCK_PALETTE: DockPalette = {
  fill: color.gray,
  highlight: color.grayLight,
  border: color.grayBorder,
  iconPrimary: color.grayText,
  iconAccent: color.grayBorder,
  labelBg: color.grayText,
  labelBorder: color.grayBorder,
  labelText: color.grayLight,
};

/** 计算主城底部功能栏顶部 Y，供底栏小卡锚定于按钮上方。 */
export function computeCityDockTopY(metrics: UiLayoutMetrics): number {
  return metrics.height - metrics.bottom - DOCK_TOTAL_HEIGHT - DOCK_BOTTOM_MARGIN;
}

/** 按当前联网状态、未查看新卡片与补算锁定状态计算底部入口栏（建造、视图、地区）。 */
export function resolveCityDockItems(
  status: ConnectionStatus,
  options?: { readonly hasNewBuildCards?: boolean; readonly interactionLocked?: boolean },
): readonly CityDockItemState[] {
  const disconnected = status !== 'online';
  const locked = Boolean(options?.interactionLocked);
  const showNewStar = Boolean(options?.hasNewBuildCards);
  return [
    {
      id: 'build',
      label: '建造',
      requiresNetwork: false,
      disabled: locked,
      showOfflineBadge: false,
      showNewStar,
    },
    {
      id: 'view',
      label: '视图',
      requiresNetwork: false,
      disabled: locked,
      showOfflineBadge: false,
      showNewStar: false,
    },
    {
      id: 'region',
      label: '地区',
      requiresNetwork: true,
      disabled: disconnected || locked,
      showOfflineBadge: disconnected,
      showNewStar: false,
    },
  ];
}

function drawBuildIcon(g: Graphics, cx: number, cy: number, palette: DockPalette): void {
  g.moveTo(cx - 8, cy + 9)
    .lineTo(cx + 4, cy - 3)
    .stroke({ color: palette.iconAccent, width: 4, cap: 'round' });
  g.poly([cx - 2, cy - 11, cx + 10, cy + 1, cx + 5, cy + 6, cx - 7, cy - 6]).fill(
    palette.iconPrimary,
  );
}

function drawViewIcon(g: Graphics, cx: number, cy: number, palette: DockPalette): void {
  g.poly([cx - 12, cy - 7, cx - 4, cy - 10, cx - 4, cy + 7, cx - 12, cy + 10]).fill(
    palette.iconPrimary,
  );
  g.poly([cx - 4, cy - 10, cx + 4, cy - 7, cx + 4, cy + 10, cx - 4, cy + 7]).fill(
    palette.iconAccent,
  );
  g.poly([cx + 4, cy - 7, cx + 12, cy - 10, cx + 12, cy + 7, cx + 4, cy + 10]).fill(
    palette.iconPrimary,
  );
}

function drawRegionIcon(g: Graphics, cx: number, cy: number, palette: DockPalette): void {
  g.roundRect(cx - 12, cy - 2, 7, 11, 1.5).fill(palette.iconPrimary);
  g.roundRect(cx - 4, cy - 10, 8, 19, 1.5).fill(palette.iconPrimary);
  g.roundRect(cx + 5, cy - 5, 7, 14, 1.5).fill(palette.iconPrimary);
  g.rect(cx - 1, cy - 7, 2, 3).fill(palette.iconAccent);
  g.rect(cx - 1, cy - 2, 2, 3).fill(palette.iconAccent);
}

function drawDockGlyph(g: Graphics, id: CityDockButtonId, palette: DockPalette): void {
  const cx = DOCK_CIRCLE_DIAMETER / 2;
  const cy = DOCK_CIRCLE_DIAMETER / 2 - 2;
  switch (id) {
    case 'build':
      drawBuildIcon(g, cx, cy, palette);
      break;
    case 'view':
      drawViewIcon(g, cx, cy, palette);
      break;
    case 'region':
      drawRegionIcon(g, cx, cy, palette);
      break;
  }
}

function createGoldenStarBadge(muted = false): Container {
  const star = new Container();
  star.label = 'city-dock-new-star';
  const points: number[] = [];
  const outerR = 9;
  const innerR = 4.2;
  for (let i = 0; i < 10; i += 1) {
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? outerR : innerR;
    points.push(Math.cos(angle) * r, Math.sin(angle) * r);
  }
  star.addChild(
    new Graphics()
      .poly(points)
      .fill(muted ? color.grayLight : color.starGold)
      .stroke({
        color: muted ? color.grayBorder : color.starGoldStroke,
        width: 1.5,
        join: 'round',
      }),
  );
  return star;
}

function createDockButton(item: CityDockItemState, onPress?: () => void): ButtonContainer {
  const palette = item.disabled ? DISABLED_DOCK_PALETTE : DOCK_PALETTES[item.id];
  const r = DOCK_CIRCLE_DIAMETER / 2;
  const visual = new Container();

  const body = new Graphics()
    .circle(r, r + 2, r)
    .fill({ color: color.scrim, alpha: 0.35 })
    .circle(r, r, r)
    .fill(palette.fill)
    .stroke({ color: palette.border, width: 2.5 })
    .ellipse(r, r - 11, r * 0.62, r * 0.3)
    .fill({ color: palette.highlight, alpha: item.disabled ? 0.2 : 0.38 });
  drawDockGlyph(body, item.id, palette);
  visual.addChild(body);

  const pillX = Math.round((DOCK_CIRCLE_DIAMETER - DOCK_LABEL_WIDTH) / 2);
  visual.addChild(
    new Graphics()
      .roundRect(pillX, DOCK_LABEL_OFFSET_Y, DOCK_LABEL_WIDTH, DOCK_LABEL_HEIGHT, radius.s)
      .fill({ color: palette.labelBg, alpha: 0.94 })
      .stroke({ color: palette.labelBorder, width: 1.2 }),
  );

  const labelText = createText(
    item.label,
    { fill: palette.labelText, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  labelText.anchor.set(0.5, 0.5);
  labelText.position.set(r, DOCK_LABEL_OFFSET_Y + DOCK_LABEL_HEIGHT / 2);
  visual.addChild(labelText);

  if (item.disabled) {
    visual.alpha = 0.86;
  }

  if (item.showNewStar) {
    const star = createGoldenStarBadge(item.disabled);
    star.position.set(DOCK_CIRCLE_DIAMETER - 5, 6);
    visual.addChild(star);
  }

  if (item.showOfflineBadge) {
    const offlineBadge = createOfflineBadge(DOCK_OFFLINE_DIAMETER);
    offlineBadge.label = 'city-dock-offline-badge';
    offlineBadge.position.set(DOCK_OFFLINE_OFFSET_X, DOCK_OFFLINE_OFFSET_Y);
    visual.addChild(offlineBadge);
  }

  const button = new ButtonContainer(visual);
  button.label = `city-dock-${item.id}`;
  button.enabled = !item.disabled;
  button.hitArea = new Rectangle(0, 0, DOCK_CIRCLE_DIAMETER, DOCK_TOTAL_HEIGHT);
  button.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return button;
}

/** 创建右下角 44×44 圆形「回到全城」按钮，点击触发镜头飞回全城档与城市中心。 */
function createOverviewButton(onPress?: () => void): ButtonContainer {
  const dim = OVERVIEW_BUTTON_SIZE;
  const r = dim / 2;
  const visual = new Container();
  const g = new Graphics();
  g.circle(r, r + 2, r - 2).fill({ color: color.scrim, alpha: 0.32 });
  g.circle(r, r, r - 2)
    .fill(color.overviewBtnFill)
    .stroke({ color: color.gold, width: 2 });
  // 靶心/定位圆环图标
  g.circle(r, r, 11).stroke({ color: color.overviewBtnRing, width: 3 });
  g.circle(r, r, 6).stroke({ color: color.textPrimary, width: 2 });
  g.circle(r, r, 2.5).fill(color.overviewBtnRing);
  g.moveTo(r + 3, r - 3)
    .lineTo(r + 11, r - 11)
    .stroke({ color: color.goldLight, width: 2, cap: 'round' });
  visual.addChild(g);

  const button = new ButtonContainer(visual);
  button.label = 'city-dock-overview';
  button.hitArea = new Rectangle(0, 0, dim, dim);
  button.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (onPress) {
    button.onPress.connect(() => {
      onPress();
    });
  }
  return button;
}

function resolveDockCallback(
  id: CityDockButtonId,
  callbacks?: CityDockCallbacks,
): (() => void) | undefined {
  if (!callbacks) return undefined;
  switch (id) {
    case 'build':
      return callbacks.onBuild;
    case 'view':
      return callbacks.onView;
    case 'region':
      return callbacks.onRegion;
  }
}

/** 创建主城底部功能入口栏（建造、视图、地区）与右下角「回到全城」按钮。 */
export function createCityBottomDock(
  metrics: UiLayoutMetrics,
  status: ConnectionStatus,
  options?: CityDockOptions,
): Container {
  const dock = new Container();
  dock.label = 'city-bottom-dock';
  const items = resolveCityDockItems(status, {
    hasNewBuildCards: options?.hasNewBuildCards,
    interactionLocked: options?.interactionLocked,
  });
  const totalW = items.length * DOCK_CIRCLE_DIAMETER + (items.length - 1) * DOCK_ITEM_GAP;
  const startX = Math.round((metrics.width - totalW) / 2);
  const topY = computeCityDockTopY(metrics);

  items.forEach((item, index) => {
    const button = createDockButton(item, resolveDockCallback(item.id, options?.callbacks));
    button.position.set(startX + index * (DOCK_CIRCLE_DIAMETER + DOCK_ITEM_GAP), topY);
    dock.addChild(button);
  });

  const overviewBtn = createOverviewButton(options?.callbacks?.onOverview);
  overviewBtn.position.set(
    metrics.width - space.m - OVERVIEW_BUTTON_SIZE,
    topY - OVERVIEW_BUTTON_SIZE - space.m,
  );
  dock.addChild(overviewBtn);

  return dock;
}
