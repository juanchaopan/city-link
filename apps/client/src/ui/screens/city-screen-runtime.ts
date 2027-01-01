/** 主界面各部分共用的状态、图层和只读汇总。 */

import type {
  CityPopulationSummary,
  CitySatisfactionBreakdown,
  CitySimState,
  CityWasteStatus,
} from '@city-link/sim';
import { Container, Graphics } from 'pixi.js';
import type { BorderController } from '../../game/border-controller';
import type { FreightViewSubMode, ServiceViewSubMode } from '../../game/build-catalog';
import type { EconomyController, EconomyOverlayCategory } from '../../game/economy-controller';
import { computeGameClock, type GameClockSnapshot } from '../../game/game-clock';
import type { LevelController } from '../../game/level-controller';
import type { MailController } from '../../game/mail-controller';
import type { OnboardingController } from '../../game/onboarding-controller';
import type { RewardedAdController } from '../../game/rewarded-ad-controller';
import type { SocialMapController } from '../../game/social-map-controller';
import type { CityScreenState } from '../../game/start-flow';
import type { CityMapView } from '../../render/city-map-view';
import type { PopulationViewMode } from '../../render/population-overlay';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import type { OverlayStack } from '../overlay';
import { tokens } from '../tokens';
import type { AdPendingFxHandle } from './ad-pending-fx';
import type { CityBuildHostHandle } from './city-build-host';
import type { CityHudHandle } from './city-hud';
import type { EconomyViewHandle } from './economy-view';
import type { LevelUpRitualHandle } from './level-up-ritual';
import type { MyCityFlowHost } from './my-city-flow-host';
import type { NameInputModalHandle } from './name-input-card';
import type { OnboardingOverlayHandle } from './onboarding-overlay';
import { buildFallbackPopulationSummary } from './population-card';
import type { PopulationViewEntrySource, PopulationViewHandle } from './population-view';
import { buildFallbackSatisfactionBreakdown } from './satisfaction-card';
import type {
  ActiveServiceDataViewMode,
  DataViewEntrySource,
  ServiceViewHandle,
} from './service-views';
import type { SocialMapFlowHost } from './social-map-flow-host';
import type { TrafficFlowController } from './traffic-flow-view';
import type { UiLayoutMetrics } from './types';

export interface CityScreenLayers {
  readonly view: Container;
  readonly backdrop: Graphics;
  readonly mapLayer: Container;
  readonly onboardingMapLayer: Container;
  readonly hudLayer: Container;
  readonly offlineCatchUpLayer: Container;
  readonly populationViewLayer: Container;
  readonly serviceViewLayer: Container;
  readonly economyViewLayer: Container;
  readonly trafficFlowLayer: Container;
  readonly adPendingFxLayer: Container;
  readonly offlineCollectFxLayer: Container;
  readonly onboardingHudLayer: Container;
  readonly ritualLayer: Container;
  readonly offlineCardLayer: Container;
  readonly myCityFlowLayer: Container;
  readonly socialMapLayer: Container;
  readonly s2Layer: Container;
}

/** F7 货运叠加层缓存签名：未变时跳过重建与 setFreightViewModel。 */
export interface FreightOverlayCacheKey {
  readonly simState: CitySimState;
  readonly serviceViewMode: ActiveServiceDataViewMode | 'none';
  readonly freightSubMode: FreightViewSubMode;
  readonly level: number;
  readonly latestDeliveredGameDate: number;
  readonly tradeDelivered: CitySimState['tradeDelivered'];
  readonly buildingsVersion: number;
  readonly facilitiesVersion: number;
  readonly borderPairs: readonly unknown[] | null;
  readonly neighbors: readonly unknown[];
}

export interface CityScreenRuntime {
  state: CityScreenState;
  clock: GameClockSnapshot;
  hud: CityHudHandle;
  mapView: CityMapView | null;
  buildHost: CityBuildHostHandle | null;
  economyController: EconomyController | null;
  levelController: LevelController | null;
  mailController: MailController | null;
  borderController: BorderController | null;
  onboardingController: OnboardingController | null;
  onboardingOverlay: OnboardingOverlayHandle | null;
  onboardingSkipVisible: boolean;
  adController: RewardedAdController | null;
  socialMapController: SocialMapController | null;
  adPendingFx: AdPendingFxHandle | null;
  adPendingStaticPreview: boolean;
  populationViewMode: PopulationViewMode;
  populationViewSource: PopulationViewEntrySource;
  populationViewUi: PopulationViewHandle | null;
  serviceViewMode: ActiveServiceDataViewMode | 'none';
  serviceViewSubMode: ServiceViewSubMode;
  trafficSubMode: TrafficSubMode;
  freightSubMode: FreightViewSubMode;
  freightReturnTileIndex: number | null;
  serviceViewSource: DataViewEntrySource;
  serviceViewUi: ServiceViewHandle | null;
  economyViewCategory: EconomyOverlayCategory | null;
  economyViewUi: EconomyViewHandle | null;
  levelUpRitual: LevelUpRitualHandle | null;
  myCityFlow: MyCityFlowHost | null;
  socialMapFlow: SocialMapFlowHost | null;
  s2Modal: { readonly target: 'city' | 'nickname'; readonly handle: NameInputModalHandle } | null;
  /** 车流去向（E5），盖在主界面和数据视图上面。 */
  trafficFlow: TrafficFlowController;
  trayFocusActive: boolean;
  clockAccumMs: number;
  lastC1C5SummaryKey: string;
  lastC3SummaryKey: string;
  lastC4SummaryKey: string;
  freightOverlayCache: FreightOverlayCacheKey | null;
  onOfflineGateChanged?: () => void;
  onOnboardingUiChanged?: () => void;
  isOfflineMoneyRollActive?: () => boolean;
  isOfflineInteractionLocked?: () => boolean;
  isOfflineMapInputBlocked?: () => boolean;
}

