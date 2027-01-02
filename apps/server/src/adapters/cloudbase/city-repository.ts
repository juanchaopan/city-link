import {
  canCityLevelUp,
  capDisplayXp,
  createEmptyXpLevelAt,
  updateXpLevelMilestones,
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
  ListSyncAuditsInTimeRangeInput,
  MailDoc,
  SyncAuditCostRef,
  UpgradeCityLevelTxInput,
  UpgradeCityLevelTxResult,
} from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import { AppError, isCityEndedOrEnding, type ServerMailDoc } from '../../modules/shared';
import type { RewardDoc } from '../../modules/trade/repository/trade-repository';
import type { SlotDoc } from '../../modules/world/repository/world-repository';
import {
  findCitySummariesByIdsInCloudbase,
  findCitySummaryInCloudbase,
  listBorderPairsPaginatedInCloudbase,
  markCitySummaryEndedInCloudbase,
  purgeHistoryCityDataInCloudbase,
  reconcileBorderPairCitiesInCloudbase,
  registerCityVisitSnapshotInCloudbase,
  renameCityInCloudbase,
  updateCityEndProgressInCloudbase,
  updateCitySnapshotAvatarInCloudbase,
} from './city-lifecycle-tx';
import {
  applyBorderPairMutationInCloudbase,
  beginCityEndInCloudbase,
  cancelBorderConstructionInCloudbase,
  countActiveCitiesWithForeignGatewayInCloudbase,
  incrementCityTollPendingInCloudbase,
  listBorderPairsByCityInCloudbase,
  listBorderPairsByRegionInCloudbase,
  listCitySummariesByRegionInCloudbase,
  listDueBorderPairsInCloudbase,
  listRunningBorderPairsInCloudbase,
  markBorderPortNotifiedInCloudbase,
  markCityHistoryInCloudbase,
  markPostCommitDoneInCloudbase,
  recordSyncAuditInCloudbase,
  releaseEndedCitySlotAndPlayerInCloudbase,
  stampCityInCloudbase,
  updateBorderPairSystemInCloudbase,
  upsertCitySnapshotIfNewerInCloudbase,
  upsertCitySummaryInCloudbase,
} from './city-sync-tx';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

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
  allowedInviteHolderPlayerId?: string,
): boolean {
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
    if (player.status !== 'active') {
      return { ok: false, reason: 'ACCOUNT_RESTRICTED' } as const;
    }
    if (player.city_id !== null) {
      return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' } as const;
    }

    const slot = await getDocOrNull<StoredDoc<SlotDoc>>(tx.collection('slot').doc(input.slotId));
    if (isSlotUnavailable(slot, input.playerId, input.nowMs, input.allowedInviteHolderPlayerId)) {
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
  if (latestPlayer && latestPlayer.status !== 'active') {
    return { ok: false, reason: 'ACCOUNT_RESTRICTED' };
  }
  if (latestPlayer && latestPlayer.city_id !== null) {
    return { ok: false, reason: 'PLAYER_ALREADY_HAS_CITY' };
  }
  if (
    isSlotUnavailable(latestSlot, input.playerId, input.nowMs, input.allowedInviteHolderPlayerId)
  ) {
    return { ok: false, reason: 'SLOT_TAKEN' };
  }
  throw new AppError('SYNC_CONFLICT', '建城并发冲突，请重试');
}

async function runCreateCityTxInCloudbase(
  db: CloudbaseDatabase,
  input: CreateCityTxInput,
): Promise<CreateCityTxResult> {
  try {
    return await runWithTxRetries(() => executeSingleCreateCityTx(db, input));
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) {
      return classifyCreateCityConflict(db, input);
    }
    throw error;
  }
}

async function backfillBorderInCloudbase(
  db: CloudbaseDatabase,
  pairId: string,
  slotId: string,
  cityId: string,
): Promise<BorderPairDoc | null> {
  const stored = await getDocOrNull<StoredDoc<BorderPairDoc>>(
    db.collection('border_pair').doc(pairId),
  );
  if (!stored) return null;
  const pair = fromStoredDoc(stored);
  if (pair.slot_a === slotId) {
    await db
      .collection('border_pair')
      .doc(pairId)
      .update({ data: { city_a: cityId } });
    return { ...pair, city_a: cityId };
  }
  if (pair.slot_b === slotId) {
    await db
      .collection('border_pair')
      .doc(pairId)
      .update({ data: { city_b: cityId } });
    return { ...pair, city_b: cityId };
  }
  return null;
}

