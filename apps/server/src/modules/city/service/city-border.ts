import type {
  BorderPortKind,
  ImmediateOp,
  ImmediateOpReasonCode,
  ImmediateOpResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, type VerifiedCityState } from '@city-link/sim';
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
  MailDoc,
  RunningPortRef,
} from '../repository/city-repository';

export interface ParsedPairSides {
  slotA: string;
  slotB: string;
  ourSide: 'a' | 'b';
  neighborSlotId: string;
}

/** 构造线头信固定主键（不带 city_id，换主人时原地覆写）。 */
export function makeLineHeadMailId(pairId: string, side: 'a' | 'b', kind: BorderPortKind): string {
  return `${pairId}_${side}_${kind}`;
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

export function getSideDoc(port: BorderPortDoc, side: 'a' | 'b'): BorderPortSideDoc {
  return side === 'a' ? port.side_a : port.side_b;
}

export function otherSideOf(side: 'a' | 'b'): 'a' | 'b' {
  return side === 'a' ? 'b' : 'a';
}

function emptySide(): BorderPortSideDoc {
  return { head: 'none', state: 'none', matched: false };
}

/** 构造尚未落库的初始空 border_pair 文档（version = 0）。 */
export function createEmptyBorderPairDoc(
  parsed: ParsedPairSides,
  city: CityDoc,
  neighborCityId: string | null,
): BorderPairDoc {
  return {
    id: `${parsed.slotA}_${parsed.slotB}`,
    slot_a: parsed.slotA,
    slot_b: parsed.slotB,
    city_a: parsed.ourSide === 'a' ? city.id : neighborCityId,
    city_b: parsed.ourSide === 'b' ? city.id : neighborCityId,
    version: 0,
    ports: {},
  };
}

function clonePairWithBase(
  existing: BorderPairDoc | null,
  parsed: ParsedPairSides,
  city: CityDoc,
  neighborCity: CityDoc | null,
): BorderPairDoc {
  if (existing) {
    return structuredClone(existing);
  }
  return createEmptyBorderPairDoc(parsed, city, neighborCity?.id ?? null);
}

function resolveNeighborEdge(
  neighborSlot: SlotDoc,
  ourSlot: SlotDoc,
): 'N' | 'E' | 'S' | 'W' | null {
  if (neighborSlot.country_id !== ourSlot.country_id) return null;
  const dx = neighborSlot.gx - ourSlot.gx;
  const dy = neighborSlot.gy - ourSlot.gy;
  if (dx === 1 && dy === 0) return 'W';
  if (dx === -1 && dy === 0) return 'E';
  if (dy === 1 && dx === 0) return 'N';
  if (dy === -1 && dx === 0) return 'S';
  return null;
}

function isCellBuildableOnNeighbor(neighborSlot: SlotDoc, ourSlot: SlotDoc, cell: number): boolean {
  const edgeKey = resolveNeighborEdge(neighborSlot, ourSlot);
  if (!edgeKey) return false;
  if (!neighborSlot.edge_buildable) return true;
  const ranges = neighborSlot.edge_buildable[edgeKey];
  if (ranges.length === 0) return false;
  return ranges.some((span) => cell >= span.start && cell <= span.end);
}

function hasRequiredMainNetwork(kind: BorderPortKind, verifiedState: VerifiedCityState): boolean {
  if (verifiedState.buildings.length === 0) return true;
  return kind === 'highway' ? verifiedState.roads.length > 0 : verifiedState.rails.length > 0;
}

function checkSameKindConflict(
  existingPort: BorderPortDoc,
  ourSide: 'a' | 'b',
  nowMs: number,
): ImmediateOpReasonCode | null {
  const ourDoc = getSideDoc(existingPort, ourSide);
  const otherDoc = getSideDoc(existingPort, otherSideOf(ourSide));
  if (ourDoc.head !== 'none') return 'ALREADY_EXISTS';
  if (otherDoc.head !== 'none') return 'TAKEN_BY_NEIGHBOR';
  if (ourDoc.cooldown_until && ourDoc.cooldown_until > nowMs) return 'COOLDOWN';
  return null;
}

function checkExistingPortConflicts(
  op: Pick<ImmediateOp, 'kind' | 'cell'>,
  ourSide: 'a' | 'b',
  existingPair: BorderPairDoc | null,
  nowMs: number,
): ImmediateOpReasonCode | null {
  const existingPort = existingPair?.ports[op.kind];
  if (existingPort) {
    const conflict = checkSameKindConflict(existingPort, ourSide, nowMs);
    if (conflict) return conflict;
  }
  const otherKind: BorderPortKind = op.kind === 'highway' ? 'rail' : 'highway';
  const otherPort = existingPair?.ports[otherKind];
  const cell = op.cell ?? 128;
  if (
    otherPort &&
    Math.abs(cell - otherPort.cell) < BALANCE_CONFIG_V1.map.worldRules.minBorderPortSpacing
  ) {
    return 'TOO_CLOSE';
  }
  return null;
}

function checkBuildBorderConditions(params: {
  op: Pick<ImmediateOp, 'kind' | 'cell'>;
  ourSide: 'a' | 'b';
  existingPair: BorderPairDoc | null;
  neighborCity: CityDoc | null;
  neighborSlot: SlotDoc;
  ourSlot: SlotDoc;
  verifiedState: VerifiedCityState;
  nowMs: number;
}): ImmediateOpReasonCode | null {
  const { op, ourSide, existingPair, neighborCity, neighborSlot, ourSlot, verifiedState, nowMs } =
    params;
  if (neighborCity?.status === 'active' && neighborCity.protected_until > nowMs) {
    return 'NEIGHBOR_PROTECTED';
  }
  const portConflict = checkExistingPortConflicts(op, ourSide, existingPair, nowMs);
  if (portConflict) return portConflict;
  if (!isCellBuildableOnNeighbor(neighborSlot, ourSlot, op.cell ?? 128)) {
    return 'CELL_UNBUILDABLE';
  }
  if (!hasRequiredMainNetwork(op.kind, verifiedState)) {
    return 'NOT_CONNECTED_MAIN_NET';
  }
  return null;
}

function checkConnectBorderConditions(
  op: Pick<ImmediateOp, 'kind'>,
  ourSide: 'a' | 'b',
  existingPair: BorderPairDoc | null,
): ImmediateOpReasonCode | null {
  const port = existingPair?.ports[op.kind];
  if (!port) return 'CELL_UNBUILDABLE';
  const otherDoc = getSideDoc(port, otherSideOf(ourSide));
  if (otherDoc.head !== 'highway' && otherDoc.head !== 'rail') {
    return 'CELL_UNBUILDABLE';
  }
  const ourDoc = getSideDoc(port, ourSide);
  if (ourDoc.matched || ourDoc.state === 'connected') {
    return 'ALREADY_EXISTS';
  }
  return null;
}

function checkDemolishOrCancelConditions(
  op: Pick<ImmediateOp, 'kind'>,
  ourSide: 'a' | 'b',
  existingPair: BorderPairDoc | null,
): ImmediateOpReasonCode | null {
  const port = existingPair?.ports[op.kind];
  if (!port) return 'CELL_UNBUILDABLE';
  const ourDoc = getSideDoc(port, ourSide);
  return ourDoc.head === 'none' ? 'CELL_UNBUILDABLE' : null;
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
  if (cache?.has(slotId)) {
    return cache.get(slotId) ?? null;
  }
  const slot = (await world.getSlotContext(slotId))?.slot ?? null;
  cache?.set(slotId, slot);
  return slot;
}

async function evaluateDemolishOrCancelOp(params: {
  op: Pick<ImmediateOp, 'kind'>;
  parsed: ParsedPairSides;
  existingPair: BorderPairDoc | null;
  repository: CityRepository;
}): Promise<{
  parsed: ParsedPairSides;
  neighborCity: CityDoc | null;
  reasonCode: ImmediateOpReasonCode | null;
}> {
  const reasonCode = checkDemolishOrCancelConditions(
    params.op,
    params.parsed.ourSide,
    params.existingPair,
  );
  if (reasonCode) {
    return { parsed: params.parsed, neighborCity: null, reasonCode };
  }
  const neighborCityId = resolveNeighborCityId(params.parsed, null, params.existingPair);
  const neighborCity = neighborCityId ? await params.repository.findCityById(neighborCityId) : null;
  return { parsed: params.parsed, neighborCity, reasonCode: null };
}

/** 对单条当场确认操作执行只读检查（盖章前第 7 步与盖章后冲突/补做重判共用）。 */
export async function evaluateImmediateOpCheck(params: {
  op: Pick<ImmediateOp, 'type' | 'pairId' | 'kind' | 'cell'>;
  city: CityDoc;
  verifiedState: VerifiedCityState;
  existingPair: BorderPairDoc | null;
  repository: CityRepository;
  world: WorldService;
  nowMs: number;
  ourSlot?: SlotDoc | null;
  neighborSlotCache?: Map<string, SlotDoc | null>;
}): Promise<{
  parsed: ParsedPairSides | null;
  neighborCity: CityDoc | null;
  reasonCode: ImmediateOpReasonCode | null;
}> {
  const parsed = parsePairSides(params.op.pairId, params.city.slot_id);
  if (!parsed) {
    return { parsed: null, neighborCity: null, reasonCode: 'CELL_UNBUILDABLE' };
  }
  if (params.op.type === 'demolish_border' || params.op.type === 'cancel_stub') {
    return evaluateDemolishOrCancelOp({
      op: params.op,
      parsed,
      existingPair: params.existingPair,
      repository: params.repository,
    });
  }

  const [ourSlot, neighborSlot] = await Promise.all([
    params.ourSlot !== undefined
      ? Promise.resolve(params.ourSlot)
      : resolveSlotWithCache(params.world, params.city.slot_id, params.neighborSlotCache),
    resolveSlotWithCache(params.world, parsed.neighborSlotId, params.neighborSlotCache),
  ]);
  if (!ourSlot || !neighborSlot || !resolveNeighborEdge(neighborSlot, ourSlot)) {
    return { parsed, neighborCity: null, reasonCode: 'CELL_UNBUILDABLE' };
  }

  const neighborCityId = resolveNeighborCityId(parsed, neighborSlot, params.existingPair);
  const neighborCity = neighborCityId ? await params.repository.findCityById(neighborCityId) : null;
  const reasonCode =
    params.op.type === 'connect_border'
      ? checkConnectBorderConditions(params.op, parsed.ourSide, params.existingPair)
      : checkBuildBorderConditions({
          op: params.op,
          ourSide: parsed.ourSide,
          existingPair: params.existingPair,
          neighborCity,
          neighborSlot,
          ourSlot,
          verifiedState: params.verifiedState,
          nowMs: params.nowMs,
        });
  return { parsed, neighborCity, reasonCode };
}

function isConnectOpApplied(op: LastBatchImmediateOpRecord, ourDoc: BorderPortSideDoc): boolean {
  if (ourDoc.state === 'connected' || ourDoc.matched === true) return true;
  return op.constructionId != null && ourDoc.connect_construction === op.constructionId;
}

/** 判断某条当场确认操作的目标状态是否已落库（或已登记为服务端取消）。 */
export function isImmediateOpAlreadyApplied(
  op: LastBatchImmediateOpRecord,
  pair: BorderPairDoc | null,
): boolean {
  const port = pair?.ports[op.kind];
  if (!port) {
    return op.type === 'demolish_border' || op.type === 'cancel_stub';
  }
  const ourDoc = getSideDoc(port, op.side);
  if (op.constructionId != null && ourDoc.cancelled_construction === op.constructionId) {
    return true;
  }
  if (op.type === 'build_border') {
    return ourDoc.head === op.kind && (op.cell == null || port.cell === op.cell);
  }
  if (op.type === 'connect_border') {
    return isConnectOpApplied(op, ourDoc);
  }
  return ourDoc.head === 'none';
}

function buildLineHeadMail(params: {
  pairId: string;
  targetSide: 'a' | 'b';
  kind: BorderPortKind;
  cell: number;
  deadline: number;
  recipientCity: CityDoc;
  nowMs: number;
}): MailDoc {
  return {
    id: makeLineHeadMailId(params.pairId, params.targetSide, params.kind),
    player_id: params.recipientCity.player_id,
    city_id: params.recipientCity.id,
    category: 'action_required',
    kind: 'border_port_deadline',
    payload: {
      pairId: params.pairId,
      kind: params.kind,
      side: params.targetSide,
      cell: params.cell,
      deadline: params.deadline,
    },
    created_at: params.nowMs,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
}

function configureNeighborDeadlineForBuild(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  nextOtherDoc: BorderPortSideDoc;
  otherSide: 'a' | 'b';
  neighborCity: CityDoc | null;
  cell: number;
  nowMs: number;
}): Pick<ApplyBorderPairMutationTxInput, 'lineHeadMail' | 'runningPortUpdate'> {
  const { op, nextPair, nextOtherDoc, otherSide, neighborCity, cell, nowMs } = params;
  if (neighborCity?.status !== 'active' || neighborCity.protected_until > nowMs) {
    nextOtherDoc.state = 'waiting';
    return { lineHeadMail: null, runningPortUpdate: null };
  }
  if (neighborCity.running_port !== null) {
    nextOtherDoc.state = 'queued';
    return { lineHeadMail: null, runningPortUpdate: null };
  }

  const deadline = nowMs + BALANCE_CONFIG_V1.time.borderStubDeadlineDays * DAY_MS;
  nextOtherDoc.state = 'running';
  nextOtherDoc.deadline = deadline;
  nextOtherDoc.notified = 0;
  const prevDue = nextPair.next_due_at;
  nextPair.next_due_at = prevDue != null ? Math.min(prevDue, deadline) : deadline;

  const nextRef: RunningPortRef = { pairId: op.pairId, kind: op.kind, side: otherSide };
  return {
    runningPortUpdate: {
      targetCityId: neighborCity.id,
      expectedRunningPort: null,
      nextRunningPort: nextRef,
    },
    lineHeadMail: {
      mail: buildLineHeadMail({
        pairId: op.pairId,
        targetSide: otherSide,
        kind: op.kind,
        cell,
        deadline,
        recipientCity: neighborCity,
        nowMs,
      }),
      recipientCityId: neighborCity.id,
    },
  };
}

function applyBuildBorderToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): Pick<ApplyBorderPairMutationTxInput, 'lineHeadMail' | 'runningPortUpdate'> {
  const { op, nextPair, neighborCity, nowMs } = params;
  const cell = op.cell ?? 128;
  const existingPort = nextPair.ports[op.kind];
  const ourSideDoc: BorderPortSideDoc = {
    ...(existingPort ? getSideDoc(existingPort, op.side) : emptySide()),
    head: op.kind,
    head_since: nowMs,
    matched: true,
    state: 'none',
    cancelled_construction: null,
  };
  const otherSide = otherSideOf(op.side);
  const prevOtherDoc = existingPort ? getSideDoc(existingPort, otherSide) : emptySide();
  const nextOtherDoc: BorderPortSideDoc = { ...prevOtherDoc, since: nowMs };
  const sideEffects = configureNeighborDeadlineForBuild({
    op,
    nextPair,
    nextOtherDoc,
    otherSide,
    neighborCity,
    cell,
    nowMs,
  });

  nextPair.ports[op.kind] =
    op.side === 'a'
      ? { cell, side_a: ourSideDoc, side_b: nextOtherDoc }
      : { cell, side_a: nextOtherDoc, side_b: ourSideDoc };
  return sideEffects;
}

