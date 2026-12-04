import type { ExecutedAdResult, ImmediateOpReasonCode } from '@city-link/protocol';
import {
  createEmptyVerifiedState,
  decodeVerifiedState,
  type VerifiedCityState,
} from '@city-link/sim';
import type { OpsService } from '../../ops';
import type { TradeService } from '../../trade';
import type { WorldService } from '../../world';
import type {
  CityDoc,
  CityRepository,
  CitySummaryDoc,
  LastBatchImmediateOpRecord,
  LastBatchResult,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  buildBorderPairMutationTx,
  buildCancelledConstructionPair,
  evaluateImmediateOpCheck,
  getSideDoc,
  isImmediateOpAlreadyApplied,
} from './city-border';

const MAX_BORDER_TX_RETRIES = 4;

export interface PostCommitDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  ops: OpsService;
  trade: TradeService;
  now: () => number;
}

export interface PlannedTollTransfer {
  amount: number;
  tollUpto: number;
}

export interface ExecutePostCommitInput {
  city: CityDoc;
  stampedSeq: number;
  lastBatchResult: LastBatchResult;
  verifiedState: VerifiedCityState;
  plannedTollTransfer: PlannedTollTransfer | null;
  hasVerifiedAdGrants: boolean;
  clearCancelledConstructionIds: readonly number[];
  plannedSummary: CitySummaryDoc | null;
  serverNow: number;
}

export interface ExecutePostCommitOutcome {
  adResults: ExecutedAdResult[];
  finalImmediateOps: LastBatchImmediateOpRecord[];
  abortedByStale: boolean;
}

async function loadVerifiedStateForRecovery(
  verifiedStorage: VerifiedDataStorage,
  city: CityDoc,
): Promise<VerifiedCityState> {
  if (!city.verified_file) {
    return createEmptyVerifiedState(city.config_version);
  }
  const bytes = await verifiedStorage.read(city.verified_file);
  if (!bytes) {
    return createEmptyVerifiedState(city.config_version);
  }
  return decodeVerifiedState(bytes);
}

async function writeCancelledConstructionWithRetry(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  reasonCode: ImmediateOpReasonCode;
}): Promise<'cancelled' | 'stale'> {
  const { deps, city, expectedSyncSeq, op, reasonCode } = params;
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const freshPair = await deps.repository.findBorderPairById(op.pairId);
    if (!freshPair) return 'cancelled';
    const nextPair = buildCancelledConstructionPair(freshPair, op);
    const txRes = await deps.repository.cancelBorderConstructionTx({
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: op.pairId,
      expectedVersion: freshPair.version,
      nextPair,
      opId: op.opId,
      reasonCode,
    });
    if (txRes.status === 'stale') return 'stale';
    if (txRes.status === 'committed') return 'cancelled';
  }
  return 'cancelled';
}

async function attemptSingleImmediateOp(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  nowMs: number;
}): Promise<{ done: boolean; op: LastBatchImmediateOpRecord; stale: boolean }> {
  const { deps, city, expectedSyncSeq, op, verifiedState, nowMs } = params;
  const existingPair = await deps.repository.findBorderPairById(op.pairId);
  if (isImmediateOpAlreadyApplied(op, existingPair)) {
    return { done: true, op, stale: false };
  }
  const evalRes = await evaluateImmediateOpCheck({
    op,
    city,
    verifiedState,
    existingPair,
    repository: deps.repository,
    world: deps.world,
    nowMs,
  });
  if (!evalRes.parsed) {
    return {
      done: true,
      op: { ...op, status: 'cancelled', reasonCode: 'CELL_UNBUILDABLE' },
      stale: false,
    };
  }
  if (evalRes.reasonCode && (op.type === 'build_border' || op.type === 'connect_border')) {
    const cancelRes = await writeCancelledConstructionWithRetry({
      deps,
      city,
      expectedSyncSeq,
      op,
      reasonCode: evalRes.reasonCode,
    });
    return {
      done: true,
      op: { ...op, status: 'cancelled', reasonCode: evalRes.reasonCode },
      stale: cancelRes === 'stale',
    };
  }
  const freshCity = (await deps.repository.findCityById(city.id)) ?? city;
  const txInput = buildBorderPairMutationTx({
    op,
    parsed: evalRes.parsed,
    existingPair,
    city: freshCity,
    neighborCity: evalRes.neighborCity,
    expectedSyncSeq,
    nowMs,
  });
  const txRes = await deps.repository.applyBorderPairMutationTx(txInput);
  if (txRes.status === 'stale') return { done: true, op, stale: true };
  return { done: txRes.status === 'committed', op, stale: false };
}

