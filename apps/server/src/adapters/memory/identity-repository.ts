import type {
  IdentityRepository,
  PlayerDoc,
} from '../../modules/identity/repository/identity-repository';

function clonePlayer(player: PlayerDoc): PlayerDoc {
  return {
    ...player,
    levels_rewarded: [...player.levels_rewarded],
  };
}

/** 内存版 identity 仓储，用于浏览器开发后端与单元测试。 */
export function createMemoryIdentityRepository(): IdentityRepository {
  const openidToPlayerId = new Map<string, string>();
  const playersById = new Map<string, PlayerDoc>();
  let nextId = 0;

  return {
    findPlayerByOpenidHash(openidHash) {
      const playerId = openidToPlayerId.get(openidHash);
      if (!playerId) return Promise.resolve(null);
      const player = playersById.get(playerId);
      return Promise.resolve(player ? clonePlayer(player) : null);
    },

    createPlayerWithOpenid(openidHash, player) {
      if (openidToPlayerId.has(openidHash)) {
        return Promise.resolve({ created: false, reason: 'openid_exists' });
      }
      nextId += 1;
      const stored = clonePlayer({ id: `player-${String(nextId)}`, ...player });
      openidToPlayerId.set(openidHash, stored.id);
      playersById.set(stored.id, stored);
      return Promise.resolve({ created: true, player: clonePlayer(stored) });
    },

    updateLastOnlineAt(playerId, lastOnlineAt) {
      const player = playersById.get(playerId);
      if (!player) {
        return Promise.reject(new Error('玩家档案不存在'));
      }
      player.last_online_at = lastOnlineAt;
      return Promise.resolve();
    },
  };
}
