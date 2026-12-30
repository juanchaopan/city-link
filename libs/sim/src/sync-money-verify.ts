/** 服务端核对税收、经验和平均税收：按已核建筑、本地最大需求与地区结算售出率算上限，超出的截断。 */

import type {
  PendingCredit,
  SyncBuilding,
  SyncFacilityObject,
  TaxByClass,
  TierSaleRateEntry,
} from '@city-link/protocol';
import { formatExportSupplyKey, getBuildingCategorySpec, isMallCategory } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import type { TaxRateByClass } from './codec-sections';
import { SALE_CAP_HISTORY_WINDOW } from './codec-trade';
import { BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { normalizeTransportHubSubtype } from './facility-catalog';
import { clampInt, decayByHalfLife, mulDivCeil, mulDivFloor } from './fixed-math';
import { computeEligibleXpMoney } from './level-unlocks';
import { hasActiveRewardBuilding, isObjectOperational } from './sync-costs';
import type { PolicyTier } from './sync-costs';
import type { ClipCollector, SyncClipReason } from './sync-verify-types';
import type {
  VerifiedPort,
  VerifiedSaleCapHistoryEntry,
  VerifiedSaleCaps,
  VerifiedTotals,
} from './verified-codec';
import { computeBuildingDailySupply, computeMaxLocalDemandByCategory } from './verified-supply';

const MAX_SALE_RATE_MILLI = 1_000;
const SIGHTSEEING_TOWER_ID = 'sightseeing_tower';

function isBuildingTaxable(b: SyncBuilding): boolean {
  return b.status !== 'constructing' && b.status !== 'rebuilding';
}

function sumTuple4(tuple: readonly [number, number, number, number]): number {
  return tuple[0] + tuple[1] + tuple[2] + tuple[3];
}

function getLegacySaleCapMilli(saleCaps: VerifiedSaleCaps, key: string): number {
  if (!Object.hasOwn(saleCaps.ratesMilli, key)) return MAX_SALE_RATE_MILLI;
  const val = saleCaps.ratesMilli[key];
  if (val === undefined) return MAX_SALE_RATE_MILLI;
  return clampInt(val, 0, MAX_SALE_RATE_MILLI);
}

function hasAnyExternalChannel(
  ports: readonly VerifiedPort[] | undefined,
  objects: readonly SyncFacilityObject[] | undefined,
): boolean {
  if (ports === undefined && objects === undefined) return true;
  if ((ports?.length ?? 0) > 0) return true;
  return (
    objects?.some(
      (obj) =>
        obj.kind === 'transport_facility' &&
        isObjectOperational(obj.status) &&
        normalizeTransportHubSubtype(obj.subtype, obj.level) !== undefined,
    ) ?? false
  );
}

function hasExplicitLegacyAgrCaps(saleCaps: VerifiedSaleCaps): boolean {
  const rates = saleCaps.ratesMilli;
  const hasLegacy =
    Object.hasOwn(rates, 'agricultural:1') ||
    Object.hasOwn(rates, 'agricultural:2') ||
    Object.hasOwn(rates, 'agricultural:3');
  if (!hasLegacy) return false;
  return (
    !Object.hasOwn(rates, 'agriculture:1') &&
    !Object.hasOwn(rates, 'agriculture:2') &&
    !Object.hasOwn(rates, 'agriculture:3')
  );
}

interface BuildingTaxContext {
  readonly saleCaps: VerifiedSaleCaps;
  readonly saleCapHistory?: readonly VerifiedSaleCapHistoryEntry[] | undefined;
  readonly hasExternalChannel: boolean;
  readonly localCapMilliByKey: ReadonlyMap<string, number>;
}

function isFreshSaleCapEntry(
  entry: VerifiedSaleCapHistoryEntry,
  latestRegionGameDate: number,
): boolean {
  return (
    latestRegionGameDate <= 0 || latestRegionGameDate - entry.gameDate < SALE_CAP_HISTORY_WINDOW
  );
}

function computeTierEffStarFromRate(
  rate: TierSaleRateEntry,
  star: number,
  isMineral: boolean,
): number {
  const reg = star >= 2 ? clampInt(rate.regionalMilli, 0, MAX_SALE_RATE_MILLI) : 0;
  const nat = star >= 3 ? clampInt(rate.nationalMilli, 0, MAX_SALE_RATE_MILLI - reg) : 0;
  const forRate = star >= 4 ? clampInt(rate.foreignMilli, 0, MAX_SALE_RATE_MILLI - reg - nat) : 0;
  const raw = isMineral
    ? MAX_SALE_RATE_MILLI + reg + nat * 2 + forRate * 3
    : reg * 2 + nat * 3 + forRate * 4;
  return Math.min(star * MAX_SALE_RATE_MILLI, raw);
}

function resolveHistoryMaxStarMilli(
  history: readonly VerifiedSaleCapHistoryEntry[],
  latestRegionGameDate: number,
  catStarKey: string,
  star: number,
  isMineral: boolean,
): number {
  let maxMilli = isMineral ? MAX_SALE_RATE_MILLI : 0;
  for (const entry of history) {
    if (!isFreshSaleCapEntry(entry, latestRegionGameDate)) continue;
    if (!Object.hasOwn(entry.tierSaleRates, catStarKey)) continue;
    const rate = entry.tierSaleRates[catStarKey];
    if (!rate) continue;
    const eff = computeTierEffStarFromRate(rate, star, isMineral);
    if (eff > maxMilli) maxMilli = eff;
  }
  return maxMilli;
}

function resolveLegacyExternalSaleCapMilli(
  saleCaps: VerifiedSaleCaps,
  catStarKey: string,
  legacyClassStarKey: string,
  hasExternalChannel: boolean,
): number {
  if (!hasExternalChannel) {
    return 0;
  }
  if (Object.hasOwn(saleCaps.ratesMilli, catStarKey)) {
    return clampInt(saleCaps.ratesMilli[catStarKey] ?? 0, 0, MAX_SALE_RATE_MILLI);
  }
  if (Object.hasOwn(saleCaps.ratesMilli, legacyClassStarKey)) {
    return clampInt(saleCaps.ratesMilli[legacyClassStarKey] ?? 0, 0, MAX_SALE_RATE_MILLI);
  }
  return saleCaps.latestRegionGameDate > 0 ? 0 : MAX_SALE_RATE_MILLI;
}

function resolveExternalEffStarMilli(
  catStarKey: string,
  legacyKey: string,
  star: number,
  isMineral: boolean,
  ctx: BuildingTaxContext,
): number {
  if (ctx.saleCapHistory && ctx.saleCapHistory.length > 0) {
    return resolveHistoryMaxStarMilli(
      ctx.saleCapHistory,
      ctx.saleCaps.latestRegionGameDate,
      catStarKey,
      star,
      isMineral,
    );
  }
  const extMilli = resolveLegacyExternalSaleCapMilli(
    ctx.saleCaps,
    catStarKey,
    legacyKey,
    ctx.hasExternalChannel,
  );
  return isMineral ? MAX_SALE_RATE_MILLI + (star - 1) * extMilli : star * extMilli;
}

function collectTaxableSupplyByKey(
  buildings: readonly SyncBuilding[],
  hasAgriTechPark: boolean,
  config: BalanceConfig,
): Map<string, number> {
  const supplyByKey = new Map<string, number>();
  for (const b of buildings) {
    if (!isBuildingTaxable(b)) continue;
    const spec = getBuildingCategorySpec(b.category);
    if (!spec?.marketKey) continue;
    const star = spec.marketKey === 'agriculture' ? Math.min(b.stars, 3) : clampInt(b.stars, 1, 4);
    const daily = computeBuildingDailySupply(b, sumTuple4(b.jobsByStars), hasAgriTechPark, config);
    if (daily <= 0) continue;
    const key = formatExportSupplyKey(spec.marketKey, star);
    supplyByKey.set(key, (supplyByKey.get(key) ?? 0) + daily);
  }
  return supplyByKey;
}

function computeLocalCapMilliByKey(
  buildings: readonly SyncBuilding[],
  totals: VerifiedTotals,
  objects: readonly SyncFacilityObject[] | undefined,
  hasAgriTechPark: boolean,
  config: BalanceConfig,
): Map<string, number> {
  const activeObjectCount =
    objects?.reduce((acc, obj) => acc + (isObjectOperational(obj.status) ? 1 : 0), 0) ?? 0;
  const hasTower = objects ? hasActiveRewardBuilding(objects, SIGHTSEEING_TOWER_ID) : false;
  const maxLocalDemand = computeMaxLocalDemandByCategory(
    totals,
    activeObjectCount,
    hasTower,
    config,
  );
  const supplyByKey = collectTaxableSupplyByKey(buildings, hasAgriTechPark, config);
  const caps = new Map<string, number>();
  for (const [key, sup] of supplyByKey.entries()) {
    const colon = key.indexOf(':');
    const cat = (colon > 0 ? key.slice(0, colon) : key) as MarketCommodityKey;
    const demand = maxLocalDemand[cat];
    caps.set(key, Math.min(MAX_SALE_RATE_MILLI, mulDivCeil(demand, MAX_SALE_RATE_MILLI, sup)));
  }
  return caps;
}

function computeCommodityEffStarMilli(
  marketKey: MarketCommodityKey,
  star: number,
  legacyClassKey: 'commercial' | 'industrial' | 'agricultural',
  ctx: BuildingTaxContext,
): number {
  const legacyKey = `${legacyClassKey}:${String(star)}`;
  if (star <= 1) {
    return Object.hasOwn(ctx.saleCaps.ratesMilli, legacyKey)
      ? getLegacySaleCapMilli(ctx.saleCaps, legacyKey)
      : MAX_SALE_RATE_MILLI;
  }
  const catStarKey = formatExportSupplyKey(marketKey, star);
  const isMineral = marketKey === 'mineral';
  const extStarMilli = resolveExternalEffStarMilli(catStarKey, legacyKey, star, isMineral, ctx);
  if (isMineral) {
    return extStarMilli;
  }
  const localMilli = ctx.localCapMilliByKey.get(catStarKey) ?? 0;
  const localPlusExtMilli =
    localMilli + mulDivCeil(MAX_SALE_RATE_MILLI - localMilli, extStarMilli, MAX_SALE_RATE_MILLI);
  return Math.max(extStarMilli, localPlusExtMilli);
}

function computeJobClassDailyTaxFromTotals(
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
    const rateMilli = getLegacySaleCapMilli(saleCaps, `${classKey}:${String(star)}`);
    const rawDaily = jobs * star * basePerJobStarPerDay;
    daily += mulDivCeil(rawDaily, rateMilli, MAX_SALE_RATE_MILLI);
  }
  return daily;
}

