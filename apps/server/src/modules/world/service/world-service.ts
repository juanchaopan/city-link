import {
  REQUIRED_PRIVACY_VERSION,
  type EdgeDirection,
  type FriendListResult,
  type FriendRequestResult,
  type FriendRespondResult,
  type InviteCreateResult,
  type SlotPreviewResult,
  type SlotSelectResult,
  type WorldCountryMapResult,
  type WorldRegionMapResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { createCountry, DIRS, DX, DY } from '@city-link/terrain';
import { AppError, makeOrderedPairId, type IdGenerator } from '../../shared';
import type { TerrainService } from '../../terrain';
import type {
  CountryDoc,
  GatewayDoc,
  InvitationDoc,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
  WorldRepository,
} from '../repository/world-repository';
import { buildCountryBundle, computeNextRegionSettleAt } from './world-country';
import {
  executeEnsureAcceptedFriendshipFromInvite,
  executeFriendList,
  executeFriendRequest,
  executeFriendRespond,
  loadFriendRelationsMap,
} from './world-friends';
import {
  executeCreateInvite,
  executeEvaluateInviteOnEnter,
  type EvaluateInviteOnEnterResult,
} from './world-invite';
import { executeGetCountryMap, executeGetRegionMap } from './world-maps';
import {
  allocateNewOffer,
  allocateRerollOffer,
  buildSlotPreviewResponse,
  enforceHoldLimit,
  evaluatePlayerOffers,
  invalidateStaleOffers,
  listActiveInviteHoldEntries,
  type NeighborCityLookup,
  type ValidOfferEntry,
} from './world-preview';
import {
  createNoopWorldSocialPorts,
  generateDefaultInviteCode,
  loadSlotContextsMap,
  resolveFriendRelationView,
  type FriendRelationView,
  type WorldSocialPlayerRecord,
  type WorldSocialPorts,
} from './world-social-helpers';

export interface WorldPlayerContext {
  id: string;
  status: 'active' | 'restricted' | 'deleting';
  privacy_version: number;
  city_id: string | null;
}

export interface PreviewSlotInput {
  player: WorldPlayerContext;
  newPlayerPaused: boolean;
  previousCityName: string | null;
}

export interface SelectSlotInput extends PreviewSlotInput {
  slotId: string;
}

export interface RerollSlotInput extends PreviewSlotInput {
  currentSlotId: string;
  viaAdGrantId?: string | null;
  isNewCity: boolean;
  deferHoldLimit?: boolean;
  randomFloat?: () => number;
}

export interface SlotContext {
  slot: SlotDoc;
  region: RegionDoc;
  country: CountryDoc;
}

export interface RegionNeighborSlot {
  edge: EdgeDirection;
  slot: SlotDoc;
  gatewayId?: string;
  regionId?: string;
  regionName?: string;
}

export interface OpenRegionBatchResult {
  completed: boolean;
  generatedCount: number;
  remainingCount: number;
}

export interface EnsureCountryResult {
  country: CountryDoc;
  firstRegionId: string;
  needsOpenRegion: boolean;
}

export interface OnCityCreatedInput {
  regionId: string;
  slotId: string;
  playerId: string;
}

export interface OnCityCreatedResult {
  pregenerateRegionId: string | null;
  prepareCountrySeq: number | null;
}

export interface WorldServiceDependencies {
  repository: WorldRepository;
  terrain: TerrainService;
  generateId: IdGenerator;
  generateInviteCode?: IdGenerator;
  now: () => number;
  lookupNeighbors?: NeighborCityLookup;
  socialPorts?: WorldSocialPorts;
}

export interface WorldService {
  ensureInitialCountry(): Promise<EnsureCountryResult>;
  prepareCountry(countrySeq: number): Promise<EnsureCountryResult>;
  previewSlot(input: PreviewSlotInput): Promise<SlotPreviewResult>;
  selectSlot(input: SelectSlotInput): Promise<SlotSelectResult>;
  rerollSlot(input: RerollSlotInput): Promise<SlotPreviewResult>;
  finalizeRerollHoldLimit(playerId: string): Promise<void>;
  releaseSlotOfferHold(playerId: string, slotId: string, offerId: string): Promise<void>;
  assertClaimableSlotOffer(playerId: string, slotId: string): Promise<string>;
  invalidateSlotOffer(offerId: string): Promise<void>;
  allocateReplacementSlot(playerId: string): Promise<ValidOfferEntry | null>;
  runOpenRegionBatch(regionId: string, batchSize: number): Promise<OpenRegionBatchResult>;
  onCityCreated(input: OnCityCreatedInput): Promise<OnCityCreatedResult>;
  onCityEnded(regionId: string): Promise<void>;
  createInvite(
    player: WorldSocialPlayerRecord,
    input: { targetSlotId?: string },
  ): Promise<InviteCreateResult>;
  evaluateInviteOnEnter(
    player: WorldSocialPlayerRecord,
    inviteCode: string,
  ): Promise<EvaluateInviteOnEnterResult>;
  findInvitationByCode(code: string): Promise<InvitationDoc | null>;
  tryConsumeInvitation(code: string, usedBy: string, usedAt: number): Promise<boolean>;
  ensureAcceptedFriendshipFromInvite(
    inviterPlayerId: string,
    inviteePlayerId: string,
  ): Promise<void>;
  requestFriend(
    player: WorldSocialPlayerRecord,
    targetPlayerId: string,
  ): Promise<FriendRequestResult>;
  respondFriend(
    player: WorldSocialPlayerRecord,
    input: { requesterPlayerId: string; accept: boolean; mailId?: string },
  ): Promise<FriendRespondResult>;
  listFriends(player: Pick<WorldSocialPlayerRecord, 'id' | 'status'>): Promise<FriendListResult>;
  getFriendRelation(
    selfPlayerId: string,
    targetPlayerId: string,
    nowMs?: number,
  ): Promise<FriendRelationView>;
  getFriendRelationsWithTargets(
    selfPlayerId: string,
    targetPlayerIds: readonly string[],
    nowMs?: number,
  ): Promise<Map<string, FriendRelationView>>;
  getRegionMap(
    player: WorldSocialPlayerRecord,
    input: { regionId?: string },
  ): Promise<WorldRegionMapResult>;
  getCountryMap(player: WorldSocialPlayerRecord): Promise<WorldCountryMapResult>;
  findGatewayBetweenSlots(slotA: string, slotB: string): Promise<GatewayDoc | null>;
  findSlotById(slotId: string): Promise<SlotDoc | null>;
  findSlotsByIds(slotIds: readonly string[]): Promise<SlotDoc[]>;
  getSlotContext(slotId: string): Promise<SlotContext | null>;
  getSlotContextsByIds(slotIds: readonly string[]): Promise<Map<string, SlotContext>>;
  getAdjacentSlots(slotId: string): Promise<SlotDoc[]>;
  getRegionNeighborSlots(slotId: string): Promise<RegionNeighborSlot[]>;
  listCountries(): Promise<CountryDoc[]>;
  findCountryById(countryId: string): Promise<CountryDoc | null>;
  listRegionsByCountry(countryId: string): Promise<RegionDoc[]>;
  listDueSettlementRegions(nowMs: number, limit: number): Promise<RegionDoc[]>;
  claimRegionSettlementLease(
    regionId: string,
    expectedNextSettleAt: number,
    nextSettleAt: number,
  ): Promise<boolean>;
  listSlotsByRegion(regionId: string): Promise<SlotDoc[]>;
  listSlotsByCountry(countryId: string): Promise<SlotDoc[]>;
  findRiverNetworkByCountry(countryId: string): Promise<RiverNetworkDoc | null>;
  listGatewaysByCountry(countryId: string): Promise<GatewayDoc[]>;
  purgePlayerSlotsAndOffers(playerId: string): Promise<void>;
  deleteExpiredSlotOffers(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  deleteExpiredInvitationsBatch(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  releaseExpiredInviteSlotHolds(nowMs: number, limit: number): Promise<number>;
  releasePlayerInviteHolds(playerId: string): Promise<number>;
  clearExpiredSlotHolds(
    nowMs: number,
    limit: number,
  ): Promise<{ cleared: number; hasMore: boolean }>;
  listOccupiedSlotsPaginated(limit: number, afterId?: string): Promise<SlotDoc[]>;
  reconcileSlotState(input: {
    slotId: string;
    expectedCityId: string;
    release: boolean;
  }): Promise<{ released: boolean }>;
}

interface PreviewSelection {
  current: ValidOfferEntry;
  validOffers: ValidOfferEntry[];
  previousSlotTaken: boolean;
}

const emptyNeighborLookup: NeighborCityLookup = () => Promise.resolve(new Map());

function assertCanPreview(player: WorldPlayerContext, newPlayerPaused: boolean): void {
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (player.privacy_version !== REQUIRED_PRIVACY_VERSION) {
    throw new AppError('BAD_REQUEST', '请先同意隐私保护指引');
  }
  if (player.city_id !== null) {
    throw new AppError('SYNC_CONFLICT', '当前已有在用城市');
  }
  if (newPlayerPaused) {
    throw new AppError('NEW_PLAYER_PAUSED', '新玩家暂缓进入');
  }
}

async function ensureCountry(
  repository: WorldRepository,
  countrySeq: number,
  nowMs: number,
): Promise<EnsureCountryResult> {
  const countryId = `c_${String(countrySeq)}`;
  const firstRegionId = `${countryId}_1`;
  const existing = await repository.findCountryById(countryId);
  if (existing) {
    const firstRegion = await repository.findRegionById(firstRegionId);
    return {
      country: existing,
      firstRegionId,
      needsOpenRegion: firstRegion?.state === 'generating',
    };
  }

  const bundle = buildCountryBundle(countrySeq, nowMs);
  const { created, country } = await repository.createCountryBundleIdempotent(bundle);
  if (created) {
    return { country, firstRegionId, needsOpenRegion: true };
  }
  const firstRegion = await repository.findRegionById(firstRegionId);
  return {
    country,
    firstRegionId,
    needsOpenRegion: firstRegion === null || firstRegion.state === 'generating',
  };
}

async function allocateAndTrimOffers(
  repository: WorldRepository,
  generateId: IdGenerator,
  input: {
    playerId: string;
    validOffers: readonly ValidOfferEntry[];
    nowMs: number;
    replacedTaken: boolean;
  },
): Promise<{ current: ValidOfferEntry; validOffers: ValidOfferEntry[] }> {
  const activeInviteHolds = await listActiveInviteHoldEntries(
    repository,
    input.playerId,
    input.nowMs,
  );
  const excludeIds = new Set([
    ...input.validOffers.map((e) => e.slot.id),
    ...activeInviteHolds.map((e) => e.slot.id),
  ]);
  const allocated = await allocateNewOffer({
    repository,
    generateId,
    nowMs: input.nowMs,
    playerId: input.playerId,
    excludeSlotIds: excludeIds,
    replacedTaken: input.replacedTaken,
  });
  const combined = await enforceHoldLimit(
    repository,
    input.playerId,
    [allocated, ...input.validOffers],
    input.nowMs,
    activeInviteHolds.length,
  );
  return { current: allocated, validOffers: combined };
}

async function resolvePreviewSelection(
  repository: WorldRepository,
  generateId: IdGenerator,
  playerId: string,
  nowMs: number,
): Promise<PreviewSelection> {
  const evaluation = await evaluatePlayerOffers(repository, playerId, nowMs);
  await invalidateStaleOffers(repository, evaluation.staleOffers);

  const existingLatest = evaluation.validOffers[0];
  if (existingLatest && !evaluation.latestOfferWasStale) {
    const wasReplaced = existingLatest.offer.replaced_taken;
    if (wasReplaced) {
      await repository.updateSlotOffer(existingLatest.offer.id, { replaced_taken: false });
    }
    const trimmed = await enforceHoldLimit(repository, playerId, evaluation.validOffers, nowMs);
    return {
      current: existingLatest,
      validOffers: trimmed,
      previousSlotTaken: wasReplaced,
    };
  }

  const allocated = await allocateAndTrimOffers(repository, generateId, {
    playerId,
    validOffers: evaluation.validOffers,
    nowMs,
    replacedTaken: false,
  });
  return {
    ...allocated,
    previousSlotTaken: evaluation.latestOfferWasStale,
  };
}

async function resolveSelectTarget(
  repository: WorldRepository,
  generateId: IdGenerator,
  input: { playerId: string; slotId: string; nowMs: number },
): Promise<PreviewSelection> {
  const { playerId, slotId, nowMs } = input;
  const evaluation = await evaluatePlayerOffers(repository, playerId, nowMs);
  await invalidateStaleOffers(repository, evaluation.staleOffers);

  const matchedValid = evaluation.validOffers.find((entry) => entry.slot.id === slotId);
  if (matchedValid) {
    await repository.updateSlotOffer(matchedValid.offer.id, {
      offered_at: nowMs,
      replaced_taken: false,
    });
    const refreshed: ValidOfferEntry = {
      offer: { ...matchedValid.offer, offered_at: nowMs, replaced_taken: false },
      slot: matchedValid.slot,
    };
    const reordered = [
      refreshed,
      ...evaluation.validOffers.filter((entry) => entry.slot.id !== slotId),
    ];
    return { current: refreshed, validOffers: reordered, previousSlotTaken: false };
  }

  const wasPreviouslyOffered = evaluation.staleOffers.some((offer) => offer.slot_id === slotId);
  if (!wasPreviouslyOffered) {
    throw new AppError('NOT_FOUND', '目标留位不存在');
  }

  const allocated = await allocateAndTrimOffers(repository, generateId, {
    playerId,
    validOffers: evaluation.validOffers,
    nowMs,
    replacedTaken: false,
  });
  return { ...allocated, previousSlotTaken: true };
}

async function resolveRerollSelection(
  repository: WorldRepository,
  generateId: IdGenerator,
  input: RerollSlotInput,
  nowMs: number,
): Promise<PreviewSelection> {
  const [evaluation, activeInviteHolds] = await Promise.all([
    evaluatePlayerOffers(repository, input.player.id, nowMs),
    listActiveInviteHoldEntries(repository, input.player.id, nowMs),
  ]);
  await invalidateStaleOffers(repository, evaluation.staleOffers);

  const excludeSlotIds = new Set<string>([
    input.currentSlotId,
    ...evaluation.validOffers.map((entry) => entry.slot.id),
    ...activeInviteHolds.map((entry) => entry.slot.id),
  ]);
  const allocated = await allocateRerollOffer({
    repository,
    generateId,
    nowMs,
    playerId: input.player.id,
    excludeSlotIds,
    viaAdGrantId: input.viaAdGrantId ?? null,
    isNewCity: input.isNewCity,
    randomFloat: input.randomFloat,
  });

  const merged = [allocated, ...evaluation.validOffers];
  const combined = input.deferHoldLimit
    ? merged
    : await enforceHoldLimit(repository, input.player.id, merged, nowMs, activeInviteHolds.length);
  return { current: allocated, validOffers: combined, previousSlotTaken: false };
}

async function runPreviewAction(
  deps: {
    repository: WorldRepository;
    lookupNeighbors: NeighborCityLookup;
    now: () => number;
  },
  input: PreviewSlotInput,
  select: (nowMs: number) => Promise<PreviewSelection>,
): Promise<SlotPreviewResult> {
  assertCanPreview(input.player, input.newPlayerPaused);
  const nowMs = deps.now();
  const selection = await select(nowMs);
  return buildSlotPreviewResponse({
    repository: deps.repository,
    lookupNeighbors: deps.lookupNeighbors,
    current: selection.current,
    validOffers: selection.validOffers,
    previousSlotTaken: selection.previousSlotTaken,
    previousCityName: input.previousCityName,
    nowMs,
  });
}

async function generateBatchForRegion(
  repository: WorldRepository,
  terrain: TerrainService,
  regionId: string,
  batchSize: number,
  nowMs: number,
): Promise<OpenRegionBatchResult> {
  const region = await repository.findRegionById(regionId);
  if (region?.state !== 'generating') {
    return { completed: true, generatedCount: 0, remainingCount: 0 };
  }
  const country = await repository.findCountryById(region.country_id);
  if (!country) {
    throw new Error(`地区 ${regionId} 对应的国家 ${region.country_id} 不存在`);
  }

  const slots = (await repository.listSlotsByRegion(regionId)).sort((a, b) => a.seq - b.seq);
  const pending = slots.filter((slot) => !slot.terrain_ready);
  const batch = pending.slice(0, Math.max(1, batchSize));

  if (batch.length > 0) {
    const layout = createCountry(country.seed);
    for (const slot of batch) {
      const countrySlot = layout.slots[slot.layout_slot_id];
      if (!countrySlot) {
        throw new Error(`位置 ${slot.id} 缺少对应骨架索引 ${String(slot.layout_slot_id)}`);
      }
      const stored = await terrain.generateAndStoreSlotTerrain({
        countrySeq: country.seq,
        slotId: slot.id,
        countryLayout: layout,
        countrySlot,
      });
      await repository.saveSlotTerrainSummary(slot.id, {
        terrain_file_id: stored.terrainFileId,
        terrain_version: stored.terrainVersion,
        terrain_score: stored.terrainScore,
        mineral_area: stored.mineralArea,
        edge_buildable: stored.edgeBuildable,
        has_mountain: stored.hasMountain,
        has_forest: stored.hasForest,
        has_navigable_river: stored.hasNavigableRiver,
      });
    }
  }

  const remainingCount = pending.length - batch.length;
  if (remainingCount <= 0) {
    const nextSettleAt = computeNextRegionSettleAt(
      country.clock_origin,
      region.settle_offset,
      nowMs,
    );
    await repository.markRegionOpen(regionId, nowMs, nextSettleAt);
    return { completed: true, generatedCount: batch.length, remainingCount: 0 };
  }
  return { completed: false, generatedCount: batch.length, remainingCount };
}

async function findNextPregenerateTarget(
  repository: WorldRepository,
  currentRegion: RegionDoc,
): Promise<OnCityCreatedResult> {
  const regions = (await repository.listRegionsByCountry(currentRegion.country_id)).sort(
    (a, b) => a.seq - b.seq,
  );
  const lastRegion = regions[regions.length - 1];
  if (!lastRegion) {
    return { pregenerateRegionId: null, prepareCountrySeq: null };
  }

  if (currentRegion.seq >= lastRegion.seq) {
    return { pregenerateRegionId: null, prepareCountrySeq: currentRegion.country_seq + 1 };
  }

  const nextRegion = regions.find((region) => region.seq === currentRegion.seq + 1);
  if (nextRegion?.state === 'generating') {
    return { pregenerateRegionId: nextRegion.id, prepareCountrySeq: null };
  }
  return { pregenerateRegionId: null, prepareCountrySeq: null };
}

async function runAllocateReplacement(
  repository: WorldRepository,
  generateId: IdGenerator,
  playerId: string,
  nowMs: number,
): Promise<ValidOfferEntry | null> {
  const evaluation = await evaluatePlayerOffers(repository, playerId, nowMs);
  await invalidateStaleOffers(repository, evaluation.staleOffers);
  try {
    const allocated = await allocateAndTrimOffers(repository, generateId, {
      playerId,
      validOffers: evaluation.validOffers,
      nowMs,
      replacedTaken: true,
    });
    return allocated.current;
  } catch (error) {
    if (error instanceof AppError && error.code === 'WORLD_PREPARING') {
      return null;
    }
    throw error;
  }
}

async function assertOfferClaimable(
  repository: WorldRepository,
  playerId: string,
  slotId: string,
): Promise<string> {
  const offers = await repository.listPlayerSlotOffers(playerId);
  const matched = offers
    .filter((offer) => offer.slot_id === slotId && !offer.chosen && !offer.invalidated)
    .sort((a, b) => b.offered_at - a.offered_at)[0];
  if (!matched) {
    throw new AppError('NOT_FOUND', '目标位置未分配给当前玩家或留位已失效');
  }
  return matched.id;
}

async function handleCityCreated(
  repository: WorldRepository,
  input: OnCityCreatedInput,
): Promise<OnCityCreatedResult> {
  const [updatedRegion, offers] = await Promise.all([
    repository.incrementRegionCityCount(input.regionId),
    repository.listPlayerSlotOffers(input.playerId),
  ]);
  const toMarkChosen = offers.filter((offer) => offer.slot_id === input.slotId && !offer.chosen);
  await Promise.all(
    toMarkChosen.map((offer) => repository.updateSlotOffer(offer.id, { chosen: true })),
  );
  if (!updatedRegion) return { pregenerateRegionId: null, prepareCountrySeq: null };

  const remainingFree = await repository.countRegionFreeSlots(input.regionId);
  if (remainingFree > BALANCE_CONFIG_V1.map.terrain.regionPregenerateRemainingSlots) {
    return { pregenerateRegionId: null, prepareCountrySeq: null };
  }
  return findNextPregenerateTarget(repository, updatedRegion);
}

async function loadSlotContext(
  repository: WorldRepository,
  slotId: string,
): Promise<SlotContext | null> {
  const slot = await repository.findSlotById(slotId);
  if (!slot) return null;
  const [region, country] = await Promise.all([
    repository.findRegionById(slot.region_id),
    repository.findCountryById(slot.country_id),
  ]);
  if (!region || !country) return null;
  return { slot, region, country };
}

async function loadSlotContextsByIds(
  repository: WorldRepository,
  slotIds: readonly string[],
): Promise<Map<string, SlotContext>> {
  return loadSlotContextsMap(repository, slotIds);
}

function collectRegionNeighborCoords(
  slot: SlotDoc,
): { edge: EdgeDirection; gx: number; gy: number }[] {
  const candidates: { edge: EdgeDirection; gx: number; gy: number }[] = [];
  for (const edge of DIRS) {
    const nx = slot.x + DX[edge];
    const ny = slot.y + DY[edge];
    if (nx < 0 || nx > 3 || ny < 0 || ny > 3) continue;
    candidates.push({ edge, gx: slot.gx + DX[edge], gy: slot.gy + DY[edge] });
  }
  return candidates;
}

/** 根据全局网格坐标差计算我方指向相邻位置的边方向（N/E/S/W）。 */
export function resolveAdjacentSlotEdge(slot: SlotDoc, neighbor: SlotDoc): EdgeDirection | null {
  if (slot.country_id !== neighbor.country_id) return null;
  const dx = neighbor.gx - slot.gx;
  const dy = neighbor.gy - slot.gy;
  if (dx === 0 && dy === -1) return 'N';
  if (dx === 1 && dy === 0) return 'E';
  if (dx === 0 && dy === 1) return 'S';
  if (dx === -1 && dy === 0) return 'W';
  return null;
}

async function loadGatewayNeighborEntries(
  repository: WorldRepository,
  slot: SlotDoc,
): Promise<RegionNeighborSlot[]> {
  const gateways = await repository.findGatewaysBySlotId(slot.id);
  if (gateways.length === 0) return [];
  const otherSlots = await Promise.all(
    gateways.map(async (gw) => {
      const otherSlotId = gw.slot_a === slot.id ? gw.slot_b : gw.slot_a;
      const otherSlot = await repository.findSlotById(otherSlotId);
      return { gw, otherSlot };
    }),
  );

  const regionCache = new Map<string, RegionDoc | null>();
  const entries: RegionNeighborSlot[] = [];
  for (const { gw, otherSlot } of otherSlots) {
    if (!otherSlot?.terrain_file_id) continue;
    const edge = resolveAdjacentSlotEdge(slot, otherSlot);
    if (!edge) continue;
    let region = regionCache.get(otherSlot.region_id);
    if (region === undefined) {
      region = await repository.findRegionById(otherSlot.region_id);
      regionCache.set(otherSlot.region_id, region);
    }
    entries.push({
      edge,
      slot: otherSlot,
      gatewayId: gw.id,
      regionId: otherSlot.region_id,
      regionName: region?.name ?? otherSlot.region_id,
    });
  }
  return entries;
}

async function loadRegionNeighborSlots(
  repository: WorldRepository,
  slotId: string,
): Promise<RegionNeighborSlot[]> {
  const slot = await repository.findSlotById(slotId);
  if (!slot) return [];
  const candidates = collectRegionNeighborCoords(slot);
  const [sameRegionSlots, gatewayEntries] = await Promise.all([
    candidates.length > 0
      ? repository.findSlotsByCountryCoords(
          slot.country_id,
          candidates.map(({ gx, gy }) => ({ gx, gy })),
        )
      : Promise.resolve([]),
    loadGatewayNeighborEntries(repository, slot),
  ]);
  const byEdge = new Map<EdgeDirection, RegionNeighborSlot>();
  for (const neighbor of sameRegionSlots) {
    if (neighbor.region_id !== slot.region_id) continue;
    const edge = resolveAdjacentSlotEdge(slot, neighbor);
    if (edge) byEdge.set(edge, { edge, slot: neighbor });
  }
  for (const entry of gatewayEntries) {
    if (!byEdge.has(entry.edge)) byEdge.set(entry.edge, entry);
  }
  const ordered: RegionNeighborSlot[] = [];
  for (const edge of DIRS) {
    const found = byEdge.get(edge);
    if (found) ordered.push(found);
  }
  return ordered;
}

function buildWorldMaintenanceMethods(
  repository: WorldRepository,
): Pick<
  WorldService,
  | 'purgePlayerSlotsAndOffers'
  | 'deleteExpiredSlotOffers'
  | 'deleteExpiredInvitationsBatch'
  | 'releaseExpiredInviteSlotHolds'
  | 'releasePlayerInviteHolds'
  | 'clearExpiredSlotHolds'
  | 'listOccupiedSlotsPaginated'
  | 'reconcileSlotState'
> {
  return {
    purgePlayerSlotsAndOffers: (playerId) => repository.purgePlayerSlotsAndOffers(playerId),
    deleteExpiredSlotOffers: (nowMs, limit) => repository.deleteExpiredSlotOffers(nowMs, limit),
    deleteExpiredInvitationsBatch: (nowMs, limit) =>
      repository.deleteExpiredInvitationsBatch(nowMs, limit),
    releaseExpiredInviteSlotHolds: (nowMs, limit) =>
      repository.releaseExpiredInviteSlotHolds(nowMs, limit),
    releasePlayerInviteHolds: (playerId) => repository.releasePlayerInviteHolds(playerId),
    clearExpiredSlotHolds: (nowMs, limit) => repository.clearExpiredSlotHolds(nowMs, limit),
    listOccupiedSlotsPaginated: (limit, afterId) =>
      repository.listOccupiedSlotsPaginated(limit, afterId),
    reconcileSlotState: (input) => repository.reconcileSlotState(input),
  };
}

function buildWorldQueryMethods(
  repository: WorldRepository,
): Pick<
  WorldService,
  | 'findGatewayBetweenSlots'
  | 'findSlotById'
  | 'findSlotsByIds'
  | 'getSlotContext'
  | 'getSlotContextsByIds'
  | 'getAdjacentSlots'
  | 'getRegionNeighborSlots'
  | 'listCountries'
  | 'findCountryById'
  | 'listRegionsByCountry'
  | 'listDueSettlementRegions'
  | 'claimRegionSettlementLease'
  | 'listSlotsByRegion'
  | 'listSlotsByCountry'
  | 'findRiverNetworkByCountry'
  | 'listGatewaysByCountry'
  | 'purgePlayerSlotsAndOffers'
  | 'deleteExpiredSlotOffers'
  | 'deleteExpiredInvitationsBatch'
  | 'releaseExpiredInviteSlotHolds'
  | 'releasePlayerInviteHolds'
  | 'clearExpiredSlotHolds'
  | 'listOccupiedSlotsPaginated'
  | 'reconcileSlotState'
> {
  return {
    ...buildWorldMaintenanceMethods(repository),
    findGatewayBetweenSlots: (slotA, slotB) =>
      repository.findGatewayById(makeOrderedPairId(slotA, slotB)),
    findSlotById: (slotId) => repository.findSlotById(slotId),
    findSlotsByIds: (slotIds) => repository.findSlotsByIds(slotIds),
    getSlotContext: (slotId) => loadSlotContext(repository, slotId),
    getSlotContextsByIds: (slotIds) => loadSlotContextsByIds(repository, slotIds),
    async getAdjacentSlots(slotId) {
      const slot = await repository.findSlotById(slotId);
      if (!slot) return [];
      const coords = DIRS.map((dir) => ({ gx: slot.gx + DX[dir], gy: slot.gy + DY[dir] }));
      return repository.findSlotsByCountryCoords(slot.country_id, coords);
    },
    getRegionNeighborSlots: (slotId) => loadRegionNeighborSlots(repository, slotId),
    listCountries: () => repository.listCountries(),
    findCountryById: (countryId) => repository.findCountryById(countryId),
    listRegionsByCountry: (countryId) => repository.listRegionsByCountry(countryId),
    listDueSettlementRegions: (nowMs, limit) => repository.listDueSettlementRegions(nowMs, limit),
    claimRegionSettlementLease: (regionId, expectedNextSettleAt, nextSettleAt) =>
      repository.claimRegionSettlementLease(regionId, expectedNextSettleAt, nextSettleAt),
    listSlotsByRegion: (regionId) => repository.listSlotsByRegion(regionId),
    listSlotsByCountry: (countryId) => repository.listSlotsByCountry(countryId),
    findRiverNetworkByCountry: (countryId) => repository.findRiverNetworkByCountry(countryId),
    listGatewaysByCountry: (countryId) => repository.listGatewaysByCountry(countryId),
  };
}

function buildWorldSocialMethods(params: {
  repository: WorldRepository;
  ports: WorldSocialPorts;
  generateId: IdGenerator;
  generateInviteCode: IdGenerator;
  lookupNeighbors: NeighborCityLookup;
  now: () => number;
}): Pick<
  WorldService,
  | 'createInvite'
  | 'evaluateInviteOnEnter'
  | 'findInvitationByCode'
  | 'tryConsumeInvitation'
  | 'ensureAcceptedFriendshipFromInvite'
  | 'requestFriend'
  | 'respondFriend'
  | 'listFriends'
  | 'getFriendRelation'
  | 'getFriendRelationsWithTargets'
  | 'getRegionMap'
  | 'getCountryMap'
> {
  const { repository, ports, generateId, generateInviteCode, lookupNeighbors, now } = params;
  const socialDeps = { repository, ports, generateInviteCode, now };
  const inviteDeps = {
    ...socialDeps,
    lookupNeighbors,
    allocateReplacementSlot: (playerId: string) =>
      runAllocateReplacement(repository, generateId, playerId, now()),
  };
  return {
    createInvite: (player, input) => executeCreateInvite(socialDeps, player, input),
    evaluateInviteOnEnter: (player, inviteCode) =>
      executeEvaluateInviteOnEnter(inviteDeps, player, inviteCode),
    findInvitationByCode: (code) => repository.findInvitationByCode(code),
    tryConsumeInvitation: (code, usedBy, usedAt) =>
      repository.tryConsumeInvitation(code, usedBy, usedAt),
    ensureAcceptedFriendshipFromInvite: (inviterPlayerId, inviteePlayerId) =>
      executeEnsureAcceptedFriendshipFromInvite(socialDeps, inviterPlayerId, inviteePlayerId),
    requestFriend: (player, targetPlayerId) =>
      executeFriendRequest(socialDeps, player, targetPlayerId),
    respondFriend: (player, input) => executeFriendRespond(socialDeps, player, input),
    listFriends: (player) => executeFriendList(socialDeps, player),
    async getFriendRelation(selfPlayerId, targetPlayerId, nowMs = now()) {
      if (selfPlayerId === targetPlayerId) return { friendStatus: 'none' };
      const doc = await repository.findFriendship(selfPlayerId, targetPlayerId);
      return resolveFriendRelationView(selfPlayerId, doc, nowMs);
    },
    getFriendRelationsWithTargets: (selfPlayerId, targetPlayerIds, nowMs = now()) =>
      loadFriendRelationsMap(repository, selfPlayerId, targetPlayerIds, nowMs),
    getRegionMap: (player, input) => executeGetRegionMap(socialDeps, player, input),
    getCountryMap: (player) => executeGetCountryMap(socialDeps, player),
  };
}

function buildWorldPreviewMethods(params: {
  repository: WorldRepository;
  generateId: IdGenerator;
  lookupNeighbors: NeighborCityLookup;
  now: () => number;
}): Pick<
  WorldService,
  | 'previewSlot'
  | 'selectSlot'
  | 'rerollSlot'
  | 'finalizeRerollHoldLimit'
  | 'releaseSlotOfferHold'
  | 'assertClaimableSlotOffer'
  | 'invalidateSlotOffer'
  | 'allocateReplacementSlot'
> {
  const { repository, generateId, lookupNeighbors, now } = params;
  const previewDeps = { repository, lookupNeighbors, now };
  return {
    previewSlot: (input) =>
      runPreviewAction(previewDeps, input, (nowMs) =>
        resolvePreviewSelection(repository, generateId, input.player.id, nowMs),
      ),
    selectSlot: (input) =>
      runPreviewAction(previewDeps, input, (nowMs) =>
        resolveSelectTarget(repository, generateId, {
          playerId: input.player.id,
          slotId: input.slotId,
          nowMs,
        }),
      ),
    rerollSlot: (input) =>
      runPreviewAction(
        previewDeps,
        { ...input, newPlayerPaused: input.isNewCity ? false : input.newPlayerPaused },
        (nowMs) => resolveRerollSelection(repository, generateId, input, nowMs),
      ),
    async finalizeRerollHoldLimit(playerId) {
      const nowMs = now();
      const evaluation = await evaluatePlayerOffers(repository, playerId, nowMs);
      await invalidateStaleOffers(repository, evaluation.staleOffers);
      await enforceHoldLimit(repository, playerId, evaluation.validOffers, nowMs);
    },
    async releaseSlotOfferHold(playerId, slotId, offerId) {
      await Promise.all([
        repository.releaseSlotHold(slotId, playerId),
        repository.updateSlotOffer(offerId, { invalidated: true }),
      ]);
    },
    assertClaimableSlotOffer: (playerId, slotId) =>
      assertOfferClaimable(repository, playerId, slotId),
    invalidateSlotOffer: (offerId) => repository.updateSlotOffer(offerId, { invalidated: true }),
    allocateReplacementSlot: (playerId) =>
      runAllocateReplacement(repository, generateId, playerId, now()),
  };
}

/** 世界模块服务：国家与地区冷启动、位置分配与留位、邀请与好友、地区与全国地图、分段开地区与预生成。 */
export function createWorldService({
  repository,
  terrain,
  generateId,
  generateInviteCode = generateDefaultInviteCode,
  now,
  lookupNeighbors = emptyNeighborLookup,
  socialPorts = createNoopWorldSocialPorts(),
}: WorldServiceDependencies): WorldService {
  return {
    ensureInitialCountry: () => ensureCountry(repository, 1, now()),
    prepareCountry: (countrySeq) => ensureCountry(repository, countrySeq, now()),
    runOpenRegionBatch: (regionId, batchSize) =>
      generateBatchForRegion(repository, terrain, regionId, batchSize, now()),
    onCityCreated: (input) => handleCityCreated(repository, input),
    async onCityEnded(regionId) {
      await repository.decrementRegionCityCount(regionId);
    },
    ...buildWorldPreviewMethods({ repository, generateId, lookupNeighbors, now }),
    ...buildWorldSocialMethods({
      repository,
      ports: socialPorts,
      generateId,
      generateInviteCode,
      lookupNeighbors,
      now,
    }),
    ...buildWorldQueryMethods(repository),
  };
}
