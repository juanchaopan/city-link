/** 服务端核对税收、经验和平均税收：按已核总量算上限，超出的截断。 */

import type { PendingCredit, TaxByClass } from '@city-link/protocol';
import type { TaxRateByClass } from './codec-sections';
import { BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, decayByHalfLife, mulDivCeil, mulDivFloor } from './fixed-math';
import { computeEligibleXpMoney } from './level-unlocks';
import type { PolicyTier } from './sync-costs';
import type { ClipCollector, SyncClipReason } from './sync-verify-types';
import type { VerifiedSaleCaps, VerifiedTotals } from './verified-codec';

const MAX_SALE_RATE_MILLI = 1_000;

function getSaleCapMilli(saleCaps: VerifiedSaleCaps, key: string): number {
  if (!Object.hasOwn(saleCaps.ratesMilli, key)) return MAX_SALE_RATE_MILLI;
  const val = saleCaps.ratesMilli[key];
  if (val === undefined) return MAX_SALE_RATE_MILLI;
  return clampInt(val, 0, MAX_SALE_RATE_MILLI);
}

function computeJobClassDailyTax(
  jobsByStars: readonly [number, number, number, number],
  basePerJobStarPerDay: number,
  classKey: 'commercial' | 'industrial',
  saleCaps: VerifiedSaleCaps,
): number {
  let daily = 0;
  for (let s = 0; s < 4; s++) {
    const jobs = jobsByStars[s] ?? 0;
    if (jobs === 0) continue;
    const star = s + 1;
    const rateMilli = getSaleCapMilli(saleCaps, `${classKey}:${String(star)}`);
    const rawDaily = jobs * star * basePerJobStarPerDay;
    daily += mulDivCeil(rawDaily, rateMilli, MAX_SALE_RATE_MILLI);
  }
  return daily;
}

function computeAgrDailyNormalTax(
  agriculturalTiles: number,
  levelIdx: number,
  hasAgriTechPark: boolean,
  saleCaps: VerifiedSaleCaps,
  config: BalanceConfig,
): number {
  const agrStarCaps = hasAgriTechPark
    ? config.experience.agrStarCapsWithTechPark
    : config.experience.agrStarCaps;
  const agrMaxStar = agrStarCaps[levelIdx] ?? 1;
  const agrOutputBase =
    agriculturalTiles * config.growth.lowDensityBasePerTile.agricultureOutputPerDay;
  const agrOutput = hasAgriTechPark
    ? mulDivCeil(
        agrOutputBase,
        config.growth.lowDensityBasePerTile.agricultureTechParkOutputMultiplierBps,
        BPS_SCALE,
      )
    : agrOutputBase;
  let agrRateMilli = 0;
  for (let star = 1; star <= agrMaxStar; star++) {
    const rate = getSaleCapMilli(saleCaps, `agricultural:${String(star)}`);
    if (rate > agrRateMilli) {
      agrRateMilli = rate;
    }
  }
  return mulDivCeil(
    agrOutput * agrMaxStar * config.money.agrBaseTaxPerUnitStarPerDay,
    agrRateMilli,
    MAX_SALE_RATE_MILLI,
  );
}

