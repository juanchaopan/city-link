import {
  type ActiveCityBootstrap,
  type EndedCitySummary,
  type EnterResult,
  RANDOM_CITY_NAMES,
  REQUIRED_PRIVACY_VERSION,
  type SlotPreviewResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from '@city-link/sim';
import { decodeTerrain, type TerrainData } from '@city-link/terrain/codec';
import { type GameClient, GameClientError } from '../net/game-client';
import {
  buildNamingState,
  clearLocalCityCache,
  computeCityMoney,
  computeHoldRemainingSec,
  computeProtectionDaysLeft,
  makeLoadingState,
  mapErrorToLoadingState,
  type PreviewScreenState,
  type PrivacyAuthorizationHandle,
  type PrivacyAuthorizationInput,
  type PrivacyDocumentKind,
  readLocalCityCache,
  readStoredPrivacyVersion,
  type StartFlowState,
  type StartFlowStorage,
  writeLocalCityCache,
  writeStoredPrivacyVersion,
} from './start-flow-types';
import { createStore, type Store } from './store';

export * from './start-flow-types';

export interface StartFlowDependencies {
  client: GameClient;
  storage: StartFlowStorage;
  now?: () => number;
  monotonicNow?: () => number;
  randomIndex?: (length: number) => number;
}

export interface StartFlowController {
  readonly store: Store<StartFlowState>;
  start(): Promise<void>;
  retry(): Promise<void>;
  agree(): Promise<void>;
  decline(): void;
  reopen(): void;
  openDocument(doc: PrivacyDocumentKind): void;
  closeDocument(): void;
  selectOffer(slotId: string): Promise<void>;
  confirmSlot(): void;
  retryTerrain(): Promise<void>;
  refreshCountdown(): void;
  returnToEndedCity(): void;
  setInputText(text: string): void;
  rollRandomName(): void;
  backToPreview(): void;
  submitName(): Promise<void>;
  handleHide(): void;
  handleShow(): Promise<void>;
  verifySession(): Promise<void>;
  takeoverHere(): Promise<void>;
  startNewCity(): Promise<void>;
  handleNeedPrivacyAuthorization(input: PrivacyAuthorizationInput): void;
}

interface PreviewLoadOptions {
  forcePreviousSlotTaken?: boolean;
  canReturnToEnded?: boolean;
}

interface FlowRuntime {
  readonly client: GameClient;
  readonly storage: StartFlowStorage;
  readonly store: Store<StartFlowState>;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly randomIndex?: (length: number) => number;
  lastEnter: EnterResult | null;
  lastPreview: PreviewScreenState | null;
  lastEndedCity: EndedCitySummary | null;
  lastCity: ActiveCityBootstrap | null;
  privacyReturnState: StartFlowState | null;
  cachedTerrain: { cacheKey: string; data: TerrainData } | null;
  serverTimeOffsetMs: number;
  hiddenAtMonoMs: number | null;
  terrainLoadToken: number;
  selectToken: number;
  verifyToken: number;
  verifyingSession: boolean;
  randomCursor: number;
  pendingPrivacyResolvers: ((agreed: boolean) => void)[];
}

function serverNow(rt: FlowRuntime): number {
  return rt.now() + rt.serverTimeOffsetMs;
}

function invalidateVerifySession(rt: FlowRuntime): void {
  rt.verifyToken += 1;
  rt.verifyingSession = false;
}

function enterEndedCityState(rt: FlowRuntime, endedCity: EndedCitySummary): void {
  rt.selectToken += 1;
  invalidateVerifySession(rt);
  clearLocalCityCache(rt.storage);
  rt.lastEndedCity = endedCity;
  rt.store.set({
    screen: 'city_ended',
    endedCity,
    loadingNewCity: false,
    errorText: null,
  });
}

function flushPrivacyResolvers(rt: FlowRuntime, agreed: boolean): void {
  const callbacks = rt.pendingPrivacyResolvers.splice(0);
  for (const resolve of callbacks) {
    resolve(agreed);
  }
}

function pickNextRandomCityName(rt: FlowRuntime, currentInput: string): string {
  const trimmed = currentInput.trim();
  const total = RANDOM_CITY_NAMES.length;
  const startIdx = rt.randomIndex ? rt.randomIndex(total) % total : rt.randomCursor % total;

  for (let step = 0; step < total; step += 1) {
    const idx = (startIdx + step) % total;
    const candidate = RANDOM_CITY_NAMES[idx];
    if (candidate !== undefined && candidate !== trimmed) {
      rt.randomCursor = (idx + 1) % total;
      return candidate;
    }
  }
  return RANDOM_CITY_NAMES[0] ?? '青川市';
}

function toGameClientError(error: unknown): GameClientError {
  if (error instanceof GameClientError) return error;
  const message = error instanceof Error ? error.message : '未知错误';
  return new GameClientError({ kind: 'network', message, cause: error });
}

async function downloadAndDecodeTerrain(
  rt: FlowRuntime,
  fileId: string,
  cacheKey: string,
): Promise<TerrainData> {
  if (rt.cachedTerrain?.cacheKey === cacheKey) {
    return rt.cachedTerrain.data;
  }
  const bytes = await rt.client.downloadTerrain(fileId, cacheKey);
  try {
    const decoded = decodeTerrain(bytes);
    rt.cachedTerrain = { cacheKey, data: decoded };
    return decoded;
  } catch (error) {
    rt.client.evictTerrainCache(cacheKey);
    throw error;
  }
}

async function runTerrainLoad(
  rt: FlowRuntime,
  fileId: string,
  cacheKey: string,
  onReady: (terrain: TerrainData) => void,
  onError: () => void,
): Promise<void> {
  const token = ++rt.terrainLoadToken;
  try {
    const terrain = await downloadAndDecodeTerrain(rt, fileId, cacheKey);
    if (rt.terrainLoadToken !== token) return;
    onReady(terrain);
  } catch {
    if (rt.terrainLoadToken !== token) return;
    onError();
  }
}

async function loadPreviewTerrain(
  rt: FlowRuntime,
  slotId: string,
  fileId: string,
  cacheKey: string,
): Promise<void> {
  await runTerrainLoad(
    rt,
    fileId,
    cacheKey,
    (terrain) => {
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.current.slotId !== slotId) return;
      const next: PreviewScreenState = {
        ...cur,
        terrainStatus: 'ready',
        terrain,
        terrainError: null,
      };
      rt.lastPreview = next;
      rt.store.set(next);
    },
    () => {
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.current.slotId !== slotId) return;
      const next: PreviewScreenState = {
        ...cur,
        terrainStatus: 'error',
        terrain: null,
        terrainError: '地形加载失败，请重试',
      };
      rt.lastPreview = next;
      rt.store.set(next);
    },
  );
}

