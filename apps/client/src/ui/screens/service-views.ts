import type { CityWasteStatus } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { DataViewMode, ServiceViewSubMode } from '../../game/build-catalog';
import type { SatisfactionTier } from '../../game/start-flow';
import { createTopBarBackButton, resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawLockIcon } from './build-icons';
import {
  drawPillarHallIcon,
  drawRecycleIcon,
  drawTreeIcon,
  drawUtilitiesTriIcon,
} from './service-icons';
import type { UiLayoutMetrics } from './types';
import { drawSatisfactionFaceGlyph, drawServiceIcon } from './zone-icons';

const { color, fontSize, size, space } = tokens;

/** 顶栏带返回和视图名的数据视图（不含 `'none'` 与独立的 `'population'`）。 */
export type ActiveServiceDataViewMode = Exclude<DataViewMode, 'none' | 'population'>;

/** 进入数据视图的来源层，用于左上角返回准确回到上一层。 */
export type DataViewEntrySource = 'c3' | 'c4' | 'view-tray' | 'map';

/** F2 公共服务视图五个分项固定顺序与解锁等级（对齐 ui-map.md 第 8 节与 F2.jpg）。 */
export const SERVICE_SUB_MODE_DEFS: readonly {
  readonly id: ServiceViewSubMode;
  readonly label: string;
  readonly unlockLevel: number;
}[] = [
  { id: 'police', label: '警察', unlockLevel: 2 },
  { id: 'fire', label: '消防', unlockLevel: 3 },
  { id: 'hospital', label: '医院', unlockLevel: 4 },
  { id: 'school', label: '学校', unlockLevel: 2 },
  { id: 'waste', label: '垃圾', unlockLevel: 2 },
];

const VIEW_TITLES: Readonly<Record<ActiveServiceDataViewMode, string>> = {
  service: '公共服务',
  utilities: '水电燃气',
  satisfaction: '满意度',
  environment: '环境',
  traffic: '交通',
  metro: '地铁',
};

const SATISFACTION_LEGEND_TIERS: readonly {
  readonly tier: SatisfactionTier;
  readonly barColor: number;
}[] = [
  { tier: 'great', barColor: color.satisfactionGreat },
  { tier: 'good', barColor: color.satisfactionGood },
  { tier: 'normal', barColor: color.satisfactionNormal },
  { tier: 'poor', barColor: color.satisfactionPoor },
  { tier: 'terrible', barColor: color.satisfactionTerrible },
];

const TAB_DIAMETER = 44;
const TAB_GAP = 10;

export interface ServiceViewCallbacks {
  readonly onBack: () => void;
  readonly onPressTitlePill: () => void;
  readonly onSelectServiceSubMode: (subMode: ServiceViewSubMode) => void;
  readonly onLockedSubMode?: (requiredLevel: number) => void;
}

export interface ServiceViewUpdateParams {
  readonly mode: ActiveServiceDataViewMode;
  readonly serviceSubMode: ServiceViewSubMode;
  readonly cityLevel: number;
  readonly wasteStatus: CityWasteStatus;
}

export interface ServiceViewHandle {
  readonly view: Container;
  update(params: ServiceViewUpdateParams): void;
  destroy(): void;
}

/** 查询 F2 公共服务某分项的解锁等级。 */
export function getServiceSubModeUnlockLevel(subMode: ServiceViewSubMode): number {
  return SERVICE_SUB_MODE_DEFS.find((d) => d.id === subMode)?.unlockLevel ?? 2;
}

function stopDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

function drawViewTitleIcon(
  g: Graphics,
  mode: ActiveServiceDataViewMode,
  cx: number,
  cy: number,
): void {
  if (mode === 'service') {
    drawPillarHallIcon(g, cx, cy, 0.9);
    return;
  }
  if (mode === 'utilities') {
    drawUtilitiesTriIcon(g, cx, cy, 0.84);
    return;
  }
  if (mode === 'satisfaction') {
    drawSatisfactionFaceGlyph(g, cx, cy, 10, 'good');
    return;
  }
  if (mode === 'environment') drawTreeIcon(g, cx, cy, 0.95);
}

