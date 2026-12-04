import type {
  CityDoc,
  CityRepository,
  CreateCityTxInput,
  CreateCityTxResult,
  MailDoc,
} from '../../modules/city/repository/city-repository';
import { cloneRecord, createMemoryDatabase, type MemoryDatabase } from './store';

function isMemorySlotUnavailable(
  db: MemoryDatabase,
  slotId: string,
  playerId: string,
  nowMs: number,
): boolean {
  const slot = db.slots.get(slotId);
  if (!slot?.free) return true;
  return slot.held_by !== null && slot.held_by !== playerId && (slot.held_until ?? 0) > nowMs;
}

function runCreateCityTxInMemory(db: MemoryDatabase, input: CreateCityTxInput): CreateCityTxResult {
  const player = db.players.get(input.playerId);
  if (!player) {
    throw new Error(`玩家档案 ${input.playerId} 不存在`);
  }
  if (player.city_id !== null) {
    return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' };
  }
  if (isMemorySlotUnavailable(db, input.slotId, input.playerId, input.nowMs)) {
    return { ok: false, reason: 'SLOT_TAKEN' };
  }

  const slot = db.slots.get(input.slotId);
  if (!slot) return { ok: false, reason: 'SLOT_TAKEN' };

  // 7 文档单步原子提交：slot、player、city、city_summary、city_inbox、credit_counter、opening credit
  slot.free = false;
  slot.city_id = input.city.id;
  slot.held_by = null;
  slot.held_until = null;
  slot.held_for = null;

  player.city_id = input.city.id;
  player.city_count += 1;
  if (input.syncPlayerNickname) {
    player.nickname = input.syncPlayerNickname.nickname;
    player.name_status = input.syncPlayerNickname.nameStatus;
  }

  db.cities.set(input.city.id, cloneRecord(input.city));
  db.citySummaries.set(input.citySummary.id, cloneRecord(input.citySummary));
  db.cityInboxes.set(input.cityInbox.id, cloneRecord(input.cityInbox));
  db.creditCounters.set(input.creditCounter.id, cloneRecord(input.creditCounter));
  db.credits.set(input.openingCredit.id, cloneRecord(input.openingCredit));
  return { ok: true };
}

function backfillBorderInMemory(
  db: MemoryDatabase,
  pairId: string,
  slotId: string,
  cityId: string,
): boolean {
  const pair = db.borderPairs.get(pairId);
  if (!pair) return false;
  if (pair.slot_a === slotId) {
    pair.city_a = cityId;
    return true;
  }
  if (pair.slot_b === slotId) {
    pair.city_b = cityId;
    return true;
  }
  return false;
}

function deliverMailInMemory(db: MemoryDatabase, mail: MailDoc, neighborCityId: string): boolean {
  if (db.mails.has(mail.id)) return false;
  db.mails.set(mail.id, cloneRecord(mail));
  const inbox = db.cityInboxes.get(neighborCityId);
  if (inbox) {
    inbox.mail_version += 1;
  }
  return true;
}

function markHistoryEndSeenInMemory(db: MemoryDatabase, playerId: string, seenAt: number): void {
  for (const city of db.cities.values()) {
    if (city.player_id === playerId && city.status === 'history' && city.end_seen_at === null) {
      city.end_seen_at = seenAt;
    }
  }
}

/** 内存版 city 仓储：提供 7 文档原子建城事务与幂等入住任务写入。 */
export function createMemoryCityRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): CityRepository {
  return {
    createCityTransaction: (input) => Promise.resolve(runCreateCityTxInMemory(db, input)),

    findCityById(cityId) {
      const found = db.cities.get(cityId);
      return Promise.resolve(found ? cloneRecord(found) : null);
    },

    findCitiesByIds(cityIds) {
      const list: CityDoc[] = [];
      for (const id of cityIds) {
        const found = db.cities.get(id);
        if (found) list.push(cloneRecord(found));
      }
      return Promise.resolve(list);
    },

    listCitiesByPlayer(playerId) {
      const list = Array.from(db.cities.values())
        .filter((c) => c.player_id === playerId)
        .map(cloneRecord);
      return Promise.resolve(list);
    },

    updateCitySession(cityId, sessionId, sessionAt) {
      const city = db.cities.get(cityId);
      if (city) {
        city.session_id = sessionId;
        city.session_at = sessionAt;
      }
      return Promise.resolve();
    },

    updateCitySessionAt(cityId, sessionAt) {
      const city = db.cities.get(cityId);
      if (city) {
        city.session_at = sessionAt;
      }
      return Promise.resolve();
    },

    markHistoryCitiesEndSeen(playerId, seenAt) {
      markHistoryEndSeenInMemory(db, playerId, seenAt);
      return Promise.resolve();
    },

    listPendingCredits(cityId, afterSeq) {
      const credits = Array.from(db.credits.values())
        .filter((c) => c.city_id === cityId && c.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq)
        .map(cloneRecord);
      return Promise.resolve(credits);
    },

    backfillBorderPairCity: (pairId, slotId, cityId) =>
      Promise.resolve(backfillBorderInMemory(db, pairId, slotId, cityId)),

    deliverMoveInMailIdempotent: (mail, neighborCityId) =>
      Promise.resolve(deliverMailInMemory(db, mail, neighborCityId)),

    upsertCitySnapshot(snapshot) {
      db.citySnapshots.set(snapshot.id, cloneRecord(snapshot));
      return Promise.resolve();
    },
  };
}
