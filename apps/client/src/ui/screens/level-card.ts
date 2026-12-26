/** C5 等级小卡：等级与经验条（支持溢出态）、下一级灰标/10 级彩标与名字小签、“开新城”占位入口。 */

import type { LevelUnlockItem } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { LevelViewModel } from '../../game/level-controller';
import { createActionButton, createOfflineBadge } from '../components';
import { BUBBLE_EDGE_MARGIN, createMiniCardOverlay, type MiniCardOverlayHandle } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawLevelUnlockGlyph, drawStarGlyph } from './economy-icons';

const { color, fontSize, radius, size, space } = tokens;

const HEADER_HEIGHT = 36;
const XP_ROW_HEIGHT = 28;
const UNLOCK_TILE_SIZE = 54;
const UNLOCK_TILE_GAP = 10;
const NEW_CITY_BTN_HEIGHT = 44;

export interface LevelCardOptions {
  readonly viewModel: LevelViewModel;
  readonly anchorY: number;
  readonly viewportWidth: number;
  readonly instant?: boolean;
  readonly onRequestLevelUp: () => void;
  readonly onPressHelp: (item: LevelUnlockItem) => void;
  readonly onPressNewCity: () => void;
}

function computeXpBarFillRatio(vm: LevelViewModel): number {
  if (vm.isMaxLevel || vm.canLevelUp) return 1;
  const span = Math.max(1, vm.nextLevelThreshold - vm.currentLevelThreshold);
  return Math.max(0, Math.min(1, (vm.xp - vm.currentLevelThreshold) / span));
}

