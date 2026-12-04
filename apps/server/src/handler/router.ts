import {
  type EnterResult,
  type ErrorCode,
  gameRequestSchema,
  type GameRequest,
  type GameResponse,
  MIN_PROTOCOL_VERSION,
  requestEnvelopeSchema,
  REQUIRED_PRIVACY_VERSION,
} from '@city-link/protocol';
import type { CityService } from '../modules/city';
import type { IdentityService } from '../modules/identity';
import type { OpsService } from '../modules/ops';
import { AppError, isAppError } from '../modules/shared';
import type { WorldService } from '../modules/world';

export interface Caller {
  openid: string;
  requestId: string;
}

export interface Services {
  ops: OpsService;
  identity: IdentityService;
  world: WorldService;
  city: CityService;
}

export type GameHandler = (event: unknown, caller: Caller) => Promise<GameResponse>;

function failure(code: ErrorCode, { requestId }: Caller): GameResponse {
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

async function handleEnter(
  openid: string,
  configVersion: number | undefined,
  services: Services,
): Promise<EnterResult> {
  services.ops.checkConfigVersion(configVersion);
  const [{ player, serverTime }, newPlayerPaused] = await Promise.all([
    services.identity.resolveOrCreatePlayer(openid),
    services.ops.isNewPlayerPaused(),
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

async function dispatch(
  request: GameRequest,
  caller: Caller,
  services: Services,
): Promise<GameResponse> {
  if (request.action === 'ping') {
    return success(services.ops.ping(), caller);
  }
  const openid = requireOpenid(caller);

  switch (request.action) {
    case 'enter':
      return success(await handleEnter(openid, request.configVersion, services), caller);
    case 'privacy.agree':
      return success(await services.identity.agreePrivacy(openid, request.version), caller);
    case 'slot.preview':
    case 'slot.select':
      return success(await handleSlotAction(request, openid, services), caller);
    case 'city.create': {
      const player = await services.identity.requireExistingPlayer(openid);
      const data = await services.city.createCity({
        player,
        openid,
        slotId: request.slotId,
        name: request.name,
      });
      return success(data, caller);
    }
    case 'session.resume': {
      const player = await services.identity.requireExistingPlayer(openid);
      const data = await services.city.resumeSession({
        player,
        cityId: request.cityId,
        sessionId: request.sessionId,
        forceTakeover: request.forceTakeover,
      });
      return success(data, caller);
    }
    case 'city.sync':
    case 'credit.list':
      return failure('BAD_REQUEST', caller);
  }
}

/** 校验请求、路由到对应模块，把领域错误映射为标准错误码，把未知错误收敛为 INTERNAL + requestId。 */
export function createRouter(services: Services): GameHandler {
  return async (event, caller) => {
    const envelope = requestEnvelopeSchema.safeParse(event);
    if (!envelope.success) return failure('BAD_REQUEST', caller);
    if (envelope.data.protocolVersion < MIN_PROTOCOL_VERSION) {
      return failure('CLIENT_OUTDATED', caller);
    }

    const request = gameRequestSchema.safeParse(event);
    if (!request.success) return failure('BAD_REQUEST', caller);

    try {
      return await dispatch(request.data, caller, services);
    } catch (error) {
      if (isAppError(error)) {
        return failure(error.code, caller);
      }
      logError(request.data.action, caller, error);
      return failure('INTERNAL', caller);
    }
  };
}
