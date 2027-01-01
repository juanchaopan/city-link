/** 主界面上的数据视图（F1 到 F8）和车流去向（E5）：打开、切换、关上，以及返回到哪。 */

import type { Container } from 'pixi.js';
import type { FreightViewSubMode, ServiceViewSubMode } from '../../game/build-catalog';
import type { EconomyOverlayCategory, EconomyOverlayData } from '../../game/economy-controller';
import {
  buildFreightViewModel,
  extractFreightBorderPortsFromPairs,
} from '../../game/trade-controller';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import type { OverlayStack } from '../overlay';
import {
  type CityScreenRuntime,
  type DataViewDeps,
  type FreightOverlayCacheKey,
  isAnyStandaloneViewOpen,
  readCityPopulationSummary,
  readCityWasteStatus,
} from './city-screen-runtime';
import { createEconomyViewUi } from './economy-view';
import {
  type ActivePopulationViewMode,
  createPopulationViewUi,
  type PopulationViewEntrySource,
  type PopulationViewHandle,
} from './population-view';
import {
  type ActiveServiceDataViewMode,
  createServiceViewUi,
  type DataViewEntrySource,
  type ServiceViewHandle,
} from './service-views';
import { createTrafficFlowController, type TrafficFlowController } from './traffic-flow-view';

export interface PopulationViewOpenOptions {
  readonly source?: PopulationViewEntrySource;
  readonly frozenTimeMs?: number | null;
}

export interface ServiceDataViewOpenOptions {
  readonly serviceSubMode?: ServiceViewSubMode;
  readonly trafficSubMode?: TrafficSubMode;
  readonly freightSubMode?: FreightViewSubMode;
  readonly source?: DataViewEntrySource;
  readonly returnTileIndex?: number | null;
  readonly frozenTimeMs?: number | null;
  readonly freightAnimationPhase?: number | null;
}

interface DataViewController<Mode, Options> {
  open(mode: Mode, options?: Options): void;
  /** `returnToSource` 时重新打开进来之前的小卡。 */
  close(returnToSource?: boolean): void;
  refresh(): void;
}

export type PopulationViewController = DataViewController<
  ActivePopulationViewMode,
  PopulationViewOpenOptions
>;
export type ServiceDataViewController = DataViewController<
  ActiveServiceDataViewMode,
  ServiceDataViewOpenOptions
>;

export interface EconomyViewController {
  open(category: EconomyOverlayCategory): void;
  close(returnToC1?: boolean): void;
  refresh(): void;
}

/** 没开数据视图，也不在建造或拆除时，才显示主界面的顶栏和底栏。 */
function syncHudVisibility(rt: CityScreenRuntime, hudLayer: Container): void {
  const mode = rt.buildHost?.buildController.getMode() ?? 'idle';
  hudLayer.visible = !isAnyStandaloneViewOpen(rt) && (mode === 'idle' || mode === 'tray');
}

function notifyGatesChanged(rt: CityScreenRuntime): void {
  rt.onOfflineGateChanged?.();
  rt.onOnboardingUiChanged?.();
}

const SOURCE_CARD_IDS: Readonly<Record<Exclude<DataViewEntrySource, 'map' | 'e2'>, string>> = {
  c3: 'population',
  c4: 'satisfaction',
  'view-tray': 'view',
};

function reopenViewSourceOverlay(
  source: DataViewEntrySource,
  overlayStack: OverlayStack,
  rt: CityScreenRuntime,
  returnTileIndex: number | null,
): void {
  if (source === 'e2') {
    if (returnTileIndex !== null) {
      rt.buildHost?.openInspectBubbleAtTile(returnTileIndex);
    }
    return;
  }
  if (source !== 'map') {
    overlayStack.openPrimary({ kind: 'mini-card', id: SOURCE_CARD_IDS[source] });
  }
}

