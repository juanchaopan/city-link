import type {
  ApplyBorderPairMutationTxInput,
  ApplyBorderPairMutationTxResult,
  CancelBorderConstructionTxInput,
  CancelBorderConstructionTxResult,
  CityDoc,
  CityRepository,
  CitySummaryDoc,
  CreateCityTxInput,
  CreateCityTxResult,
  MailDoc,
  RunningPortRef,
  StampCitySyncInput,
  SyncAuditDelta,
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

function sameRunningPort(a: RunningPortRef | null, b: RunningPortRef | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.pairId === b.pairId && a.kind === b.kind && a.side === b.side;
}

function stampCityInMemory(db: MemoryDatabase, input: StampCitySyncInput): boolean {
  const city = db.cities.get(input.cityId);
  if (
    city?.status !== 'active' ||
    city.sync_seq !== input.expectedSyncSeq ||
    city.session_id !== input.expectedSessionId
  ) {
    return false;
  }
  Object.assign(city, cloneRecord(input.patch));
  const inbox = db.cityInboxes.get(input.cityId);
  if (inbox) {
    inbox.adjust_flag = input.patch.adjust_pending !== 0;
  }
  return true;
}

function applyBorderSideEffectsInMemory(
  db: MemoryDatabase,
  input: ApplyBorderPairMutationTxInput,
): void {
  db.borderPairs.set(input.pairId, cloneRecord(input.nextPair));
  if (input.notifyCityId) {
    const notifyInbox = db.cityInboxes.get(input.notifyCityId);
    if (notifyInbox) notifyInbox.ports_version += 1;
  }
  if (input.lineHeadMail) {
    db.mails.set(input.lineHeadMail.mail.id, cloneRecord(input.lineHeadMail.mail));
    const recipientInbox = db.cityInboxes.get(input.lineHeadMail.recipientCityId);
    if (recipientInbox) recipientInbox.mail_version += 1;
  }
  if (input.runningPortUpdate) {
    const targetCity = db.cities.get(input.runningPortUpdate.targetCityId);
    if (targetCity) {
      targetCity.running_port = cloneRecord(input.runningPortUpdate.nextRunningPort);
    }
  }
}

function applyBorderPairMutationInMemory(
  db: MemoryDatabase,
  input: ApplyBorderPairMutationTxInput,
): ApplyBorderPairMutationTxResult {
  const actorCity = db.cities.get(input.actorCityId);
  if (actorCity?.status !== 'active' || actorCity.sync_seq !== input.expectedSyncSeq) {
    return { status: 'stale' };
  }
  if ((db.borderPairs.get(input.pairId)?.version ?? 0) !== input.expectedVersion) {
    return { status: 'version_conflict' };
  }
  if (input.runningPortUpdate) {
    const targetCity = db.cities.get(input.runningPortUpdate.targetCityId);
    if (
      targetCity &&
      !sameRunningPort(targetCity.running_port, input.runningPortUpdate.expectedRunningPort)
    ) {
      return { status: 'running_port_conflict' };
    }
  }
  applyBorderSideEffectsInMemory(db, input);
  return { status: 'committed', pair: cloneRecord(input.nextPair) };
}

function cancelBorderConstructionInMemory(
  db: MemoryDatabase,
  input: CancelBorderConstructionTxInput,
): CancelBorderConstructionTxResult {
  const actorCity = db.cities.get(input.actorCityId);
  if (actorCity?.status !== 'active' || actorCity.sync_seq !== input.expectedSyncSeq) {
    return { status: 'stale' };
  }
  const existing = db.borderPairs.get(input.pairId);
  if (existing?.version !== input.expectedVersion) {
    return { status: 'version_conflict' };
  }
  db.borderPairs.set(input.pairId, cloneRecord(input.nextPair));
  const actorInbox = db.cityInboxes.get(input.actorCityId);
  if (actorInbox) actorInbox.ports_version += 1;
  if (actorCity.last_batch_result) {
    for (const item of actorCity.last_batch_result.immediateOps) {
      if (item.opId === input.opId) {
        item.status = 'cancelled';
        item.reasonCode = input.reasonCode;
      }
    }
  }
  return { status: 'committed' };
}

function upsertCitySummaryInMemory(
  db: MemoryDatabase,
  summary: CitySummaryDoc,
  expectedSyncSeq: number,
): 'written' | 'skipped' | 'stale' {
  const city = db.cities.get(summary.city_id);
  if (city?.status !== 'active' || city.sync_seq !== expectedSyncSeq) {
    return 'stale';
  }
  const existing = db.citySummaries.get(summary.id);
  if (existing && (existing.ended || existing.sync_seq >= summary.sync_seq)) {
    return 'skipped';
  }
  db.citySummaries.set(summary.id, cloneRecord(summary));
  return 'written';
}

function recordSyncAuditInMemory(db: MemoryDatabase, delta: SyncAuditDelta): void {
  const id = `${delta.cityId}_${String(delta.gameDate)}`;
  const existing = db.syncAudits.get(id);
  if (!existing) {
    db.syncAudits.set(id, {
      id,
      city_id: delta.cityId,
      game_date: delta.gameDate,
      checks: 1,
      clips: delta.clipped ? 1 : 0,
      clipped_money: delta.clippedMoney,
      clipped_tax: delta.clippedTax,
      clipped_xp: delta.clippedXp,
      last_reasons: delta.clipped ? [...delta.reasons] : [],
      updated_at: delta.nowMs,
    });
    return;
  }
  existing.checks += 1;
  if (delta.clipped) {
    existing.clips += 1;
    existing.clipped_money += delta.clippedMoney;
    existing.clipped_tax += delta.clippedTax;
    existing.clipped_xp += delta.clippedXp;
    existing.last_reasons = [...delta.reasons];
  }
  existing.updated_at = delta.nowMs;
}

function clearEndedCityBordersAndMailsInMemory(
  db: MemoryDatabase,
  cityId: string,
  nowMs: number,
): void {
  for (const pair of db.borderPairs.values()) {
    const side: 'a' | 'b' | null =
      pair.city_a === cityId ? 'a' : pair.city_b === cityId ? 'b' : null;
    if (!side) continue;
    if (side === 'a') pair.city_a = null;
    else pair.city_b = null;
    pair.version += 1;

    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      if (port) {
        const sideDoc = side === 'a' ? port.side_a : port.side_b;
        sideDoc.head = 'none';
        sideDoc.state = 'none';
        sideDoc.matched = false;
        sideDoc.deadline = null;
      }
      const mailId = `${pair.id}_${side}_${kind}`;
      const mail = db.mails.get(mailId);
      if (mail) {
        mail.resolved_at = nowMs;
        mail.player_id = '';
        mail.city_id = '';
      }
    }
  }
}

