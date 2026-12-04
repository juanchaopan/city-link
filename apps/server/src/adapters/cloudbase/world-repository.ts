import type {
  CountryDoc,
  NewCountryBundle,
  RegionDoc,
  SlotDoc,
  SlotHoldReason,
  SlotOfferDoc,
  SlotTerrainUpdate,
  WorldBorderPairView,
  WorldRepository,
} from '../../modules/world/repository/world-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type StoredDoc,
} from './db';

const SLOTS_PER_REGION = 16;

async function findById<T extends { id: string }>(
  collection: string,
  id: string,
): Promise<T | null> {
  const doc = await getDocOrNull<StoredDoc<T>>(getDatabase().collection(collection).doc(id));
  return doc ? fromStoredDoc(doc) : null;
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

async function createBundleInCloudbase(
  db: CloudbaseDatabase,
  bundle: NewCountryBundle,
): Promise<{ created: boolean; country: CountryDoc }> {
  const created = await addIgnoringDuplicate(db, 'country', toStoredDoc(bundle.country));
  if (!created) {
    const existing = await getDocOrNull<StoredDoc<CountryDoc>>(
      db.collection('country').doc(bundle.country.id),
    );
    return { created: false, country: existing ? fromStoredDoc(existing) : bundle.country };
  }

  await addIgnoringDuplicate(db, 'river_network', toStoredDoc(bundle.riverNetwork));
  for (const region of bundle.regions) {
    await addIgnoringDuplicate(db, 'region', toStoredDoc(region));
  }
  for (const slot of bundle.slots) {
    await addIgnoringDuplicate(db, 'slot', toStoredDoc(slot));
  }
  for (const gw of bundle.gateways) {
    await addIgnoringDuplicate(db, 'gateway', toStoredDoc(gw));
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
      const heldByOther =
        slot.held_by !== null &&
        slot.held_by !== input.playerId &&
        (slot.held_until ?? 0) > input.nowMs;
      if (heldByOther) return false;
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

async function incrementRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
): Promise<RegionDoc | null> {
  return db.runTransaction(async (tx) => {
    const record = await getDocOrNull<StoredDoc<RegionDoc>>(tx.collection('region').doc(regionId));
    if (!record) return null;
    const nextCount = record.city_count + 1;
    const nextState = nextCount >= SLOTS_PER_REGION ? 'full' : record.state;
    await tx
      .collection('region')
      .doc(regionId)
      .update({
        data: { city_count: nextCount, state: nextState },
      });
    return { ...fromStoredDoc(record), city_count: nextCount, state: nextState };
  });
}

async function openRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
  openedAt: number,
): Promise<void> {
  await db
    .collection('region')
    .doc(regionId)
    .update({
      data: { state: 'open', opened_at: openedAt },
    });
  await db
    .collection('slot')
    .where({ region_id: regionId, city_id: null })
    .update({ data: { free: true } });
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

async function findLatestCountryInCloudbase(): Promise<CountryDoc | null> {
  const res = await getDatabase()
    .collection('country')
    .orderBy('seq', 'desc')
    .limit(1)
    .get<StoredDoc<CountryDoc>>();
  return res.data[0] ? fromStoredDoc(res.data[0]) : null;
}

async function releaseSlotHoldInCloudbase(slotId: string, playerId: string): Promise<void> {
  await getDatabase()
    .collection('slot')
    .where({ _id: slotId, held_by: playerId })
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

/** 微信云数据库版 world 仓储：大查询统一显式 limit(1000)，留位与地区计数使用 doc() 事务。 */
export function createCloudbaseWorldRepository(): WorldRepository {
  return {
    findCountryById: (id) => findById<CountryDoc>('country', id),
    findLatestCountry: findLatestCountryInCloudbase,
    createCountryBundleIdempotent: (bundle) => createBundleInCloudbase(getDatabase(), bundle),
    findRegionById: (id) => findById<RegionDoc>('region', id),
    listRegionsByCountry: async (countryId) =>
      (await listWhere<RegionDoc>('region', { country_id: countryId })).sort(
        (a, b) => a.seq - b.seq,
      ),
    findSlotById: (id) => findById<SlotDoc>('slot', id),
    listSlotsByRegion: async (regionId) =>
      (await listWhere<SlotDoc>('slot', { region_id: regionId })).sort((a, b) => a.seq - b.seq),
    findSlotsByCountryCoords: (countryId, coords) =>
      querySlotsByCoords(getDatabase(), countryId, coords),
    findFreeSlotsOrdered: (limit, afterOrderKey) =>
      queryFreeSlotsOrdered(getDatabase(), limit, afterOrderKey),
    tryHoldSlot: (input) => tryHoldSlotInCloudbase(getDatabase(), input),
    releaseSlotHold: releaseSlotHoldInCloudbase,
    saveSlotTerrainSummary: saveSlotSummaryInCloudbase,
    markRegionOpen: (regionId, openedAt) =>
      openRegionInCloudbase(getDatabase(), regionId, openedAt),
    incrementRegionCityCount: (regionId) => incrementRegionInCloudbase(getDatabase(), regionId),
    countRegionFreeSlots: async (regionId) =>
      (await listWhere<SlotDoc>('slot', { region_id: regionId, free: true })).length,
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
    async findBorderPairsByIds(ids) {
      const loaded = await Promise.all(
        ids.map((id) => findById<WorldBorderPairView>('border_pair', id)),
      );
      return loaded.filter((doc): doc is WorldBorderPairView => doc !== null);
    },
  };
}
