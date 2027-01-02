import {
  type AccountCompleteConnectGuideResult,
  accountCompleteConnectGuideResultSchema,
  type AccountDeleteResult,
  accountDeleteResultSchema,
  type AccountUpdateProfileRequest,
  type AccountUpdateProfileResult,
  accountUpdateProfileResultSchema,
  type AdBeginRequest,
  type AdBeginResult,
  adBeginResultSchema,
  type AdCompleteResult,
  adCompleteResultSchema,
  type AdFreeClaimRequest,
  type AdFreeClaimResult,
  adFreeClaimResultSchema,
  type AdStatusResult,
  adStatusResultSchema,
  type BorderCheckEdgeRequest,
  type BorderCheckEdgeResult,
  borderCheckEdgeResultSchema,
  type BorderListResult,
  borderListResultSchema,
  type CityCreateResult,
  cityCreateResultSchema,
  type CityDeleteHistoryResult,
  cityDeleteHistoryResultSchema,
  type CityListResult,
  cityListResultSchema,
  type CityNeighborsResult,
  cityNeighborsResultSchema,
  type CityRegisterVisitRequest,
  type CityRegisterVisitResult,
  cityRegisterVisitResultSchema,
  type CityRenameRequest,
  type CityRenameResult,
  cityRenameResultSchema,
  type CitySyncRequest,
  type CitySyncResult,
  citySyncResultSchema,
  type CityVisitRequest,
  type CityVisitResult,
  cityVisitResultSchema,
  type CreditListRequest,
  type CreditListResult,
  creditListResultSchema,
  type EnterResult,
  enterResultSchema,
  type ErrorCode,
  type FriendListResult,
  friendListResultSchema,
  type FriendRequestResult,
  friendRequestResultSchema,
  type FriendRespondRequest,
  type FriendRespondResult,
  friendRespondResultSchema,
  type GameRequest,
  gameResponseSchema,
  type InviteCreateResult,
  inviteCreateResultSchema,
  type LevelUpRequest,
  type LevelUpResult,
  levelUpResultSchema,
  type MailClaimRewardRequest,
  type MailClaimRewardResult,
  mailClaimRewardResultSchema,
  type MailListRequest,
  type MailListResult,
  mailListResultSchema,
  type MailMarkReadRequest,
  type MailMarkReadResult,
  mailMarkReadResultSchema,
  type NotifySubscribeRequest,
  type NotifySubscribeResult,
  notifySubscribeResultSchema,
  type OfflineCollectRequest,
  type OfflineCollectResult,
  offlineCollectResultSchema,
  type PingResult,
  pingResultSchema,
  type PrivacyAgreeResult,
  privacyAgreeResultSchema,
  PROTOCOL_VERSION,
  RETRYABLE_ERRORS,
  type SessionResumeResult,
  sessionResumeResultSchema,
  type SlotPreviewResult,
  slotPreviewResultSchema,
  type SlotSelectResult,
  slotSelectResultSchema,
  type WorldCountryMapResult,
  worldCountryMapResultSchema,
  type WorldRegionMapResult,
  worldRegionMapResultSchema,
} from '@city-link/protocol';
import type {
  CallGame,
  TempFileDownloader,
  TerrainCacheEvictor,
  TerrainDownloader,
} from '../platform/types';

/** 全部网络请求与地形下载的默认超时时间（10 秒）。 */
export const REQUEST_TIMEOUT_MS = 10_000;

export type GameClientErrorKind = 'network' | 'timeout' | 'protocol' | 'server';

export interface GameClientErrorParams {
  kind: GameClientErrorKind;
  message: string;
  code?: ErrorCode;
  requestId?: string;
  maintenanceUntil?: string;
  retryable?: boolean;
  cause?: unknown;
}

/** 统一结构化客户端网络/协议/服务端错误，供状态机区分重试与业务分支。 */
export class GameClientError extends Error {
  readonly kind: GameClientErrorKind;
  readonly code?: ErrorCode;
  readonly requestId?: string;
  readonly maintenanceUntil?: string;
  readonly retryable: boolean;

