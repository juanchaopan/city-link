/**
 * 同步增量校验、资金守恒截断与重建基线引擎。
 *
 * 严格遵循纯整数与定点运算，无 Math.random / Date / Math.pow / Math.exp / Math.log，
 * 客户端预测与服务端校验调用完全相同的逻辑。
 */

import type {
  BaselineRebuild,
  CitySyncRequest,
  Climate,
  PendingCredit,
  SyncChanges,
  SyncTransitLine,
  TaxByClass,
} from '@city-link/protocol';
import type { ClearedForestRun, TaxRateByClass } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { areTaxRatesUniform, normalizeTaxRateByClass } from './economy';
import { clampInt, mulDivFloor } from './fixed-math';
import {
  readReportedMoney,
  resolveSyncWindow,
  withdrawProvisionalMoney,
} from './offline-settlement';
import type { ReportedMoney, SyncWindow } from './offline-settlement';
import type { CitySaveData } from './save-codec';
import { hasActiveAgriTechPark, hasActiveRewardBuilding } from './sync-costs';
import type { BudgetByService } from './sync-costs';
import { applyAllEntityChanges } from './sync-entity-apply';
import type { EntityChangesResult } from './sync-entity-apply';
import {
  capReportedTax,
  computeMaxTaxByClass,
  updateTaxEma,
  verifyXpDelta,
} from './sync-money-verify';
import { ClipCollector } from './sync-verify-types';
import type { SyncAuditClip } from './sync-verify-types';
import { countWaivedZoneForestTiles, settleWaivedZoneForest } from './sync-zone-forest-waiver';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState } from './verified-codec';
import type {
  VerifiedCityState,
  VerifiedPort,
  VerifiedSaleCapHistoryEntry,
  VerifiedSaleCaps,
} from './verified-codec';

export { decayByHalfLife } from './fixed-math';
export type { TaxRateByClass } from './codec-sections';
export type { BudgetByService, PolicyTier } from './sync-costs';
export type { SyncAuditClip, SyncClipReason } from './sync-verify-types';

/** 服务端传入的当前城市元数据（来自 city 文档）。 */
export interface CityMetaForVerify {
  level: number;
  xp: number;
  money: number;
  creditsApplied: number;
  lastSyncAt: number;
  taxByClass: TaxRateByClass;
  budgetByService: BudgetByService;
  verifiedTaxByClass: TaxByClass;
  /** 在线累计游戏小时数 × 1000（毫小时，整数）。 */
  verifiedHoursMilli: number;
  isBot: boolean;
}

/** 离开那一刻的城市状况，离线段的维护费和经验上限按它算。 */
interface SyncDeparture {
  readonly hourlyMaintenance: number;
  readonly population: number;
  readonly money: number;
}

/** `verifySyncBatch` 的输入参数。 */
export interface VerifySyncBatchInput {
  verifiedState: VerifiedCityState;
  cityMeta: CityMetaForVerify;
  request: CitySyncRequest;
  serverNow: number;
  newlyAppliedCredits: readonly PendingCredit[];
  /**
   * 离开那一刻的城市状况。前面的分片已经改过 `verifiedState` 和资金时必须传入；
   * 省略时这一片就是离开后的第一片，取它核对之前的数。
   */
  departure?: SyncDeparture;
  /** 服务端已执行广告记录的工程加速秒数映射（constructionId -> speedupSec）。 */
  adSpeedupsByConstructionId?: Readonly<Record<number, number>>;
  /** 服务端在 border_pair.cancelled_construction 中确认取消的工程 ID 集合（仅此集合享受服务端取消全额退款）。 */
  serverCancelledConstructionIds?: ReadonlySet<number>;
  /** 城市地形只读视图；传入时执行坡地/桥梁/跨线桥/设施地形与几何校验及权威造价重算。 */
  terrain?: SimTerrainView;
  /** 城市所属地区气候；传入时校验奖励建筑的气候互斥规则。 */
  cityClimate?: Climate;
  /** 合法边界铁路接口对应的地图边界格索引集合（允许对应铁路段正交接入边界）。 */
  allowedBorderRailTiles?: ReadonlySet<number>;
  /** 允许独立放置边界货运站的邻居铁路线头边界格索引集合。 */
  allowedBorderStationTiles?: ReadonlySet<number>;
  config?: BalanceConfig;
}

