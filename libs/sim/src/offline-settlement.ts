/**
 * 结离线段的共用规则：判定离线段、撤掉手机临时记的税和维护费、算离线收益、扣离线维护费。
 *
 * 离线段的钱全由服务端决定。手机没网时记的税和维护费只是临时的，整段撤掉以后改按离线记录结算。
 */

import type { CitySyncRequest, OfflineClaimSummary, TaxByClass } from '@city-link/protocol';
import { getBankruptcyRedline } from './bankruptcy';
import type { TaxRateByClass } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { computeOfflineExtendHours } from './economy';
import { ceilDiv, clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { computeHourlyXpGain } from './level-unlocks';
import type { SatisfactionTierInput } from './level-unlocks';
import type { PolicyTier } from './sync-costs';
import { MS_PER_SEC } from './sync-verify-types';

const MILLI_PER_HOUR = 1_000;
const NO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };

/** 判定一次同步覆盖的时间段所需的输入。 */
export interface SyncWindowInput {
  /** 上次盖章的服务端时刻。 */
  readonly lastSyncAt: number;
  readonly serverNow: number;
  readonly isBot: boolean;
  readonly partIndex: number;
  readonly partCount: number;
}

/** 一次同步覆盖的时间段；毫小时是千分之一游戏小时。 */
export interface SyncWindow {
  readonly isOfflineGap: boolean;
  /** 在线时长，离线段是 0。 */
  readonly onlineHoursMilli: number;
  /** 经验人口项按多长时间算：在线时长，或者离开的时长（最多算到离线收益的上限）。 */
  readonly xpHoursMilli: number;
}

function exceedsOfflineThreshold(
  elapsedMs: number,
  isBot: boolean,
  { time }: BalanceConfig,
): boolean {
  const thresholdSec = isBot ? time.offlineThresholdBotSec : time.offlineThresholdHumanSec;
  return floorDiv(elapsedMs, MS_PER_SEC) > thresholdSec;
}

/** 离开的时长换成毫小时，最多算到离线收益的上限。 */
function computeCappedOfflineHoursMilli(elapsedMs: number, { time }: BalanceConfig): number {
  return Math.min(
    floorDiv(elapsedMs, time.calendar.secPerGameHour),
    time.offlineCapGameHours * MILLI_PER_HOUR,
  );
}

/**
 * 判定一次同步覆盖的时间段；重建基线的同步也用它。
 *
 * 只有最后一片会盖章，中间的分片不推进同步时刻，所以既不算在线时长，也不算离线段。
 */
