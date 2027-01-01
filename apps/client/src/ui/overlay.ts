import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createNavyBackdrop, resolveTopBarY } from './components';
import type { UiLayoutMetrics } from './screens/types';
import { createText } from './text';
import { tokens } from './tokens';

const { color, fontSize, radius, size, space } = tokens;

/** 浮层开合淡入过渡时长（毫秒）。 */
export const OVERLAY_TRANSITION_MS = 150;
export const BUBBLE_EDGE_MARGIN = 8;
export const BUBBLE_ARROW_SIZE = 10;
export const BUBBLE_ANCHOR_GAP = 8;

const BUBBLE_ARROW_MARGIN = 18;
const MINI_CARD_HEADER_HEIGHT = 36;
const TRANSITION_START_SCALE = 0.96;

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface Size2D {
  readonly width: number;
  readonly height: number;
}

export interface BubblePlacement {
  readonly x: number;
  readonly y: number;
  readonly placement: 'above' | 'below';
  readonly arrowX: number;
  readonly outOfView: boolean;
}

export interface PrimaryOverlayEntry {
  readonly kind: 'bubble' | 'mini-card';
  readonly id: string;
  readonly meta?: unknown;
}

export interface FullScreenOverlayEntry {
  readonly id: string;
  readonly title: string;
  readonly meta?: unknown;
}

export interface OverlayStackState {
  readonly primary: PrimaryOverlayEntry | null;
  readonly fullScreens: readonly FullScreenOverlayEntry[];
}

export interface OverlayStack {
  getState(): OverlayStackState;
  hasPrimary(): boolean;
  hasFullScreen(): boolean;
  hasAnyOverlay(): boolean;
  openPrimary(entry: PrimaryOverlayEntry): void;
  togglePrimary(entry: PrimaryOverlayEntry): boolean;
  dismissPrimaryOverlay(): boolean;
  pushFullScreen(entry: FullScreenOverlayEntry): void;
  popFullScreen(): FullScreenOverlayEntry | null;
  clearFullScreens(): void;
  clearAll(): void;
  subscribe(listener: (state: OverlayStackState) => void): () => void;
}

export interface BubbleOverlayOptions {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
  readonly anchor: Point2D;
  readonly viewport: Size2D;
  readonly safeTop: number;
  /** 锚点上下各多少像素不能被挡；每次定位时重新问，地图缩放后跟着变。 */
  readonly clearance?: () => number;
  readonly instant?: boolean;
  readonly onOutOfView?: () => void;
}

export interface BubbleOverlayHandle {
  readonly view: Container;
  updateAnchor(screenX: number, screenY: number): BubblePlacement;
  getPlacement(): BubblePlacement;
  isOutOfView(): boolean;
  step(deltaMs: number): void;
  destroy(): void;
}

export interface MiniCardOverlayOptions {
  readonly title: string;
  readonly content: Container;
  readonly width: number;
  readonly height: number;
  readonly anchorEdge: 'top' | 'bottom';
  readonly anchorY: number;
  readonly viewportWidth: number;
  readonly centerX?: number;
  readonly instant?: boolean;
}

export interface MiniCardOverlayHandle {
  readonly view: Container;
  step(deltaMs: number): void;
  destroy(): void;
}

export interface FullScreenOverlayOptions {
  readonly title: string;
  readonly metrics: UiLayoutMetrics;
  readonly content: Container;
  readonly onBack: () => void;
  readonly instant?: boolean;
}

