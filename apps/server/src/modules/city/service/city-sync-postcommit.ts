import type { ExecutedAdResult, ImmediateOpReasonCode, TaxByClass } from '@city-link/protocol';
import type { VerifiedCityState } from '@city-link/sim';
import type { OpsService } from '../../ops';
import type { TradeService } from '../../trade';
import type { SlotDoc, WorldService } from '../../world';
import type {
  BorderExpiryGuard,
  BorderPairDoc,
  CityDoc,
  CityRepository,
  CitySnapshotDoc,
  CitySummaryDoc,
  LastBatchImmediateOpRecord,
  LastBatchResult,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  buildBorderPairMutationTx,
  buildCancelledConstructionPair,
  createEmptyBorderPairDoc,
  evaluateImmediateOpCheck,
  getSideDoc,
  isImmediateOpAlreadyApplied,
  parsePairSides,
} from './city-border';
import { isBorderConstructionOwnedByOp } from './city-border-construction';
import { loadVerifiedStateOrEmpty, promoteNextQueuedPortForCity } from './city-border-helpers';
import {
  buildPlannedRecheckMutationTx,
  type PlannedBorderRecheckMutation,
} from './city-border-recheck';
import { commitOfflineClaimAndToll } from './city-sync-offline';

export { loadVerifiedStateOrEmpty };

const MAX_BORDER_TX_RETRIES = 4;

export interface PostCommitDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  ops: OpsService;
  trade: TradeService;
  now: () => number;
}

export interface ExecutePostCommitInput {
  city: CityDoc;
  stampedSeq: number;
  lastBatchResult: LastBatchResult;
  verifiedState: VerifiedCityState;
  hasVerifiedAdGrants: boolean;
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  clearCancelledConstructionIds: readonly number[];
  plannedRecheckMutations?: readonly PlannedBorderRecheckMutation[];
  plannedSummary: CitySummaryDoc | null;
  plannedSnapshot?: CitySnapshotDoc | null;
  ourSlot?: SlotDoc | null;
  cityBorderPairs?: readonly BorderPairDoc[];
  neighborSlotCache?: Map<string, SlotDoc | null>;
  neighborVerifiedCache?: Map<string, VerifiedCityState>;
  serverNow: number;
}

export interface ExecutePostCommitOutcome {
  adResults: ExecutedAdResult[];
  finalImmediateOps: LastBatchImmediateOpRecord[];
  abortedByStale: boolean;
  endedCity: boolean;
}

/** 已结束城市在读到未完成的 last_batch_result 时直接将标记置为完成，不再补做。 */
export async function clearPendingFlagOnEndedCity(
  repository: CityRepository,
  city: CityDoc,
): Promise<void> {
  if (city.last_batch_result && !city.last_batch_result.postCommitDone) {
    await repository.markLastBatchPostCommitDone(city.id, city.last_batch_result.syncSeq);
  }
}

async function resolveSlotDoc(
  deps: PostCommitDeps,
  slotId: string,
  prefetched?: SlotDoc | null,
  cache?: Map<string, SlotDoc | null>,
): Promise<SlotDoc | null> {
  if (prefetched !== undefined) return prefetched;
  if (cache?.has(slotId)) return cache.get(slotId) ?? null;
  const slot = await deps.world.findSlotById(slotId);
  cache?.set(slotId, slot);
  return slot;
}

async function resolveInitialCancelPair(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  op: LastBatchImmediateOpRecord;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
}): Promise<BorderPairDoc | null> {
  const { deps, city, op, ourSlot, neighborSlotCache } = params;
  if (op.constructionId == null) return null;
  const parsed = parsePairSides(op.pairId, city.slot_id);
  if (!parsed) return null;
  const [resolvedOurSlot, neighborSlot] = await Promise.all([
    resolveSlotDoc(deps, city.slot_id, ourSlot, neighborSlotCache),
    resolveSlotDoc(deps, parsed.neighborSlotId, undefined, neighborSlotCache),
  ]);
  if (!resolvedOurSlot || !neighborSlot) return null;
  const initialPair = createEmptyBorderPairDoc(parsed, city, neighborSlot.city_id);
  return buildCancelledConstructionPair(initialPair, { ...op, side: parsed.ourSide });
}

