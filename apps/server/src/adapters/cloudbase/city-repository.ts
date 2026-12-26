import {
  createEmptyXpLevelAt,
  VERIFIED_DATA_VERSION,
  XP_LEVEL_MILESTONE_COUNT,
} from '@city-link/sim';
import type {
  BorderPairDoc,
  CityDoc,
  CityInboxDoc,
  CityRepository,
  CitySnapshotDoc,
  CreateCityTxInput,
  CreateCityTxResult,
  MailDoc,
  UpgradeCityLevelInput,
} from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import { AppError } from '../../modules/shared';
import type { SlotDoc, WorldBorderPairView } from '../../modules/world/repository/world-repository';
import {
  applyBorderPairMutationInCloudbase,
  beginCityEndInCloudbase,
  cancelBorderConstructionInCloudbase,
  listBorderPairsByCityInCloudbase,
  markPostCommitDoneInCloudbase,
  recordSyncAuditInCloudbase,
  stampCityInCloudbase,
  upsertCitySnapshotIfNewerInCloudbase,
  upsertCitySummaryInCloudbase,
} from './city-sync-tx';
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

const MAX_TX_CONFLICT_RETRIES = 3;

const DEFAULT_TAX_RATES = {
  residential: 'normal',
  commercial: 'normal',
  industrial: 'normal',
  agricultural: 'normal',
} as const;

const DEFAULT_BUDGETS = {
  police: 'normal',
  fire: 'normal',
  hospital: 'normal',
  school: 'normal',
} as const;

const ZERO_TAX = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 } as const;

const DEFAULT_CITY_FIELDS = {
  end_seen_at: null,
  last_batch_id: null,
  last_batch_result: null,
  verified_file: null,
  verified_version: VERIFIED_DATA_VERSION,
  save_file: null,
  save_seq: 0,
  saved_at: null,
  save_hash: null,
  save_money: null,
  save_credits_applied: null,
  tax_by_class: DEFAULT_TAX_RATES,
  budget_by_service: DEFAULT_BUDGETS,
  verified_tax_by_class: ZERO_TAX,
  verified_hours_milli: 0,
  running_port: null,
  bankrupt_since: null,
  bankrupt_deadline: null,
  bankrupt_online_left: null,
};

function toCityDoc(record: StoredDoc<CityDoc>): CityDoc {
  const doc = fromStoredDoc(record);
  const definedEntries = Object.fromEntries(
    Object.entries(doc).filter(([, value]) => value !== undefined),
  );
  const rawMilestones = doc.xp_level_at;
  const xpLevelAt =
    Array.isArray(rawMilestones) && rawMilestones.length === XP_LEVEL_MILESTONE_COUNT
      ? [...rawMilestones]
      : createEmptyXpLevelAt();
  return {
    ...DEFAULT_CITY_FIELDS,
    tax_by_class: { ...DEFAULT_TAX_RATES },
    budget_by_service: { ...DEFAULT_BUDGETS },
    verified_tax_by_class: { ...ZERO_TAX },
    ...definedEntries,
    xp_level_at: xpLevelAt,
  } as CityDoc;
}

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