function isSamePortRef(ref: RunningPortRef | null, op: LastBatchImmediateOpRecord): boolean {
  return ref?.pairId === op.pairId && ref.kind === op.kind && ref.side === op.side;
}

function applyConnectBorderToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  city: CityDoc;
  nowMs: number;
}): ApplyBorderPairMutationTxInput['runningPortUpdate'] {
  const { op, nextPair, city, nowMs } = params;
  const port = nextPair.ports[op.kind];
  if (!port) return null;
  const ourDoc = getSideDoc(port, op.side);
  const durationMs = getConnectBorderDurationMs(op.kind);
  const finishAt = nowMs + durationMs;
  ourDoc.head = op.kind === 'highway' ? 'ramp' : 'freight_station';

  if (durationMs > 0) {
    ourDoc.state = 'frozen';
    ourDoc.connect_construction = op.constructionId ?? null;
    ourDoc.connect_finish = finishAt;
    ourDoc.remaining = ourDoc.deadline ? Math.max(0, ourDoc.deadline - nowMs) : null;
    ourDoc.freeze_until = finishAt + BALANCE_CONFIG_V1.time.borderFreezeGraceSec * 1000;
    return null;
  }

  ourDoc.matched = true;
  ourDoc.state = 'connected';
  ourDoc.last_matched_at = nowMs;
  ourDoc.deadline = null;
  ourDoc.connect_construction = null;
  ourDoc.connect_finish = null;
  if (!isSamePortRef(city.running_port, op)) return null;
  return {
    targetCityId: city.id,
    expectedRunningPort: city.running_port,
    nextRunningPort: null,
  };
}