/** `verifySyncBatch` 的输出结果。 */
export interface VerifySyncBatchResult {
  nextVerifiedState: VerifiedCityState;
  isOfflineGap: boolean;
  onlineHoursMilli: number;
  maxTaxByClass: TaxByClass;
  cappedTaxByClass: TaxByClass;
  cappedTotalTax: number;
  minExpense: number;
  expectedMaxMoneyDelta: number;
  /** 本批新核销的服务端入账总额（整数分，单独累加到服务端城市资金，不计入本地 moneyDelta 上限）。 */
  newlyAppliedCreditsTotal: number;
  /**
   * 手机要补记的资金更正，保证 request.moneyDelta + adjustDelta <= expectedMaxMoneyDelta。
   * 在线时只会因截断为负；离线段撤掉临时的税和维护费，维护费比税多时为正。
   */
  adjustDelta: number;
  /**
   * 核对后的城市资金（= cityMeta.money + newlyAppliedCreditsTotal + request.moneyDelta + adjustDelta）。
   * 离线维护费由 `settleOfflineGap` 从这个数里扣。
   */
  nextMoney: number;
  minXpDelta: number;
  maxXpDelta: number;
  verifiedXpDelta: number;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  /** 经市政厅分税门控核准后的本批生效四类税率档位。 */
  effectiveTaxByClass: TaxRateByClass;
  audit: SyncAuditClip;
}

/** `verifyBaselineRebuild` 的输入参数。 */
export interface VerifyBaselineRebuildInput {
  rebuild: BaselineRebuild;
  expectedSaveHash: string;
  saveMoney: number;
  cityMeta: Pick<CityMetaForVerify, 'level' | 'budgetByService'>;
  unappliedCredits: readonly PendingCredit[];
  /** 客户端已计入的入账进度上限（由服务端夹紧到 inbox.credit_seq）；传入时仅核销此上限内的入账并将 creditsApplied 精确对齐到此值。 */
  targetCreditsApplied?: number;
  nextSyncSeq: number;
  serverNow: number;
  existingPorts?: readonly VerifiedPort[];
  existingSaleCaps?: VerifiedSaleCaps;
  existingSaleCapHistory?: readonly VerifiedSaleCapHistoryEntry[];
  existingClearedForestRuns?: readonly ClearedForestRun[];
  existingPaidForestCredit?: number;
  /** 服务端已执行广告记录的工程加速秒数映射（constructionId -> speedupSec）。 */
  adSpeedups?: Readonly<Record<number, number>>;
  /** 城市地形只读视图；传入时执行道路与设施地形合法性核验。 */
  terrain?: SimTerrainView;
  /** 城市所属地区气候；传入时校验奖励建筑的气候互斥规则。 */
  cityClimate?: Climate;
  /** 合法边界铁路接口对应的地图边界格索引集合。 */
  allowedBorderRailTiles?: ReadonlySet<number>;
  /** 允许独立放置边界货运站的邻居铁路线头边界格索引集合。 */
  allowedBorderStationTiles?: ReadonlySet<number>;
  config?: BalanceConfig;
}

/** `verifyBaselineRebuild` 成功或拒绝的判别联合结果。 */
export type VerifyBaselineRebuildResult =
  | {
      ok: true;
      verifiedState: VerifiedCityState;
      baselineMoney: number;
      unappliedCreditsTotal: number;
      expectedMoneyAfterCredits: number;
      creditsApplied: number;
      audit: SyncAuditClip;
    }
  | {
      ok: false;
      errorCode: 'SAVE_HASH_MISMATCH';
      reason: string;
    };

function sumCreditsAmount(credits: readonly PendingCredit[]): number {
  let total = 0;
  for (const credit of credits) {
    total += credit.amount;
  }
  return total;
}

/** 核对一批收支时各步骤共用的条件。 */
interface BatchVerdictContext {
  readonly levelIdx: number;
  readonly window: SyncWindow;
  readonly departure: SyncDeparture;
  readonly effectiveTaxByClass: TaxRateByClass;
  readonly config: BalanceConfig;
}

/** 一批改动的支出下限、资金变化上限和要纠正的差额。 */
interface MoneyVerdict {
  readonly minExpense: number;
  readonly expectedMaxMoneyDelta: number;
  readonly newlyAppliedCreditsTotal: number;
  readonly adjustDelta: number;
  /** 超过资金变化上限、被截掉的金额。 */
  readonly clippedMoney: number;
  /** 新划分区里由换环岛的额度抵掉清林费的格数。 */
  readonly waivedZoneForestTiles: number;
}