  constructor(params: GameClientErrorParams) {
    super(params.message, params.cause === undefined ? undefined : { cause: params.cause });
    this.name = 'GameClientError';
    this.kind = params.kind;
    this.code = params.code;
    this.requestId = params.requestId;
    this.maintenanceUntil = params.maintenanceUntil;
    this.retryable = params.retryable ?? resolveDefaultRetryable(params.kind, params.code);
  }
}

export interface EnterOptions {
  readonly hotInviteOnly?: boolean;
}

export interface ResumeSessionParams {
  cityId: string;
  sessionId?: string;
  forceTakeover: boolean;
}

export type SyncCityInput = Omit<CitySyncRequest, 'action' | 'protocolVersion'>;
export type ListCreditsInput = Omit<CreditListRequest, 'action' | 'protocolVersion'>;
export type LevelUpInput = Omit<LevelUpRequest, 'action' | 'protocolVersion'>;
export type ListMailsInput = Omit<MailListRequest, 'action' | 'protocolVersion'>;
export type MarkMailsReadInput = Omit<MailMarkReadRequest, 'action' | 'protocolVersion'>;
export type ClaimMailRewardInput = Omit<MailClaimRewardRequest, 'action' | 'protocolVersion'>;
export type CheckBorderEdgeInput = Omit<BorderCheckEdgeRequest, 'action' | 'protocolVersion'>;
export type SubscribeNotifyInput = Omit<NotifySubscribeRequest, 'action' | 'protocolVersion'>;
export type OfflineCollectInput = Omit<OfflineCollectRequest, 'action' | 'protocolVersion'>;
export type AdBeginInput = Omit<AdBeginRequest, 'action' | 'protocolVersion'>;
export type AdFreeClaimInput = Omit<AdFreeClaimRequest, 'action' | 'protocolVersion'>;
export type RenameCityInput = Omit<CityRenameRequest, 'action' | 'protocolVersion'>;
export type RegisterVisitSnapshotInput = Omit<
  CityRegisterVisitRequest,
  'action' | 'protocolVersion'
>;
export type UpdateProfileInput = Omit<AccountUpdateProfileRequest, 'action' | 'protocolVersion'>;
export type RespondFriendInput = Omit<FriendRespondRequest, 'action' | 'protocolVersion'>;
export type VisitCityInput = Omit<CityVisitRequest, 'action' | 'protocolVersion'>;

export interface GameClient {
  ping(): Promise<PingResult>;
  enter(configVersion?: number, inviteCode?: string, options?: EnterOptions): Promise<EnterResult>;
  agreePrivacy(version: number): Promise<PrivacyAgreeResult>;
  previewSlot(): Promise<SlotPreviewResult>;
  selectSlot(slotId: string): Promise<SlotSelectResult>;
  createCity(slotId: string, name: string, inviteCode?: string): Promise<CityCreateResult>;
  getCityNeighbors(cityId: string): Promise<CityNeighborsResult>;
  resumeSession(params: ResumeSessionParams): Promise<SessionResumeResult>;
  syncCity(input: SyncCityInput): Promise<CitySyncResult>;
  listCredits(input: ListCreditsInput): Promise<CreditListResult>;
  levelUp(input: LevelUpInput): Promise<LevelUpResult>;
  listMails(input?: ListMailsInput): Promise<MailListResult>;
  markMailsRead(input: MarkMailsReadInput): Promise<MailMarkReadResult>;
  claimMailReward(input: ClaimMailRewardInput): Promise<MailClaimRewardResult>;
  listBorderPorts(cityId: string): Promise<BorderListResult>;
  checkBorderEdge(input: CheckBorderEdgeInput): Promise<BorderCheckEdgeResult>;
  subscribeNotify(input: SubscribeNotifyInput): Promise<NotifySubscribeResult>;
  collectOfflineClaim(input: OfflineCollectInput): Promise<OfflineCollectResult>;
  adBegin(input: AdBeginInput): Promise<AdBeginResult>;
  adComplete(adGrantId: string): Promise<AdCompleteResult>;
  adFreeClaim(input: AdFreeClaimInput): Promise<AdFreeClaimResult>;
  adStatus(adGrantId: string): Promise<AdStatusResult>;
  listCities(): Promise<CityListResult>;
  renameCity(input: RenameCityInput): Promise<CityRenameResult>;
  deleteHistoryCity(cityId: string): Promise<CityDeleteHistoryResult>;
  registerVisitSnapshot(input: RegisterVisitSnapshotInput): Promise<CityRegisterVisitResult>;
  updateProfile(input: UpdateProfileInput): Promise<AccountUpdateProfileResult>;
  deleteAccount(): Promise<AccountDeleteResult>;
  completeConnectGuide(): Promise<AccountCompleteConnectGuideResult>;
  getRegionMap(regionId?: string): Promise<WorldRegionMapResult>;
  getCountryMap(): Promise<WorldCountryMapResult>;
  createInvite(targetSlotId?: string): Promise<InviteCreateResult>;
  requestFriend(targetPlayerId: string): Promise<FriendRequestResult>;
  respondFriend(input: RespondFriendInput): Promise<FriendRespondResult>;
  listFriends(): Promise<FriendListResult>;
  visitCity(input: VisitCityInput): Promise<CityVisitResult>;
  downloadTerrain(fileId: string, cacheKey: string): Promise<Uint8Array>;
  downloadTempFile?(urlOrFileId: string): Promise<Uint8Array>;
  evictTerrainCache(cacheKey: string): void;
}

