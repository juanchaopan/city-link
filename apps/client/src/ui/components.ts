import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { UiLayoutMetrics } from './screens/types';
import { createText } from './text';
import { tokens } from './tokens';

const { color, fontSize, radius, size, space } = tokens;

export type ButtonVariant = 'green' | 'cyan' | 'gray' | 'gold' | 'navy' | 'danger';

interface ButtonPalette {
  readonly fill: number;
  readonly highlight: number;
  readonly shadow: number;
  readonly border: number;
  readonly text: number;
}

const BUTTON_PALETTES: Record<ButtonVariant, ButtonPalette> = {
  green: {
    fill: color.green,
    highlight: color.greenLight,
    shadow: color.greenDark,
    border: color.greenBorder,
    text: color.textPrimary,
  },
  cyan: {
    fill: color.cyan,
    highlight: color.cyanLight,
    shadow: color.cyanDark,
    border: color.navyDark,
    text: color.textPrimary,
  },
  gray: {
    fill: color.grayLight,
    highlight: color.textPrimary,
    shadow: color.gray,
    border: color.grayBorder,
    text: color.grayText,
  },
  gold: {
    fill: color.gold,
    highlight: color.goldBright,
    shadow: color.goldDark,
    border: color.goldStroke,
    text: color.brown,
  },
  navy: {
    fill: color.navySurface,
    highlight: color.navyBorder,
    shadow: color.navyDark,
    border: color.gold,
    text: color.goldLight,
  },
  danger: {
    fill: color.danger,
    highlight: color.dangerLight,
    shadow: color.dangerDark,
    border: color.dangerBorder,
    text: color.textPrimary,
  },
};

export interface ActionButtonOptions {
  readonly label: string;
  readonly variant: ButtonVariant;
  readonly width: number;
  readonly height?: number;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly fontSize?: number;
  readonly onPress?: () => void;
}

export interface TopBarOptions {
  readonly title: string;
  readonly metrics: UiLayoutMetrics;
  readonly showBack?: boolean;
  readonly onBack?: () => void;
}

export interface ParchmentPanelResult {
  readonly view: Container;
  readonly contentTop: number;
  readonly contentWidth: number;
  readonly contentPadding: number;
}

export interface TerrainOverlayCardOptions {
  readonly status: 'loading' | 'error';
  readonly loadingLabel: string;
  readonly errorLabel: string;
  readonly width: number;
  readonly centerY: number;
  readonly onRetry: () => void;
}

/** 计算顶部导航安全起始 Y，同时避开状态栏安全区（含灵动岛）与微信胶囊顶部。 */
export function resolveTopBarY(metrics: UiLayoutMetrics): number {
  const safeTop = metrics.safeAreaTop ?? 0;
  if (metrics.capsuleTop > 0) {
    return Math.max(space.s, metrics.capsuleTop + 4, safeTop + 4);
  }
  return Math.max(space.s, metrics.top + 4, safeTop + 4);
}

/** 绘制深青渐变质感整屏背景。 */
export function createNavyBackdrop(width: number, height: number): Graphics {
  const bg = new Graphics();
  bg.rect(0, 0, width, height).fill(color.navy);
  bg.ellipse(width / 2, height * 0.08, width * 0.72, height * 0.34).fill({
    color: color.navySurface,
    alpha: 0.55,
  });
  bg.rect(0, height * 0.62, width, height * 0.38).fill({ color: color.navyDark, alpha: 0.45 });
  return bg;
}

function drawButtonBody(
  palette: ButtonPalette,
  width: number,
  height: number,
  muted: boolean,
): Graphics {
  const g = new Graphics();
  const bevel = 3;
  const bodyH = height - bevel;

  g.roundRect(0, bevel, width, bodyH, radius.m).fill(palette.shadow);
  g.roundRect(0, 0, width, bodyH, radius.m)
    .fill(palette.fill)
    .stroke({ color: palette.border, width: 2 });
  g.roundRect(4, 3, Math.max(0, width - 8), Math.max(6, bodyH * 0.36), radius.s).fill({
    color: palette.highlight,
    alpha: muted ? 0.2 : 0.32,
  });
  return g;
}

/** 绘制单段圆弧（内部复用）。 */
function drawArcSegment(
  g: Graphics,
  cx: number,
  cy: number,
  r: number,
  angles: readonly [start: number, end: number],
): Graphics {
  const [start, end] = angles;
  return g.moveTo(cx + r * Math.cos(start), cy + r * Math.sin(start)).arc(cx, cy, r, start, end);
}