async function executeSingleCreateCityTx(
  db: CloudbaseDatabase,
  input: CreateCityTxInput,
): Promise<CreateCityTxResult> {
  return db.runTransaction(async (tx) => {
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
}

async function classifyCreateCityConflict(
  db: CloudbaseDatabase,
  input: CreateCityTxInput,
): Promise<CreateCityTxResult> {
  const [latestPlayer, latestSlot] = await Promise.all([
    getDocOrNull<StoredDoc<PlayerDoc>>(db.collection('player').doc(input.playerId)),
    getDocOrNull<StoredDoc<SlotDoc>>(db.collection('slot').doc(input.slotId)),
  ]);
  if (latestPlayer && latestPlayer.city_id !== null) {
    return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' };
  }
  if (isSlotUnavailable(latestSlot, input.playerId, input.nowMs)) {
    return { ok: false, reason: 'SLOT_TAKEN' };
  }
  throw new AppError('SYNC_CONFLICT', '建城并发冲突，请重试');
}

async function runCreateCityTxInCloudbase(
  db: CloudbaseDatabase,
  input: CreateCityTxInput,
): Promise<CreateCityTxResult> {
  for (let attempt = 0; attempt < MAX_TX_CONFLICT_RETRIES; attempt += 1) {
    try {
      return await executeSingleCreateCityTx(db, input);
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error)) throw error;
      if (attempt + 1 >= MAX_TX_CONFLICT_RETRIES) {
        return classifyCreateCityConflict(db, input);
      }
    }
  }
  return classifyCreateCityConflict(db, input);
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
  for (let attempt = 0; attempt < MAX_TX_CONFLICT_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const existing = await getDocOrNull<StoredDoc<MailDoc>>(tx.collection('mail').doc(mail.id));
        if (existing) return false;
        await tx.collection('mail').add({ data: toStoredDoc(mail) });
        await tx
          .collection('city_inbox')
          .doc(neighborCityId)
          .update({ data: { mail_version: db.command.inc(1) } });
        return true;
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error)) throw error;
      const existing = await getDocOrNull<StoredDoc<MailDoc>>(db.collection('mail').doc(mail.id));
      if (existing) return false;
      if (attempt + 1 >= MAX_TX_CONFLICT_RETRIES) throw error;
    }
  }
  return false;
}

async function findCitiesByIdsInCloudbase(
  db: CloudbaseDatabase,
  cityIds: readonly string[],
): Promise<CityDoc[]> {
  if (cityIds.length === 0) return [];
  const res = await db
    .collection('city')
    .where({ _id: db.command.in(cityIds) })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CityDoc>>();
  return res.data.map(toCityDoc);
}

async function updateCitySessionIfActiveInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  sessionId: string,
  sessionAt: number,
): Promise<CityDoc | null> {
  for (let attempt = 0; attempt < MAX_TX_CONFLICT_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const stored = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
        if (stored?.status !== 'active') return null;
        await tx
          .collection('city')
          .doc(cityId)
          .update({ data: { session_id: sessionId, session_at: sessionAt } });
        return toCityDoc({ ...stored, session_id: sessionId, session_at: sessionAt });
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_TX_CONFLICT_RETRIES) {
        throw error;
      }
    }
  }
  return null;
}

async function findCityDocInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<CityDoc | null> {
  const doc = await getDocOrNull<StoredDoc<CityDoc>>(db.collection('city').doc(cityId));
  return doc ? toCityDoc(doc) : null;
}

async function listCitiesByPlayerInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<CityDoc[]> {
  const res = await db
    .collection('city')
    .where({ player_id: playerId })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CityDoc>>();
  return res.data.map(toCityDoc);
}

async function getSingleDocFromCloudbase<T extends { id: string }>(
  collection: string,
  id: string,
): Promise<T | null> {
  const doc = await getDocOrNull<StoredDoc<T>>(getDatabase().collection(collection).doc(id));
  return doc ? fromStoredDoc(doc) : null;
}

async function updateCityDocFields(cityId: string, data: Record<string, unknown>): Promise<void> {
  await getDatabase().collection('city').doc(cityId).update({ data });
}

async function markHistoryEndSeenInCloudbase(playerId: string, seenAt: number): Promise<void> {
  await getDatabase()
    .collection('city')
    .where({ player_id: playerId, status: 'history', end_seen_at: null })
    .update({ data: { end_seen_at: seenAt } });
}

async function findCitySnapshotsByIdsInCloudbase(
  db: CloudbaseDatabase,
  cityIds: readonly string[],
): Promise<readonly CitySnapshotDoc[]> {
  if (cityIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(cityIds));
  const res = await db
    .collection('city_snapshot')
    .where({ _id: db.command.in(uniqueIds) })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CitySnapshotDoc>>();
  return res.data.map(fromStoredDoc);
}