function beginCityEndInMemory(
  db: MemoryDatabase,
  cityId: string,
  reason: string,
  nowMs: number,
): boolean {
  const city = db.cities.get(cityId);
  if (city?.status !== 'active') return false;
  city.status = 'ending';
  city.end_reason = reason;
  city.ended_at = nowMs;
  city.sync_seq += 1;
  city.running_port = null;
  if (city.last_batch_result) {
    city.last_batch_result.postCommitDone = true;
  }
  const summary = db.citySummaries.get(cityId);
  if (summary) summary.ended = true;
  clearEndedCityBordersAndMailsInMemory(db, cityId, nowMs);
  return true;
}

function cloneFromMap<T>(map: ReadonlyMap<string, T>, id: string): T | null {
  const found = map.get(id);
  return found !== undefined ? cloneRecord(found) : null;
}

function markPostCommitDoneInMemory(
  db: MemoryDatabase,
  cityId: string,
  expectedSyncSeq: number,
): boolean {
  const city = db.cities.get(cityId);
  if (!city?.last_batch_result) return false;
  if (city.status === 'active' && city.sync_seq !== expectedSyncSeq) return false;
  city.last_batch_result.postCommitDone = true;
  return true;
}

function findLatestRegionResultInMemory(db: MemoryDatabase, regionId: string, gameDate: number) {
  for (let d = gameDate; d >= Math.max(0, gameDate - 1); d -= 1) {
    const found = db.regionResults.get(`${regionId}_${String(d)}`);
    if (found) return cloneRecord(found);
  }
  return null;
}

function listCitiesByIdsInMemory(db: MemoryDatabase, cityIds: readonly string[]): CityDoc[] {
  return cityIds
    .map((id) => db.cities.get(id))
    .filter((c): c is CityDoc => c !== undefined)
    .map(cloneRecord);
}

