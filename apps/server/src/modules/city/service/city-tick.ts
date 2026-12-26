import type { BorderPortKind } from '@city-link/protocol';
import {
  computeInitialDeadline,
  computeUnfreezeDeadline,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
} from '@city-link/sim';
import type {
  BankruptDeadlineNotifyCandidate,
  BorderDeadlineNotifyCandidate,
  BorderDeadlinesTickInput,
  BorderDeadlinesTickOutcome,
  HourlyNotificationWork,
  OpsService,
  ProtectionEndingCandidate,
} from '../../ops';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type { WorldService } from '../../world';
import type {
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  RunningPortRef,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  applyPortSideConnected,
  buildLineHeadMail,
  buildNoticeMail,
  evaluateSideDeadlineStart,
  getSideDoc,
  isSameRunningPortRef,
  otherSideOf,
  promoteNextQueuedPortForCity,
  recomputePairNextDueAt,
} from './city-border-helpers';

const MAX_DUE_PAIRS_PER_TICK = 50;
const MAX_SYSTEM_TX_RETRIES = 4;
const HOUR_MS = 3_600_000;
const NOTIFY_BORDER_WINDOW_MS = 7 * DAY_MS;
const NOTIFY_BANKRUPT_WINDOW_MS = 12 * HOUR_MS;

export interface CityTickDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  ops: OpsService;
  now: () => number;
}

function addDeltaToRunningSides(pair: BorderPairDoc, deltaMs: number): boolean {
  let changed = false;
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (!port) continue;
    for (const side of ['a', 'b'] as const) {
      const doc = getSideDoc(port, side);
      if (doc.state === 'running' && doc.deadline != null) {
        doc.deadline += deltaMs;
        changed = true;
      }
    }
  }
  return changed;
}

async function extendSingleRunningPairWithRetry(
  repository: CityRepository,
  pairId: string,
  deltaMs: number,
  nowMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_SYSTEM_TX_RETRIES; attempt += 1) {
    const pair = await repository.findBorderPairById(pairId);
    if (!pair) return false;
    const nextPair = structuredClone(pair);
    if (!addDeltaToRunningSides(nextPair, deltaMs)) return false;

    const [cityA, cityB] = await Promise.all([
      pair.city_a ? repository.findCityById(pair.city_a) : Promise.resolve(null),
      pair.city_b ? repository.findCityById(pair.city_b) : Promise.resolve(null),
    ]);
    nextPair.version = pair.version + 1;
    nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);
    const res = await repository.updateBorderPairSystemTx({
      pairId: pair.id,
      expectedVersion: pair.version,
      nextPair,
    });
    if (res.status === 'committed') return true;
  }
  return false;
}

async function extendAllRunningBorderDeadlines(
  repository: CityRepository,
  deltaMs: number,
  nowMs: number,
): Promise<number> {
  if (deltaMs <= 0) return 0;
  const pairs = await repository.listRunningBorderPairs();
  let extended = 0;
  for (const pair of pairs) {
    if (await extendSingleRunningPairWithRetry(repository, pair.id, deltaMs, nowMs)) {
      extended += 1;
    }
  }
  return extended;
}

interface TickSideParams {
  repository: CityRepository;
  pair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}

async function completeFrozenPortInTick(params: TickSideParams): Promise<boolean> {
  const { repository, pair, kind, side, city, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return false;

  const effects = applyPortSideConnected({
    pairId: pair.id,
    kind,
    side,
    port: nextPort,
    city,
    neighborCity,
    noticeSuffix: String(nowMs),
    nowMs,
  });
  const cityA = side === 'a' ? city : neighborCity;
  const cityB = side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

  const notifyCityIds = [city.id];
  if (neighborCity?.status === 'active') notifyCityIds.push(neighborCity.id);

  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds,
    resolveLineHeadMail: effects.resolveLineHeadMail,
    noticeMail: effects.noticeMail,
    runningPortUpdate: effects.runningPortUpdate,
  });
  if (res.status !== 'committed') return false;
  if (effects.promoteCityId) {
    await promoteNextQueuedPortForCity(repository, effects.promoteCityId, nowMs);
  }
  return true;
}

