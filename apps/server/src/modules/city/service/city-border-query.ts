import type {
  BorderCheckEdgeRequest,
  BorderCheckEdgeResult,
  BorderListRequest,
  BorderListResult,
  BorderPairView,
  BorderPortKind,
  BorderPortSideView,
  BorderPortView,
  EdgeDirection,
} from '@city-link/protocol';
import { computeCooldownDaysLeft, evaluateEdgeLevelBorderBlock } from '@city-link/sim';
import type { IdentityService, PlayerDoc } from '../../identity';
import { AppError, makeOrderedPairId } from '../../shared';
import type { RegionNeighborSlot, WorldService } from '../../world';
import type {
  BorderPairDoc,
  BorderPortDoc,
  BorderPortSideDoc,
  CityDoc,
  CityRepository,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  computeNeighborAllowedCellRanges,
  evaluateSideWaitingState,
  getSideDoc,
  hasActivePortOnKind,
  otherSideOf,
} from './city-border-helpers';

const EDGE_SORT_ORDER: Readonly<Record<EdgeDirection, number>> = {
  N: 0,
  E: 1,
  S: 2,
  W: 3,
};

export interface BorderQueryDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
  identity: IdentityService;
  now: () => number;
}

async function requireOwnedActiveCity(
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

function readOptionalNumber(value: number | null | undefined): number | null {
  return value ?? null;
}

function toPortSideView(
  doc: BorderPortSideDoc,
  waitingReason: BorderPortSideView['waitingReason'],
): BorderPortSideView {
  return {
    head: doc.head,
    headSince: readOptionalNumber(doc.head_since),
    matched: Boolean(doc.matched),
    since: readOptionalNumber(doc.since),
    lastMatchedAt: readOptionalNumber(doc.last_matched_at),
    state: doc.state ?? 'none',
    waitingReason,
    deadline: readOptionalNumber(doc.deadline),
    freezeUntil: readOptionalNumber(doc.freeze_until),
    remaining: readOptionalNumber(doc.remaining),
    connectConstruction: readOptionalNumber(doc.connect_construction),
    connectFinish: readOptionalNumber(doc.connect_finish),
    cancelledConstruction: readOptionalNumber(doc.cancelled_construction),
    cooldownUntil: readOptionalNumber(doc.cooldown_until),
  };
}

function buildSideView(params: {
  pairId: string;
  kind: BorderPortKind;
  side: 'a' | 'b';
  port: BorderPortDoc;
  city: CityDoc | null;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderPortSideView {
  const doc = getSideDoc(params.port, params.side);
  const waiting = evaluateSideWaitingState(params);
  return toPortSideView(doc, waiting.waitingReason);
}

function buildPortView(params: {
  pairId: string;
  kind: BorderPortKind;
  ourSide: 'a' | 'b';
  port: BorderPortDoc;
  ourCity: CityDoc;
  neighborCity: CityDoc | null;
  nowMs: number;
}): BorderPortView {
  const neighborSide = otherSideOf(params.ourSide);
  return {
    cell: params.port.cell,
    everConnected: Boolean(params.port.ever_connected),
    ourSide: buildSideView({
      pairId: params.pairId,
      kind: params.kind,
      side: params.ourSide,
      port: params.port,
      city: params.ourCity,
      neighborCity: params.neighborCity,
      nowMs: params.nowMs,
    }),
    neighborSide: buildSideView({
      pairId: params.pairId,
      kind: params.kind,
      side: neighborSide,
      port: params.port,
      city: params.neighborCity,
      neighborCity: params.ourCity,
      nowMs: params.nowMs,
    }),
    dailyFreight: 0,
    dailyToll: 0,
  };
}

function buildPairPortsView(params: {
  pair: BorderPairDoc;
  ourSide: 'a' | 'b';
  ourCity: CityDoc;
  activeNeighbor: CityDoc | null;
  nowMs: number;
}): BorderPairView['ports'] {
  const ports: BorderPairView['ports'] = {};
  for (const kind of ['highway', 'rail'] as const) {
    const port = params.pair.ports[kind];
    if (!port) continue;
    ports[kind] = buildPortView({
      pairId: params.pair.id,
      kind,
      ourSide: params.ourSide,
      port,
      ourCity: params.ourCity,
      neighborCity: params.activeNeighbor,
      nowMs: params.nowMs,
    });
  }
  return ports;
}

function resolveCrossRegionMeta(
  pair: BorderPairDoc,
  ourCity: CityDoc,
  neighborEntry: RegionNeighborSlot,
) {
  const isCrossRegion = neighborEntry.slot.region_id !== ourCity.region_id;
  return {
    gatewayId: pair.gateway_id ?? neighborEntry.gatewayId ?? null,
    neighborRegionId:
      neighborEntry.regionId ?? (isCrossRegion ? neighborEntry.slot.region_id : null),
    neighborRegionName: neighborEntry.regionName ?? null,
  };
}

function resolveActiveNeighborSummary(
  neighborCity: CityDoc | null,
  avatarByPlayerId: ReadonlyMap<string, number>,
) {
  if (neighborCity?.status !== 'active') {
    return {
      activeNeighbor: null,
      neighborCityId: null,
      neighborName: null,
      neighborAvatarId: null,
      neighborProtectedUntil: null,
    };
  }
  return {
    activeNeighbor: neighborCity,
    neighborCityId: neighborCity.id,
    neighborName: neighborCity.name,
    neighborAvatarId: avatarByPlayerId.get(neighborCity.player_id) ?? 1,
    neighborProtectedUntil: neighborCity.protected_until,
  };
}

function buildBorderPairView(params: {
  pair: BorderPairDoc;
  ourCity: CityDoc;
  neighborEntry: RegionNeighborSlot;
  neighborCity: CityDoc | null;
  avatarByPlayerId: ReadonlyMap<string, number>;
  nowMs: number;
}): BorderPairView | null {
  const { pair, ourCity, neighborEntry, neighborCity, avatarByPlayerId, nowMs } = params;
  if (!pair.ports.highway && !pair.ports.rail) return null;
  const ourSide: 'a' | 'b' = pair.slot_a === ourCity.slot_id ? 'a' : 'b';
  const summary = resolveActiveNeighborSummary(neighborCity, avatarByPlayerId);
  const cross = resolveCrossRegionMeta(pair, ourCity, neighborEntry);

  return {
    pairId: pair.id,
    edge: neighborEntry.edge,
    ourSide,
    neighborSlotId: neighborEntry.slot.id,
    neighborCityId: summary.neighborCityId,
    neighborName: summary.neighborName,
    neighborAvatarId: summary.neighborAvatarId,
    neighborProtectedUntil: summary.neighborProtectedUntil,
    ...cross,
    version: pair.version,
    ports: buildPairPortsView({
      pair,
      ourSide,
      ourCity,
      activeNeighbor: summary.activeNeighbor,
      nowMs,
    }),
  };
}

async function loadNeighborLookupMaps(
  deps: BorderQueryDeps,
  pairs: readonly BorderPairDoc[],
  ourSlotId: string,
  neighborBySlotId: ReadonlyMap<string, RegionNeighborSlot>,
): Promise<{
  cityById: ReadonlyMap<string, CityDoc>;
  avatarByPlayerId: ReadonlyMap<string, number>;
}> {
  const neighborCityIds = new Set<string>();
  for (const pair of pairs) {
    const neighborSlotId = pair.slot_a === ourSlotId ? pair.slot_b : pair.slot_a;
    const pairCityId = pair.slot_a === ourSlotId ? pair.city_b : pair.city_a;
    const slotCityId = neighborBySlotId.get(neighborSlotId)?.slot.city_id ?? null;
    if (slotCityId) neighborCityIds.add(slotCityId);
    else if (pairCityId) neighborCityIds.add(pairCityId);
  }
  if (neighborCityIds.size === 0) {
    return { cityById: new Map(), avatarByPlayerId: new Map() };
  }

  const cities = await deps.repository.findCitiesByIds(Array.from(neighborCityIds));
  const cityById = new Map<string, CityDoc>(cities.map((c) => [c.id, c]));
  const playerIds = Array.from(new Set(cities.map((c) => c.player_id)));
  const players = playerIds.length > 0 ? await deps.identity.findPlayersByIds(playerIds) : [];
  const avatarByPlayerId = new Map<string, number>(players.map((p) => [p.id, p.avatar_id]));
  return { cityById, avatarByPlayerId };
}

function buildPairViewList(params: {
  pairs: readonly BorderPairDoc[];
  city: CityDoc;
  neighborBySlotId: ReadonlyMap<string, RegionNeighborSlot>;
  cityById: ReadonlyMap<string, CityDoc>;
  avatarByPlayerId: ReadonlyMap<string, number>;
  nowMs: number;
}): BorderPairView[] {
  const views: BorderPairView[] = [];
  for (const pair of params.pairs) {
    const neighborSlotId = pair.slot_a === params.city.slot_id ? pair.slot_b : pair.slot_a;
    const neighborEntry = params.neighborBySlotId.get(neighborSlotId);
    if (!neighborEntry) continue;
    const pairNeighborId = pair.slot_a === params.city.slot_id ? pair.city_b : pair.city_a;
    const neighborCityId = neighborEntry.slot.city_id ?? pairNeighborId;
    const neighborCity = neighborCityId ? (params.cityById.get(neighborCityId) ?? null) : null;
    const view = buildBorderPairView({
      pair,
      ourCity: params.city,
      neighborEntry,
      neighborCity,
      avatarByPlayerId: params.avatarByPlayerId,
      nowMs: params.nowMs,
    });
    if (view) views.push(view);
  }
  return views.sort((a, b) => EDGE_SORT_ORDER[a.edge] - EDGE_SORT_ORDER[b.edge]);
}

/** 只读拉取本城关联的全部边界接口视图、portsVersion 与 runningPort。 */
export async function executeBorderList(
  deps: BorderQueryDeps,
  player: Pick<PlayerDoc, 'id' | 'status'>,
  request: Pick<BorderListRequest, 'cityId'>,
): Promise<BorderListResult> {
  const city = await requireOwnedActiveCity(deps.repository, player, request.cityId);
  const nowMs = deps.now();
  const [pairs, inbox, neighborSlots] = await Promise.all([
    deps.repository.listBorderPairsByCity(city.id),
    deps.repository.findCityInbox(city.id),
    deps.world.getRegionNeighborSlots(city.slot_id),
  ]);
  const neighborBySlotId = new Map<string, RegionNeighborSlot>(
    neighborSlots.map((entry) => [entry.slot.id, entry]),
  );
  const { cityById, avatarByPlayerId } = await loadNeighborLookupMaps(
    deps,
    pairs,
    city.slot_id,
    neighborBySlotId,
  );

  return {
    serverTime: nowMs,
    portsVersion: inbox?.ports_version ?? 0,
    runningPort: city.running_port ? { ...city.running_port } : null,
    pairs: buildPairViewList({
      pairs,
      city,
      neighborBySlotId,
      cityById,
      avatarByPlayerId,
      nowMs,
    }),
  };
}

function buildBlockedEdgeResult(params: {
  serverTime: number;
  edge: EdgeDirection;
  kind: BorderPortKind;
  pairId: string | null;
  blockReason: BorderCheckEdgeResult['blockReason'];
  cooldownUntil?: number | null;
  existingCell?: number;
  neighborProtectedUntil?: number | null;
}): BorderCheckEdgeResult {
  const result: BorderCheckEdgeResult = {
    serverTime: params.serverTime,
    edge: params.edge,
    kind: params.kind,
    pairId: params.pairId,
    allowed: false,
    blockReason: params.blockReason,
    allowedCellRanges: [],
  };
  if (params.blockReason === 'COOLDOWN') {
    result.cooldownDaysLeft = computeCooldownDaysLeft(params.cooldownUntil, params.serverTime);
  }
  if (params.existingCell !== undefined) result.existingCell = params.existingCell;
  if (params.neighborProtectedUntil !== undefined) {
    result.neighborProtectedUntil = params.neighborProtectedUntil;
  }
  return result;
}

function readEdgeSideSnapshot(
  existingPair: BorderPairDoc | null,
  kind: BorderPortKind,
  ourSide: 'a' | 'b',
) {
  const port = existingPair?.ports[kind];
  if (!port) {
    return {
      ourHead: 'none' as const,
      neighborHead: 'none' as const,
      cooldownUntil: null,
      existingCell: undefined,
    };
  }
  const ourDoc = getSideDoc(port, ourSide);
  const otherDoc = getSideDoc(port, otherSideOf(ourSide));
  return {
    ourHead: ourDoc.head,
    neighborHead: otherDoc.head,
    cooldownUntil: ourDoc.cooldown_until ?? null,
    existingCell: hasActivePortOnKind(port) ? port.cell : undefined,
  };
}

async function resolveAllowedEdgeResult(params: {
  deps: BorderQueryDeps;
  edge: EdgeDirection;
  kind: BorderPortKind;
  pairId: string;
  neighborEntry: RegionNeighborSlot;
  neighborCity: CityDoc;
  existingPair: BorderPairDoc | null;
  nowMs: number;
}): Promise<BorderCheckEdgeResult> {
  const { deps, edge, kind, pairId, neighborEntry, neighborCity, existingPair, nowMs } = params;
  const { allowedCellRanges } = await computeNeighborAllowedCellRanges({
    ourEdge: edge,
    kind,
    neighborSlot: neighborEntry.slot,
    neighborCity,
    existingPair,
    verifiedStorage: deps.verifiedStorage,
  });
  if (allowedCellRanges.length === 0) {
    return buildBlockedEdgeResult({
      serverTime: nowMs,
      edge,
      kind,
      pairId,
      blockReason: 'CELL_UNBUILDABLE',
      neighborProtectedUntil: neighborCity.protected_until,
    });
  }
  return {
    serverTime: nowMs,
    edge,
    kind,
    pairId,
    allowed: true,
    neighborProtectedUntil: neighborCity.protected_until,
    allowedCellRanges,
  };
}

async function evaluateActiveNeighborEdge(params: {
  deps: BorderQueryDeps;
  edge: EdgeDirection;
  kind: BorderPortKind;
  pairId: string;
  ourSide: 'a' | 'b';
  neighborEntry: RegionNeighborSlot;
  neighborCity: CityDoc;
  existingPair: BorderPairDoc | null;
  nowMs: number;
}): Promise<BorderCheckEdgeResult> {
  const { edge, kind, pairId, ourSide, neighborCity, existingPair, nowMs } = params;
  const snap = readEdgeSideSnapshot(existingPair, kind, ourSide);
  const blockReason = evaluateEdgeLevelBorderBlock({
    hasNeighborCity: true,
    neighborProtectedUntil: neighborCity.protected_until,
    ourHead: snap.ourHead,
    neighborHead: snap.neighborHead,
    cooldownUntil: snap.cooldownUntil,
    nowMs,
  });
  if (blockReason !== null) {
    return buildBlockedEdgeResult({
      serverTime: nowMs,
      edge,
      kind,
      pairId,
      blockReason,
      cooldownUntil: snap.cooldownUntil,
      existingCell: snap.existingCell,
      neighborProtectedUntil: neighborCity.protected_until,
    });
  }
  return resolveAllowedEdgeResult(params);
}

/** 只读检查单条边界 + 通道类型是否允许新修线头，并返回过滤后的可建格区间列表。 */
export async function executeBorderCheckEdge(
  deps: BorderQueryDeps,
  player: Pick<PlayerDoc, 'id' | 'status'>,
  request: Pick<BorderCheckEdgeRequest, 'cityId' | 'edge' | 'kind'>,
): Promise<BorderCheckEdgeResult> {
  const city = await requireOwnedActiveCity(deps.repository, player, request.cityId);
  const nowMs = deps.now();
  const neighborSlots = await deps.world.getRegionNeighborSlots(city.slot_id);
  const entry = neighborSlots.find((item) => item.edge === request.edge);
  if (!entry) {
    return buildBlockedEdgeResult({
      serverTime: nowMs,
      edge: request.edge,
      kind: request.kind,
      pairId: null,
      blockReason: 'NO_NEIGHBOR',
    });
  }

  const pairId = makeOrderedPairId(city.slot_id, entry.slot.id);
  const ourSide: 'a' | 'b' = city.slot_id < entry.slot.id ? 'a' : 'b';
  if (!entry.slot.city_id) {
    return buildBlockedEdgeResult({
      serverTime: nowMs,
      edge: request.edge,
      kind: request.kind,
      pairId,
      blockReason: 'EMPTY_SLOT',
      neighborProtectedUntil: null,
    });
  }

  const [neighborCity, existingPair] = await Promise.all([
    deps.repository.findCityById(entry.slot.city_id),
    deps.repository.findBorderPairById(pairId),
  ]);
  if (neighborCity?.status !== 'active') {
    return buildBlockedEdgeResult({
      serverTime: nowMs,
      edge: request.edge,
      kind: request.kind,
      pairId,
      blockReason: 'EMPTY_SLOT',
      neighborProtectedUntil: null,
    });
  }

  return evaluateActiveNeighborEdge({
    deps,
    edge: request.edge,
    kind: request.kind,
    pairId,
    ourSide,
    neighborEntry: entry,
    neighborCity,
    existingPair,
    nowMs,
  });
}