async function loadCityTerrain(
  rt: FlowRuntime,
  cityId: string,
  fileId: string,
  cacheKey: string,
): Promise<void> {
  await runTerrainLoad(
    rt,
    fileId,
    cacheKey,
    (terrain) => {
      const cur = rt.store.get();
      if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
      rt.store.set({ ...cur, terrainStatus: 'ready', terrain, terrainError: null });
    },
    () => {
      const cur = rt.store.get();
      if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
      rt.store.set({
        ...cur,
        terrainStatus: 'error',
        terrain: null,
        terrainError: '地形加载失败，请重试',
      });
    },
  );
}

async function enterPreviewFromResult(
  rt: FlowRuntime,
  result: SlotPreviewResult,
  options: PreviewLoadOptions = {},
): Promise<void> {
  rt.selectToken += 1;
  rt.serverTimeOffsetMs = result.serverTime - rt.now();
  const cachedReady =
    rt.cachedTerrain?.cacheKey === result.current.terrainCacheKey ? rt.cachedTerrain.data : null;

  const previewState: PreviewScreenState = {
    screen: 'preview',
    current: result.current,
    recentOffers: result.recentOffers,
    regionMini: result.regionMini,
    previousSlotTaken: Boolean(options.forcePreviousSlotTaken) || result.previousSlotTaken,
    previousCityName: result.previousCityName,
    terrainStatus: cachedReady ? 'ready' : 'loading',
    terrain: cachedReady,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    canReturnToEnded: options.canReturnToEnded ?? false,
    holdRemainingSec: computeHoldRemainingSec(result.current.heldUntil, serverNow(rt)),
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
  };
  rt.lastPreview = previewState;
  rt.store.set(previewState);

  if (!cachedReady) {
    await loadPreviewTerrain(
      rt,
      result.current.slotId,
      result.current.terrainFileId,
      result.current.terrainCacheKey,
    );
  }
}