/** 数据视图和车流去向的控制器都要用到的东西。 */
export interface DataViewDeps {
  readonly rt: CityScreenRuntime;
  readonly metrics: UiLayoutMetrics;
  readonly layers: CityScreenLayers;
  readonly overlayStack: OverlayStack;
}

const FALLBACK_WASTE_STATUS: CityWasteStatus = {
  totalPopulation: 0,
  totalCapacity: 0,
  handledPopulation: 0,
  unhandledPopulation: 0,
  shortfallBps: 0,
  handlingRateBps: 10_000,
  connectedTileCount: 0,
  totalTileCount: 0,
  clusters: [],
};

export function readCityPopulationSummary(rt: CityScreenRuntime): CityPopulationSummary {
  if (rt.buildHost) return rt.buildHost.getPopulationSummary();
  return buildFallbackPopulationSummary(rt.state.city.level, rt.state.population);
}

export function readCitySatisfactionBreakdown(rt: CityScreenRuntime): CitySatisfactionBreakdown {
  if (rt.buildHost) return rt.buildHost.getSatisfactionBreakdown();
  return buildFallbackSatisfactionBreakdown(rt.state.satisfactionTier, rt.state.population);
}

export function readCityWasteStatus(rt: CityScreenRuntime): CityWasteStatus {
  if (rt.buildHost) return rt.buildHost.getWasteStatus();
  return FALLBACK_WASTE_STATUS;
}

export function isAnyStandaloneViewOpen(rt: CityScreenRuntime): boolean {
  return (
    rt.populationViewMode !== 'off' ||
    rt.serviceViewMode !== 'none' ||
    rt.economyViewCategory !== null ||
    rt.trafficFlow.isOpen()
  );
}

export function computeCurrentClock(
  state: CityScreenState,
  nowFn?: () => number,
): GameClockSnapshot {
  const nowMs = state.clockNowMs ?? nowFn?.() ?? Date.now();
  return computeGameClock(nowMs + state.serverTimeOffsetMs, state.city.clockOrigin);
}

/** 顶栏、地图、建造宿主和车流去向由主界面随后装上。 */
export function createCityScreenRuntime(
  initialState: CityScreenState,
  nowFn?: () => number,
): CityScreenRuntime {
  return {
    state: initialState,
    clock: computeCurrentClock(initialState, nowFn),
    hud: null as unknown as CityHudHandle,
    mapView: null,
    buildHost: null,
    economyController: null,
    levelController: null,
    mailController: null,
    borderController: null,
    onboardingController: null,
    onboardingOverlay: null,
    onboardingSkipVisible: false,
    adController: null,
    socialMapController: null,
    adPendingFx: null,
    adPendingStaticPreview: false,
    populationViewMode: 'off',
    populationViewSource: 'map',
    populationViewUi: null,
    serviceViewMode: 'none',
    serviceViewSubMode: 'police',
    trafficSubMode: 'all',
    freightSubMode: 'all',
    freightReturnTileIndex: null,
    serviceViewSource: 'map',
    serviceViewUi: null,
    economyViewCategory: null,
    economyViewUi: null,
    levelUpRitual: null,
    myCityFlow: null,
    socialMapFlow: null,
    s2Modal: null,
    trafficFlow: null as unknown as TrafficFlowController,
    trayFocusActive: false,
    clockAccumMs: 0,
    lastC1C5SummaryKey: '',
    lastC3SummaryKey: '',
    lastC4SummaryKey: '',
    freightOverlayCache: null,
  };
}

export function createCityScreenLayers(metrics: UiLayoutMetrics): CityScreenLayers {
  const createLayer = (label: string) => {
    const layer = new Container();
    layer.label = label;
    return layer;
  };
  return {
    view: createLayer('city-screen-root'),
    backdrop: new Graphics()
      .rect(0, 0, metrics.width, metrics.height)
      .fill(tokens.color.mapBackdrop),
    mapLayer: createLayer('city-map-layer'),
    onboardingMapLayer: createLayer('city-onboarding-map-layer'),
    hudLayer: createLayer('city-hud-layer'),
    offlineCatchUpLayer: createLayer('city-offline-catchup-layer'),
    populationViewLayer: createLayer('city-population-view-layer'),
    serviceViewLayer: createLayer('city-service-view-layer'),
    economyViewLayer: createLayer('city-economy-view-layer'),
    trafficFlowLayer: createLayer('city-traffic-flow-layer'),
    adPendingFxLayer: createLayer('city-ad-pending-fx-layer'),
    offlineCollectFxLayer: createLayer('city-offline-collect-fx-layer'),
    onboardingHudLayer: createLayer('city-onboarding-hud-layer'),
    ritualLayer: createLayer('city-level-up-ritual-layer'),
    offlineCardLayer: createLayer('city-offline-card-layer'),
    myCityFlowLayer: createLayer('city-my-city-flow-layer'),
    socialMapLayer: createLayer('city-social-map-layer'),
    s2Layer: createLayer('city-s2-forced-rename-layer'),
  };
}
