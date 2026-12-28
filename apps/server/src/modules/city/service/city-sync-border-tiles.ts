import type { BorderPortKind, ImmediateOp, SyncChanges } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  evaluateEdgeLevelBorderBlock,
  getBorderTileIndex,
  isCellInBorderRanges,
  isConnectHeadAllowedForNeighbor,
  isValidBorderCell,
  RAIL_UNLOCK_LEVEL,
  SIM_MAP_SIZE,
  type VerifiedCityState,
} from '@city-link/sim';
import {
  resolveAdjacentSlotEdge,
  type RegionNeighborSlot,
  type SlotDoc,
  type WorldService,
} from '../../world';
import type {
  BorderPairDoc,
  CityDoc,
  CityRepository,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  checkConnectBorderPreconditions,
  extractPortSideHeads,
  parsePairSides,
  resolveConnectHead,
} from './city-border';
import { getRequiredLevelForBorderHead } from './city-border-construction';
import {
  computeNeighborAllowedCellRanges,
  getSideDoc,
  otherSideOf,
  resolveValidBorderNeighbor,
} from './city-border-helpers';

export interface BorderTileDeps {
  repository: CityRepository;
  verifiedStorage: VerifiedDataStorage;
  world: WorldService;
}

export interface SyncAttemptBorderCache {
  readonly neighborSlotCache: Map<string, SlotDoc | null>;
  readonly neighborVerifiedCache: Map<string, VerifiedCityState>;
  readonly pairCache: Map<string, BorderPairDoc | null>;
  loadCityBorderPairs(): Promise<BorderPairDoc[]>;
  findBorderPair(pairId: string): Promise<BorderPairDoc | null>;
  loadRegionNeighborSlots(slotId: string): Promise<RegionNeighborSlot[]>;
}

export interface AllowedBorderTileBundle {
  readonly existingTiles: ReadonlySet<number>;
  readonly opTilesByOpId: ReadonlyMap<string, number>;
  readonly allTiles: ReadonlySet<number> | undefined;
}

const EMPTY_TILE_BUNDLE: AllowedBorderTileBundle = {
  existingTiles: new Set<number>(),
  opTilesByOpId: new Map<string, number>(),
  allTiles: undefined,
};

/** 创建单次同步尝试内共享的边界缓存，避免第 4 步前置校验、第 7 步重判与摘要构建重复查询数据库。 */
export function createSyncAttemptBorderCache(
  repository: CityRepository,
  world: WorldService,
  cityId: string,
): SyncAttemptBorderCache {
  let pairsPromise: Promise<BorderPairDoc[]> | undefined;
  const pairCache = new Map<string, BorderPairDoc | null>();
  const regionNeighborSlotsCache = new Map<string, Promise<RegionNeighborSlot[]>>();
  return {
    neighborSlotCache: new Map<string, SlotDoc | null>(),
    neighborVerifiedCache: new Map<string, VerifiedCityState>(),
    pairCache,
    async loadCityBorderPairs() {
      pairsPromise ??= repository.listBorderPairsByCity(cityId).then((pairs) => {
        for (const pair of pairs) pairCache.set(pair.id, pair);
        return pairs;
      });
      return pairsPromise;
    },
    async findBorderPair(pairId: string) {
      if (pairCache.has(pairId)) return pairCache.get(pairId) ?? null;
      const pair = await repository.findBorderPairById(pairId);
      pairCache.set(pairId, pair);
      return pair;
    },
    loadRegionNeighborSlots(slotId: string) {
      let promise = regionNeighborSlotsCache.get(slotId);
      if (!promise) {
        promise = world.getRegionNeighborSlots(slotId);
        regionNeighborSlotsCache.set(slotId, promise);
      }
      return promise;
    },
  };
}

function hasEdgeRailTile(changes: SyncChanges): boolean {
  const maxCoord = SIM_MAP_SIZE - 1;
  return changes.railsUpsert.some((rail) =>
    rail.tiles.some((tile) => {
      const x = tile & 255;
      const y = tile >> 8;
      return x === 0 || y === 0 || x === maxCoord || y === maxCoord;
    }),
  );
}

