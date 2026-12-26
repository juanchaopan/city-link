import {
  pickDefaultAvatarId,
  REQUIRED_PRIVACY_VERSION,
  type PrivacyAgreeResult,
} from '@city-link/protocol';
import { AppError, beijingCalendarDay, type IdGenerator } from '../../shared';
import type {
  ContentModerator,
  IdentityRepository,
  ModerationOutcome,
  OpenidHasher,
  PlayerDoc,
} from '../repository/identity-repository';

export interface IdentityServiceDependencies {
  repository: IdentityRepository;
  hashOpenid: OpenidHasher;
  moderator: ContentModerator;
  generateId: IdGenerator;
  now: () => number;
}

export interface ResolvedPlayer {
  player: PlayerDoc;
  serverTime: number;
}

export interface IdentityService {
  hashOpenid(openid: string): string;
  resolveOrCreatePlayer(openid: string): Promise<ResolvedPlayer>;
  requireExistingPlayer(openid: string): Promise<PlayerDoc>;
  findPlayerById(playerId: string): Promise<PlayerDoc | null>;
  findPlayersByIds(playerIds: readonly string[]): Promise<PlayerDoc[]>;
  agreePrivacy(openid: string, version: number): Promise<PrivacyAgreeResult>;
  checkText(openid: string, text: string): Promise<ModerationOutcome>;
  claimLevelRewardFlag(playerId: string, level: number): Promise<boolean>;
}

function assertValidOpenid(openid: string): void {
  if (openid.trim().length === 0) {
    throw new AppError('UNAUTHORIZED', '缺少玩家身份标识');
  }
}

function createInitialPlayerDoc(playerId: string, nowMs: number): PlayerDoc {
  return {
    id: playerId,
    kind: 'human',
    nickname: '',
    avatar_id: pickDefaultAvatarId(playerId),
    name_status: 'default',
    privacy_version: 0,
    privacy_agreed_at: null,
    created_at: nowMs,
    last_online_at: nowMs,
    status: 'active',
    city_id: null,
    city_count: 0,
    levels_rewarded: [],
    guide_connect_done: false,
  };
}

async function touchLastOnlineIfDayChanged(
  repository: IdentityRepository,
  player: PlayerDoc,
  nowMs: number,
): Promise<PlayerDoc> {
  if (beijingCalendarDay(nowMs) > beijingCalendarDay(player.last_online_at)) {
    await repository.updateLastOnlineAt(player.id, nowMs);
    return { ...player, last_online_at: nowMs };
  }
  return player;
}

/** 身份模块服务：建档、跨北京时间日刷新活跃时间、记录隐私同意与文本内容安全检查。 */
export function createIdentityService({
  repository,
  hashOpenid,
  moderator,
  generateId,
  now,
}: IdentityServiceDependencies): IdentityService {
  async function resolveOrCreatePlayer(openid: string): Promise<ResolvedPlayer> {
    assertValidOpenid(openid);

    const openidHash = hashOpenid(openid);
    const nowMs = now();
    const existing = await repository.findPlayerByOpenidHash(openidHash);
    if (existing) {
      const updated = await touchLastOnlineIfDayChanged(repository, existing, nowMs);
      return { player: updated, serverTime: nowMs };
    }

    const playerDoc = createInitialPlayerDoc(generateId(), nowMs);
    const created = await repository.createPlayerWithOpenid(openidHash, playerDoc);
    if (created.created) {
      return { player: created.player, serverTime: nowMs };
    }

    const raced = await repository.findPlayerByOpenidHash(openidHash);
    if (!raced) {
      throw new Error('玩家映射已存在但读取玩家档案失败');
    }
    const updated = await touchLastOnlineIfDayChanged(repository, raced, nowMs);
    return { player: updated, serverTime: nowMs };
  }

  return {
    hashOpenid,
    resolveOrCreatePlayer,

    async requireExistingPlayer(openid) {
      assertValidOpenid(openid);
      const existing = await repository.findPlayerByOpenidHash(hashOpenid(openid));
      if (!existing) {
        throw new AppError('UNAUTHORIZED', '玩家尚未进入游戏');
      }
      return existing;
    },

    findPlayerById: (playerId) => repository.findPlayerById(playerId),
    findPlayersByIds: (playerIds) => repository.findPlayersByIds(playerIds),

    async agreePrivacy(openid, version) {
      assertValidOpenid(openid);
      if (version !== REQUIRED_PRIVACY_VERSION) {
        throw new AppError('BAD_REQUEST', '隐私保护指引版本不匹配');
      }
      const { player, serverTime } = await resolveOrCreatePlayer(openid);
      await repository.updatePrivacyAgreement(player.id, version, serverTime);
      return {
        privacyVersion: version,
        agreedAt: serverTime,
        serverTime,
      };
    },

    checkText: (openid, text) => moderator.checkText(openid, text),
    claimLevelRewardFlag: (playerId, level) =>
      repository.claimPlayerLevelRewardFlag(playerId, level),
  };
}