async function unfreezeTimedOutPortInTick(params: TickSideParams): Promise<boolean> {
  const { repository, pair, kind, side, city, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return false;
  const nextOur = getSideDoc(nextPort, side);
  nextOur.state = 'running';
  nextOur.deadline = computeUnfreezeDeadline(nextOur.remaining ?? null, nowMs);
  nextOur.freeze_until = null;
  nextOur.remaining = null;
  nextOur.connect_construction = null;
  nextOur.connect_finish = null;

  const cityA = side === 'a' ? city : neighborCity;
  const cityB = side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
  });
  return res.status === 'committed';
}

async function handleFrozenPortInTick(params: TickSideParams): Promise<boolean> {
  const port = params.pair.ports[params.kind];
  if (!port) return false;
  const ourDoc = getSideDoc(port, params.side);
  if (ourDoc.state !== 'frozen') return false;
  if (ourDoc.connect_finish != null && params.nowMs >= ourDoc.connect_finish) {
    return completeFrozenPortInTick(params);
  }
  if (ourDoc.freeze_until != null && params.nowMs >= ourDoc.freeze_until) {
    return unfreezeTimedOutPortInTick(params);
  }
  return false;
}

function buildLegacyStubNoticeForTick(params: {
  pairId: string;
  side: 'a' | 'b';
  kind: BorderPortKind;
  cell: number;
  deadline: number;
  city: CityDoc;
  otherDoc: BorderPortSideDoc;
  nowMs: number;
}) {
  const { pairId, side, kind, cell, deadline, city, otherDoc, nowMs } = params;
  const isLegacyStub = otherDoc.head_since == null || otherDoc.head_since < city.created_at;
  if (!isLegacyStub) return null;
  return {
    mail: buildNoticeMail({
      id: `legacy_stub_${pairId}_${side}_${kind}_${city.id}`,
      recipientCity: city,
      kind: 'legacy_stub_started',
      payload: { pairId, kind, side, cell, deadline },
      nowMs,
    }),
    recipientCityId: city.id,
  };
}

async function commitStartedPortInTick(
  params: TickSideParams & { startAt: number; otherDoc: BorderPortSideDoc },
): Promise<boolean> {
  const { repository, pair, kind, side, city, neighborCity, nowMs, startAt, otherDoc } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return false;
  const nextOur = getSideDoc(nextPort, side);
  const initDeadline = computeInitialDeadline({
    startAt,
    since: nextOur.since ?? nowMs,
    lastMatchedAt: nextOur.last_matched_at ?? null,
    lastRemaining: nextOur.last_remaining ?? null,
  });
  nextOur.state = 'running';
  nextOur.deadline = initDeadline.deadline;
  nextOur.notified = 0;
  const cityA = side === 'a' ? city : neighborCity;
  const cityB = side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
    lineHeadMail: {
      mail: buildLineHeadMail({
        pairId: pair.id,
        targetSide: side,
        kind,
        cell: nextPort.cell,
        deadline: initDeadline.deadline,
        recipientCity: city,
        nowMs,
      }),
      recipientCityId: city.id,
    },
    noticeMail: buildLegacyStubNoticeForTick({
      pairId: pair.id,
      side,
      kind,
      cell: nextPort.cell,
      deadline: initDeadline.deadline,
      city,
      otherDoc,
      nowMs,
    }),
    runningPortUpdate: {
      targetCityId: city.id,
      expectedRunningPort: null,
      nextRunningPort: { pairId: pair.id, kind, side },
    },
  });
  return res.status === 'committed';
}

async function updateWaitingStateOnlyInTick(
  params: TickSideParams,
  nextState: 'waiting' | 'queued',
): Promise<boolean> {
  const { repository, pair, kind, side, city, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return false;
  getSideDoc(nextPort, side).state = nextState;
  const cityA = side === 'a' ? city : neighborCity;
  const cityB = side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);
  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
  });
  return res.status === 'committed';
}

