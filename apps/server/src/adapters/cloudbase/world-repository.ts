import { SLOTS_PER_REGION } from '@city-link/terrain/codec';
import type {
  CountryDoc,
  GatewayDoc,
  NewCountryBundle,
  RegionDoc,
  RiverNetworkDoc,
  SlotDoc,
  SlotHoldReason,
  SlotOfferDoc,
  SlotTerrainUpdate,
  WorldBorderPairView,
  WorldRepository,
} from '../../modules/world/repository/world-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  findDocsByIds,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
  type StoredDoc,
} from './db';
import { buildCloudbaseWorldSocialMethods } from './world-social-repository';

const BUNDLE_WRITE_BATCH_SIZE = 16;
const MAX_TX_CONFLICT_RETRIES = 3;
const MAX_ID_QUERY_BATCH = 100;

async function findById<T extends { id: string }>(
  collection: string,
  id: string,
): Promise<T | null> {
  const doc = await getDocOrNull<StoredDoc<T>>(getDatabase().collection(collection).doc(id));
  return doc ? fromStoredDoc(doc) : null;
}

function findByIds<T extends { id: string }>(
  collection: string,
  ids: readonly string[],
): Promise<T[]> {
  return findDocsByIds<T>(getDatabase(), collection, ids);
}

async function listWhere<T extends { id: string }>(
  collection: string,
  where: Record<string, unknown>,
): Promise<T[]> {
  const res = await getDatabase()
    .collection(collection)
    .where(where)
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<T>>();
  return res.data.map(fromStoredDoc);
}

