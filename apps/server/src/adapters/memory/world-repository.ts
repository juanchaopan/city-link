import { SLOTS_PER_REGION } from '@city-link/terrain/codec';
import type {
  GatewayDoc,
  NewCountryBundle,
  RegionDoc,
  SlotDoc,
  SlotHoldReason,
  SlotOfferDoc,
  SlotTerrainUpdate,
  WorldBorderPairView,
  WorldRepository,
} from '../../modules/world/repository/world-repository';
import { cloneRecord, compareByIdAsc, createMemoryDatabase, type MemoryDatabase } from './store';
import { buildMemoryWorldSocialMethods } from './world-social-repository';

function insertBundle(
  db: MemoryDatabase,
  bundle: NewCountryBundle,
): { created: boolean; country: NewCountryBundle['country'] } {
  const existing = db.countries.get(bundle.country.id);
  if (existing) {
    return { created: false, country: cloneRecord(existing) };
  }
  db.countries.set(bundle.country.id, cloneRecord(bundle.country));
  db.riverNetworks.set(bundle.riverNetwork.id, cloneRecord(bundle.riverNetwork));
  for (const region of bundle.regions) {
    db.regions.set(region.id, cloneRecord(region));
  }
  for (const slot of bundle.slots) {
    db.slots.set(slot.id, cloneRecord(slot));
  }
  for (const gw of bundle.gateways) {
    db.gateways.set(gw.id, cloneRecord(gw));
  }
  return { created: true, country: cloneRecord(bundle.country) };
}

function holdSlotInMemory(
  db: MemoryDatabase,
  input: {
    slotId: string;
    playerId: string;
    heldUntil: number;
    heldFor: SlotHoldReason;
    nowMs: number;
  },
): boolean {
  const slot = db.slots.get(input.slotId);
  if (!slot?.free) return false;
  const holdExpired = slot.held_by === null || (slot.held_until ?? 0) <= input.nowMs;
  const canOverwriteOwnNonInvite = slot.held_by === input.playerId && slot.held_for !== 'invite';
  if (!holdExpired && !canOverwriteOwnNonInvite) return false;
  slot.held_by = input.playerId;
  slot.held_until = input.heldUntil;
  slot.held_for = input.heldFor;
  return true;
}

function saveTerrainInMemory(db: MemoryDatabase, slotId: string, summary: SlotTerrainUpdate): void {
  const slot = db.slots.get(slotId);
  if (!slot) return;
  slot.terrain_ready = true;
  slot.terrain_file_id = summary.terrain_file_id;
  slot.terrain_version = summary.terrain_version;
  slot.terrain_score = summary.terrain_score;
  slot.mineral_area = summary.mineral_area;
  slot.edge_buildable = cloneRecord(summary.edge_buildable);
  slot.has_mountain = summary.has_mountain;
  slot.has_forest = summary.has_forest;
  slot.has_navigable_river = summary.has_navigable_river;
}

function openRegionInMemory(
  db: MemoryDatabase,
  regionId: string,
  openedAt: number,
  nextSettleAt?: number,
): void {
  const region = db.regions.get(regionId);
  if (!region) return;
  region.state = 'open';
  region.opened_at = openedAt;
  if (nextSettleAt !== undefined) {
    region.next_settle_at = nextSettleAt;
  }
  for (const slot of db.slots.values()) {
    if (slot.region_id === regionId && slot.city_id === null) {
      slot.free = true;
    }
  }
}

function incrementCityCountInMemory(db: MemoryDatabase, regionId: string): RegionDoc | null {
  const region = db.regions.get(regionId);
  if (!region) return null;
  region.city_count += 1;
  if (region.city_count >= SLOTS_PER_REGION) {
    region.state = 'full';
  }
  return cloneRecord(region);
}

function decrementCityCountInMemory(db: MemoryDatabase, regionId: string): RegionDoc | null {
  const region = db.regions.get(regionId);
  if (!region) return null;
  region.city_count = Math.max(0, region.city_count - 1);
  if (region.state === 'full' && region.city_count < SLOTS_PER_REGION) {
    region.state = 'open';
  }
  return cloneRecord(region);
}

function findGatewaysBySlotInMemory(db: MemoryDatabase, slotId: string): GatewayDoc[] {
  const matched: GatewayDoc[] = [];
  for (const gw of db.gateways.values()) {
    if (gw.slot_a === slotId || gw.slot_b === slotId) {
      matched.push(cloneRecord(gw));
    }
  }
  return matched;
}

