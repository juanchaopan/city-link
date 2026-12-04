import type {
  CityInbox,
  CitySyncRequest,
  CitySyncResult,
  ExecutedAdResult,
  MaintenanceStatus,
  OfflineClaimSummary,
  PendingCredit,
  RegionResultSummary,
  TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  calculateOfflineClaim,
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
  VERIFIED_DATA_VERSION,
  verifyBaselineRebuild,
  verifySyncBatch,
  type CityMetaForVerify,
  type SyncAuditClip,
  type VerifiedCityState,
} from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError } from '../../shared';
import { toPendingCredit, type OfflineClaimDraft } from '../../trade';
import type {
  CityDoc,
  CityInboxDoc,
  CityRepository,
  CitySummaryDoc,
  LastBatchImmediateOpRecord,
  LastBatchResult,
  VerifiedDataStorage,
} from '../repository/city-repository';
import { evaluateImmediateOpCheck, toImmediateOpResult } from './city-border';
import {
  executePostCommitWrites,
  recoverPendingPostCommit,
  type PlannedTollTransfer,
  type PostCommitDeps,
} from './city-sync-postcommit';

const DEFAULT_CONFLICT_RETRY_DELAY_MS = 50;
const MAX_CONFLICT_RETRY_DELAY_MS = 3_000;
const HOUR_MS = 3_600_000;
const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;

export interface SyncCityDeps extends PostCommitDeps {
  conflictRetryDelayMs?: number;
}

export interface SyncCityInput {
  player: PlayerDoc;
  request: CitySyncRequest;
  syncIntervalSec: number;
  maintenance: MaintenanceStatus;
}

interface ComputedSyncBatch {
  nextVerifiedState: VerifiedCityState;
  adjustDelta: number;
  nextMoney: number;
  nextXp: number;
  nextXpTotal: number;
  nextCreditsApplied: number;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  isOfflineGap: boolean;
  audit: SyncAuditClip;
}

interface SyncPlan {
  batch: ComputedSyncBatch;
  gameDate: number;
  offlineClaimDraft: OfflineClaimDraft | null;
  plannedImmediateOps: LastBatchImmediateOpRecord[];
  cityEndReason: string | null;
  plannedTollTransfer: PlannedTollTransfer | null;
  hasVerifiedAdGrants: boolean;
  regionResult: RegionResultSummary | null;
  plannedSummary: CitySummaryDoc | null;
}

/** 构造已核数据文件云存储路径。 */
export function buildVerifiedFilePath(cityId: string, syncSeq: number): string {
  return `verified/${cityId}/${String(syncSeq)}.ctvf.gz`;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function computeGameDate(clockOrigin: number, timestampMs: number): number {
  return Math.max(0, Math.floor((timestampMs - clockOrigin) / MS_PER_GAME_DAY));
}

function toProtocolInbox(inbox: CityInboxDoc | null): CityInbox {
  if (!inbox) {
    return { creditSeq: 0, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 };
  }
  return {
    creditSeq: inbox.credit_seq,
    portsVersion: inbox.ports_version,
    mailVersion: inbox.mail_version,
    adjustFlag: inbox.adjust_flag,
    tollPending: inbox.toll_pending,
  };
}

function draftToOfflineClaimSummary(draft: OfflineClaimDraft | null): OfflineClaimSummary | null {
  if (!draft) return null;
  return {
    id: draft.id,
    fromTime: draft.from_time,
    toTime: draft.to_time,
    capHours: draft.cap_hours,
    extraHours: draft.extra_hours,
    taxByClass: draft.tax_by_class,
    maintenance: draft.maintenance,
    tollsShown: draft.tolls_shown,
    doubled: false,
    extended: false,
  };
}

async function loadPreviousVerifiedState(
  storage: VerifiedDataStorage,
  city: CityDoc,
): Promise<VerifiedCityState> {
  if (!city.verified_file || city.sync_seq === 0) {
    return createEmptyVerifiedState(city.config_version);
  }
  const bytes = await storage.read(city.verified_file);
  if (!bytes) {
    return createEmptyVerifiedState(city.config_version);
  }
  return decodeVerifiedState(bytes);
}

function buildCityMeta(city: CityDoc, player: PlayerDoc): CityMetaForVerify {
  return {
    level: city.level,
    xp: city.xp,
    money: city.money,
    creditsApplied: city.credits_applied,
    lastSyncAt: city.last_sync_at,
    taxByClass: city.tax_by_class,
    budgetByService: city.budget_by_service,
    verifiedTaxByClass: city.verified_tax_by_class,
    verifiedHoursMilli: city.verified_hours_milli,
    isBot: player.kind === 'bot',
  };
}

async function computeBaselineRebuildBatch(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  serverNow: number;
}): Promise<ComputedSyncBatch> {
  const { deps, city, request, prevVerified, serverNow } = params;
  const rebuild = request.baselineRebuild;
  if (!rebuild || !city.save_hash) {
    throw new AppError('BAD_REQUEST', '服务端尚未登记完整存档哈希，无法重建基线');
  }
  const unappliedDocs = await deps.repository.listPendingCredits(city.id, rebuild.creditsApplied);
  const rebuildRes = verifyBaselineRebuild({
    rebuild,
    expectedSaveHash: city.save_hash,
    saveMoney: city.save_money ?? 0,
    cityMeta: { level: city.level, budgetByService: city.budget_by_service },
    unappliedCredits: unappliedDocs.map(toPendingCredit),
    nextSyncSeq: city.sync_seq + 1,
    serverNow,
    existingPorts: prevVerified.ports,
    existingSaleCaps: prevVerified.saleCaps,
  });
  if (!rebuildRes.ok) {
    throw new AppError('BAD_REQUEST', rebuildRes.reason);
  }
  return {
    nextVerifiedState: rebuildRes.verifiedState,
    adjustDelta: 0,
    nextMoney: rebuildRes.expectedMoneyAfterCredits,
    nextXp: city.xp,
    nextXpTotal: city.xp_total,
    nextCreditsApplied: rebuildRes.creditsApplied,
    nextVerifiedTaxByClass: city.verified_tax_by_class,
    nextVerifiedHoursMilli: city.verified_hours_milli,
    isOfflineGap: false,
    audit: rebuildRes.audit,
  };
}

