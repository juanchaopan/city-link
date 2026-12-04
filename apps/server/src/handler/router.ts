import {
  type EnterResult,
  type ErrorCode,
  gameRequestSchema,
  type GameRequest,
  type GameResponse,
  type MaintenanceStatus,
  MIN_PROTOCOL_VERSION,
  requestEnvelopeSchema,
  REQUIRED_PRIVACY_VERSION,
} from '@city-link/protocol';
import type { CityService } from '../modules/city';
import type { IdentityService } from '../modules/identity';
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

function logError(action: string, { requestId }: Caller, error: unknown): void {
  console.error(
    JSON.stringify({
      level: 'error',
      requestId,
      action,
      message: error instanceof Error ? error.message : String(error),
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

async function handleEnter(
  openid: string,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<EnterResult> {
  const [{ player, serverTime }, newPlayerPaused, syncIntervalSec] = await Promise.all([
    services.identity.resolveOrCreatePlayer(openid),
    services.ops.isNewPlayerPaused(),
    services.ops.getSyncIntervalSec(),
  ]);

  const base = {
    playerId: player.id,
    serverTime,
    configVersion: services.ops.getConfigVersion(),
    requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
    privacyVersion: player.privacy_version,
    avatarId: player.avatar_id,
    nickname: player.nickname.length > 0 ? player.nickname : null,
    newPlayerPaused,
    syncIntervalSec,
    maintenance,
  };

  if (player.status !== 'active') {
    return { ...base, state: 'account_restricted' };
  }

  const outcome = await services.city.enterCityBootstrap(player);
  if (outcome.kind === 'active_city') {
    return { ...base, state: 'active_city', sessionId: outcome.sessionId, city: outcome.city };
  }
  if (outcome.kind === 'city_ended') {
    return { ...base, state: 'city_ended', endedCity: outcome.endedCity };
  }
  return { ...base, state: 'new' };
}

async function handleSlotAction(
  request: Extract<GameRequest, { action: 'slot.preview' | 'slot.select' }>,
  openid: string,
  services: Services,
): Promise<unknown> {
  const [player, newPlayerPaused] = await Promise.all([
    services.identity.requireExistingPlayer(openid),
    services.ops.isNewPlayerPaused(),
  ]);
  const previousCityName = await services.city.findLatestHistoryCityName(player.id);
  const result =
    request.action === 'slot.select'
      ? await services.world.selectSlot({
          player,
          slotId: request.slotId,
          newPlayerPaused,
          previousCityName,
        })
      : await services.world.previewSlot({ player, newPlayerPaused, previousCityName });
  await services.city.markEndedCitiesSeen(player.id);
  return result;
}

async function handleCityScopedAction(
  request: Extract<
    GameRequest,
    { action: 'city.create' | 'session.resume' | 'city.sync' | 'credit.list' }
  >,
  openid: string,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<unknown> {
  const player = await services.identity.requireExistingPlayer(openid);
  switch (request.action) {
    case 'city.create':
      return services.city.createCity({
        player,
        openid,
        slotId: request.slotId,
        name: request.name,
      });
    case 'session.resume':
      return services.city.resumeSession({
        player,
        cityId: request.cityId,
        sessionId: request.sessionId,
        forceTakeover: request.forceTakeover,
      });
    case 'city.sync': {
      const syncIntervalSec = await services.ops.getSyncIntervalSec();
      return services.city.syncCity({ player, request, syncIntervalSec, maintenance });
    }
    case 'credit.list': {
      await services.city.assertCityOwnership(player, request.cityId);
      return services.trade.listCredits(request.cityId, request.afterSeq);
    }
  }
}

async function routeAuthenticatedAction(
  request: Exclude<GameRequest, { action: 'ping' }>,
  openid: string,
  services: Services,
  maintenance: MaintenanceStatus,
): Promise<unknown> {
  switch (request.action) {
    case 'enter':
      return handleEnter(openid, services, maintenance);
    case 'privacy.agree':
      return services.identity.agreePrivacy(openid, request.version);
    case 'slot.preview':
    case 'slot.select':
      return handleSlotAction(request, openid, services);
    case 'city.create':
    case 'session.resume':
    case 'city.sync':
    case 'credit.list':
      return handleCityScopedAction(request, openid, services, maintenance);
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
  return success(await routeAuthenticatedAction(request, openid, services, maintenance), caller);
}

/** 校验请求、滑窗限流、维护拦截并路由到对应模块，映射领域错误并收敛未知异常为 INTERNAL + requestId。 */
export function createRouter(services: Services): GameHandler {
  const rateLimiter = services.rateLimiter ?? createSlidingWindowRateLimiter();

  return async (event, caller) => {
    const envelope = requestEnvelopeSchema.safeParse(event);
    if (!envelope.success) return failure('BAD_REQUEST', caller);
    if (envelope.data.protocolVersion < MIN_PROTOCOL_VERSION) {
      return failure('CLIENT_OUTDATED', caller);
    }

    const request = gameRequestSchema.safeParse(event);
    if (!request.success) return failure('BAD_REQUEST', caller);

    try {
      return await dispatch(request.data, caller, services, rateLimiter);
    } catch (error) {
      if (isAppError(error)) {
        return failure(error.code, caller);
      }
      logError(request.data.action, caller, error);
      return failure('INTERNAL', caller);
    }
  };
}
