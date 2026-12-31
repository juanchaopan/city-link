import { buildViolatedCityDisplayName, type BorderPortKind } from '@city-link/protocol';
import {
  evaluateBorderPortMatch,
  isConnectHeadAllowedForNeighbor,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  type BorderPortConnectivityQuery,
} from '@city-link/sim';
import type { IdentityService } from '../../identity';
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
  ResolveLineHeadMailSpec,
  RunningPortRef,
  RunningPortUpdate,
  VerifiedDataStorage,
} from '../repository/city-repository';
import { clearSideDeadlineFields } from './city-border-demolish';
import {
  applyPortSideConnected,
  applyPortSideStarted,
  applyPortSideUnfrozen,
  buildLegacyStubStartedMailIfNeeded,
  buildNoticeMail,
  evaluateSideDeadlineStart,
  getSideDoc,
  isSameRunningPortRef,
  loadVerifiedStateOrEmpty,
  makeLineHeadMailId,
  otherSideOf,
  promoteNextQueuedPortForCity,
  recomputePairNextDueAt,
  recomputePairNextDueAtForSide,
  resolvePairRecipientEdge,
} from './city-border-helpers';

const MAX_DUE_PAIRS_PER_TICK = 50;
const MAX_SYSTEM_TX_RETRIES = 4;
const HOUR_MS = 3_600_000;
const NOTIFY_BORDER_WINDOW_MS = 7 * DAY_MS;
const NOTIFY_BANKRUPT_WINDOW_MS = 12 * HOUR_MS;

export interface CityTickDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  identity?: Pick<IdentityService, 'findPlayerById'>;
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

async function loadCitiesMapForPairs(
  repository: CityRepository,
  pairs: readonly BorderPairDoc[],
): Promise<Map<string, CityDoc>> {
  const cityIds = new Set<string>();
  for (const pair of pairs) {
    if (pair.city_a) cityIds.add(pair.city_a);
    if (pair.city_b) cityIds.add(pair.city_b);
  }
  const cities = cityIds.size > 0 ? await repository.findCitiesByIds(Array.from(cityIds)) : [];
  return new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
}

async function resolvePairCitiesForExtend(
  repository: CityRepository,
  pair: BorderPairDoc,
  cityById: ReadonlyMap<string, CityDoc>,
  useCache: boolean,
): Promise<[CityDoc | null, CityDoc | null]> {
  if (useCache) {
    return [
      pair.city_a ? (cityById.get(pair.city_a) ?? null) : null,
      pair.city_b ? (cityById.get(pair.city_b) ?? null) : null,
    ];
  }
  return Promise.all([
    pair.city_a ? repository.findCityById(pair.city_a) : Promise.resolve(null),
    pair.city_b ? repository.findCityById(pair.city_b) : Promise.resolve(null),
  ]);
}

async function extendSingleRunningPairWithRetry(params: {
  repository: CityRepository;
  initialPair: BorderPairDoc;
  cityById: ReadonlyMap<string, CityDoc>;
  deltaMs: number;
  pausedAt: number;
  nowMs: number;
}): Promise<'extended' | 'skipped' | 'exhausted'> {
  const { repository, initialPair, cityById, deltaMs, pausedAt, nowMs } = params;
  for (let attempt = 0; attempt < MAX_SYSTEM_TX_RETRIES; attempt += 1) {
    const pair = attempt === 0 ? initialPair : await repository.findBorderPairById(initialPair.id);
    if (!pair || pair.last_resume_paused_at === pausedAt) return 'skipped';
    const nextPair = structuredClone(pair);
    if (!addDeltaToRunningSides(nextPair, deltaMs)) return 'skipped';

    const [cityA, cityB] = await resolvePairCitiesForExtend(
      repository,
      pair,
      cityById,
      attempt === 0,
    );
    nextPair.last_resume_paused_at = pausedAt;
    nextPair.version = pair.version + 1;
    nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);
    const res = await repository.updateBorderPairSystemTx({
      pairId: pair.id,
      expectedVersion: pair.version,
      nextPair,
    });
    if (res.status === 'committed') return 'extended';
  }
  return 'exhausted';
}

async function extendAllRunningBorderDeadlines(params: {
  repository: CityRepository;
  deltaMs: number;
  pausedAt: number | null;
  nowMs: number;
  budgetDeadlineMs: number;
  nowFn: () => number;
}): Promise<{ extended: number; completed: boolean }> {
  const { repository, deltaMs, pausedAt, nowMs, budgetDeadlineMs, nowFn } = params;
  if (deltaMs <= 0 || pausedAt === null) return { extended: 0, completed: true };
  const allPairs = await repository.listRunningBorderPairs();
  const pendingPairs = allPairs.filter((pair) => pair.last_resume_paused_at !== pausedAt);
  if (pendingPairs.length === 0) return { extended: 0, completed: true };
  const cityById = await loadCitiesMapForPairs(repository, pendingPairs);
  let extended = 0;
  let allCompleted = true;
  for (const pair of pendingPairs) {
    if (nowFn() >= budgetDeadlineMs) {
      return { extended, completed: false };
    }
    const outcome = await extendSingleRunningPairWithRetry({
      repository,
      initialPair: pair,
      cityById,
      deltaMs,
      pausedAt,
      nowMs,
    });
    if (outcome === 'extended') extended += 1;
    else if (outcome === 'exhausted') allCompleted = false;
  }
  return { extended, completed: allCompleted };
}

interface TickSideParams {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  pair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  city: CityDoc;
  neighborCity: CityDoc | null;
  cityById: Map<string, CityDoc>;
  nowMs: number;
}

interface TickSideOutcome {
  acted: boolean;
  nextPair?: BorderPairDoc;
}

const NO_TICK_ACTION: TickSideOutcome = { acted: false };

