/**
 * I2 全国地图整屏（对齐 I2.jpg 与 S1 单地区雾态）：
 * - 顶部胶囊左侧：圆形返回按钮（回 I1）+ 地图图标 + `全国`
 * - 中间可拖拽可缩放的国家版图：按气候着色的地区多边形（本地区描金边）、全国河网、
 *   相邻地区共享边中段的陆路口岸菱形标记、仅真实海岸侧绘制蔚蓝海域与 `外国市场 →`
 * - 点击地区弹出深青金边小签：`<地区名>` + `<气候图标> <气候名> · <N> 座城`
 */

import type {
  CountryMapGateway,
  CountryMapRegion,
  CountryMapRiverSegment,
  EdgeDirection,
  WorldCountryMapResult,
} from '@city-link/protocol';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { SocialMapViewModel } from '../../game/social-map-types';
import { type AsyncScreenStateHandle, createAsyncScreenState } from '../state-views';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  attachPanZoomGestures,
  CLIMATE_META,
  computeCapsuleLeftBarRect,
  createCircularTopBackButton,
  createDismissibleNoticeBanner,
  drawClimateIcon,
  drawFoldedMapIcon,
  type PanZoomState,
} from './social-map-shared';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';

const { color, fontSize, radius, size, space } = tokens;

const COUNTRY_BG_COLOR = 0xd6c69e;
const COUNTRY_SEA_COLOR = 0x56aedc;
const REGION_CELL_W = 112;
const REGION_CELL_H = 122;
const REGION_LABEL_HALO_PAD_X = 6;
const REGION_LABEL_HALO_H = 22;
const REGION_LABEL_HALO_ALPHA = 0.88;

export interface CountryMapScreenCallbacks {
  readonly onBack: () => void;
  readonly onRetry: () => void;
  readonly onSelectRegion: (regionId: string | null) => void;
  readonly onDismissNotice?: () => void;
}

export interface CountryMapScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialViewModel: SocialMapViewModel;
  readonly callbacks: CountryMapScreenCallbacks;
}

export interface CountryMapScreenHandle extends ScreenView {
  update(vm: SocialMapViewModel): void;
}

export interface CountryGridBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly centerX: number;
  readonly centerY: number;
}

export function computeCountryGridBounds(regions: readonly CountryMapRegion[]): CountryGridBounds {
  if (regions.length === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, centerX: 0.5, centerY: 0.5 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const r of regions) {
    if (r.gridX < minX) minX = r.gridX;
    if (r.gridX > maxX) maxX = r.gridX;
    if (r.gridY < minY) minY = r.gridY;
    if (r.gridY > maxY) maxY = r.gridY;
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    centerX: (minX + maxX + 1) / 2,
    centerY: (minY + maxY + 1) / 2,
  };
}

/** 将服务端 `[grid_x, grid_x + 1]` 连续格坐标投影到全国地图世界坐标系。 */
export function projectCountryRiverPoint(
  gx: number,
  gy: number,
  bounds: CountryGridBounds,
): { readonly x: number; readonly y: number } {
  return {
    x: (gx - bounds.centerX) * REGION_CELL_W,
    y: (gy - bounds.centerY) * REGION_CELL_H,
  };
}

/** 确定性微扰网格交点，使相邻地区共享完全一致的略微有机边界，零缝隙。 */
function gridVertexPoint(
  vx: number,
  vy: number,
  bounds: CountryGridBounds,
): { readonly x: number; readonly y: number } {
  const hash = Math.abs((vx * 73 + vy * 137 + 19) * 31) % 19;
  const jitterX = ((hash % 7) - 3) * 2.4;
  const jitterY = ((Math.floor(hash / 3) % 7) - 3) * 2.4;
  return {
    x: (vx - bounds.centerX) * REGION_CELL_W + jitterX,
    y: (vy - bounds.centerY) * REGION_CELL_H + jitterY,
  };
}

function regionQuadPoints(
  region: CountryMapRegion,
  bounds: CountryGridBounds,
): {
  readonly tl: { readonly x: number; readonly y: number };
  readonly tr: { readonly x: number; readonly y: number };
  readonly br: { readonly x: number; readonly y: number };
  readonly bl: { readonly x: number; readonly y: number };
  readonly cx: number;
  readonly cy: number;
} {
  const tl = gridVertexPoint(region.gridX, region.gridY, bounds);
  const tr = gridVertexPoint(region.gridX + 1, region.gridY, bounds);
  const br = gridVertexPoint(region.gridX + 1, region.gridY + 1, bounds);
  const bl = gridVertexPoint(region.gridX, region.gridY + 1, bounds);
  return {
    tl,
    tr,
    br,
    bl,
    cx: (tl.x + tr.x + br.x + bl.x) / 4,
    cy: (tl.y + tr.y + br.y + bl.y) / 4,
  };
}