async function addIgnoringDuplicate(
  db: CloudbaseDatabase,
  collection: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  try {
    await db.collection(collection).add({ data });
    return true;
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

async function addBatchIgnoringDuplicate(
  db: CloudbaseDatabase,
  collection: string,
  docs: readonly { id: string }[],
): Promise<void> {
  for (let i = 0; i < docs.length; i += BUNDLE_WRITE_BATCH_SIZE) {
    const chunk = docs.slice(i, i + BUNDLE_WRITE_BATCH_SIZE);
    await Promise.all(chunk.map((doc) => addIgnoringDuplicate(db, collection, toStoredDoc(doc))));
  }
}

async function createBundleInCloudbase(
  db: CloudbaseDatabase,
  bundle: NewCountryBundle,
): Promise<{ created: boolean; country: CountryDoc }> {
  const existing = await getDocOrNull<StoredDoc<CountryDoc>>(
    db.collection('country').doc(bundle.country.id),
  );
  if (existing) {
    return { created: false, country: fromStoredDoc(existing) };
  }

  await addIgnoringDuplicate(db, 'river_network', toStoredDoc(bundle.riverNetwork));
  await addBatchIgnoringDuplicate(db, 'region', bundle.regions);
  await addBatchIgnoringDuplicate(db, 'slot', bundle.slots);
  await addBatchIgnoringDuplicate(db, 'gateway', bundle.gateways);

  const created = await addIgnoringDuplicate(db, 'country', toStoredDoc(bundle.country));
  if (!created) {
    const raced = await getDocOrNull<StoredDoc<CountryDoc>>(
      db.collection('country').doc(bundle.country.id),
    );
    return { created: false, country: raced ? fromStoredDoc(raced) : bundle.country };
  }
  return { created: true, country: bundle.country };
}

async function tryHoldSlotInCloudbase(
  db: CloudbaseDatabase,
  input: {
    slotId: string;
    playerId: string;
    heldUntil: number;
    heldFor: SlotHoldReason;
    nowMs: number;
  },
): Promise<boolean> {
  try {
    return await db.runTransaction(async (tx) => {
      const slot = await getDocOrNull<StoredDoc<SlotDoc>>(tx.collection('slot').doc(input.slotId));
      if (!slot?.free) return false;
      const holdExpired = slot.held_by === null || (slot.held_until ?? 0) <= input.nowMs;
      const canOverwriteOwnNonInvite =
        slot.held_by === input.playerId && slot.held_for !== 'invite';
      if (!holdExpired && !canOverwriteOwnNonInvite) return false;
      await tx
        .collection('slot')
        .doc(input.slotId)
        .update({
          data: { held_by: input.playerId, held_until: input.heldUntil, held_for: input.heldFor },
        });
      return true;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

async function runAdjustRegionCityCountTx(
  db: CloudbaseDatabase,
  regionId: string,
  delta: 1 | -1,
): Promise<RegionDoc | null> {
  return db.runTransaction(async (tx) => {
    const record = await getDocOrNull<StoredDoc<RegionDoc>>(tx.collection('region').doc(regionId));
    if (!record) return null;
    const nextCount = Math.max(0, record.city_count + delta);
    let nextState = record.state;
    if (delta > 0 && nextCount >= SLOTS_PER_REGION) {
      nextState = 'full';
    } else if (delta < 0 && record.state === 'full' && nextCount < SLOTS_PER_REGION) {
      nextState = 'open';
    }
    await tx
      .collection('region')
      .doc(regionId)
      .update({
        data: { city_count: nextCount, state: nextState },
      });
    return { ...fromStoredDoc(record), city_count: nextCount, state: nextState };
  });
}

async function adjustRegionCityCountInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
  delta: 1 | -1,
): Promise<RegionDoc | null> {
  for (let attempt = 0; attempt < MAX_TX_CONFLICT_RETRIES; attempt += 1) {
    try {
      return await runAdjustRegionCityCountTx(db, regionId, delta);
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_TX_CONFLICT_RETRIES) {
        throw error;
      }
    }
  }
  return null;
}

async function findGatewaysBySlotInCloudbase(
  db: CloudbaseDatabase,
  slotId: string,
): Promise<GatewayDoc[]> {
  const [aRes, bRes] = await Promise.all([
    db
      .collection('gateway')
      .where({ slot_a: slotId })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<GatewayDoc>>(),
    db
      .collection('gateway')
      .where({ slot_b: slotId })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<GatewayDoc>>(),
  ]);
  const map = new Map<string, GatewayDoc>();
  for (const doc of [...aRes.data, ...bRes.data]) {
    map.set(doc._id, fromStoredDoc(doc));
  }
  return Array.from(map.values());
}

async function openRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
  openedAt: number,
  nextSettleAt?: number,
): Promise<void> {
  await db
    .collection('slot')
    .where({ region_id: regionId, city_id: null })
    .update({ data: { free: true } });
  const patch: Record<string, unknown> = { state: 'open', opened_at: openedAt };
  if (nextSettleAt !== undefined) {
    patch.next_settle_at = nextSettleAt;
  }
  await db.collection('region').doc(regionId).update({ data: patch });
}

async function listCountriesInCloudbase(db: CloudbaseDatabase): Promise<CountryDoc[]> {
  const res = await db
    .collection('country')
    .where({})
    .orderBy('seq', 'asc')
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CountryDoc>>();
  return res.data.map(fromStoredDoc).sort((a, b) => a.seq - b.seq);
}

async function listDueSettlementRegionsInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<RegionDoc[]> {
  const _ = db.command;
  const res = await db
    .collection('region')
    .where({ state: _.in(['open', 'full']), next_settle_at: _.lte(nowMs) })
    .orderBy('next_settle_at', 'asc')
    .limit(limit)
    .get<StoredDoc<RegionDoc>>();
  return res.data
    .map(fromStoredDoc)
    .sort((a, b) => a.next_settle_at - b.next_settle_at || a.id.localeCompare(b.id))
    .slice(0, limit);
}

async function claimRegionSettlementLeaseInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
  expectedNextSettleAt: number,
  nextSettleAt: number,
): Promise<boolean> {
  const _ = db.command;
  const res = await db
    .collection('region')
    .where({
      _id: regionId,
      state: _.in(['open', 'full']),
      next_settle_at: expectedNextSettleAt,
    })
    .update({ data: { next_settle_at: nextSettleAt } });
  return (res.stats?.updated ?? 0) > 0;
}

async function querySlotsByCoords(
  db: CloudbaseDatabase,
  countryId: string,
  coords: readonly { gx: number; gy: number }[],
): Promise<SlotDoc[]> {
  if (coords.length === 0) return [];
  const _ = db.command;
  const gxs = Array.from(new Set(coords.map((c) => c.gx)));
  const gys = Array.from(new Set(coords.map((c) => c.gy)));
  const coordKeys = new Set(coords.map((c) => `${String(c.gx)},${String(c.gy)}`));
  const res = await db
    .collection('slot')
    .where({ country_id: countryId, gx: _.in(gxs), gy: _.in(gys) })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<SlotDoc>>();
  return res.data
    .map(fromStoredDoc)
    .filter((slot) => coordKeys.has(`${String(slot.gx)},${String(slot.gy)}`));
}

async function queryFreeSlotsOrdered(
  db: CloudbaseDatabase,
  limit: number,
  afterOrderKey?: number,
): Promise<SlotDoc[]> {
  const where: Record<string, unknown> = { free: true };
  if (afterOrderKey !== undefined) where.order_key = db.command.gt(afterOrderKey);
  const res = await db
    .collection('slot')
    .where(where)
    .orderBy('order_key', 'asc')
    .limit(limit)
    .get<StoredDoc<SlotDoc>>();
  return res.data.map(fromStoredDoc);
}

async function releaseSlotHoldInCloudbase(
  slotId: string,
  playerId: string,
  options?: { excludeHeldFor?: SlotHoldReason },
): Promise<void> {
  const db = getDatabase();
  const where: Record<string, unknown> = { _id: slotId, held_by: playerId };
  if (options?.excludeHeldFor) {
    where.held_for = db.command.neq(options.excludeHeldFor);
  }
  await db
    .collection('slot')
    .where(where)
    .update({ data: { held_by: null, held_until: null, held_for: null } });
}

async function saveSlotSummaryInCloudbase(
  slotId: string,
  summary: SlotTerrainUpdate,
): Promise<void> {
  await getDatabase()
    .collection('slot')
    .doc(slotId)
    .update({ data: { terrain_ready: true, ...summary } });
}

async function purgePlayerSlotsAndOffersInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<void> {
  await Promise.all([
    db
      .collection('slot')
      .where({ held_by: playerId })
      .update({ data: { held_by: null, held_until: null, held_for: null } }),
    db.collection('slot_offer').where({ player_id: playerId }).remove(),
  ]);
}

async function deleteExpiredSlotOffersInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<{ deleted: number; hasMore: boolean }> {
  const maxBatch = Math.max(1, Math.min(MAX_ID_QUERY_BATCH, Math.trunc(limit)));
  const found = await db
    .collection('slot_offer')
    .where({ expires_at: db.command.lte(nowMs) })
    .field({ _id: true })
    .limit(maxBatch)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) return { deleted: 0, hasMore: false };
  const removed = await db
    .collection('slot_offer')
    .where({ _id: db.command.in(ids) })
    .remove();
  return { deleted: removed.stats?.removed ?? ids.length, hasMore: ids.length >= maxBatch };
}

async function clearExpiredSlotHoldsInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<{ cleared: number; hasMore: boolean }> {
  const _ = db.command;
  const maxBatch = Math.max(1, Math.min(MAX_ID_QUERY_BATCH, Math.trunc(limit)));
  const found = await db
    .collection('slot')
    .where({ held_until: _.and([_.neq(null), _.lte(nowMs)]) })
    .field({ _id: true })
    .limit(maxBatch)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) return { cleared: 0, hasMore: false };
  const updated = await db
    .collection('slot')
    .where({ _id: _.in(ids), held_until: _.lte(nowMs) })
    .update({ data: { held_by: null, held_until: null, held_for: null } });
  return { cleared: updated.stats?.updated ?? ids.length, hasMore: ids.length >= maxBatch };
}