async function sanitizeOpForCancellation(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  existingPair: BorderPairDoc | null;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
  nowMs: number;
}): Promise<LastBatchImmediateOpRecord> {
  const { deps, city, op, verifiedState, existingPair, ourSlot, neighborSlotCache, nowMs } = params;
  if (op.constructionId == null) return op;
  const parsed = parsePairSides(op.pairId, city.slot_id);
  if (!parsed) return { ...op, constructionId: undefined, schemeCost: undefined };
  const [resolvedOurSlot, neighborSlot] = await Promise.all([
    resolveSlotDoc(deps, city.slot_id, ourSlot, neighborSlotCache),
    resolveSlotDoc(deps, parsed.neighborSlotId, undefined, neighborSlotCache),
  ]);
  const owned = isBorderConstructionOwnedByOp({
    op,
    verifiedState,
    ourSlot: resolvedOurSlot,
    neighborSlot,
    existingPair,
    nowMs,
  });
  return owned ? op : { ...op, constructionId: undefined, schemeCost: undefined };
}

async function writeCancelledConstructionWithRetry(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  reasonCode: ImmediateOpReasonCode;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
  nowMs: number;
}): Promise<{ status: 'committed' | 'stale' | 'exhausted'; cancelledRefund?: number }> {
  const {
    deps,
    city,
    expectedSyncSeq,
    op,
    verifiedState,
    reasonCode,
    ourSlot,
    neighborSlotCache,
    nowMs,
  } = params;
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const freshPair = await deps.repository.findBorderPairById(op.pairId);
    const safeOp = await sanitizeOpForCancellation({
      deps,
      city,
      op,
      verifiedState,
      existingPair: freshPair,
      ourSlot,
      neighborSlotCache,
      nowMs,
    });
    const nextPair = freshPair
      ? buildCancelledConstructionPair(freshPair, safeOp)
      : await resolveInitialCancelPair({
          deps,
          city,
          op: safeOp,
          ourSlot,
          neighborSlotCache,
        });
    const txRes = await deps.repository.cancelBorderConstructionTx({
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: safeOp.pairId,
      expectedVersion: freshPair?.version ?? 0,
      nextPair,
      opId: safeOp.opId,
      reasonCode,
      cancelledRefund: safeOp.schemeCost,
    });
    if (txRes.status === 'stale') return { status: 'stale' };
    if (txRes.status === 'committed') {
      return { status: 'committed', cancelledRefund: safeOp.schemeCost };
    }
  }
  return { status: 'exhausted' };
}

interface ImmediateOpAttemptOutcome {
  done: boolean;
  completed: boolean;
  op: LastBatchImmediateOpRecord;
  stale: boolean;
}

async function handleImmediateOpCancellation(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  reasonCode: ImmediateOpReasonCode;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
  nowMs: number;
}): Promise<ImmediateOpAttemptOutcome> {
  const cancelRes = await writeCancelledConstructionWithRetry(params);
  const cancelledOp: LastBatchImmediateOpRecord = {
    ...params.op,
    status: 'cancelled',
    reasonCode: params.reasonCode,
    ...(cancelRes.cancelledRefund !== undefined
      ? { cancelledRefund: cancelRes.cancelledRefund }
      : {}),
  };
  if (cancelRes.status === 'stale') {
    return { done: true, completed: false, op: cancelledOp, stale: true };
  }
  if (cancelRes.status === 'exhausted') {
    return { done: true, completed: false, op: params.op, stale: false };
  }
  return { done: true, completed: true, op: cancelledOp, stale: false };
}