export function resolveSyncWindow(
  input: SyncWindowInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SyncWindow {
  if (input.partIndex < input.partCount) {
    return { isOfflineGap: false, onlineHoursMilli: 0, xpHoursMilli: 0 };
  }
  const elapsedMs = Math.max(0, input.serverNow - input.lastSyncAt);
  if (exceedsOfflineThreshold(elapsedMs, input.isBot, config)) {
    return {
      isOfflineGap: true,
      onlineHoursMilli: 0,
      xpHoursMilli: computeCappedOfflineHoursMilli(elapsedMs, config),
    };
  }
  const onlineHoursMilli = floorDiv(elapsedMs, config.time.calendar.secPerGameHour);
  return { isOfflineGap: false, onlineHoursMilli, xpHoursMilli: onlineHoursMilli };
}

/** 一批同步上报的收支。 */
export interface ReportedMoney {
  readonly moneyDelta: number;
  readonly taxByClass: TaxByClass;
  readonly expense: number;
}

/** 取出一批同步上报的收支。 */
export function readReportedMoney(
  request: Pick<CitySyncRequest, 'moneyDelta' | 'taxReportedByClass' | 'expenseReported'>,
): ReportedMoney {
  return {
    moneyDelta: request.moneyDelta,
    taxByClass: request.taxReportedByClass,
    expense: request.expenseReported,
  };
}

/**
 * 撤掉离线段里手机临时记的税和维护费，只留下建造这类真正的收支。
 *
 * 能撤的维护费不超过上报的总支出，也不超过按 `hourlyMaintenance` 走完整段时间要付的数；
 * 不满一小时的零头按一小时算，因为整点落在零头里时手机会多扣一次。
 * 撤完的结果还要核对支出下限，所以把建造费报成维护费也不会让建造变便宜。
 */
export function withdrawProvisionalMoney(
  request: Pick<
    CitySyncRequest,
    'moneyDelta' | 'taxReportedByClass' | 'expenseReported' | 'maintenanceReported'
  >,
  period: {
    readonly lastSyncAt: number;
    readonly serverNow: number;
    /** 离开时和这批以后的每小时维护费里高的那个。 */
    readonly hourlyMaintenance: number;
  },
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ReportedMoney {
  const { residential, commercial, industrial, agricultural } = request.taxReportedByClass;
  const elapsedMs = Math.max(0, period.serverNow - period.lastSyncAt);
  const elapsedHours = ceilDiv(elapsedMs, config.time.calendar.secPerGameHour * MS_PER_SEC);
  const maintenance = Math.min(
    request.maintenanceReported ?? 0,
    request.expenseReported,
    period.hourlyMaintenance * elapsedHours,
  );
  return {
    moneyDelta:
      request.moneyDelta - (residential + commercial + industrial + agricultural) + maintenance,
    taxByClass: NO_TAX,
    expense: request.expenseReported - maintenance,
  };
}

/** `calculateOfflineClaim` 的输入参数。 */
export interface CalculateOfflineClaimInput {
  cityId: string;
  fromTime: number;
  toTime: number;
  isBot: boolean;
  taxRateByClass: TaxRateByClass;
  verifiedTaxByClass: TaxByClass;
  verifiedHoursMilli: number;
  /** 离开时每小时维护费下限（整数分/游戏小时，已按离开时预算折算）。 */
  hourlyMaintenanceFloor: number;
  tollsShown?: number;
  config?: BalanceConfig;
}

/** `calculateOfflineClaim` 的计算结果。 */
export interface CalculateOfflineClaimResult {
  claim: OfflineClaimSummary;
  /** 四类离线税合计（对应写入离线 credit 的金额）。 */
  totalTax: number;
  /** 离线净收益（totalTax - maintenance，可为负）。 */
  netAmount: number;
  /** 离开的时长是否超过基础补算上限，还能延长。 */
  canExtend: boolean;
}

function computeOfflineTaxByClass(
  input: CalculateOfflineClaimInput,
  cappedHoursMilli: number,
  config: BalanceConfig,
): TaxByClass {
  const { verifiedTaxByClass, verifiedHoursMilli, taxRateByClass } = input;
  if (verifiedHoursMilli <= 0 || cappedHoursMilli <= 0) {
    return { ...NO_TAX };
  }
  const mults = config.money.taxRateMultipliersBps;
  const calcOne = (verifiedTax: number, tier: PolicyTier): number => {
    const effectiveBps = Math.min(mults[tier], mults.normal);
    const baseAtNormal = mulDivFloor(verifiedTax, cappedHoursMilli, verifiedHoursMilli);
    return mulDivFloor(baseAtNormal, effectiveBps, BPS_SCALE);
  };
  return {
    residential: calcOne(verifiedTaxByClass.residential, taxRateByClass.residential),
    commercial: calcOne(verifiedTaxByClass.commercial, taxRateByClass.commercial),
    industrial: calcOne(verifiedTaxByClass.industrial, taxRateByClass.industrial),
    agricultural: calcOne(verifiedTaxByClass.agricultural, taxRateByClass.agricultural),
  };
}

/**
 * 按 data-model.md 第 10 节规则计算单次离线收益记录，维护费是还没有按红线减免的应扣数。
 *
 * 未超过离线门槛（真人 10 分钟 / 机器人 60 分钟）时返回 null。
 */
export function calculateOfflineClaim(
  input: CalculateOfflineClaimInput,
): CalculateOfflineClaimResult | null {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const elapsedMs = Math.max(0, input.toTime - input.fromTime);
  if (!exceedsOfflineThreshold(elapsedMs, input.isBot, config)) {
    return null;
  }
  const capHours = config.time.offlineCapGameHours;
  const cappedHoursMilli = computeCappedOfflineHoursMilli(elapsedMs, config);
  const taxByClass = computeOfflineTaxByClass(input, cappedHoursMilli, config);
  const totalTax =
    taxByClass.residential +
    taxByClass.commercial +
    taxByClass.industrial +
    taxByClass.agricultural;
  const maintenance = mulDivFloor(input.hourlyMaintenanceFloor, cappedHoursMilli, MILLI_PER_HOUR);
  return {
    claim: {
      id: `${input.cityId}_${String(input.fromTime)}`,
      fromTime: input.fromTime,
      toTime: input.toTime,
      capHours,
      extraHours: 0,
      taxByClass,
      maintenance,
      tollsShown: input.tollsShown ?? 0,
      doubled: false,
      extended: false,
    },
    totalTax,
    netAmount: totalTax - maintenance,
    canExtend: computeOfflineExtendHours(elapsedMs, capHours, config) > 0,
  };
}

/** `settleOfflineGap` 的输入参数。 */
export interface SettleOfflineGapInput extends SyncWindowInput {
  readonly cityId: string;
  readonly level: number;
  /** 离开时的城市资金，用于计算停在红线上的保底基数。 */
  readonly departureMoney: number;
  /** 盖章时扣离线维护费之前的城市资金。 */
  readonly moneyBeforeMaintenance: number;
  /** 离开时每小时维护费。 */
  readonly hourlyMaintenanceFloor: number;
  readonly taxRateByClass: TaxRateByClass;
  readonly verifiedTaxByClass: TaxByClass;
  readonly verifiedHoursMilli: number;
  /** 这次盖章转成入账的过路费。 */
  readonly tollsTransferred: number;
  readonly config?: BalanceConfig;
}

/** `settleOfflineGap` 的计算结果。 */
export interface OfflineGapSettlement {
  /** 要建的离线记录，`maintenance` 是真正扣掉的数。 */
  readonly claim: OfflineClaimSummary;
  /** 离线税合计，盖章后作为一笔入账。 */
  readonly totalTax: number;
  /** 扣掉离线维护费以后的城市资金。 */
  readonly nextMoney: number;
  /** 判破产用的资金：离线税和过路费已经入账，只是手机还没计入，要一起算。 */
  readonly bankruptcyMoney: number;
}

/**
 * 结一次离线段：建离线记录，并从城市资金里扣离线维护费；不是离线段时返回 null。
 *
 * 红线保底按离开时的资金算：加上离线税和过路费后仍会跌破 `min(红线, 离开时资金)` 的少扣维护费；
 * 实扣金额再从盖章前资金扣除，避免本批动工压低余额规避维护费。
 */
export function settleOfflineGap(input: SettleOfflineGapInput): OfflineGapSettlement | null {
  const config = input.config ?? BALANCE_CONFIG_V1;
  if (!resolveSyncWindow(input, config).isOfflineGap) return null;
  const { departureMoney, moneyBeforeMaintenance, tollsTransferred } = input;
  const calc = calculateOfflineClaim({
    ...input,
    fromTime: input.lastSyncAt,
    toTime: input.serverNow,
    tollsShown: tollsTransferred,
  });
  if (!calc) return null;
  const incoming = calc.totalTax + tollsTransferred;
  const floor = Math.min(getBankruptcyRedline(input.level, config), departureMoney);
  const deductedMaintenance = clampInt(
    departureMoney + incoming - floor,
    0,
    calc.claim.maintenance,
  );
  const nextMoney = moneyBeforeMaintenance - deductedMaintenance;
  return {
    claim: { ...calc.claim, maintenance: deductedMaintenance },
    totalTax: calc.totalTax,
    nextMoney,
    bankruptcyMoney: nextMoney + incoming,
  };
}

/** 离开期间的经验人口项：离开时每小时的值乘离开的游戏小时数，最多算到离线收益的上限。 */
export function computeOfflinePopulationXp(
  departure: {
    readonly population: number;
    readonly satisfactionTier: SatisfactionTierInput;
    readonly money: number;
  },
  elapsedGameHours: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const { popXp } = computeHourlyXpGain({ ...departure, eligibleIncomeCents: 0, config });
  return popXp * clampInt(Math.trunc(elapsedGameHours), 0, config.time.offlineCapGameHours);
}