function restorePreviewState(rt: FlowRuntime, snapshot: PreviewScreenState): void {
  const cachedReady =
    rt.cachedTerrain?.cacheKey === snapshot.current.terrainCacheKey ? rt.cachedTerrain.data : null;
  const terrain = cachedReady ?? (snapshot.terrainStatus === 'ready' ? snapshot.terrain : null);
  const terrainStatus = terrain ? 'ready' : 'loading';
  const restored: PreviewScreenState = {
    ...snapshot,
    terrainStatus,
    terrain,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    holdRemainingSec: computeHoldRemainingSec(snapshot.current.heldUntil, serverNow(rt)),
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
  };
  rt.lastPreview = restored;
  rt.store.set(restored);
  if (terrainStatus !== 'ready') {
    void loadPreviewTerrain(
      rt,
      restored.current.slotId,
      restored.current.terrainFileId,
      restored.current.terrainCacheKey,
    );
  }
}

async function loadPreview(rt: FlowRuntime, options: PreviewLoadOptions = {}): Promise<void> {
  rt.store.set(makeLoadingState('connecting', 70, '正在分配开局位置...'));
  try {
    const result = await rt.client.previewSlot();
    await enterPreviewFromResult(rt, result, options);
  } catch (error) {
    rt.store.set(mapErrorToLoadingState(toGameClientError(error)));
  }
}

async function enterCityState(
  rt: FlowRuntime,
  params: {
    city: ActiveCityBootstrap;
    sessionId: string | null;
    usedDefaultName: boolean;
    offline: boolean;
    money?: number;
  },
): Promise<void> {
  const { city, sessionId, usedDefaultName, offline } = params;
  const money = params.money ?? computeCityMoney(city);
  invalidateVerifySession(rt);
  rt.lastCity = city;

  if (!offline && rt.lastEnter) {
    writeLocalCityCache(rt.storage, {
      playerId: rt.lastEnter.playerId,
      city,
      money,
      savedAt: serverNow(rt),
    });
  }

  const cachedReady =
    rt.cachedTerrain?.cacheKey === city.terrainCacheKey ? rt.cachedTerrain.data : null;

  rt.store.set({
    screen: 'city',
    city,
    sessionId,
    terrainStatus: cachedReady ? 'ready' : 'loading',
    terrain: cachedReady,
    terrainError: null,
    money,
    usedDefaultName,
    offline,
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
    protectionDaysLeft: computeProtectionDaysLeft(city.protectedUntil, serverNow(rt)),
  });

  if (!cachedReady) {
    await loadCityTerrain(rt, city.cityId, city.terrainFileId, city.terrainCacheKey);
  }
}

async function routeAfterPrivacy(rt: FlowRuntime, enter: EnterResult): Promise<void> {
  if (enter.state === 'account_restricted') {
    rt.store.set(makeLoadingState('account_restricted', 0, '当前账号状态受限，无法进入游戏'));
    return;
  }
  if (enter.state === 'city_ended' && enter.endedCity) {
    enterEndedCityState(rt, enter.endedCity);
    return;
  }
  if (enter.state === 'active_city' && enter.city && enter.sessionId) {
    await enterCityState(rt, {
      city: enter.city,
      sessionId: enter.sessionId,
      usedDefaultName: enter.city.nameStatus === 'default',
      offline: false,
    });
    return;
  }
  clearLocalCityCache(rt.storage);
  if (enter.newPlayerPaused) {
    rt.store.set(makeLoadingState('new_player_paused', 0, '新玩家暂缓进入，请稍后再试', '重试'));
    return;
  }
  await loadPreview(rt);
}