function createServiceViewBackButton(onBack: () => void): ButtonContainer {
  return createTopBarBackButton('service-view-back', onBack);
}

function createServiceViewTitlePill(
  mode: ActiveServiceDataViewMode,
  onPress: () => void,
): ButtonContainer {
  const visual = new Container();
  const label = createText(
    `${VIEW_TITLES[mode]} ▾`,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(122, Math.ceil(label.width) + 54);

  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  drawViewTitleIcon(g, mode, 24, pillH / 2);
  visual.addChild(g);

  label.anchor.set(0, 0.5);
  label.position.set(44, pillH / 2);
  visual.addChild(label);

  const btn = new ButtonContainer(visual);
  btn.label = 'service-view-title-pill';
  btn.hitArea = new Rectangle(0, -3, pillW, size.minTouch);
  stopDown(btn);
  btn.onPress.connect(() => {
    onPress();
  });
  return btn;
}

function drawServiceSubModeGlyph(
  g: Graphics,
  subMode: ServiceViewSubMode,
  cx: number,
  cy: number,
  lit: boolean,
): void {
  if (subMode === 'police') {
    drawServiceIcon(g, 'police', cx, cy, lit);
    return;
  }
  if (subMode === 'fire') {
    drawServiceIcon(g, 'fire', cx, cy, lit);
    return;
  }
  if (subMode === 'hospital') {
    drawServiceIcon(g, 'hospital', cx, cy, lit);
    return;
  }
  if (subMode === 'school') {
    drawServiceIcon(g, 'elementary', cx, cy, lit);
    return;
  }
  drawRecycleIcon(g, cx, cy, 1.15);
}

function createServiceSubTabButton(params: {
  readonly subMode: ServiceViewSubMode;
  readonly unlockLevel: number;
  readonly unlocked: boolean;
  readonly selected: boolean;
  readonly onSelect: (subMode: ServiceViewSubMode) => void;
  readonly onLocked?: (requiredLevel: number) => void;
}): ButtonContainer {
  const d = TAB_DIAMETER;
  const r = d / 2;
  const visual = new Container();
  const g = new Graphics();

  if (params.selected) {
    g.circle(r, r, r + 4).fill({ color: color.goldBright, alpha: 0.36 });
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.28 });
    g.circle(r, r, r).fill(color.gold).stroke({ color: color.goldBright, width: 2.5 });
  } else {
    g.circle(r, r + 2, r).fill({ color: color.scrim, alpha: 0.22 });
    g.circle(r, r, r)
      .fill(params.unlocked ? color.parchment : color.cardLockedBg)
      .stroke({
        color: params.unlocked ? color.parchmentBorder : color.cardLockedBorder,
        width: 2,
      });
  }
  drawServiceSubModeGlyph(g, params.subMode, r, r, params.unlocked);
  if (!params.unlocked) {
    drawLockIcon(g, d - 9, d - 9, 0.72);
  }
  visual.addChild(g);

  const btn = new ButtonContainer(visual);
  btn.label = `service-tab-${params.subMode}`;
  btn.hitArea = new Rectangle(0, 0, d, d);
  stopDown(btn);
  btn.onPress.connect(() => {
    if (!params.unlocked) {
      params.onLocked?.(params.unlockLevel);
      return;
    }
    params.onSelect(params.subMode);
  });
  return btn;
}

