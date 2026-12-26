import type { BorderPortHead, BorderPortKind, EdgeDirection } from '@city-link/protocol';
import {
  computeUnfreezeDeadline,
  evaluateBorderPortMatch,
  evaluateSplitStrikes,
  isBorderUpgradeNotDemolish,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  type BorderPortConnectivityQuery,
  type BorderPortMatchItem,
  type MainRoadComponentsResult,
  type VerifiedCityState,
} from '@city-link/sim';
import type { RegionNeighborSlot, WorldService } from '../../world';
import type {
  ApplyBorderPairMutationTxInput,
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  LastBatchImmediateOpRecord,
} from '../repository/city-repository';
import {
  applyPortSideConnected,
  evaluateSideDeadlineStart,
  getSideDoc,
  otherSideOf,
  recomputePairNextDueAt,
  startSideDeadlineIfReady,
} from './city-border-helpers';

/** 同步第 7 步重判生成的单接口状态迁移计划（在盖章后第 13 步原子落库）。 */
export interface PlannedBorderRecheckMutation {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  action:
    | 'complete_frozen'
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

function classifyFrozenSide(
  ctx: PortPairContext,
  ourDoc: BorderPortSideDoc,
  nowMs: number,
): PlannedBorderRecheckMutation | null {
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
  return { pairId: ctx.pair.id, kind: ctx.kind, side: ctx.side, action: 'start_waiting' };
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

function classifyUnmatchedOrMatchedSide(params: {
  ctx: PortPairContext;
  ourDoc: BorderPortSideDoc;
  matchItem: BorderPortMatchItem | undefined;
  mainRoadComponents: MainRoadComponentsResult;
}): PlannedBorderRecheckMutation | null {
  const { ctx, ourDoc, matchItem, mainRoadComponents } = params;
  if (!matchItem) return null;
  if (!ourDoc.matched && matchItem.matched && matchItem.detectedHead !== 'none') {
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

function classifySinglePortForRecheck(params: {
  ctx: PortPairContext;
  city: CityDoc;
  matchItem: BorderPortMatchItem | undefined;
  mainRoadComponents: MainRoadComponentsResult;
  deadlinePaused: boolean;
  nowMs: number;
}): { expired: boolean; mutation: PlannedBorderRecheckMutation | null } {
  const { ctx, city, matchItem, mainRoadComponents, deadlinePaused, nowMs } = params;
  const ourDoc = getSideDoc(ctx.port, ctx.side);
  const state = ourDoc.state ?? 'none';

  if (state === 'frozen') {
    return { expired: false, mutation: classifyFrozenSide(ctx, ourDoc, nowMs) };
  }
  if (isRunningPortExpiredInRecheck(state, ourDoc, deadlinePaused, nowMs)) {
    return { expired: true, mutation: null };
  }
  if (state === 'waiting') {
    const startMut = classifyWaitingSide(ctx, city, ourDoc, nowMs);
    if (startMut) return { expired: false, mutation: startMut };
  }
  // 本侧新建边界干线仍在工期内时，跳过断联重判，避免完工前误判为拆除
  if (ourDoc.matched && (ourDoc.head_since ?? 0) > nowMs) {
    return { expired: false, mutation: null };
  }
  return {
    expired: false,
    mutation: classifyUnmatchedOrMatchedSide({ ctx, ourDoc, matchItem, mainRoadComponents }),
  };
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

/** 同步第 7 步只读重判本城全部关联接口（无接口时零额外 slot 查询）。 */
export async function recheckAllCityBorderPorts(params: {
  repository: CityRepository;
  world: WorldService;
  city: CityDoc;
  nextVerifiedState: VerifiedCityState;
  acceptedImmediateOps: readonly LastBatchImmediateOpRecord[];
  deadlinePaused: boolean;
  serverNow: number;
}): Promise<RecheckCityBorderPortsOutcome> {
  const pairs = await params.repository.listBorderPairsByCity(params.city.id);
  if (pairs.length === 0) return { portExpired: false, mutations: [] };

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
  if (contexts.length === 0) return { portExpired: false, mutations: [] };

  const matchRes = evaluateBorderPortMatch({
    roads: params.nextVerifiedState.roads,
    rails: params.nextVerifiedState.rails,
    objects: params.nextVerifiedState.objects,
    buildings: params.nextVerifiedState.buildings,
    ports: buildRecheckQueries(contexts),
    includeConstructing: false,
  });

  const mutations: PlannedBorderRecheckMutation[] = [];
  let portExpired = false;
  for (let i = 0; i < contexts.length; i += 1) {
    const ctx = contexts[i];
    if (!ctx) continue;
    const outcome = classifySinglePortForRecheck({
      ctx,
      city: params.city,
      matchItem: matchRes.ports[i],
      mainRoadComponents: matchRes.mainRoadComponents,
      deadlinePaused: params.deadlinePaused,
      nowMs: params.serverNow,
    });
    if (outcome.expired) portExpired = true;
    if (outcome.mutation) mutations.push(outcome.mutation);
  }
  return { portExpired, mutations };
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

  const effects = applyPortSideConnected({
    pairId: existingPair.id,
    kind: mutation.kind,
    side: mutation.side,
    port,
    city,
    neighborCity,
    noticeSuffix: String(expectedSyncSeq),
    nowMs,
    detectedHead: mutation.detectedHead,
  });
  const cityA = mutation.side === 'a' ? city : neighborCity;
  const cityB = mutation.side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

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
  ourDoc.since = Math.max(nowMs, otherDoc.head_since ?? 0);
}

function buildRecheckDisconnectOrStartTx(params: {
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
  applyDisconnectFields(ourDoc, otherDoc, mutation, nowMs);

  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  const started = requesting
    ? startSideDeadlineIfReady({
        pairId: existingPair.id,
        kind: mutation.kind,
        targetSide: mutation.side,
        cell: port.cell,
        targetDoc: ourDoc,
        requesterDoc: otherDoc,
        targetCity: city,
        nowMs,
      })
    : { lineHeadMail: null, runningPortUpdate: null };
  if (!requesting) {
    ourDoc.state = 'none';
    ourDoc.deadline = null;
  }

  const cityA = mutation.side === 'a' ? city : neighborCity;
  const cityB = mutation.side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: existingPair.id,
      expectedVersion: existingPair.version,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: started.lineHeadMail,
      runningPortUpdate: started.runningPortUpdate,
    },
    promoteCityId: null,
  };
}

function applySimpleRecheckMutation(
  ourDoc: BorderPortSideDoc,
  mutation: PlannedBorderRecheckMutation,
  nowMs: number,
): boolean {
  if (mutation.action === 'unfreeze_timeout') {
    if (ourDoc.state !== 'frozen') return false;
    ourDoc.state = 'running';
    ourDoc.deadline = computeUnfreezeDeadline(ourDoc.remaining ?? null, nowMs);
    ourDoc.freeze_until = null;
    ourDoc.remaining = null;
    ourDoc.connect_construction = null;
    ourDoc.connect_finish = null;
    return true;
  }
  if (mutation.action === 'upgrade_head' && mutation.detectedHead) {
    ourDoc.head = mutation.detectedHead;
    return true;
  }
  if (mutation.action === 'split_strike') {
    ourDoc.split_strikes = mutation.nextSplitStrikes ?? 0;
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
  if (!port || !applySimpleRecheckMutation(getSideDoc(port, mutation.side), mutation, nowMs)) {
    return null;
  }
  const cityA = mutation.side === 'a' ? city : neighborCity;
  const cityB = mutation.side === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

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
}): { txInput: ApplyBorderPairMutationTxInput; promoteCityId: string | null } | null {
  const action = params.mutation.action;
  if (action === 'complete_frozen' || action === 'connect_from_net') {
    return buildRecheckConnectedTx(params);
  }
  if (action === 'disconnect' || action === 'start_waiting') {
    return buildRecheckDisconnectOrStartTx(params);
  }
  return buildSimpleRecheckTx(params);
}