function computeBuildingJobTax(
  b: SyncBuilding,
  basePerJobStarPerDay: number,
  classKey: 'commercial' | 'industrial',
  ctx: BuildingTaxContext,
): number {
  const workers = sumTuple4(b.jobsByStars);
  if (workers <= 0) return 0;
  const star = clampInt(b.stars, 1, 4);
  if (classKey === 'commercial' && isMallCategory(b.category)) {
    return workers * star * basePerJobStarPerDay;
  }
  const spec = getBuildingCategorySpec(b.category);
  if (!spec?.marketKey) {
    return computeJobClassDailyTaxFromTotals(
      b.jobsByStars,
      basePerJobStarPerDay,
      classKey,
      ctx.saleCaps,
    );
  }
  const effStarMilli = computeCommodityEffStarMilli(spec.marketKey, star, classKey, ctx);
  return mulDivCeil(workers * basePerJobStarPerDay, effStarMilli, MAX_SALE_RATE_MILLI);
}

function computeClassDailyTaxWithBuildings(
  buildings: readonly SyncBuilding[] | undefined,
  jobsByStars: readonly [number, number, number, number],
  basePerJobStarPerDay: number,
  classKey: 'commercial' | 'industrial',
  ctx: BuildingTaxContext,
): number {
  if (!buildings) {
    return computeJobClassDailyTaxFromTotals(
      jobsByStars,
      basePerJobStarPerDay,
      classKey,
      ctx.saleCaps,
    );
  }
  let matchedCount = 0;
  let daily = 0;
  for (const b of buildings) {
    if (b.type !== classKey || !isBuildingTaxable(b)) continue;
    matchedCount += 1;
    daily += computeBuildingJobTax(b, basePerJobStarPerDay, classKey, ctx);
  }
  if (matchedCount === 0 && sumTuple4(jobsByStars) > 0) {
    return computeJobClassDailyTaxFromTotals(
      jobsByStars,
      basePerJobStarPerDay,
      classKey,
      ctx.saleCaps,
    );
  }
  return daily;
}