function resolveImmediateOpCancelReason(
  op: LastBatchImmediateOpRecord,
  evalRes: Awaited<ReturnType<typeof evaluateImmediateOpCheck>>,
): ImmediateOpReasonCode | null {
  if (!evalRes.parsed) return 'CELL_UNBUILDABLE';
  if (evalRes.reasonCode && (op.type === 'build_border' || op.type === 'connect_border')) {
    return evalRes.reasonCode;
  }
  return null;
}

function mergeEvaluatedOpFields(
  op: LastBatchImmediateOpRecord,
  evalRes: Awaited<ReturnType<typeof evaluateImmediateOpCheck>>,
): LastBatchImmediateOpRecord {
  const merged: LastBatchImmediateOpRecord = { ...op };
  if (evalRes.resolvedHead) merged.head = evalRes.resolvedHead;
  if (evalRes.resolvedConstructionId !== undefined) {
    merged.constructionId = evalRes.resolvedConstructionId;
  }
  if (evalRes.headSince !== undefined) merged.schemeFinishAt = evalRes.headSince;
  if (evalRes.freezesDeadline !== undefined) merged.freezesDeadline = evalRes.freezesDeadline;
  return merged;
}

async function commitEvaluatedImmediateOp(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  existingPair: BorderPairDoc | null;
  evalRes: Awaited<ReturnType<typeof evaluateImmediateOpCheck>>;
  nowMs: number;
}): Promise<ImmediateOpAttemptOutcome> {
  const { deps, city, expectedSyncSeq, op, existingPair, evalRes, nowMs } = params;
  if (!evalRes.parsed) return { done: true, completed: false, op, stale: false };
  const effectiveOp = mergeEvaluatedOpFields(op, evalRes);
  const freshCity = (await deps.repository.findCityById(city.id)) ?? city;
  const built = buildBorderPairMutationTx({
    op: effectiveOp,
    parsed: evalRes.parsed,
    existingPair,
    city: freshCity,
    neighborCity: evalRes.neighborCity,
    ourSlot: evalRes.ourSlot,
    neighborSlot: evalRes.neighborSlot,
    gatewayId: evalRes.gatewayId,
    expectedSyncSeq,
    nowMs,
  });
  const txRes = await deps.repository.applyBorderPairMutationTx(built.txInput);
  if (txRes.status === 'stale')
    return { done: true, completed: false, op: effectiveOp, stale: true };
  if (txRes.status !== 'committed') {
    return { done: false, completed: false, op: effectiveOp, stale: false };
  }
  for (const promoteCityId of built.promoteCityIds) {
    await promoteNextQueuedPortForCity(deps.repository, promoteCityId, nowMs, deps.world);
  }
  return { done: true, completed: true, op: effectiveOp, stale: false };
}

function isOpMarkedCancelledOnPair(
  op: LastBatchImmediateOpRecord,
  pair: BorderPairDoc | null,
): boolean {
  if (op.constructionId == null || !pair) return false;
  const port = pair.ports[op.kind];
  if (!port) return false;
  return getSideDoc(port, op.side).cancelled_construction === op.constructionId;
}

async function resolveAlreadyCancelledOpRecord(
  repository: CityRepository,
  cityId: string,
  op: LastBatchImmediateOpRecord,
): Promise<LastBatchImmediateOpRecord> {
  const latestCity = await repository.findCityById(cityId);
  const stored = latestCity?.last_batch_result?.immediateOps.find((item) => item.opId === op.opId);
  if (stored?.status === 'cancelled') return { ...stored };
  return {
    ...op,
    status: 'cancelled',
    ...(op.schemeCost !== undefined ? { cancelledRefund: op.schemeCost } : {}),
  };
}