function hasRailFreightStationUpsert(changes: SyncChanges): boolean {
  return changes.objectsUpsert.some(
    (obj) =>
      obj.kind === 'transport_facility' &&
      (obj.subtype === 'rail_freight_station' || obj.subtype === 'railFreightStation'),
  );
}

async function resolveNeighborSlotCached(
  deps: BorderTileDeps,
  slotId: string,
  cache: Map<string, SlotDoc | null>,
): Promise<SlotDoc | null> {
  if (cache.has(slotId)) return cache.get(slotId) ?? null;
  const slot = await deps.world.findSlotById(slotId);
  cache.set(slotId, slot);
  return slot;
}

async function addEdgeTileForNeighborSlot(params: {
  deps: BorderTileDeps;
  ourSlot: SlotDoc;
  neighborSlotId: string;
  cell: number;
  neighborSlotCache: Map<string, SlotDoc | null>;
  out: Set<number>;
}): Promise<void> {
  if (!isValidBorderCell(params.cell)) return;
  const neighborSlot = await resolveNeighborSlotCached(
    params.deps,
    params.neighborSlotId,
    params.neighborSlotCache,
  );
  const edge = neighborSlot ? resolveAdjacentSlotEdge(params.ourSlot, neighborSlot) : null;
  if (edge) params.out.add(getBorderTileIndex(edge, params.cell));
}

async function collectExistingRailBorderTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  isBaselineRebuild: boolean;
  out: Set<number>;
}): Promise<void> {
  const existingPairs = await params.borderCache.loadCityBorderPairs();
  for (const pair of existingPairs) {
    const railPort = pair.ports.rail;
    if (!railPort) continue;
    const ourSide: 'a' | 'b' = pair.slot_a === params.ourSlot.id ? 'a' : 'b';
    const ourHead = getSideDoc(railPort, ourSide).head;
    const otherHead = getSideDoc(railPort, otherSideOf(ourSide)).head;
    const allowedByExisting =
      ourHead === 'rail' || (params.isBaselineRebuild && otherHead === 'rail');
    if (!allowedByExisting) continue;
    await addEdgeTileForNeighborSlot({
      deps: params.deps,
      ourSlot: params.ourSlot,
      neighborSlotId: ourSide === 'a' ? pair.slot_b : pair.slot_a,
      cell: railPort.cell,
      neighborSlotCache: params.borderCache.neighborSlotCache,
      out: params.out,
    });
  }
}

async function collectExistingStationBorderTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  isBaselineRebuild: boolean;
  out: Set<number>;
}): Promise<void> {
  for (const pair of await params.borderCache.loadCityBorderPairs()) {
    const railPort = pair.ports.rail;
    if (!railPort) continue;
    const ourSide: 'a' | 'b' = pair.slot_a === params.ourSlot.id ? 'a' : 'b';
    const ourHead = getSideDoc(railPort, ourSide).head;
    const otherHead = getSideDoc(railPort, otherSideOf(ourSide)).head;
    const allowedByExisting =
      ourHead === 'freight_station' || (params.isBaselineRebuild && otherHead === 'rail');
    if (!allowedByExisting) continue;
    await addEdgeTileForNeighborSlot({
      deps: params.deps,
      ourSlot: params.ourSlot,
      neighborSlotId: ourSide === 'a' ? pair.slot_b : pair.slot_a,
      cell: railPort.cell,
      neighborSlotCache: params.borderCache.neighborSlotCache,
      out: params.out,
    });
  }
}

interface ValidatedOpNeighborContext {
  readonly ourSide: 'a' | 'b';
  readonly ourEdge: NonNullable<ReturnType<typeof resolveAdjacentSlotEdge>>;
  readonly neighborSlot: SlotDoc;
  readonly neighborCity: CityDoc;
  readonly existingPair: BorderPairDoc | null;
}

async function resolveActiveNeighborCityForPair(
  repository: CityRepository,
  ourSide: 'a' | 'b',
  neighborSlot: SlotDoc,
  existingPair: BorderPairDoc | null,
): Promise<CityDoc | null> {
  const pairCityId = ourSide === 'a' ? existingPair?.city_b : existingPair?.city_a;
  const neighborCityId = neighborSlot.city_id ?? pairCityId ?? null;
  if (!neighborCityId) return null;
  const neighborCity = await repository.findCityById(neighborCityId);
  return neighborCity?.status === 'active' ? neighborCity : null;
}

