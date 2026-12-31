/**
 * 启动状态机与我的城市/结束城/S2 强制改名/参观快照自动上传的桥接协调器。
 *
 * 将协议 v14 相关生命周期逻辑从 `start-flow.ts` 拆出，避免主状态机膨胀：
 * - 维护玩家档案字段（昵称、昵称审核态、头像）与 S2 队列（K1 → B2 → S2 城名 → S2 昵称）；
 * - 处理游玩中 `CITY_ENDED`（播放激励视频期间延后到视频关闭后切 K1 并作废奖励，异步补传最终参观快照与拉取权威结束原因）；
 * - 异步加载 K1 结束画面的参观快照与地形（供最后一眼灰色全景）；
 * - 在退后台（有变化时）与游戏日推进时静默上传参观快照；
 * - 协调账号注销后的全量本地缓存清理与重进新玩家。
 */

import type {
  AccountUpdateProfileResult,
  ActiveCityBootstrap,
  CityRenameResult,
  CitySyncResult,
  EndedCitySummary,
  EnterResult,
  NameStatus,
  SessionResumeResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, type VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { GameClient, GameClientError } from '../net/game-client';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import { countCityTotalPopulation } from './city-sim-helpers';
import type { CitySimSession } from './city-sim-types';
import {
  type ActiveCityContext,
  createMyCityController,
  type MyCityController,
  resolveForcedRenameTarget,
} from './my-city-controller';
import { buildOfflineCollectedStorageKey } from './offline-return-controller';
import type { RewardedAdController } from './rewarded-ad-controller';
import {
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  type SaveBinaryStorage,
  type SaveCloudStorage,
} from './save-manager';
import {
  type CityEndedScreenState,
  type CityScreenState,
  clearLocalCityCache,
  type ForcedRenameTarget,
  PRIVACY_VERSION_STORAGE_KEY,
  readLocalCityCache,
  resolveCityDisplayName,
  type StartFlowState,
  type StartFlowStorage,
  writeLocalCityCache,
} from './start-flow-types';
import type { Store } from './store';
import type { SyncController } from './sync-controller';
import { createVisitSnapshotManager, type VisitSnapshotManager } from './visit-snapshot-manager';

const GAME_DAY_SIM_SECONDS =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour * BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay;

/** 城市画面需要合并的协议 v14 档案与 S2 强制改名字段。 */
export interface CityScreenProfileFields {
  readonly nameStatus: NameStatus;
  readonly nameChangedAt: number | null;
  readonly displayCityName: string;
  readonly playerNickname: string | null;
  readonly playerNameStatus: NameStatus;
  readonly avatarId: number;
  readonly forcedRenameTarget: ForcedRenameTarget;
}

/** 传给 K1 结束态进入钩子的已就绪媒体缓存。 */
export interface EndedCityTransitionMedia {
  readonly visitSnapshot?: VisitSnapshotData | null;
  readonly terrain?: TerrainData | null;
}

/** `start-flow.ts` 提供给桥接器的窄宿主接口（避免循环依赖）。 */
export interface FlowMyCityHost {
  readonly client: GameClient;
  readonly storage: StartFlowStorage;
  readonly binaryStorage?: SaveBinaryStorage;
  readonly cloudStorage?: SaveCloudStorage;
  readonly store: Store<StartFlowState>;
  readonly adController: RewardedAdController;
  getServerNowMs(): number;
  getPlayerId(): string | null;
  getActiveSession(): CitySimSession | null;
  getSyncController(): SyncController | null;
  getCachedTerrain(cacheKey: string): TerrainData | null;
  getLastCity(): ActiveCityBootstrap | null;
  getLastEndedCity(): EndedCitySummary | null;
  setLastCity(city: ActiveCityBootstrap | null): void;
  setLastEndedCity(ended: EndedCitySummary | null): void;
  isOfflineCardBlockingS2(): boolean;
  isCatchingUp(): boolean;
  isUpdateOverlayBlocking(): boolean;
  handleServerError(error: GameClientError): void;
  enterEndedCityImmediate(endedCity: EndedCitySummary, media?: EndedCityTransitionMedia): void;
  cleanupActiveCityForDeferredEnd(cityId: string): void;
  resetAllRuntimeBeforeAccountRestart(): void;
  restartAsNewPlayer(): Promise<void>;
}

/** 城市结束画面需要同步的玩家资料字段。 */
export interface EndedCityProfileFields {
  readonly playerNickname: string | null;
  readonly playerNameStatus: NameStatus;
  readonly avatarId: number;
}

/** 启动状态机使用的我的城市/参观快照/S2 桥接器接口。 */
export interface StartFlowMyCityCoordinator {
  readonly controller: MyCityController;
  readonly visitSnapshotManager: VisitSnapshotManager;
  syncProfileFromEnter(enter: EnterResult): void;
  syncProfileFromResume(res: SessionResumeResult): void;
  applySyncViolationFields(cityId: string, result: CitySyncResult): void;
  buildCityProfileFields(city: ActiveCityBootstrap): CityScreenProfileFields;
  getEndedCityProfileFields(): EndedCityProfileFields;
  refreshCityProfileAndS2(): void;
  handleMidPlayCityEnded(fallbackCity: ActiveCityBootstrap): void;
  flushDeferredCityEndedIfReady(): boolean;
  hasDeferredCityEnded(): boolean;
  clearDeferredCityEnded(): void;
  loadEndedCityMediaAsync(endedCity: EndedCitySummary, initial?: EndedCityTransitionMedia): void;
  resetGameDayTracking(cityId: string, simTime: number): void;
  observeActiveCityGameDay(): void;
  triggerHideVisitSnapshotUpload(isDirty: boolean): void;
  dispose(): void;
}

interface DeferredCityEndRecord {
  readonly cityId: string;
  readonly endedCity: EndedCitySummary;
  visitSnapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
}

interface BridgeRuntime {
  readonly host: FlowMyCityHost;
  readonly visitSnapshotManager: VisitSnapshotManager;
  readonly controller: MyCityController;
  readonly unsubAd: () => void;
  playerNickname: string | null;
  playerNameStatus: NameStatus;
  avatarId: number;
  deferredCityEnd: DeferredCityEndRecord | null;
  endedMediaToken: number;
  readonly lastObservedGameDay: Map<string, number>;
  disposed: boolean;
}

function computeGameDayFromSimTime(simTime: number): number {
  return Math.floor(Math.max(0, simTime) / GAME_DAY_SIM_SECONDS);
}

function resolvePopulationForActiveCity(
  session: CitySimSession | null,
  city: ActiveCityBootstrap,
): number {
  return session ? countCityTotalPopulation(session.getState()) : (city.population ?? 0);
}

function buildActiveCityContext(rt: BridgeRuntime): ActiveCityContext | null {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city') return null;
  const session = rt.host.getActiveSession();
  const sync = rt.host.getSyncController();
  const syncSnap = sync?.getStatus();
  const city = cur.city;
  return {
    city,
    avatarId: rt.avatarId,
    isOnline: !cur.offline && cur.sessionId !== null,
    level: session ? session.getState().level : city.level,
    population: resolvePopulationForActiveCity(session, city),
    syncSeq: syncSnap?.syncSeq ?? city.syncSeq,
    terrain: cur.terrain ?? rt.host.getCachedTerrain(city.terrainCacheKey),
    getSaveData: () => {
      const seq = syncSnap?.syncSeq ?? city.syncSeq;
      if (session) return session.exportSave(seq);
      const local = sync?.saveManager.loadLocal();
      if (local) return local.data;
      throw new Error('无法导出当前城市存档');
    },
  };
}

function computeProfileFieldsForCity(
  rt: BridgeRuntime,
  city: ActiveCityBootstrap,
): CityScreenProfileFields {
  const blocked = rt.host.isUpdateOverlayBlocking() || rt.host.isOfflineCardBlockingS2();
  const forcedRenameTarget: ForcedRenameTarget = resolveForcedRenameTarget({
    cityNameStatus: city.nameStatus,
    playerNameStatus: rt.playerNameStatus,
    blockedByHigherPriority: blocked,
  });
  return {
    nameStatus: city.nameStatus,
    nameChangedAt: city.nameChangedAt ?? null,
    displayCityName: resolveCityDisplayName(city, rt.avatarId),
    playerNickname: rt.playerNickname,
    playerNameStatus: rt.playerNameStatus,
    avatarId: rt.avatarId,
    forcedRenameTarget,
  };
}

function applyProfileFieldsToCurrentCity(rt: BridgeRuntime): void {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city') return;
  const fields = computeProfileFieldsForCity(rt, cur.city);
  if (
    cur.nameStatus === fields.nameStatus &&
    cur.nameChangedAt === fields.nameChangedAt &&
    cur.displayCityName === fields.displayCityName &&
    cur.playerNickname === fields.playerNickname &&
    cur.playerNameStatus === fields.playerNameStatus &&
    cur.avatarId === fields.avatarId &&
    cur.forcedRenameTarget === fields.forcedRenameTarget
  ) {
    return;
  }
  rt.host.store.set({ ...cur, ...fields });
}

function persistLocalCitySnapshot(
  rt: BridgeRuntime,
  city: ActiveCityBootstrap,
  money: number,
): void {
  const playerId = rt.host.getPlayerId();
  if (!playerId) return;
  writeLocalCityCache(rt.host.storage, {
    playerId,
    city,
    money,
    savedAt: rt.host.getServerNowMs(),
  });
}

function applyPaidRenameLocalDeduction(rt: BridgeRuntime, feeCharged: number): void {
  if (feeCharged <= 0) return;
  const sync = rt.host.getSyncController();
  const session = rt.host.getActiveSession();
  if (sync) {
    sync.applyServerDirectMoneyDelta(-feeCharged, false);
    if (session) session.setMoney(sync.getStatus().money);
    return;
  }
  if (session) {
    session.setMoney(session.getState().money - feeCharged);
  }
}

function handleCityRenamedInRuntime(rt: BridgeRuntime, result: CityRenameResult): void {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city' || cur.city.cityId !== result.cityId) return;

  applyPaidRenameLocalDeduction(rt, result.feeCharged);

  const latest = rt.host.store.get();
  if (latest.screen !== 'city' || latest.city.cityId !== result.cityId) return;
  const nextCity: ActiveCityBootstrap = {
    ...latest.city,
    name: result.name,
    nameStatus: result.nameStatus,
    nameChangedAt: result.nameChangedAt,
  };
  rt.host.setLastCity(nextCity);
  const sync = rt.host.getSyncController();
  const nextMoney = sync ? sync.getStatus().money : latest.money - result.feeCharged;
  persistLocalCitySnapshot(rt, nextCity, nextMoney);

  const fields = computeProfileFieldsForCity(rt, nextCity);
  const nextState: CityScreenState = {
    ...latest,
    ...(!sync ? { money: nextMoney } : {}),
    city: nextCity,
    usedDefaultName: nextCity.nameStatus === 'default',
    ...fields,
  };
  rt.host.store.set(nextState);
}

function readEndedCityProfileFields(rt: BridgeRuntime): EndedCityProfileFields {
  return {
    playerNickname: rt.playerNickname,
    playerNameStatus: rt.playerNameStatus,
    avatarId: rt.avatarId,
  };
}

function applyProfileFieldsToCurrentEndedCity(rt: BridgeRuntime): void {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city_ended') return;
  if (
    cur.playerNickname === rt.playerNickname &&
    cur.playerNameStatus === rt.playerNameStatus &&
    cur.avatarId === rt.avatarId
  ) {
    return;
  }
  rt.host.store.set({ ...cur, ...readEndedCityProfileFields(rt) });
}

function handleProfileUpdatedInRuntime(
  rt: BridgeRuntime,
  result: AccountUpdateProfileResult,
): void {
  rt.playerNickname = result.nickname;
  rt.playerNameStatus = result.nameStatus;
  rt.avatarId = result.avatarId;
  applyProfileFieldsToCurrentCity(rt);
  applyProfileFieldsToCurrentEndedCity(rt);
}

function collectAllKnownCityIds(rt: BridgeRuntime): Set<string> {
  const ids = new Set<string>();
  const cur = rt.host.store.get();
  if (cur.screen === 'city') ids.add(cur.city.cityId);
  if (cur.screen === 'city_ended') ids.add(cur.endedCity.cityId);
  if (cur.screen === 'session_conflict') ids.add(cur.cityId);
  const lastCity = rt.host.getLastCity();
  if (lastCity) ids.add(lastCity.cityId);
  const lastEnded = rt.host.getLastEndedCity();
  if (lastEnded) ids.add(lastEnded.cityId);
  const cached = readLocalCityCache(rt.host.storage);
  if (cached) ids.add(cached.city.cityId);
  return ids;
}

function clearCityLocalFiles(
  storage: StartFlowStorage,
  binaryStorage: SaveBinaryStorage | undefined,
  cityId: string,
): void {
  if (!cityId) return;
  storage.remove(buildSyncQueueStorageKey(cityId));
  storage.remove(buildOfflineCollectedStorageKey(cityId));
  storage.remove(buildLocalSaveMetaKey(cityId));
  binaryStorage?.removeLocalBytes(buildLocalSaveSlotKey(cityId, 'a'));
  binaryStorage?.removeLocalBytes(buildLocalSaveSlotKey(cityId, 'b'));
}

async function handleAccountDeletedInRuntime(rt: BridgeRuntime): Promise<void> {
  const cityIds = collectAllKnownCityIds(rt);
  rt.deferredCityEnd = null;
  rt.endedMediaToken += 1;
  rt.lastObservedGameDay.clear();
  rt.visitSnapshotManager.clearCache();
  rt.playerNickname = null;
  rt.playerNameStatus = 'default';
  rt.avatarId = 1;

  rt.host.resetAllRuntimeBeforeAccountRestart();
  clearLocalCityCache(rt.host.storage);
  rt.host.storage.remove(PRIVACY_VERSION_STORAGE_KEY);
  for (const id of cityIds) {
    clearCityLocalFiles(rt.host.storage, rt.host.binaryStorage, id);
  }
  await rt.host.restartAsNewPlayer();
}

function buildFallbackEndedSummary(
  rt: BridgeRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession | null,
): EndedCitySummary {
  return {
    cityId: city.cityId,
    name: resolveCityDisplayName(city, rt.avatarId),
    endReason: 'ended',
    endedAt: rt.host.getServerNowMs(),
    level: session ? session.getState().level : city.level,
    population: resolvePopulationForActiveCity(session, city),
    regionName: city.regionName,
    climate: city.climate,
    ...(city.visitFile ? { visitFile: city.visitFile } : {}),
    terrainFileId: city.terrainFileId,
    terrainCacheKey: city.terrainCacheKey,
    terrainVersion: city.terrainVersion,
  };
}

function patchEndedCityIfActive(
  rt: BridgeRuntime,
  cityId: string,
  updater: (cur: CityEndedScreenState) => CityEndedScreenState,
): void {
  if (rt.disposed) return;
  const cur = rt.host.store.get();
  if (cur.screen !== 'city_ended' || cur.endedCity.cityId !== cityId) return;
  const next = updater(cur);
  rt.host.setLastEndedCity(next.endedCity);
  rt.host.store.set(next);
}

async function enrichEndedCityReasonBestEffort(rt: BridgeRuntime, cityId: string): Promise<void> {
  if (!cityId) return;
  try {
    const list = await rt.host.client.listCities();
    const matched = list.historyCities.find((item) => item.cityId === cityId);
    if (!matched) return;
    patchEndedCityIfActive(rt, cityId, (cur) => ({
      ...cur,
      endedCity: {
        ...cur.endedCity,
        name: resolveCityDisplayName(matched, rt.avatarId),
        endReason: matched.endReason,
        endedAt: matched.endedAt,
        level: matched.level,
        population: matched.population,
        regionName: matched.regionName,
        climate: matched.climate,
        ...(matched.visitFile ? { visitFile: matched.visitFile } : {}),
        terrainFileId: matched.terrainFileId,
        terrainCacheKey: matched.terrainCacheKey,
        terrainVersion: matched.terrainVersion,
      },
    }));
  } catch {
    // 离线或拉取失败时保留当前兜底摘要，绝不阻塞 K1 展示。
  }
}

function fireFinalVisitUploadOnEnd(
  rt: BridgeRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession | null,
  syncSeq: number,
  deferredRef: DeferredCityEndRecord | null,
): void {
  if (!session) return;
  let save: ReturnType<CitySimSession['exportSave']>;
  try {
    save = session.exportSave(syncSeq);
  } catch {
    return;
  }
  const level = session.getState().level;
  void rt.visitSnapshotManager
    .tryUploadVisitSnapshot({
      cityId: city.cityId,
      syncSeq,
      save,
      level,
      climate: city.climate,
      force: true,
    })
    .then((upload) => {
      if (deferredRef && upload.snapshot) {
        deferredRef.visitSnapshot = upload.snapshot;
      }
      if (!upload.snapshot && !upload.visitFile) return;
      patchEndedCityIfActive(rt, city.cityId, (cur) => ({
        ...cur,
        endedCity: upload.visitFile
          ? { ...cur.endedCity, visitFile: upload.visitFile }
          : cur.endedCity,
        visitSnapshot: cur.visitSnapshot ?? upload.snapshot,
      }));
    });
}

function handleMidPlayCityEndedInRuntime(
  rt: BridgeRuntime,
  fallbackCity: ActiveCityBootstrap,
): void {
  const cur = rt.host.store.get();
  if (cur.screen === 'city_ended') return;
  if (rt.deferredCityEnd?.cityId === fallbackCity.cityId) return;

  const session = rt.host.getActiveSession();
  const sync = rt.host.getSyncController();
  const syncSeq = sync?.getStatus().syncSeq ?? fallbackCity.syncSeq;
  const terrain =
    (cur.screen === 'city' ? cur.terrain : null) ??
    rt.host.getCachedTerrain(fallbackCity.terrainCacheKey);
  const endedCity = buildFallbackEndedSummary(rt, fallbackCity, session);

  if (rt.host.adController.isPlayingVideo()) {
    const deferred: DeferredCityEndRecord = {
      cityId: fallbackCity.cityId,
      endedCity,
      visitSnapshot: null,
      terrain,
    };
    rt.deferredCityEnd = deferred;
    fireFinalVisitUploadOnEnd(rt, fallbackCity, session, syncSeq, deferred);
    rt.host.adController.notifyCityEnded();
    rt.host.cleanupActiveCityForDeferredEnd(fallbackCity.cityId);
    return;
  }

  fireFinalVisitUploadOnEnd(rt, fallbackCity, session, syncSeq, null);
  rt.host.enterEndedCityImmediate(endedCity, { terrain });
  void enrichEndedCityReasonBestEffort(rt, fallbackCity.cityId);
}

function flushDeferredCityEndInRuntime(rt: BridgeRuntime): boolean {
  const deferred = rt.deferredCityEnd;
  if (!deferred || rt.host.adController.isPlayingVideo()) return false;
  rt.deferredCityEnd = null;
  rt.host.enterEndedCityImmediate(deferred.endedCity, {
    visitSnapshot: deferred.visitSnapshot,
    terrain: deferred.terrain,
  });
  void enrichEndedCityReasonBestEffort(rt, deferred.cityId);
  return true;
}

function fetchEndedSnapshotIfNeeded(
  rt: BridgeRuntime,
  endedCity: EndedCitySummary,
  initial?: EndedCityTransitionMedia,
): Promise<VisitSnapshotData | null> {
  if (initial?.visitSnapshot) return Promise.resolve(initial.visitSnapshot);
  if (!endedCity.visitFile) return Promise.resolve(null);
  return rt.visitSnapshotManager.loadVisitSnapshot(endedCity.visitFile);
}

function fetchEndedTerrainIfNeeded(
  rt: BridgeRuntime,
  endedCity: EndedCitySummary,
  initial?: EndedCityTransitionMedia,
): Promise<TerrainData | null> {
  if (initial?.terrain) return Promise.resolve(initial.terrain);
  if (!endedCity.terrainFileId || !endedCity.terrainCacheKey) return Promise.resolve(null);
  return rt.visitSnapshotManager.loadCityTerrainForVisit({
    terrainFileId: endedCity.terrainFileId,
    terrainCacheKey: endedCity.terrainCacheKey,
  });
}

function loadEndedCityMediaInRuntime(
  rt: BridgeRuntime,
  endedCity: EndedCitySummary,
  initial?: EndedCityTransitionMedia,
): void {
  const token = ++rt.endedMediaToken;
  const needSnapshot = !initial?.visitSnapshot && Boolean(endedCity.visitFile);
  const needTerrain =
    !initial?.terrain && Boolean(endedCity.terrainFileId && endedCity.terrainCacheKey);
  if (!needSnapshot && !needTerrain) return;

  void Promise.all([
    fetchEndedSnapshotIfNeeded(rt, endedCity, initial),
    fetchEndedTerrainIfNeeded(rt, endedCity, initial),
  ]).then(([visitSnapshot, terrain]) => {
    if (rt.disposed || rt.endedMediaToken !== token) return;
    patchEndedCityIfActive(rt, endedCity.cityId, (cur) => ({
      ...cur,
      visitSnapshot: cur.visitSnapshot ?? visitSnapshot,
      terrain: cur.terrain ?? terrain,
    }));
  });
}

function uploadActiveCityVisitBestEffort(
  rt: BridgeRuntime,
  opts: { readonly gameDay?: number; readonly force?: boolean },
): void {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city' || cur.offline || cur.sessionId === null) return;
  if (rt.host.isCatchingUp()) return;
  const session = rt.host.getActiveSession();
  const sync = rt.host.getSyncController();
  if (!session || !sync) return;

  const syncSeq = sync.getStatus().syncSeq;
  const gameDay = opts.gameDay ?? computeGameDayFromSimTime(session.getState().simTime);
  let save: ReturnType<CitySimSession['exportSave']>;
  try {
    save = session.exportSave(syncSeq);
  } catch {
    return;
  }
  void rt.visitSnapshotManager.tryUploadVisitSnapshot({
    cityId: cur.city.cityId,
    syncSeq,
    save,
    level: session.getState().level,
    climate: cur.city.climate,
    gameDay,
    force: opts.force,
  });
}

function observeGameDayInRuntime(rt: BridgeRuntime): void {
  const cur = rt.host.store.get();
  if (cur.screen !== 'city' || cur.offline || cur.sessionId === null || rt.host.isCatchingUp()) {
    return;
  }
  const session = rt.host.getActiveSession();
  if (!session) return;
  const cityId = cur.city.cityId;
  const currentDay = computeGameDayFromSimTime(session.getState().simTime);
  const prevDay = rt.lastObservedGameDay.get(cityId);
  if (prevDay === undefined) {
    rt.lastObservedGameDay.set(cityId, currentDay);
    return;
  }
  if (currentDay > prevDay) {
    rt.lastObservedGameDay.set(cityId, currentDay);
    uploadActiveCityVisitBestEffort(rt, { gameDay: currentDay });
  }
}

function applySyncViolationInRuntime(
  rt: BridgeRuntime,
  cityId: string,
  result: CitySyncResult,
): void {
  if (result.playerNickname !== undefined) {
    rt.playerNickname = result.playerNickname;
  }
  if (result.playerNameStatus !== undefined) {
    rt.playerNameStatus = result.playerNameStatus;
  }
  const cur = rt.host.store.get();
  if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;

  const nextCity: ActiveCityBootstrap = {
    ...cur.city,
    ...(result.cityName !== undefined ? { name: result.cityName } : {}),
    ...(result.cityNameStatus !== undefined ? { nameStatus: result.cityNameStatus } : {}),
  };
  rt.host.setLastCity(nextCity);
  const fields = computeProfileFieldsForCity(rt, nextCity);
  rt.host.store.set({
    ...cur,
    city: nextCity,
    usedDefaultName: nextCity.nameStatus === 'default',
    ...fields,
  });
}

function initBridgeRuntime(host: FlowMyCityHost): BridgeRuntime {
  const visitSnapshotManager = createVisitSnapshotManager({
    client: host.client,
    cloudStorage: host.cloudStorage,
    binaryStorage: host.binaryStorage,
  });

  const rt: BridgeRuntime = {
    host,
    visitSnapshotManager,
    controller: null as unknown as MyCityController,
    unsubAd: () => undefined,
    playerNickname: null,
    playerNameStatus: 'default',
    avatarId: 1,
    deferredCityEnd: null,
    endedMediaToken: 0,
    lastObservedGameDay: new Map(),
    disposed: false,
  };

  (rt as { controller: MyCityController }).controller = createMyCityController({
    client: host.client,
    adController: host.adController,
    visitSnapshotManager,
    getServerNowMs: () => host.getServerNowMs(),
    getActiveCityContext: () => buildActiveCityContext(rt),
    flushSyncBestEffort: async () => {
      await host.getSyncController()?.syncNow();
    },
    onCityRenamed: (result) => {
      handleCityRenamedInRuntime(rt, result);
    },
    onProfileUpdated: (result) => {
      handleProfileUpdatedInRuntime(rt, result);
    },
    onCityEndedByPlayer: ({ endedCity, visitSnapshot, terrain }) => {
      rt.deferredCityEnd = null;
      host.enterEndedCityImmediate(endedCity, { visitSnapshot, terrain });
    },
    onAccountDeleted: () => handleAccountDeletedInRuntime(rt),
    onServerError: (error) => {
      host.handleServerError(error);
    },
    getCurrentEndedCity: () => {
      const cur = host.store.get();
      return cur.screen === 'city_ended' ? cur.endedCity : host.getLastEndedCity();
    },
  });

  (rt as { unsubAd: () => void }).unsubAd = host.adController.subscribe(() => {
    if (rt.deferredCityEnd && !host.adController.isPlayingVideo() && !host.adController.isBusy()) {
      flushDeferredCityEndInRuntime(rt);
    }
  });
  return rt;
}

/** 创建启动状态机的我的城市、参观快照与 S2 强制改名协调器。 */
export function createStartFlowMyCityCoordinator(host: FlowMyCityHost): StartFlowMyCityCoordinator {
  const rt = initBridgeRuntime(host);
  return {
    controller: rt.controller,
    visitSnapshotManager: rt.visitSnapshotManager,
    syncProfileFromEnter(enter) {
      rt.playerNickname = enter.nickname;
      rt.playerNameStatus = enter.playerNameStatus ?? (enter.nickname ? 'approved' : 'default');
      rt.avatarId = enter.avatarId;
      applyProfileFieldsToCurrentEndedCity(rt);
    },
    syncProfileFromResume(res) {
      if (res.playerNameStatus !== undefined) {
        rt.playerNameStatus = res.playerNameStatus;
      }
      applyProfileFieldsToCurrentCity(rt);
      applyProfileFieldsToCurrentEndedCity(rt);
    },
    applySyncViolationFields: (cityId, result) => {
      applySyncViolationInRuntime(rt, cityId, result);
    },
    buildCityProfileFields: (city) => computeProfileFieldsForCity(rt, city),
    getEndedCityProfileFields: () => readEndedCityProfileFields(rt),
    refreshCityProfileAndS2: () => {
      applyProfileFieldsToCurrentCity(rt);
    },
    handleMidPlayCityEnded: (fallbackCity) => {
      handleMidPlayCityEndedInRuntime(rt, fallbackCity);
    },
    flushDeferredCityEndedIfReady: () => flushDeferredCityEndInRuntime(rt),
    hasDeferredCityEnded: () => rt.deferredCityEnd !== null,
    clearDeferredCityEnded() {
      rt.deferredCityEnd = null;
    },
    loadEndedCityMediaAsync: (endedCity, initial) => {
      loadEndedCityMediaInRuntime(rt, endedCity, initial);
    },
    resetGameDayTracking(cityId, simTime) {
      rt.lastObservedGameDay.set(cityId, computeGameDayFromSimTime(simTime));
    },
    observeActiveCityGameDay: () => {
      observeGameDayInRuntime(rt);
    },
    triggerHideVisitSnapshotUpload(isDirty) {
      uploadActiveCityVisitBestEffort(rt, { force: isDirty });
    },
    dispose() {
      rt.disposed = true;
      rt.deferredCityEnd = null;
      rt.endedMediaToken += 1;
      rt.lastObservedGameDay.clear();
      rt.unsubAd();
    },
  };
}
