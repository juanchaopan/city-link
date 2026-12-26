import {
  type CityCreateResult,
  cityCreateResultSchema,
  type CityNeighborsResult,
  cityNeighborsResultSchema,
  type CitySyncRequest,
  type CitySyncResult,
  citySyncResultSchema,
  type CreditListRequest,
  type CreditListResult,
  creditListResultSchema,
  type EnterResult,
  enterResultSchema,
  type ErrorCode,
  type GameRequest,
  gameResponseSchema,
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
} from '@city-link/protocol';
import type { CallGame, TerrainCacheEvictor, TerrainDownloader } from '../platform/types';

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

export interface GameClient {
  ping(): Promise<PingResult>;
  enter(configVersion?: number): Promise<EnterResult>;
  agreePrivacy(version: number): Promise<PrivacyAgreeResult>;
  previewSlot(): Promise<SlotPreviewResult>;
  selectSlot(slotId: string): Promise<SlotSelectResult>;
  createCity(slotId: string, name: string): Promise<CityCreateResult>;
  getCityNeighbors(cityId: string): Promise<CityNeighborsResult>;
  resumeSession(params: ResumeSessionParams): Promise<SessionResumeResult>;
  syncCity(input: SyncCityInput): Promise<CitySyncResult>;
  listCredits(input: ListCreditsInput): Promise<CreditListResult>;
  levelUp(input: LevelUpInput): Promise<LevelUpResult>;
  listMails(input?: ListMailsInput): Promise<MailListResult>;
  markMailsRead(input: MarkMailsReadInput): Promise<MailMarkReadResult>;
  claimMailReward(input: ClaimMailRewardInput): Promise<MailClaimRewardResult>;
  downloadTerrain(fileId: string, cacheKey: string): Promise<Uint8Array>;
  evictTerrainCache(cacheKey: string): void;
}

export interface GameClientOptions {
  callGame: CallGame;
  downloadTerrain?: TerrainDownloader;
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

function buildEnterRequest(configVersion?: number): GameRequest {
  if (configVersion === undefined) {
    return { action: 'enter', protocolVersion: PROTOCOL_VERSION };
  }
  return { action: 'enter', protocolVersion: PROTOCOL_VERSION, configVersion };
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

export function createGameClient(options: GameClientOptions): GameClient {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const { callGame, downloadTerrain, evictTerrainCache } = options;
  const call = <T>(request: GameRequest, schema: ParseSchema<T>): Promise<T> =>
    sendRequest(callGame, request, schema, timeoutMs);

  return {
    ping: () => call({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, pingResultSchema),
    enter: (configVersion) => call(buildEnterRequest(configVersion), enterResultSchema),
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
    createCity: (slotId, name) =>
      call(
        { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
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
    ...createLevelAndMailMethods(call),
    downloadTerrain: (fileId, cacheKey) => {
      if (!downloadTerrain) {
        return Promise.reject(
          new GameClientError({ kind: 'network', message: '客户端未配置地形下载通道' }),
        );
      }
      return withTimeout(downloadTerrain(fileId, cacheKey), timeoutMs);
    },
    evictTerrainCache: (cacheKey) => {
      evictTerrainCache?.(cacheKey);
    },
  };
}
