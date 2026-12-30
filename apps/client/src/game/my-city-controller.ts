/**
 * 我的城市（J1）、城市结束（K2 → K1）、历史城市只读查看（I3b）、改名（J2 / S2）与账号管理（J3）主控器。
 *
 * 无 Pixi / DOM / wx 依赖，统一封装：
 * - 30 天改名费用纯判定与改名前同步冲刷 + 服务端直扣回写；
 * - S2 强制改名队列优先级判定（城市名优先于昵称，排队在 K1 与 B2 之后）；
 * - K2 结束城市经 RewardedAdController（支持广告不可用直接结束）并补传最后一张参观快照；
 * - J1 列表、删历史城与 I3b 只读参观快照 + 地形加载；
 * - J3 改昵称/头像与立即注销账号。
 */

import type {
  AccountDeleteResult,
  AccountUpdateProfileResult,
  ActiveCityBootstrap,
  CityDeleteHistoryResult,
  CityListResult,
  CityRenameResult,
  EndedCitySummary,
  HistoryCitySummary,
  NameStatus,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, type CitySaveData, type VisitSnapshotData } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import {
  type GameClient,
  GameClientError,
  toGameClientError,
  type UpdateProfileInput,
} from '../net/game-client';
import type { AdTriggerOutcome, RewardedAdController } from './rewarded-ad-controller';
import { DAY_MS, type ForcedRenameTarget } from './start-flow-types';
import type { VisitSnapshotManager } from './visit-snapshot-manager';

/** 城市免费改名冷却时长（30 个自然日）。 */
export const CITY_RENAME_FREE_INTERVAL_MS = 30 * DAY_MS;

/** 城市改名费用与冷却状态。 */
export interface CityRenameFeeInfo {
  readonly isFree: boolean;
  readonly fee: number;
  readonly daysUntilFree: number;
}

/** I3b 历史城市只读查看所需的快照与地形数据（缺失快照时 visitSnapshot 为 null）。 */
export interface HistoryVisitData {
  readonly summary: HistoryCitySummary;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
}

/** K2 结束当前城市操作结果。 */
export type EndCurrentCityResult =
  | { readonly status: 'ended'; readonly endedCity: EndedCitySummary }
  | { readonly status: 'dismissed' }
  | { readonly status: 'unavailable'; readonly message: string }
  | { readonly status: 'busy' }
  | { readonly status: 'disabled'; readonly message: string }
  | { readonly status: 'failed'; readonly error: GameClientError; readonly message: string };

/** 在用城市实时快照上下文（供改名与主动结束城市读取）。 */
export interface ActiveCityContext {
  readonly city: ActiveCityBootstrap;
  readonly isOnline: boolean;
  readonly level: number;
  readonly population: number;
  readonly syncSeq: number;
  readonly terrain: TerrainData | null;
  readonly getSaveData: () => CitySaveData;
}

/** 玩家主动结束城市完成后交给状态机的结果载荷。 */
export interface PlayerEndedCityPayload {
  readonly endedCity: EndedCitySummary;
  readonly visitSnapshot: VisitSnapshotData | null;
  readonly terrain: TerrainData | null;
}

/** `createMyCityController` 依赖项。 */
export interface MyCityControllerDependencies {
  readonly client: Pick<
    GameClient,
    | 'listCities'
    | 'renameCity'
    | 'deleteHistoryCity'
    | 'registerVisitSnapshot'
    | 'updateProfile'
    | 'deleteAccount'
  >;
  readonly adController: RewardedAdController;
  readonly visitSnapshotManager: VisitSnapshotManager;
  readonly getServerNowMs: () => number;
  readonly getActiveCityContext: () => ActiveCityContext | null;
  readonly flushSyncBestEffort: () => Promise<void>;
  readonly onCityRenamed: (result: CityRenameResult) => void;
  readonly onProfileUpdated: (result: AccountUpdateProfileResult) => void;
  readonly onCityEndedByPlayer: (payload: PlayerEndedCityPayload) => void;
  readonly onAccountDeleted: () => Promise<void>;
  readonly onServerError?: (error: GameClientError) => void;
  readonly getCurrentEndedCity?: () => EndedCitySummary | null;
}

/** 我的城市、城市结束与账号控制器公开接口。 */
export interface MyCityController {
  listMyCities(): Promise<CityListResult>;
  deleteHistoryCity(cityId: string): Promise<CityDeleteHistoryResult>;
  loadHistoryVisit(summary: HistoryCitySummary): Promise<HistoryVisitData>;
  getCityRenameFeeInfo(): CityRenameFeeInfo | null;
  renameCity(name: string): Promise<CityRenameResult>;
  updateProfile(input: UpdateProfileInput): Promise<AccountUpdateProfileResult>;
  endCurrentCity(): Promise<EndCurrentCityResult>;
  deleteAccount(): Promise<AccountDeleteResult>;
  getVisitSnapshotManager(): VisitSnapshotManager;
}