function appendXpRightSlot(
  row: Container,
  vm: LevelViewModel,
  rightX: number,
  onRequestLevelUp: () => void,
): void {
  if (vm.canLevelUp) {
    const upBtn = createActionButton({
      label: '升级',
      variant: 'gold',
      width: 64,
      height: size.minTouch,
      disabled: !vm.isOnline || vm.isUpgrading,
      loading: vm.isUpgrading,
      fontSize: fontSize.xs,
      onPress: onRequestLevelUp,
    });
    upBtn.label = 'level-card-upgrade-btn';
    upBtn.scale.set(0.86, 0.72);
    upBtn.position.set(rightX, -2);
    stopPointerDown(upBtn);
    row.addChild(upBtn);
    if (!vm.isOnline) {
      const off = createOfflineBadge(16);
      off.label = 'level-card-upgrade-offline';
      off.position.set(rightX + 44, -4);
      row.addChild(off);
    }
    return;
  }
  if (vm.isMaxLevel) {
    const crown = new Graphics();
    drawStarGlyph(crown, rightX + 12, XP_ROW_HEIGHT / 2, 10);
    row.addChild(crown);
    return;
  }
  const nextLv = createText(
    `Lv${String(vm.level + 1)}`,
    { fill: color.brownMuted, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  nextLv.position.set(rightX, 6);
  row.addChild(nextLv);
}

function createXpRow(vm: LevelViewModel, width: number, onRequestLevelUp: () => void): Container {
  const row = new Container();
  row.label = 'level-card-xp-row';

  const lvText = createText(
    `Lv${String(vm.level)}`,
    { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  lvText.position.set(space.m, 4);
  row.addChild(lvText);

  const rightSlotW = vm.canLevelUp ? 72 : 28;
  const barX = space.m + Math.ceil(lvText.width) + space.s;
  const barW = Math.max(90, width - barX - rightSlotW - space.m);
  const barH = 14;
  const barY = Math.round((XP_ROW_HEIGHT - barH) / 2);

  const ratio = computeXpBarFillRatio(vm);
  const isOverflow = !vm.isMaxLevel && vm.xp > vm.nextLevelThreshold;
  const barG = new Graphics();
  barG.label = isOverflow ? 'level-card-xp-overflow' : 'level-card-xp-bar';
  barG
    .roundRect(barX, barY, barW, barH, barH / 2)
    .fill(color.parchmentDark)
    .stroke({
      color: isOverflow ? color.goldBright : color.parchmentBorder,
      width: isOverflow ? 2 : 1.4,
    });
  if (ratio > 0) {
    const fillW = Math.max(barH, Math.round((barW - 2) * ratio));
    barG.roundRect(barX + 1, barY + 1, fillW, barH - 2, (barH - 2) / 2).fill(color.gold);
    barG
      .roundRect(barX + 3, barY + 2, Math.max(4, fillW - 6), 4, 2)
      .fill({ color: color.goldBright, alpha: 0.7 });
  }
  row.addChild(barG);
  appendXpRightSlot(row, vm, barX + barW + space.s, onRequestLevelUp);
  return row;
}

function createUnlockTooltip(
  item: LevelUnlockItem,
  onPressHelp: (item: LevelUnlockItem) => void,
): Container {
  const tip = new Container();
  tip.label = 'level-unlock-tooltip';
  const nameText = createText(
    item.name,
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const helpR = 9;
  const w = Math.max(88, Math.ceil(nameText.width) + helpR * 2 + 24);
  const h = 30;
  tip.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, radius.s)
      .fill({ color: color.navyDark, alpha: 0.96 })
      .stroke({ color: color.gold, width: 1.6 }),
  );
  nameText.anchor.set(0, 0.5);
  nameText.position.set(10, h / 2);
  tip.addChild(nameText);

  const helpVisual = new Container();
  helpVisual.addChild(
    new Graphics()
      .circle(helpR, helpR, helpR)
      .fill(color.gold)
      .stroke({ color: color.brown, width: 1.2 }),
  );
  const qGlyph = createText(
    '?',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  qGlyph.anchor.set(0.5, 0.5);
  qGlyph.position.set(helpR, helpR);
  helpVisual.addChild(qGlyph);

  const helpBtn = new ButtonContainer(helpVisual);
  helpBtn.label = 'level-unlock-help-btn';
  helpBtn.position.set(w - helpR * 2 - 6, Math.round((h - helpR * 2) / 2));
  helpBtn.hitArea = new Rectangle(-8, -8, helpR * 2 + 16, helpR * 2 + 16);
  stopPointerDown(helpBtn);
  helpBtn.onPress.connect(() => {
    onPressHelp(item);
  });
  tip.addChild(helpBtn);
  return tip;
}

function createUnlockIconTile(params: {
  readonly item: LevelUnlockItem;
  readonly grayscale: boolean;
  readonly onSelect: () => void;
}): ButtonContainer {
  const { item, grayscale, onSelect } = params;
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, UNLOCK_TILE_SIZE, UNLOCK_TILE_SIZE, radius.m)
    .fill(grayscale ? color.cardLockedBg : color.inputBg)
    .stroke({ color: grayscale ? color.cardLockedBorder : color.parchmentBorder, width: 1.8 });
  drawLevelUnlockGlyph(g, item, UNLOCK_TILE_SIZE / 2, UNLOCK_TILE_SIZE / 2, grayscale);
  if (grayscale) {
    g.roundRect(0, 0, UNLOCK_TILE_SIZE, UNLOCK_TILE_SIZE, radius.m).fill({
      color: color.grayLight,
      alpha: 0.48,
    });
  }
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = `level-unlock-item-${item.id}`;
  btn.hitArea = new Rectangle(0, 0, UNLOCK_TILE_SIZE, UNLOCK_TILE_SIZE);
  stopPointerDown(btn);
  btn.onPress.connect(onSelect);
  return btn;
}

function createUnlockGridSection(params: {
  readonly items: readonly LevelUnlockItem[];
  readonly grayscale: boolean;
  readonly width: number;
  readonly onPressHelp: (item: LevelUnlockItem) => void;
}): { readonly view: Container; readonly height: number } {
  const { items, grayscale, width, onPressHelp } = params;
  const section = new Container();
  section.label = grayscale ? 'level-next-unlocks-row' : 'level-max-unlocks-row';
  const tooltipSlot = new Container();
  tooltipSlot.label = 'level-unlock-tooltip-slot';

  const maxPerRow = Math.max(
    1,
    Math.floor((width - space.m * 2 + UNLOCK_TILE_GAP) / (UNLOCK_TILE_SIZE + UNLOCK_TILE_GAP)),
  );
  const shown = items.slice(0, maxPerRow * 2);
  const rows = Math.max(1, Math.ceil(shown.length / maxPerRow));

  const showTip = (item: LevelUnlockItem, tileX: number, tileY: number) => {
    for (const child of tooltipSlot.removeChildren()) child.destroy({ children: true });
    const tip = createUnlockTooltip(item, onPressHelp);
    const tipW = Math.ceil(tip.width);
    const clampedX = Math.max(
      space.s,
      Math.min(width - tipW - space.s, tileX + UNLOCK_TILE_SIZE / 2 - tipW / 2),
    );
    tip.position.set(Math.round(clampedX), tileY + UNLOCK_TILE_SIZE + 4);
    tooltipSlot.addChild(tip);
  };

  for (let r = 0; r < rows; r += 1) {
    const rowItems = shown.slice(r * maxPerRow, (r + 1) * maxPerRow);
    const rowW =
      rowItems.length * UNLOCK_TILE_SIZE + Math.max(0, rowItems.length - 1) * UNLOCK_TILE_GAP;
    const startX = Math.round((width - rowW) / 2);
    const tileY = r * (UNLOCK_TILE_SIZE + UNLOCK_TILE_GAP);
    rowItems.forEach((item, idx) => {
      const tileX = startX + idx * (UNLOCK_TILE_SIZE + UNLOCK_TILE_GAP);
      const tile = createUnlockIconTile({
        item,
        grayscale,
        onSelect: () => {
          showTip(item, tileX, tileY);
        },
      });
      tile.position.set(tileX, tileY);
      section.addChild(tile);
    });
  }

  section.addChild(tooltipSlot);
  const gridH = rows * UNLOCK_TILE_SIZE + Math.max(0, rows - 1) * UNLOCK_TILE_GAP;
  return { view: section, height: gridH + 38 };
}

/** 创建 C5 等级小卡（对齐 C5.jpg）。 */
export function createLevelMiniCard(options: LevelCardOptions): MiniCardOverlayHandle {
  const { viewModel: vm } = options;
  const width = Math.min(344, options.viewportWidth - BUBBLE_EDGE_MARGIN * 2);
  const content = new Container();
  content.label = 'level-card-body';

  let y = space.m;
  const xpRow = createXpRow(vm, width, options.onRequestLevelUp);
  xpRow.position.set(0, y);
  content.addChild(xpRow);
  y += XP_ROW_HEIGHT + space.m;

  const items = vm.isMaxLevel ? vm.currentLevelUnlocks : vm.nextUnlocks;
  const grid = createUnlockGridSection({
    items,
    grayscale: !vm.isMaxLevel,
    width,
    onPressHelp: options.onPressHelp,
  });
  grid.view.position.set(0, y);
  content.addChild(grid.view);
  y += grid.height;

  if (vm.isMaxLevel) {
    const btnW = width - space.m * 2;
    const newCityBtn = createActionButton({
      label: '开新城',
      variant: 'cyan',
      width: btnW,
      height: NEW_CITY_BTN_HEIGHT,
      disabled: !vm.isOnline,
      onPress: options.onPressNewCity,
    });
    newCityBtn.label = 'level-new-city-btn';
    newCityBtn.position.set(space.m, y);
    stopPointerDown(newCityBtn);
    content.addChild(newCityBtn);

    if (!vm.isOnline) {
      const off = createOfflineBadge(18);
      off.label = 'level-new-city-offline-badge';
      off.position.set(space.m + btnW - 14, y - 4);
      content.addChild(off);
    }
    y += NEW_CITY_BTN_HEIGHT + space.m;
  } else {
    y += space.xs;
  }

  const title = vm.isMaxLevel
    ? `等级 Lv${String(vm.level)} · 已满级`
    : `等级 Lv${String(vm.level)}`;

  const handle = createMiniCardOverlay({
    title,
    content,
    width,
    height: HEADER_HEIGHT + y,
    anchorEdge: 'top',
    anchorY: options.anchorY,
    viewportWidth: options.viewportWidth,
    instant: options.instant,
  });
  handle.view.label = 'level-mini-card';
  return handle;
}
