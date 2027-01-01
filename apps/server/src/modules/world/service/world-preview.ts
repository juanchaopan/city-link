import type {
  EdgeDirection,
  LegacyStub,
  RecentOfferSummary,
  RegionMiniCell,
  RegionMiniMap,
  SlotPreviewItem,
  SlotPreviewResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { DIRS, DX, DY } from '@city-link/terrain';
import { AppError, makeOrderedPairId, type IdGenerator } from '../../shared';
import { buildTerrainCacheKey } from '../../terrain';
import type {
  CountryDoc,
  InvitationDoc,
  RegionDoc,
  SlotDoc,
  SlotOfferDoc,
  WorldBorderPairView,
  WorldRepository,
} from '../repository/world-repository';
import { isSlotHeldByOther } from './world-social-helpers';

const FREE_SLOT_PAGE_SIZE = 10;
const MAX_ALLOCATION_PAGES = 10;

export interface NeighborCityInfo {
  name: string;
  avatarId: number;
}

export type NeighborCityLookup = (
  cityIds: readonly string[],
) => Promise<ReadonlyMap<string, NeighborCityInfo>>;

export interface ValidOfferEntry {
  offer: SlotOfferDoc;
  slot: SlotDoc;
}

export interface OfferEvaluation {
  validOffers: ValidOfferEntry[];
  staleOffers: SlotOfferDoc[];
  latestOfferWasStale: boolean;
}

function isSlotUnavailableForOffer(slot: SlotDoc, playerId: string, nowMs: number): boolean {
  if (isSlotHeldByOther(slot, playerId, nowMs)) return true;
  return slot.held_by === playerId && slot.held_for === 'invite' && (slot.held_until ?? 0) > nowMs;
}

function isSlotStillHeldByPlayer(slot: SlotDoc, playerId: string, nowMs: number): boolean {
  return slot.free && slot.held_by === playerId && (slot.held_until ?? 0) > nowMs;
}

function deduplicateActiveOffers(allOffers: readonly SlotOfferDoc[]): SlotOfferDoc[] {
  const sorted = allOffers
    .filter((offer) => !offer.chosen && !offer.invalidated)
    .sort((a, b) => b.offered_at - a.offered_at);
  const seenSlots = new Set<string>();
  const deduped: SlotOfferDoc[] = [];
  for (const offer of sorted) {
    if (seenSlots.has(offer.slot_id)) continue;
    seenSlots.add(offer.slot_id);
    deduped.push(offer);
  }
  return deduped;
}

/** 评估玩家已有留位记录：筛出仍有效留位与已过期/被他人占走的记录。 */
export async function evaluatePlayerOffers(
  repository: WorldRepository,
  playerId: string,
  nowMs: number,
): Promise<OfferEvaluation> {
  const allOffers = await repository.listPlayerSlotOffers(playerId);
  const candidates = deduplicateActiveOffers(allOffers);
  const slots = await Promise.all(
    candidates.map((offer) => repository.findSlotById(offer.slot_id)),
  );

  const validOffers: ValidOfferEntry[] = [];
  const staleOffers: SlotOfferDoc[] = [];
  let latestOfferWasStale = false;

  for (let i = 0; i < candidates.length; i += 1) {
    const offer = candidates[i];
    const slot = slots[i] ?? null;
    if (!offer) continue;
    const valid =
      offer.expires_at > nowMs &&
      slot !== null &&
      slot.held_for !== 'invite' &&
      isSlotStillHeldByPlayer(slot, playerId, nowMs);
    if (valid) {
      validOffers.push({ offer, slot });
    } else {
      staleOffers.push(offer);
      if (i === 0) latestOfferWasStale = true;
    }
  }

  return { validOffers, staleOffers, latestOfferWasStale };
}

/** 标记已失效的留位记录，避免后续预览重复误报被占。 */
export async function invalidateStaleOffers(
  repository: WorldRepository,
  staleOffers: readonly SlotOfferDoc[],
): Promise<void> {
  await Promise.all(
    staleOffers.map((offer) => repository.updateSlotOffer(offer.id, { invalidated: true })),
  );
}

export interface ActiveInviteHoldEntry {
  invitation: InvitationDoc;
  slot: SlotDoc;
}

export interface PlayerHoldCountSummary {
  offerCount: number;
  inviteCount: number;
  totalCount: number;
  maxHolds: number;
  activeInviteHolds: ActiveInviteHoldEntry[];
}

/** 列出玩家当前仍有效的邀请留位（未撤销、未过期、未使用，且目标格仍空闲并归该玩家留位）。 */
export async function listActiveInviteHoldEntries(
  repository: WorldRepository,
  playerId: string,
  nowMs: number,
): Promise<ActiveInviteHoldEntry[]> {
  const invitations = await repository.listActiveInvitationsByInviter(playerId, nowMs);
  if (invitations.length === 0) return [];

  const slots = await repository.findSlotsByIds(invitations.map((inv) => inv.target_slot_id));
  const slotById = new Map<string, SlotDoc>(slots.map((slot) => [slot.id, slot]));
  const seenSlots = new Set<string>();
  const entries: ActiveInviteHoldEntry[] = [];

  for (const invitation of invitations) {
    if (seenSlots.has(invitation.target_slot_id)) continue;
    const slot = slotById.get(invitation.target_slot_id);
    if (!slot || !isSlotStillHeldByPlayer(slot, playerId, nowMs)) continue;
    seenSlots.add(slot.id);
    entries.push({ invitation, slot });
  }
  return entries;
}

/** 合并统计玩家全部有效留位：有效 slot_offer + 有效 invitation，按槽位去重，共用 3 个上限。 */
export async function countActivePlayerHolds(
  repository: WorldRepository,
  playerId: string,
  nowMs: number,
): Promise<PlayerHoldCountSummary> {
  const maxHolds = BALANCE_CONFIG_V1.map.worldRules.maxSlotHoldsPerPlayer;
  const [offerEval, activeInviteHolds] = await Promise.all([
    evaluatePlayerOffers(repository, playerId, nowMs),
    listActiveInviteHoldEntries(repository, playerId, nowMs),
  ]);
  const inviteSlotIds = new Set(activeInviteHolds.map((entry) => entry.slot.id));
  const distinctOffers = offerEval.validOffers.filter(
    (entry) => !inviteSlotIds.has(entry.slot.id) && entry.slot.held_for !== 'invite',
  );
  return {
    offerCount: distinctOffers.length,
    inviteCount: activeInviteHolds.length,
    totalCount: distinctOffers.length + activeInviteHolds.length,
    maxHolds,
    activeInviteHolds,
  };
}

/** 若玩家有效留位（含邀请留位）超过上限，仅释放最早的 slot_offer，绝不撤销有效邀请留位。 */
export async function enforceHoldLimit(
  repository: WorldRepository,
  playerId: string,
  validOffers: ValidOfferEntry[],
  nowMs: number,
  precomputedInviteHoldCount?: number,
): Promise<ValidOfferEntry[]> {
  const maxHolds = BALANCE_CONFIG_V1.map.worldRules.maxSlotHoldsPerPlayer;
  const inviteHoldCount =
    precomputedInviteHoldCount ??
    (await listActiveInviteHoldEntries(repository, playerId, nowMs)).length;
  const offerLimit = Math.max(1, maxHolds - inviteHoldCount);
  const sorted = [...validOffers].sort((a, b) => b.offer.offered_at - a.offer.offered_at);
  while (sorted.length > offerLimit) {
    const oldest = sorted.pop();
    if (!oldest) break;
    if (oldest.slot.held_for !== 'invite') {
      await repository.releaseSlotHold(oldest.slot.id, playerId, { excludeHeldFor: 'invite' });
    }
    await repository.updateSlotOffer(oldest.offer.id, { invalidated: true });
  }
  return sorted;
}

export interface AllocateSlotDeps {
  repository: WorldRepository;
  generateId: IdGenerator;
  nowMs: number;
  playerId: string;
  excludeSlotIds: ReadonlySet<string>;
  replacedTaken: boolean;
}

async function pickAndHoldFreeSlot(deps: AllocateSlotDeps): Promise<SlotDoc | null> {
  const holdTtlMs = BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000;
  const heldUntil = deps.nowMs + holdTtlMs;
  let afterOrderKey: number | undefined;

  for (let page = 0; page < MAX_ALLOCATION_PAGES; page += 1) {
    const candidates = await deps.repository.findFreeSlotsOrdered(
      FREE_SLOT_PAGE_SIZE,
      afterOrderKey,
    );
    if (candidates.length === 0) return null;

    for (const candidate of candidates) {
      if (deps.excludeSlotIds.has(candidate.id)) continue;
      if (isSlotUnavailableForOffer(candidate, deps.playerId, deps.nowMs)) continue;
      const locked = await deps.repository.tryHoldSlot({
        slotId: candidate.id,
        playerId: deps.playerId,
        heldUntil,
        heldFor: 'start',
        nowMs: deps.nowMs,
      });
      if (locked) {
        return {
          ...candidate,
          held_by: deps.playerId,
          held_until: heldUntil,
          held_for: 'start',
        };
      }
    }

    const last = candidates[candidates.length - 1];
    if (!last || candidates.length < FREE_SLOT_PAGE_SIZE) return null;
    afterOrderKey = last.order_key;
  }

  return null;
}

/** 按全服 order_key 顺序分配下一个空闲位置并建立 30 分钟留位。 */
export async function allocateNewOffer(deps: AllocateSlotDeps): Promise<ValidOfferEntry> {
  const heldSlot = await pickAndHoldFreeSlot(deps);
  const heldUntil = heldSlot?.held_until;
  if (!heldSlot || heldUntil === null || heldUntil === undefined) {
    throw new AppError('WORLD_PREPARING', '新地区正在规划中，请稍后重试');
  }

  const offer = await deps.repository.createSlotOffer({
    id: deps.generateId(),
    player_id: deps.playerId,
    slot_id: heldSlot.id,
    offered_at: deps.nowMs,
    expires_at: heldUntil,
    via_ad_grant_id: null,
    chosen: false,
    invalidated: false,
    replaced_taken: deps.replacedTaken,
  });

  return { offer, slot: heldSlot };
}

export interface RerollOfferDeps {
  repository: WorldRepository;
  generateId: IdGenerator;
  nowMs: number;
  playerId: string;
  excludeSlotIds: ReadonlySet<string>;
  viaAdGrantId: string | null;
  isNewCity: boolean;
  randomFloat?: () => number;
}

async function collectRerollCandidatePool(
  repository: WorldRepository,
  playerId: string,
  excludeSlotIds: ReadonlySet<string>,
  nowMs: number,
): Promise<SlotDoc[]> {
  const poolSize = BALANCE_CONFIG_V1.map.worldRules.rerollCandidatePoolSize;
  const pool: SlotDoc[] = [];
  let afterOrderKey: number | undefined;

  for (let page = 0; page < MAX_ALLOCATION_PAGES && pool.length < poolSize; page += 1) {
    const candidates = await repository.findFreeSlotsOrdered(FREE_SLOT_PAGE_SIZE, afterOrderKey);
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      if (excludeSlotIds.has(candidate.id)) continue;
      if (isSlotUnavailableForOffer(candidate, playerId, nowMs)) continue;
      pool.push(candidate);
      if (pool.length >= poolSize) break;
    }

    const last = candidates[candidates.length - 1];
    if (!last || candidates.length < FREE_SLOT_PAGE_SIZE) break;
    afterOrderKey = last.order_key;
  }

  return pool;
}