/** 要核对的收支：在线按上报的核对，离线段先撤掉手机临时记的税和维护费。 */
function resolveMoneyToVerify(
  { cityMeta, request, serverNow }: VerifySyncBatchInput,
  { nextVerifiedState }: EntityChangesResult,
  { window, departure, config }: BatchVerdictContext,
): ReportedMoney {
  if (!window.isOfflineGap) return readReportedMoney(request);
  const hourlyMaintenance = Math.max(
    departure.hourlyMaintenance,
    nextVerifiedState.totals.hourlyMaintenanceFloor,
  );
  return withdrawProvisionalMoney(
    request,
    { lastSyncAt: cityMeta.lastSyncAt, serverNow, hourlyMaintenance },
    config,
  );
}

function evaluateMoneyAndExpense(
  { verifiedState, request, newlyAppliedCredits }: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  reported: ReportedMoney,
  ctx: BatchVerdictContext & { readonly cappedTotalTax: number },
  clips: ClipCollector,
): MoneyVerdict {
  const { cappedTotalTax, window, config } = ctx;
  const hourlyMaint = Math.min(
    verifiedState.totals.hourlyMaintenanceFloor,
    entityRes.nextVerifiedState.totals.hourlyMaintenanceFloor,
  );
  const onlineMaintFloor = mulDivFloor(hourlyMaint, window.onlineHoursMilli, 1_000);
  const fullExpense = onlineMaintFloor + entityRes.buildCostFloor - entityRes.validCancelRefund;
  const waivedZoneForestTiles = countWaivedZoneForestTiles(
    Math.max(fullExpense - reported.expense, reported.moneyDelta - (cappedTotalTax - fullExpense)),
    entityRes.waivableZoneForestTiles,
    config,
  );
  const minExpense = fullExpense - waivedZoneForestTiles * config.money.clearForestPerTile;
  if (reported.expense < Math.max(0, minExpense)) {
    clips.add('EXPENSE_UNDERREPORTED');
  }
  const expectedMaxMoneyDelta = cappedTotalTax - minExpense;
  const acceptedMoneyDelta = Math.min(reported.moneyDelta, expectedMaxMoneyDelta);
  if (acceptedMoneyDelta < reported.moneyDelta) {
    clips.add('MONEY_DELTA_CAPPED');
  }
  return {
    minExpense,
    expectedMaxMoneyDelta,
    newlyAppliedCreditsTotal: sumCreditsAmount(newlyAppliedCredits),
    adjustDelta: acceptedMoneyDelta - request.moneyDelta,
    clippedMoney: reported.moneyDelta - acceptedMoneyDelta,
    waivedZoneForestTiles,
  };
}

function resolveEffectiveTaxByClass(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  clips: ClipCollector,
): TaxRateByClass {
  const { request, cityMeta } = input;
  if (request.partIndex < request.partCount) {
    return { ...cityMeta.taxByClass };
  }
  const canSplitNow = hasActiveRewardBuilding(entityRes.nextVerifiedState.objects, 'city_hall');
  const reported = request.taxByClass;
  if (reported === undefined) {
    if (!canSplitNow && !areTaxRatesUniform(cityMeta.taxByClass)) {
      return normalizeTaxRateByClass(cityMeta.taxByClass, false);
    }
    return { ...cityMeta.taxByClass };
  }
  if (!canSplitNow && !areTaxRatesUniform(reported)) {
    const hadCityHallBefore = hasActiveRewardBuilding(input.verifiedState.objects, 'city_hall');
    if (!hadCityHallBefore) {
      clips.add('TAX_SPLIT_LOCKED');
    }
    return normalizeTaxRateByClass(reported, false);
  }
  return { ...reported };
}

function resolveDeparture({
  departure,
  verifiedState: { totals },
  cityMeta,
}: VerifySyncBatchInput): SyncDeparture {
  return (
    departure ?? {
      hourlyMaintenance: totals.hourlyMaintenanceFloor,
      population: totals.totalPopulation,
      money: cityMeta.money,
    }
  );
}

function buildVerdictContext(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  levelIdx: number,
  config: BalanceConfig,
  clips: ClipCollector,
): BatchVerdictContext {
  const { cityMeta, request, serverNow } = input;
  return {
    levelIdx,
    window: resolveSyncWindow(
      {
        lastSyncAt: cityMeta.lastSyncAt,
        serverNow,
        isBot: cityMeta.isBot,
        partIndex: request.partIndex,
        partCount: request.partCount,
      },
      config,
    ),
    departure: resolveDeparture(input),
    effectiveTaxByClass: resolveEffectiveTaxByClass(input, entityRes, clips),
    config,
  };
}