async function evaluateImmediateOpSafely(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  existingPair: BorderPairDoc | null;
  ourSlot?: SlotDoc | null;
  cityBorderPairs?: readonly BorderPairDoc[];
  neighborSlotCache: Map<string, SlotDoc | null>;
  neighborVerifiedCache: Map<string, VerifiedCityState>;
  isRecovery: boolean;
  nowMs: number;
}): Promise<Awaited<ReturnType<typeof evaluateImmediateOpCheck>> | 'recovery_cancel'> {
  const { deps, city, op, existingPair, nowMs } = params;
  try {
    return await evaluateImmediateOpCheck({
      op,
      city,
      verifiedState: params.verifiedState,
      existingPair,
      cityBorderPairs: params.cityBorderPairs,
      repository: deps.repository,
      verifiedStorage: deps.verifiedStorage,
      world: deps.world,
      nowMs,
      ourSlot: params.ourSlot,
      neighborSlotCache: params.neighborSlotCache,
      neighborVerifiedCache: params.neighborVerifiedCache,
    });
  } catch (error) {
    if (!params.isRecovery || (op.type !== 'build_border' && op.type !== 'connect_border')) {
      throw error;
    }
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'postcommit_recover_op_eval_failed',
        cityId: city.id,
        opId: op.opId,
        pairId: op.pairId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return 'recovery_cancel';
  }
}

async function attemptSingleImmediateOp(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  ourSlot?: SlotDoc | null;
  cityBorderPairs?: readonly BorderPairDoc[];
  neighborSlotCache: Map<string, SlotDoc | null>;
  neighborVerifiedCache: Map<string, VerifiedCityState>;
  isRecovery?: boolean;
  nowMs: number;
}): Promise<ImmediateOpAttemptOutcome> {
  const { deps, city, expectedSyncSeq, op, nowMs } = params;
  const existingPair = await deps.repository.findBorderPairById(op.pairId);
  if (isOpMarkedCancelledOnPair(op, existingPair)) {
    const resolvedOp = await resolveAlreadyCancelledOpRecord(deps.repository, city.id, op);
    return { done: true, completed: true, op: resolvedOp, stale: false };
  }
  if (isImmediateOpAlreadyApplied(op, existingPair)) {
    return { done: true, completed: true, op, stale: false };
  }
  const evalRes = await evaluateImmediateOpSafely({
    ...params,
    existingPair,
    isRecovery: Boolean(params.isRecovery),
  });
  const cancelReason =
    evalRes === 'recovery_cancel'
      ? 'CELL_UNBUILDABLE'
      : resolveImmediateOpCancelReason(op, evalRes);
  if (cancelReason || evalRes === 'recovery_cancel' || !evalRes.parsed) {
    return handleImmediateOpCancellation({
      deps,
      city,
      expectedSyncSeq,
      op,
      verifiedState: params.verifiedState,
      reasonCode: cancelReason ?? 'CELL_UNBUILDABLE',
      ourSlot: params.ourSlot,
      neighborSlotCache: params.neighborSlotCache,
      nowMs,
    });
  }
  return commitEvaluatedImmediateOp({
    deps,
    city,
    expectedSyncSeq,
    op,
    existingPair,
    evalRes,
    nowMs,
  });
}

async function applySingleImmediateOp(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  op: LastBatchImmediateOpRecord;
  verifiedState: VerifiedCityState;
  ourSlot?: SlotDoc | null;
  cityBorderPairs?: readonly BorderPairDoc[];
  neighborSlotCache: Map<string, SlotDoc | null>;
  neighborVerifiedCache: Map<string, VerifiedCityState>;
  isRecovery?: boolean;
  nowMs: number;
}): Promise<{ op: LastBatchImmediateOpRecord; stale: boolean; completed: boolean }> {
  if (params.op.status !== 'accepted') {
    return { op: params.op, stale: false, completed: true };
  }
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const res = await attemptSingleImmediateOp(params);
    if (res.done) return { op: res.op, stale: res.stale, completed: res.completed };
  }
  return { op: params.op, stale: false, completed: false };
}

