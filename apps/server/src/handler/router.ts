import {
  type ErrorCode,
  gameRequestSchema,
  type GameRequest,
  type GameResponse,
  MIN_PROTOCOL_VERSION,
  requestEnvelopeSchema,
} from '@city-link/protocol';
import type { IdentityService } from '../modules/identity';
import type { OpsService } from '../modules/ops';

export interface Caller {
  openid: string;
  requestId: string;
}

export interface Services {
  ops: OpsService;
  identity: IdentityService;
}

export type GameHandler = (event: unknown, caller: Caller) => Promise<GameResponse>;

function failure(code: ErrorCode, { requestId }: Caller): GameResponse {
  return { ok: false, code, requestId };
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

async function dispatch(
  request: GameRequest,
  caller: Caller,
  services: Services,
): Promise<GameResponse> {
  switch (request.action) {
    case 'ping':
      return { ok: true, data: services.ops.ping(), requestId: caller.requestId };
    case 'enter': {
      if (caller.openid.trim().length === 0) {
        return failure('UNAUTHORIZED', caller);
      }
      const data = await services.identity.enter(caller.openid);
      return { ok: true, data, requestId: caller.requestId };
    }
    default: {
      const exhaustive: never = request;
      throw new Error(`未处理的请求动作：${String(exhaustive)}`);
    }
  }
}

/** 校验请求、路由到模块，并把未知错误收敛成只带 requestId 的失败响应。 */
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
      logError(request.data.action, caller, error);
      return failure('INTERNAL', caller);
    }
  };
}
