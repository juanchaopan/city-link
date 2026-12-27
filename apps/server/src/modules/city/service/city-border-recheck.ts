import type { BorderPortHead, BorderPortKind, EdgeDirection } from '@city-link/protocol';
import {
  evaluateBorderPortMatch,
  evaluateSplitStrikes,
  isBorderUpgradeNotDemolish,
  isConnectHeadAllowedForNeighbor,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  oppositeEdge,
  type BorderPortConnectivityQuery,
  type BorderPortMatchItem,
  type MainRoadComponentsResult,
  type VerifiedCityState,
} from '@city-link/sim';
import type { RegionNeighborSlot, WorldService } from '../../world';
import type {
  ApplyBorderPairMutationTxInput,
  BorderExpiryGuard,
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  LastBatchImmediateOpRecord,
} from '../repository/city-repository';
import { applyBorderSideDemolishToPair } from './city-border-demolish';
import {
  applyPortSideConnected,
  applyPortSideUnfrozen,
  buildLegacyStubStartedMailIfNeeded,
  evaluateSideDeadlineStart,
  getSideDoc,
  otherSideOf,
  recomputePairNextDueAtForSide,
  resolveSideHeadReadyAt,
  startSideDeadlineIfReady,
} from './city-border-helpers';

const HOUR_MS = 3_600_000;

/** 同步第 7 步重判生成的单接口状态迁移计划（在盖章后第 13 步原子落库）。 */
export interface PlannedBorderRecheckMutation {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  edge?: EdgeDirection;
  action:
    | 'complete_frozen'
    | 'unfreeze_cancelled'
    | 'unfreeze_timeout'
    | 'connect_from_net'
    | 'upgrade_head'
    | 'split_strike'
    | 'disconnect'
    | 'start_waiting';
  detectedHead?: BorderPortHead;
  nextSplitStrikes?: number;
}

export interface RecheckCityBorderPortsOutcome {
  portExpired: boolean;
  expiredPort: BorderExpiryGuard | null;
  mutations: PlannedBorderRecheckMutation[];
}

interface PortPairContext {
  pair: BorderPairDoc;
  side: 'a' | 'b';
  edge: EdgeDirection;
  kind: BorderPortKind;
  port: BorderPortDoc;
  neighborCity: CityDoc | null;
}

interface FrozenRecheckContext {
  readonly cancelledConstructionIds: ReadonlySet<number>;
  readonly aliveConstructionIds: ReadonlySet<number>;
  readonly matchItem: BorderPortMatchItem | undefined;
  readonly getConstructingMatch: () => BorderPortMatchItem | undefined;
}

function isFrozenConstructionCancelledOrGone(
  ourDoc: BorderPortSideDoc,
  frozenCtx: FrozenRecheckContext,
): boolean {
  const workId = ourDoc.connect_construction;
  if (workId != null && frozenCtx.cancelledConstructionIds.has(workId)) return true;
  if (workId != null && !frozenCtx.aliveConstructionIds.has(workId)) {
    return !frozenCtx.matchItem?.matched && !frozenCtx.getConstructingMatch()?.matched;
  }
  return false;
}

function isFrozenPhysicalStillValid(
  ctx: PortPairContext,
  ourDoc: BorderPortSideDoc,
  frozenCtx: FrozenRecheckContext,
): boolean {
  const constructingMatch = frozenCtx.getConstructingMatch();
  if (!constructingMatch || constructingMatch.detectedHead === 'none') return false;
  const otherDoc = getSideDoc(ctx.port, otherSideOf(ctx.side));
  const headAllowed =
    otherDoc.head !== 'none'
      ? isNetConnectHeadAllowed(ctx.kind, constructingMatch.detectedHead, otherDoc.head)
      : constructingMatch.detectedHead === ourDoc.head ||
        constructingMatch.detectedHead === ctx.kind;
  return constructingMatch.matched && headAllowed;
}