export interface FullScreenOverlayHandle {
  readonly view: Container;
  readonly contentTop: number;
  readonly contentHeight: number;
  step(deltaMs: number): void;
  destroy(): void;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * 纯函数计算气泡在屏幕上的最终位置：
 * 默认位于锚点上方且尖角朝下；靠近顶部安全区时自动翻转至锚点下方且尖角朝上；
 * 尖角离锚点至少 `clearance`，锚点四周的东西露在外面；
 * 水平夹在 [8, width - cardW - 8]；锚点离开视口矩形时返回 outOfView: true。
 */
export function computeBubblePosition(
  anchor: Point2D,
  cardSize: Size2D,
  viewport: Size2D,
  safeTop: number,
  clearance = 0,
): BubblePlacement {
  const outOfView =
    anchor.x < 0 || anchor.x > viewport.width || anchor.y < 0 || anchor.y > viewport.height;

  const maxX = Math.max(BUBBLE_EDGE_MARGIN, viewport.width - cardSize.width - BUBBLE_EDGE_MARGIN);
  const x = Math.round(clamp(anchor.x - cardSize.width / 2, BUBBLE_EDGE_MARGIN, maxX));
  const minY = safeTop + BUBBLE_EDGE_MARGIN;
  const maxY = Math.max(minY, viewport.height - cardSize.height - BUBBLE_EDGE_MARGIN);

  const offset = clearance + BUBBLE_ANCHOR_GAP + BUBBLE_ARROW_SIZE;
  const aboveY = Math.round(anchor.y - offset - cardSize.height);
  const flipBelow = aboveY < minY;
  const rawY = flipBelow ? Math.round(anchor.y + offset) : aboveY;
  const y = Math.round(clamp(rawY, minY, maxY));

  const maxArrowX = Math.max(BUBBLE_ARROW_MARGIN, cardSize.width - BUBBLE_ARROW_MARGIN);
  const arrowX = Math.round(clamp(anchor.x - x, BUBBLE_ARROW_MARGIN, maxArrowX));

  return {
    x,
    y,
    placement: flipBelow ? 'below' : 'above',
    arrowX,
    outOfView,
  };
}

class OverlayStackController implements OverlayStack {
  private primary: PrimaryOverlayEntry | null = null;
  private fullScreens: FullScreenOverlayEntry[] = [];
  private readonly listeners = new Set<(state: OverlayStackState) => void>();