async function runStart(rt: FlowRuntime): Promise<void> {
  rt.selectToken += 1;
  invalidateVerifySession(rt);
  rt.privacyReturnState = null;
  const localCache = readLocalCityCache(rt.storage);
  rt.store.set(
    localCache
      ? makeLoadingState('restoring', 25, '正在恢复你的城市')
      : makeLoadingState('connecting', 20, '正在连接服务器...'),
  );

  try {
    const enter = await rt.client.enter(CONFIG_VERSION);
    rt.lastEnter = enter;
    rt.serverTimeOffsetMs = enter.serverTime - rt.now();

    const localPrivacy = readStoredPrivacyVersion(rt.storage);
    if (enter.privacyVersion < enter.requiredPrivacyVersion) {
      rt.store.set({
        screen: 'privacy',
        requiredVersion: enter.requiredPrivacyVersion,
        submitting: false,
        errorText: null,
        activeDocument: null,
      });
      return;
    }

    if (localPrivacy < enter.privacyVersion) {
      writeStoredPrivacyVersion(rt.storage, enter.privacyVersion);
    }
    await routeAfterPrivacy(rt, enter);
  } catch (error) {
    const clientError = toGameClientError(error);
    if (localCache && (clientError.kind === 'network' || clientError.kind === 'timeout')) {
      rt.serverTimeOffsetMs = 0;
      await enterCityState(rt, {
        city: localCache.city,
        sessionId: null,
        usedDefaultName: localCache.city.nameStatus === 'default',
        offline: true,
        money: localCache.money,
      });
      return;
    }
    rt.store.set(mapErrorToLoadingState(clientError));
  }
}

async function restoreStateAfterPrivacy(rt: FlowRuntime, target: StartFlowState): Promise<void> {
  if (target.screen === 'city') {
    const cachedReady =
      rt.cachedTerrain?.cacheKey === target.city.terrainCacheKey ? rt.cachedTerrain.data : null;
    const terrain = cachedReady ?? (target.terrainStatus === 'ready' ? target.terrain : null);
    const terrainStatus = terrain ? 'ready' : 'loading';
    rt.store.set({
      ...target,
      terrainStatus,
      terrain,
      terrainError: null,
      serverTimeOffsetMs: rt.serverTimeOffsetMs,
      protectionDaysLeft: computeProtectionDaysLeft(target.city.protectedUntil, serverNow(rt)),
    });
    if (terrainStatus !== 'ready') {
      await loadCityTerrain(
        rt,
        target.city.cityId,
        target.city.terrainFileId,
        target.city.terrainCacheKey,
      );
    }
    return;
  }
  if (target.screen === 'preview') {
    restorePreviewState(rt, target);
    return;
  }
  rt.store.set(target);
}

async function runAgreePrivacy(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'privacy' || cur.submitting) return;

  rt.store.set({ ...cur, submitting: true, errorText: null });
  try {
    const result = await rt.client.agreePrivacy(cur.requiredVersion);
    rt.serverTimeOffsetMs = result.serverTime - rt.now();
    writeStoredPrivacyVersion(rt.storage, result.privacyVersion);
    flushPrivacyResolvers(rt, true);

    if (rt.lastEnter) {
      rt.lastEnter = { ...rt.lastEnter, privacyVersion: result.privacyVersion };
    }
    if (rt.privacyReturnState) {
      const returnState = rt.privacyReturnState;
      rt.privacyReturnState = null;
      await restoreStateAfterPrivacy(rt, returnState);
      return;
    }
    if (rt.lastEnter) {
      await routeAfterPrivacy(rt, rt.lastEnter);
    } else {
      await runStart(rt);
    }
  } catch {
    const latest = rt.store.get();
    if (latest.screen === 'privacy') {
      rt.store.set({ ...latest, submitting: false, errorText: '提交失败，请重试' });
    }
  }
}

function isBlockingWorldError(error: GameClientError): boolean {
  return (
    error.code === 'WORLD_PREPARING' ||
    error.code === 'NEW_PLAYER_PAUSED' ||
    error.code === 'ACCOUNT_RESTRICTED'
  );
}

function setNamingFailure(rt: FlowRuntime, errorText: string): void {
  const latest = rt.store.get();
  if (latest.screen === 'naming') {
    rt.store.set(buildNamingState({ ...latest, submitting: false, errorText }));
  }
}

function isMatchingSelectOffer(
  rt: FlowRuntime,
  token: number,
  slotId: string,
): PreviewScreenState | null {
  if (rt.selectToken !== token) return null;
  const latest = rt.store.get();
  if (latest.screen !== 'preview' || latest.selectingSlotId !== slotId) return null;
  return latest;
}