function stripCancelledIdsFromPair(
  pair: BorderPairDoc,
  cityId: string,
  idSet: ReadonlySet<number>,
): BorderPairDoc | null {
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

async function clearSinglePairCancelledIdsWithRetry(params: {
  deps: PostCommitDeps;
  cityId: string;
  expectedSyncSeq: number;
  initialPair: BorderPairDoc;
  idSet: ReadonlySet<number>;
}): Promise<'done' | 'stale' | 'exhausted'> {
  const { deps, cityId, expectedSyncSeq, initialPair, idSet } = params;
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const current =
      attempt === 0 ? initialPair : await deps.repository.findBorderPairById(initialPair.id);
    if (!current) return 'done';
    const nextPair = stripCancelledIdsFromPair(current, cityId, idSet);
    if (!nextPair) return 'done';
    const res = await deps.repository.applyBorderPairMutationTx({
      actorCityId: cityId,
      expectedSyncSeq,
      pairId: current.id,
      expectedVersion: current.version,
      nextPair,
      notifyCityId: null,
      lineHeadMail: null,
      runningPortUpdate: null,
    });
    if (res.status === 'stale') return 'stale';
    if (res.status === 'committed') return 'done';
  }
  return 'exhausted';
}

async function clearReportedCancelledConstructions(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  cancelledIds: readonly number[];
}): Promise<{ stale: boolean; completed: boolean }> {
  if (params.cancelledIds.length === 0) return { stale: false, completed: true };
  const idSet = new Set(params.cancelledIds);
  const pairs = await params.deps.repository.listBorderPairsByCity(params.city.id);
  let completed = true;

  for (const pair of pairs) {
    const outcome = await clearSinglePairCancelledIdsWithRetry({
      deps: params.deps,
      cityId: params.city.id,
      expectedSyncSeq: params.expectedSyncSeq,
      initialPair: pair,
      idSet,
    });
    if (outcome === 'stale') return { stale: true, completed: false };
    if (outcome === 'exhausted') completed = false;
  }
  return { stale: false, completed };
}

async function promoteRecheckCities(
  deps: PostCommitDeps,
  promoteCityId: string | null,
  secondaryPromoteCityId: string | null | undefined,
  nowMs: number,
): Promise<void> {
  if (promoteCityId) {
    await promoteNextQueuedPortForCity(deps.repository, promoteCityId, nowMs, deps.world);
  }
  if (secondaryPromoteCityId && secondaryPromoteCityId !== promoteCityId) {
    await promoteNextQueuedPortForCity(deps.repository, secondaryPromoteCityId, nowMs, deps.world);
  }
}

async function applyRecheckMutationWithRetry(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  mutation: PlannedBorderRecheckMutation;
  nowMs: number;
}): Promise<'done' | 'stale' | 'exhausted'> {
  const { deps, city, expectedSyncSeq, mutation, nowMs } = params;
  for (let attempt = 0; attempt < MAX_BORDER_TX_RETRIES; attempt += 1) {
    const [existingPair, freshCity] = await Promise.all([
      deps.repository.findBorderPairById(mutation.pairId),
      deps.repository.findCityById(city.id),
    ]);
    if (!existingPair) return 'done';
    const neighborCityId = mutation.side === 'a' ? existingPair.city_b : existingPair.city_a;
    const neighborCity = neighborCityId ? await deps.repository.findCityById(neighborCityId) : null;
    const built = buildPlannedRecheckMutationTx({
      existingPair,
      mutation,
      city: freshCity ?? city,
      neighborCity,
      expectedSyncSeq,
      nowMs,
    });
    if (!built) return 'done';
    const res = await deps.repository.applyBorderPairMutationTx(built.txInput);
    if (res.status === 'stale') return 'stale';
    if (res.status === 'committed') {
      await promoteRecheckCities(deps, built.promoteCityId, built.secondaryPromoteCityId, nowMs);
      return 'done';
    }
  }
  return 'exhausted';
}