async function applySingleImmediateOp(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  nowMs: number;
}): Promise<{ op: LastBatchImmediateOpRecord; stale: boolean }> {
  if (params.op.status !== 'accepted') {
    return { op: params.op, stale: false };
  }
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const res = await attemptSingleImmediateOp(params);
    if (res.done) return { op: res.op, stale: res.stale };
  }
  return { op: params.op, stale: false };
}

function stripCancelledIdsFromPair(
  pair: Parameters<typeof getSideDoc>[0] extends never
    ? never
    : import('../repository/city-repository').BorderPairDoc,
  cityId: string,
  idSet: ReadonlySet<number>,
): import('../repository/city-repository').BorderPairDoc | null {
  const side: 'a' | 'b' = pair.city_a === cityId ? 'a' : 'b';
  const nextPair = structuredClone(pair);
  let changed = false;
  for (const kind of ['highway', 'rail'] as const) {
    const port = nextPair.ports[kind];
    const sideDoc = port ? getSideDoc(port, side) : null;
    if (sideDoc?.cancelled_construction != null && idSet.has(sideDoc.cancelled_construction)) {
      sideDoc.cancelled_construction = null;
      changed = true;
    }
  }
  if (!changed) return null;
  nextPair.version = pair.version + 1;
  return nextPair;
}

async function clearReportedCancelledConstructions(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  cancelledIds: readonly number[];
}): Promise<boolean> {
  if (params.cancelledIds.length === 0) return false;
  const idSet = new Set(params.cancelledIds);
  const pairs = await params.deps.repository.listBorderPairsByCity(params.city.id);

  for (const pair of pairs) {
    const nextPair = stripCancelledIdsFromPair(pair, params.city.id, idSet);
    if (!nextPair) continue;
    const res = await params.deps.repository.applyBorderPairMutationTx({
      actorCityId: params.city.id,
      expectedSyncSeq: params.expectedSyncSeq,
      pairId: pair.id,
      expectedVersion: pair.version,
      nextPair,
      notifyCityId: null,
      lineHeadMail: null,
      runningPortUpdate: null,
    });
    if (res.status === 'stale') return true;
  }
  return false;
}

async function isCityStillAtStampedSeq(
  repository: CityRepository,
  cityId: string,
  expectedSyncSeq: number,
): Promise<boolean> {
  const latest = await repository.findCityById(cityId);
  return latest !== null && latest.status === 'active' && latest.sync_seq === expectedSyncSeq;
}

/**
 * 第 2 步 / enter / session.resume 触发的盖章后中断补做（不改 postCommitDone 标记）。
 * 返回是否发现存在未完成的盖章后写入（hadPendingPostCommit）。
 */
export async function recoverPendingPostCommit(
  deps: PostCommitDeps,
  city: CityDoc,
): Promise<boolean> {
  const lastResult = city.last_batch_result;
  if (!lastResult || lastResult.postCommitDone) {
    return false;
  }
  const expectedSyncSeq = lastResult.syncSeq;
  const nowMs = deps.now();

  if (lastResult.offlineClaimDraft) {
    const claimRes = await deps.trade.createOfflineClaimWithCredit(
      lastResult.offlineClaimDraft,
      nowMs,
      { expectedSyncSeq },
    );
    if (claimRes.status === 'stale') return true;
  }

  if (lastResult.cityEndReason) {
    if (!(await isCityStillAtStampedSeq(deps.repository, city.id, expectedSyncSeq))) {
      return true;
    }
    await deps.ops.enqueueCityEndJob(city.id, lastResult.cityEndReason);
  }

  const acceptedOps = lastResult.immediateOps.filter((op) => op.status === 'accepted');
  if (acceptedOps.length > 0) {
    const verifiedState = await loadVerifiedStateForRecovery(deps.verifiedStorage, city);
    for (const op of acceptedOps) {
      const outcome = await applySingleImmediateOp({
        deps,
        city,
        expectedSyncSeq,
        op,
        verifiedState,
        nowMs,
      });
      if (outcome.stale) return true;
    }
  }
  return true;
}