function computeWindowMaxTaxByClass(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  { levelIdx, window, effectiveTaxByClass, config }: BatchVerdictContext,
): TaxByClass {
  const { onlineHoursMilli } = window;
  const prevMaxTax = computeMaxTaxByClass({
    totals: input.verifiedState.totals,
    buildings: input.verifiedState.buildings,
    objects: input.verifiedState.objects,
    ports: input.verifiedState.ports,
    saleCaps: input.verifiedState.saleCaps,
    saleCapHistory: input.verifiedState.saleCapHistory,
    taxByClass: input.cityMeta.taxByClass,
    levelIdx,
    hasAgriTechPark: hasActiveAgriTechPark(input.verifiedState.objects),
    onlineHoursMilli,
    config,
  });
  const nextMaxTax = computeMaxTaxByClass({
    totals: entityRes.nextVerifiedState.totals,
    buildings: entityRes.nextVerifiedState.buildings,
    objects: entityRes.nextVerifiedState.objects,
    ports: entityRes.nextVerifiedState.ports,
    saleCaps: entityRes.nextVerifiedState.saleCaps,
    saleCapHistory: entityRes.nextVerifiedState.saleCapHistory,
    taxByClass: effectiveTaxByClass,
    levelIdx,
    hasAgriTechPark: entityRes.hasAgriTechPark,
    onlineHoursMilli,
    config,
  });
  return {
    residential: Math.max(prevMaxTax.residential, nextMaxTax.residential),
    commercial: Math.max(prevMaxTax.commercial, nextMaxTax.commercial),
    industrial: Math.max(prevMaxTax.industrial, nextMaxTax.industrial),
    agricultural: Math.max(prevMaxTax.agricultural, nextMaxTax.agricultural),
  };
}

/** 税收和资金的核对结果。 */
interface TaxAndMoneyVerdict extends MoneyVerdict {
  readonly maxTaxByClass: TaxByClass;
  readonly cappedTaxByClass: TaxByClass;
  readonly cappedTotalTax: number;
  readonly clippedTax: number;
}

function evaluateTaxAndMoney(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  ctx: BatchVerdictContext,
  clips: ClipCollector,
): TaxAndMoneyVerdict {
  const reported = resolveMoneyToVerify(input, entityRes, ctx);
  const maxTaxByClass = computeWindowMaxTaxByClass(input, entityRes, ctx);
  const taxRes = capReportedTax(reported.taxByClass, maxTaxByClass, clips);
  const moneyRes = evaluateMoneyAndExpense(
    input,
    entityRes,
    reported,
    { ...ctx, cappedTotalTax: taxRes.cappedTotal },
    clips,
  );
  return {
    maxTaxByClass,
    cappedTaxByClass: taxRes.capped,
    cappedTotalTax: taxRes.cappedTotal,
    clippedTax: taxRes.clippedTax,
    ...moneyRes,
  };
}

/**
 * 核对经验。离线段的人口项按离开的时长放开；手机按离开时的人口和资金算，
 * 而补算可能让人口变少，所以人口取离开时和这批以后里多的那个。
 */
function verifyBatchXp(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  money: { readonly cappedTotalTax: number; readonly nextMoney: number },
  { levelIdx, window, departure, config }: BatchVerdictContext,
  clips: ClipCollector,
): ReturnType<typeof verifyXpDelta> {
  const nextPopulation = entityRes.nextVerifiedState.totals.totalPopulation;
  const populationBasis = window.isOfflineGap
    ? {
        totalPopulation: Math.max(departure.population, nextPopulation),
        cityMoney: departure.money,
        nextMoney: departure.money,
      }
    : { totalPopulation: nextPopulation, cityMoney: input.cityMeta.money };
  return verifyXpDelta(
    {
      ...money,
      ...populationBasis,
      reportedXpDelta: input.request.xpDelta,
      onlineHoursMilli: window.xpHoursMilli,
      newlyAppliedCredits: input.newlyAppliedCredits,
      levelIdx,
      config,
    },
    clips,
  );
}