function createDarkLegendPill(
  width: number,
  height: number,
  label: string,
): {
  readonly view: Container;
  readonly g: Graphics;
} {
  const pill = new Container();
  pill.label = label;
  const g = new Graphics()
    .roundRect(0, 2, width, height, height / 2)
    .fill({ color: color.scrim, alpha: 0.28 })
    .roundRect(0, 0, width, height, height / 2)
    .fill({ color: color.navyDark, alpha: 0.94 })
    .stroke({ color: color.gold, width: 1.8 });
  pill.addChild(g);
  pill.eventMode = 'static';
  pill.hitArea = new Rectangle(0, 0, width, height);
  stopDown(pill);
  return { view: pill, g };
}

/** 创建 F2 / F2a / F5 / F6 左下角图例胶囊（亦供 D6 建造模式自动打开视图时复用）；没有图例的视图返回 null。 */
export function createDataViewLegendCapsule(
  mode: ActiveServiceDataViewMode,
  serviceSubMode: ServiceViewSubMode,
): Container | null {
  if (mode === 'utilities' || mode === 'traffic' || mode === 'metro') return null;
  if (mode === 'service') {
    if (serviceSubMode === 'waste') return null;
    if (serviceSubMode === 'school') {
      const { view, g } = createDarkLegendPill(134, 34, 'service-view-legend-school');
      drawServiceIcon(g, 'elementary', 20, 17, true);
      g.roundRect(38, 12, 24, 10, 5).fill(color.mallMissingOrange);
      g.roundRect(68, 12, 24, 10, 5).fill(color.schoolElemCyan);
      g.roundRect(98, 12, 24, 10, 5).fill(color.schoolBothGreen);
      return view;
    }
    const { view, g } = createDarkLegendPill(106, 34, `service-view-legend-${serviceSubMode}`);
    drawServiceSubModeGlyph(g, serviceSubMode, 20, 17, true);
    g.roundRect(38, 12, 24, 10, 5).fill(color.mallCoveredTeal);
    g.roundRect(68, 12, 24, 10, 5).fill(color.mallMissingOrange);
    return view;
  }
  if (mode === 'satisfaction') {
    const { view, g } = createDarkLegendPill(158, 42, 'service-view-legend-satisfaction');
    SATISFACTION_LEGEND_TIERS.forEach((entry, idx) => {
      const cx = 20 + idx * 29;
      drawSatisfactionFaceGlyph(g, cx, 16, 9, entry.tier);
      g.roundRect(cx - 9, 29, 18, 5, 2.5).fill(entry.barColor);
    });
    return view;
  }
  const { view, g } = createDarkLegendPill(134, 34, 'service-view-legend-environment');
  drawTreeIcon(g, 20, 17, 0.9);
  g.roundRect(38, 12, 24, 10, 5).fill(color.envPositive);
  g.roundRect(68, 12, 24, 10, 5).fill(color.envNeutral);
  g.roundRect(98, 12, 24, 10, 5).fill(color.envNegative);
  return view;
}

function createWasteRateProgressCapsule(wasteStatus: CityWasteStatus): Container {
  const width = 186;
  const height = 30;
  const { view, g } = createDarkLegendPill(width, height, 'service-view-waste-rate-bar');
  drawRecycleIcon(g, 18, height / 2, 0.9);

  const trackX = 34;
  const trackY = 9;
  const trackW = width - trackX - 12;
  const trackH = 12;
  const ratio = Math.max(0, Math.min(1, wasteStatus.handlingRateBps / 10_000));
  const sufficient = wasteStatus.handlingRateBps >= 10_000;
  g.roundRect(trackX, trackY, trackW, trackH, trackH / 2)
    .fill(color.parchmentDark)
    .stroke({ color: color.parchmentBorder, width: 1.2 });
  if (ratio > 0) {
    const fillW = Math.max(8, Math.round((trackW - 2) * ratio));
    g.roundRect(trackX + 1, trackY + 1, fillW, trackH - 2, (trackH - 2) / 2).fill(
      sufficient ? color.wasteGreen : color.warningAmber,
    );
  }
  return view;
}