async function computeBatchVerification(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  player: PlayerDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  serverNow: number;
}): Promise<ComputedSyncBatch> {
  const { deps, city, player, request, prevVerified, serverNow } = params;
  if (request.baselineRebuild) {
    return computeBaselineRebuildBatch({ deps, city, request, prevVerified, serverNow });
  }

  const newlyAppliedCredits: PendingCredit[] =
    request.creditsApplied > city.credits_applied
      ? (await deps.repository.listPendingCredits(city.id, city.credits_applied))
          .filter((c) => c.seq <= request.creditsApplied)
          .map(toPendingCredit)
      : [];
  const adSpeedups = await deps.trade.getConstructionAdSpeedups(city.id);
  const verifyRes = verifySyncBatch({
    verifiedState: { ...prevVerified, syncSeq: city.sync_seq },
    cityMeta: buildCityMeta(city, player),
    request,
    serverNow,
    newlyAppliedCredits,
    adSpeedupsByConstructionId: adSpeedups,
  });

  return {
    nextVerifiedState: verifyRes.nextVerifiedState,
    adjustDelta: verifyRes.adjustDelta,
    nextMoney: city.money + request.moneyDelta + verifyRes.adjustDelta,
    nextXp: city.xp + verifyRes.verifiedXpDelta,
    nextXpTotal: city.xp_total + verifyRes.verifiedXpDelta,
    nextCreditsApplied: Math.max(city.credits_applied, request.creditsApplied),
    nextVerifiedTaxByClass: verifyRes.nextVerifiedTaxByClass,
    nextVerifiedHoursMilli: verifyRes.nextVerifiedHoursMilli,
    isOfflineGap: verifyRes.isOfflineGap,
    audit: verifyRes.audit,
  };
}

function buildOfflineClaimDraftIfEligible(params: {
  city: CityDoc;
  player: PlayerDoc;
  prevVerified: VerifiedCityState;
  isOfflineGap: boolean;
  isBaselineRebuild: boolean;
  gameDate: number;
  serverNow: number;
}): OfflineClaimDraft | null {
  if (params.isBaselineRebuild || !params.isOfflineGap) return null;
  const calc = calculateOfflineClaim({
    cityId: params.city.id,
    fromTime: params.city.last_sync_at,
    toTime: params.serverNow,
    isBot: params.player.kind === 'bot',
    taxRateByClass: params.city.tax_by_class,
    verifiedTaxByClass: params.city.verified_tax_by_class,
    verifiedHoursMilli: params.city.verified_hours_milli,
    hourlyMaintenanceFloor: params.prevVerified.totals.hourlyMaintenanceFloor,
  });
  if (!calc) return null;
  return {
    id: calc.claim.id,
    city_id: params.city.id,
    from_time: calc.claim.fromTime,
    to_time: calc.claim.toTime,
    cap_hours: calc.claim.capHours,
    extra_hours: calc.claim.extraHours,
    tax_rate_by_class: params.city.tax_by_class,
    tax_by_class: calc.claim.taxByClass,
    maintenance: calc.claim.maintenance,
    tolls_shown: calc.claim.tollsShown,
    total_tax: calc.totalTax,
    game_date: params.gameDate,
  };
}