async function handleWaitingOrQueuedPortInTick(params: TickSideParams): Promise<boolean> {
  const { pair, kind, side, city, neighborCity, nowMs } = params;
  const port = pair.ports[kind];
  if (!port) return false;
  const ourDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  if (ourDoc.state !== 'waiting' && ourDoc.state !== 'queued') return false;
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (!requesting) return false;

  const startRes = evaluateSideDeadlineStart({
    pairId: pair.id,
    kind,
    side,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: city,
    nowMs,
  });
  if (startRes.ready) {
    return commitStartedPortInTick({ ...params, startAt: startRes.startAt, otherDoc });
  }
  if (startRes.state === ourDoc.state) return false;
  return updateWaitingStateOnlyInTick(params, startRes.state);
}

async function handleExpiredRunningPortInTick(params: {
  deps: CityTickDeps;
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cityId: string;
  nowMs: number;
}): Promise<boolean> {
  const { deps, pairId, kind, side, cityId, nowMs } = params;
  const [freshPair, freshCity] = await Promise.all([
    deps.repository.findBorderPairById(pairId),
    deps.repository.findCityById(cityId),
  ]);
  if (freshCity?.status !== 'active') return false;
  const freshPort = freshPair?.ports[kind];
  if (!freshPort) return false;
  const freshSide = getSideDoc(freshPort, side);
  if (
    freshSide.state !== 'running' ||
    freshSide.matched === true ||
    freshSide.deadline == null ||
    !isDeadlineExpiredAfterGrace(freshSide.deadline, nowMs)
  ) {
    return false;
  }

  const began = await deps.repository.beginCityEndTransaction(cityId, 'border_deadline', nowMs);
  if (!began) return false;
  await deps.ops.enqueueCityEndJob(cityId, 'border_deadline');
  return true;
}

function dispatchDuePortSideAction(
  deps: CityTickDeps,
  sideParams: TickSideParams,
  ourDoc: BorderPortSideDoc,
  deadlinePaused: boolean,
): Promise<boolean> {
  if (ourDoc.state === 'frozen') return handleFrozenPortInTick(sideParams);
  if (ourDoc.state === 'waiting' || ourDoc.state === 'queued') {
    return handleWaitingOrQueuedPortInTick(sideParams);
  }
  const expired =
    ourDoc.state === 'running' &&
    !deadlinePaused &&
    ourDoc.deadline != null &&
    isDeadlineExpiredAfterGrace(ourDoc.deadline, sideParams.nowMs);
  if (!expired) return Promise.resolve(false);
  return handleExpiredRunningPortInTick({
    deps,
    pairId: sideParams.pair.id,
    kind: sideParams.kind,
    side: sideParams.side,
    cityId: sideParams.city.id,
    nowMs: sideParams.nowMs,
  });
}

async function loadDueSideContext(
  repository: CityRepository,
  pairId: string,
  kind: BorderPortKind,
  side: 'a' | 'b',
) {
  const pair = await repository.findBorderPairById(pairId);
  if (!pair) return null;
  const port = pair.ports[kind];
  const ourCityId = side === 'a' ? pair.city_a : pair.city_b;
  if (!port || !ourCityId) return null;

  const otherCityId = side === 'a' ? pair.city_b : pair.city_a;
  const [city, neighborCity] = await Promise.all([
    repository.findCityById(ourCityId),
    otherCityId ? repository.findCityById(otherCityId) : Promise.resolve(null),
  ]);
  return city?.status === 'active' ? { pair, port, city, neighborCity } : null;
}

