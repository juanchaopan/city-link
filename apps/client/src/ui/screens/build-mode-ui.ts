import type { ClearForestPreview, InterchangeTemplateKind, RoadPlanPreview } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ActiveBuildTool } from '../../game/build-catalog';
import type { ActiveUndoInfo, ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import { createOfflineBadge, resolveTopBarY } from '../components';
import { formatCardMoney, formatCountdown, formatTopMoney, MINUS_SIGN } from '../format';
import type { Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawBulldozerGlyph, drawCatalogItemGlyph } from './build-icons';
import { computeCityDockTopY } from './city-dock';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

const ROW2_PILL_HEIGHT = 28;
const HUD_BADGE_OFFSET_X = 42;
const HUD_PLATE_HEIGHT = 44;
const OPTION_BAR_HEIGHT = 32;
const ACTION_CIRCLE_DIAMETER = 56;
const ACTION_CIRCLE_GAP = 16;
const UNDO_PILL_WIDTH = 132;
const UNDO_PILL_HEIGHT = 46;
const UNDO_PIE_RADIUS = 14;
const BUBBLE_EDGE_PAD = 10;

export interface PriceBubbleModel {
  readonly primaryLine: string;
  readonly detailLine: string | null;
  readonly expropriatedCount: number;
  readonly expropriatedPopulation: number;
  readonly shortfallText: string | null;
  readonly errorText: string | null;
  readonly canConfirm: boolean;
}

export interface BuildModeCallbacks {
  readonly onBack: () => void;
  readonly onPressToolPill: () => void;
  readonly onPressMoney?: () => void;
  readonly onSelectHighwayElevated: (elevated: boolean) => void;
  readonly onSelectInterchangeTemplate: (template: InterchangeTemplateKind) => void;
  readonly onCancelPreview: () => void;
  readonly onConfirmPreview: () => void;
}

export interface BuildModeUiHandle {
  readonly view: Container;
  update(params: {
    readonly snapshot: ReadonlyBuildStateSnapshot;
    readonly moneyFen: number;
    readonly disconnected: boolean;
    readonly previewAnchor: Point2D | null;
  }): void;
  updatePreviewAnchor(anchor: Point2D | null): void;
  destroy(): void;
}

export interface UndoCountdownHandle {
  readonly view: Container;
  update(undo: ActiveUndoInfo | null, bottomOffsetY?: number): void;
  destroy(): void;
}

const ROAD_ERROR_LABELS: Record<string, string> = {
  LEVEL_LOCKED: '城市等级不足',
  SADDLE_TILE: '鞍形地形不可通行',
  SLOPE_TURN_FORBIDDEN: '坡地不可转向',
  BRIDGE_OVER_LAKE_OR_SEA: '湖泊与海洋不可架桥',
  BRIDGE_SPAN_TOO_LONG: '桥梁跨度超过 8 格',
  BRIDGE_TURN_FORBIDDEN: '桥面不可转向',
  BRIDGE_ENDS_NOT_FLAT: '桥头桥尾须同高平地',
  INTERSECTION_NOT_FLAT: '路口须位于平地',
  RAMP_BLOCKED_TERRAIN: '匝道地形受阻',
  INTERCHANGE_BLOCKED_TERRAIN: '立交须位于平整地面',
};

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function resolveRoadPrimaryLine(preview: RoadPlanPreview): string {
  const validRampCost = preview.rampCost;
  const validIcCost = preview.interchangeCost;
  const maintPart =
    preview.dailyMaintenanceDelta > 0
      ? ` · 每天 ${MINUS_SIGN}${formatCardMoney(preview.dailyMaintenanceDelta)}`
      : '';

  if (preview.isDowngradeOnly) return `不退款${maintPart}`;
  if (preview.isUpgradeOnly) {
    return `只写差价 ${formatCardMoney(preview.totalCost)}${maintPart}`;
  }
  if (validRampCost > 0) {
    return `${formatCardMoney(preview.roadCost)} + 匝道 ${formatCardMoney(validRampCost)}`;
  }
  if (validIcCost > 0) {
    return `${formatCardMoney(preview.roadCost)} + 立交 ${formatCardMoney(validIcCost)}`;
  }
  return `${formatCardMoney(preview.totalCost)}${maintPart}`;
}

function resolveRoadDetailLine(preview: RoadPlanPreview): string | null {
  const parts: string[] = [];
  if (preview.rampCost > 0 || preview.interchangeCost > 0) {
    if (preview.dailyMaintenanceDelta > 0) {
      parts.push(`每天 ${MINUS_SIGN}${formatCardMoney(preview.dailyMaintenanceDelta)}`);
    }
  }
  const hasBridge = preview.bridgeSpans.length > 0;
  if (hasBridge) {
    parts.push(`含桥 ${String(preview.bridgeSpans.length)} 处`);
  }
  if (preview.forestCost > 0) {
    parts.push(`清森林 ${formatCardMoney(preview.forestCost)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function formatClearForestBubble(preview: ClearForestPreview): PriceBubbleModel {
  const shortfallText =
    !preview.canAfford && preview.shortfall > 0 ? `差 ${formatCardMoney(preview.shortfall)}` : null;
  const errorText = !preview.valid ? '范围内没有可清除森林' : null;
  return {
    primaryLine: `清森林 ${String(preview.tileCount)} 格 · ${formatCardMoney(preview.totalCost)}`,
    detailLine: preview.durationSec > 0 ? `工期 ${formatCountdown(preview.durationSec)}` : null,
    expropriatedCount: 0,
    expropriatedPopulation: 0,
    shortfallText,
    errorText,
    canConfirm: preview.canConfirm,
  };
}

/** 按当前建造预览生成价格气泡的结构化文案模型（供 UI 渲染与单测共用）。 */
export function formatPriceBubbleModel(
  snapshot: ReadonlyBuildStateSnapshot,
): PriceBubbleModel | null {
  if (snapshot.roadPreview && snapshot.roadPreview.pathTiles.length > 0) {
    const p = snapshot.roadPreview;
    const firstErr = p.errorCodes[0];
    return {
      primaryLine: resolveRoadPrimaryLine(p),
      detailLine: resolveRoadDetailLine(p),
      expropriatedCount: p.expropriatedBuildingCount,
      expropriatedPopulation: p.expropriatedPopulation,
      shortfallText: !p.canAfford && p.shortfall > 0 ? `差 ${formatCardMoney(p.shortfall)}` : null,
      errorText: !p.valid && firstErr ? (ROAD_ERROR_LABELS[firstErr] ?? '当前路线不可建造') : null,
      canConfirm: p.canConfirm,
    };
  }
  if (snapshot.clearForestPreview && snapshot.clearForestRect) {
    return formatClearForestBubble(snapshot.clearForestPreview);
  }
  return null;
}

/** 计算建造/托盘模式下顶部资金格位置（与 B1 主界面第二行资金格同位）。 */
export function computeBuildMoneyPosition(metrics: UiLayoutMetrics): {
  readonly x: number;
  readonly y: number;
  readonly bottomY: number;
} {
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;
  const x = leftX + HUD_BADGE_OFFSET_X;
  const y = Math.max(
    topY + 2 + HUD_PLATE_HEIGHT + 6,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
  return { x, y, bottomY: y + ROW2_PILL_HEIGHT };
}

function buildStandaloneMoneyVisual(moneyFen: number): {
  readonly visual: Container;
  readonly width: number;
} {
  const visual = new Container();
  const textColor = moneyFen < 0 ? color.grayLight : color.textPrimary;
  const text = createText(
    formatTopMoney(moneyFen),
    { fill: textColor, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.max(92, ROW2_PILL_HEIGHT + Math.ceil(text.width) + 28);
  const r = ROW2_PILL_HEIGHT / 2;
  const plusX = pillW - 20;

  visual.addChild(
    new Graphics()
      .roundRect(10, 0, pillW - 10, ROW2_PILL_HEIGHT, r)
      .fill({ color: color.navy, alpha: 0.92 })
      .stroke({ color: color.gold, width: 1.5 })
      .circle(r, r, r)
      .fill(color.gold)
      .stroke({ color: color.goldDark, width: 1.8 })
      .circle(r, r, r - 4)
      .stroke({ color: color.goldBright, width: 1.2 })
      .circle(plusX + 9, r, 9)
      .fill(color.gold)
      .stroke({ color: color.brown, width: 1.4 }),
  );
  const yuan = createText(
    '¥',
    { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  yuan.anchor.set(0.5, 0.5);
  yuan.position.set(r, r);
  text.position.set(ROW2_PILL_HEIGHT + 4, Math.round((ROW2_PILL_HEIGHT - text.height) / 2));
  const plusGlyph = createText(
    '+',
    { fill: color.brown, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  plusGlyph.anchor.set(0.5, 0.5);
  plusGlyph.position.set(plusX + 9, r - 0.5);
  visual.addChild(yuan, text, plusGlyph);
  return { visual, width: pillW };
}

/** 创建独立资金格（D1 托盘打开与建造模式共用；断网时在右侧附断线图标）。 */
export function createStandaloneMoneyPill(params: {
  readonly metrics: UiLayoutMetrics;
  readonly moneyFen: number;
  readonly disconnected: boolean;
  readonly onPress?: () => void;
}): { readonly view: Container; readonly bottomY: number } {
  const pos = computeBuildMoneyPosition(params.metrics);
  const root = new Container();
  root.label = 'build-top-money-root';
  root.position.set(pos.x, pos.y);

  const { visual, width: pillW } = buildStandaloneMoneyVisual(params.moneyFen);
  const btn = new ButtonContainer(visual);
  btn.label = 'build-money-pill';
  btn.hitArea = new Rectangle(0, -8, pillW, size.minTouch);
  stopDown(btn);
  if (params.onPress) {
    const onPress = params.onPress;
    btn.onPress.connect(() => {
      onPress();
    });
  }
  root.addChild(btn);

  if (params.disconnected) {
    const offline = createOfflineBadge(20);
    offline.label = 'build-money-offline-badge';
    offline.position.set(pillW + 6, 4);
    root.addChild(offline);
  }
  return { view: root, bottomY: pos.bottomY };
}

function createBuildBackButton(onBack: () => void): ButtonContainer {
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
  btn.label = 'build-mode-back';
  btn.hitArea = new Rectangle(0, 0, dim, dim);
  stopDown(btn);
  btn.onPress.connect(() => {
    onBack();
  });
  return btn;
}

function createToolNamePill(
  tool: ActiveBuildTool,
  label: string,
  onPress: () => void,
): ButtonContainer {
  const visual = new Container();
  const text = createText(
    `${label} ▾`,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(114, Math.ceil(text.width) + 52);

  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  if (tool === 'demolish') {
    drawBulldozerGlyph(g, 24, pillH / 2);
  } else {
    drawCatalogItemGlyph(g, tool, tool === 'clear_forest' ? 'parks' : 'roads', 24, pillH / 2);
  }
  visual.addChild(g);

  text.anchor.set(0, 0.5);
  text.position.set(42, pillH / 2);
  visual.addChild(text);

  const btn = new ButtonContainer(visual);
  btn.label = 'build-mode-tool-pill';
  btn.hitArea = new Rectangle(0, -3, pillW, size.minTouch);
  stopDown(btn);
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function createSegmentedToggleStrip<T extends string>(params: {
  readonly labelPrefix: string;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly selected: T;
  readonly onSelect: (id: T) => void;
}): Container {
  const strip = new Container();
  strip.label = `build-option-strip-${params.labelPrefix}`;
  const itemW = 64;
  const pad = 4;
  const totalW = pad * 2 + itemW * params.options.length;

  strip.addChild(
    new Graphics()
      .roundRect(0, 0, totalW, OPTION_BAR_HEIGHT, OPTION_BAR_HEIGHT / 2)
      .fill({ color: color.navyDark, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.8 }),
  );

  params.options.forEach((opt, idx) => {
    const active = opt.id === params.selected;
    const itemVisual = new Container();
    if (active) {
      itemVisual.addChild(
        new Graphics()
          .roundRect(0, 0, itemW, OPTION_BAR_HEIGHT - 6, (OPTION_BAR_HEIGHT - 6) / 2)
          .fill(color.gold),
      );
    }
    const text = createText(
      opt.label,
      {
        fill: active ? color.brown : color.textSecondary,
        fontSize: fontSize.caption,
        fontWeight: 'bold',
      },
      false,
    );
    text.anchor.set(0.5, 0.5);
    text.position.set(itemW / 2, (OPTION_BAR_HEIGHT - 6) / 2);
    itemVisual.addChild(text);

    const btn = new ButtonContainer(itemVisual);
    btn.label = `build-option-${params.labelPrefix}-${opt.id}`;
    btn.position.set(pad + idx * itemW, 3);
    btn.hitArea = new Rectangle(0, -6, itemW, size.minTouch);
    stopDown(btn);
    btn.onPress.connect(() => {
      params.onSelect(opt.id);
    });
    strip.addChild(btn);
  });

  return strip;
}

function createCircleConfirmButton(params: {
  readonly label: string;
  readonly kind: 'cancel' | 'confirm';
  readonly disabled: boolean;
  readonly onPress: () => void;
}): ButtonContainer {
  const r = ACTION_CIRCLE_DIAMETER / 2;
  const visual = new Container();
  const isCancel = params.kind === 'cancel';
  const fill = params.disabled ? color.gray : isCancel ? color.danger : color.green;
  const light = params.disabled ? color.grayLight : isCancel ? color.dangerLight : color.greenLight;
  const border = params.disabled ? color.grayBorder : color.gold;

  const g = new Graphics()
    .circle(r, r + 3, r)
    .fill({ color: color.scrim, alpha: 0.34 })
    .circle(r, r, r)
    .fill(fill)
    .stroke({ color: border, width: 2.5 })
    .ellipse(r, r - 11, r * 0.6, r * 0.28)
    .fill({ color: light, alpha: params.disabled ? 0.2 : 0.36 });

  if (isCancel) {
    g.moveTo(r - 10, r - 10)
      .lineTo(r + 10, r + 10)
      .moveTo(r + 10, r - 10)
      .lineTo(r - 10, r + 10)
      .stroke({ color: color.textPrimary, width: 4, cap: 'round' });
  } else {
    g.moveTo(r - 11, r + 1)
      .lineTo(r - 2, r + 10)
      .lineTo(r + 12, r - 9)
      .stroke({ color: color.textPrimary, width: 4, cap: 'round', join: 'round' });
  }
  visual.addChild(g);
  if (params.disabled) visual.alpha = 0.78;

  const btn = new ButtonContainer(visual);
  btn.label = params.label;
  btn.enabled = !params.disabled;
  btn.hitArea = new Rectangle(0, 0, ACTION_CIRCLE_DIAMETER, ACTION_CIRCLE_DIAMETER);
  stopDown(btn);
  btn.onPress.connect(() => {
    params.onPress();
  });
  return btn;
}

function buildPriceBubbleView(model: PriceBubbleModel): {
  readonly view: Container;
  readonly width: number;
  readonly height: number;
} {
  const view = new Container();
  view.label = 'build-price-bubble';
  const content = new Container();
  let cursorY = 8;
  let maxTextW = 0;

  const pushLine = (str: string, fillColor: number, fSize: number) => {
    const t = createText(str, { fill: fillColor, fontSize: fSize, fontWeight: 'bold' }, false);
    t.position.set(12, cursorY);
    content.addChild(t);
    maxTextW = Math.max(maxTextW, Math.ceil(t.width));
    cursorY += Math.ceil(t.height) + 4;
  };

  pushLine(model.primaryLine, color.goldBright, fontSize.body);
  if (model.detailLine) pushLine(model.detailLine, color.textSecondary, fontSize.xs);
  if (model.expropriatedCount > 0) {
    pushLine(
      `🏠 ×${String(model.expropriatedCount)}  👥 ${String(model.expropriatedPopulation)}`,
      color.dangerLight,
      fontSize.xs,
    );
  }
  if (model.shortfallText) pushLine(model.shortfallText, color.dangerLight, fontSize.caption);
  if (model.errorText) pushLine(model.errorText, color.dangerLight, fontSize.xs);

  const width = Math.max(136, maxTextW + 24);
  const height = cursorY + 4;
  view.addChild(
    new Graphics()
      .roundRect(0, 2, width, height, radius.m)
      .fill({ color: color.scrim, alpha: 0.3 })
      .roundRect(0, 0, width, height, radius.m)
      .fill({ color: color.navyDark, alpha: 0.95 })
      .stroke({ color: model.canConfirm ? color.gold : color.danger, width: 1.8 }),
    content,
  );
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, height);
  stopDown(view);
  return { view, width, height };
}

function placePriceBubble(
  bubble: { readonly view: Container; readonly width: number; readonly height: number },
  anchor: Point2D,
  metrics: UiLayoutMetrics,
  safeTopY: number,
): void {
  const maxX = Math.max(BUBBLE_EDGE_PAD, metrics.width - bubble.width - BUBBLE_EDGE_PAD);
  const x = Math.max(BUBBLE_EDGE_PAD, Math.min(maxX, Math.round(anchor.x - bubble.width / 2)));
  const actionBottomReserve = metrics.bottom + ACTION_CIRCLE_DIAMETER + 36;
  const maxY = Math.max(safeTopY, metrics.height - actionBottomReserve - bubble.height);
  const aboveY = Math.round(anchor.y - bubble.height - 26);
  const y = aboveY >= safeTopY ? Math.min(aboveY, maxY) : Math.min(Math.round(anchor.y + 24), maxY);
  bubble.view.position.set(x, Math.max(safeTopY, y));
}

function mountToolOptionStrips(params: {
  readonly layer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly snapshot: ReadonlyBuildStateSnapshot;
  readonly leftX: number;
  readonly startY: number;
  readonly callbacks: BuildModeCallbacks;
}): number {
  const { layer, metrics, snapshot, leftX, startY, callbacks } = params;
  let bottomY = startY;
  let optionX = leftX;
  const hasHighway = snapshot.activeTool === 'highway';
  if (hasHighway) {
    const elevStrip = createSegmentedToggleStrip<'ground' | 'elevated'>({
      labelPrefix: 'highway-elev',
      options: [
        { id: 'ground', label: '地面' },
        { id: 'elevated', label: '高架' },
      ],
      selected: snapshot.highwayElevated ? 'elevated' : 'ground',
      onSelect: (id) => {
        callbacks.onSelectHighwayElevated(id === 'elevated');
      },
    });
    elevStrip.position.set(optionX, startY);
    layer.addChild(elevStrip);
    optionX += Math.ceil(elevStrip.width) + space.s;
    bottomY += OPTION_BAR_HEIGHT + space.s;
  }

  if ((snapshot.roadPreview?.interchanges.length ?? 0) > 0) {
    const icStrip = createSegmentedToggleStrip<InterchangeTemplateKind>({
      labelPrefix: 'interchange',
      options: [
        { id: 'trumpet', label: '喇叭' },
        { id: 'cloverleaf', label: '苜蓿叶' },
      ],
      selected: snapshot.interchangeTemplate,
      onSelect: callbacks.onSelectInterchangeTemplate,
    });
    const sameRow = hasHighway && optionX + Math.ceil(icStrip.width) <= metrics.width - space.s;
    icStrip.position.set(sameRow ? optionX : leftX, sameRow ? startY : bottomY);
    layer.addChild(icStrip);
    if (!sameRow) bottomY += OPTION_BAR_HEIGHT + space.s;
  }
  return bottomY;
}

function rebuildHeaderLayer(params: {
  readonly layer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly snapshot: ReadonlyBuildStateSnapshot;
  readonly moneyFen: number;
  readonly disconnected: boolean;
  readonly callbacks: BuildModeCallbacks;
}): number {
  const { layer, metrics, snapshot, callbacks } = params;
  for (const child of layer.removeChildren()) child.destroy({ children: true });
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;

  const backBtn = createBuildBackButton(callbacks.onBack);
  backBtn.position.set(leftX, topY);
  layer.addChild(backBtn);

  if (snapshot.activeTool && snapshot.activeToolName) {
    const toolPill = createToolNamePill(
      snapshot.activeTool,
      snapshot.activeToolName,
      callbacks.onPressToolPill,
    );
    toolPill.position.set(
      leftX + size.backButton + space.s,
      topY + Math.round((size.backButton - size.topBarHeight) / 2),
    );
    layer.addChild(toolPill);
  }

  const money = createStandaloneMoneyPill({
    metrics,
    moneyFen: params.moneyFen,
    disconnected: params.disconnected,
    onPress: callbacks.onPressMoney,
  });
  layer.addChild(money.view);

  return mountToolOptionStrips({
    layer,
    metrics,
    snapshot,
    leftX,
    startY: money.bottomY + space.s,
    callbacks,
  });
}

function mountPreviewConfirmActions(
  layer: Container,
  metrics: UiLayoutMetrics,
  canConfirm: boolean,
  callbacks: BuildModeCallbacks,
): void {
  const actionY = metrics.height - metrics.bottom - ACTION_CIRCLE_DIAMETER - space.l;
  const totalBtnW = ACTION_CIRCLE_DIAMETER * 2 + ACTION_CIRCLE_GAP;
  const startX = Math.round(metrics.width * 0.56 - totalBtnW / 2);
  const cancelBtn = createCircleConfirmButton({
    label: 'build-preview-cancel',
    kind: 'cancel',
    disabled: false,
    onPress: callbacks.onCancelPreview,
  });
  cancelBtn.position.set(startX, actionY);
  const confirmBtn = createCircleConfirmButton({
    label: 'build-preview-confirm',
    kind: 'confirm',
    disabled: !canConfirm,
    onPress: callbacks.onConfirmPreview,
  });
  confirmBtn.position.set(startX + ACTION_CIRCLE_DIAMETER + ACTION_CIRCLE_GAP, actionY);
  layer.addChild(cancelBtn, confirmBtn);
}

/** 创建建造模式 UI（顶栏返回/工具名/资金/按需高速高架与立交选项条、价格气泡与底部 ✕/✓）。 */
export function createBuildModeUi(
  metrics: UiLayoutMetrics,
  callbacks: BuildModeCallbacks,
): BuildModeUiHandle {
  const view = new Container();
  view.label = 'build-mode-ui-root';
  const headerLayer = new Container();
  const previewLayer = new Container();
  view.addChild(headerLayer, previewLayer);

  let currentBubble: {
    readonly view: Container;
    readonly width: number;
    readonly height: number;
  } | null = null;
  let headerBottomY = 120;

  return {
    view,
    update(params) {
      headerBottomY = rebuildHeaderLayer({
        layer: headerLayer,
        metrics,
        snapshot: params.snapshot,
        moneyFen: params.moneyFen,
        disconnected: params.disconnected,
        callbacks,
      });
      for (const child of previewLayer.removeChildren()) child.destroy({ children: true });
      currentBubble = null;

      const model = formatPriceBubbleModel(params.snapshot);
      if (!model) return;
      const bubble = buildPriceBubbleView(model);
      currentBubble = bubble;
      const anchor = params.previewAnchor ?? { x: metrics.width / 2, y: metrics.height * 0.56 };
      placePriceBubble(bubble, anchor, metrics, headerBottomY + 4);
      previewLayer.addChild(bubble.view);
      mountPreviewConfirmActions(previewLayer, metrics, model.canConfirm, callbacks);
    },
    updatePreviewAnchor(anchor) {
      if (!currentBubble || !anchor) return;
      placePriceBubble(currentBubble, anchor, metrics, headerBottomY + 4);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}

function drawUndoCountdownPie(g: Graphics, cx: number, cy: number, ratio: number): void {
  g.clear();
  g.circle(cx, cy, UNDO_PIE_RADIUS)
    .fill(color.navyDark)
    .stroke({ color: color.navyBorder, width: 1.5 });
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped <= 0) return;
  const start = -Math.PI / 2;
  const end = start + Math.PI * 2 * clamped;
  g.moveTo(cx, cy)
    .arc(cx, cy, UNDO_PIE_RADIUS - 2, start, end)
    .lineTo(cx, cy)
    .fill(color.gold);
}

function buildUndoPillVisual(): {
  readonly visual: Container;
  readonly pie: Graphics;
  readonly secText: ReturnType<typeof createText>;
} {
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 2, UNDO_PILL_WIDTH, UNDO_PILL_HEIGHT, UNDO_PILL_HEIGHT / 2)
      .fill({ color: color.scrim, alpha: 0.34 })
      .roundRect(0, 0, UNDO_PILL_WIDTH, UNDO_PILL_HEIGHT, UNDO_PILL_HEIGHT / 2)
      .fill({ color: color.navy, alpha: 0.96 })
      .stroke({ color: color.gold, width: 2.2 }),
  );
  const pie = new Graphics();
  const pieCy = UNDO_PILL_HEIGHT / 2;
  const secText = createText(
    '10',
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  secText.label = 'build-undo-seconds-text';
  secText.anchor.set(0.5, 0.5);
  secText.position.set(26, pieCy);
  const labelText = createText(
    '撤销',
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  labelText.anchor.set(0, 0.5);
  labelText.position.set(54, pieCy);
  visual.addChild(pie, secText, labelText);
  return { visual, pie, secText };
}

/** 创建 D7 底部 10 秒撤销倒数胶囊按钮（退出建造模式后在倒数结束前仍保持显示）。 */
export function createUndoCountdownButton(
  metrics: UiLayoutMetrics,
  onUndo: () => void,
): UndoCountdownHandle {
  const view = new Container();
  view.label = 'build-undo-countdown-root';
  view.visible = false;

  const { visual, pie, secText } = buildUndoPillVisual();
  const btn = new ButtonContainer(visual);
  btn.label = 'build-undo-button';
  btn.hitArea = new Rectangle(0, 0, UNDO_PILL_WIDTH, Math.max(size.minTouch, UNDO_PILL_HEIGHT));
  stopDown(btn);
  btn.onPress.connect(() => {
    onUndo();
  });
  view.addChild(btn);

  const centerX = Math.round((metrics.width - UNDO_PILL_WIDTH) / 2);
  btn.position.set(centerX, computeCityDockTopY(metrics) - UNDO_PILL_HEIGHT - space.m);

  return {
    view,
    update(undo, bottomOffsetY) {
      if (!undo || undo.remainingMs <= 0) {
        view.visible = false;
        return;
      }
      view.visible = true;
      drawUndoCountdownPie(
        pie,
        26,
        UNDO_PILL_HEIGHT / 2,
        undo.remainingMs / Math.max(1, undo.totalWindowMs),
      );
      secText.text = String(Math.max(1, Math.ceil(undo.remainingMs / 1_000)));
      const y =
        bottomOffsetY !== undefined
          ? Math.round(bottomOffsetY)
          : metrics.height - metrics.bottom - UNDO_PILL_HEIGHT - space.l;
      btn.position.set(centerX, y);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
