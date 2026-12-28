import {
  MAX_CREDIT_LIST_LIMIT,
  type AdGrantPurpose,
  type CreditListResult,
  type ExecutedAdResult,
  type MailClaimRewardResult,
  type PendingCredit,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, BEIJING_OFFSET_MS, MAIL_RETENTION_MS, toMailItem } from '../../shared';
import type {
  AdGrantDoc,
  CitySyncGuard,
  CreateOfflineClaimTxResult,
  CreditDoc,
  GrantCreditTxInput,
  GrantCreditTxResult,
  OfflineClaimDoc,
  OfflineClaimDraft,
  RegionResultDoc,
  TradeRepository,
  TransferTollTxInput,
  TransferTollTxResult,
} from '../repository/trade-repository';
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

export interface TradeServiceDependencies {
  repository: TradeRepository;
  now: () => number;
  world?: TradeSettlementWorldPort;
  city?: TradeSettlementCityPort;
}

export interface ExecuteConfirmedAdGrantsInput {
  playerId: string;
  cityId: string;
  level: number;
  gameDate: number;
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
  transferTollToCredit(
    input: Omit<TransferTollTxInput, 'nowMs'> & { nowMs?: number },
  ): Promise<TransferTollTxResult>;
  listVerifiedAdGrants(playerId: string, cityId: string): Promise<AdGrantDoc[]>;
  executeConfirmedAdGrants(
    input: ExecuteConfirmedAdGrantsInput,
  ): Promise<ExecuteConfirmedAdGrantsResult>;
  getConstructionAdSpeedups(cityId: string): Promise<Record<number, number>>;
  getFreeGrantRemaining(playerId: string, nowMs?: number): Promise<Record<string, number>>;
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
}

const FREE_GRANT_LIMITS_BY_PURPOSE: Readonly<Record<Exclude<AdGrantPurpose, 'end_city'>, number>> =
  {
    video_money: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.videoMoney,
    speed_up_construction: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.speedUpConstruction,
    reroll_slot: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.rerollSlot,
    double_offline: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.doubleOffline,
    extend_offline: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.extendOffline,
    double_level_reward: BALANCE_CONFIG_V1.money.freeGrantDailyLimits.doubleLevelUpReward,
  };

/** 将领域 CreditDoc 转换为协议 PendingCredit。 */
export function toPendingCredit(doc: CreditDoc): PendingCredit {
  return {
    id: doc.id,
    cityId: doc.city_id,
    seq: doc.seq,
    source: doc.source,
    sourceId: doc.source_id,
    amount: doc.amount,
    gameDate: doc.game_date,
    createdAt: doc.created_at,
  };
}

/** 将时间戳转换为北京时间 YYYY-MM-DD 日期串（显式按 UTC+8，不依赖容器时区）。 */
export function formatBeijingDate(timestampMs: number): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const year = String(shifted.getUTCFullYear());
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function buildOfflineClaimDoc(draft: OfflineClaimDraft): OfflineClaimDoc {
  return {
    id: draft.id,
    city_id: draft.city_id,
    from_time: draft.from_time,
    to_time: draft.to_time,
    cap_hours: draft.cap_hours,
    extra_hours: draft.extra_hours,
    tax_rate_by_class: draft.tax_rate_by_class,
    tax_by_class: draft.tax_by_class,
    maintenance: draft.maintenance,
    tolls_shown: draft.tolls_shown,
    doubled: false,
    extended: false,
    claimed_at: null,
  };
}

function computeAdGrantExecutionParams(
  grant: AdGrantDoc,
  level: number,
): { speedupSec?: number; creditAmount?: number } {
  if (grant.purpose === 'speed_up_construction') {
    return { speedupSec: BALANCE_CONFIG_V1.time.operation.videoSpeedUpReductionSec };
  }
  if (grant.purpose === 'video_money') {
    const levelIdx = Math.max(0, Math.min(9, level - 1));
    return { creditAmount: BALANCE_CONFIG_V1.money.videoMoneyFloors[levelIdx] ?? 1_200_000 };
  }
  return {};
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
    const params = computeAdGrantExecutionParams(grant, input.level);
    const outcome = await repository.executeAdGrantTransaction({
      adGrantId: grant.id,
      cityId: input.cityId,
      nowMs,
      gameDate: input.gameDate,
      ...params,
      cityGuard: input.cityGuard,
    });
    if (outcome.status === 'stale') {
      return { results, aborted: true };
    }
    if (outcome.status === 'executed') {
      results.push(toExecutedAdResult(outcome.adGrant));
    }
  }
  return { results, aborted: false };
}