async function applyPlannedRecheckMutations(params: {
  deps: PostCommitDeps;
  city: CityDoc;
  expectedSyncSeq: number;
  mutations: readonly PlannedBorderRecheckMutation[];
  nowMs: number;
}): Promise<{ stale: boolean; completed: boolean }> {
  let completed = true;
  for (const mutation of params.mutations) {
    const outcome = await applyRecheckMutationWithRetry({
      deps: params.deps,
      city: params.city,
      expectedSyncSeq: params.expectedSyncSeq,
      mutation,
      nowMs: params.nowMs,
    });
    if (outcome === 'stale') return { stale: true, completed: false };
    if (outcome === 'exhausted') completed = false;
  }
  return { stale: false, completed };
}

async function isCityStillAtStampedSeq(
  repository: CityRepository,
  cityId: string,
  expectedSyncSeq: number,
): Promise<boolean> {
  const latest = await repository.findCityById(cityId);
  return latest !== null && latest.status === 'active' && latest.sync_seq === expectedSyncSeq;
}

async function beginStampedCityEnd(
  deps: PostCommitDeps,
  cityId: string,
  reason: string,
  nowMs: number,
  expiredBorderPort?: BorderExpiryGuard | null,
): Promise<boolean> {
  if (reason !== 'bankrupt' && reason !== 'border_deadline') {
    return false;
  }
  const guard = reason === 'border_deadline' ? (expiredBorderPort ?? undefined) : undefined;
  const began = await deps.repository.beginCityEndTransaction(cityId, reason, nowMs, guard);
  if (began) {
    await deps.ops.enqueueCityEndJob(cityId, reason);
    return true;
  }
  const latest = await deps.repository.findCityById(cityId);
  if (latest?.status === 'ending') {
    await deps.ops.enqueueCityEndJob(cityId, latest.end_reason ?? reason);
    return true;
  }
  return latest !== null && latest.status !== 'active';
}

async function recoverPendingCityEnd(params: {
  deps: PostCommitDeps;
  cityId: string;
  expectedSyncSeq: number;
  reason: string;
  nowMs: number;
  expiredBorderPort?: BorderExpiryGuard | null;
}): Promise<void> {
  const { deps, cityId, expectedSyncSeq, reason, nowMs, expiredBorderPort } = params;
  if (!(await isCityStillAtStampedSeq(deps.repository, cityId, expectedSyncSeq))) {
    return;
  }
  await beginStampedCityEnd(deps, cityId, reason, nowMs, expiredBorderPort);
}

/** 补做盖章时已接受、但可能没写完的当场操作；返回同步序号是否已经推进。 */
async function recoverAcceptedImmediateOps(
  deps: PostCommitDeps,
  city: CityDoc,
  lastResult: LastBatchResult,
  nowMs: number,
): Promise<{ stale: boolean }> {
  const acceptedOps = lastResult.immediateOps.filter((op) => op.status === 'accepted');
  if (acceptedOps.length === 0) return { stale: false };
  const [verifiedState, cityBorderPairs] = await Promise.all([
    loadVerifiedStateOrEmpty(deps.verifiedStorage, city),
    deps.repository.listBorderPairsByCity(city.id),
  ]);
  const neighborSlotCache = new Map<string, SlotDoc | null>();
  const neighborVerifiedCache = new Map<string, VerifiedCityState>();
  for (const op of acceptedOps) {
    const outcome = await applySingleImmediateOp({
      deps,
      city,
      expectedSyncSeq: city.sync_seq,
      op,
      verifiedState,
      cityBorderPairs,
      neighborSlotCache,
      neighborVerifiedCache,
      isRecovery: true,
      nowMs,
    });
    if (outcome.stale) return { stale: true };
  }
  return { stale: false };
}