async function planImmediateOps(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  request: CitySyncRequest;
  nextVerifiedState: VerifiedCityState;
  serverNow: number;
}): Promise<LastBatchImmediateOpRecord[]> {
  const ops = params.request.immediateOps ?? [];
  const planned: LastBatchImmediateOpRecord[] = [];
  for (const op of ops) {
    const existingPair = await params.deps.repository.findBorderPairById(op.pairId);
    const check = await evaluateImmediateOpCheck({
      op,
      city: params.city,
      verifiedState: params.nextVerifiedState,
      existingPair,
      repository: params.deps.repository,
      world: params.deps.world,
      nowMs: params.serverNow,
    });
    const side = check.parsed?.ourSide ?? 'a';
    if (check.reasonCode) {
      planned.push({
        opId: op.opId,
        type: op.type,
        pairId: op.pairId,
        kind: op.kind,
        side,
        cell: op.cell,
        constructionId: op.constructionId,
        schemeCost: op.schemeCost,
        schemeFinishAt: op.schemeFinishAt,
        status: 'rejected',
        reasonCode: check.reasonCode,
      });
      continue;
    }
    planned.push({
      opId: op.opId,
      type: op.type,
      pairId: op.pairId,
      kind: op.kind,
      side,
      cell: op.cell,
      constructionId: op.constructionId,
      schemeCost: op.schemeCost,
      schemeFinishAt: op.schemeFinishAt,
      status: 'accepted',
    });
    if (
      (op.type === 'build_border' || op.type === 'connect_border') &&
      !params.nextVerifiedState.ports.some((p) => p.pairId === op.pairId && p.kind === op.kind)
    ) {
      params.nextVerifiedState.ports.push({ pairId: op.pairId, kind: op.kind, side });
    }
  }
  return planned;
}

function detectCityEndReason(city: CityDoc, serverNow: number): string | null {
  if (city.bankrupt_deadline !== null && serverNow > city.bankrupt_deadline) {
    return 'bankrupt';
  }
  return null;
}

function planTollTransfer(
  city: CityDoc,
  inbox: CityInboxDoc | null,
  serverNow: number,
): PlannedTollTransfer | null {
  if (!inbox || inbox.toll_pending <= 0) return null;
  const intervalMs = BALANCE_CONFIG_V1.time.tollPayoutMergeIntervalSec * 1_000;
  const firstSyncAfterEnter = city.sync_seq === 0 || city.last_sync_at <= city.session_at;
  const elapsedEnough = serverNow - inbox.toll_credited_at >= intervalMs;
  if (!firstSyncAfterEnter && !elapsedEnough) return null;
  return { amount: inbox.toll_pending, tollUpto: inbox.toll_upto };
}

async function refreshRegionSaleCaps(
  repository: CityRepository,
  city: CityDoc,
  nextVerifiedState: VerifiedCityState,
  gameDate: number,
): Promise<RegionResultSummary | null> {
  if (gameDate <= nextVerifiedState.saleCaps.latestRegionGameDate) {
    return null;
  }
  const latest = await repository.findLatestRegionResult(city.region_id, gameDate);
  if (!latest) return null;
  const cityEntry = latest.per_city[city.id];
  if (!cityEntry) return null;

  nextVerifiedState.saleCaps.latestRegionGameDate = latest.game_date;
  for (const [key, rate] of Object.entries(cityEntry.sale_rates)) {
    const prev = nextVerifiedState.saleCaps.ratesMilli[key] ?? 0;
    nextVerifiedState.saleCaps.ratesMilli[key] = Math.max(prev, Math.min(1_000, Math.max(0, rate)));
  }
  return {
    regionId: latest.region_id,
    gameDate: latest.game_date,
    saleRates: { ...cityEntry.sale_rates },
    visitorsShort: cityEntry.visitors_short,
    visitorsLong: cityEntry.visitors_long,
    shoppers: cityEntry.shoppers,
  };
}