function computeAgrDailyNormalTaxFromTotals(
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
    const rate = getLegacySaleCapMilli(saleCaps, `agricultural:${String(star)}`);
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

function sumAgrBuildingsDailyTax(
  buildings: readonly SyncBuilding[],
  agrMaxStar: number,
  hasAgriTechPark: boolean,
  ctx: BuildingTaxContext & {
    config: BalanceConfig;
  },
): { matchedCount: number; daily: number } {
  let matchedCount = 0;
  let daily = 0;
  for (const b of buildings) {
    if (b.type !== 'agricultural' || !isBuildingTaxable(b)) continue;
    matchedCount += 1;
    const star = clampInt(Math.min(b.stars, agrMaxStar), 1, 3);
    const dailySupply = computeBuildingDailySupply(b, 0, hasAgriTechPark, ctx.config);
    if (dailySupply <= 0) continue;
    const effStarMilli = computeCommodityEffStarMilli('agriculture', star, 'agricultural', ctx);
    daily += mulDivCeil(
      dailySupply * ctx.config.money.agrBaseTaxPerUnitStarPerDay,
      effStarMilli,
      MAX_SALE_RATE_MILLI,
    );
  }
  return { matchedCount, daily };
}

function computeAgrDailyNormalTax(params: {
  buildings?: readonly SyncBuilding[] | undefined;
  agriculturalTiles: number;
  levelIdx: number;
  hasAgriTechPark: boolean;
  saleCaps: VerifiedSaleCaps;
  saleCapHistory?: readonly VerifiedSaleCapHistoryEntry[] | undefined;
  hasExternalChannel: boolean;
  localCapMilliByKey: ReadonlyMap<string, number>;
  config: BalanceConfig;
}): number {
  const { buildings, agriculturalTiles, levelIdx, hasAgriTechPark, saleCaps, config } = params;
  if (!buildings || hasExplicitLegacyAgrCaps(saleCaps)) {
    return computeAgrDailyNormalTaxFromTotals(
      agriculturalTiles,
      levelIdx,
      hasAgriTechPark,
      saleCaps,
      config,
    );
  }
  const agrStarCaps = hasAgriTechPark
    ? config.experience.agrStarCapsWithTechPark
    : config.experience.agrStarCaps;
  const agrMaxStar = agrStarCaps[levelIdx] ?? 1;
  const { matchedCount, daily } = sumAgrBuildingsDailyTax(
    buildings,
    agrMaxStar,
    hasAgriTechPark,
    params,
  );
  if (matchedCount === 0 && agriculturalTiles > 0) {
    return computeAgrDailyNormalTaxFromTotals(
      agriculturalTiles,
      levelIdx,
      hasAgriTechPark,
      saleCaps,
      config,
    );
  }
  return daily;
}

/** `computeMaxTaxByClass` 的输入参数。 */
export interface MaxTaxByClassParams {
  totals: VerifiedTotals;
  buildings?: readonly SyncBuilding[];
  objects?: readonly SyncFacilityObject[];
  ports?: readonly VerifiedPort[];
  saleCaps: VerifiedSaleCaps;
  saleCapHistory?: readonly VerifiedSaleCapHistoryEntry[] | undefined;
  taxByClass: TaxRateByClass;
  levelIdx: number;
  hasAgriTechPark: boolean;
  onlineHoursMilli: number;
  config: BalanceConfig;
}

/** 在线时长内四类税收各自的上限。 */
export function computeMaxTaxByClass(params: MaxTaxByClassParams): TaxByClass {
  if (params.onlineHoursMilli === 0) {
    return { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  }
  const { totals, buildings, objects, ports, saleCaps, saleCapHistory, taxByClass, config } =
    params;
  const hasExternalChannel = hasAnyExternalChannel(ports, objects);
  const localCapMilliByKey = buildings
    ? computeLocalCapMilliByKey(buildings, totals, objects, params.hasAgriTechPark, config)
    : new Map<string, number>();
  const buildingCtx: BuildingTaxContext = {
    saleCaps,
    saleCapHistory,
    hasExternalChannel,
    localCapMilliByKey,
  };
  const resMaxStar = config.experience.resComStarCaps[params.levelIdx] ?? 1;
  const daily = {
    residential: totals.totalPopulation * resMaxStar * config.money.resBaseTaxPerPersonStarPerDay,
    commercial: computeClassDailyTaxWithBuildings(
      buildings,
      totals.commercialJobsByStars,
      config.money.comBaseTaxPerJobStarPerDay,
      'commercial',
      buildingCtx,
    ),
    industrial: computeClassDailyTaxWithBuildings(
      buildings,
      totals.industrialJobsByStars,
      config.money.indBaseTaxPerJobStarPerDay,
      'industrial',
      buildingCtx,
    ),
    agricultural: computeAgrDailyNormalTax({
      ...params,
      agriculturalTiles: totals.agriculturalTiles,
      hasExternalChannel,
      localCapMilliByKey,
    }),
  };
  const dayHoursMilli = config.time.calendar.gameHoursPerDay * 1_000;
  const scale = (dailyNormal: number, tier: PolicyTier): number =>
    mulDivCeil(
      mulDivCeil(dailyNormal, config.money.taxRateMultipliersBps[tier], BPS_SCALE),
      params.onlineHoursMilli,
      dayHoursMilli,
    );
  return {
    residential: scale(daily.residential, taxByClass.residential),
    commercial: scale(daily.commercial, taxByClass.commercial),
    industrial: scale(daily.industrial, taxByClass.industrial),
    agricultural: scale(daily.agricultural, taxByClass.agricultural),
  };
}

/** 把上报的四类税收截到各自的上限。 */
export function capReportedTax(
  reported: TaxByClass,
  maxTax: TaxByClass,
  clips: Pick<ClipCollector, 'add'>,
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
  clips: Pick<ClipCollector, 'add'>,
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