function renderServiceSubRow(params: {
  readonly subLayer: Container;
  readonly update: ServiceViewUpdateParams;
  readonly tabStartX: number;
  readonly tabRowY: number;
  readonly leftX: number;
  readonly callbacks: ServiceViewCallbacks;
}): void {
  const { subLayer, update, tabStartX, tabRowY, leftX, callbacks } = params;
  if (update.mode !== 'service') return;
  SERVICE_SUB_MODE_DEFS.forEach((def, idx) => {
    const btn = createServiceSubTabButton({
      subMode: def.id,
      unlockLevel: def.unlockLevel,
      unlocked: update.cityLevel >= def.unlockLevel,
      selected: def.id === update.serviceSubMode,
      onSelect: callbacks.onSelectServiceSubMode,
      onLocked: callbacks.onLockedSubMode,
    });
    btn.position.set(tabStartX + idx * (TAB_DIAMETER + TAB_GAP), tabRowY);
    subLayer.addChild(btn);
  });
  if (update.serviceSubMode === 'waste') {
    const bar = createWasteRateProgressCapsule(update.wasteStatus);
    bar.position.set(leftX, tabRowY + TAB_DIAMETER + space.s);
    subLayer.addChild(bar);
  }
}

function buildServiceViewRenderKey(
  params: ServiceViewUpdateParams,
  metrics: UiLayoutMetrics,
): string {
  return [
    params.mode,
    params.serviceSubMode,
    params.cityLevel,
    params.wasteStatus.handlingRateBps,
    params.wasteStatus.handledPopulation,
    params.wasteStatus.totalCapacity,
    metrics.width,
    metrics.height,
    metrics.top,
    metrics.bottom,
    metrics.capsuleBottom,
  ].join('|');
}

/** 创建 F2 / F2a / F2b / F3 / F5 / F6 数据视图 UI（顶栏返回与视图名、无资金、分项/图例/垃圾率条）。 */
export function createServiceViewUi(
  metrics: UiLayoutMetrics,
  callbacks: ServiceViewCallbacks,
): ServiceViewHandle {
  const view = new Container();
  view.label = 'service-view-root';
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;

  const backBtn = createServiceViewBackButton(callbacks.onBack);
  backBtn.position.set(leftX, topY);
  const titleLayer = new Container();
  const subLayer = new Container();
  const legendLayer = new Container();
  view.addChild(backBtn, titleLayer, subLayer, legendLayer);

  const tabRowY = Math.max(
    topY + size.backButton + space.s,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : 0,
  );
  const totalTabsW =
    SERVICE_SUB_MODE_DEFS.length * TAB_DIAMETER + (SERVICE_SUB_MODE_DEFS.length - 1) * TAB_GAP;
  const tabStartX = Math.max(space.s, Math.round((metrics.width - totalTabsW) / 2));

  let lastRenderKey: string | null = null;

  return {
    view,
    update(params) {
      const renderKey = buildServiceViewRenderKey(params, metrics);
      if (renderKey === lastRenderKey) return;
      lastRenderKey = renderKey;

      for (const c of titleLayer.removeChildren()) c.destroy({ children: true });
      for (const c of subLayer.removeChildren()) c.destroy({ children: true });
      for (const c of legendLayer.removeChildren()) c.destroy({ children: true });

      const titlePill = createServiceViewTitlePill(params.mode, callbacks.onPressTitlePill);
      titlePill.position.set(
        leftX + size.backButton + space.s,
        topY + Math.round((size.backButton - size.topBarHeight) / 2),
      );
      titleLayer.addChild(titlePill);
      renderServiceSubRow({ subLayer, update: params, tabStartX, tabRowY, leftX, callbacks });

      const legend = createDataViewLegendCapsule(params.mode, params.serviceSubMode);
      if (legend) {
        const legendH = params.mode === 'satisfaction' ? 42 : 34;
        legend.position.set(space.m, metrics.height - metrics.bottom - legendH - space.m);
        legendLayer.addChild(legend);
      }
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
