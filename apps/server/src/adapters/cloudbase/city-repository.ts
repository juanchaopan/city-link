import type {
  CityDoc,
  CityRepository,
  CitySnapshotDoc,
  CreateCityTxInput,
  CreateCityTxResult,
  CreditDoc,
  MailDoc,
} from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import type { SlotDoc, WorldBorderPairView } from '../../modules/world/repository/world-repository';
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

function isSlotUnavailable(
  slot: StoredDoc<SlotDoc> | null,
  playerId: string,
  nowMs: number,
): boolean {
  if (!slot?.free) return true;
  return slot.held_by !== null && slot.held_by !== playerId && (slot.held_until ?? 0) > nowMs;
}

async function writeNewCityDocuments(
  tx: Parameters<Parameters<CloudbaseDatabase['runTransaction']>[0]>[0],
  input: CreateCityTxInput,
  prevCityCount: number,
): Promise<void> {
  await tx
    .collection('slot')
    .doc(input.slotId)
    .update({
      data: {
        free: false,
        city_id: input.city.id,
        held_by: null,
        held_until: null,
        held_for: null,
      },
    });

  const playerUpdate: Record<string, unknown> = {
    city_id: input.city.id,
    city_count: prevCityCount + 1,
  };
  if (input.syncPlayerNickname) {
    playerUpdate.nickname = input.syncPlayerNickname.nickname;
    playerUpdate.name_status = input.syncPlayerNickname.nameStatus;
  }
  await tx.collection('player').doc(input.playerId).update({ data: playerUpdate });

  await tx.collection('city').add({ data: toStoredDoc(input.city) });
  await tx.collection('city_summary').add({ data: toStoredDoc(input.citySummary) });
  await tx.collection('city_inbox').add({ data: toStoredDoc(input.cityInbox) });
  await tx.collection('credit_counter').add({ data: toStoredDoc(input.creditCounter) });
  await tx.collection('credit').add({ data: toStoredDoc(input.openingCredit) });
}

async function runCreateCityTxInCloudbase(
  db: CloudbaseDatabase,
  input: CreateCityTxInput,
): Promise<CreateCityTxResult> {
  try {
    return await db.runTransaction(async (tx) => {
      const player = await getDocOrNull<StoredDoc<PlayerDoc>>(
        tx.collection('player').doc(input.playerId),
      );
      if (!player) throw new Error(`玩家档案 ${input.playerId} 不存在`);
      if (player.city_id !== null) {
        return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' } as const;
      }

      const slot = await getDocOrNull<StoredDoc<SlotDoc>>(tx.collection('slot').doc(input.slotId));
      if (isSlotUnavailable(slot, input.playerId, input.nowMs)) {
        return { ok: false, reason: 'SLOT_TAKEN' } as const;
      }

      await writeNewCityDocuments(tx, input, player.city_count);
      return { ok: true } as const;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) {
      const latestPlayer = await getDocOrNull<StoredDoc<PlayerDoc>>(
        db.collection('player').doc(input.playerId),
      );
      return latestPlayer && latestPlayer.city_id !== null
        ? { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' }
        : { ok: false, reason: 'SLOT_TAKEN' };
    }
    throw error;
  }
}

async function backfillBorderInCloudbase(
  db: CloudbaseDatabase,
  pairId: string,
  slotId: string,
  cityId: string,
): Promise<boolean> {
  const pair = await getDocOrNull<StoredDoc<WorldBorderPairView>>(
    db.collection('border_pair').doc(pairId),
  );
  if (!pair) return false;
  if (pair.slot_a === slotId) {
    await db
      .collection('border_pair')
      .doc(pairId)
      .update({ data: { city_a: cityId } });
    return true;
  }
  if (pair.slot_b === slotId) {
    await db
      .collection('border_pair')
      .doc(pairId)
      .update({ data: { city_b: cityId } });
    return true;
  }
  return false;
}

async function deliverMailInCloudbase(
  db: CloudbaseDatabase,
  mail: MailDoc,
  neighborCityId: string,
): Promise<boolean> {
  try {
    return await db.runTransaction(async (tx) => {
      const existing = await getDocOrNull<StoredDoc<MailDoc>>(tx.collection('mail').doc(mail.id));
      if (existing) return false;
      await tx.collection('mail').add({ data: toStoredDoc(mail) });
      await tx
        .collection('city_inbox')
        .doc(neighborCityId)
        .update({
          data: { mail_version: db.command.inc(1) },
        });
      return true;
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return false;
    throw error;
  }
}

/** 微信云数据库版 city 仓储：7 文档开新城事务与幂等入住任务全部使用 doc() 事务。 */
export function createCloudbaseCityRepository(): CityRepository {
  return {
    createCityTransaction: (input) => runCreateCityTxInCloudbase(getDatabase(), input),

    async findCityById(cityId) {
      const doc = await getDocOrNull<StoredDoc<CityDoc>>(
        getDatabase().collection('city').doc(cityId),
      );
      return doc ? fromStoredDoc(doc) : null;
    },

    async findCitiesByIds(cityIds) {
      if (cityIds.length === 0) return [];
      const db = getDatabase();
      const loaded = await Promise.all(
        cityIds.map((id) => getDocOrNull<StoredDoc<CityDoc>>(db.collection('city').doc(id))),
      );
      return loaded.filter((doc): doc is StoredDoc<CityDoc> => doc !== null).map(fromStoredDoc);
    },

    async listCitiesByPlayer(playerId) {
      const res = await getDatabase()
        .collection('city')
        .where({ player_id: playerId })
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<CityDoc>>();
      return res.data.map(fromStoredDoc);
    },

    async updateCitySession(cityId, sessionId, sessionAt) {
      await getDatabase()
        .collection('city')
        .doc(cityId)
        .update({ data: { session_id: sessionId, session_at: sessionAt } });
    },

    async updateCitySessionAt(cityId, sessionAt) {
      await getDatabase()
        .collection('city')
        .doc(cityId)
        .update({ data: { session_at: sessionAt } });
    },

    async listPendingCredits(cityId, afterSeq) {
      const db = getDatabase();
      const res = await db
        .collection('credit')
        .where({ city_id: cityId, seq: db.command.gt(afterSeq) })
        .orderBy('seq', 'asc')
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<CreditDoc>>();
      return res.data.map(fromStoredDoc);
    },

    backfillBorderPairCity: (pairId, slotId, cityId) =>
      backfillBorderInCloudbase(getDatabase(), pairId, slotId, cityId),

    deliverMoveInMailIdempotent: (mail, neighborCityId) =>
      deliverMailInCloudbase(getDatabase(), mail, neighborCityId),

    async upsertCitySnapshot(snapshot: CitySnapshotDoc) {
      const { id, ...rest } = snapshot;
      await getDatabase().collection('city_snapshot').doc(id).set({ data: rest });
    },
  };
}
