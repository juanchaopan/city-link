import type { CitySyncRequest, OfflineClaimSummary } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  evaluateBankruptcyTransition,
  getBankruptcyRedline,
  resolveSyncWindow,
  settleOfflineGap,
  type BankruptcyTransitionResult,
  type VerifiedCityState,
} from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import {
  buildOfflineClaimDoc,
  toOfflineClaimSummary,
  type OfflineClaimDraft,
  type TradeService,
} from '../../trade';
import type {
  CityDoc,
  CityInboxDoc,
  DepartureState,
  LastBatchResult,
  PlannedTollTransfer,
} from '../repository/city-repository';

const MS_PER_SEC = 1_000;

/**
 * 取出离开那一刻的城市状况。
 *
 * 离线段总是从 `last_sync_at` 算起，只有最后一片会推进它，所以两次最后一片之间的分片都属于同一次离开，
 * 不管它们是不是同一批：放弃一批再换一批，离开时的数也不变，手机没法靠先拆后报压低离线维护费。
 */
export function resolveDepartureState(
  city: CityDoc,
  { totals }: Pick<VerifiedCityState, 'totals'>,
): DepartureState {
  return (
    city.last_batch_result?.departure ?? {
      hourlyMaintenance: totals.hourlyMaintenanceFloor,
      population: totals.totalPopulation,
      money: city.money,
    }
  );
}

/**
 * 中间分片要留给后面分片用的数。
 *
 * 最后一片结清了这次离开，两项都写 `null`，表示没有进行到一半的分批；下一次离开重新取离开时的数。
 */
export function buildPartProgress(
  { partIndex, partCount }: Pick<CitySyncRequest, 'partIndex' | 'partCount'>,
  departure: DepartureState,
  serverNow: number,
): Pick<LastBatchResult, 'intermediateStampedAt' | 'departure'> {
  return partIndex === partCount
    ? { intermediateStampedAt: null, departure: null }
    : { intermediateStampedAt: serverNow, departure };
}

interface SyncMoneyInput {
  readonly city: CityDoc;
  readonly player: PlayerDoc;
  readonly request: CitySyncRequest;
  readonly inbox: CityInboxDoc | null;
  /** 核对完这批收支以后、扣离线维护费之前的城市资金。 */
  readonly verifiedMoney: number;
  readonly departure: DepartureState;
  readonly gameDate: number;
  readonly serverNow: number;
}

/** 一次盖章的资金结算：过路费、离线段和破产判定一起定下。 */
export interface SyncMoneySettlement {
  /** 盖章时写进城市的资金。 */
  readonly nextMoney: number;
  readonly offlineClaimDraft: OfflineClaimDraft | null;
  readonly plannedTollTransfer: PlannedTollTransfer | null;
  readonly bankruptcy: BankruptcyTransitionResult;
}

/**
 * 定下这次盖章要转成入账的过路费。
 *
 * 中间的分片不转，留给最后一片，这样离线记录、停在红线上和破产判定都能算上这笔钱。
 */
function planTollTransfer({
  city,
  request,
  inbox,
  serverNow,
}: SyncMoneyInput): PlannedTollTransfer | null {
  if (request.partIndex < request.partCount) return null;
  if (!inbox || inbox.toll_pending <= 0) return null;
  const intervalMs = BALANCE_CONFIG_V1.time.tollPayoutMergeIntervalSec * MS_PER_SEC;
  const firstSyncAfterEnter =
    city.sync_seq === 0 || city.last_sync_at <= city.session_at || inbox.toll_credited_at === 0;
  const elapsedEnough = serverNow - inbox.toll_credited_at >= intervalMs;
  if (!firstSyncAfterEnter && !elapsedEnough) return null;
  return { amount: inbox.toll_pending, tollUpto: inbox.toll_upto };
}