/**
 * 第 2 步 / enter / session.resume / level.up / stale 恢复触发的盖章后中断补做（不改 postCommitDone 标记）。
 * 返回是否存在未完成的盖章后写入（hadPending）以及补做期间是否因 sync_seq 变更中止（stale）。
 */
export async function recoverPendingPostCommitWithStatus(
  deps: PostCommitDeps,
  city: CityDoc,
): Promise<{ hadPending: boolean; stale: boolean }> {
  const lastResult = city.last_batch_result;
  if (!lastResult || lastResult.postCommitDone) {
    return { hadPending: false, stale: false };
  }
  const expectedSyncSeq = city.sync_seq;
  const nowMs = deps.now();

  const creditStage = await commitOfflineClaimAndToll({
    trade: deps.trade,
    cityId: city.id,
    lastResult,
    expectedSyncSeq,
    nowMs,
  });
  if (creditStage.stale) return { hadPending: true, stale: true };

  const opsStage = await recoverAcceptedImmediateOps(deps, city, lastResult, nowMs);
  if (opsStage.stale) return { hadPending: true, stale: true };

  if (lastResult.cityEndReason) {
    await recoverPendingCityEnd({
      deps,
      cityId: city.id,
      expectedSyncSeq,
      reason: lastResult.cityEndReason,
      nowMs,
      expiredBorderPort: lastResult.expiredBorderPort,
    });
  }
  return { hadPending: true, stale: false };
}

/**
 * 第 2 步 / enter / session.resume 触发的盖章后中断补做（不改 postCommitDone 标记）。
 * 返回是否发现存在未完成的盖章后写入（hadPendingPostCommit）。
 */
export async function recoverPendingPostCommit(
  deps: PostCommitDeps,
  city: CityDoc,
): Promise<boolean> {
  const res = await recoverPendingPostCommitWithStatus(deps, city);
  return res.hadPending;
}

async function runPostCommitCreditsAndAds(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
): Promise<{ adResults: ExecutedAdResult[]; stale: boolean }> {
  const { city, stampedSeq, lastBatchResult, serverNow } = input;
  const creditStage = await commitOfflineClaimAndToll({
    trade: deps.trade,
    cityId: city.id,
    lastResult: lastBatchResult,
    expectedSyncSeq: stampedSeq,
    nowMs: serverNow,
  });
  if (creditStage.stale || !input.hasVerifiedAdGrants) {
    return { adResults: [], stale: creditStage.stale };
  }
  const adOutcome = await deps.trade.executeConfirmedAdGrants({
    playerId: city.player_id,
    cityId: city.id,
    level: city.level,
    gameDate: lastBatchResult.gameDate,
    verifiedTaxByClass: input.verifiedTaxByClass ?? city.verified_tax_by_class,
    verifiedHoursMilli: input.verifiedHoursMilli ?? city.verified_hours_milli,
    nowMs: serverNow,
    cityGuard: { expectedSyncSeq: stampedSeq },
  });
  return { adResults: adOutcome.results, stale: adOutcome.aborted };
}

async function applyImmediateOpsStage(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
  finalImmediateOps: LastBatchImmediateOpRecord[],
): Promise<{ stale: boolean; completed: boolean }> {
  const neighborSlotCache = input.neighborSlotCache ?? new Map<string, SlotDoc | null>();
  const neighborVerifiedCache = input.neighborVerifiedCache ?? new Map<string, VerifiedCityState>();
  let completed = true;
  for (let i = 0; i < finalImmediateOps.length; i += 1) {
    const op = finalImmediateOps[i];
    if (op?.status !== 'accepted') continue;
    const outcome = await applySingleImmediateOp({
      deps,
      city: input.city,
      expectedSyncSeq: input.stampedSeq,
      op,
      verifiedState: input.verifiedState,
      ourSlot: input.ourSlot,
      cityBorderPairs: input.cityBorderPairs,
      neighborSlotCache,
      neighborVerifiedCache,
      nowMs: input.serverNow,
    });
    finalImmediateOps[i] = outcome.op;
    if (outcome.stale) return { stale: true, completed: false };
    if (!outcome.completed) completed = false;
  }
  return { stale: false, completed };
}

