import type {
  BorderCellRange,
  BorderPortHead,
  BorderPortKind,
  BorderPortWaitingReason,
  EdgeDirection,
} from '@city-link/protocol';
import {
  collectTrunkTilesFromSegments,
  computeAllowedBorderCellRanges,
  computeDeadlineStartAt,
  computeInitialDeadline,
  computeNextDueAtForPair,
  computeSavedRemainingOnConnect,
  computeUnfreezeDeadline,
  createEmptyVerifiedState,
  decodeVerifiedState,
  isNeighborRequestingUs,
  MAX_BORDER_CELL,
  MIN_BORDER_CELL,
  oppositeEdge,
  type BorderPairDueInput,
  type BorderPortDueInput,
  type VerifiedCityState,
} from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError } from '../../shared';
import { resolveAdjacentSlotEdge, type SlotDoc, type WorldService } from '../../world';
import type {
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  MailDoc,
  RunningPortRef,
  RunningPortUpdate,
  VerifiedDataStorage,
} from '../repository/city-repository';

const MAX_PROMOTE_RETRIES = 4;

/** 共享单侧变更副作用（供同步操作、重判与 tick 复用，避免重复拼装事务字段）。 */
export interface BorderSideEffects {
  lineHeadMail: { mail: MailDoc; recipientCityId: string } | null;
  resolveLineHeadMail: { mailId: string; cityId: string; nowMs: number } | null;
  noticeMail: { mail: MailDoc; recipientCityId: string } | null;
  runningPortUpdate: RunningPortUpdate | null;
  secondaryRunningPortUpdate?: RunningPortUpdate | null;
  promoteCityId: string | null;
  secondaryPromoteCityId?: string | null;
}

export const EMPTY_BORDER_EFFECTS: BorderSideEffects = {
  lineHeadMail: null,
  resolveLineHeadMail: null,
  noticeMail: null,
  runningPortUpdate: null,
  secondaryRunningPortUpdate: null,
  promoteCityId: null,
  secondaryPromoteCityId: null,
};

