import type { DensityTier } from '@city-link/protocol';
import { getTransitLineColorIndex, type InterchangeTemplateKind } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import {
  type ActiveBuildTool,
  type BuildCategoryId,
  isFacilityBrushTool,
  isFacilityPlaceTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
} from '../../game/build-catalog';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import { formatTransitLineName } from '../../game/transport-view';
import { transitLineColorOf } from '../../render/transit-draw';
import { createOfflineBadge, createTopBarBackButton, resolveTopBarY } from '../components';
import type { Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { drawBulldozerGlyph, drawCatalogItemGlyph } from './build-icons';
import {
  createDemandBarsCard,
  createZoneDensityCapRow,
  type DemandBarsCardHandle,
} from './build-zone-widgets';
import { createMoneyPill, type MoneyPillHandle } from './city-hud';
import { createDataViewLegend } from './data-view-legend';
import { formatPriceBubbleModel, type PriceBubbleModel } from './price-bubble-model';
import { resolveLegendTarget } from './service-views';
import { drawLineColorDot } from './transport-icons';
import type { UiLayoutMetrics } from './types';

export { formatPriceBubbleModel } from './price-bubble-model';
export { createUndoCountdownButton, type UndoCountdownHandle } from './undo-countdown';

const { color, fontSize, radius, size, space } = tokens;

const ROW2_PILL_HEIGHT = 28;
const HUD_BADGE_OFFSET_X = 42;
const HUD_PLATE_HEIGHT = 44;
const OPTION_BAR_HEIGHT = 32;
const ACTION_CIRCLE_DIAMETER = 56;
const ACTION_CIRCLE_GAP = 16;
const BUBBLE_EDGE_PAD = 10;

export interface BuildModeCallbacks {
  readonly onBack: () => void;
  readonly onPressToolPill: () => void;
  readonly onPressMoney?: () => void;
  readonly onSelectHighwayElevated: (elevated: boolean) => void;
  readonly onSelectInterchangeTemplate: (template: InterchangeTemplateKind) => void;
  readonly onSelectZoneDensity?: (density: DensityTier) => void;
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
    readonly level?: number;
    readonly demandBars?: readonly [number, number, number, number];
  }): void;
  updatePreviewAnchor(anchor: Point2D | null): void;
  destroy(): void;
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

interface HeaderBuildResult {
  readonly bottomY: number;
  readonly moneyPill: MoneyPillHandle;
  readonly offlineBadge: Container | null;
  readonly moneyX: number;
  readonly demandCard: DemandBarsCardHandle | null;
}

function mountBuildModeMoneyRow(params: {
  readonly layer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly moneyFen: number;
  readonly disconnected: boolean;
  readonly onPress?: () => void;
}): HeaderBuildResult {
  const pos = computeBuildMoneyPosition(params.metrics);
  const moneyPill = createMoneyPill(params.moneyFen, false, params.onPress);
  moneyPill.view.label = 'build-money-pill';
  moneyPill.view.position.set(pos.x, pos.y);
  params.layer.addChild(moneyPill.view);

  let offlineBadge: Container | null = null;
  if (params.disconnected) {
    offlineBadge = createOfflineBadge(20);
    offlineBadge.label = 'build-money-offline-badge';
    offlineBadge.position.set(pos.x + moneyPill.getWidth() + 6, pos.y + 4);
    params.layer.addChild(offlineBadge);
  }
  return { bottomY: pos.bottomY, moneyPill, offlineBadge, moneyX: pos.x, demandCard: null };
}

function resolveToolIconCategory(tool: ActiveBuildTool): BuildCategoryId {
  if (isZoneBuildTool(tool)) return 'zones';
  if (isFacilityBrushTool(tool) || tool === 'clear_forest') return 'parks';
  if (isFacilityPlaceTool(tool)) {
    const spec = resolveFacilityPlaceToolSpec(tool);
    if (spec?.kind === 'public_service') return 'services';
    if (spec?.kind === 'utility_plant') return 'utilities';
    return 'rewards';
  }
  return 'roads';
}

/** 工具名胶囊的内容；画线路时写线路名，前面是这条线的颜色。 */
interface ToolPillFace {
  readonly tool: ActiveBuildTool;
  readonly text: string;
  readonly lineColor: number | null;
}