function computeTaxPerGameDay(taxByClass: TaxByClass, hoursMilli: number): number {
  if (hoursMilli <= 0) return 0;
  const totalTax =
    taxByClass.residential +
    taxByClass.commercial +
    taxByClass.industrial +
    taxByClass.agricultural;
  const dayHoursMilli = BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay * 1_000;
  return Math.floor((totalTax * dayHoursMilli) / hoursMilli);
}

function buildPlannedCitySummary(params: {
  city: CityDoc;
  request: CitySyncRequest;
  prevVerified: VerifiedCityState;
  batch: ComputedSyncBatch;
  plannedImmediateOps: readonly LastBatchImmediateOpRecord[];
  prevGameDate: number;
  gameDate: number;
  hadPendingPostCommit: boolean;
  serverNow: number;
}): CitySummaryDoc | null {
  const { city, request, prevVerified, batch } = params;
  const structuralChanged =
    params.hadPendingPostCommit ||
    params.gameDate > params.prevGameDate ||
    city.sync_seq === 0 ||
    params.plannedImmediateOps.some((o) => o.status === 'accepted') ||
    batch.nextVerifiedState.totals.totalPopulation !== prevVerified.totals.totalPopulation ||
    request.changes.objectsUpsert.length > 0 ||
    request.changes.objectsRemove.length > 0 ||
    request.changes.roadsUpsert.length > 0 ||
    request.changes.railsUpsert.length > 0;
  if (!structuralChanged) return null;

  const onlineUntilRaw = params.serverNow + BALANCE_CONFIG_V1.time.inMarketWindowSec * 1_000;
  const onlineUntil = Math.ceil(onlineUntilRaw / HOUR_MS) * HOUR_MS;
  return {
    id: city.id,
    city_id: city.id,
    region_id: city.region_id,
    sync_seq: city.sync_seq + 1,
    population: batch.nextVerifiedState.totals.totalPopulation,
    tax_per_game_day: computeTaxPerGameDay(
      batch.nextVerifiedTaxByClass,
      batch.nextVerifiedHoursMilli,
    ),
    online_until: onlineUntil,
    ended: false,
    unmet_demand: { ...request.summaryReport.unmetDemand },
    through_routes: request.summaryReport.throughRouteCongestion.map((item) => ({ ...item })),
  };
}

interface BuildSyncPlanParams {
  deps: SyncCityDeps;
  city: CityDoc;
  player: PlayerDoc;
  request: CitySyncRequest;
  inbox: CityInboxDoc | null;
  prevVerified: VerifiedCityState;
  clockOrigin: number;
  hadPendingPostCommit: boolean;
  serverNow: number;
}

async function buildSyncPlan(params: BuildSyncPlanParams): Promise<SyncPlan> {
  const { deps, city, player, request, inbox, prevVerified, clockOrigin, serverNow } = params;
  const gameDate = computeGameDate(clockOrigin, serverNow);
  const prevGameDate = computeGameDate(clockOrigin, city.last_sync_at);
  const batch = await computeBatchVerification({
    deps,
    city,
    player,
    request,
    prevVerified,
    serverNow,
  });
  const [plannedImmediateOps, verifiedAdGrants, regionResult] = await Promise.all([
    planImmediateOps({
      deps,
      city,
      request,
      nextVerifiedState: batch.nextVerifiedState,
      serverNow,
    }),
    deps.trade.listVerifiedAdGrants(player.id, city.id),
    refreshRegionSaleCaps(deps.repository, city, batch.nextVerifiedState, gameDate),
  ]);

  return {
    batch,
    gameDate,
    offlineClaimDraft: buildOfflineClaimDraftIfEligible({
      city,
      player,
      prevVerified,
      isOfflineGap: batch.isOfflineGap,
      isBaselineRebuild: request.baselineRebuild !== undefined,
      gameDate,
      serverNow,
    }),
    plannedImmediateOps,
    cityEndReason: detectCityEndReason(city, serverNow),
    plannedTollTransfer: planTollTransfer(city, inbox, serverNow),
    hasVerifiedAdGrants: verifiedAdGrants.length > 0,
    regionResult,
    plannedSummary: buildPlannedCitySummary({
      city,
      request,
      prevVerified,
      batch,
      plannedImmediateOps,
      prevGameDate,
      gameDate,
      hadPendingPostCommit: params.hadPendingPostCommit,
      serverNow,
    }),
  };
}

