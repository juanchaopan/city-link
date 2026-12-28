/** C1 / C1a / C1b 钱的小卡：每小时净收入、24 游戏小时曲线、收支分段条、税率三档拨钮与看视频领钱入口。 */

import type { PolicyTier, TaxRateByClass } from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type {
  EconomyBarSegment,
  EconomyHistoryPoint,
  EconomyOverlayCategory,
  EconomyViewModel,
  ExpenseSegmentKey,
  IncomeSegmentKey,
  TaxTierScope,
} from '../../game/economy-controller';
import { createActionButton, createOfflineBadge } from '../components';
import { formatCardMoney, formatCountdown, MINUS_SIGN } from '../format';
import { BUBBLE_EDGE_MARGIN, createMiniCardOverlay, type MiniCardOverlayHandle } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import { type AdTouchpointSnapshot, resolveEconomyMoneyButtonSpec } from './ad-touchpoint-ui';
import { stopPointerDown } from './bubble-parts';
import { drawEconomyCategoryIcon, drawHourglassIcon, drawTaxClassIcon } from './economy-icons';

const { color, fontSize, radius, size, space } = tokens;

const HEADER_HEIGHT = 36;
const CHART_HEIGHT = 64;
const BAR_HEIGHT = 24;
const PILL_HEIGHT = 24;
const TAX_ROW_HEIGHT = 30;
const TAX_ROW_GAP = 6;
const VIDEO_BTN_HEIGHT = 44;

const SEGMENT_COLORS: Readonly<Record<IncomeSegmentKey | ExpenseSegmentKey, number>> = {
  residentialTax: color.zoneResidential,
  commercialTax: color.zoneCommercial,
  industrialTax: color.zoneIndustrial,
  agriculturalTax: color.zoneAgriculture,
  toll: color.economyTollCyan,
  roads: color.roadAsphalt,
  rail: color.economyRailIndigo,
  transit: color.cyan,
  utilities: color.utilityWater,
  publicServices: color.mallCoveredTeal,
  wasteAndPark: color.wasteGreen,
  rewardBuildings: color.populationPurple,
  other: color.gray,
};

const TAX_TIERS: readonly {
  readonly id: PolicyTier;
  readonly label: string;
  readonly fill: number;
}[] = [
  { id: 'low', label: '低', fill: color.taxLowFill },
  { id: 'normal', label: '正常', fill: color.taxNormalFill },
  { id: 'high', label: '高', fill: color.taxHighFill },
];