async function listOccupiedSlotsPaginatedInCloudbase(
  db: CloudbaseDatabase,
  limit: number,
  afterId?: string,
): Promise<SlotDoc[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  const where: Record<string, unknown> = { city_id: _.neq(null) };
  if (afterId !== undefined) where._id = _.gt(afterId);
  const res = await db
    .collection('slot')
    .where(where)
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<StoredDoc<SlotDoc>>();
  return res.data.map(fromStoredDoc);
}

async function reconcileSlotStateInCloudbase(
  db: CloudbaseDatabase,
  input: { slotId: string; expectedCityId: string; release: boolean },
): Promise<{ released: boolean }> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const slot = await getDocOrNull<StoredDoc<SlotDoc>>(tx.collection('slot').doc(input.slotId));
      if (slot?.city_id !== input.expectedCityId) return { released: false };
      if (!input.release) {
        if (slot.free) {
          await tx
            .collection('slot')
            .doc(input.slotId)
            .update({ data: { free: false } });
        }
        return { released: false };
      }
      await tx
        .collection('slot')
        .doc(input.slotId)
        .update({
          data: {
            city_id: null,
            free: true,
            held_by: null,
            held_until: null,
            held_for: null,
          },
        });
      const region = await getDocOrNull<StoredDoc<RegionDoc>>(
        tx.collection('region').doc(slot.region_id),
      );
      if (region) {
        const nextCount = Math.max(0, region.city_count - 1);
        const nextState =
          region.state === 'full' && nextCount < SLOTS_PER_REGION ? 'open' : region.state;
        await tx
          .collection('region')
          .doc(slot.region_id)
          .update({ data: { city_count: nextCount, state: nextState } });
      }
      return { released: true };
    }),
  );
}