/** 校验玩家账号在用、城市归属本人且处于在用状态，返回该城市文档。 */
export async function requireOwnedActiveCity(
  repository: CityRepository,
  player: Pick<PlayerDoc, 'id' | 'status'>,
  cityId: string,
): Promise<CityDoc> {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  const city = await repository.findCityById(cityId);
  if (city?.player_id !== player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (city.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return city;
}

/** 读取已核数据文件：仅在首次同步或未登记文件路径时构造空城基线，sync_seq > 0 缺失文件必须抛 INTERNAL。 */
export async function loadVerifiedStateOrEmpty(
  storage: VerifiedDataStorage,
  city: CityDoc,
): Promise<VerifiedCityState> {
  if (!city.verified_file || city.verified_file.trim().length === 0) {
    return createEmptyVerifiedState(city.config_version);
  }
  const bytes = await storage.read(city.verified_file);
  if (!bytes) {
    if (city.sync_seq === 0) {
      return createEmptyVerifiedState(city.config_version);
    }
    throw new AppError('INTERNAL', '读取已核数据文件失败');
  }
  return decodeVerifiedState(bytes);
}

/** 构造线头信固定主键（不带 city_id，换主人时原地覆写）。 */
export function makeLineHeadMailId(pairId: string, side: 'a' | 'b', kind: BorderPortKind): string {
  return `${pairId}_${side}_${kind}`;
}

export function getSideDoc(port: BorderPortDoc, side: 'a' | 'b'): BorderPortSideDoc {
  return side === 'a' ? port.side_a : port.side_b;
}

export function otherSideOf(side: 'a' | 'b'): 'a' | 'b' {
  return side === 'a' ? 'b' : 'a';
}

export function emptyPortSide(): BorderPortSideDoc {
  return { head: 'none', state: 'none', matched: false };
}

export function hasActivePortOnKind(port: BorderPortDoc | undefined): boolean {
  return port !== undefined && (port.side_a.head !== 'none' || port.side_b.head !== 'none');
}

export function isSameRunningPortRef(
  ref: RunningPortRef | null | undefined,
  target: RunningPortRef,
): boolean {
  return ref?.pairId === target.pairId && ref.kind === target.kind && ref.side === target.side;
}

/** 校验两位置是否为合法边界邻居（同地区四邻，或跨地区且存在 gateway 口岸）。 */
export async function resolveValidBorderNeighbor(
  world: WorldService,
  ourSlot: SlotDoc,
  neighborSlot: SlotDoc,
): Promise<{ valid: boolean; ourEdge: EdgeDirection | null; gatewayId: string | null }> {
  const ourEdge = resolveAdjacentSlotEdge(ourSlot, neighborSlot);
  if (!ourEdge) return { valid: false, ourEdge: null, gatewayId: null };
  if (ourSlot.region_id === neighborSlot.region_id) {
    return { valid: true, ourEdge, gatewayId: null };
  }
  const gateway = await world.findGatewayBetweenSlots(ourSlot.id, neighborSlot.id);
  if (!gateway) return { valid: false, ourEdge: null, gatewayId: null };
  return { valid: true, ourEdge, gatewayId: gateway.id };
}

/** 按接收侧视角解析该 border_pair 对应的边界方向（N/E/S/W）。 */
export async function resolvePairRecipientEdge(
  world: WorldService,
  pair: Pick<BorderPairDoc, 'slot_a' | 'slot_b'>,
  recipientSide: 'a' | 'b',
): Promise<EdgeDirection | null> {
  const recipientSlotId = recipientSide === 'a' ? pair.slot_a : pair.slot_b;
  const otherSlotId = recipientSide === 'a' ? pair.slot_b : pair.slot_a;
  const [recipientSlot, otherSlot] = await Promise.all([
    world.findSlotById(recipientSlotId),
    world.findSlotById(otherSlotId),
  ]);
  if (!recipientSlot || !otherSlot) return null;
  return resolveAdjacentSlotEdge(recipientSlot, otherSlot);
}

async function retryLoadFreshNeighborVerified(
  neighborCity: CityDoc,
  verifiedStorage: VerifiedDataStorage,
  repository: CityRepository | undefined,
): Promise<VerifiedCityState | null> {
  if (!repository) return null;
  const latest = await repository.findCityById(neighborCity.id);
  if (latest?.status !== 'active' || latest.verified_file === neighborCity.verified_file) {
    return null;
  }
  return loadVerifiedStateOrEmpty(verifiedStorage, latest);
}

async function loadCachedNeighborVerified(
  neighborCity: CityDoc | null,
  verifiedStorage: VerifiedDataStorage,
  verifiedCache?: Map<string, VerifiedCityState>,
  repository?: CityRepository,
): Promise<VerifiedCityState | null> {
  if (neighborCity?.status !== 'active') return null;
  const cached = verifiedCache?.get(neighborCity.id);
  if (cached) return cached;
  try {
    const loaded = await loadVerifiedStateOrEmpty(verifiedStorage, neighborCity);
    verifiedCache?.set(neighborCity.id, loaded);
    return loaded;
  } catch (error) {
    const retried = await retryLoadFreshNeighborVerified(neighborCity, verifiedStorage, repository);
    if (!retried) throw error;
    verifiedCache?.set(neighborCity.id, retried);
    return retried;
  }
}

function resolveOtherKindBorderCell(
  existingPair: BorderPairDoc | null,
  kind: BorderPortKind,
  batchOtherKindCell?: number | null,
): number | null {
  const otherKind: BorderPortKind = kind === 'highway' ? 'rail' : 'highway';
  const otherPort = existingPair?.ports[otherKind];
  if (hasActivePortOnKind(otherPort) && otherPort) return otherPort.cell;
  return batchOtherKindCell ?? null;
}

/** 结合邻居地形 edge_buildable、5×4 净空、1 格干线缓冲与异种接口 8 格间距计算可建格区间。 */
export async function computeNeighborAllowedCellRanges(params: {
  ourEdge: EdgeDirection;
  kind: BorderPortKind;
  neighborSlot: SlotDoc;
  neighborCity: CityDoc | null;
  existingPair: BorderPairDoc | null;
  verifiedStorage: VerifiedDataStorage;
  repository?: CityRepository;
  verifiedCache?: Map<string, VerifiedCityState>;
  batchOtherKindCell?: number | null;
}): Promise<{ allowedCellRanges: BorderCellRange[]; otherKindCell: number | null }> {
  const neighborEdge = oppositeEdge(params.ourEdge);
  const otherKindCell = resolveOtherKindBorderCell(
    params.existingPair,
    params.kind,
    params.batchOtherKindCell,
  );
  const edgeBuildableRanges: readonly BorderCellRange[] = params.neighborSlot.edge_buildable
    ? params.neighborSlot.edge_buildable[neighborEdge]
    : [{ start: MIN_BORDER_CELL, end: MAX_BORDER_CELL }];

  const neighborVerified = await loadCachedNeighborVerified(
    params.neighborCity,
    params.verifiedStorage,
    params.verifiedCache,
    params.repository,
  );
  const neighborObjects = (neighborVerified?.objects ?? []).filter(
    (obj) => obj.status !== 'demolishing',
  );
  const neighborTrunkTiles = neighborVerified
    ? collectTrunkTilesFromSegments(neighborVerified.roads, neighborVerified.rails)
    : new Set<number>();

  const allowedCellRanges = computeAllowedBorderCellRanges({
    neighborEdge,
    edgeBuildableRanges,
    neighborObjects,
    neighborTrunkTiles,
    neighborExistingEdgePortCells: otherKindCell !== null ? [otherKindCell] : [],
    otherKindCell,
  });
  return { allowedCellRanges, otherKindCell };
}

/** 返回某侧线头/接线工程预计生效时刻：冻结在建接线取 connect_finish，其余取 head_since。 */
export function resolveSideHeadReadyAt(sideDoc: BorderPortSideDoc): number | null {
  if (sideDoc.state === 'frozen' && sideDoc.connect_finish != null) {
    return sideDoc.connect_finish;
  }
  return sideDoc.head_since ?? null;
}

/** 对单侧接口执行 4 时刻起点判定（封装通用入参拼装）。 */
export function evaluateSideDeadlineStart(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  targetDoc: BorderPortSideDoc;
  requesterDoc: BorderPortSideDoc;
  targetCity: CityDoc;
  prevDeadlineClearedAt?: number | null;
  nowMs: number;
}) {
  const ref: RunningPortRef = { pairId: params.pairId, kind: params.kind, side: params.side };
  return computeDeadlineStartAt({
    kind: params.kind,
    neighborHead: params.requesterDoc.head,
    since: params.targetDoc.since ?? params.nowMs,
    neighborHeadSince: resolveSideHeadReadyAt(params.requesterDoc),
    cityCreatedAt: params.targetCity.created_at,
    protectedUntil: params.targetCity.protected_until,
    xpLevelAt: params.targetCity.xp_level_at ?? [],
    prevDeadlineClearedAt: params.prevDeadlineClearedAt,
    hasOtherRunningPort:
      params.targetCity.running_port !== null &&
      !isSameRunningPortRef(params.targetCity.running_port, ref),
    nowMs: params.nowMs,
  });
}

/** 计算单侧接口在 `waiting` / `queued` 态的展示等待原因及可预知就绪时刻。 */
export function evaluateSideWaitingState(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc | null;
  neighborCity: CityDoc | null;
  nowMs: number;
}): { waitingReason: BorderPortWaitingReason | null; nextKnownAt: number | null } {
  const ourDoc = getSideDoc(params.port, params.side);
  const state = ourDoc.state ?? 'none';
  if (state === 'queued') return { waitingReason: 'queued', nextKnownAt: null };
  if (state !== 'waiting' || params.city?.status !== 'active') {
    return { waitingReason: null, nextKnownAt: null };
  }
  const otherDoc = getSideDoc(params.port, otherSideOf(params.side));
  const requesting = isNeighborRequestingUs({
    hasNeighborCity: params.neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(params.port.ever_connected),
  });
  if (!requesting) return { waitingReason: null, nextKnownAt: null };
  const startRes = evaluateSideDeadlineStart({
    pairId: params.pairId,
    kind: params.kind,
    side: params.side,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: params.city,
    nowMs: params.nowMs,
  });
  return startRes.ready
    ? { waitingReason: null, nextKnownAt: params.nowMs }
    : { waitingReason: startRes.waitingReason, nextKnownAt: startRes.nextKnownAt };
}