/**
 * 纯函数计算城市改名费用与冷却剩余天数（以服务端时间为准，边界为精确 30 天）：
 * - 违规态（`nameStatus === 'violated'`）：免费，不占 30 天冷却；
 * - 首次改名（`nameChangedAt === null`）：免费；
 * - 距上次改名满 30 天（`serverNowMs - nameChangedAt >= 30 * DAY_MS`）：免费；
 * - 不足 30 天：收费 `BALANCE_CONFIG_V1.money.renameCityFee`（500,000 分 = ¥5,000）。
 */
export function computeCityRenameFeeInfo(params: {
  readonly nameStatus: NameStatus;
  readonly nameChangedAt: number | null;
  readonly serverNowMs: number;
}): CityRenameFeeInfo {
  if (params.nameStatus === 'violated' || params.nameChangedAt === null) {
    return { isFree: true, fee: 0, daysUntilFree: 0 };
  }
  const elapsed = params.serverNowMs - params.nameChangedAt;
  if (elapsed >= CITY_RENAME_FREE_INTERVAL_MS) {
    return { isFree: true, fee: 0, daysUntilFree: 0 };
  }
  const remainingMs = CITY_RENAME_FREE_INTERVAL_MS - elapsed;
  return {
    isFree: false,
    fee: BALANCE_CONFIG_V1.money.renameCityFee,
    daysUntilFree: Math.max(1, Math.ceil(remainingMs / DAY_MS)),
  };
}

/**
 * 计算 S2 强制改名卡片目标：
 * - 被更高优先级画面（L2、N2、K1、B2 离线收益卡或补算）挡住时返回 `null`；
 * - 城市名与昵称同时违规时先弹 `'city'`，改好后再弹 `'nickname'`。
 */
export function resolveForcedRenameTarget(params: {
  readonly cityNameStatus: NameStatus | null;
  readonly playerNameStatus: NameStatus;
  readonly blockedByHigherPriority: boolean;
}): ForcedRenameTarget {
  if (params.blockedByHigherPriority) return null;
  if (params.cityNameStatus === 'violated') return 'city';
  if (params.playerNameStatus === 'violated') return 'nickname';
  return null;
}

function forwardFatalOrSessionError(
  deps: MyCityControllerDependencies,
  error: GameClientError,
): void {
  if (
    error.code === 'CITY_ENDED' ||
    error.code === 'SESSION_EXPIRED' ||
    error.code === 'ACCOUNT_RESTRICTED' ||
    error.code === 'CLIENT_OUTDATED' ||
    error.code === 'CONFIG_OUTDATED' ||
    error.code === 'MAINTENANCE'
  ) {
    deps.onServerError?.(error);
  }
}

async function runListMyCities(deps: MyCityControllerDependencies): Promise<CityListResult> {
  try {
    return await deps.client.listCities();
  } catch (rawError) {
    const err = toGameClientError(rawError);
    forwardFatalOrSessionError(deps, err);
    throw err;
  }
}

async function runDeleteHistoryCity(
  deps: MyCityControllerDependencies,
  cityId: string,
): Promise<CityDeleteHistoryResult> {
  try {
    return await deps.client.deleteHistoryCity(cityId);
  } catch (rawError) {
    const err = toGameClientError(rawError);
    forwardFatalOrSessionError(deps, err);
    throw err;
  }
}

async function runLoadHistoryVisit(
  deps: MyCityControllerDependencies,
  summary: HistoryCitySummary,
): Promise<HistoryVisitData> {
  const [visitSnapshot, terrain] = await Promise.all([
    summary.visitFile
      ? deps.visitSnapshotManager.loadVisitSnapshot(summary.visitFile)
      : Promise.resolve(null),
    deps.visitSnapshotManager.loadCityTerrainForVisit({
      terrainFileId: summary.terrainFileId,
      terrainCacheKey: summary.terrainCacheKey,
    }),
  ]);
  return { summary, visitSnapshot, terrain };
}

async function runRenameCity(
  deps: MyCityControllerDependencies,
  name: string,
): Promise<CityRenameResult> {
  const initialCtx = deps.getActiveCityContext();
  if (!initialCtx) {
    throw new GameClientError({ kind: 'server', code: 'NOT_FOUND', message: '当前无在用城市' });
  }
  if (!initialCtx.isOnline) {
    throw new GameClientError({ kind: 'network', message: '需联网才能修改城市名' });
  }

  try {
    await deps.flushSyncBestEffort();
  } catch {
    // 冲刷同步失败时不静默吞错：若已掉线/城市已结束由下方检查或服务端返回明确错误。
  }

  const ctx = deps.getActiveCityContext();
  if (ctx?.city.cityId !== initialCtx.city.cityId) {
    throw new GameClientError({ kind: 'server', code: 'CITY_ENDED', message: '城市已结束' });
  }

  try {
    const result = await deps.client.renameCity({ cityId: ctx.city.cityId, name });
    deps.onCityRenamed(result);
    return result;
  } catch (rawError) {
    const err = toGameClientError(rawError);
    forwardFatalOrSessionError(deps, err);
    throw err;
  }
}