function drawCoastalSeaPolygon(
  g: Graphics,
  region: CountryMapRegion,
  edge: EdgeDirection,
  bounds: CountryGridBounds,
): { readonly labelX: number; readonly labelY: number } {
  const q = regionQuadPoints(region, bounds);
  const seaDepth = 74;
  if (edge === 'S') {
    g.poly([
      q.bl.x - 16,
      q.bl.y,
      q.br.x + 16,
      q.br.y,
      q.br.x + 36,
      q.br.y + seaDepth,
      q.bl.x - 24,
      q.bl.y + seaDepth,
    ]).fill(COUNTRY_SEA_COLOR);
    return { labelX: (q.bl.x + q.br.x) / 2, labelY: Math.max(q.bl.y, q.br.y) + seaDepth * 0.52 };
  }
  if (edge === 'E') {
    g.poly([
      q.tr.x,
      q.tr.y - 12,
      q.tr.x + seaDepth,
      q.tr.y - 20,
      q.br.x + seaDepth,
      q.br.y + 20,
      q.br.x,
      q.br.y + 12,
    ]).fill(COUNTRY_SEA_COLOR);
    return { labelX: Math.max(q.tr.x, q.br.x) + seaDepth * 0.45, labelY: (q.tr.y + q.br.y) / 2 };
  }
  if (edge === 'N') {
    g.poly([
      q.tl.x - 16,
      q.tl.y,
      q.tr.x + 16,
      q.tr.y,
      q.tr.x + 24,
      q.tr.y - seaDepth,
      q.tl.x - 24,
      q.tl.y - seaDepth,
    ]).fill(COUNTRY_SEA_COLOR);
    return { labelX: (q.tl.x + q.tr.x) / 2, labelY: Math.min(q.tl.y, q.tr.y) - seaDepth * 0.5 };
  }
  g.poly([
    q.tl.x,
    q.tl.y - 12,
    q.tl.x - seaDepth,
    q.tl.y - 20,
    q.bl.x - seaDepth,
    q.bl.y + 20,
    q.bl.x,
    q.bl.y + 12,
  ]).fill(COUNTRY_SEA_COLOR);
  return { labelX: Math.min(q.tl.x, q.bl.x) - seaDepth * 0.45, labelY: (q.tl.y + q.bl.y) / 2 };
}

