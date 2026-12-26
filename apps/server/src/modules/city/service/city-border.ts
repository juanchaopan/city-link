import type {
  BorderPortActiveHead,
  BorderPortKind,
  EdgeDirection,
  ImmediateOp,
  ImmediateOpReasonCode,
  ImmediateOpResult,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  checkConnectBorderAllowed,
  computeFreezeState,
  evaluateBorderPortMatch,
  evaluateBuildBorderPrecheck,
  isNeighborRequestingUs,
  isOrthogonalBorderEntry,
  resolveCancelStubAction,
  type BorderPortConnectivityQuery,
  type VerifiedCityState,
} from '@city-link/sim';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type { SlotDoc, WorldService } from '../../world';
import type {
  ApplyBorderPairMutationTxInput,
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  LastBatchImmediateOpRecord,
  RunningPortRef,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  applyPortSideConnected,
  buildNoticeMail,
  computeNeighborAllowedCellRanges,
  EMPTY_BORDER_EFFECTS,
  emptyPortSide,
  evaluateSideWaitingState,
  getSideDoc,
  isSameRunningPortRef,
  makeLineHeadMailId,
  otherSideOf,
  recomputePairNextDueAt,
  resolveValidBorderNeighbor,
  startSideDeadlineIfReady,
  type BorderSideEffects,
} from './city-border-helpers';

export { getSideDoc, makeLineHeadMailId, otherSideOf };

export interface ParsedPairSides {
  slotA: string;
  slotB: string;
  ourSide: 'a' | 'b';
  neighborSlotId: string;
}

export interface EvaluateImmediateOpOutcome {
  parsed: ParsedPairSides | null;
  neighborCity: CityDoc | null;
  ourSlot: SlotDoc | null;
  neighborSlot: SlotDoc | null;
  gatewayId: string | null;
  reasonCode: ImmediateOpReasonCode | null;
  resolvedHead?: BorderPortActiveHead;
  headSince?: number;
  freezesDeadline?: boolean;
}

/** 计算接线头工程的服务端标准工期（毫秒），不信任客户端上报的完工时刻。 */
export function getConnectBorderDurationMs(kind: BorderPortKind): number {
  const sec =
    kind === 'highway'
      ? BALANCE_CONFIG_V1.time.constructionSec.ramp
      : BALANCE_CONFIG_V1.time.constructionSec.railFreightStation;
  return sec * 1_000;
}

/** 根据本城 slotId 从规范化 pairId 解析双方 slotId 与本城所在侧（严格校验规范序）。 */
export function parsePairSides(pairId: string, ourSlotId: string): ParsedPairSides | null {
  const prefix = `${ourSlotId}_`;
  if (pairId.startsWith(prefix)) {
    const slotB = pairId.slice(prefix.length);
    if (slotB.length === 0 || slotB === ourSlotId) return null;
    if (pairId !== makeOrderedPairId(ourSlotId, slotB)) return null;
    return { slotA: ourSlotId, slotB, ourSide: 'a', neighborSlotId: slotB };
  }
  const suffix = `_${ourSlotId}`;
  if (pairId.endsWith(suffix)) {
    const slotA = pairId.slice(0, pairId.length - suffix.length);
    if (slotA.length === 0 || slotA === ourSlotId) return null;
    if (pairId !== makeOrderedPairId(slotA, ourSlotId)) return null;
    return { slotA, slotB: ourSlotId, ourSide: 'b', neighborSlotId: slotA };
  }
  return null;
}

/** 构造尚未落库的初始空 border_pair 文档（version = 0）。 */
export function createEmptyBorderPairDoc(
  parsed: ParsedPairSides,
  city: CityDoc,
  neighborCityId: string | null,
  meta?: { regionA?: string; regionB?: string; gatewayId?: string | null },
): BorderPairDoc {
  return {
    id: `${parsed.slotA}_${parsed.slotB}`,
    slot_a: parsed.slotA,
    slot_b: parsed.slotB,
    ...(meta?.regionA ? { region_a: meta.regionA } : {}),
    ...(meta?.regionB ? { region_b: meta.regionB } : {}),
    city_a: parsed.ourSide === 'a' ? city.id : neighborCityId,
    city_b: parsed.ourSide === 'b' ? city.id : neighborCityId,
    ...(meta?.gatewayId !== undefined ? { gateway_id: meta.gatewayId } : {}),
    version: 0,
    ports: {},
  };
}