function resolveToolPillFace(snapshot: ReadonlyBuildStateSnapshot): ToolPillFace | null {
  const { activeTool, activeToolName } = snapshot;
  if (!activeTool || !activeToolName) return null;
  const line = snapshot.busPreview ?? snapshot.metroPreview;
  if (!line) return { tool: activeTool, text: activeToolName, lineColor: null };
  const { mode, number } = line;
  const colorIndex = getTransitLineColorIndex(number);
  return {
    tool: activeTool,
    text: formatTransitLineName(line),
    lineColor: transitLineColorOf({ mode, colorIndex }),
  };
}

function drawToolPillIcon(g: Graphics, { tool, lineColor }: ToolPillFace, cy: number): void {
  if (lineColor !== null) drawLineColorDot(g, 24, cy, lineColor);
  else if (tool === 'demolish') drawBulldozerGlyph(g, 24, cy);
  else drawCatalogItemGlyph(g, tool, resolveToolIconCategory(tool), 24, cy);
}

function createToolNamePill(face: ToolPillFace, onPress: () => void): ButtonContainer {
  const visual = new Container();
  const text = createText(
    `${face.text} ▾`,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(114, Math.ceil(text.width) + 52);

  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  drawToolPillIcon(g, face, pillH / 2);
  text.anchor.set(0, 0.5);
  text.position.set(42, pillH / 2);
  visual.addChild(g, text);

  const btn = new ButtonContainer(visual);
  btn.label = 'build-mode-tool-pill';
  btn.hitArea = new Rectangle(0, -3, pillW, size.minTouch);
  stopPointerDown(btn);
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
    stopPointerDown(btn);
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
  stopPointerDown(btn);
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
  stopPointerDown(view);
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

function mountHighwayOptionStrips(params: {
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

function mountToolOptionStrips(params: {
  readonly layer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly snapshot: ReadonlyBuildStateSnapshot;
  readonly level: number;
  readonly leftX: number;
  readonly startY: number;
  readonly callbacks: BuildModeCallbacks;
}): number {
  let bottomY = mountHighwayOptionStrips(params);
  const { snapshot, layer, level, leftX, callbacks } = params;
  if (!isZoneBuildTool(snapshot.activeTool) || snapshot.activeTool === 'zone_agriculture') {
    return bottomY;
  }
  const zone = toolToBrushZoneType(snapshot.activeTool);
  if (zone === 'agricultural') return bottomY;
  const densityRow = createZoneDensityCapRow({
    zone,
    selected: snapshot.zoneDensityCap,
    level,
    onSelect: (tier) => {
      callbacks.onSelectZoneDensity?.(tier);
    },
  });
  densityRow.view.position.set(leftX, bottomY);
  layer.addChild(densityRow.view);
  bottomY += densityRow.height + space.s;
  return bottomY;
}

function buildHeaderStructureKey(
  snapshot: ReadonlyBuildStateSnapshot,
  disconnected: boolean,
  level: number,
): string {
  const hasInterchanges = (snapshot.roadPreview?.interchanges.length ?? 0) > 0;
  const densityKey = isZoneBuildTool(snapshot.activeTool)
    ? `${snapshot.zoneDensityCap}:${String(level)}`
    : '';
  return [
    snapshot.activeTool,
    resolveToolPillFace(snapshot)?.text,
    snapshot.highwayElevated,
    hasInterchanges,
    snapshot.interchangeTemplate,
    densityKey,
    disconnected,
  ].join(':');
}

function rebuildHeaderLayer(params: {
  readonly layer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly snapshot: ReadonlyBuildStateSnapshot;
  readonly moneyFen: number;
  readonly level: number;
  readonly demandBars: readonly [number, number, number, number];
  readonly disconnected: boolean;
  readonly callbacks: BuildModeCallbacks;
}): HeaderBuildResult {
  const { layer, metrics, snapshot, callbacks } = params;
  for (const child of layer.removeChildren()) child.destroy({ children: true });
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;

  const backBtn = createTopBarBackButton('build-mode-back', callbacks.onBack);
  backBtn.position.set(leftX, topY);
  layer.addChild(backBtn);

  const pillFace = resolveToolPillFace(snapshot);
  if (pillFace) {
    const toolPill = createToolNamePill(pillFace, callbacks.onPressToolPill);
    toolPill.position.set(
      leftX + size.backButton + space.s,
      topY + Math.round((size.backButton - size.topBarHeight) / 2),
    );
    layer.addChild(toolPill);
  }

  const moneyRow = mountBuildModeMoneyRow({
    layer,
    metrics,
    moneyFen: params.moneyFen,
    disconnected: params.disconnected,
    onPress: callbacks.onPressMoney,
  });

  const optionBottomY = mountToolOptionStrips({
    layer,
    metrics,
    snapshot,
    level: params.level,
    leftX,
    startY: moneyRow.bottomY + space.s,
    callbacks,
  });

  let demandCard: DemandBarsCardHandle | null = null;
  let bottomY = optionBottomY;
  if (isZoneBuildTool(snapshot.activeTool)) {
    demandCard = createDemandBarsCard(params.demandBars);
    const demandY = moneyRow.bottomY + space.s;
    demandCard.view.position.set(metrics.width - demandCard.width - space.m, demandY);
    layer.addChild(demandCard.view);
    bottomY = Math.max(bottomY, demandY + demandCard.height + space.s);
  }
  return { ...moneyRow, demandCard, bottomY };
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

interface BuildModeUiState {
  currentBubble: {
    readonly view: Container;
    readonly width: number;
    readonly height: number;
  } | null;
  headerState: HeaderBuildResult | null;
  lastHeaderKey: string;
  headerBottomY: number;
}

function syncBuildHeader(
  st: BuildModeUiState,
  headerLayer: Container,
  metrics: UiLayoutMetrics,
  callbacks: BuildModeCallbacks,
  params: Parameters<BuildModeUiHandle['update']>[0],
): void {
  const level = params.level ?? 1;
  const demandBars: readonly [number, number, number, number] = params.demandBars ?? [0, 0, 0, 0];
  const nextKey = buildHeaderStructureKey(params.snapshot, params.disconnected, level);
  if (nextKey !== st.lastHeaderKey || !st.headerState) {
    st.lastHeaderKey = nextKey;
    st.headerState = rebuildHeaderLayer({
      layer: headerLayer,
      metrics,
      snapshot: params.snapshot,
      moneyFen: params.moneyFen,
      level,
      demandBars,
      disconnected: params.disconnected,
      callbacks,
    });
    st.headerBottomY = st.headerState.bottomY;
    return;
  }
  st.headerState.moneyPill.update(params.moneyFen);
  st.headerState.demandCard?.update(demandBars);
  if (st.headerState.offlineBadge) {
    st.headerState.offlineBadge.x = st.headerState.moneyX + st.headerState.moneyPill.getWidth() + 6;
  }
}

/** 选了公共服务等工具会自动打开对应的视图，图例跟着一起出现。 */
function mountBuildAutoViewLegend(
  layer: Container,
  metrics: UiLayoutMetrics,
  snapshot: ReadonlyBuildStateSnapshot,
): void {
  const { mode, serviceSubMode } = snapshot.activeDataView;
  if (mode === 'none' || mode === 'population') return;
  const legend = createDataViewLegend(resolveLegendTarget(mode, serviceSubMode, 'all'), metrics);
  if (legend) layer.addChild(legend);
}

/** 创建建造模式 UI（顶栏返回/工具名/资金/按需选项条与右侧需求条、价格气泡与底部 ✕/✓）。 */
export function createBuildModeUi(
  metrics: UiLayoutMetrics,
  callbacks: BuildModeCallbacks,
): BuildModeUiHandle {
  const view = new Container();
  view.label = 'build-mode-ui-root';
  const headerLayer = new Container();
  const previewLayer = new Container();
  view.addChild(headerLayer, previewLayer);

  const st: BuildModeUiState = {
    currentBubble: null,
    headerState: null,
    lastHeaderKey: '',
    headerBottomY: 120,
  };

  return {
    view,
    update(params) {
      syncBuildHeader(st, headerLayer, metrics, callbacks, params);
      for (const child of previewLayer.removeChildren()) child.destroy({ children: true });
      st.currentBubble = null;
      mountBuildAutoViewLegend(previewLayer, metrics, params.snapshot);

      const model = formatPriceBubbleModel(params.snapshot);
      if (!model) return;
      const bubble = buildPriceBubbleView(model);
      st.currentBubble = bubble;
      const anchor = params.previewAnchor ?? { x: metrics.width / 2, y: metrics.height * 0.56 };
      placePriceBubble(bubble, anchor, metrics, st.headerBottomY + 4);
      previewLayer.addChild(bubble.view);
      mountPreviewConfirmActions(previewLayer, metrics, model.canConfirm, callbacks);
    },
    updatePreviewAnchor(anchor) {
      if (!st.currentBubble || !anchor) return;
      placePriceBubble(st.currentBubble, anchor, metrics, st.headerBottomY + 4);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
