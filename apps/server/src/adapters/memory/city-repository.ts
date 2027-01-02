import type { BorderPortKind } from '@city-link/protocol';
import {
  canCityLevelUp,
  capDisplayXp,
  createEmptyXpLevelAt,
  isDeadlineExpiredAfterGrace,
  isNeighborRequestingUs,
  updateXpLevelMilestones,
  XP_LEVEL_MILESTONE_COUNT,
} from '@city-link/sim';
import {
  hasForeignGatewayInSummary,
  type ApplyBorderPairMutationTxInput,
  type ApplyBorderPairMutationTxResult,
  type BorderExpiryGuard,
  type BorderPairDoc,
  type CancelBorderConstructionTxInput,
  type CancelBorderConstructionTxResult,
  type CityDoc,
  type CityRepository,
  type CitySnapshotDoc,
  type CitySummaryDoc,
  type CreateCityTxInput,
  type CreateCityTxResult,
  type ListSyncAuditsInTimeRangeInput,
  type MailDoc,
  type RegisterCityVisitTxInput,
  type RegisterCityVisitTxResult,
  type RenameCityTxInput,
  type RenameCityTxResult,
  type ResolveLineHeadMailSpec,
  type RunningPortRef,
  type StampCitySyncInput,
  type SyncAuditCostRef,
  type SyncAuditDelta,
  type SystemBorderPairMutationTxInput,
  type SystemBorderPairMutationTxResult,
  type UpdateCityEndProgressPatch,
  type UpgradeCityLevelTxInput,
  type UpgradeCityLevelTxResult,
} from '../../modules/city/repository/city-repository';
import {
  evaluateCityRenameTxDecision,
  isCityEndedOrEnding,
  MAIL_RETENTION_MS,
} from '../../modules/shared';
import { resolveFrozenCityPopulation } from '../city-end-shared';
import { cloneRecord, compareByIdAsc, createMemoryDatabase, type MemoryDatabase } from './store';

function isMemorySlotUnavailable(
  db: MemoryDatabase,
  slotId: string,
  playerId: string,
  nowMs: number,
  allowedInviteHolderPlayerId?: string,
): boolean {
  const slot = db.slots.get(slotId);
  if (!slot?.free) return true;
  if (slot.held_by === null || (slot.held_until ?? 0) <= nowMs) return false;
  if (slot.held_by === playerId) return false;
  if (
    allowedInviteHolderPlayerId !== undefined &&
    slot.held_by === allowedInviteHolderPlayerId &&
    slot.held_for === 'invite'
  ) {
    return false;
  }
  return true;
}