function pickWeightedCandidateIndex(
  remaining: readonly SlotDoc[],
  isNewCity: boolean,
  randomFloat: () => number,
): number {
  const weights = remaining.map((slot) =>
    isNewCity ? 1 : Math.max(1, Math.round(slot.terrain_score)),
  );
  let totalWeight = 0;
  for (const w of weights) totalWeight += w;
  const clamped = Math.min(0.999999999999, Math.max(0, randomFloat()));
  const threshold = clamped * totalWeight;
  let acc = 0;
  for (let i = 0; i < weights.length; i += 1) {
    acc += weights[i] ?? 1;
    if (acc > threshold) return i;
  }
  return Math.max(0, remaining.length - 1);
}

/** 从顺序最前 4 个可用空位中按加权/等权无放回抽选并建立 30 分钟留位。 */
export async function allocateRerollOffer(deps: RerollOfferDeps): Promise<ValidOfferEntry> {
  const pool = await collectRerollCandidatePool(
    deps.repository,
    deps.playerId,
    deps.excludeSlotIds,
    deps.nowMs,
  );
  if (pool.length === 0) {
    throw new AppError('NO_ALTERNATIVE_SLOT', '当前暂无其他可切换的空位');
  }

  const rng = deps.randomFloat ?? (() => Math.random());
  const heldUntil = deps.nowMs + BALANCE_CONFIG_V1.time.slotHoldTtlSec * 1000;
  const remaining = [...pool];

  while (remaining.length > 0) {
    const idx = pickWeightedCandidateIndex(remaining, deps.isNewCity, rng);
    const chosen = remaining.splice(idx, 1)[0];
    if (!chosen) break;
    const locked = await deps.repository.tryHoldSlot({
      slotId: chosen.id,
      playerId: deps.playerId,
      heldUntil,
      heldFor: 'start',
      nowMs: deps.nowMs,
    });
    if (!locked) continue;

    const heldSlot: SlotDoc = {
      ...chosen,
      held_by: deps.playerId,
      held_until: heldUntil,
      held_for: 'start',
    };
    const offer = await deps.repository.createSlotOffer({
      id: deps.generateId(),
      player_id: deps.playerId,
      slot_id: heldSlot.id,
      offered_at: deps.nowMs,
      expires_at: heldUntil,
      via_ad_grant_id: deps.viaAdGrantId,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    return { offer, slot: heldSlot };
  }

  throw new AppError('NO_ALTERNATIVE_SLOT', '当前暂无其他可切换的空位');
}

interface AdjacentStubCandidate {
  edge: EdgeDirection;
  cell: number;
  kind: 'highway' | 'rail';
  neighborCityId: string | null;
}

function extractPairStubs(
  pair: WorldBorderPairView,
  neighborSlotId: string,
  edge: EdgeDirection,
): AdjacentStubCandidate[] {
  const neighborIsA = pair.slot_a === neighborSlotId;
  const neighborCityId = neighborIsA ? pair.city_a : pair.city_b;
  const result: AdjacentStubCandidate[] = [];

  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (!port) continue;
    const neighborSide = neighborIsA ? port.side_a : port.side_b;
    if (neighborSide.head === 'highway' || neighborSide.head === 'rail') {
      result.push({ edge, cell: port.cell, kind, neighborCityId });
    }
  }
  return result;
}

/** 点查当前位置 4 个相邻格的 border_pair，组装带邻居头像与名称的边界旧线头列表。 */
export async function buildLegacyStubs(
  repository: WorldRepository,
  slot: SlotDoc,
  lookupNeighbors: NeighborCityLookup,
): Promise<LegacyStub[]> {
  const neighborCoords = DIRS.map((dir) => ({ dir, gx: slot.gx + DX[dir], gy: slot.gy + DY[dir] }));
  const neighborSlots = await repository.findSlotsByCountryCoords(
    slot.country_id,
    neighborCoords.map(({ gx, gy }) => ({ gx, gy })),
  );
  if (neighborSlots.length === 0) return [];

  const dirBySlotId = new Map<string, EdgeDirection>();
  const pairIds: string[] = [];
  for (const item of neighborCoords) {
    const match = neighborSlots.find((s) => s.gx === item.gx && s.gy === item.gy);
    if (!match) continue;
    dirBySlotId.set(match.id, item.dir);
    pairIds.push(makeOrderedPairId(slot.id, match.id));
  }

  const pairs = await repository.findBorderPairsByIds(pairIds);
  const rawStubs: AdjacentStubCandidate[] = [];
  for (const pair of pairs) {
    const neighborSlotId = pair.slot_a === slot.id ? pair.slot_b : pair.slot_a;
    const edge = dirBySlotId.get(neighborSlotId);
    if (edge) rawStubs.push(...extractPairStubs(pair, neighborSlotId, edge));
  }
  if (rawStubs.length === 0) return [];

  const cityIds = Array.from(
    new Set(rawStubs.map((s) => s.neighborCityId).filter((id): id is string => id !== null)),
  );
  const infoMap = await lookupNeighbors(cityIds);

  return rawStubs.map((stub) => {
    const info = stub.neighborCityId ? infoMap.get(stub.neighborCityId) : undefined;
    return {
      edge: stub.edge,
      cell: stub.cell,
      kind: stub.kind,
      neighborAvatarId: info?.avatarId ?? 1,
      neighborName: info?.name ?? '邻城',
    };
  });
}

function classifyMiniCellStatus(
  cellSlot: SlotDoc,
  currentSlotId: string,
  nowMs: number,
): RegionMiniCell['status'] {
  if (cellSlot.id === currentSlotId) return 'current';
  if (!cellSlot.free && cellSlot.city_id !== null) return 'occupied';
  if (cellSlot.free && cellSlot.held_by !== null && (cellSlot.held_until ?? 0) > nowMs) {
    return 'held';
  }
  return 'empty';
}

/** 组装本地区 4×4 缩略图数据。 */
export function buildRegionMiniMap(
  country: CountryDoc,
  region: RegionDoc,
  regionSlots: readonly SlotDoc[],
  currentSlot: SlotDoc,
  nowMs: number,
): RegionMiniMap {
  const ordered = [...regionSlots].sort((a, b) => a.y * 4 + a.x - (b.y * 4 + b.x));
  return {
    regionId: region.id,
    regionName: region.name,
    countryName: country.name,
    climate: region.climate,
    currentX: currentSlot.x,
    currentY: currentSlot.y,
    cells: ordered.map((slot) => ({
      slotId: slot.id,
      x: slot.x,
      y: slot.y,
      status: classifyMiniCellStatus(slot, currentSlot.id, nowMs),
      coastal: slot.coastal,
      gateway: slot.gateway,
      hasRiver: slot.river_edges.length > 0,
      riverEdges: [...slot.river_edges],
    })),
  };
}

export interface PreviewResponseContext {
  repository: WorldRepository;
  lookupNeighbors: NeighborCityLookup;
  current: ValidOfferEntry;
  validOffers: readonly ValidOfferEntry[];
  previousSlotTaken: boolean;
  previousCityName: string | null;
  nowMs: number;
}

async function buildRecentOfferSummaries(
  repository: WorldRepository,
  validOffers: readonly ValidOfferEntry[],
  regionCache: Map<string, RegionDoc>,
): Promise<RecentOfferSummary[]> {
  const maxRecent = BALANCE_CONFIG_V1.map.worldRules.maxRecentPreviewSlots;
  const targetOffers = validOffers.slice(0, maxRecent);
  const missingRegionIds = Array.from(
    new Set(targetOffers.map((e) => e.slot.region_id).filter((id) => !regionCache.has(id))),
  );
  if (missingRegionIds.length > 0) {
    const loadedRegions = await Promise.all(
      missingRegionIds.map((id) => repository.findRegionById(id)),
    );
    for (const region of loadedRegions) {
      if (region) regionCache.set(region.id, region);
    }
  }

  const summaries: RecentOfferSummary[] = [];
  for (const entry of targetOffers) {
    const region = regionCache.get(entry.slot.region_id);
    if (!region) continue;
    summaries.push({
      offerId: entry.offer.id,
      slotId: entry.slot.id,
      regionName: region.name,
      slotX: entry.slot.x,
      slotY: entry.slot.y,
      climate: region.climate,
      flags: {
        coastal: entry.slot.coastal,
        gateway: entry.slot.gateway,
        confluence: entry.slot.confluence,
        inland: entry.slot.inland,
      },
      heldUntil: entry.slot.held_until ?? entry.offer.expires_at,
    });
  }
  return summaries;
}

/** 按槽位上下文构造单条位置预览项（供开局预览与受邀直达取名页共用）。 */
export function buildSlotPreviewItemFromContext(params: {
  offerId: string;
  slot: SlotDoc;
  region: RegionDoc;
  country: CountryDoc;
  heldUntil: number;
  legacyStubs: LegacyStub[];
}): SlotPreviewItem {
  const { slot, region, country } = params;
  if (!slot.terrain_file_id) {
    throw new AppError('WORLD_PREPARING', '位置地形尚未就绪，请稍后重试');
  }
  return {
    offerId: params.offerId,
    slotId: slot.id,
    regionId: region.id,
    regionName: region.name,
    countryId: country.id,
    countryName: country.name,
    slotX: slot.x,
    slotY: slot.y,
    climate: region.climate,
    flags: {
      coastal: slot.coastal,
      gateway: slot.gateway,
      confluence: slot.confluence,
      inland: slot.inland,
    },
    hasMountain: slot.has_mountain,
    hasForest: slot.has_forest,
    hasNavigableRiver: slot.has_navigable_river,
    terrainScore: slot.terrain_score,
    terrainFileId: slot.terrain_file_id,
    terrainCacheKey: buildTerrainCacheKey(country.seq, slot.terrain_version, slot.id),
    terrainVersion: slot.terrain_version,
    heldUntil: params.heldUntil,
    legacyStubs: params.legacyStubs,
  };
}

/** 组装完整的 slot.preview / slot.select 响应。 */
export async function buildSlotPreviewResponse(
  ctx: PreviewResponseContext,
): Promise<SlotPreviewResult> {
  const { current, repository, nowMs } = ctx;
  const [region, country] = await Promise.all([
    repository.findRegionById(current.slot.region_id),
    repository.findCountryById(current.slot.country_id),
  ]);
  if (!region || !country || !current.slot.terrain_file_id) {
    throw new AppError('WORLD_PREPARING', '位置地形尚未就绪，请稍后重试');
  }

  const regionCache = new Map<string, RegionDoc>([[region.id, region]]);
  const [regionSlots, legacyStubs, recentOffers] = await Promise.all([
    repository.listSlotsByRegion(region.id),
    buildLegacyStubs(repository, current.slot, ctx.lookupNeighbors),
    buildRecentOfferSummaries(repository, ctx.validOffers, regionCache),
  ]);

  const currentItem = buildSlotPreviewItemFromContext({
    offerId: current.offer.id,
    slot: current.slot,
    region,
    country,
    heldUntil: current.slot.held_until ?? current.offer.expires_at,
    legacyStubs,
  });

  return {
    serverTime: nowMs,
    previousSlotTaken: ctx.previousSlotTaken,
    previousCityName: ctx.previousCityName,
    current: currentItem,
    recentOffers,
    regionMini: buildRegionMiniMap(country, region, regionSlots, current.slot, nowMs),
  };
}