export interface GameClientOptions {
  callGame: CallGame;
  downloadTerrain?: TerrainDownloader;
  downloadTempFile?: TempFileDownloader;
  evictTerrainCache?: TerrainCacheEvictor;
  timeoutMs?: number;
}

interface ParseSchema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

function resolveDefaultRetryable(kind: GameClientErrorKind, code?: ErrorCode): boolean {
  if (kind === 'network' || kind === 'timeout') return true;
  if (kind === 'server' && code !== undefined) {
    return RETRYABLE_ERRORS.includes(code);
  }
  return false;
}

/** 将未知异常归一化为结构化的 `GameClientError`。 */
export function toGameClientError(
  error: unknown,
  fallbackMessage = '网络请求失败',
): GameClientError {
  if (error instanceof GameClientError) return error;
  const message = error instanceof Error ? error.message : fallbackMessage;
  return new GameClientError({ kind: 'network', message, cause: error });
}

function formatServerMessage(code: ErrorCode, requestId: string): string {
  return `${code} (${requestId})`;
}

const USER_FACING_SERVER_ERROR_MESSAGES: Readonly<Partial<Record<ErrorCode, string>>> = {
  MAINTENANCE: '服务器维护中，请稍后再试',
  SESSION_EXPIRED: '已在另一台设备上打开',
  CITY_ENDED: '城市已结束',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  CLIENT_OUTDATED: '版本过旧，请重启更新后再试',
  CONFIG_OUTDATED: '游戏配置已更新，请重启后再试',
  ACCOUNT_RESTRICTED: '当前账号状态受限',
  SYNC_CONFLICT: '数据同步冲突，请稍后重试',
  NOT_FOUND: '未找到对应数据，请刷新重试',
  UNAUTHORIZED: '登录状态已失效，请重新进入',
  INTERNAL: '服务器开小差了，请稍后重试',
  AD_DISABLED: '该功能暂未开放',
  AD_LIMIT_REACHED: '今日次数已用完',
  AD_GRANT_NOT_FOUND: '广告记录已失效，请重试',
  AD_ALREADY_CONSUMED: '该奖励已经领取过了',
  NO_ALTERNATIVE_SLOT: '当前暂无其他空位可换',
  NAME_REJECTED: '换一个名字',
  HOLD_LIMIT_REACHED: '当前留位已满（3/3）',
  SLOT_UNAVAILABLE: '该位置已被占用或留位，请刷新重试',
  NO_ADJACENT_FREE_SLOT: '当前城市周围没有可邀请的空位',
  FRIEND_REQUEST_COOLDOWN: '对方刚拒绝了你的申请，请稍后再试',
  FORBIDDEN: '当前没有权限执行该操作',
  INVITE_DISABLED: '邀请功能暂时关闭',
};