async function loadQualifiedRailOpContext(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  ourSlot: SlotDoc;
  op: ImmediateOp;
}): Promise<ValidatedOpNeighborContext | null> {
  const { deps, borderCache, ourSlot, op } = params;
  const parsed = parsePairSides(op.pairId, ourSlot.id);
  if (!parsed) return null;
  const neighborSlot = await resolveNeighborSlotCached(
    deps,
    parsed.neighborSlotId,
    borderCache.neighborSlotCache,
  );
  if (!neighborSlot) return null;
  const adjacency = await resolveValidBorderNeighbor(deps.world, ourSlot, neighborSlot);
  if (!adjacency.valid || !adjacency.ourEdge) return null;
  const existingPair = await borderCache.findBorderPair(op.pairId);
  const neighborCity = await resolveActiveNeighborCityForPair(
    deps.repository,
    parsed.ourSide,
    neighborSlot,
    existingPair,
  );
  if (!neighborCity) return null;
  return {
    ourSide: parsed.ourSide,
    ourEdge: adjacency.ourEdge,
    neighborSlot,
    neighborCity,
    existingPair,
  };
}

type BatchBuildCellsByPair = Map<string, Partial<Record<BorderPortKind, number>>>;

function getBatchOtherKindCell(
  batchBuildCellsByPair: BatchBuildCellsByPair,
  pairId: string,
  kind: BorderPortKind,
): number | undefined {
  const otherKind: BorderPortKind = kind === 'highway' ? 'rail' : 'highway';
  return batchBuildCellsByPair.get(pairId)?.[otherKind];
}

function recordBatchBuildCell(
  batchBuildCellsByPair: BatchBuildCellsByPair,
  pairId: string,
  kind: BorderPortKind,
  cell: number | undefined,
): void {
  if (cell === undefined) return;
  const entry = batchBuildCellsByPair.get(pairId) ?? {};
  entry[kind] = cell;
  batchBuildCellsByPair.set(pairId, entry);
}

async function qualifyBuildOpBorderTile(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  op: ImmediateOp;
  ctx: ValidatedOpNeighborContext;
  batchOtherKindCell?: number;
  serverNow: number;
}): Promise<number | null> {
  const { deps, borderCache, city, op, ctx, batchOtherKindCell, serverNow } = params;
  if (city.level < getRequiredLevelForBorderHead(op.kind)) return null;
  if (op.cell === undefined || !isValidBorderCell(op.cell)) return null;
  const minSpacing = BALANCE_CONFIG_V1.map.worldRules.minBorderPortSpacing;
  if (batchOtherKindCell !== undefined && Math.abs(op.cell - batchOtherKindCell) < minSpacing) {
    return null;
  }
  const sideHeads = extractPortSideHeads(ctx.existingPair, op.kind, ctx.ourSide);
  const blockReason = evaluateEdgeLevelBorderBlock({
    hasNeighborCity: true,
    neighborProtectedUntil: ctx.neighborCity.protected_until,
    ...sideHeads,
    nowMs: serverNow,
  });
  if (blockReason !== null) return null;
  const { allowedCellRanges } = await computeNeighborAllowedCellRanges({
    ourEdge: ctx.ourEdge,
    kind: op.kind,
    neighborSlot: ctx.neighborSlot,
    neighborCity: ctx.neighborCity,
    existingPair: ctx.existingPair,
    verifiedStorage: deps.verifiedStorage,
    repository: deps.repository,
    verifiedCache: borderCache.neighborVerifiedCache,
    batchOtherKindCell,
  });
  if (!isCellInBorderRanges(op.cell, allowedCellRanges)) return null;
  return getBorderTileIndex(ctx.ourEdge, op.cell);
}

