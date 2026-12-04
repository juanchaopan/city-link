import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics } from 'pixi.js';
import type { ConnectionStatus } from '../../game/start-flow';
import { createOfflineBadge } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, space } = tokens;

const DOCK_CIRCLE_DIAMETER = 56;
const DOCK_LABEL_WIDTH = 52;
const DOCK_LABEL_HEIGHT = 20;
const DOCK_LABEL_OFFSET_Y = 44;
const DOCK_TOTAL_HEIGHT = DOCK_LABEL_OFFSET_Y + DOCK_LABEL_HEIGHT;
const DOCK_ITEM_GAP = 40;
const DOCK_BOTTOM_MARGIN = space.m;
const DOCK_OFFLINE_DIAMETER = 20;
const DOCK_OFFLINE_OFFSET_X = DOCK_CIRCLE_DIAMETER - 14;
const DOCK_OFFLINE_OFFSET_Y = -4;

export type CityDockButtonId = 'build' | 'view' | 'region';

export interface CityDockItemState {
  readonly id: CityDockButtonId;
  readonly label: string;
  readonly requiresNetwork: boolean;
  readonly disabled: boolean;
  readonly showOfflineBadge: boolean;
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

/** 按当前联网状态计算底部入口栏（建造、视图、地区）的可用与断线提示状态。 */
export function resolveCityDockItems(status: ConnectionStatus): readonly CityDockItemState[] {
  const disconnected = status !== 'online';
  return [
    {
      id: 'build',
      label: '建造',
      requiresNetwork: false,
      disabled: false,
      showOfflineBadge: false,
    },
    { id: 'view', label: '视图', requiresNetwork: false, disabled: false, showOfflineBadge: false },
    {
      id: 'region',
      label: '地区',
      requiresNetwork: true,
      disabled: disconnected,
      showOfflineBadge: disconnected,
    },
  ];
}

function drawBuildIcon(g: Graphics, cx: number, cy: number, palette: DockPalette): void {
  // 斜向木柄 + 金属锤头
  g.moveTo(cx - 8, cy + 9)
    .lineTo(cx + 4, cy - 3)
    .stroke({ color: palette.iconAccent, width: 4, cap: 'round' });
  g.poly([cx - 2, cy - 11, cx + 10, cy + 1, cx + 5, cy + 6, cx - 7, cy - 6]).fill(
    palette.iconPrimary,
  );
}

function drawViewIcon(g: Graphics, cx: number, cy: number, palette: DockPalette): void {
  // 三折地图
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
  // 地区轮廓：三座小楼与连线基座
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

function createDockButton(item: CityDockItemState): ButtonContainer {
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

  if (item.showOfflineBadge) {
    const offlineBadge = createOfflineBadge(DOCK_OFFLINE_DIAMETER);
    offlineBadge.label = 'city-dock-offline-badge';
    offlineBadge.position.set(DOCK_OFFLINE_OFFSET_X, DOCK_OFFLINE_OFFSET_Y);
    visual.addChild(offlineBadge);
  }

  const button = new ButtonContainer(visual);
  button.label = `city-dock-${item.id}`;
  button.enabled = !item.disabled;
  return button;
}

/** 创建主城底部简洁功能入口栏（建造、视图、地区），断网或维护时置灰联网入口并附右上角断线图标。 */
export function createCityBottomDock(
  metrics: UiLayoutMetrics,
  status: ConnectionStatus,
): Container {
  const dock = new Container();
  dock.label = 'city-bottom-dock';
  const items = resolveCityDockItems(status);
  const totalW = items.length * DOCK_CIRCLE_DIAMETER + (items.length - 1) * DOCK_ITEM_GAP;
  const startX = Math.round((metrics.width - totalW) / 2);
  const topY = metrics.height - metrics.bottom - DOCK_TOTAL_HEIGHT - DOCK_BOTTOM_MARGIN;

  items.forEach((item, index) => {
    const button = createDockButton(item);
    button.position.set(startX + index * (DOCK_CIRCLE_DIAMETER + DOCK_ITEM_GAP), topY);
    dock.addChild(button);
  });

  return dock;
}