function buildCloudbaseWorldSettlementMethods(): Pick<
  WorldRepository,
  | 'listCountries'
  | 'listDueSettlementRegions'
  | 'claimRegionSettlementLease'
  | 'listSlotsByCountry'
  | 'findRiverNetworkByCountry'
  | 'listGatewaysByCountry'
> {
  return {
    listCountries: () => listCountriesInCloudbase(getDatabase()),
    listDueSettlementRegions: (nowMs, limit) =>
      listDueSettlementRegionsInCloudbase(getDatabase(), nowMs, limit),
    claimRegionSettlementLease: (regionId, expectedNextSettleAt, nextSettleAt) =>
      claimRegionSettlementLeaseInCloudbase(
        getDatabase(),
        regionId,
        expectedNextSettleAt,
        nextSettleAt,
      ),
    listSlotsByCountry: async (countryId) =>
      (await listWhere<SlotDoc>('slot', { country_id: countryId })).sort(
        (a, b) => a.order_key - b.order_key,
      ),
    findRiverNetworkByCountry: (countryId) => findById<RiverNetworkDoc>('river_network', countryId),
    listGatewaysByCountry: (countryId) =>
      listWhere<GatewayDoc>('gateway', { country_id: countryId }),
  };
}

function buildCloudbaseWorldMaintenanceMethods(): Pick<
  WorldRepository,
  | 'purgePlayerSlotsAndOffers'
  | 'deleteExpiredSlotOffers'
  | 'clearExpiredSlotHolds'
  | 'listOccupiedSlotsPaginated'
  | 'reconcileSlotState'
> {
  return {
    purgePlayerSlotsAndOffers: (playerId) =>
      purgePlayerSlotsAndOffersInCloudbase(getDatabase(), playerId),
    deleteExpiredSlotOffers: (nowMs, limit) =>
      deleteExpiredSlotOffersInCloudbase(getDatabase(), nowMs, limit),
    clearExpiredSlotHolds: (nowMs, limit) =>
      clearExpiredSlotHoldsInCloudbase(getDatabase(), nowMs, limit),
    listOccupiedSlotsPaginated: (limit, afterId) =>
      listOccupiedSlotsPaginatedInCloudbase(getDatabase(), limit, afterId),
    reconcileSlotState: (input) => reconcileSlotStateInCloudbase(getDatabase(), input),
  };
}