  private emit(): void {
    const next = this.getState();
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  getState(): OverlayStackState {
    return { primary: this.primary, fullScreens: [...this.fullScreens] };
  }

  hasPrimary(): boolean {
    return this.primary !== null;
  }

  hasFullScreen(): boolean {
    return this.fullScreens.length > 0;
  }

  hasAnyOverlay(): boolean {
    return this.primary !== null || this.fullScreens.length > 0;
  }

  openPrimary(entry: PrimaryOverlayEntry): void {
    this.primary = entry;
    this.emit();
  }

  togglePrimary(entry: PrimaryOverlayEntry): boolean {
    if (this.primary?.id === entry.id && this.primary.kind === entry.kind) {
      this.primary = null;
      this.emit();
      return false;
    }
    this.primary = entry;
    this.emit();
    return true;
  }

  dismissPrimaryOverlay(): boolean {
    if (!this.primary) return false;
    this.primary = null;
    this.emit();
    return true;
  }

  pushFullScreen(entry: FullScreenOverlayEntry): void {
    this.primary = null;
    this.fullScreens = [...this.fullScreens, entry];
    this.emit();
  }

  popFullScreen(): FullScreenOverlayEntry | null {
    if (this.fullScreens.length === 0) return null;
    const popped = this.fullScreens[this.fullScreens.length - 1] ?? null;
    this.fullScreens = this.fullScreens.slice(0, -1);
    this.emit();
    return popped;
  }

  clearFullScreens(): void {
    if (this.fullScreens.length === 0) return;
    this.fullScreens = [];
    this.emit();
  }

  clearAll(): void {
    if (this.primary === null && this.fullScreens.length === 0) return;
    this.primary = null;
    this.fullScreens = [];
    this.emit();
  }

  subscribe(listener: (state: OverlayStackState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * 创建浮层与整屏返回栈控制器：
 * - 同一时间最多 1 个主浮层（bubble 或 mini-card），打开新主浮层自动替换旧浮层；
 * - 整屏支持多层入栈与左上角返回逐层出栈，跳地图定位时清空整屏栈；
 * - 压入整屏时自动收起当前主浮层。
 */
export function createOverlayStack(): OverlayStack {
  return new OverlayStackController();
}

interface TransitionDriver {
  step(deltaMs: number): void;
}

function createFadeScaleTransition(target: Container, instant: boolean): TransitionDriver {
  let elapsedMs = instant ? OVERLAY_TRANSITION_MS : 0;
  const apply = (progress: number) => {
    const eased = 1 - (1 - progress) ** 3;
    target.alpha = eased;
    const scale = TRANSITION_START_SCALE + (1 - TRANSITION_START_SCALE) * eased;
    target.scale.set(scale, scale);
  };
  apply(instant ? 1 : 0);

  return {
    step(deltaMs) {
      if (elapsedMs >= OVERLAY_TRANSITION_MS) return;
      elapsedMs = Math.min(OVERLAY_TRANSITION_MS, elapsedMs + Math.max(0, deltaMs));
      apply(elapsedMs / OVERLAY_TRANSITION_MS);
    },
  };
}

function blockPointerPropagation(target: Container, hitRect: Rectangle): void {
  target.eventMode = 'static';
  target.hitArea = hitRect;
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function drawBubbleFrame(
  g: Graphics,
  width: number,
  height: number,
  placement: BubblePlacement,
): void {
  g.clear();
  const arrowHalf = BUBBLE_ARROW_SIZE * 0.85;
  const ax = placement.arrowX;

  // 外阴影与羊皮纸圆角卡片
  g.roundRect(0, 2, width, height, radius.l).fill({ color: color.scrim, alpha: 0.25 });
  g.roundRect(0, 0, width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.parchmentBorder, width: 2.5 });
  g.roundRect(4, 4, width - 8, height - 8, radius.m).stroke({
    color: color.goldBright,
    width: 1,
    alpha: 0.7,
  });

  // 指向锚点的三角形尖角
  if (placement.placement === 'above') {
    const tipY = height + BUBBLE_ARROW_SIZE;
    g.poly([ax - arrowHalf, height - 2, ax + arrowHalf, height - 2, ax, tipY]).fill(
      color.parchment,
    );
    g.moveTo(ax - arrowHalf, height - 1)
      .lineTo(ax, tipY)
      .lineTo(ax + arrowHalf, height - 1)
      .stroke({ color: color.parchmentBorder, width: 2.5, join: 'round' });
  } else {
    const tipY = -BUBBLE_ARROW_SIZE;
    g.poly([ax - arrowHalf, 2, ax + arrowHalf, 2, ax, tipY]).fill(color.parchment);
    g.moveTo(ax - arrowHalf, 1)
      .lineTo(ax, tipY)
      .lineTo(ax + arrowHalf, 1)
      .stroke({ color: color.parchmentBorder, width: 2.5, join: 'round' });
  }
}

/** 创建羊皮纸指向气泡浮层，支持实时更新锚点、近顶自动翻转与出屏自动隐藏回调。 */
export function createBubbleOverlay(options: BubbleOverlayOptions): BubbleOverlayHandle {
  const { width, height, viewport, safeTop, clearance, onOutOfView } = options;
  const view = new Container();
  view.label = 'bubble-overlay';

  const card = new Container();
  card.pivot.set(width / 2, height / 2);
  const frame = new Graphics();
  card.addChild(frame);
  card.addChild(options.content);
  blockPointerPropagation(card, new Rectangle(0, 0, width, height));
  view.addChild(card);

  const transition = createFadeScaleTransition(card, Boolean(options.instant));
  let outOfView = false;
  let notifiedOutOfView = false;
  let lastPlacement: BubblePlacement;

  const applyAnchor = (screenX: number, screenY: number, notify: boolean): BubblePlacement => {
    const placement = computeBubblePosition(
      { x: screenX, y: screenY },
      { width, height },
      viewport,
      safeTop,
      clearance?.(),
    );
    lastPlacement = placement;
    outOfView = placement.outOfView;
    if (placement.outOfView) {
      view.visible = false;
      if (notify && !notifiedOutOfView) {
        notifiedOutOfView = true;
        onOutOfView?.();
      }
      return placement;
    }
    notifiedOutOfView = false;
    view.visible = true;
    drawBubbleFrame(frame, width, height, placement);
    card.position.set(placement.x + width / 2, placement.y + height / 2);
    return placement;
  };

  applyAnchor(options.anchor.x, options.anchor.y, false);

  return {
    view,
    updateAnchor(screenX, screenY) {
      return applyAnchor(screenX, screenY, true);
    },
    getPlacement() {
      return lastPlacement;
    },
    isOutOfView() {
      return outOfView;
    },
    step(deltaMs) {
      transition.step(deltaMs);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}

/** 创建锚定在顶栏下方或底栏上方的羊皮纸小卡浮层，不遮盖全屏地图。 */
export function createMiniCardOverlay(options: MiniCardOverlayOptions): MiniCardOverlayHandle {
  const { title, width, height, anchorEdge, anchorY, viewportWidth } = options;
  const view = new Container();
  view.label = 'mini-card-overlay';

  const maxX = Math.max(BUBBLE_EDGE_MARGIN, viewportWidth - width - BUBBLE_EDGE_MARGIN);
  const desiredX = (options.centerX ?? viewportWidth / 2) - width / 2;
  const cardX = Math.round(clamp(desiredX, BUBBLE_EDGE_MARGIN, maxX));
  const cardY = anchorEdge === 'top' ? Math.round(anchorY) : Math.round(anchorY - height);

  const card = new Container();
  card.pivot.set(width / 2, height / 2);
  card.position.set(cardX + width / 2, cardY + height / 2);

  const frame = new Graphics();
  frame
    .roundRect(0, 3, width, height, radius.l)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.parchmentBorder, width: 2.5 });
  frame
    .roundRect(2, 2, width - 4, MINI_CARD_HEADER_HEIGHT - 2, radius.m)
    .fill(color.navySurface)
    .rect(2, MINI_CARD_HEADER_HEIGHT - radius.m, width - 4, radius.m)
    .fill(color.navy)
    .moveTo(2, MINI_CARD_HEADER_HEIGHT)
    .lineTo(width - 2, MINI_CARD_HEADER_HEIGHT)
    .stroke({ color: color.gold, width: 1.8 });
  card.addChild(frame);

  const titleLabel = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.button, fontWeight: 'bold' },
    false,
  );
  titleLabel.anchor.set(0.5, 0.5);
  titleLabel.position.set(width / 2, MINI_CARD_HEADER_HEIGHT / 2);
  card.addChild(titleLabel);

  options.content.position.set(0, MINI_CARD_HEADER_HEIGHT);
  card.addChild(options.content);
  blockPointerPropagation(card, new Rectangle(0, 0, width, height));
  view.addChild(card);

  const transition = createFadeScaleTransition(card, Boolean(options.instant));

  return {
    view,
    step(deltaMs) {
      transition.step(deltaMs);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}

/** 创建左上角圆形 < 返回按钮（44×44 点击区，深青底金边）。 */
function createCircularBackButton(onBack: () => void): ButtonContainer {
  const dim = size.backButton;
  const r = dim / 2;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .circle(r, r, r - 2)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const glyph = createText('<', { fill: color.goldLight, fontSize: 20, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(r - 1, r);
  visual.addChild(glyph);

  const button = new ButtonContainer(visual);
  button.label = 'fullscreen-back-button';
  button.hitArea = new Rectangle(0, 0, dim, dim);
  button.onPress.connect(() => {
    onBack();
  });
  return button;
}

function mountFullScreenHeaderBar(
  view: Container,
  title: string,
  metrics: UiLayoutMetrics,
  onBack: () => void,
): number {
  const topY = resolveTopBarY(metrics);
  const leftMargin = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const barWidth = Math.max(120, metrics.width - leftMargin - rightReserve);

  const backBtn = createCircularBackButton(onBack);
  backBtn.position.set(leftMargin, topY);
  view.addChild(backBtn);

  const titleX = leftMargin + size.backButton + space.s;
  const titleW = Math.max(96, barWidth - size.backButton - space.s);
  const pillY = topY + Math.round((size.backButton - size.topBarHeight) / 2);
  view.addChild(
    new Graphics()
      .roundRect(titleX, pillY, titleW, size.topBarHeight, radius.pill)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );

  const label = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(titleX + titleW / 2, pillY + size.topBarHeight / 2);
  view.addChild(label);

  return Math.max(
    topY + size.backButton,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
}

/** 创建深青整屏浮层：顶部避让安全区与胶囊，左上角唯一圆形 < 返回按钮（无边缘滑动返回）。 */
export function createFullScreenOverlay(
  options: FullScreenOverlayOptions,
): FullScreenOverlayHandle {
  const { title, metrics, onBack } = options;
  const view = new Container();
  view.label = 'fullscreen-overlay';

  const backdrop = createNavyBackdrop(metrics.width, metrics.height);
  backdrop.eventMode = 'static';
  backdrop.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  backdrop.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  view.addChild(backdrop);

  const barBottom = mountFullScreenHeaderBar(view, title, metrics, onBack);
  const contentTop = barBottom + space.m;
  const contentHeight = Math.max(120, metrics.height - metrics.bottom - contentTop - space.m);

  options.content.position.set(0, contentTop);
  view.addChild(options.content);

  let elapsedMs = options.instant ? OVERLAY_TRANSITION_MS : 0;
  view.alpha = options.instant ? 1 : 0;

  return {
    view,
    contentTop,
    contentHeight,
    step(deltaMs) {
      if (elapsedMs >= OVERLAY_TRANSITION_MS) return;
      elapsedMs = Math.min(OVERLAY_TRANSITION_MS, elapsedMs + Math.max(0, deltaMs));
      view.alpha = elapsedMs / OVERLAY_TRANSITION_MS;
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