async function collectConstructionAdSpeedups(
  repository: TradeRepository,
  cityId: string,
): Promise<Record<number, number>> {
  const grants = await repository.listExecutedSpeedupAdGrants(cityId);
  const speedups: Record<number, number> = {};
  for (const grant of grants) {
    const constructionId = Number.parseInt(grant.target_id, 10);
    const speedupSec = grant.result?.speedupSec ?? 0;
    if (Number.isInteger(constructionId) && constructionId > 0 && speedupSec > 0) {
      speedups[constructionId] = (speedups[constructionId] ?? 0) + speedupSec;
    }
  }
  return speedups;
}

async function computeFreeGrantRemaining(
  repository: TradeRepository,
  playerId: string,
  timestampMs: number,
): Promise<Record<string, number>> {
  const dateStr = formatBeijingDate(timestampMs);
  const usedByPurpose = await repository.countFreeGrantsByDate(playerId, dateStr);
  const remaining: Record<string, number> = {};
  for (const [purpose, limit] of Object.entries(FREE_GRANT_LIMITS_BY_PURPOSE)) {
    const used = usedByPurpose[purpose] ?? 0;
    remaining[purpose] = Math.max(0, limit - used);
  }
  return remaining;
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

/** 贸易与入账模块服务：原子防重入账、分页拉取、离线收益入账、过路费转入账、地区结算、国家汇总、升级奖励与广告/直接领取钩子。 */
export function createTradeService({
  repository,
  now,
  world,
  city,
}: TradeServiceDependencies): TradeService {
  const settlementDeps = { repository, now, world, city };
  return {
    grantCredit: (input) =>
      repository.grantCreditIdempotent({ ...input, nowMs: input.nowMs ?? now() }),

    async listCredits(cityId, afterSeq, limit = MAX_CREDIT_LIST_LIMIT) {
      const clampedLimit = Math.max(1, Math.min(MAX_CREDIT_LIST_LIMIT, Math.trunc(limit)));
      const page = await repository.listCredits(cityId, afterSeq, clampedLimit);
      return {
        serverTime: now(),
        credits: page.credits.map(toPendingCredit),
        latestSeq: page.latestSeq,
      };
    },

    createOfflineClaimWithCredit: (draft, nowMs, cityGuard) =>
      repository.createOfflineClaimWithCredit({
        claim: buildOfflineClaimDoc(draft),
        totalTax: draft.total_tax,
        gameDate: draft.game_date,
        nowMs: nowMs ?? now(),
        cityGuard,
      }),

    transferTollToCredit: (input) =>
      repository.transferTollToCredit({ ...input, nowMs: input.nowMs ?? now() }),

    listVerifiedAdGrants: (playerId, cityId) => repository.listVerifiedAdGrants(playerId, cityId),
    executeConfirmedAdGrants: (input) =>
      runConfirmedAdGrants(repository, input, input.nowMs ?? now()),
    getConstructionAdSpeedups: (cityId) => collectConstructionAdSpeedups(repository, cityId),
    getFreeGrantRemaining: (playerId, nowMs) =>
      computeFreeGrantRemaining(repository, playerId, nowMs ?? now()),
    findRegionResultById: (id) => repository.findRegionResultById(id),
    findLatestRegionResult: (regionId, gameDate) =>
      repository.findLatestRegionResult(regionId, gameDate),
    claimLevelReward: (input) => executeClaimLevelReward(repository, input, input.nowMs ?? now()),
    runDueRegionSettlements: (input) => runDueRegionSettlements(settlementDeps, input),
    runNationalAggregation: (input) => runNationalAggregation(settlementDeps, input),
    runDailyMaintenanceTrade: (input) =>
      runDailyMaintenanceTrade(settlementDeps, input ?? { nowMs: now() }),
  };
}