async function runSelectOffer(rt: FlowRuntime, slotId: string): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'preview' || cur.selectingSlotId !== null || cur.current.slotId === slotId) {
    return;
  }
  const token = ++rt.selectToken;
  rt.store.set({ ...cur, selectingSlotId: slotId, selectError: null });
  try {
    const result = await rt.client.selectSlot(slotId);
    const latest = isMatchingSelectOffer(rt, token, slotId);
    if (!latest) return;
    await enterPreviewFromResult(rt, result, { canReturnToEnded: latest.canReturnToEnded });
  } catch (error) {
    const latest = isMatchingSelectOffer(rt, token, slotId);
    if (!latest) return;
    const clientError = toGameClientError(error);
    if (isBlockingWorldError(clientError)) {
      rt.store.set(mapErrorToLoadingState(clientError));
      return;
    }
    const next: PreviewScreenState = {
      ...latest,
      selectingSlotId: null,
      selectError: '切换位置失败，请重试',
    };
    rt.lastPreview = next;
    rt.store.set(next);
  }
}

async function runSubmitName(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'naming' || cur.submitting || !cur.validation.ok) return;

  rt.store.set({ ...cur, submitting: true, canSubmit: false, errorText: null });
  try {
    const result = await rt.client.createCity(cur.slotId, cur.validation.normalized);
    rt.serverTimeOffsetMs = result.serverTime - rt.now();
    await enterCityState(rt, {
      city: result.city,
      sessionId: result.sessionId,
      usedDefaultName: result.usedDefaultName,
      offline: false,
    });
  } catch (error) {
    await handleCreateCityError(rt, toGameClientError(error));
  }
}

async function handleCreateCityError(rt: FlowRuntime, error: GameClientError): Promise<void> {
  if (error.code === 'NAME_REJECTED') {
    setNamingFailure(rt, '换一个名字');
    return;
  }
  if (error.code === 'SLOT_TAKEN') {
    await loadPreview(rt, {
      forcePreviousSlotTaken: true,
      canReturnToEnded: rt.lastPreview?.canReturnToEnded ?? false,
    });
    return;
  }
  if (isBlockingWorldError(error)) {
    rt.store.set(mapErrorToLoadingState(error));
    return;
  }
  const msg =
    error.kind === 'network' || error.kind === 'timeout' ? '网络异常，请重试' : '创建失败，请重试';
  setNamingFailure(rt, msg);
}

function isMatchingCitySession(
  rt: FlowRuntime,
  token: number,
  cityId: string,
  sessionId: string,
): Extract<StartFlowState, { screen: 'city' }> | null {
  if (rt.verifyToken !== token) return null;
  const latest = rt.store.get();
  if (latest.screen !== 'city') return null;
  if (latest.city.cityId !== cityId || latest.sessionId !== sessionId) return null;
  return latest;
}

async function runVerifySession(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (rt.verifyingSession || cur.screen !== 'city' || cur.offline || cur.sessionId === null) {
    return;
  }
  const expectedCityId = cur.city.cityId;
  const expectedSessionId = cur.sessionId;
  const token = ++rt.verifyToken;
  rt.verifyingSession = true;

  try {
    const res = await rt.client.resumeSession({
      cityId: expectedCityId,
      sessionId: expectedSessionId,
      forceTakeover: false,
    });
    const latest = isMatchingCitySession(rt, token, expectedCityId, expectedSessionId);
    if (!latest) return;
    rt.serverTimeOffsetMs = res.serverTime - rt.now();
    rt.store.set({
      ...latest,
      sessionId: res.sessionId,
      serverTimeOffsetMs: rt.serverTimeOffsetMs,
      protectionDaysLeft: computeProtectionDaysLeft(latest.city.protectedUntil, serverNow(rt)),
    });
  } catch (error) {
    const latest = isMatchingCitySession(rt, token, expectedCityId, expectedSessionId);
    if (!latest) return;
    handleSessionVerifyError(rt, latest.city, toGameClientError(error));
  } finally {
    if (rt.verifyToken === token) {
      rt.verifyingSession = false;
    }
  }
}

function handleSessionVerifyError(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  error: GameClientError,
): void {
  if (error.code === 'SESSION_EXPIRED') {
    invalidateVerifySession(rt);
    rt.store.set({
      screen: 'session_conflict',
      cityId: city.cityId,
      cityName: city.name,
      takingOver: false,
      errorText: null,
    });
    return;
  }
  if (error.code === 'CITY_ENDED') {
    enterEndedCityState(rt, {
      cityId: city.cityId,
      name: city.name,
      endReason: 'ended',
      endedAt: serverNow(rt),
    });
    return;
  }
  if (error.kind === 'network' || error.kind === 'timeout') {
    const latest = rt.store.get();
    if (latest.screen === 'city' && latest.city.cityId === city.cityId) {
      rt.store.set({ ...latest, offline: true });
    }
  }
}