function classifyFrozenSide(
  ctx: PortPairContext,
  ourDoc: BorderPortSideDoc,
  frozenCtx: FrozenRecheckContext,
  nowMs: number,
): PlannedBorderRecheckMutation | null {
  if (
    !isFrozenPhysicalStillValid(ctx, ourDoc, frozenCtx) ||
    isFrozenConstructionCancelledOrGone(ourDoc, frozenCtx)
  ) {
    return { pairId: ctx.pair.id, kind: ctx.kind, side: ctx.side, action: 'unfreeze_cancelled' };
  }
  if (ourDoc.connect_finish != null && nowMs >= ourDoc.connect_finish) {
    return { pairId: ctx.pair.id, kind: ctx.kind, side: ctx.side, action: 'complete_frozen' };
  }
  if (ourDoc.freeze_until != null && nowMs >= ourDoc.freeze_until) {
    return { pairId: ctx.pair.id, kind: ctx.kind, side: ctx.side, action: 'unfreeze_timeout' };
  }
  return null;
}

function classifyWaitingSide(
  ctx: PortPairContext,
  city: CityDoc,
  ourDoc: BorderPortSideDoc,
  nowMs: number,
): PlannedBorderRecheckMutation | null {
  const otherDoc = getSideDoc(ctx.port, otherSideOf(ctx.side));
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: ctx.neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(ctx.port.ever_connected),
  });
  if (!requesting) return null;
  const startRes = evaluateSideDeadlineStart({
    pairId: ctx.pair.id,
    kind: ctx.kind,
    side: ctx.side,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: city,
    nowMs,
  });
  if (!startRes.ready && startRes.state !== 'queued') return null;
  return {
    pairId: ctx.pair.id,
    kind: ctx.kind,
    side: ctx.side,
    edge: ctx.edge,
    action: 'start_waiting',
  };
}

function isEarlierQueuedPort(
  next: { ctx: PortPairContext; since: number },
  current: { ctx: PortPairContext; since: number } | null,
): boolean {
  if (!current) return true;
  if (next.since !== current.since) return next.since < current.since;
  if (next.ctx.pair.id !== current.ctx.pair.id) return next.ctx.pair.id < current.ctx.pair.id;
  return next.ctx.kind < current.ctx.kind;
}

function findEarliestReadyQueuedKey(
  contexts: readonly PortPairContext[],
  city: CityDoc,
  nowMs: number,
): string | null {
  if (city.running_port !== null) return null;
  let best: { ctx: PortPairContext; since: number } | null = null;
  for (const ctx of contexts) {
    const ourDoc = getSideDoc(ctx.port, ctx.side);
    if (ourDoc.state !== 'queued') continue;
    const otherDoc = getSideDoc(ctx.port, otherSideOf(ctx.side));
    const requesting = isNeighborRequestingUs({
      hasNeighborCity: ctx.neighborCity?.status === 'active',
      neighborHead: otherDoc.head,
      everConnected: Boolean(ctx.port.ever_connected),
    });
    if (!requesting) continue;
    const startRes = evaluateSideDeadlineStart({
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      targetDoc: ourDoc,
      requesterDoc: otherDoc,
      targetCity: city,
      nowMs,
    });
    if (!startRes.ready) continue;
    const candidate = { ctx, since: ourDoc.since ?? 0 };
    if (isEarlierQueuedPort(candidate, best)) {
      best = candidate;
    }
  }
  return best ? `${best.ctx.pair.id}:${best.ctx.kind}` : null;
}

function classifyMatchedSide(params: {
  ctx: PortPairContext;
  ourDoc: BorderPortSideDoc;
  matchItem: BorderPortMatchItem;
  mainRoadComponents: MainRoadComponentsResult;
}): PlannedBorderRecheckMutation | null {
  const { ctx, ourDoc, matchItem, mainRoadComponents } = params;
  if (
    matchItem.matched &&
    isBorderUpgradeNotDemolish(ourDoc.head, matchItem.detectedHead) &&
    matchItem.detectedHead !== ourDoc.head
  ) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      action: 'upgrade_head',
      detectedHead: matchItem.detectedHead,
    };
  }
  const splitRes = evaluateSplitStrikes({
    prevMatched: true,
    prevSplitStrikes: ourDoc.split_strikes ?? 0,
    currentlyMatched: matchItem.matched,
    connectedNormalComponentIds: matchItem.connectedNormalComponentIds,
    componentPopulation: mainRoadComponents.componentPopulation,
    maxPopulation: mainRoadComponents.maxPopulation,
  });
  if (!splitRes.matched) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      action: 'disconnect',
      detectedHead: matchItem.detectedHead,
      nextSplitStrikes: splitRes.splitStrikes,
    };
  }
  if (splitRes.splitStrikes !== (ourDoc.split_strikes ?? 0)) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      action: 'split_strike',
      nextSplitStrikes: splitRes.splitStrikes,
    };
  }
  return null;
}

