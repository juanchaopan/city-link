import {
  MAX_CREDIT_LIST_LIMIT,
  type AdBeginResult,
  type AdCompleteResult,
  type AdFreeClaimResult,
  type AdRuntime,
  type AdStatusResult,
  type CreditListResult,
  type ExecutedAdResult,
  type MailClaimRewardResult,
  type OfflineClaimSummary,
  type OfflineCollectResult,
  type TaxByClass,
} from '@city-link/protocol';
import type { PlayerDoc } from '../../identity';
import {
  AppError,
  DEFAULT_FREE_GRANT_LIMITS,
  MAIL_RETENTION_MS,
  parseValidConstructionId,
  toMailItem,
  type IdGenerator,
} from '../../shared';
import type {
  AdGrantDoc,
  CitySyncGuard,
  CreateOfflineClaimTxResult,
  CreditDoc,
  GrantCreditTxInput,
  GrantCreditTxResult,
  OfflineClaimDraft,
  RegionResultDoc,
  TradeRepository,
  TransferTollTxInput,
  TransferTollTxResult,
  VerifyAdGrantByCallbackInput,
  VerifyAdGrantResult,
} from '../repository/trade-repository';
import {
  buildConfirmedAdExecutionParams,
  computeFreeGrantRemainingWithLimits,
  executeBeginAd,
  executeCompleteAd,
  executeFreeClaimAd,
  executeGetAdStatus,
  executeVerifyAdCallback,
  formatBeijingDate,
  isPermanentAdTxFailure,
  loadAdRuntime,
  runStaleVerifiedAdGrantsTick,
  toPendingCredit,
  type BeginAdInput,
  type CompleteAdInput,
  type FreeClaimAdInput,
  type GetAdRuntimeInput,
  type GetAdStatusInput,
  type RunStaleVerifiedAdGrantsTickInput,
  type RunStaleVerifiedAdGrantsTickOutcome,
} from './trade-ad-service';
import type {
  TradeAdCityPort,
  TradeAdIdentityPort,
  TradeAdOpsPort,
  TradeAdWorldPort,
} from './trade-ad-target';
import {
  buildOfflineClaimDoc,
  executeCollectOfflineClaim,
  findOpenOfflineClaim,
  type CollectOfflineClaimInput,
} from './trade-offline-service';
import {
  runDailyMaintenanceTrade,
  runDueRegionSettlements,
  runNationalAggregation,
  type RunDailyMaintenanceTradeInput,
  type RunDailyMaintenanceTradeOutcome,
  type RunDueRegionSettlementsInput,
  type RunDueRegionSettlementsOutcome,
  type RunNationalAggregationInput,
  type RunNationalAggregationOutcome,
  type TradeSettlementCityPort,
  type TradeSettlementWorldPort,
} from './trade-settlement-service';

export { formatBeijingDate, toPendingCredit };

export interface TradeServiceDependencies {
  repository: TradeRepository;
  now: () => number;
  generateId?: IdGenerator;
  world?: TradeSettlementWorldPort;
  city?: TradeSettlementCityPort;
  adCity?: TradeAdCityPort;
  adWorld?: TradeAdWorldPort;
  adOps?: TradeAdOpsPort;
  adIdentity?: TradeAdIdentityPort;
}

export interface ExecuteConfirmedAdGrantsInput {
  playerId: string;
  cityId: string;
  level: number;
  gameDate: number;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  nowMs?: number;
  cityGuard?: CitySyncGuard;
}

export interface ExecuteConfirmedAdGrantsResult {
  results: ExecutedAdResult[];
  aborted: boolean;
}

export interface ClaimLevelRewardInput {
  player: PlayerDoc;
  mailId: string;
  gameDate?: number;
  nowMs?: number;
}