async function deliverMailInCloudbase(
  db: CloudbaseDatabase,
  mail: MailDoc,
  neighborCityId: string,
): Promise<boolean> {
  return runWithTxRetries(async () => {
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
      if (isDuplicateKeyOrConflictError(error)) {
        const existing = await getDocOrNull<StoredDoc<MailDoc>>(db.collection('mail').doc(mail.id));
        if (existing) return false;
      }
      throw error;
    }
  });
}

const MAX_ID_QUERY_BATCH = 100;

async function findCitiesByIdsInCloudbase(
  db: CloudbaseDatabase,
  cityIds: readonly string[],
): Promise<CityDoc[]> {
  const uniqueIds = Array.from(new Set(cityIds));
  if (uniqueIds.length === 0) return [];
  const results: CityDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const res = await db
      .collection('city')
      .where({ _id: db.command.in(batch) })
      .limit(MAX_ID_QUERY_BATCH)
      .get<StoredDoc<CityDoc>>();
    for (const doc of res.data) {
      results.push(toCityDoc(doc));
    }
  }
  return results;
}

async function updateCitySessionIfActiveInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  sessionId: string,
  sessionAt: number,
): Promise<CityDoc | null> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const stored = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
      if (stored?.status !== 'active') return null;
      await tx
        .collection('city')
        .doc(cityId)
        .update({ data: { session_id: sessionId, session_at: sessionAt } });
      return toCityDoc({ ...stored, session_id: sessionId, session_at: sessionAt });
    }),
  );
}

async function findCityDocInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<CityDoc | null> {
  const doc = await getDocOrNull<StoredDoc<CityDoc>>(db.collection('city').doc(cityId));
  return doc ? toCityDoc(doc) : null;
}

async function listCitiesByWherePaginatedInCloudbase(
  db: CloudbaseDatabase,
  baseWhere: Record<string, unknown>,
): Promise<CityDoc[]> {
  const results: CityDoc[] = [];
  let afterId: string | undefined;
  for (;;) {
    const where: Record<string, unknown> =
      afterId !== undefined ? { ...baseWhere, _id: db.command.gt(afterId) } : baseWhere;
    const res = await db
      .collection('city')
      .where(where)
      .orderBy('_id', 'asc')
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<CityDoc>>();
    for (const doc of res.data) {
      results.push(toCityDoc(doc));
    }
    if (res.data.length < CLOUDBASE_MAX_LIMIT) break;
    const lastId = res.data[res.data.length - 1]?._id;
    if (!lastId || lastId === afterId) break;
    afterId = lastId;
  }
  return results;
}

function listCitiesByPlayerInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<CityDoc[]> {
  return listCitiesByWherePaginatedInCloudbase(db, { player_id: playerId });
}

async function listCitiesByPlayerIdsInCloudbase(
  db: CloudbaseDatabase,
  playerIds: readonly string[],
): Promise<CityDoc[]> {
  const uniqueIds = Array.from(new Set(playerIds));
  if (uniqueIds.length === 0) return [];
  const results: CityDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const page = await listCitiesByWherePaginatedInCloudbase(db, {
      player_id: db.command.in(batch),
    });
    results.push(...page);
  }
  return results;
}

function listCitiesByRegionInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
): Promise<CityDoc[]> {
  return listCitiesByWherePaginatedInCloudbase(db, { region_id: regionId, status: 'active' });
}

async function listHistoryCitiesByPlayersInCloudbase(
  db: CloudbaseDatabase,
  playerIds: readonly string[],
): Promise<CityDoc[]> {
  const uniqueIds = Array.from(new Set(playerIds));
  if (uniqueIds.length === 0) return [];
  const results: CityDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const page = await listCitiesByWherePaginatedInCloudbase(db, {
      player_id: db.command.in(batch),
      status: 'history',
    });
    results.push(...page);
  }
  return results;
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
  const db = getDatabase();
  await db
    .collection('city')
    .where({
      player_id: playerId,
      status: db.command.in(['ending', 'history']),
      end_seen_at: null,
    })
    .update({ data: { end_seen_at: seenAt } });
}

async function findCitySnapshotsByIdsInCloudbase(
  db: CloudbaseDatabase,
  cityIds: readonly string[],
): Promise<readonly CitySnapshotDoc[]> {
  const uniqueIds = Array.from(new Set(cityIds));
  if (uniqueIds.length === 0) return [];
  const results: CitySnapshotDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const res = await db
      .collection('city_snapshot')
      .where({ _id: db.command.in(batch) })
      .limit(MAX_ID_QUERY_BATCH)
      .get<StoredDoc<CitySnapshotDoc>>();
    for (const doc of res.data) {
      results.push(fromStoredDoc(doc));
    }
  }
  return results;
}