async function buildReplayResponse(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  input: SyncCityInput;
  lastResult: LastBatchResult;
  serverNow: number;
}): Promise<CitySyncResult> {
  const { deps, city, input, lastResult, serverNow } = params;
  const [inbox, creditPage, freeGrantRemaining] = await Promise.all([
    deps.repository.findCityInbox(city.id),
    deps.trade.listCredits(city.id, input.request.creditsApplied),
    deps.trade.getFreeGrantRemaining(input.player.id, serverNow),
  ]);
  const offlineClaim = draftToOfflineClaimSummary(lastResult.offlineClaimDraft);
  return {
    serverTime: serverNow,
    syncSeq: lastResult.syncSeq,
    adjustDelta: lastResult.adjustDelta,
    adjustPending: city.adjust_pending,
    cityInbox: toProtocolInbox(inbox),
    newCredits: creditPage.credits,
    ...(offlineClaim ? { offlineClaim } : {}),
    adResults: [],
    freeGrantRemaining,
    gameDate: lastResult.gameDate,
    immediateOpResults: lastResult.immediateOps.map(toImmediateOpResult),
    syncIntervalSec: input.syncIntervalSec,
    maintenance: input.maintenance,
  };
}

function buildStampLastBatchResult(
  nextSyncSeq: number,
  plan: SyncPlan,
  hasCancelledToClear: boolean,
): LastBatchResult {
  const hasExternalWrites =
    plan.offlineClaimDraft !== null ||
    plan.plannedTollTransfer !== null ||
    plan.hasVerifiedAdGrants ||
    plan.plannedImmediateOps.some((op) => op.status === 'accepted') ||
    hasCancelledToClear ||
    plan.cityEndReason !== null ||
    plan.plannedSummary !== null;

  return {
    syncSeq: nextSyncSeq,
    adjustDelta: plan.batch.adjustDelta,
    gameDate: plan.gameDate,
    offlineClaimDraft: plan.offlineClaimDraft,
    cityEndReason: plan.cityEndReason,
    immediateOps: plan.plannedImmediateOps,
    postCommitDone: !hasExternalWrites,
  };
}

function buildStampPatch(params: {
  request: CitySyncRequest;
  plan: SyncPlan;
  nextSyncSeq: number;
  nextVerifiedPath: string;
  lastBatchResult: LastBatchResult;
  serverNow: number;
}) {
  const { request, plan, nextSyncSeq, nextVerifiedPath, lastBatchResult, serverNow } = params;
  const savePatch = request.saveHeader
    ? {
        save_file: request.saveHeader.saveFile,
        save_seq: request.saveHeader.saveSeq,
        saved_at: serverNow,
        save_hash: request.saveHeader.saveHash,
        save_money: request.saveHeader.saveMoney,
        schema_version: request.saveHeader.schemaVersion,
      }
    : {};
  return {
    sync_seq: nextSyncSeq,
    last_sync_at: serverNow,
    last_batch_id: request.batchId,
    last_batch_result: lastBatchResult,
    verified_file: nextVerifiedPath,
    verified_version: VERIFIED_DATA_VERSION,
    money: plan.batch.nextMoney,
    xp: plan.batch.nextXp,
    xp_total: plan.batch.nextXpTotal,
    credits_applied: plan.batch.nextCreditsApplied,
    adjust_pending: plan.batch.adjustDelta,
    verified_tax_by_class: plan.batch.nextVerifiedTaxByClass,
    verified_hours_milli: plan.batch.nextVerifiedHoursMilli,
    ...savePatch,
  };
}

async function runBestEffortCleanupAndAudit(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  nextVerifiedPath: string;
  plan: SyncPlan;
  serverNow: number;
}): Promise<void> {
  if (params.city.verified_file && params.city.verified_file !== params.nextVerifiedPath) {
    try {
      await params.deps.verifiedStorage.remove(params.city.verified_file);
    } catch {
      // 清理旧已核数据文件失败不阻断同步响应，由城市结束任务兜底删除。
    }
  }
  try {
    await params.deps.repository.recordSyncAudit({
      cityId: params.city.id,
      gameDate: params.plan.gameDate,
      clipped: params.plan.batch.audit.clipped,
      clippedMoney: params.plan.batch.audit.clippedMoney,
      clippedTax: params.plan.batch.audit.clippedTax,
      clippedXp: params.plan.batch.audit.clippedXp,
      reasons: params.plan.batch.audit.reasons,
      nowMs: params.serverNow,
    });
  } catch {
    // 审计统计属于非关键写，失败不阻断同步主链路。
  }
}