function runCreateCityTxInMemory(db: MemoryDatabase, input: CreateCityTxInput): CreateCityTxResult {
  const player = db.players.get(input.playerId);
  if (!player) {
    throw new Error(`玩家档案 ${input.playerId} 不存在`);
  }
  if (player.status !== 'active') {
    return { ok: false, reason: 'ACCOUNT_RESTRICTED' };
  }
  if (player.city_id !== null) {
    return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' };
  }
  if (
    isMemorySlotUnavailable(
      db,
      input.slotId,
      input.playerId,
      input.nowMs,
      input.allowedInviteHolderPlayerId,
    )
  ) {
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
): BorderPairDoc | null {
  const pair = db.borderPairs.get(pairId);
  if (!pair) return null;
  if (pair.slot_a === slotId) {
    pair.city_a = cityId;
    return cloneRecord(pair);
  }
  if (pair.slot_b === slotId) {
    pair.city_b = cityId;
    return cloneRecord(pair);
  }
  return null;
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
    if (city.player_id === playerId && city.status !== 'active' && city.end_seen_at === null) {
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

interface BorderTxCommonEffects {
  pairId: string;
  nextPair: BorderPairDoc;
  notifyCityIds: readonly string[];
  lineHeadMail?: { mail: MailDoc; recipientCityId: string } | null;
  resolveLineHeadMails?: readonly ResolveLineHeadMailSpec[];
  noticeMail?: { mail: MailDoc; recipientCityId: string } | null;
  runningPortUpdate?: {
    targetCityId: string;
    expectedRunningPort: RunningPortRef | null;
    nextRunningPort: RunningPortRef | null;
  } | null;
  secondaryRunningPortUpdate?: {
    targetCityId: string;
    expectedRunningPort: RunningPortRef | null;
    nextRunningPort: RunningPortRef | null;
  } | null;
}

function resolveLineHeadMailInMemory(db: MemoryDatabase, resolve: ResolveLineHeadMailSpec): void {
  const mail = db.mails.get(resolve.mailId);
  if (mail?.city_id !== resolve.cityId) return;
  const alreadyResolved = mail.resolved_at !== null;
  mail.resolved_at = resolve.nowMs;
  mail.expires_at = resolve.nowMs + MAIL_RETENTION_MS;
  if (resolve.detachOwner) {
    mail.player_id = '';
    mail.city_id = '';
    return;
  }
  if (!alreadyResolved) {
    const inbox = db.cityInboxes.get(resolve.cityId);
    if (inbox) inbox.mail_version += 1;
  }
}

function applyRunningPortUpdatesInMemory(
  db: MemoryDatabase,
  updates: readonly (BorderTxCommonEffects['runningPortUpdate'] | undefined)[],
): void {
  for (const update of updates) {
    if (!update) continue;
    const targetCity = db.cities.get(update.targetCityId);
    if (targetCity) {
      targetCity.running_port = cloneRecord(update.nextRunningPort);
    }
  }
}

function applyCommonBorderEffectsInMemory(
  db: MemoryDatabase,
  effects: BorderTxCommonEffects,
): void {
  db.borderPairs.set(effects.pairId, cloneRecord(effects.nextPair));
  for (const notifyCityId of effects.notifyCityIds) {
    const notifyInbox = db.cityInboxes.get(notifyCityId);
    if (notifyInbox) notifyInbox.ports_version += 1;
  }
  if (effects.lineHeadMail) {
    db.mails.set(effects.lineHeadMail.mail.id, cloneRecord(effects.lineHeadMail.mail));
    const recipientInbox = db.cityInboxes.get(effects.lineHeadMail.recipientCityId);
    if (recipientInbox) recipientInbox.mail_version += 1;
  }
  for (const resolve of effects.resolveLineHeadMails ?? []) {
    resolveLineHeadMailInMemory(db, resolve);
  }
  if (effects.noticeMail) {
    deliverMailInMemory(db, effects.noticeMail.mail, effects.noticeMail.recipientCityId);
  }
  applyRunningPortUpdatesInMemory(db, [
    effects.runningPortUpdate,
    effects.secondaryRunningPortUpdate,
  ]);
}

function hasRunningPortConflictInMemory(
  db: MemoryDatabase,
  update: BorderTxCommonEffects['runningPortUpdate'],
): boolean {
  if (!update) return false;
  const targetCity = db.cities.get(update.targetCityId);
  if (targetCity?.status !== 'active') return true;
  return !sameRunningPort(targetCity.running_port, update.expectedRunningPort);
}

interface MemoryBorderMutationParams extends BorderTxCommonEffects {
  expectedVersion: number;
  actorGuard?: { actorCityId: string; expectedSyncSeq: number };
}

function executeBorderPairMutationInMemory(
  db: MemoryDatabase,
  params: MemoryBorderMutationParams,
): ApplyBorderPairMutationTxResult {
  if (params.actorGuard) {
    const actorCity = db.cities.get(params.actorGuard.actorCityId);
    if (
      actorCity?.status !== 'active' ||
      actorCity.sync_seq !== params.actorGuard.expectedSyncSeq
    ) {
      return { status: 'stale' };
    }
  }
  if ((db.borderPairs.get(params.pairId)?.version ?? 0) !== params.expectedVersion) {
    return { status: 'version_conflict' };
  }
  if (
    hasRunningPortConflictInMemory(db, params.runningPortUpdate) ||
    hasRunningPortConflictInMemory(db, params.secondaryRunningPortUpdate)
  ) {
    return { status: 'running_port_conflict' };
  }
  applyCommonBorderEffectsInMemory(db, params);
  return { status: 'committed', pair: cloneRecord(params.nextPair) };
}

function applyBorderPairMutationInMemory(
  db: MemoryDatabase,
  input: ApplyBorderPairMutationTxInput,
): ApplyBorderPairMutationTxResult {
  return executeBorderPairMutationInMemory(db, {
    actorGuard: { actorCityId: input.actorCityId, expectedSyncSeq: input.expectedSyncSeq },
    pairId: input.pairId,
    expectedVersion: input.expectedVersion,
    nextPair: input.nextPair,
    notifyCityIds: input.notifyCityId ? [input.notifyCityId] : [],
    lineHeadMail: input.lineHeadMail,
    resolveLineHeadMails: input.resolveLineHeadMail ? [input.resolveLineHeadMail] : [],
    noticeMail: input.noticeMail,
    runningPortUpdate: input.runningPortUpdate,
    secondaryRunningPortUpdate: input.secondaryRunningPortUpdate,
  });
}

function mergeResolveSpecs(
  single?: ResolveLineHeadMailSpec | null,
  list?: readonly ResolveLineHeadMailSpec[],
): ResolveLineHeadMailSpec[] {
  const out: ResolveLineHeadMailSpec[] = [];
  if (single) out.push(single);
  if (list) out.push(...list);
  return out;
}

function updateBorderPairSystemInMemory(
  db: MemoryDatabase,
  input: SystemBorderPairMutationTxInput,
): SystemBorderPairMutationTxResult {
  const res = executeBorderPairMutationInMemory(db, {
    pairId: input.pairId,
    expectedVersion: input.expectedVersion,
    nextPair: input.nextPair,
    notifyCityIds: input.notifyCityIds ?? [],
    lineHeadMail: input.lineHeadMail,
    resolveLineHeadMails: mergeResolveSpecs(input.resolveLineHeadMail, input.resolveLineHeadMails),
    noticeMail: input.noticeMail,
    runningPortUpdate: input.runningPortUpdate,
    secondaryRunningPortUpdate: input.secondaryRunningPortUpdate,
  });
  return res.status === 'stale' ? { status: 'version_conflict' } : res;
}

function markImmediateOpCancelledInMemory(
  actorCity: CityDoc,
  opId: string,
  reasonCode: CancelBorderConstructionTxInput['reasonCode'],
  cancelledRefund?: number,
): void {
  if (!actorCity.last_batch_result) return;
  for (const item of actorCity.last_batch_result.immediateOps) {
    if (item.opId === opId) {
      item.status = 'cancelled';
      item.reasonCode = reasonCode;
      if (cancelledRefund !== undefined) {
        item.cancelledRefund = cancelledRefund;
      }
    }
  }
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
  if (input.nextPair === null) {
    if (existing !== undefined) return { status: 'version_conflict' };
  } else {
    if ((existing?.version ?? 0) !== input.expectedVersion) return { status: 'version_conflict' };
    db.borderPairs.set(input.pairId, cloneRecord(input.nextPair));
  }
  const actorInbox = db.cityInboxes.get(input.actorCityId);
  if (actorInbox) actorInbox.ports_version += 1;
  markImmediateOpCancelledInMemory(actorCity, input.opId, input.reasonCode, input.cancelledRefund);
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
      clipped_money: delta.clipped ? delta.clippedMoney : 0,
      clipped_tax: delta.clipped ? delta.clippedTax : 0,
      clipped_xp: delta.clipped ? delta.clippedXp : 0,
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

function isSideExpiredForGuardInMemory(
  ourDoc: { state?: string; matched?: boolean; deadline?: number | null },
  guard: BorderExpiryGuard,
  nowMs: number,
): boolean {
  if (ourDoc.state !== 'running' || ourDoc.matched === true || ourDoc.deadline == null) {
    return false;
  }
  if (!isDeadlineExpiredAfterGrace(ourDoc.deadline, nowMs)) return false;
  return guard.minGraceExpiredAtMs === undefined || nowMs >= guard.minGraceExpiredAtMs;
}

function resolveGuardSidesInMemory(
  pair: BorderPairDoc,
  port: NonNullable<BorderPairDoc['ports']['highway']>,
  side: 'a' | 'b',
) {
  return side === 'a'
    ? {
        expectedSlotId: pair.slot_a,
        ourDoc: port.side_a,
        otherDoc: port.side_b,
        otherCityId: pair.city_b,
      }
    : {
        expectedSlotId: pair.slot_b,
        ourDoc: port.side_b,
        otherDoc: port.side_a,
        otherCityId: pair.city_a,
      };
}

function verifyBorderExpiryGuardInMemory(
  db: MemoryDatabase,
  city: CityDoc,
  guard: BorderExpiryGuard,
  nowMs: number,
): boolean {
  const pair = db.borderPairs.get(guard.pairId);
  const port = pair?.ports[guard.kind];
  if (!pair || !port) return false;
  const resolved = resolveGuardSidesInMemory(pair, port, guard.side);
  if (resolved.expectedSlotId !== city.slot_id) return false;
  if (!isSideExpiredForGuardInMemory(resolved.ourDoc, guard, nowMs)) return false;
  const otherCity = resolved.otherCityId ? db.cities.get(resolved.otherCityId) : undefined;
  return isNeighborRequestingUs({
    hasNeighborCity: otherCity?.status === 'active',
    neighborHead: resolved.otherDoc.head,
    everConnected: Boolean(port.ever_connected),
  });
}

function beginCityEndInMemory(
  db: MemoryDatabase,
  cityId: string,
  reason: string,
  nowMs: number,
  borderExpiryGuard?: BorderExpiryGuard,
): boolean {
  const city = db.cities.get(cityId);
  if (city?.status !== 'active') return false;
  if (borderExpiryGuard && !verifyBorderExpiryGuardInMemory(db, city, borderExpiryGuard, nowMs)) {
    return false;
  }
  const summary = db.citySummaries.get(cityId);
  const frozenPopulation = resolveFrozenCityPopulation(city, summary);
  city.status = 'ending';
  city.end_reason = reason;
  city.ended_at = nowMs;
  city.end_step = 1;
  city.sync_seq += 1;
  city.running_port = null;
  city.population = frozenPopulation;
  if (city.last_batch_result) {
    city.last_batch_result.postCommitDone = true;
  }
  if (summary) summary.ended = true;
  return true;
}

function cloneCityDoc(city: CityDoc): CityDoc {
  const cloned = cloneRecord(city);
  cloned.xp_level_at =
    Array.isArray(cloned.xp_level_at) && cloned.xp_level_at.length === XP_LEVEL_MILESTONE_COUNT
      ? cloned.xp_level_at
      : createEmptyXpLevelAt();
  cloned.bankrupt_online_left = cloned.bankrupt_online_left ?? null;
  return cloned;
}

function cloneFromMap<T>(map: ReadonlyMap<string, T>, id: string): T | null {
  const found = map.get(id);
  return found !== undefined ? cloneRecord(found) : null;
}

function checkUpgradeCityPreconditions(
  city: CityDoc | undefined,
  input: UpgradeCityLevelTxInput,
): Exclude<UpgradeCityLevelTxResult, { status: 'upgraded' }> | null {
  if (city?.player_id !== input.playerId) return { status: 'not_found' };
  if (isCityEndedOrEnding(city)) return { status: 'city_ended' };
  if (city.session_id !== input.expectedSessionId) return { status: 'session_expired' };
  if (city.level !== input.expectedLevel) return { status: 'level_conflict' };
  if (input.expectedSyncSeq !== undefined && city.sync_seq !== input.expectedSyncSeq) {
    return { status: 'level_conflict' };
  }
  if (!canCityLevelUp(city.level, city.xp_total)) return { status: 'not_eligible' };
  return null;
}

function grantLevelRewardInMemoryTx(
  db: MemoryDatabase,
  input: UpgradeCityLevelTxInput,
  nextLevel: number,
): number {
  if (!db.rewards.has(input.rewardMailId)) {
    db.rewards.set(input.rewardMailId, {
      id: input.rewardMailId,
      mail_id: input.rewardMailId,
      player_id: input.playerId,
      city_id: input.cityId,
      credited_city_id: null,
      level: nextLevel,
      money: input.rewardMoney,
      claimed_at: null,
      doubled: false,
      created_at: input.nowMs,
    });
  }
  if (!db.mails.has(input.rewardMailId)) {
    db.mails.set(input.rewardMailId, {
      id: input.rewardMailId,
      player_id: input.playerId,
      city_id: input.cityId,
      category: 'pending',
      kind: 'level_reward',
      payload: { level: nextLevel, money: input.rewardMoney },
      created_at: input.nowMs,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
  }
  const inbox = db.cityInboxes.get(input.cityId);
  if (!inbox) return 0;
  inbox.mail_version += 1;
  return inbox.mail_version;
}

function upgradeCityLevelInMemory(
  db: MemoryDatabase,
  input: UpgradeCityLevelTxInput,
): UpgradeCityLevelTxResult {
  const city = db.cities.get(input.cityId);
  const failed = checkUpgradeCityPreconditions(city, input);
  if (failed || !city) return failed ?? { status: 'not_found' };

  const player = db.players.get(input.playerId);
  if (!player) return { status: 'not_found' };

  const nextLevel = city.level + 1;
  const nextSyncSeq = city.sync_seq + 1;
  const nextXp = capDisplayXp(city.xp_total, nextLevel);
  const nextXpLevelAt = updateXpLevelMilestones(city.xp_level_at ?? [], city.xp_total, input.nowMs);
  city.level = nextLevel;
  city.sync_seq = nextSyncSeq;
  city.xp = nextXp;
  city.xp_level_at = nextXpLevelAt;

  const rewarded = Array.isArray(player.levels_rewarded) ? player.levels_rewarded : [];
  if (rewarded.includes(nextLevel)) {
    const inbox = db.cityInboxes.get(input.cityId);
    return {
      status: 'upgraded',
      level: nextLevel,
      syncSeq: nextSyncSeq,
      xp: nextXp,
      xpTotal: city.xp_total,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: inbox?.mail_version ?? 0,
    };
  }

  player.levels_rewarded = [...rewarded, nextLevel];
  const mailVersion = grantLevelRewardInMemoryTx(db, input, nextLevel);
  return {
    status: 'upgraded',
    level: nextLevel,
    syncSeq: nextSyncSeq,
    xp: nextXp,
    xpTotal: city.xp_total,
    rewardGranted: true,
    rewardMoney: input.rewardMoney,
    rewardMailId: input.rewardMailId,
    mailVersion,
  };
}

function incrementCityMailVersionInMemory(db: MemoryDatabase, cityId: string): number {
  const inbox = db.cityInboxes.get(cityId);
  if (!inbox) return 0;
  inbox.mail_version += 1;
  return inbox.mail_version;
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

function updateCitySessionIfActiveInMemory(
  db: MemoryDatabase,
  cityId: string,
  sessionId: string,
  sessionAt: number,
): CityDoc | null {
  const city = db.cities.get(cityId);
  if (city?.status !== 'active') return null;
  city.session_id = sessionId;
  city.session_at = sessionAt;
  return cloneCityDoc(city);
}

function updateCitySessionAtInMemory(db: MemoryDatabase, cityId: string, sessionAt: number): void {
  const city = db.cities.get(cityId);
  if (!city) return;
  city.session_at = sessionAt;
}

function listCitiesByIdsInMemory(db: MemoryDatabase, cityIds: readonly string[]): CityDoc[] {
  return cityIds
    .map((id) => db.cities.get(id))
    .filter((c): c is CityDoc => c !== undefined)
    .map(cloneCityDoc);
}

function listCitiesByPlayerInMemory(db: MemoryDatabase, playerId: string): CityDoc[] {
  return Array.from(db.cities.values())
    .filter((c) => c.player_id === playerId)
    .map(cloneCityDoc);
}

function listCitiesByPlayerIdsInMemory(
  db: MemoryDatabase,
  playerIds: readonly string[],
): CityDoc[] {
  if (playerIds.length === 0) return [];
  const idSet = new Set(playerIds);
  return Array.from(db.cities.values())
    .filter((c) => idSet.has(c.player_id))
    .map(cloneCityDoc);
}

function listCitiesByRegionInMemory(db: MemoryDatabase, regionId: string): CityDoc[] {
  return Array.from(db.cities.values())
    .filter((c) => c.region_id === regionId && c.status === 'active')
    .map(cloneCityDoc);
}

function listHistoryCitiesByPlayersInMemory(
  db: MemoryDatabase,
  playerIds: readonly string[],
): CityDoc[] {
  if (playerIds.length === 0) return [];
  const idSet = new Set(playerIds);
  return Array.from(db.cities.values())
    .filter((c) => c.status === 'history' && idSet.has(c.player_id))
    .map(cloneCityDoc);
}

function listBorderPairsByCityInMemory(db: MemoryDatabase, cityId: string) {
  return Array.from(db.borderPairs.values())
    .filter((p) => p.city_a === cityId || p.city_b === cityId)
    .map(cloneRecord);
}

function upsertCitySnapshotIfNewerInMemory(
  db: MemoryDatabase,
  snapshot: CitySnapshotDoc,
  expectedSyncSeq?: number,
): 'written' | 'skipped' | 'stale' {
  if (expectedSyncSeq !== undefined) {
    const city = db.cities.get(snapshot.city_id);
    if (city?.status !== 'active' || city.sync_seq !== expectedSyncSeq) {
      return 'stale';
    }
  }
  const existing = db.citySnapshots.get(snapshot.id);
  if (existing && existing.sync_seq >= snapshot.sync_seq) {
    return 'skipped';
  }
  db.citySnapshots.set(snapshot.id, cloneRecord(snapshot));
  return 'written';
}

function listCitySnapshotsByIdsInMemory(
  db: MemoryDatabase,
  cityIds: readonly string[],
): CitySnapshotDoc[] {
  if (cityIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(cityIds));
  return uniqueIds
    .map((id) => db.citySnapshots.get(id))
    .filter((s): s is CitySnapshotDoc => s !== undefined)
    .map(cloneRecord);
}

function hasRunningPortSide(pair: BorderPairDoc): boolean {
  for (const kind of ['highway', 'rail'] as const) {
    const port = pair.ports[kind];
    if (port && (port.side_a.state === 'running' || port.side_b.state === 'running')) {
      return true;
    }
  }
  return false;
}

function listDueBorderPairsInMemory(
  db: MemoryDatabase,
  nowMs: number,
  limit: number,
): BorderPairDoc[] {
  return Array.from(db.borderPairs.values())
    .filter((pair) => pair.next_due_at != null && pair.next_due_at <= nowMs)
    .sort((a, b) => (a.next_due_at ?? 0) - (b.next_due_at ?? 0))
    .slice(0, limit)
    .map(cloneRecord);
}

function listRunningBorderPairsInMemory(db: MemoryDatabase, maxDueAt?: number): BorderPairDoc[] {
  return Array.from(db.borderPairs.values())
    .filter((pair) => {
      if (!hasRunningPortSide(pair)) return false;
      if (maxDueAt !== undefined) {
        return pair.next_due_at != null && pair.next_due_at <= maxDueAt;
      }
      return true;
    })
    .map(cloneRecord);
}

const SLOTS_PER_REGION = 16;

function decrementRegionCityCountInMemory(db: MemoryDatabase, regionId?: string): void {
  if (!regionId) return;
  const region = db.regions.get(regionId);
  if (!region) return;
  region.city_count = Math.max(0, region.city_count - 1);
  if (region.state === 'full' && region.city_count < SLOTS_PER_REGION) {
    region.state = 'open';
  }
}

function releaseEndedCitySlotAndPlayerInMemory(
  db: MemoryDatabase,
  input: { cityId: string; slotId: string; playerId: string; regionId?: string },
): { slotReleased: boolean } {
  const slot = db.slots.get(input.slotId);
  let slotReleased = false;
  if (slot?.city_id === input.cityId) {
    slot.city_id = null;
    slot.free = true;
    slot.held_by = null;
    slot.held_until = null;
    slot.held_for = null;
    slotReleased = true;
    decrementRegionCityCountInMemory(db, input.regionId);
  }
  const player = db.players.get(input.playerId);
  if (player?.city_id === input.cityId) {
    player.city_id = null;
  }
  return { slotReleased };
}

function markCitySummaryEndedInMemory(db: MemoryDatabase, cityId: string): void {
  const summary = db.citySummaries.get(cityId);
  if (summary) summary.ended = true;
}

function updateCityEndProgressInMemory(
  db: MemoryDatabase,
  cityId: string,
  patch: UpdateCityEndProgressPatch,
): void {
  const city = db.cities.get(cityId);
  if (city?.status !== 'ending' || (city.end_step ?? 0) >= patch.end_step) return;
  city.end_step = patch.end_step;
  if (patch.save_file === null) city.save_file = null;
  if (patch.verified_file === null) city.verified_file = null;
}

function markCityHistoryInMemory(db: MemoryDatabase, cityId: string): void {
  const city = db.cities.get(cityId);
  if (city?.status === 'ending') {
    city.status = 'history';
    city.end_step = 6;
  }
}

function renameCityInMemory(db: MemoryDatabase, input: RenameCityTxInput): RenameCityTxResult {
  const city = db.cities.get(input.cityId);
  if (city?.player_id !== input.playerId) return { status: 'not_found' };
  if (isCityEndedOrEnding(city)) return { status: 'city_ended' };

  const decision = evaluateCityRenameTxDecision(city, {
    serverNow: input.serverNow,
    freeIntervalMs: input.freeIntervalMs,
    renameFee: input.renameFee,
  });
  if (!decision.ok) return { status: 'insufficient_money' };

  city.name = input.name;
  city.name_status = 'approved';
  city.name_changed_at = decision.nextNameChangedAt;
  city.money = decision.nextMoney;
  city.sync_seq += 1;
  if (decision.feeCharged > 0 && typeof city.save_money === 'number') {
    city.save_money = decision.nextSaveMoney;
  }

  const snapshot = db.citySnapshots.get(input.cityId);
  if (snapshot) {
    snapshot.name = input.name;
  }
  return {
    status: 'renamed',
    name: input.name,
    nameStatus: 'approved',
    nameChangedAt: decision.nextNameChangedAt,
    feeCharged: decision.feeCharged,
    money: decision.nextMoney,
  };
}

function listBorderPairsPaginatedInMemory(
  db: MemoryDatabase,
  limit: number,
  afterId?: string,
): BorderPairDoc[] {
  const maxLimit = Math.max(1, Math.trunc(limit));
  return Array.from(db.borderPairs.values())
    .filter((pair) => afterId === undefined || pair.id > afterId)
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map(cloneRecord);
}

function reconcileBorderPairCitiesInMemory(
  db: MemoryDatabase,
  pairId: string,
  expectedVersion: number,
  cityA: string | null,
  cityB: string | null,
): boolean {
  const pair = db.borderPairs.get(pairId);
  if (pair?.version !== expectedVersion) return false;
  pair.city_a = cityA;
  pair.city_b = cityB;
  pair.version = expectedVersion + 1;
  return true;
}

function registerCityVisitSnapshotInMemory(
  db: MemoryDatabase,
  input: RegisterCityVisitTxInput,
): RegisterCityVisitTxResult {
  const city = db.cities.get(input.cityId);
  if (city?.player_id !== input.playerId) return { status: 'not_found' };
  const prevFile = city.visit_file ?? null;
  const prevSeq = city.visit_sync_seq ?? 0;
  if (prevFile !== null && input.syncSeq < prevSeq) {
    return { status: 'skipped', visitFile: prevFile };
  }
  city.visit_file = input.visitFile;
  city.visit_sync_seq = input.syncSeq;
  const supersededVisitFile = prevFile && prevFile !== input.visitFile ? prevFile : null;
  return { status: 'updated', visitFile: input.visitFile, supersededVisitFile };
}

function deleteEntriesByCityId<T extends { city_id: string }>(
  table: Map<string, T>,
  cityId: string,
): void {
  for (const [id, doc] of table.entries()) {
    if (doc.city_id === cityId) table.delete(id);
  }
}

function purgeHistoryCityDataInMemory(db: MemoryDatabase, cityId: string): boolean {
  const city = db.cities.get(cityId);
  if (city?.status !== 'history') return false;
  db.citySummaries.delete(cityId);
  db.citySnapshots.delete(cityId);
  db.cityInboxes.delete(cityId);
  db.creditCounters.delete(cityId);
  deleteEntriesByCityId(db.credits, cityId);
  deleteEntriesByCityId(db.offlineClaims, cityId);
  for (const [id, reward] of db.rewards.entries()) {
    if (reward.city_id === cityId && reward.claimed_at !== null) {
      db.rewards.delete(id);
    }
  }
  deleteEntriesByCityId(db.syncAudits, cityId);
  db.cities.delete(cityId);
  return true;
}

function listCitySummariesByIdsInMemory(
  db: MemoryDatabase,
  cityIds: readonly string[],
): CitySummaryDoc[] {
  const uniqueIds = Array.from(new Set(cityIds));
  return uniqueIds
    .map((id) => db.citySummaries.get(id))
    .filter((summary): summary is CitySummaryDoc => summary !== undefined)
    .map(cloneRecord);
}

function markBorderPortNotifiedInMemory(
  db: MemoryDatabase,
  input: { pairId: string; side: 'a' | 'b'; kind: BorderPortKind; notifiedDay: number },
): void {
  const pair = db.borderPairs.get(input.pairId);
  const port = pair?.ports[input.kind];
  if (!pair || !port) return;
  const sideDoc = input.side === 'a' ? port.side_a : port.side_b;
  if ((sideDoc.notified ?? 0) < input.notifiedDay) {
    sideDoc.notified = input.notifiedDay;
    pair.version += 1;
  }
}

function listBankruptCitiesInMemory(
  db: MemoryDatabase,
  maxDeadlineMs: number,
  nowMs: number,
): CityDoc[] {
  return Array.from(db.cities.values())
    .filter(
      (c) =>
        c.status === 'active' &&
        !c.bankrupt_notified &&
        c.bankrupt_deadline != null &&
        c.bankrupt_deadline > nowMs &&
        c.bankrupt_deadline <= maxDeadlineMs,
    )
    .map(cloneCityDoc);
}

function listProtectionEndingCitiesInMemory(
  db: MemoryDatabase,
  nowMs: number,
  withinMs: number,
): CityDoc[] {
  return Array.from(db.cities.values())
    .filter(
      (c) =>
        c.status === 'active' && c.protected_until > nowMs && c.protected_until <= nowMs + withinMs,
    )
    .map(cloneCityDoc);
}

function buildMemoryCityLifecycleMethods(
  db: MemoryDatabase,
): Pick<
  CityRepository,
  | 'releaseEndedCitySlotAndPlayer'
  | 'markCitySummaryEnded'
  | 'updateCityEndProgress'
  | 'markCityHistory'
  | 'renameCityTransaction'
  | 'updateCitySnapshotAvatar'
  | 'registerCityVisitSnapshot'
  | 'purgeHistoryCityData'
  | 'listBorderPairsPaginated'
  | 'reconcileBorderPairCities'
> {
  return {
    releaseEndedCitySlotAndPlayer: (input) =>
      Promise.resolve(releaseEndedCitySlotAndPlayerInMemory(db, input)),
    markCitySummaryEnded: (cityId) => {
      markCitySummaryEndedInMemory(db, cityId);
      return Promise.resolve();
    },
    updateCityEndProgress: (cityId, patch) => {
      updateCityEndProgressInMemory(db, cityId, patch);
      return Promise.resolve();
    },
    markCityHistory: (cityId) => {
      markCityHistoryInMemory(db, cityId);
      return Promise.resolve();
    },
    renameCityTransaction: (input) => Promise.resolve(renameCityInMemory(db, input)),
    updateCitySnapshotAvatar: (cityId, avatarId) => {
      const snapshot = db.citySnapshots.get(cityId);
      if (snapshot) snapshot.avatar_id = avatarId;
      return Promise.resolve();
    },
    registerCityVisitSnapshot: (input) =>
      Promise.resolve(registerCityVisitSnapshotInMemory(db, input)),
    purgeHistoryCityData: (cityId) => Promise.resolve(purgeHistoryCityDataInMemory(db, cityId)),
    listBorderPairsPaginated: (limit, afterId) =>
      Promise.resolve(listBorderPairsPaginatedInMemory(db, limit, afterId)),
    reconcileBorderPairCities: (pairId, expectedVersion, cityA, cityB) =>
      Promise.resolve(reconcileBorderPairCitiesInMemory(db, pairId, expectedVersion, cityA, cityB)),
  };
}

function buildMemoryCityBorderRepoMethods(
  db: MemoryDatabase,
): Pick<
  CityRepository,
  | 'listDueBorderPairs'
  | 'listRunningBorderPairs'
  | 'updateBorderPairSystemTx'
  | 'releaseEndedCitySlotAndPlayer'
  | 'markCitySummaryEnded'
  | 'updateCityEndProgress'
  | 'markCityHistory'
  | 'renameCityTransaction'
  | 'updateCitySnapshotAvatar'
  | 'registerCityVisitSnapshot'
  | 'purgeHistoryCityData'
  | 'listBorderPairsPaginated'
  | 'reconcileBorderPairCities'
  | 'listActiveCitiesWithBankruptDeadlineBefore'
  | 'listActiveCitiesWithProtectionEndingSoon'
  | 'markCityBankruptNotified'
  | 'markBorderPortNotified'
> {
  return {
    listDueBorderPairs: (nowMs, limit) =>
      Promise.resolve(listDueBorderPairsInMemory(db, nowMs, limit)),
    listRunningBorderPairs: (maxDueAt) =>
      Promise.resolve(listRunningBorderPairsInMemory(db, maxDueAt)),
    updateBorderPairSystemTx: (input) => Promise.resolve(updateBorderPairSystemInMemory(db, input)),
    ...buildMemoryCityLifecycleMethods(db),
    listActiveCitiesWithBankruptDeadlineBefore: (maxDeadlineMs, nowMs) =>
      Promise.resolve(listBankruptCitiesInMemory(db, maxDeadlineMs, nowMs)),
    listActiveCitiesWithProtectionEndingSoon: (nowMs, withinMs) =>
      Promise.resolve(listProtectionEndingCitiesInMemory(db, nowMs, withinMs)),
    markCityBankruptNotified: (cityId) => {
      const city = db.cities.get(cityId);
      if (city) city.bankrupt_notified = true;
      return Promise.resolve();
    },
    markBorderPortNotified: (input) => {
      markBorderPortNotifiedInMemory(db, input);
      return Promise.resolve();
    },
  };
}

function listCitySummariesByRegionInMemory(db: MemoryDatabase, regionId: string): CitySummaryDoc[] {
  return Array.from(db.citySummaries.values())
    .filter((s) => s.region_id === regionId && !s.ended)
    .sort((a, b) => a.city_id.localeCompare(b.city_id))
    .map(cloneRecord);
}

function listBorderPairsByRegionInMemory(db: MemoryDatabase, regionId: string): BorderPairDoc[] {
  const prefix = `${regionId}_`;
  return Array.from(db.borderPairs.values())
    .filter(
      (p) =>
        p.region_a === regionId ||
        p.region_b === regionId ||
        p.slot_a.startsWith(prefix) ||
        p.slot_b.startsWith(prefix),
    )
    .map(cloneRecord);
}

function incrementCityTollPendingInMemory(
  db: MemoryDatabase,
  cityId: string,
  deltaAmount: number,
  gameDate: number,
): void {
  const delta = Math.trunc(deltaAmount);
  if (delta <= 0) return;
  const targetGameDate = Math.trunc(gameDate);
  const inbox = db.cityInboxes.get(cityId);
  if (!inbox || inbox.toll_upto >= targetGameDate) return;
  inbox.toll_pending += delta;
  inbox.toll_upto = targetGameDate;
}

function countActiveCitiesWithForeignGatewayInMemory(
  db: MemoryDatabase,
  regionIds: readonly string[],
): number {
  if (regionIds.length === 0) return 0;
  const regionSet = new Set(regionIds);
  let count = 0;
  for (const summary of db.citySummaries.values()) {
    if (regionSet.has(summary.region_id) && hasForeignGatewayInSummary(summary)) {
      count += 1;
    }
  }
  return count;
}

function listSyncAuditsInTimeRangeInMemory(
  db: MemoryDatabase,
  input: ListSyncAuditsInTimeRangeInput,
): SyncAuditCostRef[] {
  const maxLimit = Math.max(1, Math.trunc(input.limit));
  return Array.from(db.syncAudits.values())
    .filter(
      (doc) =>
        doc.updated_at >= input.startMs &&
        doc.updated_at < input.endMs &&
        (input.afterId === undefined || doc.id > input.afterId),
    )
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map((doc) => ({ id: doc.id, city_id: doc.city_id, checks: doc.checks }));
}

function listOnlineRegionIdsInMemory(
  db: MemoryDatabase,
  regionIds: readonly string[],
  nowMs: number,
): string[] {
  if (regionIds.length === 0) return [];
  const targetSet = new Set(regionIds);
  const online = new Set<string>();
  for (const summary of db.citySummaries.values()) {
    if (targetSet.has(summary.region_id) && !summary.ended && summary.online_until > nowMs) {
      online.add(summary.region_id);
    }
  }
  return Array.from(online);
}

function buildMemoryCitySettlementRepoMethods(
  db: MemoryDatabase,
): Pick<
  CityRepository,
  | 'listCitySummariesByRegion'
  | 'listBorderPairsByRegion'
  | 'incrementCityTollPending'
  | 'countActiveCitiesWithForeignGateway'
  | 'listSyncAuditsInTimeRange'
  | 'listOnlineRegionIds'
> {
  return {
    listCitySummariesByRegion: (regionId) =>
      Promise.resolve(listCitySummariesByRegionInMemory(db, regionId)),
    listBorderPairsByRegion: (regionId) =>
      Promise.resolve(listBorderPairsByRegionInMemory(db, regionId)),
    incrementCityTollPending: (cityId, deltaAmount, gameDate) => {
      incrementCityTollPendingInMemory(db, cityId, deltaAmount, gameDate);
      return Promise.resolve();
    },
    countActiveCitiesWithForeignGateway: (regionIds) =>
      Promise.resolve(countActiveCitiesWithForeignGatewayInMemory(db, regionIds)),
    listSyncAuditsInTimeRange: (input) =>
      Promise.resolve(listSyncAuditsInTimeRangeInMemory(db, input)),
    listOnlineRegionIds: (regionIds, nowMs) =>
      Promise.resolve(listOnlineRegionIdsInMemory(db, regionIds, nowMs)),
  };
}

function buildMemoryCityQueryMethods(
  db: MemoryDatabase,
): Pick<
  CityRepository,
  | 'findCityById'
  | 'findCitiesByIds'
  | 'listCitiesByPlayer'
  | 'listCitiesByPlayerIds'
  | 'listCitiesByRegion'
  | 'listHistoryCitiesByPlayers'
  | 'findCitySummary'
  | 'findCitySummariesByIds'
  | 'findCityInbox'
  | 'findBorderPairById'
  | 'listBorderPairsByCity'
  | 'findCitySnapshotsByIds'
> {
  return {
    findCityById: (cityId) => {
      const found = db.cities.get(cityId);
      return Promise.resolve(found ? cloneCityDoc(found) : null);
    },
    findCitiesByIds: (cityIds) => Promise.resolve(listCitiesByIdsInMemory(db, cityIds)),
    listCitiesByPlayer: (playerId) => Promise.resolve(listCitiesByPlayerInMemory(db, playerId)),
    listCitiesByPlayerIds: (playerIds) =>
      Promise.resolve(listCitiesByPlayerIdsInMemory(db, playerIds)),
    listCitiesByRegion: (regionId) => Promise.resolve(listCitiesByRegionInMemory(db, regionId)),
    listHistoryCitiesByPlayers: (playerIds) =>
      Promise.resolve(listHistoryCitiesByPlayersInMemory(db, playerIds)),
    findCitySummary: (cityId) => Promise.resolve(cloneFromMap(db.citySummaries, cityId)),
    findCitySummariesByIds: (cityIds) =>
      Promise.resolve(listCitySummariesByIdsInMemory(db, cityIds)),
    findCityInbox: (cityId) => Promise.resolve(cloneFromMap(db.cityInboxes, cityId)),
    findBorderPairById: (pairId) => Promise.resolve(cloneFromMap(db.borderPairs, pairId)),
    listBorderPairsByCity: (cityId) => Promise.resolve(listBorderPairsByCityInMemory(db, cityId)),
    findCitySnapshotsByIds: (cityIds) =>
      Promise.resolve(listCitySnapshotsByIdsInMemory(db, cityIds)),
  };
}

/** 内存版 city 仓储：完整支持开新城事务、盖章同步、边界接口原子事务、地区结算摘要与城市结束。 */
export function createMemoryCityRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): CityRepository {
  return {
    ...buildMemoryCityQueryMethods(db),
    createCityTransaction: (input) => Promise.resolve(runCreateCityTxInMemory(db, input)),
    updateCitySessionIfActive: (cityId, sessionId, sessionAt) =>
      Promise.resolve(updateCitySessionIfActiveInMemory(db, cityId, sessionId, sessionAt)),
    updateCitySessionAt: (cityId, sessionAt) => {
      updateCitySessionAtInMemory(db, cityId, sessionAt);
      return Promise.resolve();
    },
    markHistoryCitiesEndSeen: (playerId, seenAt) => {
      markHistoryEndSeenInMemory(db, playerId, seenAt);
      return Promise.resolve();
    },
    backfillBorderPairCity: (pairId, slotId, cityId) =>
      Promise.resolve(backfillBorderInMemory(db, pairId, slotId, cityId)),
    deliverMoveInMailIdempotent: (mail, neighborCityId) =>
      Promise.resolve(deliverMailInMemory(db, mail, neighborCityId)),
    upsertCitySnapshotIfNewer: (snapshot, expectedSyncSeq) =>
      Promise.resolve(upsertCitySnapshotIfNewerInMemory(db, snapshot, expectedSyncSeq)),
    stampCitySync: (input) => Promise.resolve(stampCityInMemory(db, input)),
    markLastBatchPostCommitDone: (cityId, expectedSyncSeq) =>
      Promise.resolve(markPostCommitDoneInMemory(db, cityId, expectedSyncSeq)),
    applyBorderPairMutationTx: (input) =>
      Promise.resolve(applyBorderPairMutationInMemory(db, input)),
    cancelBorderConstructionTx: (input) =>
      Promise.resolve(cancelBorderConstructionInMemory(db, input)),
    upsertCitySummaryConditional: (summary, expectedSyncSeq) =>
      Promise.resolve(upsertCitySummaryInMemory(db, summary, expectedSyncSeq)),
    recordSyncAudit: (delta) => {
      recordSyncAuditInMemory(db, delta);
      return Promise.resolve();
    },
    beginCityEndTransaction: (cityId, reason, nowMs, borderExpiryGuard) =>
      Promise.resolve(beginCityEndInMemory(db, cityId, reason, nowMs, borderExpiryGuard)),
    ...buildMemoryCityBorderRepoMethods(db),
    ...buildMemoryCitySettlementRepoMethods(db),
    upgradeCityLevelTransaction: (input) => Promise.resolve(upgradeCityLevelInMemory(db, input)),
    incrementCityMailVersion: (cityId) =>
      Promise.resolve(incrementCityMailVersionInMemory(db, cityId)),
  };
}