function toOfflineClaimDraft(
  city: CityDoc,
  claim: OfflineClaimSummary,
  totalTax: number,
  gameDate: number,
): OfflineClaimDraft {
  return {
    id: claim.id,
    city_id: city.id,
    from_time: claim.fromTime,
    to_time: claim.toTime,
    cap_hours: claim.capHours,
    extra_hours: claim.extraHours,
    tax_rate_by_class: city.tax_by_class,
    tax_by_class: claim.taxByClass,
    maintenance: claim.maintenance,
    tolls_shown: claim.tollsShown,
    total_tax: totalTax,
    game_date: gameDate,
  };
}

function computeBankruptcyClock(
  city: CityDoc,
  player: PlayerDoc,
  serverNow: number,
): { isOfflineGap: boolean; elapsedSec: number } {
  // 倒计时从上一次盖章接着走，中间的分片也算盖章，所以这里的时间段和离线段分开判。
  const clockRef = Math.max(city.last_sync_at, city.last_batch_result?.intermediateStampedAt ?? 0);
  const { isOfflineGap } = resolveSyncWindow({
    lastSyncAt: clockRef,
    serverNow,
    isBot: player.kind === 'bot',
    partIndex: 1,
    partCount: 1,
  });
  const elapsedSec = Math.max(0, Math.floor((serverNow - clockRef) / MS_PER_SEC));
  return { isOfflineGap, elapsedSec };
}

function holdProtectedIntermediatePart(
  city: CityDoc,
  redline: number,
  serverNow: number,
  isOfflineGap: boolean,
): BankruptcyTransitionResult {
  const deadline = city.bankrupt_deadline;
  if (city.bankrupt_since === null || deadline === null) {
    return {
      redline,
      inProtection: false,
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
      shouldEndCity: false,
      event: 'none',
    };
  }
  const enteredGrace = isOfflineGap && city.bankrupt_online_left == null && serverNow >= deadline;
  return {
    redline,
    inProtection: true,
    bankruptSince: city.bankrupt_since,
    bankruptDeadline: deadline,
    bankruptOnlineLeftSec: enteredGrace
      ? BALANCE_CONFIG_V1.time.bankruptcyOfflineOnlineBufferSec
      : (city.bankrupt_online_left ?? null),
    shouldEndCity: false,
    event: enteredGrace ? 'entered_online_grace' : 'none',
  };
}

/**
 * 中间分片不新触发也不提前解除破产保护；但已在破产保护期且离线跨过截止时刻时，
 * 先转入 24 分钟在线缓冲，避免写入 intermediateStampedAt 后末片回落红线以下被误判为在线过期。
 */
function holdBankruptcyOnIntermediatePart(
  { city, request, serverNow }: SyncMoneyInput,
  money: number,
  redline: number,
  isOfflineGap: boolean,
): BankruptcyTransitionResult | null {
  if (request.partIndex === request.partCount) return null;
  if (city.bankrupt_since !== null && money <= redline) return null;
  return holdProtectedIntermediatePart(city, redline, serverNow, isOfflineGap);
}

function evaluateCityBankruptcy(input: SyncMoneyInput, money: number): BankruptcyTransitionResult {
  const { city, player, serverNow } = input;
  const { isOfflineGap, elapsedSec } = computeBankruptcyClock(city, player, serverNow);
  const held = holdBankruptcyOnIntermediatePart(
    input,
    money,
    getBankruptcyRedline(city.level),
    isOfflineGap,
  );
  if (held) return held;
  return evaluateBankruptcyTransition({
    level: city.level,
    money,
    nowMs: serverNow,
    elapsedOnlineSec: isOfflineGap ? 0 : elapsedSec,
    isOfflineGap,
    bankruptSince: city.bankrupt_since,
    bankruptDeadline: city.bankrupt_deadline,
    bankruptOnlineLeftSec: city.bankrupt_online_left ?? null,
  });
}

