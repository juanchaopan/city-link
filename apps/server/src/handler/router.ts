import {
  type CityListResult,
  type CityNeighborsResult,
  type CitySyncResult,
  type EnterResult,
  type ErrorCode,
  gameRequestSchema,
  type GameRequest,
  type GameResponse,
  isSupportedProtocolVersion,
  type MaintenanceStatus,
  MAX_SYNC_REQUEST_BYTES,
  MAX_SYNC_RESPONSE_BYTES,
  MIN_PROTOCOL_VERSION,
  requestEnvelopeSchema,
  REQUIRED_PRIVACY_VERSION,
  type SessionResumeResult,
  type SlotPreviewResult,
} from '@city-link/protocol';
import type { CityService } from '../modules/city';
import type { IdentityService, PlayerDoc } from '../modules/identity';
import type { OpsService } from '../modules/ops';
import { AppError, isAppError } from '../modules/shared';
import type { TradeService } from '../modules/trade';
import type { WorldService } from '../modules/world';
import { createSlidingWindowRateLimiter, type RateLimiter } from './rate-limiter';

export interface Caller {
  openid: string;
  requestId: string;
}

export interface Services {
  ops: OpsService;
  identity: IdentityService;
  world: WorldService;
  city: CityService;
  trade: TradeService;
  rateLimiter?: RateLimiter;
}

export type GameHandler = (event: unknown, caller: Caller) => Promise<GameResponse>;

function failure(code: ErrorCode, { requestId }: Caller, maintenanceUntil?: string): GameResponse {
  if (maintenanceUntil) {
    return { ok: false, code, requestId, maintenanceUntil };
  }
  return { ok: false, code, requestId };
}

function success(data: unknown, { requestId }: Caller): GameResponse {
  return { ok: true, data, requestId };
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** city.list 单次回包软上限（256 KB，远低于云函数 1 MB 硬上限且不超过 MAX_SYNC_RESPONSE_BYTES）。 */
export const MAX_CITY_LIST_RESPONSE_BYTES = Math.min(256 * 1024, MAX_SYNC_RESPONSE_BYTES);

function capArrayResponseSize<T>(params: {
  result: T;
  caller: Caller;
  maxBytes: number;
  length: number;
  sliceResult: (count: number) => T;
  overflowMessage: string;
}): T {
  const measure = (candidate: T): number =>
    utf8ByteLength(JSON.stringify(success(candidate, params.caller)));
  if (measure(params.result) <= params.maxBytes) {
    return params.result;
  }

  let lo = 0;
  let hi = params.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(params.sliceResult(mid)) <= params.maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const trimmed = params.sliceResult(lo);
  if (measure(trimmed) > params.maxBytes) {
    throw new AppError('INTERNAL', params.overflowMessage);
  }
  return trimmed;
}

function capCitySyncResponseSize(result: CitySyncResult, caller: Caller): CitySyncResult {
  return capArrayResponseSize({
    result,
    caller,
    maxBytes: MAX_SYNC_RESPONSE_BYTES,
    length: result.newCredits.length,
    sliceResult: (count) => ({ ...result, newCredits: result.newCredits.slice(0, count) }),
    overflowMessage: '同步回包体积超过上限',
  });
}

function capCityListResponseSize(result: CityListResult, caller: Caller): CityListResult {
  return capArrayResponseSize({
    result,
    caller,
    maxBytes: MAX_CITY_LIST_RESPONSE_BYTES,
    length: result.historyCities.length,
    sliceResult: (count) => ({ ...result, historyCities: result.historyCities.slice(0, count) }),
    overflowMessage: '我的城市回包体积超过上限',
  });
}

/** city.neighbors 单次回包软上限（256 KB，远低于云函数 1 MB 硬上限且不超过 MAX_SYNC_RESPONSE_BYTES）。 */
export const MAX_NEIGHBORS_RESPONSE_BYTES = Math.min(256 * 1024, MAX_SYNC_RESPONSE_BYTES);

function computeKeptTrunkLineCounts(result: CityNeighborsResult, dropCount: number): number[] {
  const keepCounts = result.neighbors.map((neighbor) => neighbor.city?.trunkLines.length ?? 0);
  let remainingToDrop = dropCount;
  while (remainingToDrop > 0) {
    let droppedInRound = false;
    for (let i = 0; i < keepCounts.length && remainingToDrop > 0; i += 1) {
      const current = keepCounts[i] ?? 0;
      if (current > 0) {
        keepCounts[i] = current - 1;
        remainingToDrop -= 1;
        droppedInRound = true;
      }
    }
    if (!droppedInRound) break;
  }
  return keepCounts;
}

function buildTrimmedNeighborsResult(
  result: CityNeighborsResult,
  dropCount: number,
): CityNeighborsResult {
  const keepCounts = computeKeptTrunkLineCounts(result, dropCount);
  return {
    ...result,
    neighbors: result.neighbors.map((neighbor, idx) => {
      if (!neighbor.city) return neighbor;
      const keep = keepCounts[idx] ?? 0;
      if (keep === neighbor.city.trunkLines.length) return neighbor;
      return {
        ...neighbor,
        city: { ...neighbor.city, trunkLines: neighbor.city.trunkLines.slice(0, keep) },
      };
    }),
  };
}

function capCityNeighborsResponseSize(
  result: CityNeighborsResult,
  caller: Caller,
): CityNeighborsResult {
  const measure = (candidate: CityNeighborsResult): number =>
    utf8ByteLength(JSON.stringify(success(candidate, caller)));
  if (measure(result) <= MAX_NEIGHBORS_RESPONSE_BYTES) {
    return result;
  }

  const totalLines = result.neighbors.reduce(
    (sum, neighbor) => sum + (neighbor.city?.trunkLines.length ?? 0),
    0,
  );
  let lo = totalLines > 0 ? 1 : 0;
  let hi = totalLines;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (measure(buildTrimmedNeighborsResult(result, mid)) <= MAX_NEIGHBORS_RESPONSE_BYTES) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }

  const trimmed = buildTrimmedNeighborsResult(result, lo);
  if (measure(trimmed) > MAX_NEIGHBORS_RESPONSE_BYTES) {
    throw new AppError('INTERNAL', '邻居概览回包体积超过上限');
  }
  return trimmed;
}