function listPendingCreditsInMemory(db: MemoryDatabase, cityId: string, afterSeq: number) {
  return Array.from(db.credits.values())
    .filter((c) => c.city_id === cityId && c.seq > afterSeq)
    .sort((a, b) => a.seq - b.seq)
    .map(cloneRecord);
}

function updateCitySessionInMemory(
  db: MemoryDatabase,
  cityId: string,
  sessionAt: number,
  sessionId?: string,
): void {
  const city = db.cities.get(cityId);
  if (!city) return;
  if (sessionId !== undefined) city.session_id = sessionId;
  city.session_at = sessionAt;
}

function listCitiesByPlayerInMemory(db: MemoryDatabase, playerId: string): CityDoc[] {
  return Array.from(db.cities.values())
    .filter((c) => c.player_id === playerId)
    .map(cloneRecord);
}

function listBorderPairsByCityInMemory(db: MemoryDatabase, cityId: string) {
  return Array.from(db.borderPairs.values())
    .filter((p) => p.city_a === cityId || p.city_b === cityId)
    .map(cloneRecord);
}

/** 内存版 city 仓储：完整支持开新城事务、盖章同步、边界接口原子事务与城市结束。 */
export function createMemoryCityRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): CityRepository {
  return {
    createCityTransaction: (input) => Promise.resolve(runCreateCityTxInMemory(db, input)),
    findCityById: (cityId) => Promise.resolve(cloneFromMap(db.cities, cityId)),
    findCitiesByIds: (cityIds) => Promise.resolve(listCitiesByIdsInMemory(db, cityIds)),
    listCitiesByPlayer: (playerId) => Promise.resolve(listCitiesByPlayerInMemory(db, playerId)),
    updateCitySession: (cityId, sessionId, sessionAt) => {
      updateCitySessionInMemory(db, cityId, sessionAt, sessionId);
      return Promise.resolve();
    },
    updateCitySessionAt: (cityId, sessionAt) => {
      updateCitySessionInMemory(db, cityId, sessionAt);
      return Promise.resolve();
    },
    markHistoryCitiesEndSeen: (playerId, seenAt) => {
      markHistoryEndSeenInMemory(db, playerId, seenAt);
      return Promise.resolve();
    },
    listPendingCredits: (cityId, afterSeq) =>
      Promise.resolve(listPendingCreditsInMemory(db, cityId, afterSeq)),
    findCityInbox: (cityId) => Promise.resolve(cloneFromMap(db.cityInboxes, cityId)),
    findBorderPairById: (pairId) => Promise.resolve(cloneFromMap(db.borderPairs, pairId)),
    listBorderPairsByCity: (cityId) => Promise.resolve(listBorderPairsByCityInMemory(db, cityId)),
    backfillBorderPairCity: (pairId, slotId, cityId) =>
      Promise.resolve(backfillBorderInMemory(db, pairId, slotId, cityId)),
    deliverMoveInMailIdempotent: (mail, neighborCityId) =>
      Promise.resolve(deliverMailInMemory(db, mail, neighborCityId)),
    upsertCitySnapshot: (snapshot) => {
      db.citySnapshots.set(snapshot.id, cloneRecord(snapshot));
      return Promise.resolve();
    },
    stampCitySync: (input) => Promise.resolve(stampCityInMemory(db, input)),
    markLastBatchPostCommitDone: (cityId, expectedSyncSeq) =>
      Promise.resolve(markPostCommitDoneInMemory(db, cityId, expectedSyncSeq)),
    applyBorderPairMutationTx: (input) =>
      Promise.resolve(applyBorderPairMutationInMemory(db, input)),
    cancelBorderConstructionTx: (input) =>
      Promise.resolve(cancelBorderConstructionInMemory(db, input)),
    upsertCitySummaryConditional: (summary, expectedSyncSeq) =>
      Promise.resolve(upsertCitySummaryInMemory(db, summary, expectedSyncSeq)),
    findLatestRegionResult: (regionId, gameDate) =>
      Promise.resolve(findLatestRegionResultInMemory(db, regionId, gameDate)),
    recordSyncAudit: (delta) => {
      recordSyncAuditInMemory(db, delta);
      return Promise.resolve();
    },
    beginCityEndTransaction: (cityId, reason, nowMs) =>
      Promise.resolve(beginCityEndInMemory(db, cityId, reason, nowMs)),
  };
}