async function buildOtherPortQueriesForTick(
  params: TickSideParams,
): Promise<BorderPortConnectivityQuery[]> {
  const pairs = await params.repository.listBorderPairsByCity(params.city.id);
  const queries: BorderPortConnectivityQuery[] = [];
  for (const item of pairs) {
    const ourSide: 'a' | 'b' | null =
      item.slot_a === params.city.slot_id ? 'a' : item.slot_b === params.city.slot_id ? 'b' : null;
    if (!ourSide) continue;
    const edge = await resolvePairRecipientEdge(params.world, item, ourSide);
    if (!edge) continue;
    for (const k of ['highway', 'rail'] as const) {
      if (item.id === params.pair.id && k === params.kind) continue;
      const p = item.ports[k];
      if (!p) continue;
      const otherDoc = getSideDoc(p, otherSideOf(ourSide));
      queries.push({
        pairId: item.id,
        edge,
        cell: p.cell,
        kind: k,
        neighborHasHead: otherDoc.head !== 'none',
        neighborMatched: Boolean(otherDoc.matched),
      });
    }
  }
  return queries;
}

function isFrozenDetectedHeadValid(
  kind: BorderPortKind,
  detectedHead: BorderPortSideDoc['head'],
  ourDoc: BorderPortSideDoc,
  otherDoc: BorderPortSideDoc,
): boolean {
  if (detectedHead === 'none') return false;
  if (otherDoc.head !== 'none') {
    return isConnectHeadAllowedForNeighbor(kind, detectedHead, otherDoc.head);
  }
  return detectedHead === ourDoc.head || detectedHead === kind;
}

async function isFrozenCorridorMatchedInTick(
  params: TickSideParams,
  verifiedState: Awaited<ReturnType<typeof loadVerifiedStateOrEmpty>>,
  target: BorderPortConnectivityQuery,
): Promise<boolean> {
  const otherQueries = await buildOtherPortQueriesForTick(params);
  if (otherQueries.length === 0) return false;
  const fullPass = evaluateBorderPortMatch({
    roads: verifiedState.roads,
    rails: verifiedState.rails,
    objects: verifiedState.objects,
    buildings: verifiedState.buildings,
    ports: [target, ...otherQueries],
    includeConstructing: true,
  }).ports[0];
  return Boolean(fullPass?.matched);
}

async function isFrozenPortPhysicallyValidInTick(params: TickSideParams): Promise<boolean> {
  const { city, pair, kind, side, verifiedStorage, world } = params;
  if (!city.verified_file) return true;
  const port = pair.ports[kind];
  const edge = port ? await resolvePairRecipientEdge(world, pair, side) : null;
  if (!port || !edge) return false;
  const verifiedState = await loadVerifiedStateOrEmpty(verifiedStorage, city);
  const ourDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  const target: BorderPortConnectivityQuery = {
    pairId: pair.id,
    edge,
    cell: port.cell,
    kind,
    neighborHasHead: otherDoc.head !== 'none',
    neighborMatched: Boolean(otherDoc.matched),
  };
  const firstPass = evaluateBorderPortMatch({
    roads: verifiedState.roads,
    rails: verifiedState.rails,
    objects: verifiedState.objects,
    buildings: verifiedState.buildings,
    ports: [target],
    includeConstructing: true,
  }).ports[0];
  if (!firstPass || !isFrozenDetectedHeadValid(kind, firstPass.detectedHead, ourDoc, otherDoc)) {
    return false;
  }
  if (firstPass.matched) return true;
  return (
    firstPass.detectedHead === kind && isFrozenCorridorMatchedInTick(params, verifiedState, target)
  );
}

async function applyCommittedTickPortEffects(params: {
  repository: CityRepository;
  world: WorldService;
  city: CityDoc;
  cityById: Map<string, CityDoc>;
  runningPortUpdate: RunningPortUpdate | null;
  promoteCityId: string | null;
  nowMs: number;
}): Promise<void> {
  const { repository, world, city, cityById, runningPortUpdate, promoteCityId, nowMs } = params;
  if (runningPortUpdate) {
    cityById.set(city.id, { ...city, running_port: runningPortUpdate.nextRunningPort });
  }
  if (promoteCityId) {
    await promoteNextQueuedPortForCity(repository, promoteCityId, nowMs, world);
    const refreshed = await repository.findCityById(city.id);
    if (refreshed) cityById.set(city.id, refreshed);
  }
}

async function completeFrozenPortInTick(params: TickSideParams): Promise<TickSideOutcome> {
  const { repository, world, pair, kind, side, city, neighborCity, cityById, nowMs } = params;
  if (!(await isFrozenPortPhysicallyValidInTick(params))) {
    return unfreezeTimedOutPortInTick(params, true);
  }
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return NO_TICK_ACTION;

  const neighborEdge =
    neighborCity?.status === 'active'
      ? await resolvePairRecipientEdge(world, pair, otherSideOf(side))
      : null;
  const effects = applyPortSideConnected({
    pairId: pair.id,
    kind,
    side,
    port: nextPort,
    city,
    neighborCity,
    neighborEdge,
    noticeSuffix: String(nowMs),
    nowMs,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(nextPair, side, city, neighborCity, nowMs);

  const notifyCityIds = neighborCity?.status === 'active' ? [city.id, neighborCity.id] : [city.id];
  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds,
    resolveLineHeadMail: effects.resolveLineHeadMail,
    noticeMail: effects.noticeMail,
    runningPortUpdate: effects.runningPortUpdate,
  });
  if (res.status !== 'committed') return NO_TICK_ACTION;
  await applyCommittedTickPortEffects({
    repository,
    world,
    city,
    cityById,
    runningPortUpdate: effects.runningPortUpdate,
    promoteCityId: effects.promoteCityId,
    nowMs,
  });
  return { acted: true, nextPair: res.pair };
}