function buildSideDueInput(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc | null;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderPortDueInput {
  const sideDoc = getSideDoc(params.port, params.side);
  const state = sideDoc.state ?? 'none';
  const waitingInfo =
    state === 'waiting'
      ? evaluateSideWaitingState(params)
      : { waitingReason: null, nextKnownAt: null };
  return {
    state,
    deadline: sideDoc.deadline ?? null,
    freezeUntil: sideDoc.freeze_until ?? null,
    connectFinish: sideDoc.connect_finish ?? null,
    waitingNextKnownAt: waitingInfo.nextKnownAt,
  };
}

function buildKindDueInput(params: {
  pairId: string;
  kind: BorderPortKind;
  port: BorderPortDoc | undefined;
  cityA: CityDoc | null;
  cityB: CityDoc | null;
  nowMs: number;
}) {
  if (!params.port) return null;
  return {
    sideA: buildSideDueInput({
      pairId: params.pairId,
      kind: params.kind,
      side: 'a',
      port: params.port,
      city: params.cityA,
      neighborCity: params.cityB,
      nowMs: params.nowMs,
    }),
    sideB: buildSideDueInput({
      pairId: params.pairId,
      kind: params.kind,
      side: 'b',
      port: params.port,
      city: params.cityB,
      neighborCity: params.cityA,
      nowMs: params.nowMs,
    }),
  };
}

/** 重算整份 border_pair 的 next_due_at（覆盖 running 宽限、frozen 完工/超时与 waiting 可预知起点）。 */
export function recomputePairNextDueAt(
  pair: BorderPairDoc,
  cityA: CityDoc | null,
  cityB: CityDoc | null,
  nowMs: number,
): number | null {
  const dueInput: BorderPairDueInput = {
    highway: buildKindDueInput({
      pairId: pair.id,
      kind: 'highway',
      port: pair.ports.highway,
      cityA,
      cityB,
      nowMs,
    }),
    rail: buildKindDueInput({
      pairId: pair.id,
      kind: 'rail',
      port: pair.ports.rail,
      cityA,
      cityB,
      nowMs,
    }),
  };
  return computeNextDueAtForPair(dueInput);
}

/** 按指定视角（side 与对应 city/neighborCity）重算整份 border_pair 的 next_due_at。 */
export function recomputePairNextDueAtForSide(
  pair: BorderPairDoc,
  side: 'a' | 'b',
  city: CityDoc | null,
  neighborCity: CityDoc | null,
  nowMs: number,
): number | null {
  const cityA = side === 'a' ? city : neighborCity;
  const cityB = side === 'b' ? city : neighborCity;
  return recomputePairNextDueAt(pair, cityA, cityB, nowMs);
}

/** 构造待处理线头信（固定主键 `${pairId}_${side}_${kind}`，kind 为 `border_stub`）。 */
export function buildLineHeadMail(params: {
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
    kind: 'border_stub',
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

/** 构造邻居/保护期通知信文档。 */
export function buildNoticeMail(params: {
  id: string;
  recipientCity: CityDoc;
  kind:
    | 'neighbor_connected'
    | 'neighbor_removed'
    | 'neighbor_ended'
    | 'legacy_stub_started'
    | 'protection_ending';
  payload: Record<string, unknown>;
  nowMs: number;
}): MailDoc {
  return {
    id: params.id,
    player_id: params.recipientCity.player_id,
    city_id: params.recipientCity.id,
    category: 'notice',
    kind: params.kind,
    payload: params.payload,
    created_at: params.nowMs,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
}

/** 当旧线头（对侧建于本城建城前）开始进入 running 倒计时时，幂等构造 `legacy_stub_started` 通知信。 */
export function buildLegacyStubStartedMailIfNeeded(params: {
  pairId: string;
  side: 'a' | 'b';
  kind: BorderPortKind;
  cell: number;
  deadline: number;
  edge?: EdgeDirection | null;
  city: CityDoc;
  otherDoc: BorderPortSideDoc;
  nowMs: number;
}): { mail: MailDoc; recipientCityId: string } | null {
  const { pairId, side, kind, cell, deadline, edge, city, otherDoc, nowMs } = params;
  const isLegacyStub = otherDoc.head_since == null || otherDoc.head_since < city.created_at;
  if (!isLegacyStub) return null;
  return {
    mail: buildNoticeMail({
      id: `legacy_stub_${pairId}_${side}_${kind}_${city.id}`,
      recipientCity: city,
      kind: 'legacy_stub_started',
      payload: {
        pairId,
        kind,
        side,
        cell,
        deadline,
        ...(edge ? { edge } : {}),
      },
      nowMs,
    }),
    recipientCityId: city.id,
  };
}

function buildConnectedEffects(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cell: number;
  neighborEdge?: EdgeDirection | null;
  city: CityDoc;
  neighborCity: CityDoc | null;
  noticeSuffix: string;
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, cell, neighborEdge, city, neighborCity, noticeSuffix, nowMs } =
    params;
  const ref: RunningPortRef = { pairId, kind, side };
  const clearRunning = isSameRunningPortRef(city.running_port, ref);
  const noticeMail =
    neighborCity?.status === 'active'
      ? {
          mail: buildNoticeMail({
            id: `neighbor_connected_${pairId}_${side}_${kind}_${noticeSuffix}`,
            recipientCity: neighborCity,
            kind: 'neighbor_connected',
            payload: {
              pairId,
              kind,
              cell,
              cityId: city.id,
              cityName: city.name,
              ...(neighborEdge ? { edge: neighborEdge } : {}),
            },
            nowMs,
          }),
          recipientCityId: neighborCity.id,
        }
      : null;
  return {
    lineHeadMail: null,
    resolveLineHeadMail: { mailId: makeLineHeadMailId(pairId, side, kind), cityId: city.id, nowMs },
    noticeMail,
    runningPortUpdate: clearRunning
      ? { targetCityId: city.id, expectedRunningPort: city.running_port, nextRunningPort: null }
      : null,
    promoteCityId: clearRunning ? city.id : null,
  };
}

function markOtherWaitingIfEverConnected(
  port: BorderPortDoc,
  otherDoc: BorderPortSideDoc,
  nowMs: number,
): void {
  if (otherDoc.matched) port.ever_connected = true;
  if (!port.ever_connected || otherDoc.head !== 'none') return;
  if (otherDoc.state === undefined || otherDoc.state === 'none') {
    otherDoc.state = 'waiting';
    otherDoc.since = nowMs;
  }
}

/** 在已克隆的 port 上将指定侧切换为 `connected`，记录 `last_remaining` 与 `ever_connected` 并返回副作用。 */
export function applyPortSideConnected(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  neighborEdge?: EdgeDirection | null;
  noticeSuffix: string;
  nowMs: number;
  detectedHead?: BorderPortHead;
}): BorderSideEffects {
  const {
    pairId,
    kind,
    side,
    port,
    city,
    neighborCity,
    neighborEdge,
    noticeSuffix,
    nowMs,
    detectedHead,
  } = params;
  const ourDoc = getSideDoc(port, side);
  const otherDoc = getSideDoc(port, otherSideOf(side));
  ourDoc.last_remaining = computeSavedRemainingOnConnect(
    ourDoc.state ?? 'none',
    ourDoc.deadline ?? null,
    ourDoc.remaining ?? null,
    nowMs,
  );
  if (detectedHead && detectedHead !== 'none') ourDoc.head = detectedHead;
  ourDoc.matched = true;
  ourDoc.state = 'connected';
  ourDoc.last_matched_at = nowMs;
  ourDoc.split_strikes = 0;
  ourDoc.deadline = null;
  ourDoc.freeze_until = null;
  ourDoc.remaining = null;
  ourDoc.connect_construction = null;
  ourDoc.connect_finish = null;
  markOtherWaitingIfEverConnected(port, otherDoc, nowMs);

  return buildConnectedEffects({
    pairId,
    kind,
    side,
    cell: port.cell,
    neighborEdge,
    city,
    neighborCity,
    noticeSuffix,
    nowMs,
  });
}

function clearFrozenFields(sideDoc: BorderPortSideDoc, clearHead: boolean): void {
  sideDoc.freeze_until = null;
  sideDoc.remaining = null;
  sideDoc.connect_construction = null;
  sideDoc.connect_finish = null;
  if (clearHead) {
    sideDoc.head = 'none';
    sideDoc.head_since = null;
    sideDoc.matched = false;
  }
}

function clearUnrequestedFrozenSide(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  ourDoc: BorderPortSideDoc;
  city: CityDoc;
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, ourDoc, city, nowMs } = params;
  ourDoc.state = 'none';
  ourDoc.since = null;
  ourDoc.deadline = null;
  ourDoc.notified = 0;
  const ref: RunningPortRef = { pairId, kind, side };
  const clearRunning = isSameRunningPortRef(city.running_port, ref);
  return {
    ...EMPTY_BORDER_EFFECTS,
    resolveLineHeadMail: { mailId: makeLineHeadMailId(pairId, side, kind), cityId: city.id, nowMs },
    runningPortUpdate: clearRunning
      ? { targetCityId: city.id, expectedRunningPort: city.running_port, nextRunningPort: null }
      : null,
    promoteCityId: clearRunning ? city.id : null,
  };
}

function restoreRunningFromFrozen(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cell: number;
  ourDoc: BorderPortSideDoc;
  city: CityDoc;
  savedRemaining: number;
  nowMs: number;
}): BorderSideEffects {
  const { pairId, kind, side, cell, ourDoc, city, savedRemaining, nowMs } = params;
  const ref: RunningPortRef = { pairId, kind, side };
  if (city.running_port !== null && !isSameRunningPortRef(city.running_port, ref)) {
    ourDoc.state = 'queued';
    ourDoc.deadline = null;
    return EMPTY_BORDER_EFFECTS;
  }
  ourDoc.state = 'running';
  ourDoc.deadline = computeUnfreezeDeadline(savedRemaining, nowMs);
  const needsRunningSet = city.running_port === null;
  return {
    ...EMPTY_BORDER_EFFECTS,
    lineHeadMail: {
      mail: buildLineHeadMail({
        pairId,
        targetSide: side,
        kind,
        cell,
        deadline: ourDoc.deadline,
        recipientCity: city,
        nowMs,
      }),
      recipientCityId: city.id,
    },
    runningPortUpdate: needsRunningSet
      ? { targetCityId: city.id, expectedRunningPort: null, nextRunningPort: ref }
      : null,
  };
}