/** 打开数据视图前，关掉小卡、托盘、气泡和车流去向。 */
function dismissOverlaysForDataView({ rt, overlayStack }: DataViewDeps): void {
  rt.trafficFlow.close(false);
  overlayStack.dismissPrimaryOverlay();
  rt.buildHost?.closeTray();
  if (rt.buildHost?.hasBlockingOverlay()) rt.buildHost.dismissOverlay();
}

function finishClosing(
  { rt, layers, overlayStack }: DataViewDeps,
  source: DataViewEntrySource,
  returnToSource: boolean,
  returnTileIndex: number | null = null,
): void {
  rt.buildHost?.dismissOverlay();
  syncHudVisibility(rt, layers.hudLayer);
  if (returnToSource) reopenViewSourceOverlay(source, overlayStack, rt, returnTileIndex);
  notifyGatesChanged(rt);
}

function closePopulationView(deps: DataViewDeps, returnToSource: boolean): void {
  const { rt, layers } = deps;
  if (rt.populationViewMode === 'off') return;
  const source = rt.populationViewSource;
  rt.populationViewMode = 'off';
  rt.populationViewSource = 'map';
  rt.populationViewUi?.destroy();
  rt.populationViewUi = null;
  layers.populationViewLayer.removeChildren();
  rt.mapView?.setPopulationViewMode('off');
  rt.mapView?.setPopulationOverlayFrozenTime(null);
  finishClosing(deps, source, returnToSource);
}

function buildFreightOverlayCacheKey(
  rt: CityScreenRuntime,
  simState: FreightOverlayCacheKey['simState'],
  borderPairs: readonly unknown[] | null,
): FreightOverlayCacheKey {
  return {
    simState,
    serviceViewMode: rt.serviceViewMode,
    freightSubMode: rt.freightSubMode,
    level: simState.level,
    latestDeliveredGameDate: simState.tradeDelivered.latestDeliveredGameDate,
    tradeDelivered: simState.tradeDelivered,
    buildingsVersion: simState.buildingsVersion,
    facilitiesVersion: simState.facilitiesVersion,
    borderPairs,
    neighbors: rt.state.neighbors,
  };
}

function sameFreightOverlayCacheKey(
  a: FreightOverlayCacheKey | null,
  b: FreightOverlayCacheKey,
): boolean {
  if (!a) return false;
  return (Object.keys(b) as (keyof FreightOverlayCacheKey)[]).every((key) => a[key] === b[key]);
}

function syncFreightOverlayToMap(rt: CityScreenRuntime): void {
  if (!rt.mapView) return;
  if (rt.serviceViewMode !== 'freight' || !rt.buildHost) {
    if (rt.freightOverlayCache !== null) {
      rt.freightOverlayCache = null;
      rt.mapView.setFreightViewModel(null);
    }
    return;
  }
  const simSession = rt.buildHost.simSession;
  const simState = simSession.getState();
  const pairs = rt.borderController?.store.get().pairs ?? null;
  const cacheKey = buildFreightOverlayCacheKey(rt, simState, pairs);
  if (sameFreightOverlayCacheKey(rt.freightOverlayCache, cacheKey)) {
    return;
  }
  rt.freightOverlayCache = cacheKey;
  const borderPorts = pairs ? extractFreightBorderPortsFromPairs(pairs) : [];
  const vm = buildFreightViewModel(simState, rt.freightSubMode, borderPorts, rt.state.neighbors, {
    terrain: simSession.getTerrainView(),
    config: simSession.getConfig(),
  });
  rt.mapView.setFreightViewModel(vm);
}