function isNetConnectHeadAllowed(
  kind: BorderPortKind,
  ourHead: BorderPortHead,
  neighborHead: BorderPortHead,
): boolean {
  if (neighborHead === 'none') return ourHead === kind;
  return isConnectHeadAllowedForNeighbor(kind, ourHead, neighborHead);
}

function isUnmatchedPhysicalHeadRemoved(
  ourDoc: BorderPortSideDoc,
  matchItem: BorderPortMatchItem,
  getConstructingMatch: () => BorderPortMatchItem | undefined,
): boolean {
  if (ourDoc.head === 'none' || matchItem.detectedHead !== 'none') return false;
  return (getConstructingMatch()?.detectedHead ?? 'none') === 'none';
}

function classifyUnmatchedOrMatchedSide(params: {
  ctx: PortPairContext;
  ourDoc: BorderPortSideDoc;
  matchItem: BorderPortMatchItem | undefined;
  mainRoadComponents: MainRoadComponentsResult;
  getConstructingMatch: () => BorderPortMatchItem | undefined;
}): PlannedBorderRecheckMutation | null {
  const { ctx, ourDoc, matchItem, mainRoadComponents, getConstructingMatch } = params;
  if (!matchItem) return null;
  const otherDoc = getSideDoc(ctx.port, otherSideOf(ctx.side));
  if (
    !ourDoc.matched &&
    matchItem.matched &&
    matchItem.detectedHead !== 'none' &&
    isNetConnectHeadAllowed(ctx.kind, matchItem.detectedHead, otherDoc.head)
  ) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      action: 'connect_from_net',
      detectedHead: matchItem.detectedHead,
    };
  }
  if (ourDoc.matched) {
    return classifyMatchedSide({ ctx, ourDoc, matchItem, mainRoadComponents });
  }
  if (isUnmatchedPhysicalHeadRemoved(ourDoc, matchItem, getConstructingMatch)) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      action: 'disconnect',
      detectedHead: 'none',
      nextSplitStrikes: 0,
    };
  }
  return null;
}

function isRunningPortExpiredInRecheck(
  state: string,
  ourDoc: BorderPortSideDoc,
  deadlinePaused: boolean,
  nowMs: number,
): boolean {
  return (
    state === 'running' &&
    !deadlinePaused &&
    ourDoc.deadline != null &&
    isDeadlineExpiredAfterGrace(ourDoc.deadline, nowMs)
  );
}

function classifyWaitingOrQueuedRecheck(params: {
  ctx: PortPairContext;
  city: CityDoc;
  ourDoc: BorderPortSideDoc;
  state: string;
  promoteQueuedKey: string | null;
  nowMs: number;
}): PlannedBorderRecheckMutation | null {
  const { ctx, city, ourDoc, state, promoteQueuedKey, nowMs } = params;
  if (state === 'waiting') {
    return classifyWaitingSide(ctx, city, ourDoc, nowMs);
  }
  if (state === 'queued' && promoteQueuedKey === `${ctx.pair.id}:${ctx.kind}`) {
    return {
      pairId: ctx.pair.id,
      kind: ctx.kind,
      side: ctx.side,
      edge: ctx.edge,
      action: 'start_waiting',
    };
  }
  return null;
}

function withEdgeMutation(
  mutation: PlannedBorderRecheckMutation | null,
  edge: EdgeDirection,
): { expiredPort: BorderExpiryGuard | null; mutation: PlannedBorderRecheckMutation | null } {
  return { expiredPort: null, mutation: mutation ? { ...mutation, edge } : null };
}

