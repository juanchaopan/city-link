import { ButtonContainer } from '@pixi/ui';
import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import type {
  BuildCatalogItem,
  BuildCategoryId,
  BuildCategoryMeta,
} from '../../game/build-catalog';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import { formatCardMoney, MINUS_SIGN } from '../format';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import {
  drawBulldozerGlyph,
  drawCatalogItemGlyph,
  drawCategoryIcon,
  drawLockIcon,
} from './build-icons';
import { computeCityDockTopY } from './city-dock';
import type { OnboardingTargetRect } from './onboarding-draw';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const CARD_WIDTH = 82;
const CARD_HEIGHT = 122;
const CARD_GAP = 8;
const CARD_ICON_W = 64;
const CARD_ICON_H = 40;
const DIVIDER_GAP = 10;
const CAT_ROW_H = 38;
const TRAY_PAD_X = 10;
const TRAY_PAD_Y = 10;
const TRAY_HEIGHT = TRAY_PAD_Y * 2 + CARD_HEIGHT + DIVIDER_GAP + CAT_ROW_H;
const SCROLL_DRAG_THRESHOLD_PX = 8;

export interface BuildTrayCallbacks {
  readonly onSelectCategory: (category: BuildCategoryId) => void;
  readonly onSelectCard: (item: BuildCatalogItem) => void;
  readonly onPressHelp?: (item: BuildCatalogItem) => void;
  readonly onPressDemolish: () => void;
}

export interface BuildTrayHandle {
  readonly view: Container;
  readonly trayTopY: number;
  readonly trayBottomY: number;
  getCategoryRect(category: BuildCategoryId): OnboardingTargetRect | null;
  ensureCardVisible(itemId: string): OnboardingTargetRect | null;
  showLockedTooltip(requiredLevel: number, anchorX?: number): void;
  hideLockedTooltip(): void;
  update(snapshot: ReadonlyBuildStateSnapshot): void;
  destroy(): void;
}

/** 计算建造托盘外框几何（紧贴底部功能栏上方）。 */
export function computeBuildTrayBounds(metrics: UiLayoutMetrics): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} {
  const width = Math.max(280, metrics.width - space.s * 2);
  const x = Math.round((metrics.width - width) / 2);
  const bottomY = computeCityDockTopY(metrics) - space.s;
  return { x, y: bottomY - TRAY_HEIGHT, width, height: TRAY_HEIGHT };
}