async function unfreezeTimedOutPortInTick(
  params: TickSideParams,
  clearHead = false,
): Promise<TickSideOutcome> {
  const { repository, world, pair, kind, side, city, neighborCity, cityById, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return NO_TICK_ACTION;
  const unfrozen = applyPortSideUnfrozen({
    pairId: pair.id,
    kind,
    side,
    port: nextPort,
    city,
    neighborCity,
    nowMs,
    clearHead,
  });
  if (!unfrozen.changed) return NO_TICK_ACTION;
  nextPair.next_due_at = recomputePairNextDueAtForSide(nextPair, side, city, neighborCity, nowMs);

  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
    lineHeadMail: unfrozen.effects.lineHeadMail,
    resolveLineHeadMail: unfrozen.effects.resolveLineHeadMail,
    runningPortUpdate: unfrozen.effects.runningPortUpdate,
  });
  if (res.status !== 'committed') return NO_TICK_ACTION;
  if (unfrozen.effects.runningPortUpdate) {
    cityById.set(city.id, {
      ...city,
      running_port: unfrozen.effects.runningPortUpdate.nextRunningPort,
    });
  }
  if (unfrozen.effects.promoteCityId) {
    await promoteNextQueuedPortForCity(repository, unfrozen.effects.promoteCityId, nowMs, world);
    const refreshed = await repository.findCityById(city.id);
    if (refreshed) cityById.set(city.id, refreshed);
  }
  return { acted: true, nextPair: res.pair };
}

async function handleFrozenPortInTick(params: TickSideParams): Promise<TickSideOutcome> {
  const port = params.pair.ports[params.kind];
  if (!port) return NO_TICK_ACTION;
  const ourDoc = getSideDoc(port, params.side);
  if (ourDoc.state !== 'frozen') return NO_TICK_ACTION;
  if (ourDoc.connect_finish != null && params.nowMs >= ourDoc.connect_finish) {
    return completeFrozenPortInTick(params);
  }
  if (ourDoc.freeze_until != null && params.nowMs >= ourDoc.freeze_until) {
    return unfreezeTimedOutPortInTick(params);
  }
  return NO_TICK_ACTION;
}

async function commitStartedPortInTick(
  params: TickSideParams & { startAt: number; otherDoc: BorderPortSideDoc },
): Promise<TickSideOutcome> {
  const {
    repository,
    world,
    pair,
    kind,
    side,
    city,
    neighborCity,
    cityById,
    nowMs,
    startAt,
    otherDoc,
  } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return NO_TICK_ACTION;
  const started = applyPortSideStarted({
    pairId: pair.id,
    kind,
    side,
    cell: nextPort.cell,
    sideDoc: getSideDoc(nextPort, side),
    targetCity: city,
    startAt,
    nowMs,
  });
  const edge = await resolvePairRecipientEdge(world, pair, side);
  nextPair.next_due_at = recomputePairNextDueAtForSide(nextPair, side, city, neighborCity, nowMs);

  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
    lineHeadMail: started.lineHeadMail,
    noticeMail: buildLegacyStubStartedMailIfNeeded({
      pairId: pair.id,
      side,
      kind,
      cell: nextPort.cell,
      deadline: started.deadline,
      edge,
      city,
      otherDoc,
      nowMs,
    }),
    runningPortUpdate: started.runningPortUpdate,
  });
  if (res.status !== 'committed') return NO_TICK_ACTION;
  if (started.runningPortUpdate) {
    cityById.set(city.id, { ...city, running_port: started.runningPortUpdate.nextRunningPort });
  }
  return { acted: true, nextPair: res.pair };
}

async function updateWaitingStateOnlyInTick(
  params: TickSideParams,
  nextState: 'waiting' | 'queued',
): Promise<TickSideOutcome> {
  const { repository, pair, kind, side, city, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return NO_TICK_ACTION;
  getSideDoc(nextPort, side).state = nextState;
  nextPair.next_due_at = recomputePairNextDueAtForSide(nextPair, side, city, neighborCity, nowMs);
  const res = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair,
    notifyCityIds: [city.id],
  });
  return res.status === 'committed' ? { acted: true, nextPair: res.pair } : NO_TICK_ACTION;
}

async function handleWaitingOrQueuedPortInTick(params: TickSideParams): Promise<TickSideOutcome> {
  const { pair, kind, side, city, neighborCity, nowMs } = params;
  const port = pair.ports[kind];
  if (!port) return NO_TICK_ACTION;
  const ourDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  if (ourDoc.state !== 'waiting' && ourDoc.state !== 'queued') return NO_TICK_ACTION;
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (!requesting) return NO_TICK_ACTION;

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
  if (startRes.state === ourDoc.state) return NO_TICK_ACTION;
  return updateWaitingStateOnlyInTick(params, startRes.state);
}

interface HealedPairMutations {
  cleaned: boolean;
  runningUpdates: RunningPortUpdate[];
  resolveMails: ResolveLineHeadMailSpec[];
  notifyCityIds: Set<string>;
  promoteCityIds: Set<string>;
}

function isStaleDueSideForHeal(params: {
  port: BorderPortDoc;
  sideDoc: BorderPortSideDoc;
  otherDoc: BorderPortSideDoc;
  targetCity: CityDoc | null;
  neighborCity: CityDoc | null;
}): boolean {
  const { port, sideDoc, otherDoc, targetCity, neighborCity } = params;
  if (!isActionableDueState(sideDoc.state)) return false;
  if (targetCity?.status !== 'active') return true;
  if (sideDoc.matched === true) return true;
  return !isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
}