function closeServiceView(deps: DataViewDeps, returnToSource: boolean): void {
  const { rt, layers } = deps;
  if (rt.serviceViewMode === 'none') return;
  const source = rt.serviceViewSource;
  const returnTileIndex = rt.freightReturnTileIndex;
  rt.serviceViewMode = 'none';
  rt.serviceViewSource = 'map';
  rt.freightReturnTileIndex = null;
  rt.freightOverlayCache = null;
  rt.serviceViewUi?.destroy();
  rt.serviceViewUi = null;
  layers.serviceViewLayer.removeChildren();
  rt.mapView?.setDataView('none');
  rt.mapView?.setFreightViewModel(null);
  rt.mapView?.setServiceOverlayFrozenTime(null);
  finishClosing(deps, source, returnToSource, returnTileIndex);
}

function refreshPopulationViewUi(rt: CityScreenRuntime): void {
  if (rt.populationViewMode === 'off') return;
  rt.populationViewUi?.update({
    mode: rt.populationViewMode,
    summary: readCityPopulationSummary(rt),
  });
}

function refreshServiceViewUi(rt: CityScreenRuntime): void {
  if (rt.serviceViewMode === 'none') return;
  if (rt.serviceViewMode === 'freight') syncFreightOverlayToMap(rt);
  rt.serviceViewUi?.update({
    mode: rt.serviceViewMode,
    serviceSubMode: rt.serviceViewSubMode,
    trafficSubMode: rt.trafficSubMode,
    freightSubMode: rt.freightSubMode,
    cityLevel: rt.state.city.level,
    wasteStatus: readCityWasteStatus(rt),
  });
}

/** 两种数据视图的左上角一样：返回回到来处，点视图名打开视图托盘。 */
function createTopBarCallbacks(
  { overlayStack }: DataViewDeps,
  close: (returnToSource: boolean) => void,
) {
  return {
    onBack: () => {
      close(true);
    },
    onPressTitlePill: () => {
      close(false);
      overlayStack.openPrimary({ kind: 'mini-card', id: 'view' });
    },
  };
}

function mountPopulationViewUi(
  deps: DataViewDeps,
  close: (returnToSource: boolean) => void,
): PopulationViewHandle {
  const { rt, metrics, layers } = deps;
  const ui = createPopulationViewUi(metrics, {
    ...createTopBarCallbacks(deps, close),
    onSelectMode: (nextMode) => {
      if (rt.populationViewMode === nextMode) return;
      rt.populationViewMode = nextMode;
      rt.mapView?.setPopulationViewMode(nextMode);
      refreshPopulationViewUi(rt);
    },
  });
  layers.populationViewLayer.addChild(ui.view);
  return ui;
}

function mountServiceViewUi(
  deps: DataViewDeps,
  close: (returnToSource: boolean) => void,
): ServiceViewHandle {
  const { rt, metrics, layers } = deps;
  const ui = createServiceViewUi(metrics, {
    ...createTopBarCallbacks(deps, close),
    onSelectServiceSubMode: (subMode) => {
      if (rt.serviceViewSubMode === subMode) return;
      rt.serviceViewSubMode = subMode;
      if (rt.serviceViewMode === 'service') rt.mapView?.setDataView('service', subMode);
      refreshServiceViewUi(rt);
    },
    onSelectTrafficSubMode: (subMode) => {
      if (rt.trafficSubMode === subMode) return;
      rt.trafficSubMode = subMode;
      rt.mapView?.setTrafficSubMode(subMode);
      refreshServiceViewUi(rt);
    },
    onSelectFreightSubMode: (subMode) => {
      if (rt.freightSubMode === subMode) return;
      rt.freightSubMode = subMode;
      refreshServiceViewUi(rt);
    },
    onLockedSubMode: (requiredLevel) => {
      rt.buildHost?.showNotice(`Lv${String(requiredLevel)} 解锁`);
    },
  });
  layers.serviceViewLayer.addChild(ui.view);
  return ui;
}