function findFreeSlotsInMemory(
  db: MemoryDatabase,
  limit: number,
  afterOrderKey?: number,
): SlotDoc[] {
  const matched: SlotDoc[] = [];
  for (const slot of db.slots.values()) {
    if (!slot.free) continue;
    if (afterOrderKey !== undefined && slot.order_key <= afterOrderKey) continue;
    matched.push(cloneRecord(slot));
  }
  matched.sort((a, b) => a.order_key - b.order_key);
  return matched.slice(0, limit);
}

function findSlotsByCoordsInMemory(
  db: MemoryDatabase,
  countryId: string,
  coords: readonly { gx: number; gy: number }[],
): SlotDoc[] {
  const keys = new Set(coords.map((c) => `${String(c.gx)},${String(c.gy)}`));
  const matched: SlotDoc[] = [];
  for (const slot of db.slots.values()) {
    if (slot.country_id === countryId && keys.has(`${String(slot.gx)},${String(slot.gy)}`)) {
      matched.push(cloneRecord(slot));
    }
  }
  return matched;
}

function releaseHoldInMemory(
  db: MemoryDatabase,
  slotId: string,
  playerId: string,
  options?: { excludeHeldFor?: SlotHoldReason },
): void {
  const slot = db.slots.get(slotId);
  if (slot?.held_by !== playerId) return;
  if (options?.excludeHeldFor && slot.held_for === options.excludeHeldFor) return;
  slot.held_by = null;
  slot.held_until = null;
  slot.held_for = null;
}

function purgePlayerSlotsAndOffersInMemory(db: MemoryDatabase, playerId: string): void {
  for (const slot of db.slots.values()) {
    if (slot.held_by === playerId) {
      slot.held_by = null;
      slot.held_until = null;
      slot.held_for = null;
    }
  }
  for (const [id, offer] of db.slotOffers.entries()) {
    if (offer.player_id === playerId) {
      db.slotOffers.delete(id);
    }
  }
}

function deleteExpiredSlotOffersInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): { deleted: number; hasMore: boolean } {
  const maxBatch = Math.max(1, Math.trunc(limit));
  const expiredIds: string[] = [];
  for (const [id, offer] of db.slotOffers.entries()) {
    if (offer.expires_at <= nowMs) {
      expiredIds.push(id);
      if (expiredIds.length > maxBatch) break;
    }
  }
  const hasMore = expiredIds.length > maxBatch;
  const toDelete = hasMore ? expiredIds.slice(0, maxBatch) : expiredIds;
  for (const id of toDelete) db.slotOffers.delete(id);
  return { deleted: toDelete.length, hasMore };
}

function clearExpiredSlotHoldsInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): { cleared: number; hasMore: boolean } {
  const maxBatch = Math.max(1, Math.trunc(limit));
  const expired: SlotDoc[] = [];
  for (const slot of db.slots.values()) {
    if (slot.held_until !== null && slot.held_until <= nowMs) {
      expired.push(slot);
      if (expired.length > maxBatch) break;
    }
  }
  const hasMore = expired.length > maxBatch;
  const toClear = hasMore ? expired.slice(0, maxBatch) : expired;
  for (const slot of toClear) {
    slot.held_by = null;
    slot.held_until = null;
    slot.held_for = null;
  }
  return { cleared: toClear.length, hasMore };
}

function listOccupiedSlotsPaginatedInMemory(
  db: MemoryDatabase,
  limit: number,
  afterId?: string,
): SlotDoc[] {
  const maxLimit = Math.max(1, Math.trunc(limit));
  return Array.from(db.slots.values())
    .filter((s) => s.city_id !== null && (afterId === undefined || s.id > afterId))
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map(cloneRecord);
}

function reconcileSlotStateInMemory(
  db: MemoryDatabase,
  input: { slotId: string; expectedCityId: string; release: boolean },
): { released: boolean } {
  const slot = db.slots.get(input.slotId);
  if (slot?.city_id !== input.expectedCityId) return { released: false };
  if (input.release) {
    slot.city_id = null;
    slot.free = true;
    slot.held_by = null;
    slot.held_until = null;
    slot.held_for = null;
    decrementCityCountInMemory(db, slot.region_id);
    return { released: true };
  }
  slot.free = false;
  return { released: false };
}

function findBorderPairsInMemory(
  db: MemoryDatabase,
  ids: readonly string[],
): WorldBorderPairView[] {
  const items: WorldBorderPairView[] = [];
  for (const id of ids) {
    const found = db.borderPairs.get(id);
    if (found) items.push(cloneRecord(found));
  }
  return items;
}