/** 结算一次盖章的资金；增量同步和重建基线都走这里。 */
export function settleSyncMoney(input: SyncMoneyInput): SyncMoneySettlement {
  const { city, player, request, verifiedMoney, serverNow } = input;
  const plannedTollTransfer = planTollTransfer(input);
  const gap = settleOfflineGap({
    lastSyncAt: city.last_sync_at,
    serverNow,
    isBot: player.kind === 'bot',
    partIndex: request.partIndex,
    partCount: request.partCount,
    cityId: city.id,
    level: city.level,
    departureMoney: input.departure.money,
    moneyBeforeMaintenance: verifiedMoney,
    hourlyMaintenanceFloor: input.departure.hourlyMaintenance,
    taxRateByClass: city.tax_by_class,
    verifiedTaxByClass: city.verified_tax_by_class,
    verifiedHoursMilli: city.verified_hours_milli,
    tollsTransferred: plannedTollTransfer?.amount ?? 0,
  });
  return {
    nextMoney: gap?.nextMoney ?? verifiedMoney,
    offlineClaimDraft: gap
      ? toOfflineClaimDraft(city, gap.claim, gap.totalTax, input.gameDate)
      : null,
    plannedTollTransfer,
    bankruptcy: evaluateCityBankruptcy(input, gap?.bankruptcyMoney ?? verifiedMoney),
  };
}

/**
 * 盖章时要登记的存档资金；不用改时返回 undefined。
 *
 * 重建基线从存档资金加上之后的入账算起，而离线维护费不是入账，
 * 所以离线段要在存档资金里也扣掉它，不然重建一次就把维护费退回去了。
 */
export function resolveStampedSaveMoney(params: {
  readonly city: CityDoc;
  readonly request: CitySyncRequest;
  readonly nextMoney: number;
  readonly adjustDelta: number;
  readonly offlineClaimDraft: OfflineClaimDraft | null;
}): number | undefined {
  const { city, request, nextMoney, adjustDelta, offlineClaimDraft } = params;
  if (request.saveHeader) {
    const { saveMoney } = request.saveHeader;
    return offlineClaimDraft
      ? Math.min(saveMoney + adjustDelta - offlineClaimDraft.maintenance, nextMoney)
      : Math.min(saveMoney, nextMoney);
  }
  if (!offlineClaimDraft || city.save_money === null) return undefined;
  return city.save_money - offlineClaimDraft.maintenance;
}

/** 把盖章时记下的离线草案转成响应里的离线记录。 */
export function toResponseOfflineClaim(
  draft: OfflineClaimDraft | null,
): { offlineClaim: OfflineClaimSummary } | Record<string, never> {
  return draft ? { offlineClaim: toOfflineClaimSummary(buildOfflineClaimDoc(draft)) } : {};
}

/**
 * 按盖章时的清单写离线记录、离线税入账和过路费入账，盖章后和中断补做共用。
 *
 * 每一笔都有防重编号，并且核对同步序号没有推进，所以重复执行只入账一次。返回同步序号是否已经推进。
 */
export async function commitOfflineClaimAndToll(params: {
  readonly trade: TradeService;
  readonly cityId: string;
  readonly lastResult: LastBatchResult;
  readonly expectedSyncSeq: number;
  readonly nowMs: number;
}): Promise<{ stale: boolean }> {
  const { trade, cityId, lastResult, expectedSyncSeq, nowMs } = params;
  const cityGuard = { expectedSyncSeq };
  if (lastResult.offlineClaimDraft) {
    const claimRes = await trade.createOfflineClaimWithCredit(
      lastResult.offlineClaimDraft,
      nowMs,
      cityGuard,
    );
    if (claimRes.status === 'stale') return { stale: true };
  }
  if (lastResult.plannedTollTransfer) {
    const tollRes = await trade.transferTollToCredit({
      cityId,
      amount: lastResult.plannedTollTransfer.amount,
      tollUpto: lastResult.plannedTollTransfer.tollUpto,
      gameDate: lastResult.gameDate,
      nowMs,
      cityGuard,
    });
    if (tollRes.status === 'stale') return { stale: true };
  }
  return { stale: false };
}
