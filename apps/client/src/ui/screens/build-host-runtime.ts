/** 建造宿主各部分共用的状态，以及气泡和轻提示的挂载。 */

import type { BorderPortKind } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { BorderController } from '../../game/border-controller';
import type {
  BuildController,
  BuildInteractionMode,
  BuildSyncSink,
} from '../../game/build-controller';
import type { CitySimSession, ReadonlyRoadRenderSnapshot } from '../../game/city-sim-bridge';
import type { HelpPageId } from '../../game/help-catalog';
import type { LevelController } from '../../game/level-controller';
import type { OnboardingController } from '../../game/onboarding-controller';
import type { RewardedAdController } from '../../game/rewarded-ad-controller';
import type { CityScreenState, SatisfactionTier } from '../../game/start-flow';
import type { TrafficFlowRequest } from '../../game/traffic-flow-request';
import type { CityMapView } from '../../render/city-map-view';
import { TILE_H } from '../../render/map-camera';
import { type BubbleOverlayHandle, createBubbleOverlay } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { ConstructionBubbleContentHandle } from './build-bubbles';
import type { BuildHostBorderBridge } from './build-host-border-types';
import type { BuildModeUiHandle } from './build-mode-ui';
import type { BuildTrayHandle } from './build-tray';
import type { HoldButtonHandle } from './hold-button';
import type { UiLayoutMetrics } from './types';
import type { UndoCountdownHandle } from './undo-countdown';

const { color, fontSize, space } = tokens;

const TOAST_DURATION_MS = 2_400;

export interface CityBuildHostCallbacks {
  readonly onModeOrStateChanged: (patch: {
    readonly mode: BuildInteractionMode;
    readonly moneyFen?: number;
    readonly population?: number;
    readonly satisfactionTier?: SatisfactionTier;
    readonly xp?: number;
    readonly xpTotal?: number;
    readonly canLevelUp?: boolean;
    readonly netIncomeNegative?: boolean;
    readonly hasNewBuildCards: boolean;
  }) => void;
  readonly isStandaloneDataViewOpen?: () => boolean;
  readonly onPressMoney?: () => void;
  readonly onSpeedUpRequest?: (constructionId: number) => void;
  /** 看车流去向（E5）；`tileIndex` 是气泡所在的格子。 */
  readonly onTrafficInspect?: (request: TrafficFlowRequest, tileIndex: number) => void;
  /** 从 E2 邻居头像进入 F7 货运视图，并记住气泡格索引以支持返回栈回到原 E2。 */
  readonly onOpenFreightViewFromBuilding?: (buildingId: number, tileIndex: number) => void;
  readonly onSimSnapshotUpdated?: (snapshot: ReadonlyRoadRenderSnapshot) => void;
  readonly onTransportHubBuilt?: (hubKind: 'river_port' | 'rail_freight_station') => void;
  readonly onMoneyFloat?: (text: string) => void;
  readonly onOpenHelp?: (pageId: HelpPageId) => void;
  readonly onOfflineGateChanged?: () => void;
  readonly onOnboardingUiChanged?: () => void;
}

export interface CityBuildHostOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialState: CityScreenState;
  readonly terrain: TerrainData;
  readonly simSession?: CitySimSession;
  readonly levelController?: LevelController;
  readonly borderController?: BorderController;
  readonly onboardingController?: OnboardingController;
  readonly adController?: RewardedAdController;
  readonly buildController?: BuildController;
  readonly syncSink?: BuildSyncSink;
  readonly frozenSim?: boolean;
  readonly now?: () => number;
  readonly callbacks: CityBuildHostCallbacks;
}

type MapBubbleKind =
  | 'construction'
  | 'demolish'
  | 'border_port'
  | 'road'
  | 'intersection'
  | 'facility'
  | 'building'
  | 'farm'
  | 'empty_zone'
  | 'rail'
  | 'transit_stop';