async function applyCityEndAndSummaryStage(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
): Promise<{ stale: boolean; endedCity: boolean }> {
  const { city, stampedSeq, lastBatchResult } = input;
  if (lastBatchResult.cityEndReason) {
    if (!(await isCityStillAtStampedSeq(deps.repository, city.id, stampedSeq))) {
      return { stale: true, endedCity: false };
    }
    const endedCity = await beginStampedCityEnd(
      deps,
      city.id,
      lastBatchResult.cityEndReason,
      input.serverNow,
      lastBatchResult.expiredBorderPort,
    );
    if (endedCity) {
      return { stale: false, endedCity: true };
    }
  }
  if (input.plannedSummary) {
    const sumRes = await deps.repository.upsertCitySummaryConditional(
      input.plannedSummary,
      stampedSeq,
    );
    if (sumRes === 'stale') return { stale: true, endedCity: false };
  }
  if (input.plannedSnapshot) {
    const snapRes = await deps.repository.upsertCitySnapshotIfNewer(
      input.plannedSnapshot,
      stampedSeq,
    );
    if (snapRes === 'stale') return { stale: true, endedCity: false };
  }
  return { stale: false, endedCity: false };
}

async function runPostCommitBordersAndSummary(
  deps: PostCommitDeps,
  input: ExecutePostCommitInput,
  finalImmediateOps: LastBatchImmediateOpRecord[],
): Promise<{ stale: boolean; completed: boolean; endedCity: boolean }> {
  const opsStage = await applyImmediateOpsStage(deps, input, finalImmediateOps);
  if (opsStage.stale) return { stale: true, completed: false, endedCity: false };

  const clearStage = await clearReportedCancelledConstructions({
    deps,
    city: input.city,
    expectedSyncSeq: input.stampedSeq,
    cancelledIds: input.clearCancelledConstructionIds,
  });
  if (clearStage.stale) return { stale: true, completed: false, endedCity: false };

  const recheckMutations = input.plannedRecheckMutations ?? [];
  const compStage =
    recheckMutations.length > 0
      ? await applyPlannedRecheckMutations({
          deps,
          city: input.city,
          expectedSyncSeq: input.stampedSeq,
          mutations: recheckMutations,
          nowMs: input.serverNow,
        })
      : { stale: false, completed: true };
  if (compStage.stale) return { stale: true, completed: false, endedCity: false };

  const endOrSummary = await applyCityEndAndSummaryStage(deps, input);
  if (endOrSummary.stale) return { stale: true, completed: false, endedCity: false };

  return {
    stale: false,
    completed: opsStage.completed && clearStage.completed && compStage.completed,
    endedCity: endOrSummary.endedCity,
  };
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
    return { adResults: [], finalImmediateOps, abortedByStale: false, endedCity: false };
  }

  const creditStage = await runPostCommitCreditsAndAds(deps, input);
  if (creditStage.stale) {
    return {
      adResults: creditStage.adResults,
      finalImmediateOps,
      abortedByStale: true,
      endedCity: false,
    };
  }

  const borderStage = await runPostCommitBordersAndSummary(deps, input, finalImmediateOps);
  if (borderStage.stale) {
    return {
      adResults: creditStage.adResults,
      finalImmediateOps,
      abortedByStale: true,
      endedCity: false,
    };
  }

  if (borderStage.completed && !borderStage.endedCity) {
    await deps.repository.markLastBatchPostCommitDone(input.city.id, input.stampedSeq);
  }
  return {
    adResults: creditStage.adResults,
    finalImmediateOps,
    abortedByStale: false,
    endedCity: borderStage.endedCity,
  };
}