function qualifyConnectRailOpBorderTile(params: {
  op: ImmediateOp;
  city: CityDoc;
  ctx: ValidatedOpNeighborContext;
  expectedHead: 'rail' | 'freight_station';
  serverNow: number;
}): number | null {
  const { op, city, ctx, expectedHead, serverNow } = params;
  const railPort = ctx.existingPair?.ports.rail;
  if (!railPort || !isValidBorderCell(railPort.cell)) return null;
  const preErr = checkConnectBorderPreconditions({
    pairId: op.pairId,
    kind: 'rail',
    ourSide: ctx.ourSide,
    port: railPort,
    city,
    neighborCity: ctx.neighborCity,
    nowMs: serverNow,
  });
  if (preErr !== null) return null;
  const resolvedHead = resolveConnectHead('rail', op.head);
  if (resolvedHead !== expectedHead) return null;
  const otherDoc = getSideDoc(railPort, otherSideOf(ctx.ourSide));
  if (!isConnectHeadAllowedForNeighbor('rail', resolvedHead, otherDoc.head)) return null;
  if (expectedHead === 'freight_station' && otherDoc.head !== 'rail') return null;
  return getBorderTileIndex(ctx.ourEdge, railPort.cell);
}

async function qualifySingleOpBorderTile(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc;
  op: ImmediateOp;
  mode: 'rail' | 'station';
  batchOtherKindCell?: number;
  serverNow: number;
}): Promise<number | null> {
  const { deps, borderCache, city, ourSlot, op, mode, batchOtherKindCell, serverNow } = params;
  if (mode === 'station' && op.type !== 'connect_border') return null;
  if (op.type !== 'build_border' && op.type !== 'connect_border') return null;
  const ctx = await loadQualifiedRailOpContext({ deps, borderCache, ourSlot, op });
  if (!ctx) return null;
  if (op.type === 'build_border') {
    return qualifyBuildOpBorderTile({
      deps,
      borderCache,
      city,
      op,
      ctx,
      batchOtherKindCell,
      serverNow,
    });
  }
  return qualifyConnectRailOpBorderTile({
    op,
    city,
    ctx,
    expectedHead: mode === 'rail' ? 'rail' : 'freight_station',
    serverNow,
  });
}

async function processQualifiedOpForBorderTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc;
  op: ImmediateOp;
  mode: 'rail' | 'station';
  batchBuildCellsByPair: BatchBuildCellsByPair;
  opTilesByOpId: Map<string, number>;
  serverNow: number;
}): Promise<void> {
  const { op, mode, batchBuildCellsByPair, opTilesByOpId } = params;
  if (op.kind !== 'rail') {
    if (mode !== 'rail' || op.type !== 'build_border') return;
    const batchOtherKindCell = getBatchOtherKindCell(batchBuildCellsByPair, op.pairId, 'highway');
    const hwTile = await qualifySingleOpBorderTile({ ...params, batchOtherKindCell });
    if (hwTile !== null) recordBatchBuildCell(batchBuildCellsByPair, op.pairId, 'highway', op.cell);
    return;
  }
  const batchOtherKindCell =
    op.type === 'build_border'
      ? getBatchOtherKindCell(batchBuildCellsByPair, op.pairId, 'rail')
      : undefined;
  const tile = await qualifySingleOpBorderTile({ ...params, batchOtherKindCell });
  if (tile === null) return;
  opTilesByOpId.set(op.opId, tile);
  if (op.type === 'build_border') {
    recordBatchBuildCell(batchBuildCellsByPair, op.pairId, 'rail', op.cell);
  }
}

async function collectQualifiedOpBorderTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc;
  immediateOps: readonly ImmediateOp[] | undefined;
  mode: 'rail' | 'station';
  serverNow: number;
}): Promise<Map<string, number>> {
  const opTilesByOpId = new Map<string, number>();
  if (params.city.level < RAIL_UNLOCK_LEVEL) return opTilesByOpId;
  const seenPortKeys = new Set<string>();
  const batchBuildCellsByPair: BatchBuildCellsByPair = new Map();
  for (const op of params.immediateOps ?? []) {
    const portKey = `${op.pairId}:${op.kind}`;
    if (seenPortKeys.has(portKey)) continue;
    seenPortKeys.add(portKey);
    await processQualifiedOpForBorderTiles({
      ...params,
      op,
      batchBuildCellsByPair,
      opTilesByOpId,
    });
  }
  return opTilesByOpId;
}