/**
 * 将已克隆的 frozen 侧解冻：
 * - 若对侧已不再请求我方，清回 `none` 并释放 `running_port`；
 * - 若原处于 `running` 冻结（`remaining != null`），按 `nowMs + remaining` 恢复期限并维持/重设 `running_port`；
 * - 若原处于保护期/提前接冻结（`remaining == null`），按 4 时刻起点重算为 `waiting`/`queued`/`running`。
 */
export function applyPortSideUnfrozen(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
  clearHead?: boolean;
}): { changed: boolean; effects: BorderSideEffects } {
  const { pairId, kind, side, port, city, neighborCity, nowMs, clearHead = false } = params;
  const ourDoc = getSideDoc(port, side);
  if (ourDoc.state !== 'frozen') return { changed: false, effects: EMPTY_BORDER_EFFECTS };

  const savedRemaining = ourDoc.remaining ?? null;
  clearFrozenFields(ourDoc, clearHead);

  const otherDoc = getSideDoc(port, otherSideOf(side));
  if (clearHead && otherDoc.head === 'none' && otherDoc.state === 'waiting') {
    otherDoc.state = 'none';
    otherDoc.since = null;
    otherDoc.deadline = null;
  }

  const requesting = isNeighborRequestingUs({
    hasNeighborCity: neighborCity?.status === 'active',
    neighborHead: otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
  if (!requesting) {
    return {
      changed: true,
      effects: clearUnrequestedFrozenSide({ pairId, kind, side, ourDoc, city, nowMs }),
    };
  }
  if (savedRemaining !== null) {
    return {
      changed: true,
      effects: restoreRunningFromFrozen({
        pairId,
        kind,
        side,
        cell: port.cell,
        ourDoc,
        city,
        savedRemaining,
        nowMs,
      }),
    };
  }
  const started = startSideDeadlineIfReady({
    pairId,
    kind,
    targetSide: side,
    cell: port.cell,
    targetDoc: ourDoc,
    requesterDoc: otherDoc,
    targetCity: city,
    nowMs,
  });
  return { changed: true, effects: { ...EMPTY_BORDER_EFFECTS, ...started } };
}

/** 在已克隆的 sideDoc 上将目标侧置为 `running` 并写入初始期限，返回 deadline、线头信与 running_port 副作用。 */
export function applyPortSideStarted(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  cell: number;
  sideDoc: BorderPortSideDoc;
  targetCity: CityDoc;
  startAt: number;
  nowMs: number;
}): Pick<BorderSideEffects, 'lineHeadMail' | 'runningPortUpdate'> & { deadline: number } {
  const { pairId, kind, side, cell, sideDoc, targetCity, startAt, nowMs } = params;
  const initDeadline = computeInitialDeadline({
    startAt,
    since: sideDoc.since ?? nowMs,
    lastMatchedAt: sideDoc.last_matched_at ?? null,
    lastRemaining: sideDoc.last_remaining ?? null,
  });
  sideDoc.state = 'running';
  sideDoc.deadline = initDeadline.deadline;
  sideDoc.notified = 0;

  const ref: RunningPortRef = { pairId, kind, side };
  return {
    deadline: initDeadline.deadline,
    runningPortUpdate: isSameRunningPortRef(targetCity.running_port, ref)
      ? null
      : { targetCityId: targetCity.id, expectedRunningPort: null, nextRunningPort: ref },
    lineHeadMail: {
      mail: buildLineHeadMail({
        pairId,
        targetSide: side,
        kind,
        cell,
        deadline: initDeadline.deadline,
        recipientCity: targetCity,
        nowMs,
      }),
      recipientCityId: targetCity.id,
    },
  };
}

/** 若目标城市已满足 4 时刻起点且无其他在走期限，将目标侧置为 `running` 并返回线头信与 running_port 副作用。 */
export function startSideDeadlineIfReady(params: {
  pairId: string;
  kind: BorderPortKind;
  targetSide: 'a' | 'b';
  cell: number;
  targetDoc: BorderPortSideDoc;
  requesterDoc: BorderPortSideDoc;
  targetCity: CityDoc | null;
  nowMs: number;
}): Pick<BorderSideEffects, 'lineHeadMail' | 'runningPortUpdate'> {
  const { pairId, kind, targetSide, cell, targetDoc, requesterDoc, targetCity, nowMs } = params;
  if (targetCity?.status !== 'active') {
    targetDoc.state = 'waiting';
    targetDoc.deadline = null;
    return { lineHeadMail: null, runningPortUpdate: null };
  }
  const startRes = evaluateSideDeadlineStart({
    pairId,
    kind,
    side: targetSide,
    targetDoc,
    requesterDoc,
    targetCity,
    nowMs,
  });
  if (!startRes.ready) {
    targetDoc.state = startRes.state;
    targetDoc.deadline = null;
    return { lineHeadMail: null, runningPortUpdate: null };
  }
  const { lineHeadMail, runningPortUpdate } = applyPortSideStarted({
    pairId,
    kind,
    side: targetSide,
    cell,
    sideDoc: targetDoc,
    targetCity,
    startAt: startRes.startAt,
    nowMs,
  });
  return { lineHeadMail, runningPortUpdate };
}

interface QueuedCandidate {
  pair: BorderPairDoc;
  kind: BorderPortKind;
  side: 'a' | 'b';
  since: number;
}

function pickEarlierCandidate(
  current: QueuedCandidate | null,
  next: QueuedCandidate,
): QueuedCandidate {
  if (!current) return next;
  if (next.since < current.since) return next;
  if (next.since === current.since && next.pair.id < current.pair.id) return next;
  return current;
}

function findEarliestQueuedCandidate(
  pairs: readonly BorderPairDoc[],
  cityId: string,
): QueuedCandidate | null {
  let best: QueuedCandidate | null = null;
  for (const pair of pairs) {
    const side: 'a' | 'b' | null =
      pair.city_a === cityId ? 'a' : pair.city_b === cityId ? 'b' : null;
    if (!side) continue;
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      const sideDoc = port ? getSideDoc(port, side) : null;
      if (sideDoc?.state !== 'queued') continue;
      best = pickEarlierCandidate(best, { pair, kind, side, since: sideDoc.since ?? 0 });
    }
  }
  return best;
}