const TAX_CLASS_ORDER: readonly (keyof TaxRateByClass)[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

export interface EconomyCardOptions {
  readonly viewModel: EconomyViewModel;
  readonly cityLevel: number;
  readonly isOnline: boolean;
  readonly videoTouchpoint?: AdTouchpointSnapshot | null;
  readonly anchorY: number;
  readonly viewportWidth: number;
  readonly instant?: boolean;
  readonly onOpenOverlay: (category: EconomyOverlayCategory) => void;
  readonly onSetTaxTier: (scope: TaxTierScope, tier: PolicyTier) => void;
  readonly onPressWatchVideo: () => void;
}

function formatHourlyHeaderTitle(hourlyNet: number): string {
  if (hourlyNet < 0) {
    return `每小时 ${MINUS_SIGN}${formatCardMoney(Math.abs(hourlyNet))} ▼`;
  }
  return `每小时 +${formatCardMoney(hourlyNet)}`;
}

function resolveSegmentTarget(
  seg: EconomyBarSegment<IncomeSegmentKey | ExpenseSegmentKey>,
): EconomyOverlayCategory {
  if (seg.key !== 'other') return seg.key;
  return seg.mergedKeys?.[0] ?? 'toll';
}

function computeChartRange(
  history: readonly EconomyHistoryPoint[],
  redline: number,
  showRedline: boolean,
): { readonly minVal: number; readonly maxVal: number } {
  let minVal = 0;
  let maxVal = 0;
  for (const pt of history) {
    if (pt.endMoney < minVal) minVal = pt.endMoney;
    if (pt.endMoney > maxVal) maxVal = pt.endMoney;
  }
  if (showRedline) minVal = Math.min(minVal, redline * 1.15);
  if (maxVal === minVal) maxVal = minVal + 10_000;
  return { minVal, maxVal };
}

function drawDashedHorizontalLine(
  g: Graphics,
  x0: number,
  x1: number,
  y: number,
  strokeColor: number,
): void {
  const dash = 6;
  const gap = 4;
  for (let x = x0; x < x1; x += dash + gap) {
    g.moveTo(x, y)
      .lineTo(Math.min(x1, x + dash), y)
      .stroke({ color: strokeColor, width: 1.8 });
  }
}

function drawChartPolyline(
  g: Graphics,
  pts: readonly EconomyHistoryPoint[],
  geom: { readonly padX: number; readonly stepX: number; readonly zeroY: number },
  toY: (val: number) => number,
): void {
  if (pts.length === 1 && pts[0]) {
    g.circle(geom.padX + 8, toY(pts[0].endMoney), 3).fill(color.economyChartLine);
    return;
  }
  if (pts.length <= 1) return;
  const polyPts: number[] = [];
  pts.forEach((pt, idx) => {
    polyPts.push(geom.padX + 4 + idx * geom.stepX, toY(pt.endMoney));
  });
  const lastX = polyPts[polyPts.length - 2] ?? geom.padX + 4;
  g.poly([geom.padX + 4, geom.zeroY, ...polyPts, lastX, geom.zeroY]).fill({
    color: color.economyChartFill,
    alpha: 0.42,
  });
  g.moveTo(polyPts[0] ?? 0, polyPts[1] ?? 0);
  for (let i = 2; i < polyPts.length; i += 2) {
    g.lineTo(polyPts[i] ?? 0, polyPts[i + 1] ?? 0);
  }
  g.stroke({ color: color.economyChartLine, width: 2.2, join: 'round', cap: 'round' });
}

function createRedlineHourglassBadge(remainingSec: number): Container {
  const badge = new Container();
  badge.label = 'economy-chart-hourglass';
  const label = createText(
    formatCountdown(remainingSec),
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(label.width) + 26;
  const h = 20;
  const g = new Graphics()
    .roundRect(0, 0, w, h, h / 2)
    .fill(color.dangerDark)
    .stroke({ color: color.warningAmber, width: 1.2 });
  drawHourglassIcon(g, 11, h / 2, 0.78);
  label.anchor.set(0, 0.5);
  label.position.set(20, h / 2);
  badge.addChild(g, label);
  return badge;
}

function createChartSection(vm: EconomyViewModel, width: number): Container {
  const box = new Container();
  box.label = 'economy-chart-section';
  const padX = space.m;
  const chartW = width - padX * 2;
  const showRedline = vm.isNegativeMoney || vm.hourlyHistory.some((p) => p.endMoney < 0);
  const { minVal, maxVal } = computeChartRange(vm.hourlyHistory, vm.redline, showRedline);
  const span = Math.max(1, maxVal - minVal);
  const toY = (val: number) => 6 + (1 - (val - minVal) / span) * (CHART_HEIGHT - 12);

  const g = new Graphics();
  g.roundRect(padX, 0, chartW, CHART_HEIGHT, radius.s).fill({
    color: color.parchmentDark,
    alpha: 0.45,
  });
  const zeroY = toY(0);
  g.moveTo(padX + 4, zeroY)
    .lineTo(padX + chartW - 4, zeroY)
    .stroke({ color: color.parchmentBorder, width: 1, alpha: 0.7 });
  drawChartPolyline(g, vm.hourlyHistory, { padX, stepX: chartW / 24, zeroY }, toY);
  box.addChild(g);

  if (!showRedline) return box;
  const redlineY = Math.round(toY(vm.redline));
  const redG = new Graphics();
  redG.label = 'economy-chart-redline';
  drawDashedHorizontalLine(redG, padX + 4, padX + chartW - 4, redlineY, color.warningAmber);
  box.addChild(redG);
  if (vm.inBankruptcyProtection) {
    const badge = createRedlineHourglassBadge(Math.ceil(vm.bankruptcyRemainingMs / 1_000));
    badge.position.set(padX + chartW - Math.ceil(badge.width) - 4, Math.max(2, redlineY - 11));
    box.addChild(badge);
  }
  return box;
}

function createSegmentPillButton(params: {
  readonly seg: EconomyBarSegment<IncomeSegmentKey | ExpenseSegmentKey>;
  readonly sign: '+' | '−';
  readonly onPress: () => void;
}): ButtonContainer {
  const { seg, sign, onPress } = params;
  const text = createText(
    `${sign}${formatCardMoney(seg.amount)}`,
    { fill: color.ink, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  const pillW = Math.max(58, Math.ceil(text.width) + 28);
  const visual = new Container();
  const g = new Graphics()
    .roundRect(0, 0, pillW, PILL_HEIGHT, PILL_HEIGHT / 2)
    .fill({ color: SEGMENT_COLORS[seg.key], alpha: 0.55 })
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  drawEconomyCategoryIcon(g, seg.key, 12, PILL_HEIGHT / 2, 0.72);
  text.anchor.set(0, 0.5);
  text.position.set(22, PILL_HEIGHT / 2);
  visual.addChild(g, text);

  const btn = new ButtonContainer(visual);
  btn.label = `economy-pill-${seg.key}`;
  btn.hitArea = new Rectangle(0, -10, pillW, size.minTouch);
  stopPointerDown(btn);
  btn.onPress.connect(onPress);
  return btn;
}

function createBarSegmentButton(params: {
  readonly rowKind: 'income' | 'expense';
  readonly seg: EconomyBarSegment<IncomeSegmentKey | ExpenseSegmentKey>;
  readonly segW: number;
  readonly onPress: () => void;
}): ButtonContainer {
  const { rowKind, seg, segW, onPress } = params;
  const segVisual = new Container();
  const sg = new Graphics()
    .roundRect(0, 0, segW, BAR_HEIGHT, 4)
    .fill(SEGMENT_COLORS[seg.key])
    .stroke({ color: color.brown, width: 1.2 });
  if (seg.key !== 'other' && segW >= 26) {
    drawEconomyCategoryIcon(sg, seg.key, Math.min(14, segW / 2), BAR_HEIGHT / 2, 0.72);
  }
  segVisual.addChild(sg);
  if (seg.key === 'other') {
    const dots = createText(
      '…',
      { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    dots.anchor.set(0.5, 0.5);
    dots.position.set(segW / 2, BAR_HEIGHT / 2);
    segVisual.addChild(dots);
  } else if (segW >= 54) {
    const isDarkBar = seg.key === 'roads' || seg.key === 'rail';
    const segName = createText(
      seg.label.replace(/税|维护/, ''),
      {
        fill: isDarkBar ? color.textPrimary : color.ink,
        fontSize: fontSize.xs,
        fontWeight: 'bold',
      },
      false,
    );
    if (24 + Math.ceil(segName.width) + 4 <= segW) {
      segName.anchor.set(0, 0.5);
      segName.position.set(24, BAR_HEIGHT / 2);
      segVisual.addChild(segName);
    } else {
      segName.destroy();
    }
  }
  const segBtn = new ButtonContainer(segVisual);
  segBtn.label = `economy-segment-${rowKind}-${seg.key}`;
  segBtn.hitArea = new Rectangle(0, -10, Math.max(segW, 24), size.minTouch);
  stopPointerDown(segBtn);
  segBtn.onPress.connect(onPress);
  return segBtn;
}

function mountSegmentPills(params: {
  readonly row: Container;
  readonly segments: readonly EconomyBarSegment<IncomeSegmentKey | ExpenseSegmentKey>[];
  readonly sign: '+' | '−';
  readonly barX: number;
  readonly width: number;
  readonly onOpenOverlay: (category: EconomyOverlayCategory) => void;
}): number {
  let pillX = params.barX;
  let pillY = BAR_HEIGHT + 5;
  for (const seg of params.segments) {
    const pill = createSegmentPillButton({
      seg,
      sign: params.sign,
      onPress: () => {
        params.onOpenOverlay(resolveSegmentTarget(seg));
      },
    });
    const pillW = Math.ceil(pill.width);
    if (pillX > params.barX && pillX + pillW > params.width - space.m) {
      pillX = params.barX;
      pillY += PILL_HEIGHT + 4;
    }
    pill.position.set(pillX, pillY);
    params.row.addChild(pill);
    pillX += pillW + 6;
  }
  return pillY + PILL_HEIGHT + space.xs;
}

function mountEmptyBarRow(
  row: Container,
  rowKind: 'income' | 'expense',
  barX: number,
  maxBarW: number,
): void {
  const emptyBg = new Graphics()
    .roundRect(barX, 0, maxBarW, BAR_HEIGHT, radius.s)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  const emptyText = createText(
    rowKind === 'income' ? '暂无收入' : '暂无维护费',
    { fill: color.brownMuted, fontSize: fontSize.xs },
    false,
  );
  emptyText.anchor.set(0.5, 0.5);
  emptyText.position.set(barX + maxBarW / 2, BAR_HEIGHT / 2);
  row.addChild(emptyBg, emptyText);
}

function buildSegmentedBarRow(params: {
  readonly rowKind: 'income' | 'expense';
  readonly rowLabel: string;
  readonly segments: readonly EconomyBarSegment<IncomeSegmentKey | ExpenseSegmentKey>[];
  readonly totalAmount: number;
  readonly scaleMax: number;
  readonly width: number;
  readonly onOpenOverlay: (category: EconomyOverlayCategory) => void;
}): { readonly view: Container; readonly height: number } {
  const { rowKind, rowLabel, segments, totalAmount, scaleMax, width, onOpenOverlay } = params;
  const row = new Container();
  row.label = `economy-bar-row-${rowKind}`;
  const labelText = createText(
    rowLabel,
    { fill: color.brown, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  labelText.position.set(space.m, 3);
  row.addChild(labelText);

  const barX = space.m + 24;
  const maxBarW = width - barX - space.m;
  if (segments.length === 0) {
    mountEmptyBarRow(row, rowKind, barX, maxBarW);
    return { view: row, height: BAR_HEIGHT + space.xs };
  }

  const ratio = scaleMax > 0 ? Math.max(0.22, Math.min(1, totalAmount / scaleMax)) : 0;
  const barW = Math.max(60, Math.round(maxBarW * ratio));
  let cursorX = barX;
  segments.forEach((seg, idx) => {
    const remainW = barX + barW - cursorX;
    const rawW =
      idx === segments.length - 1
        ? remainW
        : Math.max(24, Math.round((barW * seg.shareBps) / 10_000));
    const segW = Math.min(remainW, rawW);
    if (segW <= 0) return;
    const btn = createBarSegmentButton({
      rowKind,
      seg,
      segW,
      onPress: () => {
        onOpenOverlay(resolveSegmentTarget(seg));
      },
    });
    btn.position.set(cursorX, 0);
    row.addChild(btn);
    cursorX += segW;
  });

  const height = mountSegmentPills({
    row,
    segments,
    sign: rowKind === 'income' ? '+' : '−',
    barX,
    width,
    onOpenOverlay,
  });
  return { view: row, height };
}

function createTaxCellButton(params: {
  readonly scope: TaxTierScope;
  readonly tier: (typeof TAX_TIERS)[number];
  readonly selected: boolean;
  readonly cellW: number;
  readonly onSelect: (tier: PolicyTier) => void;
}): ButtonContainer {
  const { scope, tier, selected, cellW, onSelect } = params;
  const visual = new Container();
  if (selected) {
    visual.addChild(
      new Graphics().roundRect(1, 1, cellW - 2, TAX_ROW_HEIGHT - 2, radius.s - 2).fill(tier.fill),
    );
  }
  const label = createText(
    tier.label,
    {
      fill: selected && tier.id === 'high' ? color.textPrimary : color.ink,
      fontSize: fontSize.caption,
      fontWeight: selected ? 'bold' : 'normal',
    },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(cellW / 2, TAX_ROW_HEIGHT / 2);
  visual.addChild(label);

  const btn = new ButtonContainer(visual);
  btn.label = `tax-toggle-${scope}-${tier.id}`;
  btn.hitArea = new Rectangle(0, -7, cellW, size.minTouch);
  stopPointerDown(btn);
  btn.onPress.connect(() => {
    onSelect(tier.id);
  });
  return btn;
}

function createTaxToggleRow(params: {
  readonly scope: TaxTierScope;
  readonly activeTier: PolicyTier;
  readonly width: number;
  readonly onSelect: (tier: PolicyTier) => void;
}): Container {
  const { scope, activeTier, width, onSelect } = params;
  const row = new Container();
  row.label = `economy-tax-row-${scope}`;

  const iconR = 13;
  const iconG = new Graphics()
    .circle(space.m + iconR, TAX_ROW_HEIGHT / 2, iconR)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.5 });
  if (scope === 'all') {
    iconG.circle(space.m + iconR, TAX_ROW_HEIGHT / 2, 8).fill(color.gold);
  } else {
    drawTaxClassIcon(iconG, scope, space.m + iconR, TAX_ROW_HEIGHT / 2, 0.86);
  }
  row.addChild(iconG);

  const stripX = space.m + iconR * 2 + space.s;
  const stripW = width - stripX - space.m;
  const cellW = Math.floor(stripW / 3);
  row.addChild(
    new Graphics()
      .roundRect(stripX, 0, stripW, TAX_ROW_HEIGHT, radius.s)
      .fill(color.inputBg)
      .stroke({ color: color.brown, width: 1.4 }),
  );
  TAX_TIERS.forEach((tier, idx) => {
    const btn = createTaxCellButton({
      scope,
      tier,
      selected: tier.id === activeTier,
      cellW,
      onSelect,
    });
    btn.position.set(stripX + idx * cellW, 0);
    row.addChild(btn);
  });
  return row;
}

function createVideoMoneyButton(
  width: number,
  options: Pick<
    EconomyCardOptions,
    'cityLevel' | 'isOnline' | 'videoTouchpoint' | 'onPressWatchVideo'
  >,
): Container {
  const wrap = new Container();
  const spec = resolveEconomyMoneyButtonSpec({
    touchpoint: options.videoTouchpoint ?? null,
    cityLevel: options.cityLevel,
    isOnline: options.isOnline,
  });
  const btnW = width - space.m * 2;
  const btn = createActionButton({
    label: spec.label,
    variant: spec.variant,
    width: btnW,
    height: VIDEO_BTN_HEIGHT,
    disabled: spec.disabled,
    loading: spec.loading,
    fontSize: spec.compactFont ? fontSize.caption : fontSize.button,
    onPress: options.onPressWatchVideo,
  });
  btn.label = 'economy-video-money-btn';
  btn.position.set(space.m, 0);
  stopPointerDown(btn);
  wrap.addChild(btn);

  if (spec.showOfflineBadge) {
    const offline = createOfflineBadge(18);
    offline.label = 'economy-video-offline-badge';
    offline.position.set(space.m + btnW - 14, -4);
    wrap.addChild(offline);
  }
  return wrap;
}

function appendTaxSection(
  content: Container,
  vm: EconomyViewModel,
  width: number,
  startY: number,
  onSetTaxTier: EconomyCardOptions['onSetTaxTier'],
): number {
  let y = startY;
  const taxHeader = createText(
    '税率',
    { fill: color.brown, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  taxHeader.position.set(space.m, y);
  content.addChild(taxHeader);
  y += Math.ceil(taxHeader.height) + 4;

  const scopes: readonly TaxTierScope[] = vm.hasActiveCityHall ? TAX_CLASS_ORDER : ['all'];
  for (const scope of scopes) {
    const activeTier = scope === 'all' ? vm.unifiedTaxTier : vm.taxByClass[scope];
    const taxRow = createTaxToggleRow({
      scope,
      activeTier,
      width,
      onSelect: (tier) => {
        onSetTaxTier(scope, tier);
      },
    });
    taxRow.position.set(0, y);
    content.addChild(taxRow);
    y += TAX_ROW_HEIGHT + TAX_ROW_GAP;
  }
  return y;
}

function buildEconomyCardContent(
  options: EconomyCardOptions,
  width: number,
): { readonly content: Container; readonly bodyHeight: number } {
  const { viewModel: vm } = options;
  const content = new Container();
  content.label = 'economy-card-body';
  let y: number = space.s;

  if (vm.hasChartData) {
    const chart = createChartSection(vm, width);
    chart.position.set(0, y);
    content.addChild(chart);
    y += CHART_HEIGHT + space.s;
  }

  const scaleMax = Math.max(vm.total24hIncome, vm.total24hExpense, 1);
  const incomeRow = buildSegmentedBarRow({
    rowKind: 'income',
    rowLabel: '收',
    segments: vm.incomeSegments,
    totalAmount: vm.total24hIncome,
    scaleMax,
    width,
    onOpenOverlay: options.onOpenOverlay,
  });
  incomeRow.view.position.set(0, y);
  content.addChild(incomeRow.view);
  y += incomeRow.height + 2;

  const expenseRow = buildSegmentedBarRow({
    rowKind: 'expense',
    rowLabel: '支',
    segments: vm.expenseSegments,
    totalAmount: vm.total24hExpense,
    scaleMax,
    width,
    onOpenOverlay: options.onOpenOverlay,
  });
  expenseRow.view.position.set(0, y);
  content.addChild(expenseRow.view);
  y = appendTaxSection(content, vm, width, y + expenseRow.height + space.xs, options.onSetTaxTier);

  const videoBtn = createVideoMoneyButton(width, options);
  videoBtn.position.set(0, y + 2);
  content.addChild(videoBtn);
  return { content, bodyHeight: y + 2 + VIDEO_BTN_HEIGHT + space.m };
}

/** 创建 C1 / C1a / C1b 钱的小卡。 */
export function createEconomyMiniCard(options: EconomyCardOptions): MiniCardOverlayHandle {
  const width = Math.min(344, options.viewportWidth - BUBBLE_EDGE_MARGIN * 2);
  const { content, bodyHeight } = buildEconomyCardContent(options, width);
  const handle = createMiniCardOverlay({
    title: formatHourlyHeaderTitle(options.viewModel.hourlyNetIncome),
    content,
    width,
    height: HEADER_HEIGHT + bodyHeight,
    anchorEdge: 'top',
    anchorY: options.anchorY,
    viewportWidth: options.viewportWidth,
    instant: options.instant,
  });
  handle.view.label = 'economy-mini-card';
  return handle;
}