async function processDuePortSide(params: {
  deps: CityTickDeps;
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  deadlinePaused: boolean;
  nowMs: number;
}): Promise<boolean> {
  const { deps, pairId, kind, side, deadlinePaused, nowMs } = params;
  const loaded = await loadDueSideContext(deps.repository, pairId, kind, side);
  if (!loaded) return false;
  return dispatchDuePortSideAction(
    deps,
    {
      repository: deps.repository,
      pair: loaded.pair,
      kind,
      side,
      city: loaded.city,
      neighborCity: loaded.neighborCity,
      nowMs,
    },
    getSideDoc(loaded.port, side),
    deadlinePaused,
  );
}

async function processSingleDuePair(
  deps: CityTickDeps,
  pairId: string,
  deadlinePaused: boolean,
  nowMs: number,
): Promise<number> {
  let processed = 0;
  for (const kind of ['highway', 'rail'] as const) {
    for (const side of ['a', 'b'] as const) {
      if (await processDuePortSide({ deps, pairId, kind, side, deadlinePaused, nowMs })) {
        processed += 1;
      }
    }
  }
  return processed;
}

/** `tick` 第 1 步：补回暂停时长并按 `next_due_at` 扫描推进接口期限（完工、超时、启动、宽限到期）。 */
export async function executeBorderDeadlinesTick(
  deps: CityTickDeps,
  input: BorderDeadlinesTickInput,
): Promise<BorderDeadlinesTickOutcome> {
  let processedDeadlines = 0;
  if (input.resumeDeltaMs > 0) {
    processedDeadlines += await extendAllRunningBorderDeadlines(
      deps.repository,
      input.resumeDeltaMs,
      input.nowMs,
    );
  }
  const duePairs = await deps.repository.listDueBorderPairs(input.nowMs, MAX_DUE_PAIRS_PER_TICK);
  for (const pair of duePairs) {
    if (deps.now() >= input.budgetDeadlineMs) break;
    processedDeadlines += await processSingleDuePair(
      deps,
      pair.id,
      input.deadlinePaused,
      input.nowMs,
    );
  }
  return { processedDeadlines };
}

function clearEndedSideFields(sideDoc: BorderPortSideDoc): boolean {
  if (sideDoc.head === 'none' && (sideDoc.state ?? 'none') === 'none') return false;
  sideDoc.head = 'none';
  sideDoc.head_since = null;
  sideDoc.matched = false;
  sideDoc.state = 'none';
  sideDoc.since = null;
  sideDoc.deadline = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.last_remaining = null;
  sideDoc.split_strikes = 0;
  sideDoc.connect_construction = null;
  sideDoc.connect_finish = null;
  sideDoc.cancelled_construction = null;
  return true;
}

function cleanNeighborPortOnCityEnd(params: {
  pairId: string;
  kind: BorderPortKind;
  otherSide: 'a' | 'b';
  port: BorderPortDoc;
  neighborCity: CityDoc | null;
}): { changed: boolean; clearNeighborRunning: RunningPortRef | null } {
  const neighborDoc = getSideDoc(params.port, params.otherSide);
  let changed = false;
  if (neighborDoc.connect_construction != null) {
    neighborDoc.cancelled_construction = neighborDoc.connect_construction;
    neighborDoc.connect_construction = null;
    neighborDoc.connect_finish = null;
    neighborDoc.freeze_until = null;
    neighborDoc.remaining = null;
    changed = true;
  }
  if (neighborDoc.state && neighborDoc.state !== 'none') {
    neighborDoc.state = 'none';
    neighborDoc.deadline = null;
    neighborDoc.freeze_until = null;
    neighborDoc.remaining = null;
    neighborDoc.since = null;
    neighborDoc.notified = 0;
    changed = true;
  }
  const neighborRef: RunningPortRef = {
    pairId: params.pairId,
    kind: params.kind,
    side: params.otherSide,
  };
  const clearNeighborRunning =
    params.neighborCity?.status === 'active' &&
    isSameRunningPortRef(params.neighborCity.running_port, neighborRef)
      ? params.neighborCity.running_port
      : null;
  if (clearNeighborRunning) changed = true;
  return { changed, clearNeighborRunning };
}

