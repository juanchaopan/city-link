import type { CityService } from './modules/city';
import type { IdentityService } from './modules/identity';
import type {
  AccountDeleteJobInput,
  AccountDeleteJobOutcome,
  AccountDeletePhase,
  OpsService,
} from './modules/ops';
import type { TradeService } from './modules/trade';
import type { WorldService } from './modules/world';

const FAST_PATH_ACCOUNT_DELETE_BUDGET_MS = 600;
const DELETE_BATCH_LIMIT = 100;

export interface AccountDeleteOrchestratorDeps {
  identity: IdentityService;
  city: CityService;
  world: WorldService;
  trade: TradeService;
  ops: OpsService;
  now: () => number;
}

const PHASE_ORDER: readonly AccountDeletePhase[] = [
  'city_end',
  'cities',
  'social_and_logs',
  'anonymize',
  'delete_player',
];

function phaseIndex(phase: AccountDeletePhase): number {
  return PHASE_ORDER.indexOf(phase);
}

async function beginActiveCitiesEnd(
  deps: AccountDeleteOrchestratorDeps,
  cities: readonly { readonly id: string; readonly status: string }[],
  budgetDeadlineMs: number,
): Promise<'paused' | 'began' | 'none'> {
  let beganAny = false;
  for (const city of cities) {
    if (city.status !== 'active') continue;
    if (deps.now() >= budgetDeadlineMs) return 'paused';
    await deps.city.beginCityEnd(city.id, 'player_ended');
    await deps.ops.enqueueCityEndJob(city.id, 'player_ended');
    beganAny = true;
  }
  return beganAny ? 'began' : 'none';
}

async function runCityEndPhase(
  deps: AccountDeleteOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
): Promise<boolean> {
  const initialCities = await deps.city.listCitiesByPlayer(playerId);
  const beginStatus = await beginActiveCitiesEnd(deps, initialCities, budgetDeadlineMs);
  if (beginStatus === 'paused') return false;

  const cities =
    beginStatus === 'began' ? await deps.city.listCitiesByPlayer(playerId) : initialCities;
  for (const city of cities) {
    if (city.status === 'active') return false;
    if (city.status !== 'ending') continue;
    if (deps.now() >= budgetDeadlineMs) return false;
    const finished = await deps.city.runCityEndStep(city.id, budgetDeadlineMs);
    if (!finished) return false;
    await deps.ops.completePendingCityEndJob?.(city.id);
  }
  return true;
}

async function runCitiesPurgePhase(
  deps: AccountDeleteOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
): Promise<'done' | 'paused' | 'retry_city_end'> {
  for (;;) {
    const cities = await deps.city.listCitiesByPlayer(playerId);
    if (cities.length === 0) return 'done';
    let purgedAny = false;
    for (const city of cities) {
      if (city.status !== 'history') return 'retry_city_end';
      if (deps.now() >= budgetDeadlineMs) return 'paused';
      if (await deps.city.purgeHistoryCityWithFiles(city)) {
        purgedAny = true;
      }
    }
    if (!purgedAny || deps.now() >= budgetDeadlineMs) return 'paused';
  }
}

async function runSocialAndLogsPhase(
  deps: AccountDeleteOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
): Promise<boolean> {
  while (deps.now() < budgetDeadlineMs) {
    const batch = await deps.ops.deleteMailsByPlayerBatch(playerId, DELETE_BATCH_LIMIT);
    if (!batch.hasMore || batch.deleted === 0) break;
  }
  if (deps.now() >= budgetDeadlineMs) return false;

  await deps.ops.deleteUnresolvedFriendRequestMailsFrom(playerId);
  if (deps.now() >= budgetDeadlineMs) return false;

  await deps.world.releasePlayerInviteHolds(playerId);
  if (deps.now() >= budgetDeadlineMs) return false;

  await deps.identity.deletePlayerSocialRecords(playerId);
  if (deps.now() >= budgetDeadlineMs) return false;

  await deps.world.purgePlayerSlotsAndOffers(playerId);
  if (deps.now() >= budgetDeadlineMs) return false;

  await Promise.all([
    deps.ops.deleteNotifyQuotasByPlayer(playerId),
    deps.trade.deleteRewardsByPlayer(playerId),
    deps.identity.deleteOpenidMappingsByPlayerId(playerId),
  ]);
  return true;
}