interface ActiveMapBubble {
  readonly kind: MapBubbleKind;
  readonly tileX: number;
  readonly tileY: number;
  readonly elevated: boolean;
  readonly content: Container;
  readonly width: number;
  readonly height: number;
  readonly overlay: BubbleOverlayHandle;
  readonly construction?: {
    readonly id: number;
    readonly content: ConstructionBubbleContentHandle;
  };
  readonly borderPort?: {
    readonly pairId: string;
    readonly kind: BorderPortKind;
    readonly connectEnabled: boolean;
  };
  /** 气泡里要按住才生效的按钮。 */
  readonly hold?: Pick<HoldButtonHandle, 'step' | 'cancelHold'>;
}

interface StrokeDragState {
  mode: 'none' | 'stroke' | 'handle';
  handleIdx: number;
  handleRole: 'start' | 'end' | 'joint';
  appended: boolean;
}

interface ToastState {
  readonly layer: Container;
  remainingMs: number;
}

export interface BuildHostRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly simSession: CitySimSession;
  readonly levelController?: LevelController;
  readonly borderController?: BorderController;
  readonly onboardingController?: OnboardingController;
  readonly adController?: RewardedAdController;
  borderBridge: BuildHostBorderBridge | null;
  buildController: BuildController;
  readonly syncSink?: BuildSyncSink;
  readonly callbacks: CityBuildHostCallbacks;
  readonly frozenSim: boolean;
  readonly nowFn: () => number;
  readonly trayAndModeLayer: Container;
  readonly bubbleLayer: Container;
  readonly undoLayer: Container;
  modeUi: BuildModeUiHandle;
  undoBtn: UndoCountdownHandle;
  readonly toast: ToastState;
  readonly strokeDrag: StrokeDragState;
  cityState: CityScreenState;
  mapView: CityMapView | null;
  tray: BuildTrayHandle | null;
  activeBubble: ActiveMapBubble | null;
  syncedNonEmptySim: boolean;
  lastSyncedSimVersion: number;
  lastProgressRingRefreshMs: number;
  hadActiveFlashes: boolean;
  inStepFrame: boolean;
  inUndo: boolean;
  disposed: boolean;
  lastKnownSimMoney: number;
  lastKnownSimPopulation: number;
  lastKnownSimSatisfaction: SatisfactionTier;
  lastKnownSimXp: number;
  lastKnownSimXpTotal: number;
  lastKnownSimCanLevelUp: boolean;
  lastKnownSimNetIncomeNegative: boolean;
  initialLivePopSynced: boolean;
  initialLiveEconomySynced: boolean;
  lastUndoVisibleKey: string;
}

export function resolveSimNowMs(rt: BuildHostRuntime): number {
  return rt.cityState.clockNowMs ?? rt.nowFn() + rt.cityState.serverTimeOffsetMs;
}