function finalizeTileBundle(
  existingTiles: Set<number>,
  opTilesByOpId: Map<string, number>,
): AllowedBorderTileBundle {
  const merged = new Set<number>(existingTiles);
  for (const tile of opTilesByOpId.values()) merged.add(tile);
  return {
    existingTiles,
    opTilesByOpId,
    allTiles: merged.size > 0 ? merged : undefined,
  };
}

/** 收集本批同步允许贴边铺设的铁路边界格（既有本侧铁路口 + 经完整前置资格校验的本批 rail 操作）。 */
export async function collectAllowedBorderRailTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc | null;
  changes: SyncChanges;
  immediateOps?: readonly ImmediateOp[];
  isBaselineRebuild?: boolean;
  serverNow: number;
}): Promise<AllowedBorderTileBundle> {
  if (!params.ourSlot || !hasEdgeRailTile(params.changes)) return EMPTY_TILE_BUNDLE;
  const existingTiles = new Set<number>();
  await collectExistingRailBorderTiles({
    deps: params.deps,
    borderCache: params.borderCache,
    ourSlot: params.ourSlot,
    isBaselineRebuild: Boolean(params.isBaselineRebuild),
    out: existingTiles,
  });
  const opTilesByOpId = await collectQualifiedOpBorderTiles({
    deps: params.deps,
    borderCache: params.borderCache,
    city: params.city,
    ourSlot: params.ourSlot,
    immediateOps: params.immediateOps,
    mode: 'rail',
    serverNow: params.serverNow,
  });
  return finalizeTileBundle(existingTiles, opTilesByOpId);
}

/** 收集本批同步允许独立贴边放置的铁路货运站边界格（既有本侧货运站 + 经完整前置资格校验的本批 connect_border）。 */
export async function collectAllowedBorderStationTiles(params: {
  deps: BorderTileDeps;
  borderCache: SyncAttemptBorderCache;
  city: CityDoc;
  ourSlot: SlotDoc | null;
  changes: SyncChanges;
  immediateOps?: readonly ImmediateOp[];
  isBaselineRebuild?: boolean;
  serverNow: number;
}): Promise<AllowedBorderTileBundle> {
  if (!params.ourSlot || !hasRailFreightStationUpsert(params.changes)) return EMPTY_TILE_BUNDLE;
  const existingTiles = new Set<number>();
  await collectExistingStationBorderTiles({
    deps: params.deps,
    borderCache: params.borderCache,
    ourSlot: params.ourSlot,
    isBaselineRebuild: Boolean(params.isBaselineRebuild),
    out: existingTiles,
  });
  const opTilesByOpId = await collectQualifiedOpBorderTiles({
    deps: params.deps,
    borderCache: params.borderCache,
    city: params.city,
    ourSlot: params.ourSlot,
    immediateOps: params.immediateOps,
    mode: 'station',
    serverNow: params.serverNow,
  });
  return finalizeTileBundle(existingTiles, opTilesByOpId);
}

/** 步骤 7 拒绝部分 rail 操作后，剔除仅由被拒操作申请的边界格，并返回是否需要重跑批量核验。 */
export function filterAllowedBorderTilesAfterPlan(
  bundle: AllowedBorderTileBundle,
  rejectedOpIds: ReadonlySet<string>,
): { readonly changed: boolean; readonly tiles: ReadonlySet<number> | undefined } {
  if (rejectedOpIds.size === 0 || bundle.opTilesByOpId.size === 0) {
    return { changed: false, tiles: bundle.allTiles };
  }
  const filtered = new Set<number>(bundle.existingTiles);
  for (const [opId, tile] of bundle.opTilesByOpId.entries()) {
    if (!rejectedOpIds.has(opId)) filtered.add(tile);
  }
  const prevSize = bundle.allTiles?.size ?? 0;
  if (filtered.size === prevSize) {
    return { changed: false, tiles: bundle.allTiles };
  }
  return { changed: true, tiles: filtered.size > 0 ? filtered : undefined };
}