function createPopulationViewController(
  deps: DataViewDeps,
  closeOther: () => void,
): PopulationViewController {
  const { rt, layers } = deps;
  const close = (returnToSource = false) => {
    closePopulationView(deps, returnToSource);
  };
  return {
    open(mode, { source = 'map', frozenTimeMs } = {}) {
      closeOther();
      dismissOverlaysForDataView(deps);
      rt.populationViewMode = mode;
      rt.populationViewSource = source;
      layers.hudLayer.visible = false;
      rt.mapView?.setPopulationViewMode(mode);
      if (frozenTimeMs !== undefined) rt.mapView?.setPopulationOverlayFrozenTime(frozenTimeMs);
      rt.populationViewUi ??= mountPopulationViewUi(deps, close);
      refreshPopulationViewUi(rt);
      notifyGatesChanged(rt);
    },
    close,
    refresh: () => {
      refreshPopulationViewUi(rt);
    },
  };
}

/** 把服务类数据视图和分项交给地图。 */
function applyServiceViewToMap(rt: CityScreenRuntime): void {
  rt.mapView?.setDataView(rt.serviceViewMode, rt.serviceViewSubMode);
  rt.mapView?.setTrafficSubMode(rt.trafficSubMode);
  if (rt.serviceViewMode !== 'freight') {
    rt.freightOverlayCache = null;
    rt.mapView?.setFreightViewModel(null);
  }
}

function applyServiceViewFrozenOptions(
  rt: CityScreenRuntime,
  options: ServiceDataViewOpenOptions,
): void {
  const { mapView } = rt;
  if (!mapView) return;
  if (options.frozenTimeMs !== undefined) {
    mapView.setServiceOverlayFrozenTime(options.frozenTimeMs);
  }
  if (options.freightAnimationPhase !== undefined) {
    mapView.setFreightAnimationPhase(options.freightAnimationPhase);
  }
}

function applyOpenServiceViewOptions(
  rt: CityScreenRuntime,
  mode: ActiveServiceDataViewMode,
  options: ServiceDataViewOpenOptions,
): void {
  const source = options.source ?? 'map';
  rt.serviceViewMode = mode;
  rt.serviceViewSubMode =
    options.serviceSubMode ?? (mode === 'service' ? 'police' : rt.serviceViewSubMode);
  rt.trafficSubMode = options.trafficSubMode ?? 'all';
  rt.freightSubMode = options.freightSubMode ?? 'all';
  rt.serviceViewSource = source;
  rt.freightReturnTileIndex = source === 'e2' ? (options.returnTileIndex ?? null) : null;
  applyServiceViewToMap(rt);
  applyServiceViewFrozenOptions(rt, options);
}

function createServiceDataViewController(
  deps: DataViewDeps,
  closeOther: () => void,
): ServiceDataViewController {
  const { rt, layers } = deps;
  const close = (returnToSource = false) => {
    closeServiceView(deps, returnToSource);
  };
  return {
    open(mode, options = {}) {
      closeOther();
      dismissOverlaysForDataView(deps);
      layers.hudLayer.visible = false;
      applyOpenServiceViewOptions(rt, mode, options);
      rt.serviceViewUi ??= mountServiceViewUi(deps, close);
      refreshServiceViewUi(rt);
      notifyGatesChanged(rt);
    },
    close,
    refresh: () => {
      refreshServiceViewUi(rt);
    },
  };
}

function buildFallbackEconomyOverlayData(category: EconomyOverlayCategory): EconomyOverlayData {
  return {
    category,
    kind: category === 'toll' ? 'toll' : category.endsWith('Tax') ? 'income_tax' : 'maintenance',
    title: category === 'toll' ? '过路费' : '经济明细',
    totalHourlyAmount: 0,
    maxItemAmount: 0,
    buildings: [],
    objects: [],
    emptyMessage:
      category === 'toll' ? '当前暂无过路费收入（地区货运开通后展示）' : '暂无相关收支贡献',
  };
}