function isConstructingStubStillConnected(
  ourDoc: BorderPortSideDoc,
  frozenCtx: FrozenRecheckContext,
  nowMs: number,
): boolean {
  if (!ourDoc.matched || (ourDoc.head_since ?? 0) <= nowMs) return false;
  const constructingMatch = frozenCtx.getConstructingMatch();
  return Boolean(constructingMatch?.matched && constructingMatch.detectedHead !== 'none');
}

function classifySinglePortForRecheck(params: {
  ctx: PortPairContext;
  city: CityDoc;
  matchItem: BorderPortMatchItem | undefined;
  mainRoadComponents: MainRoadComponentsResult;
  frozenCtx: FrozenRecheckContext;
  promoteQueuedKey: string | null;
  deadlinePaused: boolean;
  nowMs: number;
}): { expiredPort: BorderExpiryGuard | null; mutation: PlannedBorderRecheckMutation | null } {
  const { ctx, city, matchItem, mainRoadComponents, frozenCtx, promoteQueuedKey, nowMs } = params;
  const ourDoc = getSideDoc(ctx.port, ctx.side);
  const state = ourDoc.state ?? 'none';

  if (state === 'frozen') {
    return withEdgeMutation(classifyFrozenSide(ctx, ourDoc, frozenCtx, nowMs), ctx.edge);
  }
  if (isRunningPortExpiredInRecheck(state, ourDoc, params.deadlinePaused, nowMs)) {
    return {
      expiredPort: {
        pairId: ctx.pair.id,
        kind: ctx.kind,
        side: ctx.side,
        minGraceExpiredAtMs: (ourDoc.deadline ?? nowMs) + HOUR_MS,
      },
      mutation: null,
    };
  }
  const startMut = classifyWaitingOrQueuedRecheck({
    ctx,
    city,
    ourDoc,
    state,
    promoteQueuedKey,
    nowMs,
  });
  if (startMut) return { expiredPort: null, mutation: startMut };
  if (isConstructingStubStillConnected(ourDoc, frozenCtx, nowMs)) {
    return { expiredPort: null, mutation: null };
  }
  return withEdgeMutation(
    classifyUnmatchedOrMatchedSide({
      ctx,
      ourDoc,
      matchItem,
      mainRoadComponents,
      getConstructingMatch: frozenCtx.getConstructingMatch,
    }),
    ctx.edge,
  );
}

function resolvePairNeighborMeta(
  pair: BorderPairDoc,
  cityId: string,
  neighborBySlotId: ReadonlyMap<string, RegionNeighborSlot>,
  neighborCityById: ReadonlyMap<string, CityDoc>,
) {
  const side: 'a' | 'b' = pair.city_a === cityId ? 'a' : 'b';
  const neighborSlotId = side === 'a' ? pair.slot_b : pair.slot_a;
  const neighborCityId = side === 'a' ? pair.city_b : pair.city_a;
  return {
    side,
    edge: neighborBySlotId.get(neighborSlotId)?.edge ?? 'N',
    neighborCity: neighborCityId ? (neighborCityById.get(neighborCityId) ?? null) : null,
  };
}

function appendPairPortContexts(params: {
  pair: BorderPairDoc;
  cityId: string;
  neighborBySlotId: ReadonlyMap<string, RegionNeighborSlot>;
  neighborCityById: ReadonlyMap<string, CityDoc>;
  skipKeys: ReadonlySet<string>;
  out: PortPairContext[];
}): void {
  const { pair, cityId, neighborBySlotId, neighborCityById, skipKeys, out } = params;
  const meta = resolvePairNeighborMeta(pair, cityId, neighborBySlotId, neighborCityById);
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (!port || skipKeys.has(`${pair.id}:${kind}`)) continue;
    out.push({
      pair,
      side: meta.side,
      edge: meta.edge,
      kind,
      port,
      neighborCity: meta.neighborCity,
    });
  }
}