async function handleStampFailure(params: {
  deps: SyncCityDeps;
  cityId: string;
  sessionId: string;
  uploadedPath: string;
}): Promise<'retry'> {
  try {
    await params.deps.verifiedStorage.remove(params.uploadedPath);
  } catch {
    // 删临时文件尽最大努力执行，继续判定冲突原因。
  }
  const latest = await params.deps.repository.findCityById(params.cityId);
  if (latest?.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (latest.session_id !== params.sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  return 'retry';
}

async function buildSyncSuccessResponse(params: {
  deps: SyncCityDeps;
  cityId: string;
  playerId: string;
  stampedSeq: number;
  plan: SyncPlan;
  adResults: ExecutedAdResult[];
  finalImmediateOps: LastBatchImmediateOpRecord[];
  input: SyncCityInput;
  serverNow: number;
}): Promise<CitySyncResult> {
  const {
    deps,
    cityId,
    playerId,
    stampedSeq,
    plan,
    adResults,
    finalImmediateOps,
    input,
    serverNow,
  } = params;
  const [latestInbox, creditPage, freeGrantRemaining] = await Promise.all([
    deps.repository.findCityInbox(cityId),
    deps.trade.listCredits(cityId, plan.batch.nextCreditsApplied),
    deps.trade.getFreeGrantRemaining(playerId, serverNow),
  ]);
  const offlineClaim = draftToOfflineClaimSummary(plan.offlineClaimDraft);

  return {
    serverTime: serverNow,
    syncSeq: stampedSeq,
    adjustDelta: plan.batch.adjustDelta,
    adjustPending: plan.batch.adjustDelta,
    cityInbox: toProtocolInbox(latestInbox),
    newCredits: creditPage.credits,
    ...(offlineClaim ? { offlineClaim } : {}),
    ...(plan.regionResult ? { regionResult: plan.regionResult } : {}),
    adResults,
    freeGrantRemaining,
    gameDate: plan.gameDate,
    immediateOpResults: finalImmediateOps.map(toImmediateOpResult),
    syncIntervalSec: input.syncIntervalSec,
    maintenance: input.maintenance,
  };
}

async function loadAndPrepareCityForSync(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<{ city: CityDoc; hadPendingPostCommit: boolean }> {
  const initialCity = await deps.repository.findCityById(input.request.cityId);
  if (initialCity?.player_id !== input.player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (initialCity.status !== 'active') {
    if (initialCity.last_batch_result && !initialCity.last_batch_result.postCommitDone) {
      await deps.repository.markLastBatchPostCommitDone(
        initialCity.id,
        initialCity.last_batch_result.syncSeq,
      );
    }
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const hadPendingPostCommit = await recoverPendingPostCommit(deps, initialCity);
  const city = hadPendingPostCommit
    ? await deps.repository.findCityById(initialCity.id)
    : initialCity;
  if (city?.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return { city, hadPendingPostCommit };
}

function assertSyncSeqValid(city: CityDoc, request: CitySyncRequest): void {
  if (request.syncSeq > city.sync_seq) {
    throw new AppError('BAD_REQUEST', '同步序号超前，请求非法');
  }
  if (request.syncSeq < city.sync_seq && !request.baselineRebuild) {
    throw new AppError('SYNC_CONFLICT', '本地同步序号已落后，请先对齐最新状态');
  }
}

async function uploadAndStampCity(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  request: CitySyncRequest;
  plan: SyncPlan;
  nextSyncSeq: number;
  lastBatchResult: LastBatchResult;
  serverNow: number;
}): Promise<{ stamped: boolean; nextVerifiedPath: string }> {
  const { deps, city, request, plan, nextSyncSeq, lastBatchResult, serverNow } = params;
  plan.batch.nextVerifiedState.syncSeq = nextSyncSeq;
  const nextVerifiedPath = buildVerifiedFilePath(city.id, nextSyncSeq);
  await deps.verifiedStorage.write(
    nextVerifiedPath,
    encodeVerifiedState(plan.batch.nextVerifiedState),
  );
  const stamped = await deps.repository.stampCitySync({
    cityId: city.id,
    expectedSyncSeq: city.sync_seq,
    expectedSessionId: request.sessionId,
    patch: buildStampPatch({
      request,
      plan,
      nextSyncSeq,
      nextVerifiedPath,
      lastBatchResult,
      serverNow,
    }),
  });
  return { stamped, nextVerifiedPath };
}

async function stampAndCommitSync(params: {
  deps: SyncCityDeps;
  city: CityDoc;
  input: SyncCityInput;
  plan: SyncPlan;
  serverNow: number;
}): Promise<CitySyncResult | 'retry'> {
  const { deps, city, input, plan, serverNow } = params;
  const nextSyncSeq = city.sync_seq + 1;
  const cancelledIds =
    input.request.changes.constructionsCancel.clientCancelledBorderConstructionIds;
  const lastBatchResult = buildStampLastBatchResult(nextSyncSeq, plan, cancelledIds.length > 0);
  const { stamped, nextVerifiedPath } = await uploadAndStampCity({
    deps,
    city,
    request: input.request,
    plan,
    nextSyncSeq,
    lastBatchResult,
    serverNow,
  });
  if (!stamped) {
    return handleStampFailure({
      deps,
      cityId: city.id,
      sessionId: input.request.sessionId,
      uploadedPath: nextVerifiedPath,
    });
  }

  const postOutcome = await executePostCommitWrites(deps, {
    city: { ...city, sync_seq: nextSyncSeq, last_batch_result: lastBatchResult },
    stampedSeq: nextSyncSeq,
    lastBatchResult,
    verifiedState: plan.batch.nextVerifiedState,
    plannedTollTransfer: plan.plannedTollTransfer,
    hasVerifiedAdGrants: plan.hasVerifiedAdGrants,
    clearCancelledConstructionIds: cancelledIds,
    plannedSummary: plan.plannedSummary,
    serverNow,
  });
  await runBestEffortCleanupAndAudit({ deps, city, nextVerifiedPath, plan, serverNow });
  return buildSyncSuccessResponse({
    deps,
    cityId: city.id,
    playerId: input.player.id,
    stampedSeq: nextSyncSeq,
    plan,
    adResults: postOutcome.adResults,
    finalImmediateOps: postOutcome.finalImmediateOps,
    input,
    serverNow,
  });
}

async function executeSingleSyncAttempt(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<CitySyncResult | 'retry'> {
  const { city, hadPendingPostCommit } = await loadAndPrepareCityForSync(deps, input);
  const serverNow = deps.now();
  if (city.session_id !== input.request.sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  if (city.last_batch_id === input.request.batchId && city.last_batch_result) {
    return buildReplayResponse({
      deps,
      city,
      input,
      lastResult: city.last_batch_result,
      serverNow,
    });
  }
  assertSyncSeqValid(city, input.request);

  const [inbox, prevVerified, slotCtx] = await Promise.all([
    deps.repository.findCityInbox(city.id),
    loadPreviousVerifiedState(deps.verifiedStorage, city),
    deps.world.getSlotContext(city.slot_id),
  ]);
  const clockOrigin = slotCtx?.country.clock_origin ?? city.created_at;
  const plan = await buildSyncPlan({
    deps,
    city,
    player: input.player,
    request: input.request,
    inbox,
    prevVerified,
    clockOrigin,
    hadPendingPostCommit,
    serverNow,
  });
  return stampAndCommitSync({ deps, city, input, plan, serverNow });
}

/**
 * 15 步盖章同步主入口：同会话盖章冲突时删临时已核文件并在 3 秒内自动重来一次，仍冲突抛 SYNC_CONFLICT。
 */
export async function executeSyncCity(
  deps: SyncCityDeps,
  input: SyncCityInput,
): Promise<CitySyncResult> {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const retryDelay = Math.max(
    0,
    Math.min(
      MAX_CONFLICT_RETRY_DELAY_MS,
      deps.conflictRetryDelayMs ?? DEFAULT_CONFLICT_RETRY_DELAY_MS,
    ),
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await executeSingleSyncAttempt(deps, input);
    if (result !== 'retry') {
      return result;
    }
    if (attempt === 0) {
      await delay(retryDelay);
    }
  }
  throw new AppError('SYNC_CONFLICT', '同步并发冲突，请重试');
}