async function upgradeCityLevelInCloudbase(
  db: CloudbaseDatabase,
  input: UpgradeCityLevelInput,
): Promise<CityDoc | null> {
  try {
    return await db.runTransaction(async (tx) => {
      const stored = await getDocOrNull<StoredDoc<CityDoc>>(
        tx.collection('city').doc(input.cityId),
      );
      if (
        stored?.status !== 'active' ||
        stored.session_id !== input.expectedSessionId ||
        stored.level !== input.expectedLevel
      ) {
        return null;
      }
      await tx
        .collection('city')
        .doc(input.cityId)
        .update({
          data: {
            level: input.nextLevel,
            xp: input.nextXp,
            xp_level_at: [...input.xpLevelAt],
          },
        });
      return toCityDoc({
        ...stored,
        level: input.nextLevel,
        xp: input.nextXp,
        xp_level_at: [...input.xpLevelAt],
      });
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return null;
    throw error;
  }
}

async function incrementCityMailVersionInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<number> {
  for (let attempt = 0; attempt < MAX_TX_CONFLICT_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const inbox = await getDocOrNull<StoredDoc<CityInboxDoc>>(
          tx.collection('city_inbox').doc(cityId),
        );
        if (!inbox) return 0;
        const nextVersion = inbox.mail_version + 1;
        await tx
          .collection('city_inbox')
          .doc(cityId)
          .update({ data: { mail_version: nextVersion } });
        return nextVersion;
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_TX_CONFLICT_RETRIES) {
        throw error;
      }
    }
  }
  return 0;
}

/** 微信云数据库版 city 仓储：开新城、盖章同步、升级条件更新、边界接口与城市结束全部使用 doc() 事务。 */
export function createCloudbaseCityRepository(): CityRepository {
  return {
    createCityTransaction: (input) => runCreateCityTxInCloudbase(getDatabase(), input),
    findCityById: (cityId) => findCityDocInCloudbase(getDatabase(), cityId),
    findCitiesByIds: (cityIds) => findCitiesByIdsInCloudbase(getDatabase(), cityIds),
    listCitiesByPlayer: (playerId) => listCitiesByPlayerInCloudbase(getDatabase(), playerId),
    updateCitySessionIfActive: (cityId, sessionId, sessionAt) =>
      updateCitySessionIfActiveInCloudbase(getDatabase(), cityId, sessionId, sessionAt),
    updateCitySessionAt: (cityId, sessionAt) =>
      updateCityDocFields(cityId, { session_at: sessionAt }),
    markHistoryCitiesEndSeen: markHistoryEndSeenInCloudbase,
    findCityInbox: (cityId) => getSingleDocFromCloudbase<CityInboxDoc>('city_inbox', cityId),
    findBorderPairById: (pairId) => getSingleDocFromCloudbase<BorderPairDoc>('border_pair', pairId),
    listBorderPairsByCity: (cityId) => listBorderPairsByCityInCloudbase(getDatabase(), cityId),
    backfillBorderPairCity: (pairId, slotId, cityId) =>
      backfillBorderInCloudbase(getDatabase(), pairId, slotId, cityId),
    deliverMoveInMailIdempotent: (mail, neighborCityId) =>
      deliverMailInCloudbase(getDatabase(), mail, neighborCityId),
    upsertCitySnapshotIfNewer: (snapshot, expectedSyncSeq) =>
      upsertCitySnapshotIfNewerInCloudbase(getDatabase(), snapshot, expectedSyncSeq),
    findCitySnapshotsByIds: (cityIds) => findCitySnapshotsByIdsInCloudbase(getDatabase(), cityIds),
    stampCitySync: (input) => stampCityInCloudbase(getDatabase(), input),
    markLastBatchPostCommitDone: (cityId, expectedSyncSeq) =>
      markPostCommitDoneInCloudbase(getDatabase(), cityId, expectedSyncSeq),
    applyBorderPairMutationTx: (input) => applyBorderPairMutationInCloudbase(getDatabase(), input),
    cancelBorderConstructionTx: (input) =>
      cancelBorderConstructionInCloudbase(getDatabase(), input),
    upsertCitySummaryConditional: (summary, expectedSyncSeq) =>
      upsertCitySummaryInCloudbase(getDatabase(), summary, expectedSyncSeq),
    recordSyncAudit: (delta) => recordSyncAuditInCloudbase(getDatabase(), delta),
    beginCityEndTransaction: (cityId, reason, nowMs) =>
      beginCityEndInCloudbase(getDatabase(), cityId, reason, nowMs),
    upgradeCityLevelConditional: (input) => upgradeCityLevelInCloudbase(getDatabase(), input),
    incrementCityMailVersion: (cityId) =>
      incrementCityMailVersionInCloudbase(getDatabase(), cityId),
  };
}