function patchPairRegionMetadata(
  pair: BorderPairDoc,
  meta: { regionA?: string; regionB?: string; gatewayId?: string | null },
): BorderPairDoc {
  if (meta.regionA && !pair.region_a) pair.region_a = meta.regionA;
  if (meta.regionB && !pair.region_b) pair.region_b = meta.regionB;
  if (meta.gatewayId !== undefined && pair.gateway_id === undefined) {
    pair.gateway_id = meta.gatewayId;
  }
  return pair;
}

function clonePairWithBase(params: {
  existing: BorderPairDoc | null;
  parsed: ParsedPairSides;
  city: CityDoc;
  neighborCity: CityDoc | null;
  ourSlot?: SlotDoc | null;
  neighborSlot?: SlotDoc | null;
  gatewayId?: string | null;
}): BorderPairDoc {
  const { existing, parsed, city, neighborCity, ourSlot, neighborSlot, gatewayId } = params;
  const meta = {
    regionA: parsed.ourSide === 'a' ? ourSlot?.region_id : neighborSlot?.region_id,
    regionB: parsed.ourSide === 'b' ? ourSlot?.region_id : neighborSlot?.region_id,
    gatewayId,
  };
  if (existing) return patchPairRegionMetadata(structuredClone(existing), meta);
  return createEmptyBorderPairDoc(parsed, city, neighborCity?.id ?? null, meta);
}

function resolveNeighborCityId(
  parsed: ParsedPairSides,
  neighborSlot: SlotDoc | null,
  existingPair: BorderPairDoc | null,
): string | null {
  if (neighborSlot?.city_id) return neighborSlot.city_id;
  if (!existingPair) return null;
  return parsed.ourSide === 'a' ? existingPair.city_b : existingPair.city_a;
}

async function resolveSlotWithCache(
  world: WorldService,
  slotId: string,
  cache?: Map<string, SlotDoc | null>,
): Promise<SlotDoc | null> {
  if (cache?.has(slotId)) return cache.get(slotId) ?? null;
  const slot = (await world.getSlotContext(slotId))?.slot ?? null;
  cache?.set(slotId, slot);
  return slot;
}

function hasOrthogonalEntryInVerified(
  verifiedState: VerifiedCityState,
  kind: BorderPortKind,
  ourEdge: EdgeDirection,
  cell: number,
): boolean {
  if (kind === 'highway') {
    return verifiedState.roads.some(
      (r) => r.grade === 'highway' && isOrthogonalBorderEntry(ourEdge, cell, r.tiles),
    );
  }
  return verifiedState.rails.some((r) => isOrthogonalBorderEntry(ourEdge, cell, r.tiles));
}

function evaluateSinglePortConnected(params: {
  verifiedState: VerifiedCityState;
  pairId: string;
  ourEdge: EdgeDirection;
  cell: number;
  kind: BorderPortKind;
}): boolean {
  const queries: BorderPortConnectivityQuery[] = [
    {
      pairId: params.pairId,
      edge: params.ourEdge,
      cell: params.cell,
      kind: params.kind,
      neighborHasHead: false,
      neighborMatched: false,
    },
  ];
  const res = evaluateBorderPortMatch({
    roads: params.verifiedState.roads,
    rails: params.verifiedState.rails,
    objects: params.verifiedState.objects,
    buildings: params.verifiedState.buildings,
    ports: queries,
    includeConstructing: true,
  });
  return res.ports[0]?.matched ?? false;
}

function resolveBuildHeadSince(
  op: Pick<ImmediateOp, 'constructionId' | 'schemeFinishAt'>,
  verifiedState: VerifiedCityState,
  nowMs: number,
): number {
  if (op.constructionId !== undefined) {
    const construction = verifiedState.constructions.find((c) => c.id === op.constructionId);
    if (construction) return Math.max(nowMs, construction.finishAt);
  }
  if (op.schemeFinishAt !== undefined && op.schemeFinishAt > nowMs) {
    return Math.min(op.schemeFinishAt, nowMs + DAY_MS);
  }
  return nowMs;
}

function resolveConnectHead(
  kind: BorderPortKind,
  requested: BorderPortActiveHead | undefined,
): BorderPortActiveHead | null {
  const head = requested ?? (kind === 'highway' ? 'ramp' : 'freight_station');
  if (kind === 'highway') return head === 'ramp' || head === 'highway' ? head : null;
  return head === 'freight_station' || head === 'rail' ? head : null;
}

