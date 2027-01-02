import { createCloudbaseAlertNotifier } from './adapters/cloudbase/alert-notifier';
import { currentCallContext, type CloudCallContext } from './adapters/cloudbase/caller';
import { createCloudbaseCityRepository } from './adapters/cloudbase/city-repository';
import { createCloudbaseContentModerator } from './adapters/cloudbase/content-moderator';
import { createCloudbaseOpenidHasher } from './adapters/cloudbase/hash-openid';
import { createCloudbaseOpenidCipher } from './adapters/cloudbase/openid-crypto';
import {
  cloudbaseGenerateId,
  cloudbaseGenerateInviteCode,
} from './adapters/cloudbase/id-generator';
import { createCloudbaseIdentityRepository } from './adapters/cloudbase/identity-repository';
import {
  createCloudbaseJobQueueRepository,
  createCloudbaseMailRepository,
  createCloudbaseNotifyQuotaRepository,
  createCloudbaseOpsSwitchRepository,
  createCloudbaseWeChatSubscribeSender,
} from './adapters/cloudbase/ops-repository';
import { createCloudbaseTerrainStorage } from './adapters/cloudbase/terrain-storage';
import { createCloudbaseTradeRepository } from './adapters/cloudbase/trade-repository';
import { createCloudbaseVerifiedStorage } from './adapters/cloudbase/verified-storage';
import { createCloudbaseWorldRepository } from './adapters/cloudbase/world-repository';
import { createGameApp } from './app';
import { createAdCallbackHandler, isAdCallbackHttpEvent } from './handler/ad-callback';
import { isAdminDirectEvent, isAdminHttpEvent } from './handler/admin-router';

const DEFAULT_TICK_BUDGET_MS = 1_800;
const DEFAULT_OPEN_REGION_BATCH_SIZE = 1;

interface CloudContext {
  request_id?: string;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isTimerTriggerEvent(event: unknown, callContext: CloudCallContext): boolean {
  if (callContext.openid.trim().length > 0) return false;
  if (callContext.source.length > 0 && callContext.source !== 'wx_trigger') return false;
  if (typeof event !== 'object' || event === null) return false;
  const record = event as Record<string, unknown>;
  return record.Type === 'Timer' && record.TriggerName === 'tick';
}

const app = createGameApp({
  now: () => Date.now(),
  generateId: cloudbaseGenerateId,
  generateInviteCode: cloudbaseGenerateInviteCode,
  hashOpenid: createCloudbaseOpenidHasher(),
  moderator: createCloudbaseContentModerator(),
  identityRepository: createCloudbaseIdentityRepository(),
  terrainStorage: createCloudbaseTerrainStorage(),
  verifiedStorage: createCloudbaseVerifiedStorage(),
  worldRepository: createCloudbaseWorldRepository(),
  cityRepository: createCloudbaseCityRepository(),
  tradeRepository: createCloudbaseTradeRepository(),
  jobRepository: createCloudbaseJobQueueRepository(),
  switchRepository: createCloudbaseOpsSwitchRepository(),
  mailRepository: createCloudbaseMailRepository(),
  notifyQuotaRepository: createCloudbaseNotifyQuotaRepository(),
  subscribeSender: createCloudbaseWeChatSubscribeSender(),
  alertNotifier: createCloudbaseAlertNotifier(),
  getAdminHmacSecret: () => process.env.ADMIN_HMAC_SECRET ?? '',
  openidCipher: createCloudbaseOpenidCipher(),
  createAdCallback: (deps) => createAdCallbackHandler(deps),
});

async function runTickSafely(requestId: string) {
  try {
    const budgetMs = readPositiveIntEnv('TICK_BUDGET_MS', DEFAULT_TICK_BUDGET_MS);
    const openRegionBatchSize = readPositiveIntEnv(
      'OPEN_REGION_BATCH_SIZE',
      DEFAULT_OPEN_REGION_BATCH_SIZE,
    );
    const data = await app.runTick({ budgetMs, openRegionBatchSize });
    return { ok: true as const, data, requestId };
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        requestId,
        action: 'tick',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return { ok: false as const, code: 'INTERNAL' as const, requestId };
  }
}

/** 云函数入口：无 openid 时分发定时触发器（tick）、HMAC 管理通道与 HTTP 激励广告回调，其余走客户端 RPC。 */
export const main = async (event: unknown, context: CloudContext) => {
  const requestId = context.request_id ?? 'unknown';
  const callContext = currentCallContext();
  if (callContext.openid.trim().length === 0) {
    if (isTimerTriggerEvent(event, callContext)) {
      return runTickSafely(requestId);
    }
    if (isAdminHttpEvent(event)) {
      return app.handleAdminHttp(event, { openid: callContext.openid, requestId });
    }
    if (isAdminDirectEvent(event)) {
      return app.handleAdmin(event, { openid: callContext.openid, requestId });
    }
    if (isAdCallbackHttpEvent(event)) {
      return app.handleAdCallback(event);
    }
  }
  return app.handle(event, { openid: callContext.openid, requestId });
};
