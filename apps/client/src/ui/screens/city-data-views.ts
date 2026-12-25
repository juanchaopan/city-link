/** 主界面上的数据视图（F1 到 F8）和车流去向（E5）：打开、切换、关上，以及返回到哪。 */

import type { Container } from 'pixi.js';
import type { ServiceViewSubMode } from '../../game/build-catalog';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import type { OverlayStack } from '../overlay';
import {
  type CityScreenRuntime,
  type DataViewDeps,
  isAnyStandaloneViewOpen,
  readCityPopulationSummary,
  readCityWasteStatus,
} from './city-screen-runtime';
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
  readonly source?: DataViewEntrySource;
  readonly frozenTimeMs?: number | null;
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

/** 没开数据视图，也不在建造或拆除时，才显示主界面的顶栏和底栏。 */
function syncHudVisibility(rt: CityScreenRuntime, hudLayer: Container): void {
  const mode = rt.buildHost?.buildController.getMode() ?? 'idle';
  hudLayer.visible = !isAnyStandaloneViewOpen(rt) && (mode === 'idle' || mode === 'tray');
}

const SOURCE_CARD_IDS: Readonly<Record<Exclude<DataViewEntrySource, 'map'>, string>> = {
  c3: 'population',
  c4: 'satisfaction',
  'view-tray': 'view',
};

function reopenViewSourceOverlay(source: DataViewEntrySource, overlayStack: OverlayStack): void {
  if (source !== 'map')
    overlayStack.openPrimary({ kind: 'mini-card', id: SOURCE_CARD_IDS[source] });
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
): void {
  rt.buildHost?.dismissOverlay();
  syncHudVisibility(rt, layers.hudLayer);
  if (returnToSource) reopenViewSourceOverlay(source, overlayStack);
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

function closeServiceView(deps: DataViewDeps, returnToSource: boolean): void {
  const { rt, layers } = deps;
  if (rt.serviceViewMode === 'none') return;
  const source = rt.serviceViewSource;
  rt.serviceViewMode = 'none';
  rt.serviceViewSource = 'map';
  rt.serviceViewUi?.destroy();
  rt.serviceViewUi = null;
  layers.serviceViewLayer.removeChildren();
  rt.mapView?.setDataView('none');
  rt.mapView?.setServiceOverlayFrozenTime(null);
  finishClosing(deps, source, returnToSource);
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
  rt.serviceViewUi?.update({
    mode: rt.serviceViewMode,
    serviceSubMode: rt.serviceViewSubMode,
    trafficSubMode: rt.trafficSubMode,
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
      const { source = 'map', trafficSubMode = 'all', frozenTimeMs } = options;
      rt.serviceViewMode = mode;
      rt.serviceViewSubMode =
        options.serviceSubMode ?? (mode === 'service' ? 'police' : rt.serviceViewSubMode);
      rt.trafficSubMode = trafficSubMode;
      rt.serviceViewSource = source;
      layers.hudLayer.visible = false;
      applyServiceViewToMap(rt);
      if (frozenTimeMs !== undefined) rt.mapView?.setServiceOverlayFrozenTime(frozenTimeMs);
      rt.serviceViewUi ??= mountServiceViewUi(deps, close);
      refreshServiceViewUi(rt);
    },
    close,
    refresh: () => {
      refreshServiceViewUi(rt);
    },
  };
}

/** 创建人口视图和服务类视图的控制器；同一时间只开一个。 */
export function createDataViewControllers(deps: DataViewDeps): {
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
} {
  return {
    popViewCtrl: createPopulationViewController(deps, () => {
      closeServiceView(deps, false);
    }),
    serviceViewCtrl: createServiceDataViewController(deps, () => {
      closePopulationView(deps, false);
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
    },
    onClosed: () => {
      applyServiceViewToMap(rt);
      if (rt.populationViewMode !== 'off') rt.mapView?.setPopulationViewMode(rt.populationViewMode);
      setViewLayersVisible(true);
    },
  });
}
