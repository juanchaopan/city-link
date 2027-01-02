import type {
  BeginAccountDeleteTxInput,
  BeginAccountDeleteTxResult,
  HumanPlayerCostRef,
  IdentityRepository,
  ListHumanPlayersOnlineInRangeInput,
  ListInactivePlayersInput,
  NewPlayerRecord,
  PlayerDoc,
  UpdatePlayerProfileInput,
} from '../../modules/identity/repository/identity-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  getDatabase,
  getDocOrNull,
  isCollectionNotExistError,
  isDocumentNotFoundError,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  type CloudbaseDatabase,
} from './db';

const PLAYER_COLLECTION = 'player';
const PLAYER_OPENID_COLLECTION = 'player_openid';
const JOB_QUEUE_COLLECTION = 'job_queue';

interface PlayerOpenidRecord {
  _id: string;
  player_id: string;
}

interface StoredPlayerRecord extends Omit<
  NewPlayerRecord,
  'privacy_version' | 'privacy_agreed_at' | 'levels_rewarded' | 'guide_connect_done'
> {
  _id: string;
  privacy_version?: number;
  privacy_agreed_at?: number | null;
  levels_rewarded?: number[];
  guide_connect_done?: boolean;
}

function toPlayerDoc(record: StoredPlayerRecord): PlayerDoc {
  const { _id, ...fields } = record;
  return {
    id: _id,
    ...fields,
    privacy_version: fields.privacy_version ?? 0,
    privacy_agreed_at: fields.privacy_agreed_at ?? null,
    levels_rewarded: Array.isArray(fields.levels_rewarded) ? [...fields.levels_rewarded] : [],
    guide_connect_done: Boolean(fields.guide_connect_done),
  };
}

async function findPlayerByHash(openidHash: string): Promise<PlayerDoc | null> {
  const db = getDatabase();
  const mappingResult = await db
    .collection(PLAYER_OPENID_COLLECTION)
    .where({ _id: openidHash })
    .limit(1)
    .get<PlayerOpenidRecord>();
  const mapping = mappingResult.data[0];
  if (!mapping) return null;

  const playerResult = await db
    .collection(PLAYER_COLLECTION)
    .where({ _id: mapping.player_id })
    .limit(1)
    .get<StoredPlayerRecord>();
  const playerRecord = playerResult.data[0];
  return playerRecord ? toPlayerDoc(playerRecord) : null;
}

async function createPlayerTx(
  openidHash: string,
  player: PlayerDoc,
): Promise<{ created: true; player: PlayerDoc } | { created: false; reason: 'openid_exists' }> {
  const { id: playerId, ...fields } = player;
  try {
    await getDatabase().runTransaction(async (transaction) => {
      await transaction.collection(PLAYER_OPENID_COLLECTION).add({
        data: { _id: openidHash, player_id: playerId },
      });
      await transaction.collection(PLAYER_COLLECTION).add({
        data: { _id: playerId, ...fields },
      });
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) {
      return { created: false, reason: 'openid_exists' };
    }
    throw error;
  }
  return { created: true, player: { ...player, levels_rewarded: [...player.levels_rewarded] } };
}

async function updatePlayerProfileInCloudbase(
  db: CloudbaseDatabase,
  input: UpdatePlayerProfileInput,
): Promise<PlayerDoc | null> {
  const patch: Record<string, unknown> = {};
  if (input.nickname !== undefined) patch.nickname = input.nickname;
  if (input.nameStatus !== undefined) patch.name_status = input.nameStatus;
  if (input.avatarId !== undefined) patch.avatar_id = input.avatarId;

  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const current = await getDocOrNull<StoredPlayerRecord>(
        tx.collection(PLAYER_COLLECTION).doc(input.playerId),
      );
      if (!current) return null;
      if (Object.keys(patch).length > 0) {
        await tx.collection(PLAYER_COLLECTION).doc(input.playerId).update({ data: patch });
      }
      return toPlayerDoc({
        ...current,
        ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
        ...(input.nameStatus !== undefined ? { name_status: input.nameStatus } : {}),
        ...(input.avatarId !== undefined ? { avatar_id: input.avatarId } : {}),
      });
    }),
  );
}

async function removeDocIfExists(
  docRef: ReturnType<ReturnType<CloudbaseDatabase['collection']>['doc']>,
): Promise<void> {
  try {
    await docRef.remove();
  } catch (error) {
    if (!isDocumentNotFoundError(error)) throw error;
  }
}