/** 在线时长内四类税收各自的上限。 */
export function computeMaxTaxByClass(params: {
  totals: VerifiedTotals;
  saleCaps: VerifiedSaleCaps;
  taxByClass: TaxRateByClass;
  levelIdx: number;
  hasAgriTechPark: boolean;
  onlineHoursMilli: number;
  config: BalanceConfig;
}): TaxByClass {
  if (params.onlineHoursMilli === 0) {
    return { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  }
  const { totals, saleCaps, taxByClass, levelIdx, hasAgriTechPark, onlineHoursMilli, config } =
    params;
  const resMaxStar = config.experience.resComStarCaps[levelIdx] ?? 1;
  const resDailyNormal =
    totals.totalPopulation * resMaxStar * config.money.resBaseTaxPerPersonStarPerDay;
  const comDailyNormal = computeJobClassDailyTax(
    totals.commercialJobsByStars,
    config.money.comBaseTaxPerJobStarPerDay,
    'commercial',
    saleCaps,
  );
  const indDailyNormal = computeJobClassDailyTax(
    totals.industrialJobsByStars,
    config.money.indBaseTaxPerJobStarPerDay,
    'industrial',
    saleCaps,
  );
  const agrDailyNormal = computeAgrDailyNormalTax(
    totals.agriculturalTiles,
    levelIdx,
    hasAgriTechPark,
    saleCaps,
    config,
  );

  const dayHoursMilli = config.time.calendar.gameHoursPerDay * 1_000;
  const scaleDaily = (dailyNormal: number, tier: PolicyTier): number => {
    const withRate = mulDivCeil(dailyNormal, config.money.taxRateMultipliersBps[tier], BPS_SCALE);
    return mulDivCeil(withRate, onlineHoursMilli, dayHoursMilli);
  };

  return {
    residential: scaleDaily(resDailyNormal, taxByClass.residential),
    commercial: scaleDaily(comDailyNormal, taxByClass.commercial),
    industrial: scaleDaily(indDailyNormal, taxByClass.industrial),
    agricultural: scaleDaily(agrDailyNormal, taxByClass.agricultural),
  };
}

/** 把上报的四类税收截到各自的上限。 */
export function capReportedTax(
  reported: TaxByClass,
  maxTax: TaxByClass,
  clips: ClipCollector,
): { capped: TaxByClass; cappedTotal: number; clippedTax: number } {
  const capOne = (rep: number, maxVal: number, reason: SyncClipReason): number => {
    if (rep > maxVal) {
      clips.add(reason);
      return maxVal;
    }
    return rep;
  };
  const residential = capOne(reported.residential, maxTax.residential, 'TAX_CAPPED_RESIDENTIAL');
  const commercial = capOne(reported.commercial, maxTax.commercial, 'TAX_CAPPED_COMMERCIAL');
  const industrial = capOne(reported.industrial, maxTax.industrial, 'TAX_CAPPED_INDUSTRIAL');
  const agricultural = capOne(
    reported.agricultural,
    maxTax.agricultural,
    'TAX_CAPPED_AGRICULTURAL',
  );
  const cappedTotal = residential + commercial + industrial + agricultural;
  const reportedTotal =
    reported.residential + reported.commercial + reported.industrial + reported.agricultural;
  return {
    capped: { residential, commercial, industrial, agricultural },
    cappedTotal,
    clippedTax: Math.max(0, reportedTotal - cappedTotal),
  };
}

function computeXpEligibleCreditMoney(
  credits: readonly PendingCredit[],
  levelIdx: number,
  config: BalanceConfig,
): number {
  const level = levelIdx + 1;
  let eligible = 0;
  for (const credit of credits) {
    eligible += computeEligibleXpMoney(credit.source, credit.amount, level, config);
  }
  return eligible;
}

/** 把上报的经验增量夹进按人口和收入算出的上下限（起止资金均为负时人口项上限归零）。 */
export function verifyXpDelta(
  params: {
    reportedXpDelta: number;
    totalPopulation: number;
    cityMoney: number;
    /** 本批核对后的结束资金；省略时按 `cityMoney` 处理。 */
    nextMoney?: number;
    onlineHoursMilli: number;
    cappedTotalTax: number;
    newlyAppliedCredits: readonly PendingCredit[];
    levelIdx: number;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): { minXpDelta: number; maxXpDelta: number; verifiedXpDelta: number; clippedXp: number } {
  const { config, onlineHoursMilli } = params;
  const endMoney = params.nextMoney ?? params.cityMoney;
  const popScale = integerSqrt(params.totalPopulation);
  const satMult = config.experience.satisfactionXpMultipliersBps;
  const allNegative = params.cityMoney < 0 && endMoney < 0;
  const allNonNegative = params.cityMoney >= 0 && endMoney >= 0;
  const maxPopXp = allNegative
    ? 0
    : mulDivCeil(popScale * satMult.veryGood, onlineHoursMilli, BPS_SCALE * 1_000);
  const minPopXp = allNonNegative
    ? mulDivFloor(popScale * satMult.veryPoor, onlineHoursMilli, BPS_SCALE * 1_000)
    : 0;

  const xpEligibleCredits = computeXpEligibleCreditMoney(
    params.newlyAppliedCredits,
    params.levelIdx,
    config,
  );
  const incomeDenom = BPS_SCALE * CURRENCY_SUBUNIT_PER_YUAN;
  const maxIncomeXp = mulDivCeil(
    params.cappedTotalTax + xpEligibleCredits,
    config.experience.incomeXpRatePerYuanBps,
    incomeDenom,
  );
  const maxXpDelta = maxPopXp + maxIncomeXp;
  const minXpDelta = Math.max(0, Math.min(maxXpDelta, minPopXp));

  let verifiedXpDelta = params.reportedXpDelta;
  if (verifiedXpDelta > maxXpDelta) {
    verifiedXpDelta = maxXpDelta;
    clips.add('XP_DELTA_CAPPED');
  } else if (verifiedXpDelta < minXpDelta) {
    verifiedXpDelta = minXpDelta;
    clips.add('XP_DELTA_FLOORED');
  }
  return {
    minXpDelta,
    maxXpDelta,
    verifiedXpDelta,
    clippedXp: Math.abs(params.reportedXpDelta - verifiedXpDelta),
  };
}

function normalizeWindowTaxToBase(
  amount: number,
  mults: BalanceConfig['money']['taxRateMultipliersBps'],
  tier: PolicyTier,
  prevTier?: PolicyTier,
): number {
  const windowMaxBps = prevTier ? Math.max(mults[prevTier], mults[tier]) : mults[tier];
  return mulDivFloor(amount, BPS_SCALE, windowMaxBps);
}

/** 按半衰期更新四类税收的滑动平均，用于离线收益。 */
export function updateTaxEma(params: {
  prevTaxByClass: TaxByClass;
  prevHoursMilli: number;
  cappedTaxByClass: TaxByClass;
  taxByClass: TaxRateByClass;
  /** 同步窗口起始时的四类税率档位；每类反归一化取起止窗口最高档位倍率，防止降税窗口放大正常税基。 */
  prevTaxRateByClass?: TaxRateByClass;
  onlineHoursMilli: number;
  config: BalanceConfig;
}): { nextVerifiedTaxByClass: TaxByClass; nextVerifiedHoursMilli: number } {
  const {
    prevTaxByClass,
    prevHoursMilli,
    cappedTaxByClass,
    taxByClass,
    prevTaxRateByClass,
    onlineHoursMilli,
    config,
  } = params;
  if (onlineHoursMilli === 0) {
    return {
      nextVerifiedTaxByClass: { ...prevTaxByClass },
      nextVerifiedHoursMilli: prevHoursMilli,
    };
  }
  const halfLife = config.money.taxEmaHalfLifeGameHours;
  const mults = config.money.taxRateMultipliersBps;
  const updateOne = (key: keyof TaxByClass): number =>
    decayByHalfLife(prevTaxByClass[key], onlineHoursMilli, halfLife) +
    normalizeWindowTaxToBase(
      cappedTaxByClass[key],
      mults,
      taxByClass[key],
      prevTaxRateByClass?.[key],
    );

  return {
    nextVerifiedTaxByClass: {
      residential: updateOne('residential'),
      commercial: updateOne('commercial'),
      industrial: updateOne('industrial'),
      agricultural: updateOne('agricultural'),
    },
    nextVerifiedHoursMilli:
      decayByHalfLife(prevHoursMilli, onlineHoursMilli, halfLife) + onlineHoursMilli,
  };
}