function checkCloudbaseUpgradeCity(
  stored: StoredDoc<CityDoc> | null,
  input: UpgradeCityLevelTxInput,
): Exclude<UpgradeCityLevelTxResult, { status: 'upgraded' }> | null {
  if (stored?.player_id !== input.playerId) return { status: 'not_found' };
  if (isCityEndedOrEnding(stored)) return { status: 'city_ended' };
  if (stored.session_id !== input.expectedSessionId) return { status: 'session_expired' };
  if (stored.level !== input.expectedLevel) return { status: 'level_conflict' };
  if (input.expectedSyncSeq !== undefined && stored.sync_seq !== input.expectedSyncSeq) {
    return { status: 'level_conflict' };
  }
  if (!canCityLevelUp(stored.level, stored.xp_total)) return { status: 'not_eligible' };
  return null;
}

async function writeLevelRewardDocsInTx(
  tx: CloudbaseTransaction,
  input: UpgradeCityLevelTxInput,
  nextLevel: number,
  inbox: StoredDoc<CityInboxDoc> | null,
): Promise<number> {
  const existingReward = await getDocOrNull<StoredDoc<RewardDoc>>(
    tx.collection('reward').doc(input.rewardMailId),
  );
  if (!existingReward) {
    const rewardDoc: RewardDoc = {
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
    };
    await tx.collection('reward').add({ data: toStoredDoc(rewardDoc) });
  }

  const existingMail = await getDocOrNull<StoredDoc<ServerMailDoc>>(
    tx.collection('mail').doc(input.rewardMailId),
  );
  if (!existingMail) {
    const mailDoc: ServerMailDoc = {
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
    };
    await tx.collection('mail').add({ data: toStoredDoc(mailDoc) });
  }

  if (!inbox) return 0;
  const nextMailVersion = inbox.mail_version + 1;
  await tx
    .collection('city_inbox')
    .doc(input.cityId)
    .update({ data: { mail_version: nextMailVersion } });
  return nextMailVersion;
}

function computeUpgradedCityPatch(city: CityDoc, nowMs: number) {
  const nextLevel = city.level + 1;
  const nextSyncSeq = city.sync_seq + 1;
  const nextXp = capDisplayXp(city.xp_total, nextLevel);
  const nextXpLevelAt = updateXpLevelMilestones(city.xp_level_at ?? [], city.xp_total, nowMs);
  return { nextLevel, nextSyncSeq, nextXp, nextXpLevelAt };
}

async function grantFirstTimeRewardInTx(params: {
  tx: CloudbaseTransaction;
  input: UpgradeCityLevelTxInput;
  rewarded: readonly number[];
  nextLevel: number;
  inbox: StoredDoc<CityInboxDoc> | null;
}): Promise<number> {
  const { tx, input, rewarded, nextLevel, inbox } = params;
  await tx
    .collection('player')
    .doc(input.playerId)
    .update({ data: { levels_rewarded: [...rewarded, nextLevel] } });
  return writeLevelRewardDocsInTx(tx, input, nextLevel, inbox);
}

function buildUpgradedCityResult(params: {
  city: CityDoc;
  patch: ReturnType<typeof computeUpgradedCityPatch>;
  alreadyRewarded: boolean;
  input: UpgradeCityLevelTxInput;
  mailVersion: number;
}): UpgradeCityLevelTxResult {
  const { city, patch, alreadyRewarded, input, mailVersion } = params;
  return {
    status: 'upgraded',
    level: patch.nextLevel,
    syncSeq: patch.nextSyncSeq,
    xp: patch.nextXp,
    xpTotal: city.xp_total,
    rewardGranted: !alreadyRewarded,
    rewardMoney: alreadyRewarded ? 0 : input.rewardMoney,
    rewardMailId: alreadyRewarded ? null : input.rewardMailId,
    mailVersion,
  };
}