function clearEndedCityIdOnPair(
  pair: BorderPairDoc,
  endedSide: 'a' | 'b',
  endedCityId: string,
): boolean {
  if (endedSide === 'a' && pair.city_a === endedCityId) {
    pair.city_a = null;
    return true;
  }
  if (endedSide === 'b' && pair.city_b === endedCityId) {
    pair.city_b = null;
    return true;
  }
  return false;
}

function cleanEndedPairForNeighbor(params: {
  pair: BorderPairDoc;
  endedCity: CityDoc;
  endedSide: 'a' | 'b';
  neighborCity: CityDoc | null;
  nowMs: number;
}): {
  nextPair: BorderPairDoc;
  changed: boolean;
  clearNeighborRunning: RunningPortRef | null;
} {
  const { pair, endedCity, endedSide, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  const otherSide = otherSideOf(endedSide);
  let changed = clearEndedCityIdOnPair(nextPair, endedSide, endedCity.id);
  let clearNeighborRunning: RunningPortRef | null = null;

  for (const kind of ['highway', 'rail'] as const) {
    const port = nextPair.ports[kind];
    if (!port) continue;
    const endedChanged = clearEndedSideFields(getSideDoc(port, endedSide));
    const nRes = cleanNeighborPortOnCityEnd({
      pairId: pair.id,
      kind,
      otherSide,
      port,
      neighborCity,
    });
    changed = changed || endedChanged || nRes.changed;
    clearNeighborRunning = nRes.clearNeighborRunning ?? clearNeighborRunning;
  }

  const cityA = endedSide === 'a' ? null : neighborCity;
  const cityB = endedSide === 'b' ? null : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);
  if (changed) nextPair.version = pair.version + 1;
  return { nextPair, changed, clearNeighborRunning };
}

function buildNeighborEndedNotice(
  endedCity: CityDoc,
  activeNeighbor: CityDoc | null,
  nowMs: number,
) {
  if (!activeNeighbor) return null;
  return {
    mail: buildNoticeMail({
      id: `neighbor_ended_${endedCity.id}_${activeNeighbor.id}`,
      recipientCity: activeNeighbor,
      kind: 'neighbor_ended',
      payload: {
        endedCityId: endedCity.id,
        endedCityName: endedCity.name,
        slotId: endedCity.slot_id,
        reason: endedCity.end_reason ?? 'ended',
      },
      nowMs,
    }),
    recipientCityId: activeNeighbor.id,
  };
}

async function commitCleanedEndPair(params: {
  deps: CityTickDeps;
  pair: BorderPairDoc;
  cleaned: ReturnType<typeof cleanEndedPairForNeighbor>;
  activeNeighbor: CityDoc | null;
  noticeMail: ReturnType<typeof buildNeighborEndedNotice>;
  nowMs: number;
}): Promise<boolean> {
  const { deps, pair, cleaned, activeNeighbor, noticeMail, nowMs } = params;
  if (!cleaned.changed) {
    if (noticeMail) {
      await deps.repository.deliverMoveInMailIdempotent(
        noticeMail.mail,
        noticeMail.recipientCityId,
      );
    }
    return true;
  }
  const res = await deps.repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair: cleaned.nextPair,
    notifyCityIds: activeNeighbor ? [activeNeighbor.id] : [],
    noticeMail,
    runningPortUpdate:
      activeNeighbor && cleaned.clearNeighborRunning
        ? {
            targetCityId: activeNeighbor.id,
            expectedRunningPort: cleaned.clearNeighborRunning,
            nextRunningPort: null,
          }
        : null,
  });
  if (res.status !== 'committed') return false;
  if (activeNeighbor && cleaned.clearNeighborRunning) {
    await promoteNextQueuedPortForCity(deps.repository, activeNeighbor.id, nowMs);
  }
  return true;
}