async function runTakeoverHere(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'session_conflict' || cur.takingOver) return;

  invalidateVerifySession(rt);
  rt.store.set({ ...cur, takingOver: true, errorText: null });
  try {
    const res = await rt.client.resumeSession({ cityId: cur.cityId, forceTakeover: true });
    rt.serverTimeOffsetMs = res.serverTime - rt.now();
    const city = res.city ?? rt.lastCity;
    if (!city) {
      await runStart(rt);
      return;
    }
    await enterCityState(rt, {
      city,
      sessionId: res.sessionId,
      usedDefaultName: city.nameStatus === 'default',
      offline: false,
    });
  } catch (error) {
    const clientError = toGameClientError(error);
    if (clientError.code === 'CITY_ENDED') {
      enterEndedCityState(rt, {
        cityId: cur.cityId,
        name: cur.cityName,
        endReason: 'ended',
        endedAt: serverNow(rt),
      });
      return;
    }
    const latest = rt.store.get();
    if (latest.screen === 'session_conflict') {
      rt.store.set({ ...latest, takingOver: false, errorText: '接管失败，请重试' });
    }
  }
}

async function runRetryTerrain(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen === 'preview') {
    const next: PreviewScreenState = {
      ...cur,
      terrainStatus: 'loading',
      terrainError: null,
      selectError: null,
    };
    rt.lastPreview = next;
    rt.store.set(next);
    await loadPreviewTerrain(
      rt,
      cur.current.slotId,
      cur.current.terrainFileId,
      cur.current.terrainCacheKey,
    );
    return;
  }
  if (cur.screen === 'city') {
    rt.store.set({ ...cur, terrainStatus: 'loading', terrainError: null });
    await loadCityTerrain(rt, cur.city.cityId, cur.city.terrainFileId, cur.city.terrainCacheKey);
  }
}

async function runHandleShow(rt: FlowRuntime): Promise<void> {
  if (rt.hiddenAtMonoMs === null) return;
  const awayMs = rt.monotonicNow() - rt.hiddenAtMonoMs;
  rt.hiddenAtMonoMs = null;

  const cur = rt.store.get();
  if (cur.screen === 'preview') {
    rt.store.set({
      ...cur,
      holdRemainingSec: computeHoldRemainingSec(cur.current.heldUntil, serverNow(rt)),
    });
    return;
  }
  const thresholdMs = BALANCE_CONFIG_V1.time.sessionResumeThresholdSec * 1_000;
  if (cur.screen === 'city' && !cur.offline && awayMs >= thresholdMs) {
    await runVerifySession(rt);
  }
}

function createPrivacyActions(rt: FlowRuntime) {
  return {
    agree: () => runAgreePrivacy(rt),

    decline() {
      if (rt.store.get().screen !== 'privacy') return;
      flushPrivacyResolvers(rt, false);
      rt.store.set(makeLoadingState('privacy_declined', 0, '要同意才能进游戏', '再看一次'));
    },

    reopen() {
      const cur = rt.store.get();
      if (cur.screen !== 'loading' || !cur.canReopenPrivacy) return;
      const requiredVersion = rt.lastEnter?.requiredPrivacyVersion ?? 1;
      rt.store.set({
        screen: 'privacy',
        requiredVersion,
        submitting: false,
        errorText: null,
        activeDocument: null,
      });
    },

    openDocument(doc: PrivacyDocumentKind) {
      const cur = rt.store.get();
      if (cur.screen === 'privacy') rt.store.set({ ...cur, activeDocument: doc });
    },

    closeDocument() {
      const cur = rt.store.get();
      if (cur.screen === 'privacy') rt.store.set({ ...cur, activeDocument: null });
    },

    handleNeedPrivacyAuthorization(input: PrivacyAuthorizationInput) {
      const entry: PrivacyAuthorizationHandle =
        typeof input === 'function' ? { resolve: input } : input;
      rt.pendingPrivacyResolvers.push((agreed) => {
        entry.resolve(agreed);
      });

      const cur = rt.store.get();
      if (cur.screen !== 'privacy') {
        if (rt.privacyReturnState === null && cur.screen !== 'loading') {
          rt.privacyReturnState = cur;
        }
        rt.selectToken += 1;
        invalidateVerifySession(rt);
        rt.store.set({
          screen: 'privacy',
          requiredVersion: rt.lastEnter?.requiredPrivacyVersion ?? REQUIRED_PRIVACY_VERSION,
          submitting: false,
          errorText: null,
          activeDocument: null,
        });
      }
      entry.notifyExposed?.();
    },
  };
}