async function loadNeighborCityMap(
  repository: CityRepository,
  pairs: readonly BorderPairDoc[],
  cityId: string,
): Promise<Map<string, CityDoc>> {
  const ids = Array.from(
    new Set(
      pairs
        .map((p) => (p.city_a === cityId ? p.city_b : p.city_a))
        .filter((id): id is string => id !== null),
    ),
  );
  const cities = ids.length > 0 ? await repository.findCitiesByIds(ids) : [];
  return new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
}

function collectPortContexts(params: {
  city: CityDoc;
  pairs: readonly BorderPairDoc[];
  neighborBySlotId: ReadonlyMap<string, RegionNeighborSlot>;
  neighborCityById: ReadonlyMap<string, CityDoc>;
  skipKeys: ReadonlySet<string>;
}): PortPairContext[] {
  const out: PortPairContext[] = [];
  for (const pair of params.pairs) {
    appendPairPortContexts({
      pair,
      cityId: params.city.id,
      neighborBySlotId: params.neighborBySlotId,
      neighborCityById: params.neighborCityById,
      skipKeys: params.skipKeys,
      out,
    });
  }
  return out;
}

function buildRecheckQueries(contexts: readonly PortPairContext[]): BorderPortConnectivityQuery[] {
  return contexts.map((ctx) => {
    const otherDoc = getSideDoc(ctx.port, otherSideOf(ctx.side));
    return {
      pairId: ctx.pair.id,
      edge: ctx.edge,
      cell: ctx.port.cell,
      kind: ctx.kind,
      neighborHasHead: otherDoc.head !== 'none',
      neighborMatched: Boolean(otherDoc.matched),
    };
  });
}

function createLazyConstructingMatcher(
  nextVerifiedState: VerifiedCityState,
  queries: readonly BorderPortConnectivityQuery[],
): () => readonly BorderPortMatchItem[] {
  let cached: readonly BorderPortMatchItem[] | undefined;
  return () => {
    cached ??= evaluateBorderPortMatch({
      roads: nextVerifiedState.roads,
      rails: nextVerifiedState.rails,
      objects: nextVerifiedState.objects,
      buildings: nextVerifiedState.buildings,
      ports: queries,
      includeConstructing: true,
    }).ports;
    return cached;
  };
}

function evaluateRecheckContexts(params: {
  contexts: readonly PortPairContext[];
  city: CityDoc;
  nextVerifiedState: VerifiedCityState;
  cancelledConstructionIds: ReadonlySet<number>;
  deadlinePaused: boolean;
  serverNow: number;
}): RecheckCityBorderPortsOutcome {
  const { contexts, city, nextVerifiedState, cancelledConstructionIds, deadlinePaused, serverNow } =
    params;
  const queries = buildRecheckQueries(contexts);
  const matchRes = evaluateBorderPortMatch({
    roads: nextVerifiedState.roads,
    rails: nextVerifiedState.rails,
    objects: nextVerifiedState.objects,
    buildings: nextVerifiedState.buildings,
    ports: queries,
    includeConstructing: false,
  });
  const getConstructingPorts = createLazyConstructingMatcher(nextVerifiedState, queries);
  const aliveConstructionIds = new Set(nextVerifiedState.constructions.map((c) => c.id));
  const promoteQueuedKey = findEarliestReadyQueuedKey(contexts, city, serverNow);
  const queuedPromotions: PlannedBorderRecheckMutation[] = [];
  const mutations: PlannedBorderRecheckMutation[] = [];
  let expiredPort: BorderExpiryGuard | null = null;
  for (let i = 0; i < contexts.length; i += 1) {
    const ctx = contexts[i];
    if (!ctx) continue;
    const matchItem = matchRes.ports[i];
    const outcome = classifySinglePortForRecheck({
      ctx,
      city,
      matchItem,
      mainRoadComponents: matchRes.mainRoadComponents,
      frozenCtx: {
        cancelledConstructionIds,
        aliveConstructionIds,
        matchItem,
        getConstructingMatch: () => getConstructingPorts()[i],
      },
      promoteQueuedKey,
      deadlinePaused,
      nowMs: serverNow,
    });
    if (outcome.expiredPort && !expiredPort) expiredPort = outcome.expiredPort;
    if (outcome.mutation) {
      if (promoteQueuedKey === `${ctx.pair.id}:${ctx.kind}`) {
        queuedPromotions.push(outcome.mutation);
      } else {
        mutations.push(outcome.mutation);
      }
    }
  }
  return {
    portExpired: expiredPort !== null,
    expiredPort,
    mutations: [...queuedPromotions, ...mutations],
  };
}

