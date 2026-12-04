import { currentOpenid } from './adapters/cloudbase/caller';
import { createCloudbaseCityRepository } from './adapters/cloudbase/city-repository';
import { createCloudbaseContentModerator } from './adapters/cloudbase/content-moderator';
import { createCloudbaseOpenidHasher } from './adapters/cloudbase/hash-openid';
import { cloudbaseGenerateId } from './adapters/cloudbase/id-generator';
import { createCloudbaseIdentityRepository } from './adapters/cloudbase/identity-repository';
import {
  createCloudbaseJobQueueRepository,
  createCloudbaseOpsSwitchRepository,
} from './adapters/cloudbase/ops-repository';
import { createCloudbaseTerrainStorage } from './adapters/cloudbase/terrain-storage';
import { createCloudbaseWorldRepository } from './adapters/cloudbase/world-repository';
import { createGameApp } from './app';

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

function isTimerTriggerEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const record = event as Record<string, unknown>;
  return record.Type === 'Timer' || record.TriggerName === 'tick';
}

const app = createGameApp({
  now: () => Date.now(),
  generateId: cloudbaseGenerateId,
  hashOpenid: createCloudbaseOpenidHasher(),
  moderator: createCloudbaseContentModerator(),
  identityRepository: createCloudbaseIdentityRepository(),
  terrainStorage: createCloudbaseTerrainStorage(),
  worldRepository: createCloudbaseWorldRepository(),
  cityRepository: createCloudbaseCityRepository(),
  jobRepository: createCloudbaseJobQueueRepository(),
  switchRepository: createCloudbaseOpsSwitchRepository(),
});

/** 云函数入口：客户端 RPC 按 action 路由，定时触发器（tick）推进后台分段任务。 */
export const main = async (event: unknown, context: CloudContext) => {
  const requestId = context.request_id ?? 'unknown';
  if (isTimerTriggerEvent(event)) {
    const budgetMs = readPositiveIntEnv('TICK_BUDGET_MS', DEFAULT_TICK_BUDGET_MS);
    const openRegionBatchSize = readPositiveIntEnv(
      'OPEN_REGION_BATCH_SIZE',
      DEFAULT_OPEN_REGION_BATCH_SIZE,
    );
    const data = await app.runTick({ budgetMs, openRegionBatchSize });
    return { ok: true as const, data, requestId };
  }
  return app.handle(event, { openid: currentOpenid(), requestId });
};