function healSingleStaleSideOnPair(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  targetCity: CityDoc | null;
  neighborCity: CityDoc | null;
  nowMs: number;
  acc: HealedPairMutations;
}): void {
  const { pairId, kind, side, port, targetCity, neighborCity, nowMs, acc } = params;
  const sideDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  if (!isStaleDueSideForHeal({ port, sideDoc, otherDoc, targetCity, neighborCity })) return;
  clearSideDeadlineFields(sideDoc, true);
  acc.cleaned = true;
  if (targetCity?.status !== 'active') return;
  acc.notifyCityIds.add(targetCity.id);
  acc.resolveMails.push({
    mailId: makeLineHeadMailId(pairId, side, kind),
    cityId: targetCity.id,
    nowMs,
  });
  const ref: RunningPortRef = { pairId, kind, side };
  if (isSameRunningPortRef(targetCity.running_port, ref)) {
    acc.runningUpdates.push({
      targetCityId: targetCity.id,
      expectedRunningPort: targetCity.running_port,
      nextRunningPort: null,
    });
    acc.promoteCityIds.add(targetCity.id);
  }
}

function collectHealedPairMutations(
  nextPair: BorderPairDoc,
  cityA: CityDoc | null,
  cityB: CityDoc | null,
  nowMs: number,
): HealedPairMutations {
  const acc: HealedPairMutations = {
    cleaned: false,
    runningUpdates: [],
    resolveMails: [],
    notifyCityIds: new Set<string>(),
    promoteCityIds: new Set<string>(),
  };
  for (const kind of ['highway', 'rail'] as const) {
    const port = nextPair.ports[kind];
    if (!port) continue;
    healSingleStaleSideOnPair({
      pairId: nextPair.id,
      kind,
      side: 'a',
      port,
      targetCity: cityA,
      neighborCity: cityB,
      nowMs,
      acc,
    });
    healSingleStaleSideOnPair({
      pairId: nextPair.id,
      kind,
      side: 'b',
      port,
      targetCity: cityB,
      neighborCity: cityA,
      nowMs,
      acc,
    });
  }
  return acc;
}

async function promoteHealedCitiesInTick(
  deps: CityTickDeps,
  promoteCityIds: ReadonlySet<string>,
  cityById: Map<string, CityDoc>,
  nowMs: number,
): Promise<void> {
  for (const promoteCityId of promoteCityIds) {
    await promoteNextQueuedPortForCity(deps.repository, promoteCityId, nowMs, deps.world);
    const refreshed = await deps.repository.findCityById(promoteCityId);
    if (refreshed) cityById.set(promoteCityId, refreshed);
  }
}

function loadPairCitiesFresh(
  repository: CityRepository,
  pair: BorderPairDoc,
): Promise<[CityDoc | null, CityDoc | null]> {
  return Promise.all([
    pair.city_a ? repository.findCityById(pair.city_a) : Promise.resolve(null),
    pair.city_b ? repository.findCityById(pair.city_b) : Promise.resolve(null),
  ]);
}

async function healStaleDuePairInTick(params: {
  deps: CityTickDeps;
  pairId: string;
  cityById: Map<string, CityDoc>;
  nowMs: number;
}): Promise<TickSideOutcome> {
  const { deps, pairId, cityById, nowMs } = params;
  const latestPair = await deps.repository.findBorderPairById(pairId);
  if (!latestPair) return { acted: true };
  const [cityA, cityB] = await loadPairCitiesFresh(deps.repository, latestPair);
  const nextPair = structuredClone(latestPair);
  const acc = collectHealedPairMutations(nextPair, cityA, cityB, nowMs);
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);
  const dueChanged = (nextPair.next_due_at ?? null) !== (latestPair.next_due_at ?? null);
  if (!acc.cleaned && !dueChanged) return { acted: false, nextPair: latestPair };

  nextPair.version = latestPair.version + 1;
  const res = await deps.repository.updateBorderPairSystemTx({
    pairId: latestPair.id,
    expectedVersion: latestPair.version,
    nextPair,
    notifyCityIds: Array.from(acc.notifyCityIds),
    resolveLineHeadMails: acc.resolveMails,
    runningPortUpdate: acc.runningUpdates[0] ?? null,
    secondaryRunningPortUpdate: acc.runningUpdates[1] ?? null,
  });
  if (res.status !== 'committed') return NO_TICK_ACTION;
  await promoteHealedCitiesInTick(deps, acc.promoteCityIds, cityById, nowMs);
  return { acted: true, nextPair: res.pair };
}

function isRunningSideExpiredAndEligible(
  sideParams: TickSideParams,
  ourDoc: BorderPortSideDoc,
): boolean {
  return (
    sideParams.city.status === 'active' &&
    ourDoc.state === 'running' &&
    ourDoc.matched !== true &&
    ourDoc.deadline != null &&
    isDeadlineExpiredAfterGrace(ourDoc.deadline, sideParams.nowMs)
  );
}

