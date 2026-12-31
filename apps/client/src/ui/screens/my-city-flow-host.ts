/**
 * 我的城市（J1）、历史只读参观（I3b）、设置（J2）、重看引导（J2-Demo）、
 * 账号（J3）、帮助（J4）与结束确认（K2）统一子导航栈宿主。
 *
 * 同时服务 B1 主界面与 K1 城市结束整屏，确保：
 * - B1 ↔ J1 ↔ I3b / J2 ↔ J3 / J4 / J2-Demo / K2；
 * - K1 ↔ J1 ↔ I3b / J2 ↔ J3 / J4 / J2-Demo；
 * - C5 → K2 / J4、建造托盘 → J4，左上角 `<` 准确回到进入页面。
 */

import {
  buildViolatedNicknameDisplayName,
  type HistoryCitySummary,
  type MyCitySummary,
  type NameStatus,
} from '@city-link/protocol';
import type { VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container } from 'pixi.js';
import {
  type ClientSettings,
  type ClientSettingsStore,
  createClientSettingsStore,
} from '../../game/client-settings';
import type { HelpPageId } from '../../game/help-catalog';
import type { HistoryVisitData, MyCityController } from '../../game/my-city-controller';
import type { NotifySubscribeController } from '../../game/notify-subscribe';
import type { RewardedAdController } from '../../game/rewarded-ad-controller';
import { createAccountScreen, type AccountScreenHandle } from './account-screen';
import { createCityEndConfirmScreen } from './city-end-confirm-screen';
import { createHelpScreen } from './help-screen';
import { createHistoryVisitScreen } from './history-visit-screen';
import {
  type CityCardMedia,
  createMyCitiesScreen,
  type MyCitiesScreenHandle,
} from './my-cities-screen';
import { formatNameSubmitError } from './name-input-card';
import { createSettingsScreen, type SettingsScreenHandle } from './settings-screen';
import { createTutorialDemoScreen } from './tutorial-demo-screen';
import type { CustomTextInputRequest, ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';

export interface MyCityFlowActiveCityContext {
  readonly summary: MyCitySummary;
  readonly displayName: string;
  readonly terrain: TerrainData | null;
  readonly visitSnapshot?: VisitSnapshotData | null;
}

export interface MyCityFlowContext {
  readonly isOnline: boolean;
  readonly activeCity: MyCityFlowActiveCityContext | null;
  readonly playerNickname: string | null;
  readonly playerNameStatus: NameStatus;
  readonly avatarId: number;
}

export interface MyCityFlowHostOptions {
  readonly metrics: UiLayoutMetrics;
  readonly getContext: () => MyCityFlowContext;
  readonly getMyCityController?: () => MyCityController | undefined;
  readonly getSettingsStore?: () => ClientSettingsStore | undefined;
  readonly getNotifySubscribeController?: () => NotifySubscribeController | undefined;
  readonly getAdController?: () => RewardedAdController | undefined;
  readonly onRequestTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
  readonly onOpenStateChanged?: (open: boolean) => void;
  readonly onShowToast?: (message: string) => void;
  readonly frozenSim?: boolean;
}

export interface MyCityFlowHost {
  readonly view: Container;
  isOpen(): boolean;
  openMyCities(): void;
  openEndConfirm(): void;
  openHelp(pageId: HelpPageId, showTabs?: boolean): void;
  closeAll(): void;
  syncExternalState(): void;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
  destroy(): void;
}

type FlowEntry =
  | { readonly kind: 'my_cities' }
  | { readonly kind: 'history_visit'; readonly visitData: HistoryVisitData }
  | { readonly kind: 'settings' }
  | { readonly kind: 'tutorial_demo' }
  | { readonly kind: 'account' }
  | { readonly kind: 'help'; readonly pageId: HelpPageId; readonly showTabs: boolean }
  | { readonly kind: 'end_confirm' };

interface FlowHostRuntime {
  readonly options: MyCityFlowHostOptions;
  readonly view: Container;
  readonly fallbackSettings: ClientSettingsStore;
  readonly historyMedia: Map<string, CityCardMedia>;
  stack: FlowEntry[];
  activeView: ScreenView | null;
  myCitiesHandle: MyCitiesScreenHandle | null;
  settingsHandle: SettingsScreenHandle | null;
  accountHandle: AccountScreenHandle | null;
  loadedActiveCity: MyCitySummary | null;
  historyCities: HistoryCitySummary[];
  listLoading: boolean;
  listError: string | null;
  listToken: number;
  visitToken: number;
  avatarToken: number;
  disposed: boolean;
}

function createMemoryFallbackSettings(): ClientSettingsStore {
  const map = new Map<string, string>();
  return createClientSettingsStore({
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  });
}

function readSettingsStore(rt: FlowHostRuntime): ClientSettingsStore {
  return rt.options.getSettingsStore?.() ?? rt.fallbackSettings;
}

function readSettings(rt: FlowHostRuntime): ClientSettings {
  return readSettingsStore(rt).get();
}

function resolveDisplayNickname(ctx: MyCityFlowContext): string {
  if (ctx.playerNameStatus === 'violated') {
    return buildViolatedNicknameDisplayName(ctx.avatarId);
  }
  if (ctx.playerNickname && ctx.playerNickname.trim().length > 0) {
    return ctx.playerNickname;
  }
  return ctx.activeCity?.displayName ?? buildViolatedNicknameDisplayName(ctx.avatarId);
}

function buildMyCitiesState(rt: FlowHostRuntime) {
  const ctx = rt.options.getContext();
  const activeSummary = ctx.activeCity?.summary ?? rt.loadedActiveCity;
  return {
    activeCity: activeSummary,
    activeCityDisplayName: ctx.activeCity?.displayName ?? activeSummary?.name,
    activeCityMedia: ctx.activeCity
      ? { terrain: ctx.activeCity.terrain, visitSnapshot: ctx.activeCity.visitSnapshot }
      : undefined,
    historyCities: rt.historyCities,
    historyMediaByCityId: rt.historyMedia,
    avatarId: ctx.avatarId,
    isOnline: ctx.isOnline,
    loading: rt.listLoading,
    errorText: rt.listError,
  };
}

function loadHistoryCardMediaAsync(
  rt: FlowHostRuntime,
  cities: readonly HistoryCitySummary[],
  token: number,
): void {
  const ctrl = rt.options.getMyCityController?.();
  if (!ctrl) return;
  const pendingCities = cities.slice(0, 8).filter((city) => !rt.historyMedia.has(city.cityId));
  if (pendingCities.length === 0) return;

  void Promise.allSettled(
    pendingCities.map(async (city) => {
      const data = await ctrl.loadHistoryVisit(city);
      return { cityId: city.cityId, data };
    }),
  ).then((results) => {
    if (rt.disposed || rt.listToken !== token) return;
    let updated = false;
    for (const res of results) {
      if (res.status !== 'fulfilled') continue;
      rt.historyMedia.set(res.value.cityId, {
        visitSnapshot: res.value.data.visitSnapshot,
        terrain: res.value.data.terrain,
      });
      updated = true;
    }
    if (updated) {
      rt.myCitiesHandle?.update(buildMyCitiesState(rt));
    }
  });
}

function fetchCityList(rt: FlowHostRuntime): void {
  const ctrl = rt.options.getMyCityController?.();
  if (!ctrl) {
    rt.listLoading = false;
    rt.listError = null;
    rt.myCitiesHandle?.update(buildMyCitiesState(rt));
    return;
  }
  const token = ++rt.listToken;
  rt.listLoading = true;
  rt.listError = null;
  rt.myCitiesHandle?.update(buildMyCitiesState(rt));
  void ctrl
    .listMyCities()
    .then((res) => {
      if (rt.disposed || rt.listToken !== token) return;
      rt.loadedActiveCity = res.activeCity;
      rt.historyCities = [...res.historyCities];
      rt.listLoading = false;
      rt.listError = null;
      rt.myCitiesHandle?.update(buildMyCitiesState(rt));
      loadHistoryCardMediaAsync(rt, res.historyCities, token);
    })
    .catch(() => {
      if (rt.disposed || rt.listToken !== token) return;
      rt.listLoading = false;
      rt.listError = '加载城市列表失败';
      rt.myCitiesHandle?.update(buildMyCitiesState(rt));
    });
}

function buildSettingsState(rt: FlowHostRuntime) {
  const ctx = rt.options.getContext();
  const ctrl = rt.options.getMyCityController?.();
  return {
    settings: readSettings(rt),
    isOnline: ctx.isOnline,
    hasActiveCity: ctx.activeCity !== null,
    displayCityName: ctx.activeCity?.displayName ?? '',
    renameFeeInfo: ctrl?.getCityRenameFeeInfo() ?? null,
  };
}

function buildAccountState(rt: FlowHostRuntime) {
  const ctx = rt.options.getContext();
  return {
    displayNickname: resolveDisplayNickname(ctx),
    avatarId: ctx.avatarId,
    isOnline: ctx.isOnline,
  };
}

function handleVisitHistoryRequest(
  rt: FlowHostRuntime,
  nav: { readonly push: (entry: FlowEntry) => void },
  summary: HistoryCitySummary,
): void {
  const token = ++rt.visitToken;
  const canPushVisit = () =>
    !rt.disposed && rt.visitToken === token && rt.stack[rt.stack.length - 1]?.kind === 'my_cities';
  const ctrl = rt.options.getMyCityController?.();
  if (!ctrl) {
    if (canPushVisit()) {
      nav.push({
        kind: 'history_visit',
        visitData: { summary, visitSnapshot: null, terrain: null },
      });
    }
    return;
  }
  void ctrl
    .loadHistoryVisit(summary)
    .then((visitData) => {
      if (canPushVisit()) nav.push({ kind: 'history_visit', visitData });
    })
    .catch(() => {
      if (canPushVisit()) {
        nav.push({
          kind: 'history_visit',
          visitData: { summary, visitSnapshot: null, terrain: null },
        });
      }
    });
}

function mountMyCitiesView(
  rt: FlowHostRuntime,
  nav: {
    readonly push: (entry: FlowEntry) => void;
    readonly pop: () => void;
    readonly clear: () => void;
  },
): ScreenView {
  const handle = createMyCitiesScreen({
    metrics: rt.options.metrics,
    initialState: buildMyCitiesState(rt),
    onBack: nav.pop,
    onReturnToMap: nav.clear,
    onRetry: () => {
      fetchCityList(rt);
    },
    onVisitHistory: (summary) => {
      handleVisitHistoryRequest(rt, nav, summary);
    },
    onDeleteHistory: async (cityId) => {
      const ctrl = rt.options.getMyCityController?.();
      try {
        if (ctrl) await ctrl.deleteHistoryCity(cityId);
        if (rt.disposed) return;
        rt.historyCities = rt.historyCities.filter((item) => item.cityId !== cityId);
        rt.historyMedia.delete(cityId);
        rt.myCitiesHandle?.update(buildMyCitiesState(rt));
      } catch (err) {
        rt.options.onShowToast?.('删除历史城市失败，请稍后重试');
        throw err;
      }
    },
    onOpenSettings: () => {
      nav.push({ kind: 'settings' });
    },
  });
  rt.myCitiesHandle = handle;
  return handle;
}

function createSettingsHandlers(rt: FlowHostRuntime) {
  const settingsStore = readSettingsStore(rt);
  const refresh = () => {
    rt.settingsHandle?.update(buildSettingsState(rt));
  };
  return {
    onToggleMusic: (enabled: boolean) => {
      settingsStore.setMusicEnabled(enabled);
      refresh();
    },
    onToggleAmbient: (enabled: boolean) => {
      settingsStore.setAmbientEnabled(enabled);
      refresh();
    },
    onToggleSfx: (enabled: boolean) => {
      settingsStore.setSfxEnabled(enabled);
      refresh();
    },
    onChangeQuality: (quality: ClientSettings['graphicsQuality']) => {
      settingsStore.setGraphicsQuality(quality);
      refresh();
    },
    onReauthSubscribe: async () => {
      const sub = rt.options.getNotifySubscribeController?.();
      if (!sub) return;
      const out = await sub.triggerSubscribe('manual_settings');
      if (out.acceptedTemplates.length > 0) rt.options.onShowToast?.('已更新微信服务通知授权');
    },
    onSubmitCityRename: async (normalizedName: string) => {
      const ctrl = rt.options.getMyCityController?.();
      if (!ctrl) return { ok: true };
      try {
        await ctrl.renameCity(normalizedName);
        if (!rt.disposed) refresh();
        return { ok: true };
      } catch (err) {
        return { ok: false, errorText: formatNameSubmitError(err, '修改失败，请稍后重试') };
      }
    },
  };
}

function mountSettingsView(
  rt: FlowHostRuntime,
  nav: { readonly push: (entry: FlowEntry) => void; readonly pop: () => void },
): ScreenView {
  const handle = createSettingsScreen({
    metrics: rt.options.metrics,
    initialState: buildSettingsState(rt),
    onBack: nav.pop,
    ...createSettingsHandlers(rt),
    onOpenTutorialDemo: () => {
      nav.push({ kind: 'tutorial_demo' });
    },
    onOpenHelp: () => {
      nav.push({ kind: 'help', pageId: 'roads', showTabs: true });
    },
    onOpenAccount: () => {
      nav.push({ kind: 'account' });
    },
    onOpenEndCityConfirm: () => {
      nav.push({ kind: 'end_confirm' });
    },
    onRequestTextInput: rt.options.onRequestTextInput,
    onDismissTextInput: rt.options.onDismissTextInput,
  });
  rt.settingsHandle = handle;
  return handle;
}

function mountAccountView(rt: FlowHostRuntime, onBack: () => void): ScreenView {
  const handle = createAccountScreen({
    metrics: rt.options.metrics,
    initialState: buildAccountState(rt),
    onBack,
    onSubmitNickname: async (normalizedNickname) => {
      const ctrl = rt.options.getMyCityController?.();
      if (!ctrl) return { ok: true };
      try {
        await ctrl.updateProfile({ nickname: normalizedNickname });
        if (!rt.disposed) rt.accountHandle?.update(buildAccountState(rt));
        return { ok: true };
      } catch (err) {
        return { ok: false, errorText: formatNameSubmitError(err, '修改失败，请稍后重试') };
      }
    },
    onSelectAvatar: async (avatarId) => {
      const ctrl = rt.options.getMyCityController?.();
      if (!ctrl) return;
      const token = ++rt.avatarToken;
      try {
        await ctrl.updateProfile({ avatarId });
        if (!rt.disposed && rt.avatarToken === token) {
          rt.accountHandle?.update(buildAccountState(rt));
        }
      } catch {
        if (!rt.disposed && rt.avatarToken === token) {
          rt.options.onShowToast?.('切换头像失败，请稍后重试');
        }
      }
    },
    onConfirmDeleteAccount: async () => {
      const ctrl = rt.options.getMyCityController?.();
      if (!ctrl) return;
      await ctrl.deleteAccount();
    },
    onRequestTextInput: rt.options.onRequestTextInput,
    onDismissTextInput: rt.options.onDismissTextInput,
  });
  rt.accountHandle = handle;
  return handle;
}

function isEndCityAdAvailable(rt: FlowHostRuntime, isOnline: boolean, level: number): boolean {
  const adCtrl = rt.options.getAdController?.();
  if (!adCtrl) return true;
  return adCtrl.getTouchpointState('end_city', { isOnline, cityLevel: level }).mode === 'video';
}

function mountEndConfirmView(rt: FlowHostRuntime, onBack: () => void): ScreenView {
  const ctx = rt.options.getContext();
  const active = ctx.activeCity;
  const level = active?.summary.level ?? 1;
  return createCityEndConfirmScreen({
    metrics: rt.options.metrics,
    cityName: active?.displayName ?? '当前城市',
    level,
    population: active?.summary.population ?? 0,
    isOnline: ctx.isOnline,
    adAvailable: isEndCityAdAvailable(rt, ctx.isOnline, level),
    visitSnapshot: active?.visitSnapshot,
    terrain: active?.terrain,
    onBack,
    onConfirmEnd: async () => {
      const ctrl = rt.options.getMyCityController?.();
      if (!ctrl) return { status: 'disabled', message: '结束城市服务未就绪' };
      return ctrl.endCurrentCity();
    },
  });
}

function clearActiveScreen(rt: FlowHostRuntime): void {
  rt.myCitiesHandle = null;
  rt.settingsHandle = null;
  rt.accountHandle = null;
  if (rt.activeView) {
    rt.view.removeChild(rt.activeView.view);
    rt.activeView.destroy();
    rt.activeView = null;
  }
}

function mountTopEntry(
  rt: FlowHostRuntime,
  nav: {
    readonly push: (entry: FlowEntry) => void;
    readonly pop: () => void;
    readonly clear: () => void;
  },
): void {
  clearActiveScreen(rt);
  const top = rt.stack[rt.stack.length - 1];
  if (!top) {
    rt.options.onOpenStateChanged?.(false);
    return;
  }
  let nextView: ScreenView;
  if (top.kind === 'my_cities') {
    nextView = mountMyCitiesView(rt, nav);
  } else if (top.kind === 'history_visit') {
    nextView = createHistoryVisitScreen({
      metrics: rt.options.metrics,
      summary: top.visitData.summary,
      visitSnapshot: top.visitData.visitSnapshot,
      terrain: top.visitData.terrain,
      avatarId: rt.options.getContext().avatarId,
      instant: rt.options.frozenSim,
      onBack: () => {
        nav.pop();
        fetchCityList(rt);
      },
    });
  } else if (top.kind === 'settings') {
    nextView = mountSettingsView(rt, nav);
  } else if (top.kind === 'tutorial_demo') {
    nextView = createTutorialDemoScreen({
      metrics: rt.options.metrics,
      paused: rt.options.frozenSim,
      onExit: nav.pop,
    });
  } else if (top.kind === 'account') {
    nextView = mountAccountView(rt, nav.pop);
  } else if (top.kind === 'help') {
    nextView = createHelpScreen({
      metrics: rt.options.metrics,
      initialPageId: top.pageId,
      showPageTabs: top.showTabs,
      onBack: nav.pop,
    });
  } else {
    nextView = mountEndConfirmView(rt, nav.pop);
  }

  rt.activeView = nextView;
  rt.view.addChild(nextView.view);
  rt.options.onOpenStateChanged?.(true);
}

function createFlowRuntime(options: MyCityFlowHostOptions): FlowHostRuntime {
  const view = new Container();
  view.label = 'my-city-flow-host';
  return {
    options,
    view,
    fallbackSettings: createMemoryFallbackSettings(),
    historyMedia: new Map(),
    stack: [],
    activeView: null,
    myCitiesHandle: null,
    settingsHandle: null,
    accountHandle: null,
    loadedActiveCity: null,
    historyCities: [],
    listLoading: false,
    listError: null,
    listToken: 0,
    visitToken: 0,
    avatarToken: 0,
    disposed: false,
  };
}

function createFlowNavigator(rt: FlowHostRuntime) {
  const nav = {
    push(entry: FlowEntry) {
      if (rt.disposed) return;
      rt.visitToken += 1;
      rt.stack = [...rt.stack, entry];
      mountTopEntry(rt, nav);
    },
    pop() {
      if (rt.disposed || rt.stack.length === 0) return;
      rt.visitToken += 1;
      rt.stack = rt.stack.slice(0, -1);
      mountTopEntry(rt, nav);
    },
    clear() {
      if (rt.disposed || rt.stack.length === 0) return;
      rt.visitToken += 1;
      rt.stack = [];
      mountTopEntry(rt, nav);
    },
  };
  return nav;
}

/** 创建 J1/I3b/J2/J2-Demo/J3/J4/K2 统一子导航栈宿主。 */
export function createMyCityFlowHost(options: MyCityFlowHostOptions): MyCityFlowHost {
  const rt = createFlowRuntime(options);
  const nav = createFlowNavigator(rt);
  return {
    view: rt.view,
    isOpen: () => rt.stack.length > 0,
    openMyCities() {
      if (rt.disposed) return;
      rt.visitToken += 1;
      rt.stack = [{ kind: 'my_cities' }];
      mountTopEntry(rt, nav);
      fetchCityList(rt);
    },
    openEndConfirm: () => {
      nav.push({ kind: 'end_confirm' });
    },
    openHelp: (pageId, showTabs = false) => {
      nav.push({ kind: 'help', pageId, showTabs });
    },
    closeAll: () => {
      nav.clear();
    },
    syncExternalState() {
      if (rt.disposed) return;
      rt.myCitiesHandle?.update(buildMyCitiesState(rt));
      rt.settingsHandle?.update(buildSettingsState(rt));
      rt.accountHandle?.update(buildAccountState(rt));
    },
    tickFrame: (deltaMs) => {
      rt.activeView?.tickFrame?.(deltaMs);
    },
    handleWheelZoom: (event) => {
      rt.activeView?.handleWheelZoom?.(event);
    },
    handlePointerCancel: (pointerId) => {
      rt.activeView?.handlePointerCancel?.(pointerId);
    },
    destroy() {
      if (rt.disposed) return;
      rt.disposed = true;
      rt.visitToken += 1;
      rt.avatarToken += 1;
      rt.stack = [];
      clearActiveScreen(rt);
      rt.historyMedia.clear();
      rt.view.destroy({ children: true });
    },
  };
}
