/**
 * 主界面（B1）与城市结束屏（K1）接入我的城市子导航（J1/I3b/J2/J2-Demo/J3/J4/K2）、
 * S2 违规强制改名卡片与画质设置响应的桥接模块。
 */

import type { MyCitySummary } from '@city-link/protocol';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import {
  createCityEndedScreen as buildCityEndedScreen,
  type CityEndedScreenActions,
  type CityEndedScreenView,
} from './city-ended-screen';
import { resolveConnectionStatus } from './city-hud';
import type { CityScreenLayers, CityScreenRuntime } from './city-screen-runtime';
import { createForcedRenameModal } from './forced-rename-modal';
import {
  createMyCityFlowHost,
  type MyCityFlowContext,
  type MyCityFlowHost,
} from './my-city-flow-host';
import { formatNameSubmitError } from './name-input-card';
import type { StartFlowUiActions, UiLayoutMetrics } from './types';

export type MyCityWiringActions = Pick<
  StartFlowUiActions,
  | 'myCityController'
  | 'getMyCityController'
  | 'clientSettingsStore'
  | 'getClientSettingsStore'
  | 'notifySubscribeController'
  | 'getNotifySubscribeController'
  | 'adController'
  | 'getRewardedAdController'
  | 'onRequestCustomTextInput'
  | 'onDismissTextInput'
  | 'frozenSim'
>;

function pickMyCityController(actions: MyCityWiringActions) {
  return actions.myCityController ?? actions.getMyCityController?.();
}

function pickSettingsStore(actions: MyCityWiringActions) {
  return actions.clientSettingsStore ?? actions.getClientSettingsStore?.();
}

function buildActiveSummaryFromState(state: CityScreenState): MyCitySummary {
  const c = state.city;
  return {
    cityId: c.cityId,
    name: c.name,
    nameStatus: state.nameStatus ?? c.nameStatus,
    nameChangedAt: state.nameChangedAt ?? c.nameChangedAt ?? null,
    level: c.level,
    population: state.population,
    regionName: c.regionName,
    climate: c.climate,
    ...(c.visitFile ? { visitFile: c.visitFile } : {}),
    terrainFileId: c.terrainFileId,
    terrainCacheKey: c.terrainCacheKey,
    terrainVersion: c.terrainVersion,
  };
}

function readFlowContextFromRuntime(rt: CityScreenRuntime): MyCityFlowContext {
  const st = rt.state;
  return {
    isOnline: resolveConnectionStatus(st) === 'online',
    activeCity: {
      summary: buildActiveSummaryFromState(st),
      displayName: st.displayCityName ?? st.city.name,
      terrain: st.terrain,
    },
    playerNickname: st.playerNickname ?? null,
    playerNameStatus: st.playerNameStatus ?? 'default',
    avatarId: st.avatarId ?? 1,
  };
}

/** 创建并挂载主界面 B1 的 J1/I3b/J2/J2-Demo/J3/J4/K2 统一子导航宿主。 */
export function attachCityMyCityFlow(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: CityScreenLayers;
  readonly actions: MyCityWiringActions;
}): MyCityFlowHost {
  const { metrics, rt, layers, actions } = params;
  const host = createMyCityFlowHost({
    metrics,
    getContext: () => readFlowContextFromRuntime(rt),
    getMyCityController: () => pickMyCityController(actions),
    getSettingsStore: () => pickSettingsStore(actions),
    getNotifySubscribeController: () =>
      actions.notifySubscribeController ?? actions.getNotifySubscribeController?.(),
    getAdController: () => actions.adController ?? actions.getRewardedAdController?.(),
    onRequestTextInput: actions.onRequestCustomTextInput,
    onDismissTextInput: actions.onDismissTextInput,
    onOpenStateChanged: (open) => {
      if (open) {
        rt.mapView?.cancelPointer(null);
        rt.buildHost?.cancelActiveHold();
      }
      rt.onOfflineGateChanged?.();
      rt.onOnboardingUiChanged?.();
    },
    onShowToast: (msg) => {
      rt.buildHost?.showNotice(msg);
    },
    frozenSim: actions.frozenSim,
  });
  rt.myCityFlow = host;
  layers.myCityFlowLayer.addChild(host.view);
  return host;
}