async function runUpdateProfile(
  deps: MyCityControllerDependencies,
  input: UpdateProfileInput,
): Promise<AccountUpdateProfileResult> {
  try {
    const result = await deps.client.updateProfile(input);
    deps.onProfileUpdated(result);
    return result;
  } catch (rawError) {
    const err = toGameClientError(rawError);
    forwardFatalOrSessionError(deps, err);
    throw err;
  }
}

function mapNonCompletedEndOutcome(
  deps: MyCityControllerDependencies,
  outcome: Exclude<AdTriggerOutcome, { readonly status: 'completed' }>,
  fallbackEndedCity: EndedCitySummary,
): EndCurrentCityResult {
  if (outcome.status === 'city_ended') {
    return { status: 'ended', endedCity: deps.getCurrentEndedCity?.() ?? fallbackEndedCity };
  }
  if (outcome.status === 'dismissed') return { status: 'dismissed' };
  if (outcome.status === 'busy') return { status: 'busy' };
  if (outcome.status === 'unavailable') {
    return { status: 'unavailable', message: '当前广告暂不可用' };
  }
  if (outcome.status === 'disabled') {
    const message = outcome.reason === 'offline' ? '需联网才能结束城市' : '当前无法结束城市';
    return { status: 'disabled', message };
  }
  if (outcome.status === 'pending_timeout') {
    return {
      status: 'failed',
      error: new GameClientError({ kind: 'timeout', message: '结束城市确认超时' }),
      message: '确认超时，请稍后重试',
    };
  }
  return { status: 'failed', error: outcome.error, message: outcome.userMessage };
}

function buildEndedCitySummaryFromContext(
  ctx: ActiveCityContext,
  endedAt: number,
  visitFile?: string | null,
): EndedCitySummary {
  const effectiveVisitFile = visitFile ?? ctx.city.visitFile;
  return {
    cityId: ctx.city.cityId,
    name: ctx.city.name,
    endReason: 'player_ended',
    endedAt,
    level: ctx.level,
    population: ctx.population,
    regionName: ctx.city.regionName,
    climate: ctx.city.climate,
    ...(effectiveVisitFile ? { visitFile: effectiveVisitFile } : {}),
    terrainFileId: ctx.city.terrainFileId,
    terrainCacheKey: ctx.city.terrainCacheKey,
    terrainVersion: ctx.city.terrainVersion,
  };
}

async function runEndCurrentCity(
  deps: MyCityControllerDependencies,
): Promise<EndCurrentCityResult> {
  const ctx = deps.getActiveCityContext();
  if (!ctx) {
    return { status: 'disabled', message: '当前无在用城市' };
  }
  const capturedSave = ctx.getSaveData();
  const capturedTerrain = ctx.terrain;
  const fallbackEndedCity = buildEndedCitySummaryFromContext(ctx, deps.getServerNowMs());

  const outcome = await deps.adController.trigger({
    purpose: 'end_city',
    cityId: ctx.city.cityId,
    targetId: ctx.city.cityId,
    isOnline: ctx.isOnline,
    cityLevel: ctx.level,
  });
  if (outcome.status !== 'completed') {
    return mapNonCompletedEndOutcome(deps, outcome, fallbackEndedCity);
  }

  const upload = await deps.visitSnapshotManager.tryUploadVisitSnapshot({
    cityId: ctx.city.cityId,
    syncSeq: ctx.syncSeq,
    save: capturedSave,
    level: ctx.level,
    climate: ctx.city.climate,
    force: true,
  });
  const endedCity = buildEndedCitySummaryFromContext(ctx, deps.getServerNowMs(), upload.visitFile);
  deps.onCityEndedByPlayer({
    endedCity,
    visitSnapshot: upload.snapshot,
    terrain: capturedTerrain,
  });
  return { status: 'ended', endedCity };
}

async function runDeleteAccount(deps: MyCityControllerDependencies): Promise<AccountDeleteResult> {
  try {
    const result = await deps.client.deleteAccount();
    await deps.onAccountDeleted();
    return result;
  } catch (rawError) {
    const err = toGameClientError(rawError);
    forwardFatalOrSessionError(deps, err);
    throw err;
  }
}

/** 创建我的城市、城市结束、改名与账号主控器。 */
export function createMyCityController(deps: MyCityControllerDependencies): MyCityController {
  return {
    listMyCities: () => runListMyCities(deps),
    deleteHistoryCity: (cityId) => runDeleteHistoryCity(deps, cityId),
    loadHistoryVisit: (summary) => runLoadHistoryVisit(deps, summary),
    getCityRenameFeeInfo() {
      const ctx = deps.getActiveCityContext();
      if (!ctx) return null;
      return computeCityRenameFeeInfo({
        nameStatus: ctx.city.nameStatus,
        nameChangedAt: ctx.city.nameChangedAt ?? null,
        serverNowMs: deps.getServerNowMs(),
      });
    },
    renameCity: (name) => runRenameCity(deps, name),
    updateProfile: (input) => runUpdateProfile(deps, input),
    endCurrentCity: () => runEndCurrentCity(deps),
    deleteAccount: () => runDeleteAccount(deps),
    getVisitSnapshotManager: () => deps.visitSnapshotManager,
  };
}