function evaluateBatchFinancials(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  ctx: BatchVerdictContext,
  clips: ClipCollector,
): VerifySyncBatchResult {
  const { cityMeta, request } = input;
  const { window, effectiveTaxByClass, config } = ctx;
  const { clippedTax, clippedMoney, waivedZoneForestTiles, ...fin } = evaluateTaxAndMoney(
    input,
    entityRes,
    ctx,
    clips,
  );
  const nextMoney =
    cityMeta.money + fin.newlyAppliedCreditsTotal + request.moneyDelta + fin.adjustDelta;
  const { clippedXp, ...xpRes } = verifyBatchXp(
    input,
    entityRes,
    { cappedTotalTax: fin.cappedTotalTax, nextMoney },
    ctx,
    clips,
  );
  const emaRes = updateTaxEma({
    prevTaxByClass: cityMeta.verifiedTaxByClass,
    prevHoursMilli: cityMeta.verifiedHoursMilli,
    cappedTaxByClass: fin.cappedTaxByClass,
    taxByClass: effectiveTaxByClass,
    prevTaxRateByClass: cityMeta.taxByClass,
    onlineHoursMilli: window.onlineHoursMilli,
    config,
  });
  return {
    nextVerifiedState: settleWaivedZoneForest(
      entityRes.nextVerifiedState,
      entityRes.openedZoneUndoWindowId,
      waivedZoneForestTiles,
    ),
    isOfflineGap: window.isOfflineGap,
    onlineHoursMilli: window.onlineHoursMilli,
    ...fin,
    nextMoney,
    ...xpRes,
    ...emaRes,
    effectiveTaxByClass,
    audit: clips.toAudit(clippedMoney, clippedTax, clippedXp),
  };
}

/**
 * 执行一次 `city.sync` 增量校验与防作弊核对，产出新已核数据、截断后税收/经验、资金守恒调整量与更新后的滑动平均。
 */
export function verifySyncBatch(input: VerifySyncBatchInput): VerifySyncBatchResult {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const clips = new ClipCollector();
  const levelIdx = clampInt(input.cityMeta.level - 1, 0, 9);
  const entityRes = applyAllEntityChanges(
    {
      baseState: input.verifiedState,
      changes: input.request.changes,
      levelIdx,
      budgetByService: input.cityMeta.budgetByService,
      windowStart: Math.min(input.cityMeta.lastSyncAt, input.serverNow),
      serverNow: input.serverNow,
      adSpeedups: input.adSpeedupsByConstructionId ?? {},
      serverCancelledConstructionIds: input.serverCancelledConstructionIds,
      allowedBorderRailTiles: input.allowedBorderRailTiles,
      allowedBorderStationTiles: input.allowedBorderStationTiles,
      terrain: input.terrain,
      cityClimate: input.cityClimate,
      nextSyncSeq: input.verifiedState.syncSeq + 1,
      config,
    },
    clips,
  );
  const ctx = buildVerdictContext(input, entityRes, levelIdx, config, clips);
  return evaluateBatchFinancials(input, entityRes, ctx, clips);
}

function copyLine(line: SyncTransitLine): SyncTransitLine {
  return { ...line, stops: [...line.stops], path: [...line.path] };
}

/**
 * 改线中的线先按原来的走向建好，再报一次改线动工；
 * 这样重建出来的已核数据和一路同步过来的一样，仍按原走向算维护费。
 */
function listBaselineLines(save: CitySaveData): SyncTransitLine[] {
  const originals = new Map((save.transitLineOriginals ?? []).map((line) => [line.id, line]));
  return (save.transitLines ?? []).flatMap((line) => {
    const original = line.status === 'upgrading' ? originals.get(line.id) : undefined;
    return original
      ? [{ ...copyLine(original), status: 'active' as const }, copyLine(line)]
      : [copyLine(line)];
  });
}

/** 从已解码的完整云存档构造全量重建基线用的 `SyncChanges`（供服务端直接从验过哈希的云存档重建）。 */
export function buildBaselineChangesFromSave(save: CitySaveData): SyncChanges {
  return {
    zonePatches: save.zonePatches.map((patch) => ({ ...patch })),
    buildingsUpsert: save.buildings.map((b) => ({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    })),
    buildingsRemove: [],
    roadsUpsert: save.roads.map((r) => ({ ...r, tiles: [...r.tiles] })),
    roadsRemove: [],
    railsUpsert: save.rails.map((r) => ({ ...r, tiles: [...r.tiles] })),
    railsRemove: [],
    objectsUpsert: save.objects.map((o) => ({ ...o })),
    objectsRemove: [],
    transitLinesUpsert: listBaselineLines(save),
    transitLinesRemove: [],
    constructionsUpsert: save.constructions.map((c) => ({ ...c })),
    constructionsCancel: {
      cancelledIds: [],
      clientCancelledBorderConstructionIds: [],
    },
    clearedForestTiles: save.localState.clearedForestTiles,
    opLogCount: 0,
    opLogDigest: '',
  };
}