/** 同步第 7 步只读重判本城全部关联接口（无接口时零额外 slot 查询）。 */
export async function recheckAllCityBorderPorts(params: {
  repository: CityRepository;
  world: WorldService;
  city: CityDoc;
  nextVerifiedState: VerifiedCityState;
  acceptedImmediateOps: readonly LastBatchImmediateOpRecord[];
  cancelledConstructionIds?: ReadonlySet<number>;
  deadlinePaused: boolean;
  serverNow: number;
  loadCityBorderPairs?: () => Promise<BorderPairDoc[]>;
}): Promise<RecheckCityBorderPortsOutcome> {
  const pairs = params.loadCityBorderPairs
    ? await params.loadCityBorderPairs()
    : await params.repository.listBorderPairsByCity(params.city.id);
  if (pairs.length === 0) return { portExpired: false, expiredPort: null, mutations: [] };

  const [neighborSlots, neighborCityById] = await Promise.all([
    params.world.getRegionNeighborSlots(params.city.slot_id),
    loadNeighborCityMap(params.repository, pairs, params.city.id),
  ]);
  const neighborBySlotId = new Map<string, RegionNeighborSlot>(
    neighborSlots.map((entry) => [entry.slot.id, entry]),
  );
  const skipKeys = new Set(
    params.acceptedImmediateOps
      .filter((op) => op.status === 'accepted')
      .map((op) => `${op.pairId}:${op.kind}`),
  );
  const contexts = collectPortContexts({
    city: params.city,
    pairs,
    neighborBySlotId,
    neighborCityById,
    skipKeys,
  });
  if (contexts.length === 0) return { portExpired: false, expiredPort: null, mutations: [] };

  return evaluateRecheckContexts({
    contexts,
    city: params.city,
    nextVerifiedState: params.nextVerifiedState,
    cancelledConstructionIds: params.cancelledConstructionIds ?? new Set<number>(),
    deadlinePaused: params.deadlinePaused,
    serverNow: params.serverNow,
  });
}

function isRecheckConnectedMutationAllowed(
  mutation: PlannedBorderRecheckMutation,
  ourDoc: BorderPortSideDoc,
  otherDoc: BorderPortSideDoc,
): boolean {
  if (mutation.action === 'complete_frozen') return ourDoc.state === 'frozen';
  if (ourDoc.state === 'connected' && ourDoc.matched) return false;
  return isNetConnectHeadAllowed(
    mutation.kind,
    mutation.detectedHead ?? ourDoc.head,
    otherDoc.head,
  );
}

