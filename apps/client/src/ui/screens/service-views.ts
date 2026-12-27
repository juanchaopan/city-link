/** 数据视图的界面：顶栏返回和视图名、分项按钮、图例和垃圾处理率。 */

import type { CityWasteStatus } from '@city-link/sim';
import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type {
  DataViewMode,
  FreightViewSubMode,
  ServiceViewSubMode,
} from '../../game/build-catalog';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import { createTopBarBackButton, resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import {
  createDataViewLegend,
  createWasteRateBar,
  type DataViewLegendTarget,
} from './data-view-legend';
import {
  createDataViewTabRow,
  FREIGHT_TABS,
  SERVICE_TABS,
  TAB_DIAMETER,
  TRAFFIC_TABS,
} from './data-view-tabs';
import {
  drawCommuteClockCarIcon,
  drawFreightBoxIcon,
  drawMetroIcon,
  drawPillarHallIcon,
  drawTreeIcon,
  drawUtilitiesTriIcon,
} from './service-icons';
import type { UiLayoutMetrics } from './types';
import { drawSatisfactionFaceGlyph } from './zone-icons';

const { color, fontSize, size, space } = tokens;

/** 顶栏带返回和视图名的数据视图（不含 `'none'` 与独立的 `'population'`）。 */
export type ActiveServiceDataViewMode = Exclude<DataViewMode, 'none' | 'population'>;

/** 进入数据视图的来源层，用于左上角返回准确回到上一层。 */
export type DataViewEntrySource = 'c3' | 'c4' | 'view-tray' | 'e2' | 'map';

interface ViewTitle {
  readonly text: string;
  readonly drawIcon: (g: Graphics, cx: number, cy: number) => void;
}

const VIEW_TITLES: Readonly<Record<ActiveServiceDataViewMode, ViewTitle>> = {
  service: {
    text: '公共服务',
    drawIcon: (g, cx, cy) => {
      drawPillarHallIcon(g, cx, cy, 0.9);
    },
  },
  utilities: {
    text: '水电燃气',
    drawIcon: (g, cx, cy) => {
      drawUtilitiesTriIcon(g, cx, cy, 0.84);
    },
  },
  satisfaction: {
    text: '满意度',
    drawIcon: (g, cx, cy) => {
      drawSatisfactionFaceGlyph(g, cx, cy, 10, 'good');
    },
  },
  environment: {
    text: '环境',
    drawIcon: (g, cx, cy) => {
      drawTreeIcon(g, cx, cy, 0.95);
    },
  },
  traffic: {
    text: '交通',
    drawIcon: (g, cx, cy) => {
      drawCommuteClockCarIcon(g, cx, cy, 1, false);
    },
  },
  metro: {
    text: '地铁',
    drawIcon: (g, cx, cy) => {
      g.circle(cx, cy, 11).fill(color.textPrimary);
      drawMetroIcon(g, cx, cy + 0.5, 0.95);
    },
  },
  freight: {
    text: '货运',
    drawIcon: (g, cx, cy) => {
      drawFreightBoxIcon(g, cx, cy, 0.96);
    },
  },
};

export interface ServiceViewCallbacks {
  readonly onBack: () => void;
  readonly onPressTitlePill: () => void;
  readonly onSelectServiceSubMode: (subMode: ServiceViewSubMode) => void;
  readonly onSelectTrafficSubMode?: (subMode: TrafficSubMode) => void;
  readonly onSelectFreightSubMode?: (subMode: FreightViewSubMode) => void;
  readonly onLockedSubMode?: (requiredLevel: number) => void;
}

export interface ServiceViewUpdateParams {
  readonly mode: ActiveServiceDataViewMode;
  readonly serviceSubMode: ServiceViewSubMode;
  /** 不写就是“全部”。 */
  readonly trafficSubMode?: TrafficSubMode;
  /** F7 货运分项；不写就是“全部”。 */
  readonly freightSubMode?: FreightViewSubMode;
  readonly cityLevel: number;
  readonly wasteStatus: CityWasteStatus;
}

export interface ServiceViewHandle {
  readonly view: Container;
  update(params: ServiceViewUpdateParams): void;
  destroy(): void;
}

/** 数据视图里当前看的是哪个视图、哪个分项。 */
export function resolveLegendTarget(
  mode: ActiveServiceDataViewMode,
  serviceSubMode: ServiceViewSubMode,
  trafficSubMode: TrafficSubMode,
): DataViewLegendTarget {
  if (mode === 'service') return { mode, serviceSubMode };
  if (mode === 'traffic') return { mode, trafficSubMode };
  return { mode };
}

function createTitlePill(mode: ActiveServiceDataViewMode, onPress: () => void): ButtonContainer {
  const title = VIEW_TITLES[mode];
  const label = createText(
    `${title.text} ▾`,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const pillH = size.topBarHeight;
  const pillW = Math.max(122, Math.ceil(label.width) + 54);
  const g = new Graphics()
    .roundRect(0, 0, pillW, pillH, pillH / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  title.drawIcon(g, 24, pillH / 2);
  label.anchor.set(0, 0.5);
  label.position.set(44, pillH / 2);
  const visual = new Container();
  visual.addChild(g, label);

  const button = new ButtonContainer(visual);
  button.label = 'service-view-title-pill';
  button.hitArea = new Rectangle(0, -3, pillW, size.minTouch);
  stopPointerDown(button);
  button.onPress.connect(onPress);
  return button;
}

function createTabRow(
  params: ServiceViewUpdateParams,
  screenWidth: number,
  callbacks: ServiceViewCallbacks,
): Container | null {
  const shared = {
    cityLevel: params.cityLevel,
    screenWidth,
    onLocked: (unlockLevel: number) => {
      callbacks.onLockedSubMode?.(unlockLevel);
    },
  };
  if (params.mode === 'service') {
    return createDataViewTabRow({
      ...shared,
      tabs: SERVICE_TABS,
      selected: params.serviceSubMode,
      onSelect: callbacks.onSelectServiceSubMode,
    });
  }
  if (params.mode === 'traffic') {
    return createDataViewTabRow({
      ...shared,
      tabs: TRAFFIC_TABS,
      selected: params.trafficSubMode ?? 'all',
      onSelect: (subMode) => {
        callbacks.onSelectTrafficSubMode?.(subMode);
      },
    });
  }
  if (params.mode === 'freight') {
    return createDataViewTabRow({
      ...shared,
      tabs: FREIGHT_TABS,
      selected: params.freightSubMode ?? 'all',
      onSelect: (subMode) => {
        callbacks.onSelectFreightSubMode?.(subMode);
      },
    });
  }
  return null;
}

/** 画面用到的内容；没有变化时不重建按钮。 */
function buildRenderKey(params: ServiceViewUpdateParams): string {
  const { wasteStatus } = params;
  return [
    params.mode,
    params.serviceSubMode,
    params.trafficSubMode,
    params.freightSubMode,
    params.cityLevel,
    wasteStatus.handlingRateBps,
    wasteStatus.handledPopulation,
    wasteStatus.totalCapacity,
  ].join('|');
}

/** 创建数据视图的界面；这时没有主界面的顶栏和资金。 */
export function createServiceViewUi(
  metrics: UiLayoutMetrics,
  callbacks: ServiceViewCallbacks,
): ServiceViewHandle {
  const view = new Container();
  view.label = 'service-view-root';
  const topY = resolveTopBarY(metrics);
  const leftX = space.s + 2;
  const tabRowY = Math.max(
    topY + size.backButton + space.s,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + space.s : 0,
  );

  const backButton = createTopBarBackButton('service-view-back', callbacks.onBack);
  backButton.position.set(leftX, topY);
  const contentLayer = new Container();
  view.addChild(backButton, contentLayer);
  let lastRenderKey: string | null = null;

  return {
    view,
    update(params) {
      const renderKey = buildRenderKey(params);
      if (renderKey === lastRenderKey) return;
      lastRenderKey = renderKey;
      for (const child of contentLayer.removeChildren()) child.destroy({ children: true });

      const titlePill = createTitlePill(params.mode, callbacks.onPressTitlePill);
      titlePill.position.set(
        leftX + size.backButton + space.s,
        topY + Math.round((size.backButton - size.topBarHeight) / 2),
      );
      contentLayer.addChild(titlePill);

      const tabRow = createTabRow(params, metrics.width, callbacks);
      if (tabRow) {
        tabRow.y = tabRowY;
        contentLayer.addChild(tabRow);
      }
      if (params.mode === 'service' && params.serviceSubMode === 'waste') {
        const bar = createWasteRateBar(params.wasteStatus);
        bar.position.set(leftX, tabRowY + TAB_DIAMETER + space.s);
        contentLayer.addChild(bar);
      }
      const legend = createDataViewLegend(
        resolveLegendTarget(params.mode, params.serviceSubMode, params.trafficSubMode ?? 'all'),
        metrics,
      );
      if (legend) contentLayer.addChild(legend);
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