function buildPromotedPairPayload(params: {
  pair: BorderPairDoc;
  candidate: QueuedCandidate;
  city: CityDoc;
  neighborCity: CityDoc | null;
  edge: EdgeDirection | null;
  startAt: number;
  nowMs: number;
}): {
  nextPair: BorderPairDoc;
  lineHeadMail: BorderSideEffects['lineHeadMail'];
  noticeMail: BorderSideEffects['noticeMail'];
  runningPortUpdate: BorderSideEffects['runningPortUpdate'];
} | null {
  const { pair, candidate, city, neighborCity, edge, startAt, nowMs } = params;
  const nextPair = structuredClone(pair);
  nextPair.version = pair.version + 1;
  const nextPort = nextPair.ports[candidate.kind];
  if (!nextPort) return null;
  const started = applyPortSideStarted({
    pairId: pair.id,
    kind: candidate.kind,
    side: candidate.side,
    cell: nextPort.cell,
    sideDoc: getSideDoc(nextPort, candidate.side),
    targetCity: city,
    startAt,
    nowMs,
  });
  const otherDoc = getSideDoc(nextPort, otherSideOf(candidate.side));
  const noticeMail = buildLegacyStubStartedMailIfNeeded({
    pairId: pair.id,
    side: candidate.side,
    kind: candidate.kind,
    cell: nextPort.cell,
    deadline: started.deadline,
    edge,
    city,
    otherDoc,
    nowMs,
  });
  nextPair.next_due_at = recomputePairNextDueAtForSide(
    nextPair,
    candidate.side,
    city,
    neighborCity,
    nowMs,
  );
  return {
    nextPair,
    lineHeadMail: started.lineHeadMail,
    noticeMail,
    runningPortUpdate: started.runningPortUpdate,
  };
}