async function beginAccountDeleteInCloudbase(
  db: CloudbaseDatabase,
  input: BeginAccountDeleteTxInput,
): Promise<BeginAccountDeleteTxResult> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const player = await getDocOrNull<StoredPlayerRecord>(
        tx.collection(PLAYER_COLLECTION).doc(input.playerId),
      );
      if (!player || player.status === 'deleting') {
        return { began: false, cityId: null };
      }
      if (player.status !== 'active') {
        return { began: false, cityId: null, reason: 'restricted' };
      }
      const mapping = await getDocOrNull<PlayerOpenidRecord>(
        tx.collection(PLAYER_OPENID_COLLECTION).doc(input.openidHash),
      );
      if (mapping?.player_id === input.playerId) {
        await removeDocIfExists(tx.collection(PLAYER_OPENID_COLLECTION).doc(input.openidHash));
      }
      await tx
        .collection(PLAYER_COLLECTION)
        .doc(input.playerId)
        .update({ data: { status: 'deleting' } });

      const jobId = `account_delete_${input.playerId}`;
      const existingJob = await getDocOrNull<Record<string, unknown>>(
        tx.collection(JOB_QUEUE_COLLECTION).doc(jobId),
      );
      if (!existingJob) {
        await tx.collection(JOB_QUEUE_COLLECTION).add({
          data: {
            _id: jobId,
            kind: 'account_delete',
            key: input.playerId,
            step: 0,
            state: 'pending',
            payload: { playerId: input.playerId, cursor: { phase: 'city_end' } },
            lease_until: 0,
            owner: null,
            retries: 0,
            updated_at: input.nowMs,
          },
        });
      }
      return { began: true, cityId: player.city_id ?? null };
    }),
  );
}

async function removeOptionalCollectionWhere(
  db: CloudbaseDatabase,
  collection: string,
  where: Record<string, unknown>,
): Promise<void> {
  try {
    await db.collection(collection).where(where).remove();
  } catch (error) {
    if (!isCollectionNotExistError(error)) throw error;
  }
}

async function listInactivePlayersInCloudbase(
  db: CloudbaseDatabase,
  input: ListInactivePlayersInput,
): Promise<PlayerDoc[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(input.limit)));
  const where: Record<string, unknown> = {
    status: 'active',
    last_online_at: _.lte(input.lastOnlineAtLte),
  };
  if (input.requireActiveCity) {
    where.city_id = _.neq(null);
  }
  if (input.afterId !== undefined) {
    where._id = _.gt(input.afterId);
  }
  const res = await db
    .collection(PLAYER_COLLECTION)
    .where(where)
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<StoredPlayerRecord>();
  return res.data.map(toPlayerDoc);
}

async function listPlayersWithCityIdInCloudbase(
  db: CloudbaseDatabase,
  limit: number,
  afterId?: string,
): Promise<PlayerDoc[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  const where: Record<string, unknown> = { city_id: _.neq(null) };
  if (afterId !== undefined) where._id = _.gt(afterId);
  const res = await db
    .collection(PLAYER_COLLECTION)
    .where(where)
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<StoredPlayerRecord>();
  return res.data.map(toPlayerDoc);
}

async function listHumanPlayersOnlineInRangeInCloudbase(
  db: CloudbaseDatabase,
  input: ListHumanPlayersOnlineInRangeInput,
): Promise<HumanPlayerCostRef[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(input.limit)));
  const where: Record<string, unknown> = {
    kind: 'human',
    last_online_at: _.and([_.gte(input.startMs), _.lt(input.endMs)]),
  };
  if (input.afterId !== undefined) where._id = _.gt(input.afterId);
  const res = await db
    .collection(PLAYER_COLLECTION)
    .where(where)
    .field({ _id: true, city_id: true })
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<{ _id: string; city_id: string | null }>();
  return res.data.map((doc) => ({ id: doc._id, city_id: doc.city_id ?? null }));
}

async function listHumanPlayersWithActiveCityInCloudbase(
  db: CloudbaseDatabase,
  limit: number,
  afterId?: string,
): Promise<HumanPlayerCostRef[]> {
  const _ = db.command;
  const maxLimit = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  const where: Record<string, unknown> = { kind: 'human', city_id: _.neq(null) };
  if (afterId !== undefined) where._id = _.gt(afterId);
  const res = await db
    .collection(PLAYER_COLLECTION)
    .where(where)
    .field({ _id: true, city_id: true })
    .orderBy('_id', 'asc')
    .limit(maxLimit)
    .get<{ _id: string; city_id: string | null }>();
  return res.data.map((doc) => ({ id: doc._id, city_id: doc.city_id ?? null }));
}

async function reconcilePlayerCityIdInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  expectedCityId: string | null,
  nextCityId: string | null,
): Promise<boolean> {
  const res = await db
    .collection(PLAYER_COLLECTION)
    .where({ _id: playerId, city_id: expectedCityId })
    .update({ data: { city_id: nextCityId } });
  return (res.stats?.updated ?? 0) > 0;
}

function buildCloudbaseIdentityLifecycleMethods(): Pick<
  IdentityRepository,
  | 'updatePlayerProfile'
  | 'beginAccountDeleteTransaction'
  | 'deleteOpenidMappingsByPlayerId'
  | 'deletePlayerSocialRecords'
  | 'deletePlayerById'
  | 'listInactivePlayers'
  | 'listPlayersWithCityId'
  | 'listHumanPlayersOnlineInRange'
  | 'listHumanPlayersWithActiveCity'
  | 'reconcilePlayerCityId'
> {
  return {
    updatePlayerProfile: (input) => updatePlayerProfileInCloudbase(getDatabase(), input),
    beginAccountDeleteTransaction: (input) => beginAccountDeleteInCloudbase(getDatabase(), input),
    async deleteOpenidMappingsByPlayerId(playerId) {
      const res = await getDatabase()
        .collection(PLAYER_OPENID_COLLECTION)
        .where({ player_id: playerId })
        .remove();
      return res.stats?.removed ?? 0;
    },
    async deletePlayerSocialRecords(playerId) {
      const db = getDatabase();
      await Promise.all([
        removeOptionalCollectionWhere(db, 'friendship', { player_a: playerId }),
        removeOptionalCollectionWhere(db, 'friendship', { player_b: playerId }),
        removeOptionalCollectionWhere(db, 'invitation', { inviter_player_id: playerId }),
        removeOptionalCollectionWhere(db, 'invitation', { used_by: playerId }),
      ]);
    },
    async deletePlayerById(playerId) {
      await getDatabase().collection(PLAYER_COLLECTION).where({ _id: playerId }).remove();
    },
    listInactivePlayers: (input) => listInactivePlayersInCloudbase(getDatabase(), input),
    listPlayersWithCityId: (limit, afterId) =>
      listPlayersWithCityIdInCloudbase(getDatabase(), limit, afterId),
    listHumanPlayersOnlineInRange: (input) =>
      listHumanPlayersOnlineInRangeInCloudbase(getDatabase(), input),
    listHumanPlayersWithActiveCity: (limit, afterId) =>
      listHumanPlayersWithActiveCityInCloudbase(getDatabase(), limit, afterId),
    reconcilePlayerCityId: (playerId, expectedCityId, nextCityId) =>
      reconcilePlayerCityIdInCloudbase(getDatabase(), playerId, expectedCityId, nextCityId),
  };
}

/** 微信云数据库版 identity 仓储：使用事务写入 player_openid 与 player 集合。 */
export function createCloudbaseIdentityRepository(): IdentityRepository {
  return {
    findPlayerByOpenidHash: findPlayerByHash,
    async findPlayerById(playerId) {
      const result = await getDatabase()
        .collection(PLAYER_COLLECTION)
        .where({ _id: playerId })
        .limit(1)
        .get<StoredPlayerRecord>();
      return result.data[0] ? toPlayerDoc(result.data[0]) : null;
    },
    async findPlayersByIds(playerIds) {
      if (playerIds.length === 0) return [];
      const uniqueIds = Array.from(new Set(playerIds));
      const db = getDatabase();
      const result = await db
        .collection(PLAYER_COLLECTION)
        .where({ _id: db.command.in(uniqueIds) })
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredPlayerRecord>();
      return result.data.map(toPlayerDoc);
    },
    createPlayerWithOpenid: createPlayerTx,
    async updateLastOnlineAt(playerId, lastOnlineAt) {
      await getDatabase()
        .collection(PLAYER_COLLECTION)
        .doc(playerId)
        .update({ data: { last_online_at: lastOnlineAt } });
    },
    async updatePrivacyAgreement(playerId, version, agreedAt) {
      await getDatabase()
        .collection(PLAYER_COLLECTION)
        .doc(playerId)
        .update({ data: { privacy_version: version, privacy_agreed_at: agreedAt } });
    },
    async markConnectGuideDone(playerId) {
      await getDatabase()
        .collection(PLAYER_COLLECTION)
        .doc(playerId)
        .update({ data: { guide_connect_done: true } });
    },
    ...buildCloudbaseIdentityLifecycleMethods(),
  };
}