function applyDemolishOrCancelToPair(params: {
  op: LastBatchImmediateOpRecord;
  nextPair: BorderPairDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): ApplyBorderPairMutationTxInput['runningPortUpdate'] {
  const { op, nextPair, neighborCity, nowMs } = params;
  const port = nextPair.ports[op.kind];
  if (!port) return null;
  const ourDoc = getSideDoc(port, op.side);
  const otherSide = otherSideOf(op.side);
  const otherDoc = getSideDoc(port, otherSide);

  ourDoc.head = 'none';
  ourDoc.head_since = null;
  ourDoc.matched = false;
  ourDoc.state = 'none';
  ourDoc.connect_construction = null;
  ourDoc.connect_finish = null;
  if (op.type === 'cancel_stub') {
    ourDoc.cooldown_until =
      nowMs + BALANCE_CONFIG_V1.map.worldRules.borderStubCooldownDays * DAY_MS;
  }

  let runningPortUpdate: ApplyBorderPairMutationTxInput['runningPortUpdate'] = null;
  if (otherDoc.head === 'none') {
    otherDoc.state = 'none';
    otherDoc.deadline = null;
    if (
      neighborCity?.running_port?.pairId === op.pairId &&
      neighborCity.running_port.kind === op.kind &&
      neighborCity.running_port.side === otherSide
    ) {
      runningPortUpdate = {
        targetCityId: neighborCity.id,
        expectedRunningPort: neighborCity.running_port,
        nextRunningPort: null,
      };
    }
  }
  return runningPortUpdate;
}

/** 构造单条当场确认操作的 border_pair 事务载荷（含对方 ports_version、线头信与 running_port）。 */
export function buildBorderPairMutationTx(params: {
  op: LastBatchImmediateOpRecord;
  parsed: ParsedPairSides;
  existingPair: BorderPairDoc | null;
  city: CityDoc;
  neighborCity: CityDoc | null;
  expectedSyncSeq: number;
  nowMs: number;
}): ApplyBorderPairMutationTxInput {
  const { op, parsed, existingPair, city, neighborCity, expectedSyncSeq, nowMs } = params;
  const expectedVersion = existingPair?.version ?? 0;
  const nextPair = clonePairWithBase(existingPair, parsed, city, neighborCity);
  nextPair.version = expectedVersion + 1;

  let lineHeadMail: ApplyBorderPairMutationTxInput['lineHeadMail'] = null;
  let runningPortUpdate: ApplyBorderPairMutationTxInput['runningPortUpdate'];

  if (op.type === 'build_border') {
    const built = applyBuildBorderToPair({ op, nextPair, neighborCity, nowMs });
    lineHeadMail = built.lineHeadMail;
    runningPortUpdate = built.runningPortUpdate;
  } else if (op.type === 'connect_border') {
    runningPortUpdate = applyConnectBorderToPair({ op, nextPair, city, nowMs });
  } else {
    runningPortUpdate = applyDemolishOrCancelToPair({ op, nextPair, neighborCity, nowMs });
  }

  return {
    actorCityId: city.id,
    expectedSyncSeq,
    pairId: op.pairId,
    expectedVersion,
    nextPair,
    notifyCityId: neighborCity?.status === 'active' ? neighborCity.id : null,
    lineHeadMail,
    runningPortUpdate,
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
      ...emptySide(),
      cancelled_construction: op.constructionId ?? null,
    };
    nextPair.ports[op.kind] =
      op.side === 'a'
        ? { cell: op.cell ?? 128, side_a: ourDoc, side_b: emptySide() }
        : { cell: op.cell ?? 128, side_a: emptySide(), side_b: ourDoc };
  }
  return nextPair;
}