export interface TradeService {
  grantCredit(
    input: Omit<GrantCreditTxInput, 'nowMs'> & { nowMs?: number },
  ): Promise<GrantCreditTxResult>;
  listCredits(cityId: string, afterSeq: number, limit?: number): Promise<CreditListResult>;
  createOfflineClaimWithCredit(
    draft: OfflineClaimDraft,
    nowMs?: number,
    cityGuard?: CitySyncGuard,
  ): Promise<CreateOfflineClaimTxResult>;
  findOpenOfflineClaim(
    lastOfflineClaimId: string | null | undefined,
  ): Promise<OfflineClaimSummary | null>;
  collectOfflineClaim(input: CollectOfflineClaimInput): Promise<OfflineCollectResult>;
  transferTollToCredit(
    input: Omit<TransferTollTxInput, 'nowMs'> & { nowMs?: number },
  ): Promise<TransferTollTxResult>;
  listVerifiedAdGrants(playerId: string, cityId: string): Promise<AdGrantDoc[]>;
  executeConfirmedAdGrants(
    input: ExecuteConfirmedAdGrantsInput,
  ): Promise<ExecuteConfirmedAdGrantsResult>;
  getConstructionAdSpeedups(cityId: string): Promise<Record<number, number>>;
  getFreeGrantRemaining(playerId: string, nowMs?: number): Promise<Record<string, number>>;
  getAdRuntime(input: GetAdRuntimeInput): Promise<AdRuntime>;
  beginAd(input: BeginAdInput): Promise<AdBeginResult>;
  verifyAdCallback(input: VerifyAdGrantByCallbackInput): Promise<VerifyAdGrantResult>;
  completeAd(input: CompleteAdInput): Promise<AdCompleteResult>;
  freeClaimAd(input: FreeClaimAdInput): Promise<AdFreeClaimResult>;
  getAdStatus(input: GetAdStatusInput): Promise<AdStatusResult>;
  runStaleVerifiedAdGrantsTick(
    input: RunStaleVerifiedAdGrantsTickInput,
  ): Promise<RunStaleVerifiedAdGrantsTickOutcome>;
  findRegionResultById(id: string): Promise<RegionResultDoc | null>;
  findLatestRegionResult(regionId: string, gameDate?: number): Promise<RegionResultDoc | null>;
  claimLevelReward(input: ClaimLevelRewardInput): Promise<MailClaimRewardResult>;
  runDueRegionSettlements(
    input: RunDueRegionSettlementsInput,
  ): Promise<RunDueRegionSettlementsOutcome>;
  runNationalAggregation(
    input: RunNationalAggregationInput,
  ): Promise<RunNationalAggregationOutcome>;
  runDailyMaintenanceTrade(
    input?: RunDailyMaintenanceTradeInput,
  ): Promise<RunDailyMaintenanceTradeOutcome>;
  deleteRewardsByPlayer(playerId: string): Promise<number>;
  anonymizePlayerGrantsBatch(
    playerId: string,
    limit: number,
  ): Promise<{ anonymizedAdGrants: number; anonymizedFreeGrants: number; hasMore: boolean }>;
  listOldCreditsBatch(
    createdBeforeMs: number,
    limit: number,
    afterId?: string,
  ): Promise<CreditDoc[]>;
  deleteCreditsByIds(ids: readonly string[]): Promise<number>;
}

async function loadCreditPage(
  repository: TradeRepository,
  query: { cityId: string; afterSeq: number; limit: number },
  nowMs: number,
): Promise<CreditListResult> {
  const limit = Math.max(1, Math.min(MAX_CREDIT_LIST_LIMIT, Math.trunc(query.limit)));
  const page = await repository.listCredits(query.cityId, query.afterSeq, limit);
  return {
    serverTime: nowMs,
    credits: page.credits.map(toPendingCredit),
    latestSeq: page.latestSeq,
  };
}

function toExecutedAdResult(grant: AdGrantDoc): ExecutedAdResult {
  const result: ExecutedAdResult = {
    adGrantId: grant.id,
    purpose: grant.purpose,
    targetId: grant.target_id,
  };
  if (grant.result?.speedupSec !== undefined) {
    result.speedupSec = grant.result.speedupSec;
  }
  if (grant.result?.creditSeq !== undefined) {
    result.creditSeq = grant.result.creditSeq;
  }
  return result;
}

async function runConfirmedAdGrants(
  repository: TradeRepository,
  input: ExecuteConfirmedAdGrantsInput,
  nowMs: number,
): Promise<ExecuteConfirmedAdGrantsResult> {
  const verified = await repository.listVerifiedAdGrants(input.playerId, input.cityId);
  const results: ExecutedAdResult[] = [];
  for (const grant of verified) {
    const params = buildConfirmedAdExecutionParams(
      grant,
      input.level,
      input.verifiedTaxByClass,
      input.verifiedHoursMilli,
    );
    const outcome = await repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: input.cityId,
      playerId: input.playerId,
      nowMs,
      gameDate: input.gameDate,
      mailExpiresAt: nowMs + MAIL_RETENTION_MS,
      ...params,
      ...(grant.purpose === 'end_city' ? { cityEndEnqueued: true } : {}),
      cityGuard: input.cityGuard,
    });
    if (outcome.status === 'stale') {
      return { results, aborted: true };
    }
    if (outcome.status === 'executed') {
      results.push(toExecutedAdResult(outcome.adGrant));
    } else if (isPermanentAdTxFailure(outcome.status)) {
      await repository.cancelVerifiedAdGrant(grant.id, nowMs, outcome.status);
    }
  }
  return { results, aborted: false };
}

async function collectConstructionAdSpeedups(
  repository: TradeRepository,
  cityId: string,
): Promise<Record<number, number>> {
  const grants = await repository.listExecutedSpeedupGrants(cityId);
  const speedups: Record<number, number> = {};
  for (const grant of grants) {
    const constructionId = parseValidConstructionId(grant.target_id);
    if (constructionId !== null && grant.speedup_sec > 0) {
      speedups[constructionId] = (speedups[constructionId] ?? 0) + grant.speedup_sec;
    }
  }
  return speedups;
}