async function applyUpgradeCityLevelInTx(
  tx: CloudbaseTransaction,
  input: UpgradeCityLevelTxInput,
): Promise<UpgradeCityLevelTxResult> {
  const storedCity = await getDocOrNull<StoredDoc<CityDoc>>(
    tx.collection('city').doc(input.cityId),
  );
  const failed = checkCloudbaseUpgradeCity(storedCity, input);
  if (failed || !storedCity) return failed ?? { status: 'not_found' };

  const player = await getDocOrNull<StoredDoc<PlayerDoc>>(
    tx.collection('player').doc(input.playerId),
  );
  if (!player) return { status: 'not_found' };

  const inbox = await getDocOrNull<StoredDoc<CityInboxDoc>>(
    tx.collection('city_inbox').doc(input.cityId),
  );
  const city = toCityDoc(storedCity);
  const patch = computeUpgradedCityPatch(city, input.nowMs);
  await tx
    .collection('city')
    .doc(input.cityId)
    .update({
      data: {
        level: patch.nextLevel,
        sync_seq: patch.nextSyncSeq,
        xp: patch.nextXp,
        xp_level_at: patch.nextXpLevelAt,
      },
    });

  const rewarded = Array.isArray(player.levels_rewarded) ? player.levels_rewarded : [];
  const alreadyRewarded = rewarded.includes(patch.nextLevel);
  const mailVersion = alreadyRewarded
    ? (inbox?.mail_version ?? 0)
    : await grantFirstTimeRewardInTx({ tx, input, rewarded, nextLevel: patch.nextLevel, inbox });

  return buildUpgradedCityResult({ city, patch, alreadyRewarded, input, mailVersion });
}

async function upgradeCityLevelInCloudbase(
  db: CloudbaseDatabase,
  input: UpgradeCityLevelTxInput,
): Promise<UpgradeCityLevelTxResult> {
  try {
    return await runWithTxRetries(() =>
      db.runTransaction((tx) => applyUpgradeCityLevelInTx(tx, input)),
    );
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return { status: 'level_conflict' };
    throw error;
  }
}

async function incrementCityMailVersionInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<number> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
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
    }),
  );
}

async function listBankruptCitiesInCloudbase(
  db: CloudbaseDatabase,
  maxDeadlineMs: number,
  nowMs: number,
): Promise<CityDoc[]> {
  const _ = db.command;
  const res = await db
    .collection('city')
    .where({
      status: 'active',
      bankrupt_deadline: _.and([_.gt(nowMs), _.lte(maxDeadlineMs)]),
    })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CityDoc>>();
  return res.data
    .map(toCityDoc)
    .filter(
      (c) =>
        !c.bankrupt_notified &&
        c.bankrupt_deadline != null &&
        c.bankrupt_deadline > nowMs &&
        c.bankrupt_deadline <= maxDeadlineMs,
    );
}

async function listProtectionEndingCitiesInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  withinMs: number,
): Promise<CityDoc[]> {
  const _ = db.command;
  const res = await db
    .collection('city')
    .where({
      status: 'active',
      protected_until: _.and([_.gt(nowMs), _.lte(nowMs + withinMs)]),
    })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<CityDoc>>();
  return res.data
    .map(toCityDoc)
    .filter((c) => c.protected_until > nowMs && c.protected_until <= nowMs + withinMs);
}

function buildCloudbaseCityBorderRepoMethods(): Pick<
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
      listDueBorderPairsInCloudbase(getDatabase(), nowMs, limit),
    listRunningBorderPairs: (maxDueAt) =>
      listRunningBorderPairsInCloudbase(getDatabase(), maxDueAt),
    updateBorderPairSystemTx: (input) => updateBorderPairSystemInCloudbase(getDatabase(), input),
    releaseEndedCitySlotAndPlayer: (input) =>
      releaseEndedCitySlotAndPlayerInCloudbase(getDatabase(), input),
    markCitySummaryEnded: (cityId) => markCitySummaryEndedInCloudbase(getDatabase(), cityId),
    updateCityEndProgress: (cityId, patch) =>
      updateCityEndProgressInCloudbase(getDatabase(), cityId, patch),
    markCityHistory: (cityId) => markCityHistoryInCloudbase(getDatabase(), cityId),
    renameCityTransaction: (input) => renameCityInCloudbase(getDatabase(), input),
    updateCitySnapshotAvatar: (cityId, avatarId) =>
      updateCitySnapshotAvatarInCloudbase(getDatabase(), cityId, avatarId),
    registerCityVisitSnapshot: (input) =>
      registerCityVisitSnapshotInCloudbase(getDatabase(), input),
    purgeHistoryCityData: (cityId) => purgeHistoryCityDataInCloudbase(getDatabase(), cityId),
    listBorderPairsPaginated: (limit, afterId) =>
      listBorderPairsPaginatedInCloudbase(getDatabase(), limit, afterId),
    reconcileBorderPairCities: (pairId, expectedVersion, cityA, cityB) =>
      reconcileBorderPairCitiesInCloudbase(getDatabase(), pairId, expectedVersion, cityA, cityB),
    listActiveCitiesWithBankruptDeadlineBefore: (maxDeadlineMs, nowMs) =>
      listBankruptCitiesInCloudbase(getDatabase(), maxDeadlineMs, nowMs),
    listActiveCitiesWithProtectionEndingSoon: (nowMs, withinMs) =>
      listProtectionEndingCitiesInCloudbase(getDatabase(), nowMs, withinMs),
    markCityBankruptNotified: (cityId) => updateCityDocFields(cityId, { bankrupt_notified: true }),
    markBorderPortNotified: (input) => markBorderPortNotifiedInCloudbase(getDatabase(), input),
  };
}