/** 屏幕上方冒一句话，过一会儿自己消失。 */
export function showToastMessage(rt: BuildHostRuntime, message: string): void {
  if (rt.disposed) return;
  for (const child of rt.toast.layer.removeChildren()) child.destroy({ children: true });
  const text = createText(
    message,
    { fill: color.goldBright, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(text.width) + space.xl;
  const h = 34;
  const pill = new Container();
  pill.label = 'build-toast-pill';
  pill.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, h / 2)
      .fill({ color: color.navyDark, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.6 }),
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(w / 2, h / 2);
  pill.addChild(text);
  pill.position.set(Math.round((rt.metrics.width - w) / 2), Math.round(rt.metrics.height * 0.22));
  rt.toast.layer.addChild(pill);
  rt.toast.remainingMs = TOAST_DURATION_MS;
}

export function stepToastFade(toast: ToastState, deltaMs: number): void {
  if (toast.remainingMs <= 0) return;
  toast.remainingMs = Math.max(0, toast.remainingMs - Math.max(0, deltaMs));
  if (toast.remainingMs === 0) {
    for (const child of toast.layer.removeChildren()) child.destroy({ children: true });
  }
}

function clearMapSelectionHighlights(mapView: CityMapView | null): void {
  if (!mapView) return;
  mapView.setSelectedBuilding(null);
  mapView.setSelectedFacility(null);
  mapView.setSelectedJunction(null);
  mapView.setHighlightedEmptyZoneTiles(null);
  mapView.setSelectedTransitLine(null);
  mapView.setHubFlowHighlight(null);
}

function teardownActiveBubble(
  rt: BuildHostRuntime,
  options: { readonly notifyUi: boolean; readonly notifyBorderCleared: boolean },
): void {
  clearMapSelectionHighlights(rt.mapView);
  if (!rt.activeBubble) return;
  const wasBorderPort = rt.activeBubble.kind === 'border_port';
  rt.activeBubble.overlay.destroy();
  rt.activeBubble = null;
  rt.bubbleLayer.removeChildren();
  if (wasBorderPort && options.notifyBorderCleared) {
    rt.borderBridge?.onActiveBubbleCleared();
  }
  if (options.notifyUi) {
    rt.callbacks.onOfflineGateChanged?.();
    rt.callbacks.onOnboardingUiChanged?.();
  }
}

/** 关掉气泡，地图上跟着它的高亮也一起去掉。 */
export function clearActiveBubble(rt: BuildHostRuntime): void {
  teardownActiveBubble(rt, { notifyUi: true, notifyBorderCleared: true });
}

function getSafeTopPx(metrics: UiLayoutMetrics): number {
  return Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0);
}

interface AnchoredBubbleParams {
  readonly kind: MapBubbleKind;
  readonly tile: { readonly x: number; readonly y: number };
  readonly elevated?: boolean;
  /** 从 `tile` 的中心往四边各多少格不能被气泡挡住。 */
  readonly reachTiles?: number;
  readonly built: {
    readonly content: Container;
    readonly width: number;
    readonly height: number;
  };
  readonly construction?: ActiveMapBubble['construction'];
  readonly borderPort?: ActiveMapBubble['borderPort'];
  readonly hold?: ActiveMapBubble['hold'];
}

/** 关掉原来的气泡，在一格上打开新的；地图高亮要在这之后设置。 */
export function mountAnchoredBubble(rt: BuildHostRuntime, params: AnchoredBubbleParams): void {
  const isBorderPort = params.kind === 'border_port';
  teardownActiveBubble(rt, { notifyUi: false, notifyBorderCleared: !isBorderPort });
  const {
    kind,
    tile,
    elevated = false,
    reachTiles = 0,
    built,
    construction,
    borderPort,
    hold,
  } = params;
  const anchor = rt.mapView
    ? rt.mapView.tileToScreen(tile.x, tile.y, elevated)
    : { x: rt.metrics.width / 2, y: rt.metrics.height * 0.5 };
  const overlay = createBubbleOverlay({
    content: built.content,
    width: built.width,
    height: built.height,
    anchor,
    viewport: { width: rt.metrics.width, height: rt.metrics.height },
    safeTop: getSafeTopPx(rt.metrics),
    // 正方形占地画成菱形，顶角和底角离中心正好是“半边长 × 一格的高”
    clearance: () => reachTiles * TILE_H * (rt.mapView?.camera.getState().zoom ?? 1),
    instant: rt.frozenSim,
    onOutOfView: () => {
      clearActiveBubble(rt);
    },
  });
  rt.bubbleLayer.addChild(overlay.view);
  rt.activeBubble = {
    kind,
    tileX: tile.x,
    tileY: tile.y,
    elevated,
    content: built.content,
    width: built.width,
    height: built.height,
    overlay,
    ...(construction ? { construction } : {}),
    ...(borderPort ? { borderPort } : {}),
    ...(hold ? { hold } : {}),
  };
  rt.callbacks.onOfflineGateChanged?.();
  if (!isBorderPort) {
    rt.callbacks.onOnboardingUiChanged?.();
  }
}
