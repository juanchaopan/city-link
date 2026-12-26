import type {
  IdentityRepository,
  PlayerDoc,
} from '../../modules/identity/repository/identity-repository';
import { cloneRecord, createMemoryDatabase, type MemoryDatabase } from './store';

function normalizePlayer(player: PlayerDoc): PlayerDoc {
  const cloned = cloneRecord(player);
  cloned.levels_rewarded = Array.isArray(cloned.levels_rewarded) ? cloned.levels_rewarded : [];
  return cloned;
}

function requirePlayerInMemory(db: MemoryDatabase, playerId: string): PlayerDoc {
  const player = db.players.get(playerId);
  if (!player) {
    throw new Error('玩家档案不存在');
  }
  return player;
}

function claimLevelRewardFlagInMemory(
  db: MemoryDatabase,
  playerId: string,
  level: number,
): boolean {
  const player = requirePlayerInMemory(db, playerId);
  if (!Array.isArray(player.levels_rewarded)) {
    player.levels_rewarded = [];
  }
  if (player.levels_rewarded.includes(level)) {
    return false;
  }
  player.levels_rewarded.push(level);
  return true;
}

/** 内存版 identity 仓储，用于浏览器开发后端与单元测试。 */
export function createMemoryIdentityRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): IdentityRepository {
  return {
    findPlayerByOpenidHash(openidHash) {
      const playerId = db.playerOpenids.get(openidHash);
      if (!playerId) return Promise.resolve(null);
      const player = db.players.get(playerId);
      return Promise.resolve(player ? normalizePlayer(player) : null);
    },

    findPlayerById(playerId) {
      const player = db.players.get(playerId);
      return Promise.resolve(player ? normalizePlayer(player) : null);
    },

    findPlayersByIds(playerIds) {
      if (playerIds.length === 0) return Promise.resolve([]);
      const uniqueIds = Array.from(new Set(playerIds));
      return Promise.resolve(
        uniqueIds
          .map((id) => db.players.get(id))
          .filter((player): player is PlayerDoc => player !== undefined)
          .map(normalizePlayer),
      );
    },

    createPlayerWithOpenid(openidHash, player: PlayerDoc) {
      if (db.playerOpenids.has(openidHash)) {
        return Promise.resolve({ created: false, reason: 'openid_exists' });
      }
      const stored = cloneRecord(player);
      db.playerOpenids.set(openidHash, stored.id);
      db.players.set(stored.id, stored);
      return Promise.resolve({ created: true, player: cloneRecord(stored) });
    },

    updateLastOnlineAt(playerId, lastOnlineAt) {
      try {
        requirePlayerInMemory(db, playerId).last_online_at = lastOnlineAt;
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },

    updatePrivacyAgreement(playerId, version, agreedAt) {
      try {
        const player = requirePlayerInMemory(db, playerId);
        player.privacy_version = version;
        player.privacy_agreed_at = agreedAt;
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },

    claimPlayerLevelRewardFlag(playerId, level) {
      try {
        return Promise.resolve(claimLevelRewardFlagInMemory(db, playerId, level));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}