async function listSyncAuditsInTimeRangeInCloudbase(
  db: CloudbaseDatabase,
  input: ListSyncAuditsInTimeRangeInput,
): Promise<SyncAuditCostRef[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(input.limit)));
  const where: Record<string, unknown> = {
    updated_at: _.and([_.gte(input.startMs), _.lt(input.endMs)]),
  };
  if (input.afterId !== undefined) where._id = _.gt(input.afterId);
  const res = await db
    .collection('sync_audit')
    .where(where)
    .field({ _id: true, city_id: true, checks: true })
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<{ _id: string; city_id: string; checks: number }>();
  return res.data.map((doc) => ({ id: doc._id, city_id: doc.city_id, checks: doc.checks }));
}

async function listOnlineRegionIdsInCloudbase(
  db: CloudbaseDatabase,
  regionIds: readonly string[],
  nowMs: number,
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(regionIds));
  if (uniqueIds.length === 0) return [];
  const _ = db.command;
  const res = await db
    .collection('city_summary')
    .where({
      region_id: _.in(uniqueIds),
      ended: false,
      online_until: _.gt(nowMs),
    })
    .field({ region_id: true })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<{ region_id: string }>();
  return Array.from(new Set(res.data.map((doc) => doc.region_id)));
}

/** 微信云数据库版 city 仓储：开新城、盖章同步、升级条件更新、边界接口与城市结束全部使用 doc() 事务。 */
export function createCloudbaseCityRepository(): CityRepository {
  return {
    createCityTransaction: (input) => runCreateCityTxInCloudbase(getDatabase(), input),
    findCityById: (cityId) => findCityDocInCloudbase(getDatabase(), cityId),
    findCitiesByIds: (cityIds) => findCitiesByIdsInCloudbase(getDatabase(), cityIds),
    listCitiesByPlayer: (playerId) => listCitiesByPlayerInCloudbase(getDatabase(), playerId),
    listCitiesByPlayerIds: (playerIds) =>
      listCitiesByPlayerIdsInCloudbase(getDatabase(), playerIds),
    listCitiesByRegion: (regionId) => listCitiesByRegionInCloudbase(getDatabase(), regionId),
    listHistoryCitiesByPlayers: (playerIds) =>
      listHistoryCitiesByPlayersInCloudbase(getDatabase(), playerIds),
    findCitySummary: (cityId) => findCitySummaryInCloudbase(getDatabase(), cityId),
    findCitySummariesByIds: (cityIds) => findCitySummariesByIdsInCloudbase(getDatabase(), cityIds),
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
    beginCityEndTransaction: (cityId, reason, nowMs, borderExpiryGuard) =>
      beginCityEndInCloudbase(getDatabase(), cityId, reason, nowMs, borderExpiryGuard),
    ...buildCloudbaseCityBorderRepoMethods(),
    upgradeCityLevelTransaction: (input) => upgradeCityLevelInCloudbase(getDatabase(), input),
    incrementCityMailVersion: (cityId) =>
      incrementCityMailVersionInCloudbase(getDatabase(), cityId),
    listCitySummariesByRegion: (regionId) =>
      listCitySummariesByRegionInCloudbase(getDatabase(), regionId),
    listBorderPairsByRegion: (regionId) =>
      listBorderPairsByRegionInCloudbase(getDatabase(), regionId),
    incrementCityTollPending: (cityId, deltaAmount, gameDate) =>
      incrementCityTollPendingInCloudbase(getDatabase(), cityId, deltaAmount, gameDate),
    countActiveCitiesWithForeignGateway: (regionIds) =>
      countActiveCitiesWithForeignGatewayInCloudbase(getDatabase(), regionIds),
    listSyncAuditsInTimeRange: (input) =>
      listSyncAuditsInTimeRangeInCloudbase(getDatabase(), input),
    listOnlineRegionIds: (regionIds, nowMs) =>
      listOnlineRegionIdsInCloudbase(getDatabase(), regionIds, nowMs),
  };
}