async function tryPromoteSingleQueuedCandidate(params: {
  repository: CityRepository;
  world?: WorldService;
  city: CityDoc;
  candidate: QueuedCandidate;
  nowMs: number;
}): Promise<'promoted' | 'retry' | 'stop'> {
  const { repository, world, city, candidate, nowMs } = params;
  const pair = candidate.pair;
  const port = pair.ports[candidate.kind];
  if (!port) return 'retry';
  const ourDoc = getSideDoc(port, candidate.side);
  if (ourDoc.state !== 'queued') return 'retry';

  const otherSide = otherSideOf(candidate.side);
  const neighborCityId = otherSide === 'a' ? pair.city_a : pair.city_b;
  const [neighborCity, edge] = await Promise.all([
    neighborCityId ? repository.findCityById(neighborCityId) : Promise.resolve(null),
    world ? resolvePairRecipientEdge(world, pair, candidate.side) : Promise.resolve(null),
  ]);
  const startRes = evaluateSideDeadlineStart({
    pairId: pair.id,
    kind: candidate.kind,
    side: candidate.side,
    targetDoc: ourDoc,
    requesterDoc: getSideDoc(port, otherSide),
    targetCity: city,
    prevDeadlineClearedAt: nowMs,
    nowMs,
  });
  if (!startRes.ready) return 'stop';

  const built = buildPromotedPairPayload({
    pair,
    candidate,
    city,
    neighborCity,
    edge,
    startAt: startRes.startAt,
    nowMs,
  });
  if (!built) return 'stop';

  const txRes = await repository.updateBorderPairSystemTx({
    pairId: pair.id,
    expectedVersion: pair.version,
    nextPair: built.nextPair,
    notifyCityIds: [city.id],
    lineHeadMail: built.lineHeadMail,
    noticeMail: built.noticeMail,
    runningPortUpdate: built.runningPortUpdate,
  });
  return txRes.status === 'committed' ? 'promoted' : 'retry';
}

/** 当城市的 running_port 清空后，自动把该城 since 最早的 queued 接口推进为 running 并写线头信与旧线头通知。 */
export async function promoteNextQueuedPortForCity(
  repository: CityRepository,
  cityId: string,
  nowMs: number,
  world?: WorldService,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_PROMOTE_RETRIES; attempt += 1) {
    const city = await repository.findCityById(cityId);
    if (city?.status !== 'active' || city.running_port !== null) return false;
    const pairs = await repository.listBorderPairsByCity(cityId);
    const candidate = findEarliestQueuedCandidate(pairs, cityId);
    if (!candidate) return false;
    const outcome = await tryPromoteSingleQueuedCandidate({
      repository,
      world,
      city,
      candidate,
      nowMs,
    });
    if (outcome === 'promoted') return true;
    if (outcome === 'stop') return false;
  }
  return false;
}
