import type {
  IdentityRepository,
  PlayerDoc,
} from '../../modules/identity/repository/identity-repository';
import { cloneRecord, createMemoryDatabase, type MemoryDatabase } from './store';

/** 内存版 identity 仓储，用于浏览器开发后端与单元测试。 */
export function createMemoryIdentityRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): IdentityRepository {
  return {
    findPlayerByOpenidHash(openidHash) {
      const playerId = db.playerOpenids.get(openidHash);
      if (!playerId) return Promise.resolve(null);
      const player = db.players.get(playerId);
      return Promise.resolve(player ? cloneRecord(player) : null);
    },

    findPlayerById(playerId) {
      const player = db.players.get(playerId);
      return Promise.resolve(player ? cloneRecord(player) : null);
    },

    findPlayersByIds(playerIds) {
      if (playerIds.length === 0) return Promise.resolve([]);
      const uniqueIds = Array.from(new Set(playerIds));
      return Promise.resolve(
        uniqueIds
          .map((id) => db.players.get(id))
          .filter((player): player is PlayerDoc => player !== undefined)
          .map(cloneRecord),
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
      const player = db.players.get(playerId);
      if (!player) {
        return Promise.reject(new Error('玩家档案不存在'));
      }
      player.last_online_at = lastOnlineAt;
      return Promise.resolve();
    },

    updatePrivacyAgreement(playerId, version, agreedAt) {
      const player = db.players.get(playerId);
      if (!player) {
        return Promise.reject(new Error('玩家档案不存在'));
      }
      player.privacy_version = version;
      player.privacy_agreed_at = agreedAt;
      return Promise.resolve();
    },
  };
}
