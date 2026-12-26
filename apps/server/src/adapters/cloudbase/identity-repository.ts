import type {
  IdentityRepository,
  NewPlayerRecord,
  PlayerDoc,
} from '../../modules/identity/repository/identity-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
} from './db';

const PLAYER_COLLECTION = 'player';
const PLAYER_OPENID_COLLECTION = 'player_openid';
const MAX_REWARD_FLAG_RETRIES = 3;

interface PlayerOpenidRecord {
  _id: string;
  player_id: string;
}

interface StoredPlayerRecord extends Omit<
  NewPlayerRecord,
  'privacy_version' | 'privacy_agreed_at' | 'levels_rewarded'
> {
  _id: string;
  privacy_version?: number;
  privacy_agreed_at?: number | null;
  levels_rewarded?: number[];
}

function toPlayerDoc(record: StoredPlayerRecord): PlayerDoc {
  const { _id, ...fields } = record;
  return {
    id: _id,
    ...fields,
    privacy_version: fields.privacy_version ?? 0,
    privacy_agreed_at: fields.privacy_agreed_at ?? null,
    levels_rewarded: Array.isArray(fields.levels_rewarded) ? [...fields.levels_rewarded] : [],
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

async function claimPlayerLevelRewardFlagInCloudbase(
  playerId: string,
  level: number,
): Promise<boolean> {
  const db = getDatabase();
  for (let attempt = 0; attempt < MAX_REWARD_FLAG_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const player = await getDocOrNull<StoredPlayerRecord>(
          tx.collection(PLAYER_COLLECTION).doc(playerId),
        );
        if (!player) {
          throw new Error('玩家档案不存在');
        }
        const rewarded = Array.isArray(player.levels_rewarded) ? player.levels_rewarded : [];
        if (rewarded.includes(level)) {
          return false;
        }
        await tx
          .collection(PLAYER_COLLECTION)
          .doc(playerId)
          .update({ data: { levels_rewarded: [...rewarded, level] } });
        return true;
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_REWARD_FLAG_RETRIES) {
        throw error;
      }
    }
  }
  return false;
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
    claimPlayerLevelRewardFlag: claimPlayerLevelRewardFlagInCloudbase,
  };
}