function createHelpBadge(
  item: BuildCatalogItem,
  onPressHelp?: (item: BuildCatalogItem) => void,
): Container {
  const badge = new Container();
  badge.label = `build-card-help-${item.id}`;
  badge.addChild(
    new Graphics()
      .circle(8, 8, 8)
      .fill(color.inputBg)
      .stroke({ color: color.parchmentBorder, width: 1.2 }),
  );
  const glyph = createText(
    '?',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(8, 8);
  badge.addChild(glyph);
  badge.eventMode = 'static';
  badge.hitArea = new Rectangle(-6, -6, 28, 28);
  stopPointerDown(badge);
  badge.on('pointerup', (event) => {
    event.stopPropagation();
    onPressHelp?.(item);
  });
  return badge;
}

function createNewPillBadge(itemId: string): Container {
  const pill = new Container();
  pill.label = `build-card-new-${itemId}`;
  const label = createText(
    '新',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.max(24, Math.ceil(label.width) + 8);
  const h = 18;
  pill.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, h / 2)
      .fill(color.starGold)
      .stroke({ color: color.starGoldStroke, width: 1.4 }),
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(w / 2, h / 2);
  pill.addChild(label);
  return pill;
}

function createBuiltCheckBadge(itemId: string): Container {
  const badge = new Container();
  badge.label = `build-card-built-${itemId}`;
  const g = new Graphics()
    .circle(9, 9, 9)
    .fill(color.gray)
    .stroke({ color: color.textPrimary, width: 1.4 });
  g.moveTo(5, 9)
    .lineTo(8, 12.5)
    .lineTo(13.5, 6)
    .stroke({ color: color.textPrimary, width: 2, cap: 'round', join: 'round' });
  badge.addChild(g);
  return badge;
}

function createProgressRingBadge(itemId: string, progress: number): Container {
  const badge = new Container();
  badge.label = `build-card-progress-${itemId}`;
  const r = 10;
  const clamped = Math.max(0.05, Math.min(1, progress));
  const g = new Graphics()
    .circle(r, r, r)
    .fill({ color: color.navyDark, alpha: 0.88 })
    .circle(r, r, r - 2.5)
    .stroke({ color: color.navyBorder, width: 2.5 });
  const start = -Math.PI / 2;
  const end = start + Math.PI * 2 * clamped;
  g.moveTo(r + (r - 2.5) * Math.cos(start), r + (r - 2.5) * Math.sin(start))
    .arc(r, r, r - 2.5, start, end)
    .stroke({ color: color.greenLight, width: 2.5, cap: 'round' });
  badge.addChild(g);
  return badge;
}

function populateCardPricing(card: Container, item: BuildCatalogItem): void {
  if (item.rewardStatus === 'built') {
    const builtText = createText(
      '城里已有',
      { fill: color.grayText, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    builtText.anchor.set(0.5, 0);
    builtText.position.set(CARD_WIDTH / 2, 74);
    card.addChild(builtText);
    return;
  }

  const suffix = item.unitLabel === '格' ? '/格' : '';
  const priceStr = `${formatCardMoney(item.buildCost)}${suffix}`;
  const priceText = createText(
    priceStr,
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.min(CARD_WIDTH - 8, Math.max(54, Math.ceil(priceText.width) + 10));
  const pillX = Math.round((CARD_WIDTH - pillW) / 2);
  card.addChild(
    new Graphics()
      .roundRect(pillX, 72, pillW, 18, 9)
      .fill(color.goldBright)
      .stroke({ color: color.gold, width: 1 }),
  );
  priceText.anchor.set(0.5, 0.5);
  priceText.position.set(CARD_WIDTH / 2, 81);
  card.addChild(priceText);

  if (item.dailyMaintenance > 0) {
    const maintSuffix = item.unitLabel === '格' ? '/格·天' : '/天';
    const maintText = createText(
      `${MINUS_SIGN}${formatCardMoney(item.dailyMaintenance)}${maintSuffix}`,
      { fill: color.brownMuted, fontSize: fontSize.xs },
      false,
    );
    maintText.anchor.set(0.5, 0);
    maintText.position.set(CARD_WIDTH / 2, 92);
    card.addChild(maintText);
  }

  if (!item.unlocked) {
    const lvText = createText(
      `Lv${String(item.unlockLevel)} 解锁`,
      { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    lvText.anchor.set(0.5, 0);
    lvText.position.set(CARD_WIDTH / 2, 105);
    card.addChild(lvText);
  }
}

function attachCardStatusBadge(card: Container, item: BuildCatalogItem): void {
  if (item.rewardStatus === 'built') {
    const builtBadge = createBuiltCheckBadge(item.id);
    builtBadge.position.set(CARD_WIDTH - 20, -2);
    card.addChild(builtBadge);
    return;
  }
  if (item.rewardStatus === 'constructing') {
    const ring = createProgressRingBadge(item.id, item.constructionProgress ?? 0);
    ring.position.set(CARD_WIDTH - 22, 2);
    card.addChild(ring);
    return;
  }
  if (item.isNew) {
    const pill = createNewPillBadge(item.id);
    pill.position.set(CARD_WIDTH - Math.ceil(pill.width) + 2, -5);
    card.addChild(pill);
  }
}

function bindCardTapGesture(
  card: Container,
  item: BuildCatalogItem,
  onPress: (item: BuildCatalogItem, cardCenterLocalX: number) => void,
): void {
  card.eventMode = 'static';
  card.hitArea = new Rectangle(0, 0, CARD_WIDTH, CARD_HEIGHT);
  let pressX = 0;
  let pressed = false;
  card.on('pointerdown', (e: FederatedPointerEvent) => {
    pressed = true;
    pressX = e.global.x;
  });
  card.on('pointerup', (e: FederatedPointerEvent) => {
    if (!pressed) return;
    pressed = false;
    if (Math.abs(e.global.x - pressX) <= SCROLL_DRAG_THRESHOLD_PX) {
      onPress(item, card.x + CARD_WIDTH / 2);
    }
  });
  card.on('pointercancel', () => {
    pressed = false;
  });
}

interface CardPalette {
  /** 现在不能造：没解锁、城里已有，或线路数到了上限。 */
  readonly isMuted: boolean;
  readonly background: number;
}

function resolveCardPalette(item: BuildCatalogItem): CardPalette {
  if (item.rewardStatus === 'built') return { isMuted: true, background: color.cardBuiltBg };
  const isMuted = !item.unlocked || item.reachedLineLimit !== undefined;
  return { isMuted, background: isMuted ? color.cardLockedBg : color.parchment };
}

function createCatalogCard(
  item: BuildCatalogItem,
  focused: boolean,
  onPress: (item: BuildCatalogItem, cardCenterLocalX: number) => void,
  onPressHelp?: (item: BuildCatalogItem) => void,
): Container {
  const card = new Container();
  card.label = `build-card-${item.id}`;
  const { isMuted, background } = resolveCardPalette(item);
  const borderColor = focused
    ? color.goldBright
    : isMuted
      ? color.cardLockedBorder
      : color.parchmentBorder;

  const frame = new Graphics()
    .roundRect(0, 0, CARD_WIDTH, CARD_HEIGHT, radius.m)
    .fill(background)
    .stroke({ color: borderColor, width: focused ? 2.8 : 1.8 });
  const iconX = Math.round((CARD_WIDTH - CARD_ICON_W) / 2);
  frame
    .roundRect(iconX, 8, CARD_ICON_W, CARD_ICON_H, radius.s)
    .fill(isMuted ? color.grayLight : color.cardIconSky)
    .stroke({ color: borderColor, width: 1 });
  drawCatalogItemGlyph(frame, item.id, item.category, CARD_WIDTH / 2, 28);
  if (isMuted && item.rewardStatus !== 'built') {
    frame
      .roundRect(iconX, 8, CARD_ICON_W, CARD_ICON_H, radius.s)
      .fill({ color: color.grayLight, alpha: 0.55 });
  }
  if (!item.unlocked) drawLockIcon(frame, CARD_WIDTH / 2, 28, 1.1);
  card.addChild(frame);
  if (focused) {
    const ring = new Graphics()
      .roundRect(-2, -2, CARD_WIDTH + 4, CARD_HEIGHT + 4, radius.m + 2)
      .stroke({ color: color.starGold, width: 2.4 });
    ring.label = `build-card-focus-${item.id}`;
    card.addChild(ring);
  }

  const nameText = createText(
    item.name,
    { fill: isMuted ? color.grayText : color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  nameText.anchor.set(0.5, 0);
  nameText.position.set(CARD_WIDTH / 2, 53);
  card.addChild(nameText);

  populateCardPricing(card, item);
  const helpBadge = createHelpBadge(item, onPressHelp);
  helpBadge.position.set(3, 3);
  card.addChild(helpBadge);
  attachCardStatusBadge(card, item);
  bindCardTapGesture(card, item, onPress);
  return card;
}

/** 分类栏里的按钮：图案比最小点击区小时，点击区向四周扩大。 */
function createCategoryRowButton(
  name: string,
  visual: Container,
  width: number,
  onPress: () => void,
): ButtonContainer {
  const btn = new ButtonContainer(visual);
  btn.label = name;
  const padX = Math.max(0, Math.ceil((size.minTouch - width) / 2));
  const padY = Math.max(0, Math.ceil((size.minTouch - CAT_ROW_H) / 2));
  btn.hitArea = new Rectangle(
    -padX,
    -padY,
    Math.max(width, size.minTouch),
    Math.max(CAT_ROW_H, size.minTouch),
  );
  stopPointerDown(btn);
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function createCategoryButton(params: {
  readonly meta: BuildCategoryMeta;
  readonly width: number;
  readonly selected: boolean;
  readonly onPress: () => void;
}): ButtonContainer {
  const { meta, width, selected, onPress } = params;
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, width, CAT_ROW_H, radius.s)
    .fill(selected ? color.tabActive : color.navySurface)
    .stroke({ color: selected ? color.goldBright : color.navyBorder, width: selected ? 2 : 1.5 });
  drawCategoryIcon(g, meta.id, width / 2, CAT_ROW_H / 2);
  visual.addChild(g);

  if (meta.hasNew) {
    const dot = new Graphics()
      .circle(width - 4, 4, 4.5)
      .fill(color.starGold)
      .stroke({ color: color.starGoldStroke, width: 1.2 });
    dot.label = `build-tray-cat-dot-${meta.id}`;
    visual.addChild(dot);
  }
  return createCategoryRowButton(`build-tray-cat-${meta.id}`, visual, width, onPress);
}

function createDemolishTrayButton(width: number, onPress: () => void): ButtonContainer {
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, width, CAT_ROW_H, radius.s)
    .fill(color.cyanDark)
    .stroke({ color: color.gold, width: 1.8 });
  drawBulldozerGlyph(g, width / 2, CAT_ROW_H / 2);
  visual.addChild(g);
  return createCategoryRowButton('build-tray-demolish', visual, width, onPress);
}

/** 点了造不了的卡片时冒出的小签；没解锁的前面带锁。 */
function createTooltipPill(message: string, hasLock: boolean): Container {
  const tip = new Container();
  tip.label = 'build-tray-locked-tip';
  const text = createText(
    message,
    { fill: color.goldBright, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const w = Math.max(92, Math.ceil(text.width) + 34);
  const h = 30;
  const bg = new Graphics()
    .roundRect(0, 0, w, h, radius.s)
    .fill({ color: color.navyDark, alpha: 0.96 })
    .stroke({ color: color.gold, width: 1.8 });
  if (hasLock) {
    drawLockIcon(bg, 16, h / 2 - 1, 0.78);
    text.anchor.set(0, 0.5);
    text.position.set(27, h / 2);
  } else {
    text.anchor.set(0.5, 0.5);
    text.position.set(w / 2, h / 2);
  }
  tip.addChild(bg, text);
  return tip;
}

function drawTrayFrame(bounds: { width: number; height: number }): Graphics {
  const g = new Graphics();
  g.roundRect(0, 3, bounds.width, bounds.height, radius.l).fill({ color: color.scrim, alpha: 0.3 });
  g.roundRect(0, 0, bounds.width, bounds.height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.gold, width: 2.5 });
  g.roundRect(3, 3, bounds.width - 6, bounds.height - 6, radius.m).stroke({
    color: color.parchmentBorder,
    width: 1.2,
  });

  const dividerY = TRAY_PAD_Y + CARD_HEIGHT + Math.round(DIVIDER_GAP / 2);
  for (let x = TRAY_PAD_X; x < bounds.width - TRAY_PAD_X; x += 10) {
    g.moveTo(x, dividerY)
      .lineTo(Math.min(bounds.width - TRAY_PAD_X, x + 5), dividerY)
      .stroke({ color: color.parchmentBorder, width: 1.4 });
  }
  return g;
}

interface TrayScrollState {
  scrollX: number;
  maxScrollX: number;
  dragging: boolean;
  lastGlobalX: number;
}

function bindCardRowHorizontalScroll(
  viewport: Container,
  track: Container,
  scroll: TrayScrollState,
): void {
  viewport.on('pointerdown', (e: FederatedPointerEvent) => {
    e.stopPropagation();
    scroll.dragging = true;
    scroll.lastGlobalX = e.global.x;
  });
  viewport.on('globalpointermove', (e: FederatedPointerEvent) => {
    if (!scroll.dragging || scroll.maxScrollX <= 0) return;
    const dx = e.global.x - scroll.lastGlobalX;
    scroll.lastGlobalX = e.global.x;
    scroll.scrollX = Math.max(-scroll.maxScrollX, Math.min(0, scroll.scrollX + dx));
    track.x = Math.round(scroll.scrollX);
  });
  const endDrag = () => {
    scroll.dragging = false;
  };
  viewport.on('pointerup', endDrag);
  viewport.on('pointerupoutside', endDrag);
  viewport.on('pointercancel', endDrag);
}

function renderTrayCards(params: {
  readonly cardTrack: Container;
  readonly items: readonly BuildCatalogItem[];
  readonly focusedItemId: string | null;
  readonly bounds: { readonly x: number; readonly width: number };
  readonly innerW: number;
  readonly scroll: TrayScrollState;
  readonly callbacks: BuildTrayCallbacks;
  readonly onShowTooltip: (message: string, hasLock: boolean, anchorX: number) => void;
  readonly onClearTooltip: () => void;
}): void {
  const { cardTrack, items, focusedItemId, bounds, innerW, scroll, callbacks } = params;
  for (const child of cardTrack.removeChildren()) child.destroy({ children: true });
  items.forEach((item, idx) => {
    const card = createCatalogCard(
      item,
      focusedItemId === item.id,
      (pressedItem, centerLocalX) => {
        const anchorX = bounds.x + TRAY_PAD_X + centerLocalX + scroll.scrollX;
        if (!pressedItem.unlocked) {
          params.onShowTooltip(formatUnlockHint(pressedItem.unlockLevel), true, anchorX);
          return;
        }
        if (pressedItem.reachedLineLimit !== undefined) {
          params.onShowTooltip(`最多 ${String(pressedItem.reachedLineLimit)} 条`, false, anchorX);
          return;
        }
        params.onClearTooltip();
        callbacks.onSelectCard(pressedItem);
      },
      callbacks.onPressHelp,
    );
    card.position.set(idx * (CARD_WIDTH + CARD_GAP), 0);
    cardTrack.addChild(card);
  });

  const contentW = items.length > 0 ? items.length * CARD_WIDTH + (items.length - 1) * CARD_GAP : 0;
  scroll.maxScrollX = Math.max(0, contentW - innerW);
  const focusIdx = focusedItemId ? items.findIndex((item) => item.id === focusedItemId) : -1;
  if (focusIdx >= 0 && scroll.maxScrollX > 0) {
    const targetLeft = focusIdx * (CARD_WIDTH + CARD_GAP) - Math.round((innerW - CARD_WIDTH) / 2);
    scroll.scrollX = Math.max(-scroll.maxScrollX, Math.min(0, -targetLeft));
  } else {
    scroll.scrollX = Math.max(-scroll.maxScrollX, Math.min(0, scroll.scrollX));
  }
  cardTrack.x = Math.round(scroll.scrollX);
}

function formatUnlockHint(requiredLevel: number): string {
  return `Lv${String(requiredLevel)} 解锁`;
}

function computeCategorySlotLayout(
  categoryCount: number,
  innerW: number,
): { readonly btnW: number; readonly catGap: number; readonly demolishExtraGap: number } {
  const totalSlots = categoryCount + 1;
  const catGap = 4;
  const demolishExtraGap = 4;
  const btnW = Math.floor((innerW - (totalSlots - 1) * catGap - demolishExtraGap) / totalSlots);
  return { btnW, catGap, demolishExtraGap };
}

function renderTrayCategories(
  catRow: Container,
  snapshot: ReadonlyBuildStateSnapshot,
  innerW: number,
  callbacks: BuildTrayCallbacks,
): void {
  for (const child of catRow.removeChildren()) child.destroy({ children: true });
  const { btnW, catGap, demolishExtraGap } = computeCategorySlotLayout(
    snapshot.categories.length,
    innerW,
  );
  snapshot.categories.forEach((cat, idx) => {
    const btn = createCategoryButton({
      meta: cat,
      width: btnW,
      selected: cat.id === snapshot.selectedCategory,
      onPress: () => {
        callbacks.onSelectCategory(cat.id);
      },
    });
    btn.position.set(idx * (btnW + catGap), 0);
    catRow.addChild(btn);
  });

  const demolishBtn = createDemolishTrayButton(btnW, callbacks.onPressDemolish);
  demolishBtn.position.set(snapshot.categories.length * (btnW + catGap) + demolishExtraGap, 0);
  catRow.addChild(demolishBtn);
}

function createTraySkeleton(bounds: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}) {
  const view = new Container();
  view.label = 'build-tray-root';
  const panel = new Container();
  panel.position.set(bounds.x, bounds.y);
  panel.addChild(drawTrayFrame(bounds));
  panel.eventMode = 'static';
  panel.hitArea = new Rectangle(0, 0, bounds.width, bounds.height);
  stopPointerDown(panel);

  const innerW = bounds.width - TRAY_PAD_X * 2;
  const cardViewport = new Container();
  cardViewport.position.set(TRAY_PAD_X, TRAY_PAD_Y);
  cardViewport.eventMode = 'static';
  cardViewport.hitArea = new Rectangle(0, 0, innerW, CARD_HEIGHT);

  const cardTrack = new Container();
  const cardMask = new Graphics().rect(0, -6, innerW, CARD_HEIGHT + 12).fill(color.textPrimary);
  cardViewport.addChild(cardTrack, cardMask);
  cardTrack.mask = cardMask;

  const catRow = new Container();
  catRow.position.set(TRAY_PAD_X, TRAY_PAD_Y + CARD_HEIGHT + DIVIDER_GAP);
  panel.addChild(cardViewport, catRow);

  const tooltipLayer = new Container();
  tooltipLayer.label = 'build-tray-tooltip-layer';
  view.addChild(panel, tooltipLayer);
  return { view, innerW, cardViewport, cardTrack, catRow, tooltipLayer };
}

function computeTrayCategoryRect(
  snapshot: ReadonlyBuildStateSnapshot,
  bounds: { readonly x: number; readonly y: number },
  innerW: number,
  category: BuildCategoryId,
): OnboardingTargetRect | null {
  const idx = snapshot.categories.findIndex((c) => c.id === category);
  if (idx < 0) return null;
  const { btnW, catGap } = computeCategorySlotLayout(snapshot.categories.length, innerW);
  return {
    x: bounds.x + TRAY_PAD_X + idx * (btnW + catGap),
    y: bounds.y + TRAY_PAD_Y + CARD_HEIGHT + DIVIDER_GAP,
    width: btnW,
    height: CAT_ROW_H,
    shape: 'roundRect',
    radius: radius.s,
  };
}

function ensureTrayCardVisibleRect(params: {
  readonly snapshot: ReadonlyBuildStateSnapshot;
  readonly bounds: { readonly x: number; readonly y: number };
  readonly innerW: number;
  readonly scroll: TrayScrollState;
  readonly cardTrack: Container;
  readonly itemId: string;
}): OnboardingTargetRect | null {
  const { snapshot, bounds, innerW, scroll, cardTrack, itemId } = params;
  const items = snapshot.catalogByCategory[snapshot.selectedCategory];
  const idx = items.findIndex((item) => item.id === itemId);
  if (idx < 0) return null;
  const localX = idx * (CARD_WIDTH + CARD_GAP);
  if (scroll.maxScrollX > 0) {
    const visibleLeft = -scroll.scrollX;
    if (localX < visibleLeft || localX + CARD_WIDTH > visibleLeft + innerW) {
      const targetLeft = localX - Math.round((innerW - CARD_WIDTH) / 2);
      scroll.scrollX = Math.max(-scroll.maxScrollX, Math.min(0, -targetLeft));
      cardTrack.x = Math.round(scroll.scrollX);
    }
  }
  return {
    x: bounds.x + TRAY_PAD_X + localX + Math.round(scroll.scrollX),
    y: bounds.y + TRAY_PAD_Y,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    shape: 'roundRect',
    radius: radius.m,
  };
}

function createTrayTooltipController(
  tooltipLayer: Container,
  bounds: { readonly x: number; readonly y: number; readonly width: number },
) {
  const hide = () => {
    for (const child of tooltipLayer.removeChildren()) child.destroy({ children: true });
  };
  const show = (message: string, hasLock: boolean, anchorX: number) => {
    hide();
    const tip = createTooltipPill(message, hasLock);
    const tipW = Math.ceil(tip.width);
    const maxX = bounds.x + bounds.width - tipW - 6;
    const clampedX = Math.max(bounds.x + 6, Math.min(maxX, anchorX - tipW / 2));
    tip.position.set(Math.round(clampedX), bounds.y - 36);
    tooltipLayer.addChild(tip);
  };
  return { show, hide };
}

/** 创建 D1 / D1b / D2 / D2b 建造托盘：两排羊皮纸卡（上排水平可滚卡片 + 下排 8 分类与最右推土机）。 */
export function createBuildTray(
  metrics: UiLayoutMetrics,
  initialSnapshot: ReadonlyBuildStateSnapshot,
  callbacks: BuildTrayCallbacks,
): BuildTrayHandle {
  const bounds = computeBuildTrayBounds(metrics);
  const { view, innerW, cardViewport, cardTrack, catRow, tooltipLayer } =
    createTraySkeleton(bounds);
  const scroll: TrayScrollState = { scrollX: 0, maxScrollX: 0, dragging: false, lastGlobalX: 0 };
  bindCardRowHorizontalScroll(cardViewport, cardTrack, scroll);
  const tooltip = createTrayTooltipController(tooltipLayer, bounds);

  let lastCategory: BuildCategoryId | null = null;
  let lastSnapshot: ReadonlyBuildStateSnapshot = initialSnapshot;
  const render = (snapshot: ReadonlyBuildStateSnapshot) => {
    lastSnapshot = snapshot;
    if (lastCategory !== snapshot.selectedCategory) {
      lastCategory = snapshot.selectedCategory;
      scroll.scrollX = 0;
      cardTrack.x = 0;
      tooltip.hide();
    }
    renderTrayCards({
      cardTrack,
      items: snapshot.catalogByCategory[snapshot.selectedCategory],
      focusedItemId: snapshot.focusedCatalogItemId,
      bounds,
      innerW,
      scroll,
      callbacks,
      onShowTooltip: tooltip.show,
      onClearTooltip: tooltip.hide,
    });
    renderTrayCategories(catRow, snapshot, innerW, callbacks);
  };

  render(initialSnapshot);
  return {
    view,
    trayTopY: bounds.y,
    trayBottomY: bounds.y + bounds.height,
    getCategoryRect: (category) => computeTrayCategoryRect(lastSnapshot, bounds, innerW, category),
    ensureCardVisible: (itemId) =>
      ensureTrayCardVisibleRect({
        snapshot: lastSnapshot,
        bounds,
        innerW,
        scroll,
        cardTrack,
        itemId,
      }),
    showLockedTooltip: (requiredLevel, anchorX) => {
      tooltip.show(formatUnlockHint(requiredLevel), true, anchorX ?? bounds.x + bounds.width / 2);
    },
    hideLockedTooltip: tooltip.hide,
    update: render,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