function listRegionsInMemory(db: MemoryDatabase, countryId: string): RegionDoc[] {
  return Array.from(db.regions.values())
    .filter((r) => r.country_id === countryId)
    .sort((a, b) => a.seq - b.seq)
    .map(cloneRecord);
}

function listOpenRegionsInMemory(db: MemoryDatabase, countryId: string): RegionDoc[] {
  return Array.from(db.regions.values())
    .filter((r) => r.country_id === countryId && r.state !== 'generating')
    .sort((a, b) => a.seq - b.seq)
    .map(cloneRecord);
}

function listSlotsInMemory(db: MemoryDatabase, regionId: string): SlotDoc[] {
  return Array.from(db.slots.values())
    .filter((s) => s.region_id === regionId)
    .sort((a, b) => a.seq - b.seq)
    .map(cloneRecord);
}

function cloneMapDoc<T>(map: ReadonlyMap<string, T>, id: string): T | null {
  const found = map.get(id);
  return found !== undefined ? cloneRecord(found) : null;
}

function cloneMapDocsByIds<T>(map: ReadonlyMap<string, T>, ids: readonly string[]): T[] {
  const uniqueIds = Array.from(new Set(ids));
  const out: T[] = [];
  for (const id of uniqueIds) {
    const found = map.get(id);
    if (found !== undefined) out.push(cloneRecord(found));
  }
  return out;
}

function listDueSettlementRegionsInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): RegionDoc[] {
  return Array.from(db.regions.values())
    .filter((r) => (r.state === 'open' || r.state === 'full') && r.next_settle_at <= nowMs)
    .sort((a, b) => a.next_settle_at - b.next_settle_at || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(cloneRecord);
}

function claimRegionSettlementLeaseInMemory(
  db: MemoryDatabase,
  regionId: string,
  expectedNextSettleAt: number,
  nextSettleAt: number,
): boolean {
  const region = db.regions.get(regionId);
  if (!region || (region.state !== 'open' && region.state !== 'full')) return false;
  if (region.next_settle_at !== expectedNextSettleAt) return false;
  region.next_settle_at = nextSettleAt;
  return true;
}

function listSlotsByCountryInMemory(db: MemoryDatabase, countryId: string): SlotDoc[] {
  return Array.from(db.slots.values())
    .filter((s) => s.country_id === countryId)
    .sort((a, b) => a.order_key - b.order_key)
    .map(cloneRecord);
}

function listGatewaysByCountryInMemory(db: MemoryDatabase, countryId: string): GatewayDoc[] {
  return Array.from(db.gateways.values())
    .filter((gw) => gw.country_id === countryId)
    .map(cloneRecord);
}

function buildMemoryWorldSettlementMethods(
  db: MemoryDatabase,
): Pick<
  WorldRepository,
  | 'listCountries'
  | 'listDueSettlementRegions'
  | 'claimRegionSettlementLease'
  | 'listSlotsByCountry'
  | 'findRiverNetworkByCountry'
  | 'listGatewaysByCountry'
> {
  return {
    listCountries: () =>
      Promise.resolve(
        Array.from(db.countries.values())
          .sort((a, b) => a.seq - b.seq)
          .map(cloneRecord),
      ),
    listDueSettlementRegions: (nowMs, limit) =>
      Promise.resolve(listDueSettlementRegionsInMemory(db, nowMs, limit)),
    claimRegionSettlementLease: (regionId, expectedNextSettleAt, nextSettleAt) =>
      Promise.resolve(
        claimRegionSettlementLeaseInMemory(db, regionId, expectedNextSettleAt, nextSettleAt),
      ),
    listSlotsByCountry: (countryId) => Promise.resolve(listSlotsByCountryInMemory(db, countryId)),
    findRiverNetworkByCountry: (countryId) =>
      Promise.resolve(cloneMapDoc(db.riverNetworks, countryId)),
    listGatewaysByCountry: (countryId) =>
      Promise.resolve(listGatewaysByCountryInMemory(db, countryId)),
  };
}

function buildMemoryWorldMaintenanceMethods(
  db: MemoryDatabase,
): Pick<
  WorldRepository,
  | 'purgePlayerSlotsAndOffers'
  | 'deleteExpiredSlotOffers'
  | 'clearExpiredSlotHolds'
  | 'listOccupiedSlotsPaginated'
  | 'reconcileSlotState'
> {
  return {
    purgePlayerSlotsAndOffers: (playerId) => {
      purgePlayerSlotsAndOffersInMemory(db, playerId);
      return Promise.resolve();
    },
    deleteExpiredSlotOffers: (nowMs, limit) =>
      Promise.resolve(deleteExpiredSlotOffersInMemory(db, nowMs, limit)),
    clearExpiredSlotHolds: (nowMs, limit) =>
      Promise.resolve(clearExpiredSlotHoldsInMemory(db, nowMs, limit)),
    listOccupiedSlotsPaginated: (limit, afterId) =>
      Promise.resolve(listOccupiedSlotsPaginatedInMemory(db, limit, afterId)),
    reconcileSlotState: (input) => Promise.resolve(reconcileSlotStateInMemory(db, input)),
  };
}

function buildMemoryWorldOfferMethods(
  db: MemoryDatabase,
): Pick<
  WorldRepository,
  'createSlotOffer' | 'listPlayerSlotOffers' | 'updateSlotOffer' | 'findBorderPairsByIds'
> {
  return {
    createSlotOffer(offer: SlotOfferDoc) {
      const stored = cloneRecord(offer);
      db.slotOffers.set(stored.id, stored);
      return Promise.resolve(cloneRecord(stored));
    },
    listPlayerSlotOffers: (playerId) =>
      Promise.resolve(
        Array.from(db.slotOffers.values())
          .filter((o) => o.player_id === playerId)
          .map(cloneRecord),
      ),
    updateSlotOffer(offerId, patch) {
      const offer = db.slotOffers.get(offerId);
      if (offer) Object.assign(offer, patch);
      return Promise.resolve();
    },
    findBorderPairsByIds: (ids) => Promise.resolve(findBorderPairsInMemory(db, ids)),
  };
}

/** 内存版 world 仓储，运行在浏览器与单测进程内。 */
export function createMemoryWorldRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): WorldRepository {
  return {
    ...buildMemoryWorldSettlementMethods(db),
    ...buildMemoryWorldMaintenanceMethods(db),
    ...buildMemoryWorldOfferMethods(db),
    ...buildMemoryWorldSocialMethods(db),
    findCountryById: (id) => Promise.resolve(cloneMapDoc(db.countries, id)),
    findCountriesByIds: (ids) => Promise.resolve(cloneMapDocsByIds(db.countries, ids)),
    createCountryBundleIdempotent: (bundle) => Promise.resolve(insertBundle(db, bundle)),
    findRegionById: (id) => Promise.resolve(cloneMapDoc(db.regions, id)),
    findRegionsByIds: (ids) => Promise.resolve(cloneMapDocsByIds(db.regions, ids)),
    listRegionsByCountry: (countryId) => Promise.resolve(listRegionsInMemory(db, countryId)),
    listOpenRegionsByCountry: (countryId) =>
      Promise.resolve(listOpenRegionsInMemory(db, countryId)),
    findSlotById: (id) => Promise.resolve(cloneMapDoc(db.slots, id)),
    findSlotsByIds: (ids) => Promise.resolve(cloneMapDocsByIds(db.slots, ids)),
    listSlotsByRegion: (regionId) => Promise.resolve(listSlotsInMemory(db, regionId)),
    findSlotsByCountryCoords: (countryId, coords) =>
      Promise.resolve(findSlotsByCoordsInMemory(db, countryId, coords)),
    findFreeSlotsOrdered: (limit, afterOrderKey) =>
      Promise.resolve(findFreeSlotsInMemory(db, limit, afterOrderKey)),
    tryHoldSlot: (input) => Promise.resolve(holdSlotInMemory(db, input)),
    releaseSlotHold: (slotId, playerId, options) => {
      releaseHoldInMemory(db, slotId, playerId, options);
      return Promise.resolve();
    },
    saveSlotTerrainSummary: (slotId, summary) => {
      saveTerrainInMemory(db, slotId, summary);
      return Promise.resolve();
    },
    markRegionOpen: (regionId, openedAt, nextSettleAt) => {
      openRegionInMemory(db, regionId, openedAt, nextSettleAt);
      return Promise.resolve();
    },
    incrementRegionCityCount: (regionId) =>
      Promise.resolve(incrementCityCountInMemory(db, regionId)),
    decrementRegionCityCount: (regionId) =>
      Promise.resolve(decrementCityCountInMemory(db, regionId)),
    countRegionFreeSlots: (regionId) =>
      Promise.resolve(
        Array.from(db.slots.values()).filter((s) => s.region_id === regionId && s.free).length,
      ),
    findGatewayById: (gatewayId) => Promise.resolve(cloneMapDoc(db.gateways, gatewayId)),
    findGatewaysBySlotId: (slotId) => Promise.resolve(findGatewaysBySlotInMemory(db, slotId)),
  };
}