async function cleanupSinglePairAttempt(params: {
  deps: CityTickDeps;
  pairId: string;
  endedCity: CityDoc;
  nowMs: number;
}): Promise<boolean> {
  const { deps, pairId, endedCity, nowMs } = params;
  const pair = await deps.repository.findBorderPairById(pairId);
  if (!pair) return true;
  const endedSide: 'a' | 'b' | null =
    pair.slot_a === endedCity.slot_id ? 'a' : pair.slot_b === endedCity.slot_id ? 'b' : null;
  if (!endedSide) return true;
  const neighborCityId = endedSide === 'a' ? pair.city_b : pair.city_a;
  const neighborCity = neighborCityId ? await deps.repository.findCityById(neighborCityId) : null;
  const activeNeighbor = neighborCity?.status === 'active' ? neighborCity : null;
  const noticeMail = buildNeighborEndedNotice(endedCity, activeNeighbor, nowMs);
  const cleaned = cleanEndedPairForNeighbor({ pair, endedCity, endedSide, neighborCity, nowMs });
  return commitCleanedEndPair({ deps, pair, cleaned, activeNeighbor, noticeMail, nowMs });
}

async function cleanupSinglePairForCityEnd(params: {
  deps: CityTickDeps;
  pairId: string;
  endedCity: CityDoc;
  nowMs: number;
}): Promise<void> {
  for (let attempt = 0; attempt < MAX_SYSTEM_TX_RETRIES; attempt += 1) {
    if (await cleanupSinglePairAttempt(params)) return;
  }
}

async function removeEndedCityVerifiedFile(
  verifiedStorage: VerifiedDataStorage,
  fileId: string | null,
): Promise<void> {
  if (!fileId) return;
  try {
    await verifiedStorage.remove(fileId);
  } catch {
    // 文件已删或云存储瞬时错误不阻断归档历史城市。
  }
}

async function collectAllCityEndPairIds(deps: CityTickDeps, city: CityDoc): Promise<string[]> {
  const [adjacentSlots, linkedPairs] = await Promise.all([
    deps.world.getAdjacentSlots(city.slot_id),
    deps.repository.listBorderPairsByCity(city.id),
  ]);
  const pairIds = new Set<string>(linkedPairs.map((p) => p.id));
  for (const adj of adjacentSlots) {
    pairIds.add(makeOrderedPairId(city.slot_id, adj.id));
  }
  return Array.from(pairIds);
}

/** `job_queue` 的 `city_end` 完整 6 步可重入清理任务（data-model.md §8）。 */
export async function executeCityEndJob(
  deps: CityTickDeps,
  cityId: string,
  endReason: string,
): Promise<void> {
  const initialCity = await deps.repository.findCityById(cityId);
  if (!initialCity || initialCity.status === 'history') return;
  const nowMs = deps.now();

  if (initialCity.status === 'active') {
    await deps.repository.beginCityEndTransaction(cityId, endReason, nowMs);
  }
  const city = (await deps.repository.findCityById(cityId)) ?? initialCity;

  for (const pairId of await collectAllCityEndPairIds(deps, city)) {
    await cleanupSinglePairForCityEnd({ deps, pairId, endedCity: city, nowMs });
  }

  const slotBeforeRelease = (await deps.world.getSlotContext(city.slot_id))?.slot ?? null;
  await deps.repository.releaseEndedCitySlotAndPlayer({
    cityId: city.id,
    slotId: city.slot_id,
    playerId: city.player_id,
  });
  if (slotBeforeRelease?.city_id === city.id) {
    await deps.world.onCityEnded(city.region_id);
  }

  await removeEndedCityVerifiedFile(deps.verifiedStorage, city.verified_file);
  await deps.repository.markCityHistory(city.id);
}

