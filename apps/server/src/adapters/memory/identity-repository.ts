import type {
  BeginAccountDeleteTxInput,
  BeginAccountDeleteTxResult,
  HumanPlayerCostRef,
  IdentityRepository,
  ListHumanPlayersOnlineInRangeInput,
  ListInactivePlayersInput,
  PlayerDoc,
  UpdatePlayerProfileInput,
} from '../../modules/identity/repository/identity-repository';
import { cloneRecord, compareByIdAsc, createMemoryDatabase, type MemoryDatabase } from './store';

function normalizePlayer(player: PlayerDoc): PlayerDoc {
  const cloned = cloneRecord(player);
  cloned.levels_rewarded = Array.isArray(cloned.levels_rewarded) ? cloned.levels_rewarded : [];
  cloned.guide_connect_done = Boolean((cloned as Partial<PlayerDoc>).guide_connect_done);
  return cloned;
}

function requirePlayerInMemory(db: MemoryDatabase, playerId: string): PlayerDoc {
  const player = db.players.get(playerId);
  if (!player) {
    throw new Error('玩家档案不存在');
  }
  return player;
}

function updatePlayerProfileInMemory(
  db: MemoryDatabase,
  input: UpdatePlayerProfileInput,
): PlayerDoc | null {
  const player = db.players.get(input.playerId);
  if (!player) return null;
  if (input.nickname !== undefined) player.nickname = input.nickname;
  if (input.nameStatus !== undefined) player.name_status = input.nameStatus;
  if (input.avatarId !== undefined) player.avatar_id = input.avatarId;
  return normalizePlayer(player);
}

function beginAccountDeleteInMemory(
  db: MemoryDatabase,
  input: BeginAccountDeleteTxInput,
): BeginAccountDeleteTxResult {
  const player = db.players.get(input.playerId);
  if (!player || player.status === 'deleting') {
    return { began: false, cityId: null };
  }
  if (player.status !== 'active') {
    return { began: false, cityId: null, reason: 'restricted' };
  }
  if (db.playerOpenids.get(input.openidHash) === input.playerId) {
    db.playerOpenids.delete(input.openidHash);
  }
  player.status = 'deleting';
  const jobId = `account_delete_${player.id}`;
  if (!db.jobs.has(jobId)) {
    db.jobs.set(jobId, {
      id: jobId,
      kind: 'account_delete',
      key: player.id,
      step: 0,
      state: 'pending',
      payload: { playerId: player.id, cursor: { phase: 'city_end' } },
      lease_until: 0,
      owner: null,
      retries: 0,
      updated_at: input.nowMs,
    });
  }
  return { began: true, cityId: player.city_id };
}

function deleteOpenidMappingsInMemory(db: MemoryDatabase, playerId: string): number {
  let deleted = 0;
  for (const [hash, mappedPlayerId] of db.playerOpenids.entries()) {
    if (mappedPlayerId === playerId) {
      db.playerOpenids.delete(hash);
      deleted += 1;
    }
  }
  return deleted;
}

function deleteSocialRecordsInMemory(db: MemoryDatabase, playerId: string): void {
  for (const [id, doc] of db.friendships.entries()) {
    if (doc.player_a === playerId || doc.player_b === playerId) {
      db.friendships.delete(id);
    }
  }
  for (const [id, doc] of db.invitations.entries()) {
    if (doc.inviter_player_id === playerId || doc.used_by === playerId) {
      db.invitations.delete(id);
    }
  }
}

function listInactivePlayersInMemory(
  db: MemoryDatabase,
  input: ListInactivePlayersInput,
): PlayerDoc[] {
  const maxLimit = Math.max(1, Math.trunc(input.limit));
  return Array.from(db.players.values())
    .filter((p) => {
      if (p.status !== 'active') return false;
      if (p.last_online_at > input.lastOnlineAtLte) return false;
      if (input.requireActiveCity && p.city_id === null) return false;
      if (input.afterId !== undefined && p.id <= input.afterId) return false;
      return true;
    })
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map(normalizePlayer);
}

function listPlayersWithCityIdInMemory(
  db: MemoryDatabase,
  limit: number,
  afterId?: string,
): PlayerDoc[] {
  const maxLimit = Math.max(1, Math.trunc(limit));
  return Array.from(db.players.values())
    .filter((p) => p.city_id !== null && (afterId === undefined || p.id > afterId))
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map(normalizePlayer);
}

function listHumanPlayersOnlineInRangeInMemory(
  db: MemoryDatabase,
  input: ListHumanPlayersOnlineInRangeInput,
): HumanPlayerCostRef[] {
  const maxLimit = Math.max(1, Math.trunc(input.limit));
  return Array.from(db.players.values())
    .filter(
      (p) =>
        p.kind === 'human' &&
        p.last_online_at >= input.startMs &&
        p.last_online_at < input.endMs &&
        (input.afterId === undefined || p.id > input.afterId),
    )
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map((p) => ({ id: p.id, city_id: p.city_id }));
}

function listHumanPlayersWithActiveCityInMemory(
  db: MemoryDatabase,
  limit: number,
  afterId?: string,
): HumanPlayerCostRef[] {
  const maxLimit = Math.max(1, Math.trunc(limit));
  return Array.from(db.players.values())
    .filter(
      (p) => p.kind === 'human' && p.city_id !== null && (afterId === undefined || p.id > afterId),
    )
    .sort(compareByIdAsc)
    .slice(0, maxLimit)
    .map((p) => ({ id: p.id, city_id: p.city_id }));
}

function reconcilePlayerCityIdInMemory(
  db: MemoryDatabase,
  playerId: string,
  expectedCityId: string | null,
  nextCityId: string | null,
): boolean {
  const player = db.players.get(playerId);
  if (player?.city_id !== expectedCityId) return false;
  player.city_id = nextCityId;
  return true;
}

function buildMemoryIdentityLifecycleMethods(
  db: MemoryDatabase,
): Pick<
  IdentityRepository,
  | 'markConnectGuideDone'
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
    markConnectGuideDone(playerId) {
      try {
        requirePlayerInMemory(db, playerId).guide_connect_done = true;
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    updatePlayerProfile: (input) => Promise.resolve(updatePlayerProfileInMemory(db, input)),
    beginAccountDeleteTransaction: (input) =>
      Promise.resolve(beginAccountDeleteInMemory(db, input)),
    deleteOpenidMappingsByPlayerId: (playerId) =>
      Promise.resolve(deleteOpenidMappingsInMemory(db, playerId)),
    deletePlayerSocialRecords: (playerId) => {
      deleteSocialRecordsInMemory(db, playerId);
      return Promise.resolve();
    },
    deletePlayerById: (playerId) => {
      db.players.delete(playerId);
      return Promise.resolve();
    },
    listInactivePlayers: (input) => Promise.resolve(listInactivePlayersInMemory(db, input)),
    listPlayersWithCityId: (limit, afterId) =>
      Promise.resolve(listPlayersWithCityIdInMemory(db, limit, afterId)),
    listHumanPlayersOnlineInRange: (input) =>
      Promise.resolve(listHumanPlayersOnlineInRangeInMemory(db, input)),
    listHumanPlayersWithActiveCity: (limit, afterId) =>
      Promise.resolve(listHumanPlayersWithActiveCityInMemory(db, limit, afterId)),
    reconcilePlayerCityId: (playerId, expectedCityId, nextCityId) =>
      Promise.resolve(reconcilePlayerCityIdInMemory(db, playerId, expectedCityId, nextCityId)),
  };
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
      const stored = normalizePlayer(player);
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

    ...buildMemoryIdentityLifecycleMethods(db),
  };
}