async function runAnonymizePhase(
  deps: AccountDeleteOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
): Promise<boolean> {
  while (deps.now() < budgetDeadlineMs) {
    const batch = await deps.trade.anonymizePlayerGrantsBatch(playerId, DELETE_BATCH_LIMIT);
    if (!batch.hasMore) return true;
  }
  return false;
}

type AccountDeleteStepFn = (
  deps: AccountDeleteOrchestratorDeps,
  playerId: string,
  budgetDeadlineMs: number,
) => Promise<AccountDeletePhase | null>;

const ACCOUNT_DELETE_STEPS: readonly { phase: AccountDeletePhase; run: AccountDeleteStepFn }[] = [
  {
    phase: 'city_end',
    run: async (deps, playerId, deadline) =>
      (await runCityEndPhase(deps, playerId, deadline)) ? null : 'city_end',
  },
  {
    phase: 'cities',
    run: async (deps, playerId, deadline) => {
      const res = await runCitiesPurgePhase(deps, playerId, deadline);
      if (res === 'retry_city_end') return 'city_end';
      return res === 'paused' ? 'cities' : null;
    },
  },
  {
    phase: 'social_and_logs',
    run: async (deps, playerId, deadline) =>
      (await runSocialAndLogsPhase(deps, playerId, deadline)) ? null : 'social_and_logs',
  },
  {
    phase: 'anonymize',
    run: async (deps, playerId, deadline) =>
      (await runAnonymizePhase(deps, playerId, deadline)) ? null : 'anonymize',
  },
  {
    phase: 'delete_player',
    run: async (deps, playerId, deadline) => {
      if (deps.now() >= deadline) return 'delete_player';
      await deps.identity.deletePlayerById(playerId);
      return null;
    },
  },
];

/** `account_delete` 分段清理执行器：按 5 个幂等阶段在预算内接力清完账号数据并匿名化广告/领奖记录。 */
export async function runAccountDeleteJob(
  deps: AccountDeleteOrchestratorDeps,
  input: AccountDeleteJobInput,
): Promise<AccountDeleteJobOutcome> {
  const startIdx = phaseIndex(input.cursor?.phase ?? 'city_end');
  for (let i = Math.max(0, startIdx); i < ACCOUNT_DELETE_STEPS.length; i += 1) {
    const step = ACCOUNT_DELETE_STEPS[i];
    if (!step) continue;
    const pausedPhase = await step.run(deps, input.playerId, input.budgetDeadlineMs);
    if (pausedPhase) {
      return { completed: false, nextCursor: { phase: pausedPhase } };
    }
  }
  return { completed: true };
}

/** `account.delete` 当次请求快速通道：立即置在用城进入结束并按 600 ms 预算推进首批清理，未完交由 tick 接力。 */
export async function runAccountDeleteFastPath(
  deps: AccountDeleteOrchestratorDeps,
  input: { playerId: string; cityId: string | null; nowMs: number },
): Promise<void> {
  try {
    if (input.cityId) {
      await deps.city.beginCityEnd(input.cityId, 'player_ended');
      await deps.ops.enqueueCityEndJob(input.cityId, 'player_ended');
    }
    const outcome = await runAccountDeleteJob(deps, {
      playerId: input.playerId,
      nowMs: input.nowMs,
      budgetDeadlineMs: deps.now() + FAST_PATH_ACCOUNT_DELETE_BUDGET_MS,
      cursor: { phase: 'city_end' },
    });
    if (outcome.completed) {
      await deps.ops.completePendingAccountDeleteJob?.(input.playerId);
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'account_delete_fast_path_deferred',
        playerId: input.playerId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