/** 微信云数据库版 world 仓储：大查询统一显式 limit(1000)，留位与地区计数使用 doc() 事务。 */
export function createCloudbaseWorldRepository(): WorldRepository {
  return {
    ...buildCloudbaseWorldSettlementMethods(),
    ...buildCloudbaseWorldMaintenanceMethods(),
    ...buildCloudbaseWorldSocialMethods(),
    findCountryById: (id) => findById<CountryDoc>('country', id),
    findCountriesByIds: (ids) => findByIds<CountryDoc>('country', ids),
    createCountryBundleIdempotent: (bundle) => createBundleInCloudbase(getDatabase(), bundle),
    findRegionById: (id) => findById<RegionDoc>('region', id),
    findRegionsByIds: (ids) => findByIds<RegionDoc>('region', ids),
    listRegionsByCountry: async (countryId) =>
      (await listWhere<RegionDoc>('region', { country_id: countryId })).sort(
        (a, b) => a.seq - b.seq,
      ),
    listOpenRegionsByCountry: async (countryId) => {
      const db = getDatabase();
      const res = await db
        .collection('region')
        .where({ country_id: countryId, state: db.command.in(['open', 'full']) })
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<RegionDoc>>();
      return res.data.map(fromStoredDoc).sort((a, b) => a.seq - b.seq);
    },
    findSlotById: (id) => findById<SlotDoc>('slot', id),
    findSlotsByIds: (ids) => findByIds<SlotDoc>('slot', ids),
    listSlotsByRegion: async (regionId) =>
      (await listWhere<SlotDoc>('slot', { region_id: regionId })).sort((a, b) => a.seq - b.seq),
    findSlotsByCountryCoords: (countryId, coords) =>
      querySlotsByCoords(getDatabase(), countryId, coords),
    findFreeSlotsOrdered: (limit, afterOrderKey) =>
      queryFreeSlotsOrdered(getDatabase(), limit, afterOrderKey),
    tryHoldSlot: (input) => tryHoldSlotInCloudbase(getDatabase(), input),
    releaseSlotHold: releaseSlotHoldInCloudbase,
    saveSlotTerrainSummary: saveSlotSummaryInCloudbase,
    markRegionOpen: (regionId, openedAt, nextSettleAt) =>
      openRegionInCloudbase(getDatabase(), regionId, openedAt, nextSettleAt),
    incrementRegionCityCount: (regionId) =>
      adjustRegionCityCountInCloudbase(getDatabase(), regionId, 1),
    decrementRegionCityCount: (regionId) =>
      adjustRegionCityCountInCloudbase(getDatabase(), regionId, -1),
    countRegionFreeSlots: async (regionId) =>
      (await listWhere<SlotDoc>('slot', { region_id: regionId, free: true })).length,
    findGatewayById: (gatewayId) => findById<GatewayDoc>('gateway', gatewayId),
    findGatewaysBySlotId: (slotId) => findGatewaysBySlotInCloudbase(getDatabase(), slotId),
    async createSlotOffer(offer: SlotOfferDoc) {
      await getDatabase()
        .collection('slot_offer')
        .add({ data: toStoredDoc(offer) });
      return offer;
    },
    listPlayerSlotOffers: (playerId) =>
      listWhere<SlotOfferDoc>('slot_offer', { player_id: playerId }),
    async updateSlotOffer(offerId, patch) {
      await getDatabase().collection('slot_offer').doc(offerId).update({ data: patch });
    },
    findBorderPairsByIds: (ids) => findByIds<WorldBorderPairView>('border_pair', ids),
  };
}