/** 将结构化客户端错误映射为面向玩家的简体中文提示，绝不裸露英文错误码或 requestId。 */
export function formatUserFacingError(
  error: GameClientError,
  fallback = '操作失败，请稍后重试',
): string {
  if (error.kind === 'network' || error.kind === 'timeout') {
    return '网络连接不稳定，请稍后重试';
  }
  if (error.kind === 'server' && error.code !== undefined) {
    if (error.code === 'MAINTENANCE' && error.maintenanceUntil) {
      return `服务器维护中，预计 ${error.maintenanceUntil} 结束`;
    }
    return USER_FACING_SERVER_ERROR_MESSAGES[error.code] ?? fallback;
  }
  return fallback;
}

async function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new GameClientError({ kind: 'timeout', message: '请求超时' }));
    }, timeoutMs);
  });

  try {
    return await Promise.race([task, timeoutPromise]);
  } catch (error) {
    throw toGameClientError(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function sendRequest<T>(
  callGame: CallGame,
  request: GameRequest,
  schema: ParseSchema<T>,
  timeoutMs: number,
): Promise<T> {
  const raw = await withTimeout(callGame(request), timeoutMs);
  const envelope = gameResponseSchema.safeParse(raw);
  if (!envelope.success) {
    throw new GameClientError({ kind: 'protocol', message: '服务端响应包结构不合法' });
  }
  if (!envelope.data.ok) {
    const { code, requestId, maintenanceUntil } = envelope.data;
    throw new GameClientError({
      kind: 'server',
      code,
      requestId,
      maintenanceUntil,
      message: formatServerMessage(code, requestId),
    });
  }

  const parsed = schema.safeParse(envelope.data.data);
  if (!parsed.success) {
    throw new GameClientError({
      kind: 'protocol',
      requestId: envelope.data.requestId,
      message: `响应数据校验失败：${request.action}`,
    });
  }
  return parsed.data;
}

function buildEnterRequest(
  configVersion?: number,
  inviteCode?: string,
  options?: EnterOptions,
): GameRequest {
  return {
    action: 'enter',
    protocolVersion: PROTOCOL_VERSION,
    ...(configVersion !== undefined ? { configVersion } : {}),
    ...(inviteCode !== undefined ? { inviteCode } : {}),
    ...(options?.hotInviteOnly === true ? { hotInviteOnly: true } : {}),
  };
}

function buildResumeRequest({
  cityId,
  sessionId,
  forceTakeover,
}: ResumeSessionParams): GameRequest {
  if (sessionId === undefined) {
    return { action: 'session.resume', protocolVersion: PROTOCOL_VERSION, cityId, forceTakeover };
  }
  return {
    action: 'session.resume',
    protocolVersion: PROTOCOL_VERSION,
    cityId,
    sessionId,
    forceTakeover,
  };
}

function buildListMailsRequest(input?: ListMailsInput): GameRequest {
  return {
    action: 'mail.list',
    protocolVersion: PROTOCOL_VERSION,
    ...(input?.category !== undefined ? { category: input.category } : {}),
    ...(input?.limit !== undefined ? { limit: input.limit } : {}),
  };
}

function createLevelAndMailMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<GameClient, 'levelUp' | 'listMails' | 'markMailsRead' | 'claimMailReward'> {
  return {
    levelUp: (input) =>
      call(
        { ...input, action: 'level.up', protocolVersion: PROTOCOL_VERSION },
        levelUpResultSchema,
      ),
    listMails: (input) => call(buildListMailsRequest(input), mailListResultSchema),
    markMailsRead: (input) =>
      call(
        { ...input, action: 'mail.markRead', protocolVersion: PROTOCOL_VERSION },
        mailMarkReadResultSchema,
      ),
    claimMailReward: (input) =>
      call(
        { ...input, action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION },
        mailClaimRewardResultSchema,
      ),
  };
}

function createBorderAndNotifyMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<
  GameClient,
  'listBorderPorts' | 'checkBorderEdge' | 'subscribeNotify' | 'collectOfflineClaim'
> {
  return {
    listBorderPorts: (cityId) =>
      call(
        { action: 'border.list', protocolVersion: PROTOCOL_VERSION, cityId },
        borderListResultSchema,
      ),
    checkBorderEdge: (input) =>
      call(
        { ...input, action: 'border.checkEdge', protocolVersion: PROTOCOL_VERSION },
        borderCheckEdgeResultSchema,
      ),
    subscribeNotify: (input) =>
      call(
        { ...input, action: 'notify.subscribe', protocolVersion: PROTOCOL_VERSION },
        notifySubscribeResultSchema,
      ),
    collectOfflineClaim: (input) =>
      call(
        { ...input, action: 'offline.collect', protocolVersion: PROTOCOL_VERSION },
        offlineCollectResultSchema,
      ),
  };
}

function buildAdPurposeRequest(
  action: 'ad.begin' | 'ad.freeClaim',
  input: AdBeginInput,
): GameRequest {
  return {
    action,
    protocolVersion: PROTOCOL_VERSION,
    purpose: input.purpose,
    ...(input.cityId !== undefined ? { cityId: input.cityId } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
  };
}

function createAdMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<GameClient, 'adBegin' | 'adComplete' | 'adFreeClaim' | 'adStatus'> {
  return {
    adBegin: (input) => call(buildAdPurposeRequest('ad.begin', input), adBeginResultSchema),
    adComplete: (adGrantId) =>
      call(
        { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId },
        adCompleteResultSchema,
      ),
    adFreeClaim: (input) =>
      call(buildAdPurposeRequest('ad.freeClaim', input), adFreeClaimResultSchema),
    adStatus: (adGrantId) =>
      call(
        { action: 'ad.status', protocolVersion: PROTOCOL_VERSION, adGrantId },
        adStatusResultSchema,
      ),
  };
}

function createAccountMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<GameClient, 'updateProfile' | 'deleteAccount' | 'completeConnectGuide'> {
  return {
    updateProfile: (input) =>
      call(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
          ...(input.avatarId !== undefined ? { avatarId: input.avatarId } : {}),
        },
        accountUpdateProfileResultSchema,
      ),
    deleteAccount: () =>
      call(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        accountDeleteResultSchema,
      ),
    completeConnectGuide: () =>
      call(
        { action: 'account.completeConnectGuide', protocolVersion: PROTOCOL_VERSION },
        accountCompleteConnectGuideResultSchema,
      ),
  };
}

function createMyCityAndAccountMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<
  GameClient,
  | 'listCities'
  | 'renameCity'
  | 'deleteHistoryCity'
  | 'registerVisitSnapshot'
  | 'updateProfile'
  | 'deleteAccount'
  | 'completeConnectGuide'
> {
  return {
    listCities: () =>
      call({ action: 'city.list', protocolVersion: PROTOCOL_VERSION }, cityListResultSchema),
    renameCity: (input) =>
      call(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: input.cityId,
          name: input.name,
        },
        cityRenameResultSchema,
      ),
    deleteHistoryCity: (cityId) =>
      call(
        { action: 'city.deleteHistory', protocolVersion: PROTOCOL_VERSION, cityId },
        cityDeleteHistoryResultSchema,
      ),
    registerVisitSnapshot: (input) =>
      call(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: input.cityId,
          visitFile: input.visitFile,
          syncSeq: input.syncSeq,
        },
        cityRegisterVisitResultSchema,
      ),
    ...createAccountMethods(call),
  };
}

function createMapAndInviteMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<GameClient, 'getRegionMap' | 'getCountryMap' | 'createInvite'> {
  return {
    getRegionMap: (regionId) =>
      call(
        {
          action: 'world.regionMap',
          protocolVersion: PROTOCOL_VERSION,
          ...(regionId !== undefined ? { regionId } : {}),
        },
        worldRegionMapResultSchema,
      ),
    getCountryMap: () =>
      call(
        { action: 'world.countryMap', protocolVersion: PROTOCOL_VERSION },
        worldCountryMapResultSchema,
      ),
    createInvite: (targetSlotId) =>
      call(
        {
          action: 'invite.create',
          protocolVersion: PROTOCOL_VERSION,
          ...(targetSlotId !== undefined ? { targetSlotId } : {}),
        },
        inviteCreateResultSchema,
      ),
  };
}

function createFriendAndVisitMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<GameClient, 'requestFriend' | 'respondFriend' | 'listFriends' | 'visitCity'> {
  return {
    requestFriend: (targetPlayerId) =>
      call(
        { action: 'friend.request', protocolVersion: PROTOCOL_VERSION, targetPlayerId },
        friendRequestResultSchema,
      ),
    respondFriend: (input) =>
      call(
        {
          action: 'friend.respond',
          protocolVersion: PROTOCOL_VERSION,
          requesterPlayerId: input.requesterPlayerId,
          accept: input.accept,
          ...(input.mailId !== undefined ? { mailId: input.mailId } : {}),
        },
        friendRespondResultSchema,
      ),
    listFriends: () =>
      call({ action: 'friend.list', protocolVersion: PROTOCOL_VERSION }, friendListResultSchema),
    visitCity: (input) =>
      call(
        {
          action: 'city.visit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: input.cityId,
          mode: input.mode,
        },
        cityVisitResultSchema,
      ),
  };
}