/** 仅在 `hasCoast && coastalEdges.length > 0` 的真实海岸侧画海并标注 `外国市场 →`。 */
function drawCountryCoastalSea(
  world: Container,
  countryMap: WorldCountryMapResult,
  bounds: CountryGridBounds,
): void {
  if (!countryMap.hasCoast) return;
  const seaG = new Graphics();
  seaG.label = 'country-map-sea';
  let labelPos: { readonly labelX: number; readonly labelY: number } | null = null;

  for (const region of countryMap.regions) {
    for (const edge of region.coastalEdges) {
      const candidate = drawCoastalSeaPolygon(seaG, region, edge, bounds);
      if (!labelPos || candidate.labelY > labelPos.labelY) {
        labelPos = candidate;
      }
    }
  }
  if (!labelPos) return;
  world.addChild(seaG);

  const marketLabel = createText(
    '外国市场 →',
    { fill: color.textPrimary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  marketLabel.label = 'country-foreign-market-label';
  marketLabel.anchor.set(0.5, 0.5);
  marketLabel.position.set(labelPos.labelX, labelPos.labelY);
  world.addChild(marketLabel);
}

/** 全国仅 1 个已开放地区时按 S1 空态在周围绘制柔和雾气遮罩。 */
function drawSingleRegionFog(
  world: Container,
  region: CountryMapRegion,
  bounds: CountryGridBounds,
): void {
  const q = regionQuadPoints(region, bounds);
  const fog = new Graphics();
  fog.label = 'country-map-single-fog';
  fog.circle(q.cx, q.cy, 155).fill({ color: 0xf6f3e8, alpha: 0.34 });
  fog.circle(q.cx - 88, q.cy - 68, 56).fill({ color: 0xfaf7ee, alpha: 0.48 });
  fog.circle(q.cx + 92, q.cy - 54, 62).fill({ color: 0xfaf7ee, alpha: 0.46 });
  fog.circle(q.cx - 76, q.cy + 78, 58).fill({ color: 0xfaf7ee, alpha: 0.45 });
  fog.circle(q.cx + 84, q.cy + 72, 64).fill({ color: 0xfaf7ee, alpha: 0.46 });
  world.addChild(fog);
}

function drawCountryRivers(
  g: Graphics,
  riverPaths: readonly CountryMapRiverSegment[],
  bounds: CountryGridBounds,
): void {
  for (const seg of riverPaths) {
    const start = projectCountryRiverPoint(seg.fromX, seg.fromY, bounds);
    const end = projectCountryRiverPoint(seg.toX, seg.toY, bounds);
    const mx = (start.x + end.x) / 2 + 8;
    const my = (start.y + end.y) / 2 - 4;
    g.moveTo(start.x, start.y)
      .quadraticCurveTo(mx, my, end.x, end.y)
      .stroke({ color: 0x3b8ec4, width: 5, cap: 'round', join: 'round' });
  }
}

function drawCountryGateways(
  g: Graphics,
  gateways: readonly CountryMapGateway[],
  bounds: CountryGridBounds,
): void {
  for (const gw of gateways) {
    const gx = (gw.fromGridX + gw.toGridX) / 2 + 0.5;
    const gy = (gw.fromGridY + gw.toGridY) / 2 + 0.5;
    const px = (gx - bounds.centerX) * REGION_CELL_W;
    const py = (gy - bounds.centerY) * REGION_CELL_H;
    const r = 7;
    g.poly([px, py - r, px + r, py, px, py + r, px - r, py])
      .fill(color.inputBg)
      .stroke({ color: color.brown, width: 2.2 });
  }
}

function regionQuadPolygon(
  region: CountryMapRegion,
  bounds: CountryGridBounds,
): {
  readonly polyPts: number[];
  readonly cx: number;
  readonly cy: number;
} {
  const q = regionQuadPoints(region, bounds);
  return {
    polyPts: [q.tl.x, q.tl.y, q.tr.x, q.tr.y, q.br.x, q.br.y, q.bl.x, q.bl.y],
    cx: q.cx,
    cy: q.cy,
  };
}

function createRegionFillButton(
  region: CountryMapRegion,
  bounds: CountryGridBounds,
  onSelect: (regionId: string) => void,
): { readonly view: Container; readonly cx: number; readonly cy: number } {
  const { polyPts, cx, cy } = regionQuadPolygon(region, bounds);
  const meta = CLIMATE_META[region.climate];

  const visual = new Container();
  visual.addChild(new Graphics().poly(polyPts).fill(meta.mapFill));

  const btn = new ButtonContainer(visual);
  btn.label = region.isSelfRegion
    ? `country-region-self-${region.id}`
    : `country-region-${region.id}`;
  const hitW = Math.max(size.minTouch, REGION_CELL_W - 14);
  const hitH = Math.max(size.minTouch, REGION_CELL_H - 14);
  btn.hitArea = new Rectangle(cx - hitW / 2, cy - hitH / 2, hitW, hitH);
  btn.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  btn.onPress.connect(() => {
    onSelect(region.id);
  });

  return { view: btn, cx, cy };
}

function drawCountryRegionBorders(
  g: Graphics,
  regions: readonly CountryMapRegion[],
  bounds: CountryGridBounds,
): void {
  const ordered = [
    ...regions.filter((r) => !r.isSelfRegion),
    ...regions.filter((r) => r.isSelfRegion),
  ];
  for (const region of ordered) {
    const { polyPts } = regionQuadPolygon(region, bounds);
    g.poly(polyPts).stroke({
      color: region.isSelfRegion ? color.gold : 0x5c6f78,
      width: region.isSelfRegion ? 4 : 1.8,
      join: 'round',
    });
  }
}

function createCountryRegionLabelsLayer(
  regions: readonly CountryMapRegion[],
  bounds: CountryGridBounds,
): Container {
  const layer = new Container();
  layer.label = 'country-map-region-labels';
  layer.eventMode = 'none';
  layer.interactiveChildren = false;

  for (const region of regions) {
    const { cx, cy } = regionQuadPolygon(region, bounds);
    const meta = CLIMATE_META[region.climate];
    const nameText = createText(
      region.name.replace(/地区$/, ''),
      { fill: color.ink, fontSize: fontSize.body, fontWeight: 'bold' },
      false,
    );
    const totalW = Math.ceil(nameText.width) + 20;
    const startX = cx - totalW / 2;

    const haloAndIconG = new Graphics();
    haloAndIconG
      .roundRect(
        startX - REGION_LABEL_HALO_PAD_X,
        cy - REGION_LABEL_HALO_H / 2,
        totalW + REGION_LABEL_HALO_PAD_X * 2,
        REGION_LABEL_HALO_H,
        REGION_LABEL_HALO_H / 2,
      )
      .fill({ color: meta.mapFill, alpha: REGION_LABEL_HALO_ALPHA });
    drawClimateIcon(haloAndIconG, region.climate, startX + Math.ceil(nameText.width) + 11, cy, 7);

    nameText.anchor.set(0, 0.5);
    nameText.position.set(startX, cy);
    layer.addChild(haloAndIconG, nameText);
  }
  return layer;
}

function createRegionCallout(region: CountryMapRegion): Container {
  const callout = new Container();
  callout.label = 'country-region-callout';
  const meta = CLIMATE_META[region.climate];

  const title = createText(
    region.name,
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  const sub = createText(
    `${meta.label} · ${String(region.cityCount)} 座城`,
    { fill: color.textSecondary, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );

  const w = Math.max(
    138,
    Math.max(Math.ceil(title.width), Math.ceil(sub.width) + 20) + space.l * 2,
  );
  const h = 58;
  const bg = new Graphics()
    .roundRect(0, 2, w, h, radius.m)
    .fill({ color: color.scrim, alpha: 0.3 })
    .roundRect(0, 0, w, h, radius.m)
    .fill({ color: color.navy, alpha: 0.96 })
    .stroke({ color: color.gold, width: 1.8 });
  drawClimateIcon(bg, region.climate, space.m + 7, 40, 6.5);
  callout.addChild(bg);

  title.position.set(space.m, 10);
  sub.position.set(space.m + 20, 32);
  callout.addChild(title, sub);
  return callout;
}

function createCountryTopBar(
  metrics: UiLayoutMetrics,
  onBack: () => void,
): { readonly view: Container; readonly bottomY: number } {
  const bar = computeCapsuleLeftBarRect(metrics);
  const view = new Container();
  view.label = 'country-map-top-bar';

  const backBtn = createCircularTopBackButton('country-map-back-btn', onBack);
  backBtn.position.set(bar.leftX, bar.topY);

  const pillX = bar.leftX + 52;
  const pillW = Math.max(120, bar.barW - 52);
  view.addChild(
    new Graphics()
      .roundRect(pillX, bar.pillY, pillW, bar.pillH, bar.pillH / 2)
      .fill({ color: color.navySurface, alpha: 0.96 })
      .stroke({ color: color.gold, width: 2 }),
    backBtn,
  );

  const label = createText(
    '全国',
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const totalW = 20 + 6 + Math.ceil(label.width);
  const startX = pillX + Math.round((pillW - totalW) / 2);
  const cy = bar.pillY + bar.pillH / 2;
  const iconG = new Graphics();
  drawFoldedMapIcon(iconG, startX + 10, cy, 0.9);
  label.anchor.set(0, 0.5);
  label.position.set(startX + 26, cy);
  view.addChild(iconG, label);
  return { view, bottomY: bar.bottomY };
}

function buildCountryMapWorld(
  countryMap: WorldCountryMapResult,
  onSelectRegion: (regionId: string) => void,
): {
  readonly world: Container;
  readonly calloutLayer: Container;
  readonly regionCenters: ReadonlyMap<string, { readonly cx: number; readonly cy: number }>;
} {
  const world = new Container();
  world.label = 'country-map-world';
  const bounds = computeCountryGridBounds(countryMap.regions);

  if (countryMap.regions.length === 1 && countryMap.regions[0]) {
    drawSingleRegionFog(world, countryMap.regions[0], bounds);
  }
  drawCountryCoastalSea(world, countryMap, bounds);

  const centers = new Map<string, { readonly cx: number; readonly cy: number }>();
  const regionFillLayer = new Container();
  regionFillLayer.label = 'country-map-region-fills';
  for (const region of countryMap.regions) {
    const built = createRegionFillButton(region, bounds, onSelectRegion);
    centers.set(region.id, { cx: built.cx, cy: built.cy });
    regionFillLayer.addChild(built.view);
  }
  world.addChild(regionFillLayer);

  const riverG = new Graphics();
  riverG.label = 'country-map-rivers';
  riverG.eventMode = 'none';
  drawCountryRivers(riverG, countryMap.riverPaths, bounds);

  const borderG = new Graphics();
  borderG.label = 'country-map-borders';
  borderG.eventMode = 'none';
  drawCountryRegionBorders(borderG, countryMap.regions, bounds);

  const gatewayG = new Graphics();
  gatewayG.label = 'country-map-gateways';
  gatewayG.eventMode = 'none';
  drawCountryGateways(gatewayG, countryMap.gateways, bounds);

  const labelLayer = createCountryRegionLabelsLayer(countryMap.regions, bounds);
  const calloutLayer = new Container();
  calloutLayer.label = 'country-map-callout-layer';
  world.addChild(riverG, borderG, gatewayG, labelLayer, calloutLayer);

  return { world, calloutLayer, regionCenters: centers };
}

interface CountryRenderSnapshot {
  readonly countryMap: WorldCountryMapResult | null;
  readonly countryMapLoading: boolean;
  readonly countryMapError: string | null;
  readonly selectedCountryRegionId: string | null;
  readonly notice: string | null;
}

interface CountryScreenRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly callbacks: CountryMapScreenCallbacks;
  readonly mapLayer: Container;
  readonly noticeLayer: Container;
  readonly topBarBottomY: number;
  readonly baseCenter: { readonly x: number; readonly y: number };
  readonly panZoom: PanZoomState;
  vm: SocialMapViewModel;
  lastRender: CountryRenderSnapshot | null;
  calloutLayer: Container | null;
  regionCenters: ReadonlyMap<string, { readonly cx: number; readonly cy: number }>;
  asyncState: AsyncScreenStateHandle | null;
}

function applyCountryMapTransform(rt: CountryScreenRuntime): void {
  const world = rt.mapLayer.children[0];
  if (!world || rt.asyncState) return;
  world.position.set(rt.baseCenter.x + rt.panZoom.offsetX, rt.baseCenter.y + rt.panZoom.offsetY);
  world.scale.set(rt.panZoom.scale, rt.panZoom.scale);
}

function renderCountryMapLayer(rt: CountryScreenRuntime): void {
  rt.asyncState?.destroy();
  rt.asyncState = null;
  rt.calloutLayer = null;
  rt.regionCenters = new Map();
  for (const ch of rt.mapLayer.removeChildren()) ch.destroy({ children: true });

  if (!rt.vm.countryMap) {
    const phase = rt.vm.countryMapError
      ? 'error'
      : rt.vm.countryMapLoading
        ? 'spinner'
        : 'skeleton';
    rt.asyncState = createAsyncScreenState({
      width: rt.metrics.width - space.l * 2,
      height: 220,
      phase,
      onRetry: rt.callbacks.onRetry,
    });
    rt.asyncState.view.position.set(space.l, rt.topBarBottomY + 48);
    rt.mapLayer.addChild(rt.asyncState.view);
    return;
  }

  const built = buildCountryMapWorld(rt.vm.countryMap, (regionId) => {
    rt.callbacks.onSelectRegion(regionId === rt.vm.selectedCountryRegionId ? null : regionId);
  });
  rt.calloutLayer = built.calloutLayer;
  rt.regionCenters = built.regionCenters;
  rt.mapLayer.addChild(built.world);
  applyCountryMapTransform(rt);
}

function renderCountryCalloutLayer(rt: CountryScreenRuntime): void {
  if (!rt.calloutLayer) return;
  for (const ch of rt.calloutLayer.removeChildren()) ch.destroy({ children: true });
  const selectedRegionId = rt.vm.selectedCountryRegionId;
  if (!rt.vm.countryMap || !selectedRegionId) return;
  const selected = rt.vm.countryMap.regions.find((r) => r.id === selectedRegionId);
  const pos = rt.regionCenters.get(selectedRegionId);
  if (!selected || !pos) return;
  const callout = createRegionCallout(selected);
  callout.position.set(Math.round(pos.cx - 20), Math.round(pos.cy - 68));
  rt.calloutLayer.addChild(callout);
}

function renderCountryNoticeLayer(rt: CountryScreenRuntime): void {
  for (const ch of rt.noticeLayer.removeChildren()) ch.destroy({ children: true });
  if (!rt.vm.notice) return;
  rt.noticeLayer.addChild(
    createDismissibleNoticeBanner({
      message: rt.vm.notice,
      metrics: rt.metrics,
      topY: rt.topBarBottomY + space.s,
      label: 'country-map-notice-banner',
      onDismiss: rt.callbacks.onDismissNotice,
    }),
  );
}

function shouldRebuildCountryMap(
  prev: CountryRenderSnapshot | null,
  next: CountryRenderSnapshot,
): boolean {
  if (!prev) return true;
  if (prev.countryMap !== next.countryMap) return true;
  return (
    !next.countryMap &&
    (prev.countryMapLoading !== next.countryMapLoading ||
      prev.countryMapError !== next.countryMapError)
  );
}

function syncCountryScreenLayers(rt: CountryScreenRuntime): void {
  const prev = rt.lastRender;
  const next: CountryRenderSnapshot = {
    countryMap: rt.vm.countryMap,
    countryMapLoading: rt.vm.countryMapLoading,
    countryMapError: rt.vm.countryMapError,
    selectedCountryRegionId: rt.vm.selectedCountryRegionId,
    notice: rt.vm.notice,
  };
  const needMap = shouldRebuildCountryMap(prev, next);
  const needCallout = needMap || prev?.selectedCountryRegionId !== next.selectedCountryRegionId;
  const needNotice = prev?.notice !== next.notice;

  if (needMap) renderCountryMapLayer(rt);
  if (needCallout) renderCountryCalloutLayer(rt);
  if (needNotice) renderCountryNoticeLayer(rt);
  rt.lastRender = next;
}

function createInitialCountryRuntime(
  options: CountryMapScreenOptions,
  layers: {
    readonly mapLayer: Container;
    readonly noticeLayer: Container;
    readonly topBarBottomY: number;
  },
): CountryScreenRuntime {
  const { metrics, callbacks } = options;
  return {
    metrics,
    callbacks,
    ...layers,
    baseCenter: { x: Math.round(metrics.width / 2), y: Math.round(metrics.height * 0.48) },
    panZoom: {
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      minScale: 0.65,
      maxScale: 1.8,
      maxPanX: 180,
      maxPanY: 180,
    },
    vm: options.initialViewModel,
    lastRender: null,
    calloutLayer: null,
    regionCenters: new Map(),
    asyncState: null,
  };
}

/** 创建 I2 全国地图整屏视图。 */
export function createCountryMapScreen(options: CountryMapScreenOptions): CountryMapScreenHandle {
  const { metrics, callbacks } = options;
  const view = new Container();
  view.label = 'country-map-screen';
  view.addChild(new Graphics().rect(0, 0, metrics.width, metrics.height).fill(COUNTRY_BG_COLOR));

  const hitBg = new Container();
  hitBg.label = 'country-map-hit-bg';
  hitBg.eventMode = 'static';
  hitBg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);

  const mapLayer = new Container();
  const topBar = createCountryTopBar(metrics, callbacks.onBack);
  const noticeLayer = new Container();
  view.addChild(hitBg, mapLayer, topBar.view, noticeLayer);

  const rt = createInitialCountryRuntime(options, {
    mapLayer,
    noticeLayer,
    topBarBottomY: topBar.bottomY,
  });
  const panHandle = attachPanZoomGestures(hitBg, rt.panZoom, {
    onTransform: () => {
      applyCountryMapTransform(rt);
    },
    onTapBackground: () => {
      callbacks.onSelectRegion(null);
    },
  });

  syncCountryScreenLayers(rt);
  return {
    view,
    update(nextVm) {
      rt.vm = nextVm;
      syncCountryScreenLayers(rt);
    },
    tickFrame(deltaMs) {
      rt.asyncState?.step(deltaMs);
    },
    handleWheelZoom(event: WheelZoomInput) {
      panHandle.handleWheelZoom(event);
    },
    handlePointerCancel(pointerId) {
      panHandle.cancelPointer(pointerId);
    },
    destroy() {
      panHandle.destroy();
      rt.asyncState?.destroy();
      rt.asyncState = null;
      view.destroy({ children: true });
    },
  };
}