function closeEconomyView(deps: DataViewDeps, returnToC1: boolean): void {
  const { rt, layers, overlayStack } = deps;
  if (rt.economyViewCategory === null) return;
  rt.economyViewCategory = null;
  rt.economyViewUi?.destroy();
  rt.economyViewUi = null;
  layers.economyViewLayer.removeChildren();
  rt.mapView?.setEconomyOverlay(null);
  rt.buildHost?.dismissOverlay();
  syncHudVisibility(rt, layers.hudLayer);
  if (returnToC1) {
    overlayStack.openPrimary({ kind: 'mini-card', id: 'money' });
  }
  notifyGatesChanged(rt);
}

function createEconomyViewController(
  deps: DataViewDeps,
  closeOthers: () => void,
): EconomyViewController {
  const { rt, metrics, layers } = deps;
  let lastOverlayData: EconomyOverlayData | null = null;
  const close = (returnToC1 = false) => {
    lastOverlayData = null;
    closeEconomyView(deps, returnToC1);
  };
  const refresh = () => {
    if (!rt.economyViewCategory) return;
    const data =
      rt.economyController?.getEconomyOverlayData(rt.economyViewCategory) ??
      (lastOverlayData?.category === rt.economyViewCategory
        ? lastOverlayData
        : buildFallbackEconomyOverlayData(rt.economyViewCategory));
    if (data === lastOverlayData) return;
    lastOverlayData = data;
    rt.mapView?.setEconomyOverlay(data);
    rt.economyViewUi?.update(data);
  };
  return {
    open(category) {
      closeOthers();
      dismissOverlaysForDataView(deps);
      lastOverlayData = null;
      rt.economyViewCategory = category;
      layers.hudLayer.visible = false;
      if (category === 'toll') {
        rt.mapView?.flyToOverview();
      }
      if (!rt.economyViewUi) {
        rt.economyViewUi = createEconomyViewUi(metrics, {
          onBack: () => {
            close(true);
          },
        });
        layers.economyViewLayer.addChild(rt.economyViewUi.view);
      }
      refresh();
      notifyGatesChanged(rt);
    },
    close,
    refresh,
  };
}

/** 创建人口视图、服务类视图与经济着色视图的控制器；同一时间只开一个。 */
export function createDataViewControllers(deps: DataViewDeps): {
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
  readonly economyViewCtrl: EconomyViewController;
} {
  return {
    popViewCtrl: createPopulationViewController(deps, () => {
      closeServiceView(deps, false);
      closeEconomyView(deps, false);
    }),
    serviceViewCtrl: createServiceDataViewController(deps, () => {
      closePopulationView(deps, false);
      closeEconomyView(deps, false);
    }),
    economyViewCtrl: createEconomyViewController(deps, () => {
      closePopulationView(deps, false);
      closeServiceView(deps, false);
    }),
  };
}

/** 创建车流去向的控制器；关上以后回到打开前的数据视图。 */
export function createCityTrafficFlow(
  deps: DataViewDeps,
  isFrozen: boolean,
): TrafficFlowController {
  const { rt, metrics, layers, overlayStack } = deps;
  const setViewLayersVisible = (isVisible: boolean) => {
    layers.populationViewLayer.visible = isVisible;
    layers.serviceViewLayer.visible = isVisible;
    layers.economyViewLayer.visible = isVisible;
    syncHudVisibility(rt, layers.hudLayer);
  };
  return createTrafficFlowController({
    metrics,
    layer: layers.trafficFlowLayer,
    getMapView: () => rt.mapView,
    getBuildHost: () => rt.buildHost,
    isFrozen,
    onOpened: () => {
      overlayStack.dismissPrimaryOverlay();
      setViewLayersVisible(false);
      notifyGatesChanged(rt);
    },
    onClosed: () => {
      applyServiceViewToMap(rt);
      if (rt.populationViewMode !== 'off') rt.mapView?.setPopulationViewMode(rt.populationViewMode);
      setViewLayersVisible(true);
      notifyGatesChanged(rt);
    },
  });
}