function notifyGatesChanged(rt: CityScreenRuntime): void {
  rt.onOfflineGateChanged?.();
  rt.onOnboardingUiChanged?.();
}

function submitForcedRename(
  actions: MyCityWiringActions,
  target: 'city' | 'nickname',
  normalizedName: string,
): Promise<{ readonly ok: boolean; readonly errorText?: string }> {
  const ctrl = pickMyCityController(actions);
  if (!ctrl) return Promise.resolve({ ok: true });
  const req =
    target === 'city'
      ? ctrl.renameCity(normalizedName)
      : ctrl.updateProfile({ nickname: normalizedName });
  return req
    .then(() => ({ ok: true }))
    .catch((err: unknown) => ({
      ok: false,
      errorText: formatNameSubmitError(err, '改名失败，请稍后重试'),
    }));
}

/** 同步 S2 违规强制免费改名卡片（严格在 K1/N2/B2 之后显示，且不可关闭）。 */
export function syncForcedRenameOverlay(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: CityScreenLayers;
  readonly actions: MyCityWiringActions;
}): void {
  const { metrics, rt, layers, actions } = params;
  const target = rt.state.forcedRenameTarget ?? null;
  if (rt.s2Modal?.target === target) return;

  if (rt.s2Modal) {
    rt.s2Modal.handle.destroy();
    rt.s2Modal = null;
    layers.s2Layer.removeChildren();
  }
  if (!target) {
    notifyGatesChanged(rt);
    return;
  }

  rt.mapView?.cancelPointer(null);
  rt.buildHost?.cancelActiveHold();

  const handle = createForcedRenameModal({
    metrics,
    target,
    onRequestTextInput: actions.onRequestCustomTextInput,
    onDismissTextInput: actions.onDismissTextInput,
    onSubmit: (normalizedName) => submitForcedRename(actions, target, normalizedName),
  });
  rt.s2Modal = { target, handle };
  layers.s2Layer.addChild(handle.view);
  notifyGatesChanged(rt);
}

/** 订阅客户端本地画质设置并实时同步到 2.5D 地图视图（流畅档在街道档以外不画车和粒子）。 */
export function bindGraphicsQualitySetting(
  rt: CityScreenRuntime,
  actions: MyCityWiringActions,
): () => void {
  const store = pickSettingsStore(actions);
  if (!store) return () => undefined;
  rt.mapView?.setGraphicsQuality(store.get().graphicsQuality);
  return store.store.subscribe((next) => {
    rt.mapView?.setGraphicsQuality(next.graphicsQuality);
  });
}

/** 创建带完整 J1/I3b/J2/J3/J4 子栈的 K1 城市结束整屏（点“看历史城市”进 J1，返回回 K1）。 */
export function createWiredCityEndedScreen(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  actions: CityEndedScreenActions,
): CityEndedScreenView {
  let liveState = state;
  return buildCityEndedScreen(metrics, state, actions, (layer) => {
    const flow = createMyCityFlowHost({
      metrics,
      getContext: () => ({
        isOnline: liveState.isOnline ?? true,
        activeCity: null,
        playerNickname: liveState.playerNickname ?? null,
        playerNameStatus: liveState.playerNameStatus ?? 'default',
        avatarId: liveState.avatarId ?? 1,
      }),
      getMyCityController: () => actions.myCityController ?? actions.getMyCityController?.(),
      getSettingsStore: () => actions.clientSettingsStore ?? actions.getClientSettingsStore?.(),
      getNotifySubscribeController: () =>
        actions.notifySubscribeController ?? actions.getNotifySubscribeController?.(),
      onRequestTextInput: actions.onRequestCustomTextInput,
      onDismissTextInput: actions.onDismissTextInput,
    });
    layer.addChild(flow.view);
    return {
      open: () => {
        flow.openMyCities();
      },
      updateState: (next) => {
        liveState = next;
        flow.syncExternalState();
      },
      tickFrame: (deltaMs) => {
        flow.tickFrame(deltaMs);
      },
      handleWheelZoom: (event) => {
        flow.handleWheelZoom(event);
      },
      handlePointerCancel: (pointerId) => {
        flow.handlePointerCancel(pointerId);
      },
      destroy: () => {
        flow.destroy();
      },
    };
  });
}