function sumBaselineUnappliedCredits(
  credits: readonly PendingCredit[],
  saveCreditsApplied: number,
  targetCreditsApplied?: number,
): { total: number; nextCreditsApplied: number } {
  const maxCreditSeq =
    targetCreditsApplied !== undefined
      ? Math.max(saveCreditsApplied, targetCreditsApplied)
      : undefined;
  let total = 0;
  let nextCreditsApplied = maxCreditSeq ?? saveCreditsApplied;
  for (const credit of credits) {
    if (credit.seq <= saveCreditsApplied) continue;
    if (maxCreditSeq !== undefined && credit.seq > maxCreditSeq) continue;
    total += credit.amount;
    if (credit.seq > nextCreditsApplied) {
      nextCreditsApplied = credit.seq;
    }
  }
  return { total, nextCreditsApplied };
}

function createBaselineSeedState(
  input: VerifyBaselineRebuildInput,
  configVersion: number,
): VerifiedCityState {
  const baseState = createEmptyVerifiedState(configVersion);
  if (input.existingPorts) {
    baseState.ports = [...input.existingPorts];
  }
  if (input.existingSaleCaps) {
    baseState.saleCaps = {
      ratesMilli: { ...input.existingSaleCaps.ratesMilli },
      latestRegionGameDate: input.existingSaleCaps.latestRegionGameDate,
    };
  }
  if (input.existingSaleCapHistory) {
    baseState.saleCapHistory = input.existingSaleCapHistory.map((entry) => ({
      gameDate: entry.gameDate,
      tierSaleRates: { ...entry.tierSaleRates },
    }));
  }
  if (input.existingClearedForestRuns) {
    baseState.clearedForestRuns = input.existingClearedForestRuns.map((run) => ({ ...run }));
  }
  if (input.existingPaidForestCredit !== undefined) {
    baseState.paidForestCredit = Math.max(0, input.existingPaidForestCredit);
  }
  return baseState;
}

/**
 * 重建基线全量校验：严格核对 saveHash === expectedSaveHash，
 * 以 saveMoney + 后续未计入 credits 建立资金基线并全量重算 VerifiedCityState 与 totals。
 */
export function verifyBaselineRebuild(
  input: VerifyBaselineRebuildInput,
): VerifyBaselineRebuildResult {
  if (input.rebuild.saveHash !== input.expectedSaveHash) {
    return {
      ok: false,
      errorCode: 'SAVE_HASH_MISMATCH',
      reason: `存档哈希不匹配：上报 ${input.rebuild.saveHash}，服务端登记 ${input.expectedSaveHash}`,
    };
  }
  const config = input.config ?? BALANCE_CONFIG_V1;
  const clips = new ClipCollector();
  const baseState = createBaselineSeedState(input, config.version);
  const levelIdx = clampInt(input.cityMeta.level - 1, 0, 9);
  const { nextVerifiedState } = applyAllEntityChanges(
    {
      baseState,
      changes: input.rebuild.fullChanges,
      levelIdx,
      budgetByService: input.cityMeta.budgetByService,
      windowStart: 0,
      serverNow: input.serverNow,
      adSpeedups: input.adSpeedups ?? {},
      allowedBorderRailTiles: input.allowedBorderRailTiles,
      allowedBorderStationTiles: input.allowedBorderStationTiles,
      terrain: input.terrain,
      cityClimate: input.cityClimate,
      isBaselineRebuild: true,
      nextSyncSeq: input.nextSyncSeq,
      config,
    },
    clips,
  );
  const { total: unappliedCreditsTotal, nextCreditsApplied } = sumBaselineUnappliedCredits(
    input.unappliedCredits,
    input.rebuild.creditsApplied,
    input.targetCreditsApplied,
  );

  return {
    ok: true,
    verifiedState: nextVerifiedState,
    baselineMoney: input.saveMoney,
    unappliedCreditsTotal,
    expectedMoneyAfterCredits: input.saveMoney + unappliedCreditsTotal,
    creditsApplied: nextCreditsApplied,
    audit: clips.toAudit(0, 0, 0),
  };
}