/** 构造冻结中接线头完工后转为 connected 的事务载荷。 */
export function buildCompleteFrozenPortTx(params: {
  existingPair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  city: CityDoc;
  neighborCityId: string | null;
  expectedSyncSeq: number;
  nowMs: number;
}): ApplyBorderPairMutationTxInput | null {
  const { existingPair, kind, side, city, neighborCityId, expectedSyncSeq, nowMs } = params;
  const existingPort = existingPair.ports[kind];
  if (!existingPort) return null;
  const existingSide = getSideDoc(existingPort, side);
  if (existingSide.state !== 'frozen') return null;

  const nextPair = structuredClone(existingPair);
  nextPair.version = existingPair.version + 1;
  const nextPort = nextPair.ports[kind];
  if (!nextPort) return null;
  const ourDoc = getSideDoc(nextPort, side);
  ourDoc.matched = true;
  ourDoc.state = 'connected';
  ourDoc.last_matched_at = nowMs;
  ourDoc.deadline = null;
  ourDoc.connect_construction = null;
  ourDoc.connect_finish = null;

  const matchesRunning =
    city.running_port?.pairId === existingPair.id &&
    city.running_port.kind === kind &&
    city.running_port.side === side;

  return {
    actorCityId: city.id,
    expectedSyncSeq,
    pairId: existingPair.id,
    expectedVersion: existingPair.version,
    nextPair,
    notifyCityId: neighborCityId,
    lineHeadMail: null,
    runningPortUpdate: matchesRunning
      ? {
          targetCityId: city.id,
          expectedRunningPort: city.running_port,
          nextRunningPort: null,
        }
      : null,
  };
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
  if (record.reasonCode) {
    result.reasonCode = record.reasonCode;
  }
  return result;
}