function resolveConnectFinishAt(
  op: Pick<ImmediateOp, 'kind' | 'constructionId'>,
  verifiedState: VerifiedCityState,
  nowMs: number,
): number {
  if (op.constructionId !== undefined) {
    const construction = verifiedState.constructions.find((c) => c.id === op.constructionId);
    if (construction) return Math.max(nowMs, construction.finishAt);
  }
  return nowMs + getConnectBorderDurationMs(op.kind);
}

function extractPortSideHeads(
  existingPair: BorderPairDoc | null,
  kind: BorderPortKind,
  ourSide: 'a' | 'b',
) {
  const port = existingPair?.ports[kind];
  const ourDoc = port ? getSideDoc(port, ourSide) : null;
  const otherDoc = port ? getSideDoc(port, otherSideOf(ourSide)) : null;
  return {
    ourHead: ourDoc?.head ?? ('none' as const),
    neighborHead: otherDoc?.head ?? ('none' as const),
    cooldownUntil: ourDoc?.cooldown_until ?? null,
  };
}

interface EvaluateBuildBorderParams {
  op: Pick<ImmediateOp, 'pairId' | 'kind' | 'cell' | 'constructionId' | 'schemeFinishAt'>;
  parsed: ParsedPairSides;
  ourEdge: EdgeDirection;
  gatewayId: string | null;
  ourSlot: SlotDoc;
  neighborSlot: SlotDoc;
  neighborCity: CityDoc | null;
  existingPair: BorderPairDoc | null;
  verifiedState: VerifiedCityState;
  verifiedStorage: VerifiedDataStorage;
  verifiedCache?: Map<string, VerifiedCityState>;
  nowMs: number;
}

async function evaluateBuildBorderOp(
  params: EvaluateBuildBorderParams,
): Promise<EvaluateImmediateOpOutcome> {
  const { op, parsed, ourEdge, gatewayId, ourSlot, neighborSlot, neighborCity, existingPair } =
    params;
  const cell = op.cell ?? -1;
  const sideHeads = extractPortSideHeads(existingPair, op.kind, parsed.ourSide);
  const { allowedCellRanges, otherKindCell } = await computeNeighborAllowedCellRanges({
    ourEdge,
    kind: op.kind,
    neighborSlot,
    neighborCity,
    existingPair,
    verifiedStorage: params.verifiedStorage,
    verifiedCache: params.verifiedCache,
  });
  const orthogonalEntry = hasOrthogonalEntryInVerified(
    params.verifiedState,
    op.kind,
    ourEdge,
    cell,
  );
  const connectedToMainNet =
    orthogonalEntry &&
    evaluateSinglePortConnected({
      verifiedState: params.verifiedState,
      pairId: op.pairId,
      ourEdge,
      cell,
      kind: op.kind,
    });
  const hasActiveNeighbor = neighborCity?.status === 'active';
  const reasonCode = evaluateBuildBorderPrecheck({
    hasNeighborCity: hasActiveNeighbor,
    neighborProtectedUntil: hasActiveNeighbor ? neighborCity.protected_until : null,
    ...sideHeads,
    nowMs: params.nowMs,
    cell,
    allowedCellRanges,
    otherKindCell,
    orthogonalEntry,
    connectedToMainNet,
  });
  return {
    parsed,
    neighborCity,
    ourSlot,
    neighborSlot,
    gatewayId,
    reasonCode,
    resolvedHead: op.kind,
    headSince: resolveBuildHeadSince(op, params.verifiedState, params.nowMs),
  };
}