interface ArcCenter {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

/** 在圆弧末端沿顺时针切线绘制三角形箭头。 */
function drawArcArrowhead(
  g: Graphics,
  center: ArcCenter,
  endAngle: number,
  style: { readonly size: number; readonly color: number },
): void {
  const { x: cx, y: cy, radius: r } = center;
  const px = cx + r * Math.cos(endAngle);
  const py = cy + r * Math.sin(endAngle);
  const tx = -Math.sin(endAngle);
  const ty = Math.cos(endAngle);
  const rx = Math.cos(endAngle);
  const ry = Math.sin(endAngle);
  const tipX = px + tx * style.size * 0.7;
  const tipY = py + ty * style.size * 0.7;
  const baseX = px - tx * style.size * 0.55;
  const baseY = py - ty * style.size * 0.55;
  const halfW = style.size * 0.65;
  g.poly([
    tipX,
    tipY,
    baseX + rx * halfW,
    baseY + ry * halfW,
    baseX - rx * halfW,
    baseY - ry * halfW,
  ]).fill(style.color);
}

/** 绘制对称双圆弧循环刷新图标，供 N2 版本更新与顶部待同步状态标记共用。 */
export function drawRefreshArrows(
  g: Graphics,
  center: ArcCenter,
  strokeColor: number,
  strokeWidth: number,
): void {
  const arcPairs: readonly (readonly [number, number])[] = [
    [-Math.PI * 0.85, -Math.PI * 0.14],
    [Math.PI * 0.15, Math.PI * 0.86],
  ];
  const arrowSize = Math.max(3.5, strokeWidth * 1.45);
  for (const pair of arcPairs) {
    drawArcSegment(g, center.x, center.y, center.radius, pair).stroke({
      color: strokeColor,
      width: strokeWidth,
      cap: 'round',
    });
    drawArcArrowhead(g, center, pair[1], { size: arrowSize, color: strokeColor });
  }
}

/** 创建标准圆角立体按钮，统一接入 @pixi/ui 的 ButtonContainer 与 44px 最小点击区。 */
export function createActionButton(options: ActionButtonOptions): ButtonContainer {
  const height = Math.max(size.minTouch, options.height ?? 48);
  const disabled = Boolean(options.disabled);
  const loading = Boolean(options.loading);
  const palette = disabled ? BUTTON_PALETTES.gray : BUTTON_PALETTES[options.variant];

  const visual = new Container();
  visual.addChild(drawButtonBody(palette, options.width, height, disabled));

  const text = createText(
    options.label,
    {
      fill: palette.text,
      fontSize: options.fontSize ?? fontSize.button,
      fontWeight: 'bold',
    },
    false,
  );
  text.anchor.set(0.5, 0.5);
  const textCenterX = loading ? options.width / 2 + 10 : options.width / 2;
  text.position.set(textCenterX, (height - 3) / 2);
  visual.addChild(text);

  if (loading) {
    const spinnerX = Math.max(18, textCenterX - text.width / 2 - 14);
    const spinnerY = (height - 3) / 2;
    const spinner = new Graphics()
      .circle(spinnerX, spinnerY, 7)
      .stroke({ color: palette.text, width: 2.5, alpha: 0.3 });
    drawArcSegment(spinner, spinnerX, spinnerY, 7, [-Math.PI / 2, Math.PI * 0.6]).stroke({
      color: palette.text,
      width: 2.5,
    });
    visual.addChild(spinner);
  }

  if (disabled) {
    visual.alpha = 0.78;
  }

  const button = new ButtonContainer(visual);
  button.enabled = !disabled && !loading;
  if (options.onPress) {
    const onPress = options.onPress;
    button.onPress.connect(() => {
      onPress();
    });
  }
  return button;
}

/** 创建 44×44 左上角返回按钮（深青底金边 ‹）。 */
export function createBackButton(onPress: () => void): ButtonContainer {
  const dim = size.backButton;
  const visual = new Container();
  const bg = new Graphics()
    .roundRect(0, 0, dim, dim, radius.m)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  visual.addChild(bg);

  const glyph = createText('‹', { fill: color.goldLight, fontSize: 26, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(dim / 2, dim / 2 - 2);
  visual.addChild(glyph);

  const button = new ButtonContainer(visual);
  button.onPress.connect(() => {
    onPress();
  });
  return button;
}

/** 创建顶部标题胶囊条，严格让开右上角微信胶囊与顶部安全区。 */
export function createTopBar(options: TopBarOptions): {
  view: Container;
  bottomY: number;
  backButton?: ButtonContainer;
} {
  const { title, metrics, showBack = false, onBack } = options;
  const view = new Container();
  const topY = resolveTopBarY(metrics);
  const leftMargin = space.s + 2;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.s + 2;
  const barWidth = Math.max(120, metrics.width - leftMargin - rightReserve);

  let titleX = leftMargin;
  let titleW = barWidth;
  let backButton: ButtonContainer | undefined;

  if (showBack && onBack) {
    backButton = createBackButton(onBack);
    backButton.label = 'top-bar-back-btn';
    backButton.position.set(leftMargin, topY);
    view.addChild(backButton);
    titleX += size.backButton + space.s;
    titleW = Math.max(96, barWidth - size.backButton - space.s);
  }

  const pillY = topY + Math.round((size.backButton - size.topBarHeight) / 2);
  const pill = new Graphics()
    .roundRect(titleX, pillY, titleW, size.topBarHeight, radius.pill)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  view.addChild(pill);

  const label = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(titleX + titleW / 2, pillY + size.topBarHeight / 2);
  view.addChild(label);

  const barBottom = topY + size.backButton;
  const bottomY = Math.max(barBottom, metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0);
  return { view, bottomY, ...(backButton ? { backButton } : {}) };
}

/** 创建深青金边标题栏 + 羊皮纸主体的标准弹窗/卡片面板。 */
export function createParchmentPanel(options: {
  readonly title: string;
  readonly width: number;
  readonly height: number;
}): ParchmentPanelResult {
  const { width, height, title } = options;
  const headerH = 42;
  const view = new Container();

  const frame = new Graphics();
  frame
    .roundRect(-2, -2, width + 4, height + 4, radius.l + 2)
    .fill(color.brown)
    .roundRect(0, 0, width, height, radius.l)
    .fill(color.parchment)
    .stroke({ color: color.parchmentBorder, width: 3 });
  frame.roundRect(4, headerH, width - 8, height - headerH - 4, radius.m).fill({
    color: color.parchmentDark,
    alpha: 0.35,
  });
  frame
    .roundRect(2, 2, width - 4, headerH - 2, radius.m)
    .fill(color.navySurface)
    .rect(2, headerH - radius.m, width - 4, radius.m)
    .fill(color.navy)
    .moveTo(2, headerH)
    .lineTo(width - 2, headerH)
    .stroke({ color: color.gold, width: 2 });
  view.addChild(frame);

  const titleLabel = createText(
    title,
    { fill: color.goldLight, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  titleLabel.anchor.set(0.5, 0.5);
  titleLabel.position.set(width / 2, headerH / 2);
  view.addChild(titleLabel);

  const contentPadding = space.l;
  return {
    view,
    contentTop: headerH + space.m,
    contentWidth: width - contentPadding * 2,
    contentPadding,
  };
}

/** 创建深青金边特征胶囊（A1 左上角地貌标签与底部留位倒计时共用）。 */
export function createFeaturePill(label: string): Container {
  const view = new Container();
  const text = createText(
    label,
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.ceil(text.width) + space.l * 1.5;
  const pillH = size.pillHeight;
  const bg = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill({ color: color.navy, alpha: 0.92 })
    .stroke({ color: color.gold, width: 1.5 });
  view.addChild(bg);

  text.anchor.set(0.5, 0.5);
  text.position.set(pillW / 2, pillH / 2);
  view.addChild(text);
  return view;
}

/** 创建 L1 羊皮纸棕边金黄进度条。 */
export function createProgressBar(width: number, height: number, progress01: number): Container {
  const clamped = Math.max(0, Math.min(1, progress01));
  const view = new Container();
  const track = new Graphics()
    .roundRect(0, 0, width, height, height / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.brown, width: 2 });
  view.addChild(track);

  const innerW = Math.max(0, Math.round((width - 4) * clamped));
  if (innerW > 2) {
    const fill = new Graphics()
      .roundRect(2, 2, innerW, height - 4, (height - 4) / 2)
      .fill(color.gold)
      .roundRect(4, 3, Math.max(0, innerW - 4), Math.max(3, (height - 4) * 0.4), 3)
      .fill({ color: color.goldBright, alpha: 0.65 });
    view.addChild(fill);
  }
  return view;
}

/** 创建地形加载中 / 加载失败重试覆盖层，供 A1 预览页与 1 级空城页共用。 */
export function createTerrainOverlayCard(options: TerrainOverlayCardOptions): Container {
  const layer = new Container();
  if (options.status === 'error') {
    const errPill = createFeaturePill(options.errorLabel);
    errPill.position.set(Math.round((options.width - errPill.width) / 2), options.centerY - 30);
    layer.addChild(errPill);

    const retryBtn = createActionButton({
      label: '重试加载地形',
      variant: 'green',
      width: 150,
      height: 44,
      onPress: options.onRetry,
    });
    retryBtn.position.set(Math.round((options.width - 150) / 2), options.centerY + 12);
    layer.addChild(retryBtn);
    return layer;
  }

  const loadingPill = createFeaturePill(options.loadingLabel);
  loadingPill.position.set(
    Math.round((options.width - loadingPill.width) / 2),
    options.centerY - 15,
  );
  layer.addChild(loadingPill);
  return layer;
}

/** 绘制矢量断线图标，全平台表现一致。 */
export function createOfflineBadge(diameter: number): Container {
  const view = new Container();
  const r = diameter / 2;
  const g = new Graphics()
    .circle(r, r, r)
    .fill(color.gray)
    .stroke({ color: color.textSecondary, width: 1.5 });
  drawArcSegment(g, r, r + 3.5, r * 0.56, [Math.PI * 1.2, Math.PI * 1.8]).stroke({
    color: color.textPrimary,
    width: 1.8,
  });
  drawArcSegment(g, r, r + 3.5, r * 0.3, [Math.PI * 1.2, Math.PI * 1.8]).stroke({
    color: color.textPrimary,
    width: 1.8,
  });
  g.circle(r, r + 4, Math.max(1.2, r * 0.12)).fill(color.textPrimary);
  g.moveTo(r * 0.32, r * 0.32)
    .lineTo(diameter - r * 0.32, diameter - r * 0.32)
    .stroke({ color: color.dangerLight, width: 2.2 });
  view.addChild(g);
  return view;
}

/** 绘制 N2 蓝色圆角方形循环刷新图标。 */
export function createRefreshIcon(dim: number): Container {
  const view = new Container();
  const corner = Math.max(radius.s, Math.round(dim * 0.2));
  const g = new Graphics()
    .roundRect(0, 0, dim, dim, corner)
    .fill(color.refreshBlue)
    .stroke({ color: color.refreshBlueBorder, width: 2 })
    .roundRect(3, 3, dim - 6, Math.max(6, Math.round(dim * 0.36)), Math.max(4, corner - 3))
    .fill({ color: color.refreshBlueLight, alpha: 0.35 });
  drawRefreshArrows(
    g,
    { x: dim / 2, y: dim / 2, radius: dim * 0.25 },
    color.textPrimary,
    Math.max(2.5, dim * 0.08),
  );
  view.addChild(g);
  return view;
}

/** 绘制顶部待同步状态标记（在线且有待传批次或正在同步时显示）。 */
export function createSyncPendingBadge(pendingCount: number, height: number): Container {
  const view = new Container();
  const hasCount = pendingCount > 0;
  const countText = pendingCount > 9 ? '9+' : String(pendingCount);
  const label = hasCount
    ? createText(
        countText,
        { fill: color.cyanLight, fontSize: fontSize.xs, fontWeight: 'bold' },
        false,
      )
    : null;
  const badgeW = label ? Math.max(36, height + Math.ceil(label.width) + 6) : height;
  const r = height / 2;

  const g = new Graphics()
    .roundRect(0, 0, badgeW, height, r)
    .fill({ color: color.cyanDark, alpha: 0.94 })
    .stroke({ color: color.cyanLight, width: 1.5 });
  drawRefreshArrows(g, { x: r, y: r, radius: r * 0.48 }, color.cyanLight, 1.7);
  view.addChild(g);

  if (label) {
    label.position.set(height, Math.round((height - label.height) / 2));
    view.addChild(label);
  }
  return view;
}

/** 绘制 N3 顶部维护条矢量扳手与工具图标。 */
export function createMaintenanceWrenchIcon(dim: number): Container {
  const view = new Container();
  const g = new Graphics();
  const pad = dim * 0.18;
  const end = dim - pad;
  // 左上到右下的起子杆 + 红色手柄
  g.moveTo(pad, pad)
    .lineTo(dim * 0.62, dim * 0.62)
    .stroke({ color: color.textSecondary, width: 2.2, cap: 'round' });
  g.moveTo(dim * 0.58, dim * 0.58)
    .lineTo(end, end)
    .stroke({ color: color.dangerLight, width: 3.4, cap: 'round' });
  // 左下到右上的扳手杆 + 开口头
  g.moveTo(pad, end)
    .lineTo(end - 2, pad + 2)
    .stroke({ color: color.textPrimary, width: 2.6, cap: 'round' });
  g.circle(end - 1, pad + 1, dim * 0.18)
    .fill(color.maintenanceBg)
    .stroke({ color: color.textPrimary, width: 2 });
  view.addChild(g);
  return view;
}

/** 将剩余秒数格式化为 MM:SS（例如 29:12）。 */
export function formatCountdownMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/** 创建建造模式与数据视图共用的左上角圆角方框 `<` 返回按钮（44×44 点击区）。 */
export function createTopBarBackButton(label: string, onBack: () => void): ButtonContainer {
  const dim = size.backButton;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 0, dim, dim, radius.m)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const glyph = createText('<', { fill: color.goldLight, fontSize: 20, fontWeight: 'bold' }, false);
  glyph.anchor.set(0.5, 0.5);
  glyph.position.set(dim / 2 - 1, dim / 2);
  visual.addChild(glyph);

  const btn = new ButtonContainer(visual);
  btn.label = label;
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  btn.onPress.connect(() => {
    onBack();
  });
  return btn;
}