function buildRecheckConnectedTx(params: {
  existingPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): { txInput: ApplyBorderPairMutationTxInput; promoteCityId: string | null } | null {
  const { existingPair, mutation, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const port = nextPair.ports[mutation.kind];
  if (!port) return null;
  const ourDoc = getSideDoc(port, mutation.side);
  const otherDoc = getSideDoc(port, otherSideOf(mutation.side));
  if (!isRecheckConnectedMutationAllowed(mutation, ourDoc, otherDoc)) return null;

  const effects = applyPortSideConnected({
    pairId: existingPair.id,
    kind: mutation.kind,
    side: mutation.side,
    port,
    city,
    neighborCity,
    neighborEdge: mutation.edge ? oppositeEdge(mutation.edge) : null,
    noticeSuffix: String(expectedSyncSeq),
    nowMs,
    detectedHead: mutation.detectedHead,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    mutation.side,
    city,
    neighborCity,
    nowMs,
  );

  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: null,
      resolveLineHeadMail: effects.resolveLineHeadMail,
      noticeMail: effects.noticeMail,
      runningPortUpdate: effects.runningPortUpdate,
    },
    promoteCityId: effects.promoteCityId,
  };
}

function applyDisconnectFields(
  ourDoc: BorderPortSideDoc,
  otherDoc: BorderPortSideDoc,
  mutation: PlannedBorderRecheckMutation,
  nowMs: number,
): void {
  if (mutation.action !== 'disconnect') return;
  ourDoc.matched = false;
  ourDoc.split_strikes = mutation.nextSplitStrikes ?? 0;
  if (mutation.detectedHead !== undefined) ourDoc.head = mutation.detectedHead;
  ourDoc.since = Math.max(nowMs, resolveSideHeadReadyAt(otherDoc) ?? 0);
}

function isDisconnectOrStartAllowed(
  mutation: PlannedBorderRecheckMutation,
  ourDoc: BorderPortSideDoc,
): boolean {
  if (mutation.action === 'start_waiting') {
    return ourDoc.state === 'waiting' || ourDoc.state === 'queued';
  }
  if (mutation.action === 'disconnect') {
    return Boolean(ourDoc.matched) || (mutation.detectedHead === 'none' && ourDoc.head !== 'none');
  }
  return true;
}

export interface BuiltRecheckMutationTx {
  txInput: ApplyBorderPairMutationTxInput;
  promoteCityId: string | null;
  secondaryPromoteCityId?: string | null;
}

function buildRecheckPhysicalDemolishTx(params: {
  existingPair: BorderPairDoc;
  nextPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BuiltRecheckMutationTx {
  const { existingPair, nextPair, mutation, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const effects = applyBorderSideDemolishToPair({
    pairId: existingPair.id,
    kind: mutation.kind,
    side: mutation.side,
    nextPair,
    city,
    neighborCity,
    neighborEdge: mutation.edge ? oppositeEdge(mutation.edge) : null,
    noticeSuffix: String(expectedSyncSeq),
    nowMs,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    mutation.side,
    city,
    neighborCity,
    nowMs,
  );
  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: effects.lineHeadMail,
      resolveLineHeadMail: effects.resolveLineHeadMail,
      noticeMail: effects.noticeMail,
      runningPortUpdate: effects.runningPortUpdate,
      secondaryRunningPortUpdate: effects.secondaryRunningPortUpdate ?? null,
    },
    promoteCityId: effects.promoteCityId,
    secondaryPromoteCityId: effects.secondaryPromoteCityId ?? null,
  };
}

function applyDisconnectOrStartState(params: {
  pairId: string;
  mutation: PlannedBorderRecheckMutation;
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}) {
  const { pairId, mutation, port, city, neighborCity, nowMs } = params;
  const ourDoc = getSideDoc(port, mutation.side);
  const otherDoc = getSideDoc(port, otherSideOf(mutation.side));
  applyDisconnectFields(ourDoc, otherDoc, mutation, nowMs);
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (!requesting) {
    ourDoc.state = 'none';
    ourDoc.deadline = null;
    return { lineHeadMail: null, runningPortUpdate: null };
  }
  return startSideDeadlineIfReady({
    pairId,
    kind: mutation.kind,
    targetSide: mutation.side,
    cell: port.cell,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: city,
    nowMs,
  });
}

function buildStartWaitingLegacyNotice(params: {
  pairId: string;
  mutation: PlannedBorderRecheckMutation;
  port: BorderPortDoc;
  city: CityDoc;
  nowMs: number;
}) {
  const { pairId, mutation, port, city, nowMs } = params;
  const ourDoc = getSideDoc(port, mutation.side);
  if (
    mutation.action !== 'start_waiting' ||
    ourDoc.state !== 'running' ||
    ourDoc.deadline == null
  ) {
    return null;
  }
  return buildLegacyStubStartedMailIfNeeded({
    pairId,
    side: mutation.side,
    kind: mutation.kind,
    cell: port.cell,
    deadline: ourDoc.deadline,
    edge: mutation.edge ?? null,
    city,
    otherDoc: getSideDoc(port, otherSideOf(mutation.side)),
    nowMs,
  });
}

function buildRecheckDisconnectOrStartTx(params: {
  existingPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BuiltRecheckMutationTx | null {
  const { existingPair, mutation, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const port = nextPair.ports[mutation.kind];
  const ourDoc = port ? getSideDoc(port, mutation.side) : null;
  if (!port || !ourDoc || !isDisconnectOrStartAllowed(mutation, ourDoc)) return null;
  if (
    mutation.action === 'disconnect' &&
    mutation.detectedHead === 'none' &&
    ourDoc.head !== 'none'
  ) {
    return buildRecheckPhysicalDemolishTx({ ...params, nextPair });
  }
  const started = applyDisconnectOrStartState({
    pairId: existingPair.id,
    mutation,
    port,
    city,
    neighborCity,
    nowMs,
  });
  const noticeMail = buildStartWaitingLegacyNotice({
    pairId: existingPair.id,
    mutation,
    port,
    city,
    nowMs,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    mutation.side,
    city,
    neighborCity,
    nowMs,
  );
  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: started.lineHeadMail,
      noticeMail,
      runningPortUpdate: started.runningPortUpdate,
    },
    promoteCityId: null,
  };
}

function buildRecheckUnfreezeTx(params: {
  existingPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): { txInput: ApplyBorderPairMutationTxInput; promoteCityId: string | null } | null {
  const { existingPair, mutation, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const port = nextPair.ports[mutation.kind];
  if (!port) return null;
  const unfrozen = applyPortSideUnfrozen({
    pairId: existingPair.id,
    kind: mutation.kind,
    side: mutation.side,
    port,
    city,
    neighborCity,
    nowMs,
    clearHead: mutation.action === 'unfreeze_cancelled',
  });
  if (!unfrozen.changed) return null;
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    mutation.side,
    city,
    neighborCity,
    nowMs,
  );
  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: unfrozen.effects.lineHeadMail,
      resolveLineHeadMail: unfrozen.effects.resolveLineHeadMail,
      runningPortUpdate: unfrozen.effects.runningPortUpdate,
    },
    promoteCityId: unfrozen.effects.promoteCityId,
  };
}

function applySimpleRecheckMutation(
  ourDoc: BorderPortSideDoc,
  mutation: PlannedBorderRecheckMutation,
): boolean {
  if (mutation.action === 'upgrade_head' && mutation.detectedHead) {
    if (!ourDoc.matched || ourDoc.head === mutation.detectedHead) return false;
    ourDoc.head = mutation.detectedHead;
    return true;
  }
  if (mutation.action === 'split_strike') {
    const nextStrikes = mutation.nextSplitStrikes ?? 0;
    if (!ourDoc.matched || (ourDoc.split_strikes ?? 0) === nextStrikes) return false;
    ourDoc.split_strikes = nextStrikes;
    return true;
  }
  return false;
}

function buildSimpleRecheckTx(params: {
  existingPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): { txInput: ApplyBorderPairMutationTxInput; promoteCityId: string | null } | null {
  const { existingPair, mutation, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const port = nextPair.ports[mutation.kind];
  if (!port || !applySimpleRecheckMutation(getSideDoc(port, mutation.side), mutation)) {
    return null;
  }
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    mutation.side,
    city,
    neighborCity,
    nowMs,
  );

  const shouldNotify = mutation.action === 'upgrade_head' && neighborCity?.status === 'active';
  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: shouldNotify ? neighborCity.id : null,
      lineHeadMail: null,
      runningPortUpdate: null,
    },
    promoteCityId: null,
  };
}

/** 构造单条重判迁移的原子事务载荷（供盖章后第 13 步执行）。 */
export function buildPlannedRecheckMutationTx(params: {
  existingPair: BorderPairDoc;
  mutation: PlannedBorderRecheckMutation;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BuiltRecheckMutationTx | null {
  const action = params.mutation.action;
  if (action === 'complete_frozen' || action === 'connect_from_net') {
    return buildRecheckConnectedTx(params);
  }
  if (action === 'disconnect' || action === 'start_waiting') {
    return buildRecheckDisconnectOrStartTx(params);
  }
  if (action === 'unfreeze_cancelled' || action === 'unfreeze_timeout') {
    return buildRecheckUnfreezeTx(params);
  }
  return buildSimpleRecheckTx(params);
}