function createPreviewActions(rt: FlowRuntime) {
  return {
    selectOffer: (slotId: string) => runSelectOffer(rt, slotId),

    confirmSlot() {
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.selectingSlotId !== null) return;
      rt.selectToken += 1;
      rt.lastPreview = cur;
      rt.store.set(
        buildNamingState({
          slotId: cur.current.slotId,
          regionName: cur.current.regionName,
          countryName: cur.current.countryName,
          inputText: cur.previousCityName ?? '',
        }),
      );
    },

    retryTerrain: () => runRetryTerrain(rt),

    refreshCountdown() {
      const cur = rt.store.get();
      if (cur.screen !== 'preview') return;
      const nextSec = computeHoldRemainingSec(cur.current.heldUntil, serverNow(rt));
      if (nextSec !== cur.holdRemainingSec) rt.store.set({ ...cur, holdRemainingSec: nextSec });
    },

    returnToEndedCity() {
      const cur = rt.store.get();
      if (
        cur.screen !== 'preview' ||
        cur.selectingSlotId !== null ||
        !cur.canReturnToEnded ||
        !rt.lastEndedCity
      ) {
        return;
      }
      rt.selectToken += 1;
      rt.store.set({
        screen: 'city_ended',
        endedCity: rt.lastEndedCity,
        loadingNewCity: false,
        errorText: null,
      });
    },
  };
}

function createNamingAndSessionActions(rt: FlowRuntime) {
  return {
    setInputText(text: string) {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting) return;
      rt.store.set(buildNamingState({ ...cur, inputText: text, errorText: null }));
    },

    rollRandomName() {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting) return;
      const nextName = pickNextRandomCityName(rt, cur.inputText);
      rt.store.set(buildNamingState({ ...cur, inputText: nextName, errorText: null }));
    },

    backToPreview() {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting || !rt.lastPreview) return;
      restorePreviewState(rt, rt.lastPreview);
    },

    submitName: () => runSubmitName(rt),

    handleHide() {
      rt.hiddenAtMonoMs = rt.monotonicNow();
    },

    handleShow: () => runHandleShow(rt),
    verifySession: () => runVerifySession(rt),
    takeoverHere: () => runTakeoverHere(rt),

    async startNewCity() {
      const cur = rt.store.get();
      if (cur.screen !== 'city_ended' || cur.loadingNewCity) return;
      rt.store.set({ ...cur, loadingNewCity: true, errorText: null });
      await loadPreview(rt, { canReturnToEnded: true });
    },
  };
}

/** 创建独立于 Pixi/DOM 的启动与开局状态机（L1 → L2 → A1/A1b → A2 → 1 级空城 / N1 / K1）。 */
export function createStartFlow(deps: StartFlowDependencies): StartFlowController {
  const rt: FlowRuntime = {
    client: deps.client,
    storage: deps.storage,
    store: createStore<StartFlowState>(makeLoadingState('connecting', 0, '正在连接服务器...')),
    now: deps.now ?? (() => Date.now()),
    monotonicNow: deps.monotonicNow ?? (() => performance.now()),
    randomIndex: deps.randomIndex,
    lastEnter: null,
    lastPreview: null,
    lastEndedCity: null,
    lastCity: null,
    privacyReturnState: null,
    cachedTerrain: null,
    serverTimeOffsetMs: 0,
    hiddenAtMonoMs: null,
    terrainLoadToken: 0,
    selectToken: 0,
    verifyToken: 0,
    verifyingSession: false,
    randomCursor: 0,
    pendingPrivacyResolvers: [],
  };

  return {
    store: rt.store,
    start: () => runStart(rt),
    async retry() {
      const cur = rt.store.get();
      if (cur.screen !== 'loading' || !cur.canRetry) return;
      await runStart(rt);
    },
    ...createPrivacyActions(rt),
    ...createPreviewActions(rt),
    ...createNamingAndSessionActions(rt),
  };
}