async function runPostCommitCreditsAndAds(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
): Promise<{ adResults: ExecutedAdResult[]; stale: boolean }> {
  const { city, stampedSeq, lastBatchResult, serverNow } = input;
  const cityGuard = { expectedSyncSeq: stampedSeq };
  const adResults: ExecutedAdResult[] = [];

  if (lastBatchResult.offlineClaimDraft) {
    const claimRes = await deps.trade.createOfflineClaimWithCredit(
      lastBatchResult.offlineClaimDraft,
      serverNow,
      cityGuard,
    );
    if (claimRes.status === 'stale') return { adResults, stale: true };
  }

  if (input.plannedTollTransfer) {
    const tollRes = await deps.trade.transferTollToCredit({
      cityId: city.id,
      amount: input.plannedTollTransfer.amount,
      tollUpto: input.plannedTollTransfer.tollUpto,
      gameDate: lastBatchResult.gameDate,
      nowMs: serverNow,
      cityGuard,
    });
    if (tollRes.status === 'stale') return { adResults, stale: true };
  }

  if (input.hasVerifiedAdGrants) {
    const adOutcome = await deps.trade.executeConfirmedAdGrants({
      playerId: city.player_id,
      cityId: city.id,
      level: city.level,
      gameDate: lastBatchResult.gameDate,
      nowMs: serverNow,
      cityGuard,
    });
    adResults.push(...adOutcome.results);
    if (adOutcome.aborted) return { adResults, stale: true };
  }
  return { adResults, stale: false };
}

async function runPostCommitBordersAndSummary(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
  finalImmediateOps: LastBatchImmediateOpRecord[],
): Promise<boolean> {
  const { city, stampedSeq, lastBatchResult, serverNow } = input;
  for (let i = 0; i < finalImmediateOps.length; i += 1) {
    const op = finalImmediateOps[i];
    if (op?.status !== 'accepted') continue;
    const outcome = await applySingleImmediateOp({
      deps,
      city,
      expectedSyncSeq: stampedSeq,
      op,
      verifiedState: input.verifiedState,
      nowMs: serverNow,
    });
    finalImmediateOps[i] = outcome.op;
    if (outcome.stale) return true;
  }

  const clearStale = await clearReportedCancelledConstructions({
    deps,
    city,
    expectedSyncSeq: stampedSeq,
    cancelledIds: input.clearCancelledConstructionIds,
  });
  if (clearStale) return true;

  if (lastBatchResult.cityEndReason) {
    if (!(await isCityStillAtStampedSeq(deps.repository, city.id, stampedSeq))) return true;
    await deps.ops.enqueueCityEndJob(city.id, lastBatchResult.cityEndReason);
  }

  if (input.plannedSummary) {
    const sumRes = await deps.repository.upsertCitySummaryConditional(
      input.plannedSummary,
      stampedSeq,
    );
    if (sumRes === 'stale') return true;
  }
  return false;
}

/**
 * 第 13 步：盖章成功后依次执行外部集合写入；每个事务开头严格校验 city 仍在用且 sync_seq 未变。
 */
export async function executePostCommitWrites(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
): Promise<ExecutePostCommitOutcome> {
  const finalImmediateOps = input.lastBatchResult.immediateOps.map((op) => ({ ...op }));
  if (input.lastBatchResult.postCommitDone) {
    return { adResults: [], finalImmediateOps, abortedByStale: false };
  }

  const creditStage = await runPostCommitCreditsAndAds(deps, input);
  if (creditStage.stale) {
    return { adResults: creditStage.adResults, finalImmediateOps, abortedByStale: true };
  }

  const borderStale = await runPostCommitBordersAndSummary(deps, input, finalImmediateOps);
  if (borderStale) {
    return { adResults: creditStage.adResults, finalImmediateOps, abortedByStale: true };
  }

  await deps.repository.markLastBatchPostCommitDone(input.city.id, input.stampedSeq);
  return { adResults: creditStage.adResults, finalImmediateOps, abortedByStale: false };
}