function checkConnectBorderPreconditions(params: {
  pairId: string;
  kind: BorderPortKind;
  ourSide: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): ImmediateOpReasonCode | null {
  const { pairId, kind, ourSide, port, city, neighborCity, nowMs } = params;
  const otherDoc = getSideDoc(port, otherSideOf(ourSide));
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (!requesting) return 'CELL_UNBUILDABLE';

  const ourDoc = getSideDoc(port, ourSide);
  if (ourDoc.matched || ourDoc.state === 'connected') return 'ALREADY_EXISTS';
  if (ourDoc.state === 'frozen' && ourDoc.connect_construction != null) return 'ALREADY_EXISTS';

  const waiting = evaluateSideWaitingState({
    pairId,
    kind,
    side: ourSide,
    port,
    city,
    neighborCity,
    nowMs,
  });
  return checkConnectBorderAllowed(ourDoc.state ?? 'none', waiting.waitingReason);
}

function evaluateConnectBorderOp(params: {
  op: Pick<ImmediateOp, 'pairId' | 'kind' | 'head' | 'constructionId'>;
  parsed: ParsedPairSides;
  ourEdge: EdgeDirection;
  gatewayId: string | null;
  city: CityDoc;
  ourSlot: SlotDoc;
  neighborSlot: SlotDoc;
  neighborCity: CityDoc | null;
  existingPair: BorderPairDoc | null;
  verifiedState: VerifiedCityState;
  nowMs: number;
}): EvaluateImmediateOpOutcome {
  const {
    op,
    parsed,
    ourEdge,
    gatewayId,
    city,
    ourSlot,
    neighborSlot,
    neighborCity,
    existingPair,
  } = params;
  const base = { parsed, neighborCity, ourSlot, neighborSlot, gatewayId };
  const resolvedHead = resolveConnectHead(op.kind, op.head);
  const port = existingPair?.ports[op.kind];
  if (!resolvedHead || !port) return { ...base, reasonCode: 'CELL_UNBUILDABLE' };

  const preErr = checkConnectBorderPreconditions({
    pairId: op.pairId,
    kind: op.kind,
    ourSide: parsed.ourSide,
    port,
    city,
    neighborCity,
    nowMs: params.nowMs,
  });
  if (preErr !== null) return { ...base, reasonCode: preErr };

  const willConnect = evaluateSinglePortConnected({
    verifiedState: params.verifiedState,
    pairId: op.pairId,
    ourEdge,
    cell: port.cell,
    kind: op.kind,
  });
  return {
    ...base,
    reasonCode: null,
    resolvedHead,
    headSince: resolveConnectFinishAt(op, params.verifiedState, params.nowMs),
    freezesDeadline: willConnect,
  };
}

async function evaluateDemolishOrCancelOp(params: {
  op: Pick<ImmediateOp, 'kind'>;
  parsed: ParsedPairSides;
  existingPair: BorderPairDoc | null;
  repository: CityRepository;
}): Promise<EvaluateImmediateOpOutcome> {
  const port = params.existingPair?.ports[params.op.kind];
  const ourDoc = port ? getSideDoc(port, params.parsed.ourSide) : null;
  const base = {
    parsed: params.parsed,
    ourSlot: null,
    neighborSlot: null,
    gatewayId: params.existingPair?.gateway_id ?? null,
  };
  if (!ourDoc || ourDoc.head === 'none') {
    return { ...base, neighborCity: null, reasonCode: 'CELL_UNBUILDABLE' };
  }
  const neighborCityId = resolveNeighborCityId(params.parsed, null, params.existingPair);
  const neighborCity = neighborCityId ? await params.repository.findCityById(neighborCityId) : null;
  return { ...base, neighborCity, reasonCode: null };
}

function makeRejectedEvalOutcome(
  parsed: ParsedPairSides | null,
  ourSlot: SlotDoc | null = null,
  neighborSlot: SlotDoc | null = null,
): EvaluateImmediateOpOutcome {
  return {
    parsed,
    neighborCity: null,
    ourSlot,
    neighborSlot,
    gatewayId: null,
    reasonCode: 'CELL_UNBUILDABLE',
  };
}

async function loadValidatedBorderPairSlots(params: {
  world: WorldService;
  citySlotId: string;
  neighborSlotId: string;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
}) {
  const [ourSlot, neighborSlot] = await Promise.all([
    params.ourSlot !== undefined
      ? Promise.resolve(params.ourSlot)
      : resolveSlotWithCache(params.world, params.citySlotId, params.neighborSlotCache),
    resolveSlotWithCache(params.world, params.neighborSlotId, params.neighborSlotCache),
  ]);
  if (!ourSlot || !neighborSlot) return { ok: false as const, ourSlot, neighborSlot };
  const adjacency = await resolveValidBorderNeighbor(params.world, ourSlot, neighborSlot);
  if (!adjacency.valid || !adjacency.ourEdge) return { ok: false as const, ourSlot, neighborSlot };
  return {
    ok: true as const,
    ourSlot,
    neighborSlot,
    ourEdge: adjacency.ourEdge,
    gatewayId: adjacency.gatewayId,
  };
}

/** 对单条当场确认操作执行完整只读检查（盖章前第 7 步与盖章后冲突/补做重判共用）。 */
export async function evaluateImmediateOpCheck(params: {
  op: Pick<
    ImmediateOp,
    'type' | 'pairId' | 'kind' | 'head' | 'cell' | 'constructionId' | 'schemeFinishAt'
  >;
  city: CityDoc;
  verifiedState: VerifiedCityState;
  existingPair: BorderPairDoc | null;
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  nowMs: number;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
  neighborVerifiedCache?: Map<string, VerifiedCityState>;
}): Promise<EvaluateImmediateOpOutcome> {
  const parsed = parsePairSides(params.op.pairId, params.city.slot_id);
  if (!parsed) return makeRejectedEvalOutcome(null);
  if (params.op.type === 'demolish_border' || params.op.type === 'cancel_stub') {
    return evaluateDemolishOrCancelOp({
      op: params.op,
      parsed,
      existingPair: params.existingPair,
      repository: params.repository,
    });
  }

  const slots = await loadValidatedBorderPairSlots({
    world: params.world,
    citySlotId: params.city.slot_id,
    neighborSlotId: parsed.neighborSlotId,
    ourSlot: params.ourSlot,
    neighborSlotCache: params.neighborSlotCache,
  });
  if (!slots.ok) return makeRejectedEvalOutcome(parsed, slots.ourSlot, slots.neighborSlot);

  const neighborCityId = resolveNeighborCityId(parsed, slots.neighborSlot, params.existingPair);
  const neighborCity = neighborCityId ? await params.repository.findCityById(neighborCityId) : null;
  const shared = {
    parsed,
    ourEdge: slots.ourEdge,
    gatewayId: slots.gatewayId,
    ourSlot: slots.ourSlot,
    neighborSlot: slots.neighborSlot,
    neighborCity,
    existingPair: params.existingPair,
    verifiedState: params.verifiedState,
    nowMs: params.nowMs,
  };
  if (params.op.type === 'connect_border') {
    return evaluateConnectBorderOp({ ...shared, op: params.op, city: params.city });
  }
  return evaluateBuildBorderOp({
    ...shared,
    op: params.op,
    verifiedStorage: params.verifiedStorage,
    verifiedCache: params.neighborVerifiedCache,
  });
}

function isConnectOpApplied(op: LastBatchImmediateOpRecord, ourDoc: BorderPortSideDoc): boolean {
  if (ourDoc.state === 'connected' || ourDoc.matched === true) return true;
  if (op.freezesDeadline === false) {
    const expectedHead = op.head ?? (op.kind === 'highway' ? 'ramp' : 'freight_station');
    return ourDoc.head === expectedHead;
  }
  return op.constructionId != null && ourDoc.connect_construction === op.constructionId;
}

/** 判断某条当场确认操作的目标状态是否已落库（或已登记为服务端取消）。 */
export function isImmediateOpAlreadyApplied(
  op: LastBatchImmediateOpRecord,
  pair: BorderPairDoc | null,
): boolean {
  const port = pair?.ports[op.kind];
  if (!port) return op.type === 'demolish_border' || op.type === 'cancel_stub';
  const ourDoc = getSideDoc(port, op.side);
  if (op.constructionId != null && ourDoc.cancelled_construction === op.constructionId) return true;
  if (op.type === 'build_border') {
    return ourDoc.head === op.kind && (op.cell == null || port.cell === op.cell);
  }
  if (op.type === 'connect_border') return isConnectOpApplied(op, ourDoc);
  return ourDoc.head === 'none';
}

function applyBuildBorderToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderSideEffects {
  const { op, nextPair, neighborCity, nowMs } = params;
  const cell = op.cell ?? 128;
  const headSince = op.schemeFinishAt != null ? Math.max(nowMs, op.schemeFinishAt) : nowMs;
  const existingPort = nextPair.ports[op.kind];
  const ourSideDoc: BorderPortSideDoc = {
    ...(existingPort ? getSideDoc(existingPort, op.side) : emptyPortSide()),
    head: op.kind,
    head_since: headSince,
    matched: true,
    state: 'none',
    cancelled_construction: null,
  };
  const otherSide = otherSideOf(op.side);
  const prevOtherDoc = existingPort ? getSideDoc(existingPort, otherSide) : emptyPortSide();
  const nextOtherDoc: BorderPortSideDoc = { ...prevOtherDoc, since: Math.max(nowMs, headSince) };
  const started = startSideDeadlineIfReady({
    pairId: op.pairId,
    kind: op.kind,
    targetSide: otherSide,
    cell,
    targetDoc: nextOtherDoc,
    requesterDoc: ourSideDoc,
    targetCity: neighborCity,
    nowMs,
  });

  nextPair.ports[op.kind] =
    op.side === 'a'
      ? {
          cell,
          ever_connected: existingPort?.ever_connected ?? false,
          side_a: ourSideDoc,
          side_b: nextOtherDoc,
        }
      : {
          cell,
          ever_connected: existingPort?.ever_connected ?? false,
          side_a: nextOtherDoc,
          side_b: ourSideDoc,
        };
  return { ...EMPTY_BORDER_EFFECTS, ...started };
}

function applyConnectBorderToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BorderSideEffects {
  const { op, nextPair, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const port = nextPair.ports[op.kind];
  if (!port) return EMPTY_BORDER_EFFECTS;
  const ourDoc = getSideDoc(port, op.side);
  const head: BorderPortActiveHead =
    op.head ?? (op.kind === 'highway' ? 'ramp' : 'freight_station');
  const finishAt =
    op.schemeFinishAt !== undefined
      ? Math.max(nowMs, op.schemeFinishAt)
      : nowMs + getConnectBorderDurationMs(op.kind);

  ourDoc.head = head;
  ourDoc.head_since = finishAt;

  // G2d：方案连不到主片路网 -> 正常建造落地，但不冻结期限
  if (op.freezesDeadline === false) {
    ourDoc.connect_construction = null;
    ourDoc.connect_finish = null;
    return EMPTY_BORDER_EFFECTS;
  }

  if (finishAt > nowMs) {
    const freeze = computeFreezeState({
      currentState: ourDoc.state ?? 'running',
      deadline: ourDoc.deadline ?? null,
      connectFinish: finishAt,
      nowMs,
    });
    ourDoc.state = freeze.state;
    ourDoc.connect_construction = op.constructionId ?? null;
    ourDoc.connect_finish = finishAt;
    ourDoc.remaining = freeze.remaining;
    ourDoc.freeze_until = freeze.freezeUntil;
    return EMPTY_BORDER_EFFECTS;
  }

  return applyPortSideConnected({
    pairId: op.pairId,
    kind: op.kind,
    side: op.side,
    port,
    city,
    neighborCity,
    noticeSuffix: String(expectedSyncSeq),
    nowMs,
  });
}

function shouldPrunePortDoc(port: BorderPortDoc, nowMs: number): boolean {
  const a = port.side_a;
  const b = port.side_b;
  if (a.head !== 'none' || b.head !== 'none') return false;
  if (a.cancelled_construction != null || b.cancelled_construction != null) return false;
  if ((a.cooldown_until ?? 0) > nowMs || (b.cooldown_until ?? 0) > nowMs) return false;
  return true;
}

function clearSideDeadlineFields(sideDoc: BorderPortSideDoc): void {
  sideDoc.state = 'none';
  sideDoc.since = null;
  sideDoc.deadline = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.notified = 0;
}

function clearSideHeadFields(sideDoc: BorderPortSideDoc): void {
  sideDoc.head = 'none';
  sideDoc.head_since = null;
  sideDoc.matched = false;
  sideDoc.connect_construction = null;
  sideDoc.connect_finish = null;
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.split_strikes = 0;
}

function applyCancelStubWithCooldown(params: {
  op: LastBatchImmediateOpRecord;
  port: BorderPortDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderSideEffects {
  const { op, port, neighborCity, nowMs } = params;
  const ourDoc = getSideDoc(port, op.side);
  const otherSide = otherSideOf(op.side);
  const otherDoc = getSideDoc(port, otherSide);

  clearSideHeadFields(ourDoc);
  clearSideDeadlineFields(ourDoc);
  ourDoc.cooldown_until = nowMs + BALANCE_CONFIG_V1.map.worldRules.borderStubCooldownDays * DAY_MS;

  clearSideDeadlineFields(otherDoc);
  const neighborRef: RunningPortRef = { pairId: op.pairId, kind: op.kind, side: otherSide };
  const clearNeighborRunning =
    neighborCity?.status === 'active' &&
    isSameRunningPortRef(neighborCity.running_port, neighborRef);

  return {
    lineHeadMail: null,
    resolveLineHeadMail:
      neighborCity?.status === 'active'
        ? {
            mailId: makeLineHeadMailId(op.pairId, otherSide, op.kind),
            cityId: neighborCity.id,
            nowMs,
          }
        : null,
    noticeMail: null,
    runningPortUpdate: clearNeighborRunning
      ? {
          targetCityId: neighborCity.id,
          expectedRunningPort: neighborCity.running_port,
          nextRunningPort: null,
        }
      : null,
    promoteCityId: clearNeighborRunning ? neighborCity.id : null,
  };
}

function clearNoRequestAfterDemolish(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  noticeMail: BorderSideEffects['noticeMail'];
  nowMs: number;
}): BorderSideEffects {
  const { op, nextPair, port, city, neighborCity, noticeMail, nowMs } = params;
  const ourDoc = getSideDoc(port, op.side);
  const otherSide = otherSideOf(op.side);
  const otherDoc = getSideDoc(port, otherSide);
  clearSideDeadlineFields(ourDoc);

  let runningPortUpdate: BorderSideEffects['runningPortUpdate'] = null;
  let resolveLineHeadMail: BorderSideEffects['resolveLineHeadMail'] = null;
  let promoteCityId: string | null = null;
  const ourRef: RunningPortRef = { pairId: op.pairId, kind: op.kind, side: op.side };
  const neighborRef: RunningPortRef = { pairId: op.pairId, kind: op.kind, side: otherSide };

  if (otherDoc.head === 'none') {
    clearSideDeadlineFields(otherDoc);
    if (neighborCity?.status === 'active') {
      resolveLineHeadMail = {
        mailId: makeLineHeadMailId(op.pairId, otherSide, op.kind),
        cityId: neighborCity.id,
        nowMs,
      };
      if (isSameRunningPortRef(neighborCity.running_port, neighborRef)) {
        runningPortUpdate = {
          targetCityId: neighborCity.id,
          expectedRunningPort: neighborCity.running_port,
          nextRunningPort: null,
        };
        promoteCityId = neighborCity.id;
      }
    }
    if (shouldPrunePortDoc(port, nowMs)) Reflect.deleteProperty(nextPair.ports, op.kind);
  } else if (isSameRunningPortRef(city.running_port, ourRef)) {
    runningPortUpdate = {
      targetCityId: city.id,
      expectedRunningPort: city.running_port,
      nextRunningPort: null,
    };
    promoteCityId = city.id;
  }

  return { lineHeadMail: null, resolveLineHeadMail, noticeMail, runningPortUpdate, promoteCityId };
}

function applyDemolishBorderToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BorderSideEffects {
  const { op, nextPair, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const port = nextPair.ports[op.kind];
  if (!port) return EMPTY_BORDER_EFFECTS;
  const ourDoc = getSideDoc(port, op.side);
  const otherDoc = getSideDoc(port, otherSideOf(op.side));
  clearSideHeadFields(ourDoc);

  const noticeMail: BorderSideEffects['noticeMail'] =
    neighborCity?.status === 'active'
      ? {
          mail: buildNoticeMail({
            id: `neighbor_removed_${op.pairId}_${op.side}_${op.kind}_${String(expectedSyncSeq)}`,
            recipientCity: neighborCity,
            kind: 'neighbor_removed',
            payload: { pairId: op.pairId, kind: op.kind, cell: port.cell, cityId: city.id },
            nowMs,
          }),
          recipientCityId: neighborCity.id,
        }
      : null;

  const neighborRequestsUs = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (neighborRequestsUs) {
    ourDoc.since = Math.max(nowMs, otherDoc.head_since ?? 0);
    const started = startSideDeadlineIfReady({
      pairId: op.pairId,
      kind: op.kind,
      targetSide: op.side,
      cell: port.cell,
      targetDoc: ourDoc,
      requesterDoc: otherDoc,
      targetCity: city,
      nowMs,
    });
    return { ...EMPTY_BORDER_EFFECTS, ...started, noticeMail };
  }
  return clearNoRequestAfterDemolish({ op, nextPair, port, city, neighborCity, noticeMail, nowMs });
}

function dispatchPairMutationOp(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): BorderSideEffects {
  const { op, nextPair, city, neighborCity, expectedSyncSeq, nowMs } = params;
  if (op.type === 'build_border') {
    return applyBuildBorderToPair({ op, nextPair, neighborCity, nowMs });
  }
  if (op.type === 'connect_border') {
    return applyConnectBorderToPair({ op, nextPair, city, neighborCity, expectedSyncSeq, nowMs });
  }
  const port = nextPair.ports[op.kind];
  if (!port) return EMPTY_BORDER_EFFECTS;
  if (op.type === 'cancel_stub') {
    const otherDoc = getSideDoc(port, otherSideOf(op.side));
    const action = resolveCancelStubAction({
      head: otherDoc.head,
      connectConstruction: otherDoc.connect_construction ?? null,
    });
    if (action === 'cancel_with_cooldown') {
      return applyCancelStubWithCooldown({ op, port, neighborCity, nowMs });
    }
  }
  return applyDemolishBorderToPair({ op, nextPair, city, neighborCity, expectedSyncSeq, nowMs });
}

/** 构造单条当场确认操作的 border_pair 事务载荷（含对方 ports_version、线头信、通知信与 running_port）。 */
export function buildBorderPairMutationTx(params: {
  op: LastBatchImmediateOpRecord;
  parsed: ParsedPairSides;
  existingPair: BorderPairDoc | null;
  city: CityDoc;
  neighborCity: CityDoc | null;
  ourSlot?: SlotDoc | null;
  neighborSlot?: SlotDoc | null;
  gatewayId?: string | null;
  expectedSyncSeq: number;
  nowMs: number;
}): { txInput: ApplyBorderPairMutationTxInput; promoteCityId: string | null } {
  const { op, parsed, existingPair, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const expectedVersion = existingPair?.version ?? 0;
  const nextPair = clonePairWithBase({
    existing: existingPair,
    parsed,
    city,
    neighborCity,
    ourSlot: params.ourSlot,
    neighborSlot: params.neighborSlot,
    gatewayId: params.gatewayId,
  });
  nextPair.version = expectedVersion + 1;

  const effects = dispatchPairMutationOp({
    op,
    nextPair,
    city,
    neighborCity,
    expectedSyncSeq,
    nowMs,
  });
  const cityA = parsed.ourSide === 'a' ? city : neighborCity;
  const cityB = parsed.ourSide === 'b' ? city : neighborCity;
  nextPair.next_due_at = recomputePairNextDueAt(nextPair, cityA, cityB, nowMs);

  return {
    txInput: {
      actorCityId: city.id,
      expectedSyncSeq,
      pairId: op.pairId,
      expectedVersion,
      nextPair,
      notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
      lineHeadMail: effects.lineHeadMail,
      resolveLineHeadMail: effects.resolveLineHeadMail,
      noticeMail: effects.noticeMail,
      runningPortUpdate: effects.runningPortUpdate,
    },
    promoteCityId: effects.promoteCityId,
  };
}

/** 构造取消边界工程时的 border_pair 更新文档（在本侧写入 cancelled_construction）。 */
export function buildCancelledConstructionPair(
  existingPair: BorderPairDoc,
  op: LastBatchImmediateOpRecord,
): BorderPairDoc {
  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const existingPort = nextPair.ports[op.kind];
  if (existingPort) {
    const ourDoc = getSideDoc(existingPort, op.side);
    ourDoc.cancelled_construction = op.constructionId ?? null;
  } else {
    const ourDoc: BorderPortSideDoc = {
      ...emptyPortSide(),
      cancelled_construction: op.constructionId ?? null,
    };
    nextPair.ports[op.kind] =
      op.side === 'a'
        ? { cell: op.cell ?? 128, side_a: ourDoc, side_b: emptyPortSide() }
        : { cell: op.cell ?? 128, side_a: emptyPortSide(), side_b: ourDoc };
  }
  return nextPair;
}

/** 将清单记录转为返回给客户端的 ImmediateOpResult。 */
export function toImmediateOpResult(record: LastBatchImmediateOpRecord): ImmediateOpResult {
  const result: ImmediateOpResult = {
    opId: record.opId,
    type: record.type,
    pairId: record.pairId,
    kind: record.kind,
    status: record.status,
  };
  if (record.reasonCode !== undefined) result.reasonCode = record.reasonCode;
  if (record.freezesDeadline !== undefined) result.freezesDeadline = record.freezesDeadline;
  if (record.status === 'cancelled' && record.cancelledRefund !== undefined) {
    result.cancelledRefund = record.cancelledRefund;
  }
  return result;
}