function tryBuildBorderNotifyCandidate(params: {
  pair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  cityById: ReadonlyMap<string, CityDoc>;
  maxDeadlineMs: number;
}): BorderDeadlineNotifyCandidate | null {
  const doc = getSideDoc(params.port, params.side);
  if (doc.state !== 'running' || doc.deadline == null || doc.deadline > params.maxDeadlineMs) {
    return null;
  }
  const cityId = params.side === 'a' ? params.pair.city_a : params.pair.city_b;
  const city = cityId ? params.cityById.get(cityId) : undefined;
  if (city?.status !== 'active') return null;
  return {
    playerId: city.player_id,
    cityId: city.id,
    cityName: city.name,
    pairId: params.pair.id,
    kind: params.kind,
    side: params.side,
    deadline: doc.deadline,
    notified: doc.notified ?? 0,
  };
}

function collectBorderCandidatesFromPair(params: {
  pair: BorderPairDoc;
  cityById: ReadonlyMap<string, CityDoc>;
  maxDeadlineMs: number;
  out: BorderDeadlineNotifyCandidate[];
}): void {
  for (const kind of ['highway', 'rail'] as const) {
    const port = params.pair.ports[kind];
    if (!port) continue;
    for (const side of ['a', 'b'] as const) {
      const candidate = tryBuildBorderNotifyCandidate({
        pair: params.pair,
        kind,
        side,
        port,
        cityById: params.cityById,
        maxDeadlineMs: params.maxDeadlineMs,
      });
      if (candidate) params.out.push(candidate);
    }
  }
}

async function buildBorderNotifyCandidates(
  repository: CityRepository,
  runningPairs: readonly BorderPairDoc[],
  maxDeadlineMs: number,
): Promise<BorderDeadlineNotifyCandidate[]> {
  const runningCityIds = new Set<string>();
  for (const pair of runningPairs) {
    if (pair.city_a) runningCityIds.add(pair.city_a);
    if (pair.city_b) runningCityIds.add(pair.city_b);
  }
  const runningCities =
    runningCityIds.size > 0 ? await repository.findCitiesByIds(Array.from(runningCityIds)) : [];
  const cityById = new Map<string, CityDoc>(runningCities.map((c) => [c.id, c]));

  const out: BorderDeadlineNotifyCandidate[] = [];
  for (const pair of runningPairs) {
    collectBorderCandidatesFromPair({ pair, cityById, maxDeadlineMs, out });
  }
  return out;
}

/** 扫描每小时通知任务所需的保护期提醒、线头期限与破产保护候选集合。 */
export async function loadHourlyNotificationWorkFromCity(
  repository: CityRepository,
  nowMs: number,
): Promise<HourlyNotificationWork> {
  const maxBorderDeadlineMs = nowMs + NOTIFY_BORDER_WINDOW_MS;
  const [protectionCities, runningPairs, bankruptCities] = await Promise.all([
    repository.listActiveCitiesWithProtectionEndingSoon(nowMs, DAY_MS),
    repository.listRunningBorderPairs(maxBorderDeadlineMs + HOUR_MS),
    repository.listActiveCitiesWithBankruptDeadlineBefore(nowMs + NOTIFY_BANKRUPT_WINDOW_MS, nowMs),
  ]);

  const protectionEndingCities: ProtectionEndingCandidate[] = protectionCities.map((c) => ({
    playerId: c.player_id,
    cityId: c.id,
    protectedUntil: c.protected_until,
  }));
  const borderCandidates = await buildBorderNotifyCandidates(
    repository,
    runningPairs,
    maxBorderDeadlineMs,
  );
  const bankruptCandidates: BankruptDeadlineNotifyCandidate[] = bankruptCities
    .filter((c) => c.bankrupt_deadline != null)
    .map((c) => ({
      playerId: c.player_id,
      cityId: c.id,
      cityName: c.name,
      deadline: c.bankrupt_deadline ?? nowMs,
    }));

  return {
    protectionEndingCities,
    borderCandidates,
    bankruptCandidates,
    markBorderNotified: (pairId, side, kind, notifiedDay) =>
      repository.markBorderPortNotified({ pairId, side, kind, notifiedDay }),
    markBankruptNotified: (cityId) => repository.markCityBankruptNotified(cityId),
  };
}