function isExpiredSideStillRequested(sideParams: TickSideParams): boolean {
  const port = sideParams.pair.ports[sideParams.kind];
  if (!port) return false;
  const otherDoc = getSideDoc(port, otherSideOf(sideParams.side));
  return isNeighborRequestingUs({
    hasNeighborCity: sideParams.neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
}

async function handleExpiredRunningPortInTick(
  deps: CityTickDeps,
  sideParams: TickSideParams,
  ourDoc: BorderPortSideDoc,
): Promise<TickSideOutcome> {
  if (!isRunningSideExpiredAndEligible(sideParams, ourDoc) || ourDoc.deadline == null) {
    return NO_TICK_ACTION;
  }
  const heal = () =>
    healStaleDuePairInTick({
      deps,
      pairId: sideParams.pair.id,
      cityById: sideParams.cityById,
      nowMs: sideParams.nowMs,
    });
  if (!isExpiredSideStillRequested(sideParams)) return heal();

  const began = await deps.repository.beginCityEndTransaction(
    sideParams.city.id,
    'border_deadline',
    sideParams.nowMs,
    {
      pairId: sideParams.pair.id,
      kind: sideParams.kind,
      side: sideParams.side,
      minGraceExpiredAtMs: ourDoc.deadline + HOUR_MS,
    },
  );
  if (!began) {
    const latest = await deps.repository.findCityById(sideParams.city.id);
    if (latest?.status === 'ending') {
      await deps.ops.enqueueCityEndJob(latest.id, latest.end_reason ?? 'border_deadline');
    }
    return heal();
  }
  await deps.ops.enqueueCityEndJob(sideParams.city.id, 'border_deadline');
  sideParams.cityById.set(sideParams.city.id, {
    ...sideParams.city,
    status: 'ending',
    running_port: null,
  });
  const refreshedPair = await deps.repository.findBorderPairById(sideParams.pair.id);
  return { acted: true, nextPair: refreshedPair ?? sideParams.pair };
}

function dispatchDuePortSideAction(
  deps: CityTickDeps,
  sideParams: TickSideParams,
  ourDoc: BorderPortSideDoc,
  deadlinePaused: boolean,
): Promise<TickSideOutcome> {
  if (ourDoc.state === 'frozen') return handleFrozenPortInTick(sideParams);
  if (ourDoc.state === 'waiting' || ourDoc.state === 'queued') {
    return handleWaitingOrQueuedPortInTick(sideParams);
  }
  if (ourDoc.state === 'running' && !deadlinePaused) {
    return handleExpiredRunningPortInTick(deps, sideParams, ourDoc);
  }
  return Promise.resolve(NO_TICK_ACTION);
}

function isActionableDueState(state: BorderPortSideDoc['state']): boolean {
  return state === 'frozen' || state === 'waiting' || state === 'queued' || state === 'running';
}

async function processDuePortSide(params: {
  deps: CityTickDeps;
  pair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cityById: Map<string, CityDoc>;
  deadlinePaused: boolean;
  nowMs: number;
}): Promise<TickSideOutcome> {
  const { deps, pair, kind, side, cityById, deadlinePaused, nowMs } = params;
  const port = pair.ports[kind];
  if (!port) return NO_TICK_ACTION;
  const ourDoc = getSideDoc(port, side);
  if (!isActionableDueState(ourDoc.state)) return NO_TICK_ACTION;

  const ourCityId = side === 'a' ? pair.city_a : pair.city_b;
  const city = ourCityId ? cityById.get(ourCityId) : undefined;
  if (city?.status !== 'active') return NO_TICK_ACTION;
  const otherCityId = side === 'a' ? pair.city_b : pair.city_a;
  const neighborCity = otherCityId ? (cityById.get(otherCityId) ?? null) : null;

  return dispatchDuePortSideAction(
    deps,
    {
      repository: deps.repository,
      verifiedStorage: deps.verifiedStorage,
      world: deps.world,
      pair,
      kind,
      side,
      city,
      neighborCity,
      cityById,
      nowMs,
    },
    ourDoc,
    deadlinePaused,
  );
}

async function processSingleDuePair(params: {
  deps: CityTickDeps;
  initialPair: BorderPairDoc;
  cityById: Map<string, CityDoc>;
  deadlinePaused: boolean;
  nowMs: number;
}): Promise<number> {
  const { deps, cityById, deadlinePaused, nowMs } = params;
  let currentPair = params.initialPair;
  let processed = 0;
  for (const kind of ['highway', 'rail'] as const) {
    if (!currentPair.ports[kind]) continue;
    for (const side of ['a', 'b'] as const) {
      const outcome = await processDuePortSide({
        deps,
        pair: currentPair,
        kind,
        side,
        cityById,
        deadlinePaused,
        nowMs,
      });
      if (!outcome.acted) continue;
      processed += 1;
      if (outcome.nextPair) currentPair = outcome.nextPair;
    }
  }
  if (processed === 0 && currentPair.next_due_at != null && currentPair.next_due_at <= nowMs) {
    const healed = await healStaleDuePairInTick({
      deps,
      pairId: currentPair.id,
      cityById,
      nowMs,
    });
    if (healed.acted) processed += 1;
  }
  return processed;
}

async function healIdleCitiesQueuedPortsInTick(params: {
  deps: CityTickDeps;
  cityById: ReadonlyMap<string, CityDoc>;
  nowMs: number;
  budgetDeadlineMs: number;
}): Promise<number> {
  let promoted = 0;
  for (const city of params.cityById.values()) {
    if (params.deps.now() >= params.budgetDeadlineMs) break;
    if (city.status !== 'active' || city.running_port !== null) continue;
    if (
      await promoteNextQueuedPortForCity(
        params.deps.repository,
        city.id,
        params.nowMs,
        params.deps.world,
      )
    ) {
      promoted += 1;
    }
  }
  return promoted;
}

/** `tick` 第 1 步：补回暂停时长并按 `next_due_at` 扫描推进接口期限（完工、超时、启动、宽限到期）。 */
export async function executeBorderDeadlinesTick(
  deps: CityTickDeps,
  input: BorderDeadlinesTickInput,
): Promise<BorderDeadlinesTickOutcome> {
  let processedDeadlines = 0;
  let resumeCompleted = true;
  if (input.resumeDeltaMs > 0 && input.resumePausedAt !== null) {
    const resumeOutcome = await extendAllRunningBorderDeadlines({
      repository: deps.repository,
      deltaMs: input.resumeDeltaMs,
      pausedAt: input.resumePausedAt,
      nowMs: input.nowMs,
      budgetDeadlineMs: input.budgetDeadlineMs,
      nowFn: deps.now,
    });
    processedDeadlines += resumeOutcome.extended;
    resumeCompleted = resumeOutcome.completed;
  }
  const effectiveDeadlinePaused = input.deadlinePaused || !resumeCompleted;
  const duePairs = await deps.repository.listDueBorderPairs(input.nowMs, MAX_DUE_PAIRS_PER_TICK);
  const cityById = await loadCitiesMapForPairs(deps.repository, duePairs);
  for (const pair of duePairs) {
    if (deps.now() >= input.budgetDeadlineMs) break;
    processedDeadlines += await processSingleDuePair({
      deps,
      initialPair: pair,
      cityById,
      deadlinePaused: effectiveDeadlinePaused,
      nowMs: input.nowMs,
    });
  }
  processedDeadlines += await healIdleCitiesQueuedPortsInTick({
    deps,
    cityById,
    nowMs: input.nowMs,
    budgetDeadlineMs: input.budgetDeadlineMs,
  });
  return { processedDeadlines, resumeCompleted };
}

function hasAnyEndedSideFieldSet(sideDoc: BorderPortSideDoc): boolean {
  const nullableFields = [
    sideDoc.head_since,
    sideDoc.since,
    sideDoc.last_matched_at,
    sideDoc.last_remaining,
    sideDoc.deadline,
    sideDoc.freeze_until,
    sideDoc.remaining,
    sideDoc.connect_construction,
    sideDoc.connect_finish,
    sideDoc.cancelled_construction,
    sideDoc.cooldown_until,
  ];
  if (nullableFields.some((v) => v != null)) return true;
  if (sideDoc.head !== 'none' || (sideDoc.state ?? 'none') !== 'none') return true;
  return (
    Boolean(sideDoc.matched) || (sideDoc.split_strikes ?? 0) !== 0 || (sideDoc.notified ?? 0) !== 0
  );
}

function clearEndedSideFields(sideDoc: BorderPortSideDoc): boolean {
  if (!hasAnyEndedSideFieldSet(sideDoc)) return false;
  sideDoc.head = 'none';
  sideDoc.head_since = null;
  sideDoc.matched = false;
  sideDoc.since = null;
  sideDoc.last_matched_at = null;
  sideDoc.last_remaining = null;
  sideDoc.split_strikes = 0;
  sideDoc.state = 'none';
  sideDoc.deadline = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.notified = 0;
  sideDoc.connect_construction = null;
  sideDoc.connect_finish = null;
  sideDoc.cancelled_construction = null;
  sideDoc.cooldown_until = null;
  return true;
}

function clearNeighborDeadlineFields(neighborDoc: BorderPortSideDoc): boolean {
  const hasDeadlineFields =
    (neighborDoc.state ?? 'none') !== 'none' ||
    neighborDoc.deadline != null ||
    neighborDoc.freeze_until != null ||
    neighborDoc.remaining != null ||
    neighborDoc.since != null ||
    (neighborDoc.notified ?? 0) !== 0;
  if (!hasDeadlineFields) return false;
  neighborDoc.state = 'none';
  neighborDoc.deadline = null;
  neighborDoc.freeze_until = null;
  neighborDoc.remaining = null;
  neighborDoc.since = null;
  neighborDoc.notified = 0;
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
  if (neighborDoc.head === 'ramp' || neighborDoc.head === 'freight_station') {
    neighborDoc.head = 'none';
    neighborDoc.head_since = null;
    neighborDoc.matched = false;
    neighborDoc.split_strikes = 0;
    changed = true;
  }
  if (neighborDoc.connect_construction != null) {
    neighborDoc.cancelled_construction = neighborDoc.connect_construction;
    neighborDoc.connect_construction = null;
    neighborDoc.connect_finish = null;
    neighborDoc.freeze_until = null;
    neighborDoc.remaining = null;
    changed = true;
  }
  if (clearNeighborDeadlineFields(neighborDoc)) {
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

function shouldPruneEmptyPortAfterCityEnd(port: BorderPortDoc, nowMs: number): boolean {
  const a = port.side_a;
  const b = port.side_b;
  if (a.head !== 'none' || b.head !== 'none') return false;
  if (a.cancelled_construction != null || b.cancelled_construction != null) return false;
  return (a.cooldown_until ?? 0) <= nowMs && (b.cooldown_until ?? 0) <= nowMs;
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

function cleanSingleKindOnCityEnd(params: {
  nextPair: BorderPairDoc;
  pairId: string;
  kind: BorderPortKind;
  endedSide: 'a' | 'b';
  otherSide: 'a' | 'b';
  neighborCity: CityDoc | null;
  nowMs: number;
}): { changed: boolean; clearNeighborRunning: RunningPortRef | null } {
  const { nextPair, pairId, kind, endedSide, otherSide, neighborCity, nowMs } = params;
  const port = nextPair.ports[kind];
  if (!port) return { changed: false, clearNeighborRunning: null };
  let changed = clearEndedSideFields(getSideDoc(port, endedSide));
  if (port.ever_connected) {
    port.ever_connected = false;
    changed = true;
  }
  const nRes = cleanNeighborPortOnCityEnd({ pairId, kind, otherSide, port, neighborCity });
  changed = changed || nRes.changed;
  if (shouldPruneEmptyPortAfterCityEnd(port, nowMs)) {
    Reflect.deleteProperty(nextPair.ports, kind);
    changed = true;
  }
  return { changed, clearNeighborRunning: nRes.clearNeighborRunning };
}

function collectEndPairResolveMails(params: {
  pairId: string;
  endedSide: 'a' | 'b';
  otherSide: 'a' | 'b';
  endedCityId: string;
  activeNeighborId: string | null;
  nowMs: number;
}): ResolveLineHeadMailSpec[] {
  const out: ResolveLineHeadMailSpec[] = [];
  for (const kind of ['highway', 'rail'] as const) {
    out.push({
      mailId: makeLineHeadMailId(params.pairId, params.endedSide, kind),
      cityId: params.endedCityId,
      nowMs: params.nowMs,
      detachOwner: true,
    });
    if (params.activeNeighborId) {
      out.push({
        mailId: makeLineHeadMailId(params.pairId, params.otherSide, kind),
        cityId: params.activeNeighborId,
        nowMs: params.nowMs,
      });
    }
  }
  return out;
}

function cleanAllKindsOnCityEnd(params: {
  nextPair: BorderPairDoc;
  pairId: string;
  endedSide: 'a' | 'b';
  otherSide: 'a' | 'b';
  activeNeighbor: CityDoc | null;
  nowMs: number;
}): { changed: boolean; clearNeighborRunning: RunningPortRef | null } {
  let changed = false;
  let clearNeighborRunning: RunningPortRef | null = null;
  for (const kind of ['highway', 'rail'] as const) {
    const kRes = cleanSingleKindOnCityEnd({
      nextPair: params.nextPair,
      pairId: params.pairId,
      kind,
      endedSide: params.endedSide,
      otherSide: params.otherSide,
      neighborCity: params.activeNeighbor,
      nowMs: params.nowMs,
    });
    changed = changed || kRes.changed;
    clearNeighborRunning = kRes.clearNeighborRunning ?? clearNeighborRunning;
  }
  return { changed, clearNeighborRunning };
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
  resolveLineHeadMails: ResolveLineHeadMailSpec[];
} {
  const { pair, endedCity, endedSide, neighborCity, nowMs } = params;
  const nextPair = structuredClone(pair);
  const otherSide = otherSideOf(endedSide);
  const activeNeighbor = neighborCity?.status === 'active' ? neighborCity : null;
  const cityIdCleared = clearEndedCityIdOnPair(nextPair, endedSide, endedCity.id);
  const resolveLineHeadMails = collectEndPairResolveMails({
    pairId: pair.id,
    endedSide,
    otherSide,
    endedCityId: endedCity.id,
    activeNeighborId: activeNeighbor?.id ?? null,
    nowMs,
  });
  const kindsRes = cleanAllKindsOnCityEnd({
    nextPair,
    pairId: pair.id,
    endedSide,
    otherSide,
    activeNeighbor,
    nowMs,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    endedSide,
    null,
    activeNeighbor,
    nowMs,
  );
  const dueChanged = (nextPair.next_due_at ?? null) !== (pair.next_due_at ?? null);
  const changed = cityIdCleared || kindsRes.changed || dueChanged;
  if (changed) nextPair.version = pair.version + 1;
  return {
    nextPair,
    changed,
    clearNeighborRunning: kindsRes.clearNeighborRunning,
    resolveLineHeadMails,
  };
}

async function resolveEndedCityDisplayName(
  deps: CityTickDeps,
  endedCity: CityDoc,
): Promise<string> {
  if (endedCity.name_status !== 'violated') return endedCity.name;
  const owner = deps.identity ? await deps.identity.findPlayerById(endedCity.player_id) : null;
  if (owner) return buildViolatedCityDisplayName(owner.avatar_id);
  const snapshots = await deps.repository.findCitySnapshotsByIds([endedCity.id]);
  return buildViolatedCityDisplayName(snapshots[0]?.avatar_id ?? 1);
}

function buildNeighborEndedNotice(
  endedCity: CityDoc,
  endedCityName: string,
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
        endedCityName,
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
    resolveLineHeadMails: cleaned.resolveLineHeadMails,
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
    await promoteNextQueuedPortForCity(deps.repository, activeNeighbor.id, nowMs, deps.world);
  }
  return true;
}

async function deliverNeighborEndedWithoutPair(params: {
  deps: CityTickDeps;
  neighborCityId: string | undefined;
  endedCity: CityDoc;
  endedCityName: string;
  nowMs: number;
}): Promise<void> {
  if (!params.neighborCityId) return;
  const neighborCity = await params.deps.repository.findCityById(params.neighborCityId);
  if (neighborCity?.status !== 'active') return;
  const noticeMail = buildNeighborEndedNotice(
    params.endedCity,
    params.endedCityName,
    neighborCity,
    params.nowMs,
  );
  if (!noticeMail) return;
  await params.deps.repository.deliverMoveInMailIdempotent(
    noticeMail.mail,
    noticeMail.recipientCityId,
  );
}

function resolveOwnedEndedSide(pair: BorderPairDoc, endedCity: CityDoc): 'a' | 'b' | null {
  const endedSide: 'a' | 'b' | null =
    pair.slot_a === endedCity.slot_id ? 'a' : pair.slot_b === endedCity.slot_id ? 'b' : null;
  if (!endedSide) return null;
  const sideCityId = endedSide === 'a' ? pair.city_a : pair.city_b;
  if (sideCityId !== null && sideCityId !== endedCity.id) return null;
  return endedSide;
}

async function cleanupSinglePairAttempt(params: {
  deps: CityTickDeps;
  pairId: string;
  endedCity: CityDoc;
  endedCityName: string;
  fallbackNeighborCityId?: string;
  nowMs: number;
}): Promise<boolean> {
  const { deps, pairId, endedCity, endedCityName, nowMs } = params;
  const pair = await deps.repository.findBorderPairById(pairId);
  if (!pair) {
    await deliverNeighborEndedWithoutPair({
      deps,
      neighborCityId: params.fallbackNeighborCityId,
      endedCity,
      endedCityName,
      nowMs,
    });
    return true;
  }
  const endedSide = resolveOwnedEndedSide(pair, endedCity);
  if (!endedSide) return true;
  const neighborCityId = endedSide === 'a' ? pair.city_b : pair.city_a;
  const neighborCity = neighborCityId ? await deps.repository.findCityById(neighborCityId) : null;
  const activeNeighbor = neighborCity?.status === 'active' ? neighborCity : null;
  const noticeMail = buildNeighborEndedNotice(endedCity, endedCityName, activeNeighbor, nowMs);
  const cleaned = cleanEndedPairForNeighbor({ pair, endedCity, endedSide, neighborCity, nowMs });
  return commitCleanedEndPair({ deps, pair, cleaned, activeNeighbor, noticeMail, nowMs });
}

async function cleanupSinglePairForCityEnd(params: {
  deps: CityTickDeps;
  pairId: string;
  endedCity: CityDoc;
  endedCityName: string;
  fallbackNeighborCityId?: string;
  nowMs: number;
}): Promise<void> {
  for (let attempt = 0; attempt < MAX_SYSTEM_TX_RETRIES; attempt += 1) {
    if (await cleanupSinglePairAttempt(params)) return;
  }
  throw new Error(`city_end 清理边界接口 ${params.pairId} 并发冲突重试耗尽`);
}

async function removeEndedCityStorageFile(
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

async function removeEndedCityStorageFiles(
  verifiedStorage: VerifiedDataStorage,
  city: CityDoc,
): Promise<void> {
  // 第 5 步仅删除完整存档与已核数据文件，保留 visit_file 供 K1/J1/I3b 展示。
  await Promise.all([
    removeEndedCityStorageFile(verifiedStorage, city.save_file),
    removeEndedCityStorageFile(verifiedStorage, city.verified_file),
  ]);
}

async function collectAllCityEndPairs(
  deps: CityTickDeps,
  city: CityDoc,
): Promise<{ pairIds: string[]; neighborCityByPairId: Map<string, string> }> {
  const [adjacentSlots, linkedPairs] = await Promise.all([
    deps.world.getAdjacentSlots(city.slot_id),
    deps.repository.listBorderPairsByCity(city.id),
  ]);
  const pairIds = new Set<string>(linkedPairs.map((p) => p.id));
  const neighborCityByPairId = new Map<string, string>();
  for (const adj of adjacentSlots) {
    const pairId = makeOrderedPairId(city.slot_id, adj.id);
    pairIds.add(pairId);
    if (adj.city_id && adj.city_id !== city.id) {
      neighborCityByPairId.set(pairId, adj.city_id);
    }
  }
  return { pairIds: Array.from(pairIds), neighborCityByPairId };
}

async function runCityEndStep3BorderCleanup(
  deps: CityTickDeps,
  city: CityDoc,
  nowMs: number,
): Promise<void> {
  const [{ pairIds, neighborCityByPairId }, endedCityName] = await Promise.all([
    collectAllCityEndPairs(deps, city),
    resolveEndedCityDisplayName(deps, city),
  ]);
  await Promise.all(
    pairIds.map((pairId) =>
      cleanupSinglePairForCityEnd({
        deps,
        pairId,
        endedCity: city,
        endedCityName,
        fallbackNeighborCityId: neighborCityByPairId.get(pairId),
        nowMs,
      }),
    ),
  );
}

async function runCityEndSteps2To5(
  deps: CityTickDeps,
  city: CityDoc,
  nowMs: number,
  isOverBudget: () => boolean,
): Promise<boolean> {
  let step = city.end_step ?? 1;
  if (step < 2) {
    if (isOverBudget()) return false;
    await deps.repository.markCitySummaryEnded(city.id);
    await deps.repository.updateCityEndProgress(city.id, { end_step: 2 });
    step = 2;
  }
  if (step < 3) {
    if (isOverBudget()) return false;
    await runCityEndStep3BorderCleanup(deps, city, nowMs);
    await deps.repository.updateCityEndProgress(city.id, { end_step: 3 });
    step = 3;
  }
  if (step < 4) {
    if (isOverBudget()) return false;
    await deps.repository.releaseEndedCitySlotAndPlayer({
      cityId: city.id,
      slotId: city.slot_id,
      playerId: city.player_id,
      regionId: city.region_id,
    });
    await deps.repository.updateCityEndProgress(city.id, { end_step: 4 });
    step = 4;
  }
  if (step < 5) {
    if (isOverBudget()) return false;
    await removeEndedCityStorageFiles(deps.verifiedStorage, city);
    await deps.repository.updateCityEndProgress(city.id, {
      end_step: 5,
      save_file: null,
      verified_file: null,
    });
  }
  return !isOverBudget();
}

/** `job_queue` 的 `city_end` 6 步可重入接力任务（持久化 `end_step` 1..6，支持有界预算分段续跑）。 */
export async function executeCityEndJob(
  deps: CityTickDeps,
  cityId: string,
  budgetDeadlineMs?: number,
): Promise<boolean> {
  const city = await deps.repository.findCityById(cityId);
  if (city?.status !== 'ending') return true;

  const isOverBudget = () => budgetDeadlineMs !== undefined && deps.now() >= budgetDeadlineMs;
  const reachedStep6 = await runCityEndSteps2To5(deps, city, deps.now(), isOverBudget);
  if (!reachedStep6) return false;

  await deps.repository.markCityHistory(city.id);
  return true;
}

const FAST_PATH_CITY_END_BUDGET_MS = 1_200;

/** 主动结束或开新城前有界尽力推进 `city_end` 6 步；失败或超预算不抛错，留给 `tick` 按 `end_step` 接力。 */
export async function runCityEndFastPathBestEffort(
  deps: CityTickDeps,
  cityId: string,
): Promise<boolean> {
  try {
    const completed = await executeCityEndJob(
      deps,
      cityId,
      deps.now() + FAST_PATH_CITY_END_BUDGET_MS,
    );
    if (completed) {
      await deps.ops.completePendingCityEndJob?.(cityId);
    }
    return completed;
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'city_end_fast_path_deferred',
        cityId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return false;
  }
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
  const cityById = await loadCitiesMapForPairs(repository, runningPairs);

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