async function computeFreeGrantRemaining(
  repository: TradeRepository,
  adOps: TradeAdOpsPort | undefined,
  playerId: string,
  timestampMs: number,
): Promise<Record<string, number>> {
  const limits = adOps ? await adOps.getAdFreeGrantLimits() : DEFAULT_FREE_GRANT_LIMITS;
  return computeFreeGrantRemainingWithLimits(repository, playerId, timestampMs, limits);
}

async function executeClaimLevelReward(
  repository: TradeRepository,
  input: ClaimLevelRewardInput,
  nowMs: number,
): Promise<MailClaimRewardResult> {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const outcome = await repository.claimLevelRewardTransaction({
    mailId: input.mailId,
    playerId: input.player.id,
    nowMs,
    gameDate: input.gameDate ?? 0,
    mailExpiresAt: nowMs + MAIL_RETENTION_MS,
  });
  return {
    serverTime: nowMs,
    alreadyClaimed: outcome.alreadyClaimed,
    credit: toPendingCredit(outcome.credit),
    mail: toMailItem(outcome.mail),
    mailVersion: outcome.mailVersion,
  };
}

/** 贸易与入账模块服务：原子防重入账、分页拉取、离线收益入账与收下、过路费转入账、地区结算、国家汇总、升级奖励与广告/直接领取钩子。 */
export function createTradeService({
  repository,
  now,
  generateId,
  world,
  city,
  adCity,
  adWorld,
  adOps,
  adIdentity,
}: TradeServiceDependencies): TradeService {
  const settlementDeps = { repository, now, world, city };
  const adDeps = { repository, now, generateId, adCity, adWorld, adOps, adIdentity };
  return {
    grantCredit: (input) =>
      repository.grantCreditIdempotent({ ...input, nowMs: input.nowMs ?? now() }),
    listCredits: (cityId, afterSeq, limit = MAX_CREDIT_LIST_LIMIT) =>
      loadCreditPage(repository, { cityId, afterSeq, limit }, now()),
    createOfflineClaimWithCredit: (draft, nowMs, cityGuard) =>
      repository.createOfflineClaimWithCredit({
        claim: buildOfflineClaimDoc(draft),
        totalTax: draft.total_tax,
        gameDate: draft.game_date,
        nowMs: nowMs ?? now(),
        cityGuard,
      }),
    findOpenOfflineClaim: (lastOfflineClaimId) =>
      findOpenOfflineClaim(repository, lastOfflineClaimId),
    collectOfflineClaim: (input) => executeCollectOfflineClaim(repository, input, now()),
    transferTollToCredit: (input) =>
      repository.transferTollToCredit({ ...input, nowMs: input.nowMs ?? now() }),
    listVerifiedAdGrants: (playerId, cityId) => repository.listVerifiedAdGrants(playerId, cityId),
    executeConfirmedAdGrants: (input) =>
      runConfirmedAdGrants(repository, input, input.nowMs ?? now()),
    getConstructionAdSpeedups: (cityId) => collectConstructionAdSpeedups(repository, cityId),
    getFreeGrantRemaining: (playerId, nowMs) =>
      computeFreeGrantRemaining(repository, adOps, playerId, nowMs ?? now()),
    getAdRuntime: (input) => loadAdRuntime(adDeps, input),
    beginAd: (input) => executeBeginAd(adDeps, input),
    verifyAdCallback: (input) => executeVerifyAdCallback(adDeps, input),
    completeAd: (input) => executeCompleteAd(adDeps, input),
    freeClaimAd: (input) => executeFreeClaimAd(adDeps, input),
    getAdStatus: (input) => executeGetAdStatus(adDeps, input),
    runStaleVerifiedAdGrantsTick: (input) => runStaleVerifiedAdGrantsTick(adDeps, input),
    findRegionResultById: (id) => repository.findRegionResultById(id),
    findLatestRegionResult: (regionId, gameDate) =>
      repository.findLatestRegionResult(regionId, gameDate),
    claimLevelReward: (input) => executeClaimLevelReward(repository, input, input.nowMs ?? now()),
    runDueRegionSettlements: (input) => runDueRegionSettlements(settlementDeps, input),
    runNationalAggregation: (input) => runNationalAggregation(settlementDeps, input),
    runDailyMaintenanceTrade: (input) =>
      runDailyMaintenanceTrade(settlementDeps, input ?? { nowMs: now() }),
    deleteRewardsByPlayer: (playerId) => repository.deleteRewardsByPlayer(playerId),
    anonymizePlayerGrantsBatch: (playerId, limit) =>
      repository.anonymizePlayerGrantsBatch(playerId, limit),
    listOldCreditsBatch: (createdBeforeMs, limit, afterId) =>
      repository.listOldCreditsBatch(createdBeforeMs, limit, afterId),
    deleteCreditsByIds: (ids) => repository.deleteCreditsByIds(ids),
  };
}