function logError(action: string, { requestId }: Caller, openidHash: string, error: unknown): void {
  console.error(
    JSON.stringify({
      level: 'error',
      requestId,
      action,
      openidHash,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

const SAFE_LOG_ACTION_PATTERN = /^[a-zA-Z0-9._-]{1,48}$/;

function extractRawAction(event: unknown): string {
  if (typeof event !== 'object' || event === null) return '';
  const action = (event as Record<string, unknown>).action;
  return typeof action === 'string' ? action : '';
}

function toSafeLogAction(rawAction: string): string {
  return SAFE_LOG_ACTION_PATTERN.test(rawAction) ? rawAction : 'unknown';
}

function resolveLogOpenidHash(caller: Caller, services: Services): string {
  const trimmed = caller.openid.trim();
  return trimmed.length > 0 ? services.identity.hashOpenid(trimmed) : '';
}

function logRpcRequest(params: {
  requestId: string;
  action: string;
  openidHash: string;
  response: GameResponse;
  durationMs: number;
}): void {
  console.info(
    JSON.stringify({
      level: 'info',
      event: 'rpc_request',
      requestId: params.requestId,
      action: params.action,
      openidHash: params.openidHash,
      ok: params.response.ok,
      ...(params.response.ok ? {} : { code: params.response.code }),
      durationMs: params.durationMs,
    }),
  );
}

function requireOpenid(caller: Caller): string {
  if (caller.openid.trim().length === 0) {
    throw new AppError('UNAUTHORIZED', '缺少玩家身份标识');
  }
  return caller.openid;
}

function checkRequestConfigVersion(request: GameRequest, ops: OpsService): void {
  if (request.action === 'enter' || request.action === 'city.sync') {
    ops.checkConfigVersion(request.configVersion);
  }
}

async function resolveEnterInviteFields(
  player: PlayerDoc,
  inviteCode: string | undefined,
  world: WorldService,
  newPlayerPaused: boolean,
): Promise<Pick<EnterResult, 'inviteOutcome' | 'invitedSlot'>> {
  if (!inviteCode) return {};
  const inviteEval = await world.evaluateInviteOnEnter(player, inviteCode, { newPlayerPaused });
  return {
    inviteOutcome: inviteEval.inviteOutcome,
    ...(inviteEval.invitedSlot ? { invitedSlot: inviteEval.invitedSlot } : {}),
  };
}

function buildEnterBase(
  player: PlayerDoc,
  serverTime: number,
  params: {
    configVersion: number;
    newPlayerPaused: boolean;
    syncIntervalSec: number;
    maintenance: MaintenanceStatus;
    tutorialEnabled: boolean;
  },
) {
  return {
    playerId: player.id,
    serverTime,
    configVersion: params.configVersion,
    requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
    privacyVersion: player.privacy_version,
    avatarId: player.avatar_id,
    nickname: player.nickname.length > 0 ? player.nickname : null,
    playerNameStatus: player.name_status,
    playerCityCount: player.city_count,
    newPlayerPaused: params.newPlayerPaused,
    syncIntervalSec: params.syncIntervalSec,
    maintenance: params.maintenance,
    guideConnectDone: player.guide_connect_done,
    tutorialEnabled: params.tutorialEnabled,
  };
}

async function buildEnterStateResponse(
  player: PlayerDoc,
  base: ReturnType<typeof buildEnterBase>,
  inviteFields: Pick<EnterResult, 'inviteOutcome' | 'invitedSlot'>,
  services: Services,
): Promise<EnterResult> {
  const outcome = await services.city.enterCityBootstrap(player);
  if (outcome.kind === 'active_city') {
    const adRuntime = await services.trade.getAdRuntime({
      playerId: player.id,
      cityId: outcome.city.cityId,
      verifiedTaxByClass: outcome.verifiedTaxByClass,
      verifiedHoursMilli: outcome.verifiedHoursMilli,
      level: outcome.city.level,
    });
    return {
      ...base,
      state: 'active_city',
      sessionId: outcome.sessionId,
      city: outcome.city,
      ...(outcome.offlineClaim ? { offlineClaim: outcome.offlineClaim } : {}),
      adRuntime,
      ...inviteFields,
    };
  }
  const adRuntime = await services.trade.getAdRuntime({ playerId: player.id });
  if (outcome.kind === 'city_ended') {
    return {
      ...base,
      state: 'city_ended',
      endedCity: outcome.endedCity,
      adRuntime,
      ...inviteFields,
    };
  }
  return { ...base, state: 'new', adRuntime, ...inviteFields };
}

async function handleEnter(
  request: Extract<GameRequest, { action: 'enter' }>,
  openid: string,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<EnterResult> {
  const [{ player, serverTime }, newPlayerPaused, syncIntervalSec, tutorialEnabled, inviteEnabled] =
    await Promise.all([
      services.identity.resolveOrCreatePlayer(openid),
      services.ops.isNewPlayerPaused(),
      services.ops.getSyncIntervalSec(),
      services.ops.isTutorialEnabled(),
      services.ops.isInviteEnabled(),
    ]);
  const effectiveNewPlayerPaused = player.city_count === 0 && newPlayerPaused;
  const base = buildEnterBase(player, serverTime, {
    configVersion: services.ops.getConfigVersion(),
    newPlayerPaused: effectiveNewPlayerPaused,
    syncIntervalSec,
    maintenance,
    tutorialEnabled,
  });
  if (player.status !== 'active') {
    const adRuntime = await services.trade.getAdRuntime({ playerId: player.id });
    return { ...base, state: 'account_restricted', adRuntime };
  }
  const inviteFields = inviteEnabled
    ? await resolveEnterInviteFields(
        player,
        request.inviteCode,
        services.world,
        effectiveNewPlayerPaused,
      )
    : {};
  if (request.hotInviteOnly === true && player.city_id !== null) {
    return { ...base, state: 'active_city', ...inviteFields };
  }
  return buildEnterStateResponse(player, base, inviteFields, services);
}

async function resolvePlayerForSlotAction(
  player: PlayerDoc,
  services: Services,
): Promise<PlayerDoc> {
  if (player.city_id === null) return player;
  const handoff = await services.city.prepareSlotActionForEndingCity(player.city_id);
  if (handoff === 'active') return player;
  const reloaded = await services.identity.findPlayerById(player.id);
  const effective = reloaded ?? player;
  if (effective.city_id !== null) {
    throw new AppError('WORLD_PREPARING', '城市正在结束整理中，请稍候重试');
  }
  return effective;
}

async function handleSlotAction(
  request: Extract<GameRequest, { action: 'slot.preview' | 'slot.select' }>,
  openid: string,
  services: Services,
): Promise<SlotPreviewResult> {
  const [initialPlayer, newPlayerPaused] = await Promise.all([
    services.identity.requireExistingPlayer(openid),
    services.ops.isNewPlayerPaused(),
  ]);
  const player = await resolvePlayerForSlotAction(initialPlayer, services);
  const effectiveNewPlayerPaused = player.city_count === 0 && newPlayerPaused;
  const previousCityName = await services.city.findLatestHistoryCityName(player.id);
  const result =
    request.action === 'slot.select'
      ? await services.world.selectSlot({
          player,
          slotId: request.slotId,
          newPlayerPaused: effectiveNewPlayerPaused,
          previousCityName,
        })
      : await services.world.previewSlot({
          player,
          newPlayerPaused: effectiveNewPlayerPaused,
          previousCityName,
        });
  const [, adRuntime] = await Promise.all([
    services.city.markEndedCitiesSeen(player.id),
    services.trade.getAdRuntime({ playerId: player.id }),
  ]);
  return { ...result, adRuntime };
}

type CityScopedRequest = Extract<
  GameRequest,
  {
    action:
      | 'city.create'
      | 'session.resume'
      | 'city.sync'
      | 'credit.list'
      | 'city.neighbors'
      | 'level.up'
      | 'border.list'
      | 'border.checkEdge'
      | 'offline.collect';
  }
>;

async function handleCitySyncAction(
  request: Extract<GameRequest, { action: 'city.sync' }>,
  player: PlayerDoc,
  caller: Caller,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<CitySyncResult> {
  const syncIntervalSec = await services.ops.getSyncIntervalSec();
  const raw = await services.city.syncCity({
    player,
    request,
    syncIntervalSec,
    maintenance,
  });
  const adRuntime =
    raw.adRuntime ??
    (await services.trade.getAdRuntime({
      playerId: player.id,
      cityId: request.cityId,
      ...(raw.level !== undefined ? { level: raw.level } : {}),
    }));
  const result: CitySyncResult = {
    ...raw,
    freeGrantRemaining: adRuntime.freeGrantRemaining,
    adRuntime,
  };
  return capCitySyncResponseSize(result, caller);
}

async function handleCityCreateAction(
  request: Extract<GameRequest, { action: 'city.create' }>,
  player: PlayerDoc,
  openid: string,
  services: Services,
) {
  return services.city.createCity({
    player,
    openid,
    slotId: request.slotId,
    name: request.name,
    inviteCode: request.inviteCode,
  });
}

async function handleSessionResumeAction(
  request: Extract<GameRequest, { action: 'session.resume' }>,
  player: PlayerDoc,
  services: Services,
): Promise<SessionResumeResult> {
  const [result, tutorialEnabled] = await Promise.all([
    services.city.resumeSession({
      player,
      cityId: request.cityId,
      sessionId: request.sessionId,
      forceTakeover: request.forceTakeover,
    }),
    services.ops.isTutorialEnabled(),
  ]);
  return {
    ...result,
    guideConnectDone: player.guide_connect_done,
    tutorialEnabled,
  };
}

async function handleCityScopedAction(
  request: CityScopedRequest,
  caller: Caller,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<unknown> {
  const openid = caller.openid;
  const player = await services.identity.requireExistingPlayer(openid);
  switch (request.action) {
    case 'city.create':
      return handleCityCreateAction(request, player, openid, services);
    case 'session.resume':
      return handleSessionResumeAction(request, player, services);
    case 'city.sync':
      return handleCitySyncAction(request, player, caller, services, maintenance);
    case 'credit.list': {
      await services.city.assertCityOwnership(player, request.cityId);
      return services.trade.listCredits(request.cityId, request.afterSeq);
    }
    case 'city.neighbors': {
      const result = await services.city.getCityNeighbors(player, request);
      return capCityNeighborsResponseSize(result, caller);
    }
    case 'level.up':
      return services.city.levelUp({
        player,
        cityId: request.cityId,
        sessionId: request.sessionId,
      });
    case 'border.list':
      return services.city.listBorderPorts(player, request);
    case 'border.checkEdge':
      return services.city.checkBorderEdge(player, request);
    case 'offline.collect':
      return services.trade.collectOfflineClaim({
        player,
        cityId: request.cityId,
        offlineClaimId: request.offlineClaimId,
      });
  }
}

type MailActionRequest = Extract<
  GameRequest,
  { action: 'mail.list' | 'mail.markRead' | 'mail.claimReward' | 'notify.subscribe' }
>;

const MAIL_ACTIONS = new Set<string>([
  'mail.list',
  'mail.markRead',
  'mail.claimReward',
  'notify.subscribe',
]);

function isMailAction(request: GameRequest): request is MailActionRequest {
  return MAIL_ACTIONS.has(request.action);
}

async function handleMailAction(
  request: MailActionRequest,
  caller: Caller,
  services: Services,
): Promise<unknown> {
  const player = await services.identity.requireExistingPlayer(caller.openid);
  switch (request.action) {
    case 'mail.list':
      return services.ops.listMails(player, {
        category: request.category,
        limit: request.limit,
      });
    case 'mail.markRead':
      return services.ops.markMailsRead(player, request.mailIds);
    case 'mail.claimReward':
      return services.trade.claimLevelReward({
        player,
        mailId: request.mailId,
      });
    case 'notify.subscribe':
      return services.ops.subscribeNotifications(player, request.acceptedTemplates, caller.openid);
  }
}

type AdActionRequest = Extract<
  GameRequest,
  { action: 'ad.begin' | 'ad.complete' | 'ad.freeClaim' | 'ad.status' }
>;

function isAdAction(request: GameRequest): request is AdActionRequest {
  return request.action.startsWith('ad.');
}

async function handleAdAction(
  request: AdActionRequest,
  caller: Caller,
  services: Services,
): Promise<unknown> {
  const player = await services.identity.requireExistingPlayer(caller.openid);
  switch (request.action) {
    case 'ad.begin':
      return services.trade.beginAd({
        player,
        purpose: request.purpose,
        cityId: request.cityId,
        targetId: request.targetId,
      });
    case 'ad.complete':
      return services.trade.completeAd({
        player,
        adGrantId: request.adGrantId,
      });
    case 'ad.freeClaim':
      return services.trade.freeClaimAd({
        player,
        purpose: request.purpose,
        cityId: request.cityId,
        targetId: request.targetId,
      });
    case 'ad.status':
      return services.trade.getAdStatus({
        player,
        adGrantId: request.adGrantId,
      });
  }
}

type MyCityOrAccountRequest = Extract<
  GameRequest,
  {
    action:
      | 'city.list'
      | 'city.rename'
      | 'city.deleteHistory'
      | 'city.registerVisit'
      | 'account.updateProfile'
      | 'account.delete';
  }
>;

const MY_CITY_OR_ACCOUNT_ACTIONS = new Set<string>([
  'city.list',
  'city.rename',
  'city.deleteHistory',
  'city.registerVisit',
  'account.updateProfile',
  'account.delete',
]);

function isMyCityOrAccountAction(request: GameRequest): request is MyCityOrAccountRequest {
  return MY_CITY_OR_ACCOUNT_ACTIONS.has(request.action);
}

async function handleMyCityOrAccountAction(
  request: MyCityOrAccountRequest,
  caller: Caller,
  services: Services,
): Promise<unknown> {
  if (request.action === 'account.delete') {
    return services.identity.deleteAccount(caller.openid);
  }
  const player = await services.identity.requireExistingPlayer(caller.openid);
  switch (request.action) {
    case 'city.list': {
      const result = await services.city.listMyCities(player);
      return capCityListResponseSize(result, caller);
    }
    case 'city.rename':
      return services.city.renameCity({
        player,
        openid: caller.openid,
        cityId: request.cityId,
        name: request.name,
      });
    case 'city.deleteHistory':
      return services.city.deleteHistoryCity(player, request.cityId);
    case 'city.registerVisit':
      return services.city.registerCityVisit(player, {
        cityId: request.cityId,
        visitFile: request.visitFile,
        syncSeq: request.syncSeq,
      });
    case 'account.updateProfile':
      return services.identity.updateProfile({
        player,
        openid: caller.openid,
        nickname: request.nickname,
        avatarId: request.avatarId,
      });
  }
}

type SocialOrMapRequest = Extract<
  GameRequest,
  {
    action:
      | 'world.regionMap'
      | 'world.countryMap'
      | 'invite.create'
      | 'friend.request'
      | 'friend.respond'
      | 'friend.list'
      | 'city.visit';
  }
>;

const SOCIAL_OR_MAP_ACTIONS = new Set<string>([
  'world.regionMap',
  'world.countryMap',
  'invite.create',
  'friend.request',
  'friend.respond',
  'friend.list',
  'city.visit',
]);

function isSocialOrMapAction(request: GameRequest): request is SocialOrMapRequest {
  return SOCIAL_OR_MAP_ACTIONS.has(request.action);
}

async function handleSocialOrMapAction(
  request: SocialOrMapRequest,
  caller: Caller,
  services: Services,
): Promise<unknown> {
  const player = await services.identity.requireExistingPlayer(caller.openid);
  switch (request.action) {
    case 'world.regionMap':
      return services.world.getRegionMap(player, { regionId: request.regionId });
    case 'world.countryMap':
      return services.world.getCountryMap(player);
    case 'invite.create':
      if (!(await services.ops.isInviteEnabled())) {
        throw new AppError('INVITE_DISABLED', '邀请功能暂时关闭');
      }
      return services.world.createInvite(player, { targetSlotId: request.targetSlotId });
    case 'friend.request':
      return services.world.requestFriend(player, request.targetPlayerId);
    case 'friend.respond':
      return services.world.respondFriend(player, {
        requesterPlayerId: request.requesterPlayerId,
        accept: request.accept,
      });
    case 'friend.list':
      return services.world.listFriends(player);
    case 'city.visit':
      return services.city.visitCity(player, { cityId: request.cityId, mode: request.mode });
  }
}

async function routeAuthenticatedAction(
  request: Exclude<GameRequest, { action: 'ping' }>,
  caller: Caller,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<unknown> {
  if (isAdAction(request)) {
    return handleAdAction(request, caller, services);
  }
  if (isMyCityOrAccountAction(request)) {
    return handleMyCityOrAccountAction(request, caller, services);
  }
  if (isMailAction(request)) {
    return handleMailAction(request, caller, services);
  }
  if (isSocialOrMapAction(request)) {
    return handleSocialOrMapAction(request, caller, services);
  }
  switch (request.action) {
    case 'enter':
      return handleEnter(request, caller.openid, services, maintenance);
    case 'privacy.agree':
      return services.identity.agreePrivacy(caller.openid, request.version);
    case 'slot.preview':
    case 'slot.select':
      return handleSlotAction(request, caller.openid, services);
    case 'account.completeConnectGuide':
      return services.identity.completeConnectGuide(caller.openid);
    default:
      return handleCityScopedAction(request, caller, services, maintenance);
  }
}

async function dispatch(
  request: GameRequest,
  caller: Caller,
  services: Services,
  rateLimiter: RateLimiter,
): Promise<GameResponse> {
  if (request.action === 'ping') {
    return success(services.ops.ping(), caller);
  }
  const openid = requireOpenid(caller);
  checkRequestConfigVersion(request, services.ops);

  const openidHash = services.identity.hashOpenid(openid);
  const [limitPerMin, maintenance] = await Promise.all([
    services.ops.getRateLimitPerMin(),
    services.ops.getMaintenanceStatus(),
  ]);
  const nowMs = services.ops.ping().serverTime;
  if (!rateLimiter.checkAndRecord(openidHash, limitPerMin, nowMs)) {
    return failure('RATE_LIMITED', caller);
  }
  if (maintenance.active && request.action !== 'enter') {
    return failure('MAINTENANCE', caller, maintenance.until);
  }
  return success(await routeAuthenticatedAction(request, caller, services, maintenance), caller);
}

function isSyncActionEvent(event: unknown): boolean {
  return (
    typeof event === 'object' &&
    event !== null &&
    (event as Record<string, unknown>).action === 'city.sync'
  );
}

function exceedsSyncRequestLimit(event: unknown): boolean {
  if (!isSyncActionEvent(event)) return false;
  try {
    return utf8ByteLength(JSON.stringify(event)) > MAX_SYNC_REQUEST_BYTES;
  } catch {
    return true;
  }
}

async function checkProtocolAndOpsAccess(
  event: unknown,
  rawAction: string,
  caller: Caller,
  ops: OpsService,
): Promise<ErrorCode | null> {
  const envelope = requestEnvelopeSchema.safeParse(event);
  if (!envelope.success) return 'BAD_REQUEST';
  if (envelope.data.protocolVersion < MIN_PROTOCOL_VERSION) return 'CLIENT_OUTDATED';
  if (!isSupportedProtocolVersion(envelope.data.protocolVersion)) return 'BAD_REQUEST';
  if (rawAction.startsWith('ops.')) {
    return caller.openid.trim().length > 0 ? 'FORBIDDEN' : 'UNAUTHORIZED';
  }
  if (rawAction !== 'ping') {
    const minClientVersion = await ops.getMinClientVersion();
    if (minClientVersion !== null && envelope.data.protocolVersion < minClientVersion) {
      return 'CLIENT_OUTDATED';
    }
  }
  return null;
}

async function routePlayerRequest(
  event: unknown,
  caller: Caller,
  services: Services,
  rateLimiter: RateLimiter,
): Promise<{ action: string; response: GameResponse }> {
  const rawAction = extractRawAction(event);
  const safeAction = toSafeLogAction(rawAction);
  const gateError = await checkProtocolAndOpsAccess(event, rawAction, caller, services.ops);
  if (gateError) return { action: safeAction, response: failure(gateError, caller) };
  if (exceedsSyncRequestLimit(event)) {
    return { action: safeAction, response: failure('BAD_REQUEST', caller) };
  }

  const request = gameRequestSchema.safeParse(event);
  if (!request.success) return { action: safeAction, response: failure('BAD_REQUEST', caller) };

  const response = await dispatch(request.data, caller, services, rateLimiter);
  return { action: request.data.action, response };
}

/** 校验请求、滑窗限流、维护拦截并路由到对应模块，映射领域错误并收敛未知异常为 INTERNAL + requestId。 */
export function createRouter(services: Services): GameHandler {
  const rateLimiter = services.rateLimiter ?? createSlidingWindowRateLimiter();

  return async (event, caller) => {
    const startMs = services.ops.ping().serverTime;
    const openidHash = resolveLogOpenidHash(caller, services);
    let action = toSafeLogAction(extractRawAction(event));
    let response: GameResponse;
    try {
      const outcome = await routePlayerRequest(event, caller, services, rateLimiter);
      action = outcome.action;
      response = outcome.response;
    } catch (error) {
      if (isAppError(error)) {
        response = failure(error.code, caller);
      } else {
        logError(action, caller, openidHash, error);
        response = failure('INTERNAL', caller);
      }
    }
    const durationMs = Math.max(0, services.ops.ping().serverTime - startMs);
    logRpcRequest({ requestId: caller.requestId, action, openidHash, response, durationMs });
    return response;
  };
}