function createCoreCityMethods(
  call: <T>(request: GameRequest, schema: ParseSchema<T>) => Promise<T>,
): Pick<
  GameClient,
  | 'ping'
  | 'enter'
  | 'agreePrivacy'
  | 'previewSlot'
  | 'selectSlot'
  | 'createCity'
  | 'getCityNeighbors'
  | 'resumeSession'
  | 'syncCity'
  | 'listCredits'
> {
  return {
    ping: () => call({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, pingResultSchema),
    enter: (configVersion, inviteCode, options) =>
      call(buildEnterRequest(configVersion, inviteCode, options), enterResultSchema),
    agreePrivacy: (version) =>
      call(
        { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version },
        privacyAgreeResultSchema,
      ),
    previewSlot: () =>
      call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, slotPreviewResultSchema),
    selectSlot: (slotId) =>
      call(
        { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId },
        slotSelectResultSchema,
      ),
    createCity: (slotId, name, inviteCode) =>
      call(
        {
          action: 'city.create',
          protocolVersion: PROTOCOL_VERSION,
          slotId,
          name,
          ...(inviteCode !== undefined ? { inviteCode } : {}),
        },
        cityCreateResultSchema,
      ),
    getCityNeighbors: (cityId) =>
      call(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId },
        cityNeighborsResultSchema,
      ),
    resumeSession: (params) => call(buildResumeRequest(params), sessionResumeResultSchema),
    syncCity: (input) =>
      call(
        { ...input, action: 'city.sync', protocolVersion: PROTOCOL_VERSION },
        citySyncResultSchema,
      ),
    listCredits: (input) =>
      call(
        { ...input, action: 'credit.list', protocolVersion: PROTOCOL_VERSION },
        creditListResultSchema,
      ),
  };
}

export function createGameClient(options: GameClientOptions): GameClient {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const { callGame, downloadTerrain, downloadTempFile, evictTerrainCache } = options;
  const call = <T>(request: GameRequest, schema: ParseSchema<T>): Promise<T> =>
    sendRequest(callGame, request, schema, timeoutMs);

  return {
    ...createCoreCityMethods(call),
    ...createLevelAndMailMethods(call),
    ...createBorderAndNotifyMethods(call),
    ...createAdMethods(call),
    ...createMyCityAndAccountMethods(call),
    ...createMapAndInviteMethods(call),
    ...createFriendAndVisitMethods(call),
    downloadTerrain: (fileId, cacheKey) => {
      if (!downloadTerrain) {
        return Promise.reject(
          new GameClientError({ kind: 'network', message: '客户端未配置地形下载通道' }),
        );
      }
      return withTimeout(downloadTerrain(fileId, cacheKey), timeoutMs);
    },
    ...(downloadTempFile
      ? {
          downloadTempFile: (urlOrFileId: string) =>
            withTimeout(downloadTempFile(urlOrFileId), timeoutMs),
        }
      : {}),
    evictTerrainCache: (cacheKey) => {
      evictTerrainCache?.(cacheKey);
    },
  };
}
