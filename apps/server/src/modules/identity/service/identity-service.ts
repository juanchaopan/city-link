import {
  pickDefaultAvatarId,
  REQUIRED_PRIVACY_VERSION,
  validateCityName,
  type AccountCompleteConnectGuideResult,
  type AccountDeleteResult,
  type AccountUpdateProfileResult,
  type PrivacyAgreeResult,
} from '@city-link/protocol';
import { AppError, beijingCalendarDay, type IdGenerator } from '../../shared';
import type {
  ContentModerator,
  HumanPlayerCostRef,
  IdentityRepository,
  ListHumanPlayersOnlineInRangeInput,
  ListInactivePlayersInput,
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
  onAvatarUpdated?: (cityId: string, avatarId: number) => Promise<void>;
  onAccountDeleteStarted?: (input: {
    playerId: string;
    cityId: string | null;
    nowMs: number;
  }) => Promise<void>;
}

export interface ResolvedPlayer {
  player: PlayerDoc;
  serverTime: number;
}

export interface UpdateProfileInput {
  player: PlayerDoc;
  openid: string;
  nickname?: string;
  avatarId?: number;
}

export interface IdentityService {
  hashOpenid(openid: string): string;
  resolveOrCreatePlayer(openid: string): Promise<ResolvedPlayer>;
  findPlayerByOpenid(openid: string): Promise<PlayerDoc | null>;
  requireExistingPlayer(openid: string): Promise<PlayerDoc>;
  findPlayerById(playerId: string): Promise<PlayerDoc | null>;
  findPlayersByIds(playerIds: readonly string[]): Promise<PlayerDoc[]>;
  agreePrivacy(openid: string, version: number): Promise<PrivacyAgreeResult>;
  completeConnectGuide(openid: string): Promise<AccountCompleteConnectGuideResult>;
  updateProfile(input: UpdateProfileInput): Promise<AccountUpdateProfileResult>;
  deleteAccount(openid: string): Promise<AccountDeleteResult>;
  checkText(openid: string, text: string): Promise<ModerationOutcome>;
  deleteOpenidMappingsByPlayerId(playerId: string): Promise<number>;
  deletePlayerSocialRecords(playerId: string): Promise<void>;
  deletePlayerById(playerId: string): Promise<void>;
  listInactivePlayers(input: ListInactivePlayersInput): Promise<PlayerDoc[]>;
  listPlayersWithCityId(limit: number, afterId?: string): Promise<PlayerDoc[]>;
  listHumanPlayersOnlineInRange(
    input: ListHumanPlayersOnlineInRangeInput,
  ): Promise<HumanPlayerCostRef[]>;
  listHumanPlayersWithActiveCity(limit: number, afterId?: string): Promise<HumanPlayerCostRef[]>;
  reconcilePlayerCityId(
    playerId: string,
    expectedCityId: string | null,
    nextCityId: string | null,
  ): Promise<boolean>;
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

async function validateAndModerateNickname(
  moderator: ContentModerator,
  openid: string,
  nickname: string,
): Promise<string> {
  const validation = validateCityName(nickname);
  if (!validation.ok) {
    throw new AppError('BAD_REQUEST', '昵称格式不合法');
  }
  const outcome = await moderator.checkText(openid, validation.normalized);
  if (outcome === 'reject') {
    throw new AppError('NAME_REJECTED', '换一个名字');
  }
  if (outcome === 'unavailable') {
    throw new AppError('INTERNAL', '内容安全服务暂不可用，请稍后再试');
  }
  return validation.normalized;
}

function assertValidProfileInput(input: UpdateProfileInput): void {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (input.nickname === undefined && input.avatarId === undefined) {
    throw new AppError('BAD_REQUEST', '至少需要提供昵称或头像之一');
  }
  if (
    input.avatarId !== undefined &&
    (!Number.isInteger(input.avatarId) || input.avatarId < 1 || input.avatarId > 12)
  ) {
    throw new AppError('BAD_REQUEST', '头像编号不合法');
  }
}

async function syncAvatarSnapshotBestEffort(
  onAvatarUpdated: IdentityServiceDependencies['onAvatarUpdated'],
  cityId: string | null,
  avatarId: number | undefined,
): Promise<void> {
  if (avatarId === undefined || !cityId || !onAvatarUpdated) return;
  try {
    await onAvatarUpdated(cityId, avatarId);
  } catch {
    // 快照头像同步失败不阻断资料修改主链路。
  }
}

async function executeUpdateProfile(
  deps: Pick<IdentityServiceDependencies, 'repository' | 'moderator' | 'now' | 'onAvatarUpdated'>,
  input: UpdateProfileInput,
): Promise<AccountUpdateProfileResult> {
  assertValidProfileInput(input);

  const normalizedNickname =
    input.nickname !== undefined
      ? await validateAndModerateNickname(deps.moderator, input.openid, input.nickname)
      : undefined;

  const updated = await deps.repository.updatePlayerProfile({
    playerId: input.player.id,
    ...(normalizedNickname !== undefined
      ? { nickname: normalizedNickname, nameStatus: 'approved' as const }
      : {}),
    ...(input.avatarId !== undefined ? { avatarId: input.avatarId } : {}),
  });
  if (!updated) {
    throw new AppError('NOT_FOUND', '玩家档案不存在');
  }

  await syncAvatarSnapshotBestEffort(deps.onAvatarUpdated, updated.city_id, input.avatarId);
  return {
    serverTime: deps.now(),
    nickname: updated.nickname.length > 0 ? updated.nickname : null,
    nameStatus: updated.name_status,
    avatarId: updated.avatar_id,
  };
}

async function executeCompleteConnectGuide(
  deps: Pick<IdentityServiceDependencies, 'repository' | 'hashOpenid' | 'now'>,
  openid: string,
): Promise<AccountCompleteConnectGuideResult> {
  assertValidOpenid(openid);
  const player = await deps.repository.findPlayerByOpenidHash(deps.hashOpenid(openid));
  if (!player) {
    throw new AppError('UNAUTHORIZED', '玩家尚未进入游戏');
  }
  if (player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (!player.guide_connect_done) {
    await deps.repository.markConnectGuideDone(player.id);
  }
  return { serverTime: deps.now(), guideConnectDone: true };
}

async function executeDeleteAccount(
  deps: Pick<
    IdentityServiceDependencies,
    'repository' | 'hashOpenid' | 'now' | 'onAccountDeleteStarted'
  >,
  openid: string,
): Promise<AccountDeleteResult> {
  assertValidOpenid(openid);
  const openidHash = deps.hashOpenid(openid);
  const nowMs = deps.now();
  const existing = await deps.repository.findPlayerByOpenidHash(openidHash);
  if (!existing || existing.status === 'deleting') {
    return { serverTime: nowMs, deleted: true };
  }
  if (existing.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }

  const txRes = await deps.repository.beginAccountDeleteTransaction({
    openidHash,
    playerId: existing.id,
    nowMs,
  });
  if (txRes.reason === 'restricted') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }
  if (txRes.began && deps.onAccountDeleteStarted) {
    await deps.onAccountDeleteStarted({
      playerId: existing.id,
      cityId: txRes.cityId,
      nowMs,
    });
  }
  return { serverTime: deps.now(), deleted: true };
}

function buildIdentityMaintenanceMethods(
  repository: IdentityRepository,
): Pick<
  IdentityService,
  | 'findPlayerById'
  | 'findPlayersByIds'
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
    findPlayerById: (playerId) => repository.findPlayerById(playerId),
    findPlayersByIds: (playerIds) => repository.findPlayersByIds(playerIds),
    deleteOpenidMappingsByPlayerId: (playerId) =>
      repository.deleteOpenidMappingsByPlayerId(playerId),
    deletePlayerSocialRecords: (playerId) => repository.deletePlayerSocialRecords(playerId),
    deletePlayerById: (playerId) => repository.deletePlayerById(playerId),
    listInactivePlayers: (input) => repository.listInactivePlayers(input),
    listPlayersWithCityId: (limit, afterId) => repository.listPlayersWithCityId(limit, afterId),
    listHumanPlayersOnlineInRange: (input) => repository.listHumanPlayersOnlineInRange(input),
    listHumanPlayersWithActiveCity: (limit, afterId) =>
      repository.listHumanPlayersWithActiveCity(limit, afterId),
    reconcilePlayerCityId: (playerId, expectedCityId, nextCityId) =>
      repository.reconcilePlayerCityId(playerId, expectedCityId, nextCityId),
  };
}

/** 身份模块服务：建档、跨北京时间日刷新活跃时间、隐私同意、资料修改、立即注销与文本内容安全检查。 */
export function createIdentityService(deps: IdentityServiceDependencies): IdentityService {
  const { repository, hashOpenid, moderator, generateId, now } = deps;

  async function resolveOrCreatePlayer(openid: string): Promise<ResolvedPlayer> {
    assertValidOpenid(openid);
    const openidHash = hashOpenid(openid);
    const nowMs = now();
    const existing = await repository.findPlayerByOpenidHash(openidHash);
    if (existing) {
      return {
        player: await touchLastOnlineIfDayChanged(repository, existing, nowMs),
        serverTime: nowMs,
      };
    }
    const created = await repository.createPlayerWithOpenid(
      openidHash,
      createInitialPlayerDoc(generateId(), nowMs),
    );
    if (created.created) return { player: created.player, serverTime: nowMs };

    const raced = await repository.findPlayerByOpenidHash(openidHash);
    if (!raced) throw new Error('玩家映射已存在但读取玩家档案失败');
    return {
      player: await touchLastOnlineIfDayChanged(repository, raced, nowMs),
      serverTime: nowMs,
    };
  }

  return {
    hashOpenid,
    resolveOrCreatePlayer,
    async findPlayerByOpenid(openid) {
      assertValidOpenid(openid);
      return repository.findPlayerByOpenidHash(hashOpenid(openid));
    },
    async requireExistingPlayer(openid) {
      assertValidOpenid(openid);
      const existing = await repository.findPlayerByOpenidHash(hashOpenid(openid));
      if (!existing) throw new AppError('UNAUTHORIZED', '玩家尚未进入游戏');
      return existing;
    },
    async agreePrivacy(openid, version) {
      assertValidOpenid(openid);
      if (version !== REQUIRED_PRIVACY_VERSION) {
        throw new AppError('BAD_REQUEST', '隐私保护指引版本不匹配');
      }
      const { player, serverTime } = await resolveOrCreatePlayer(openid);
      await repository.updatePrivacyAgreement(player.id, version, serverTime);
      return { privacyVersion: version, agreedAt: serverTime, serverTime };
    },
    completeConnectGuide: (openid) => executeCompleteConnectGuide(deps, openid),
    updateProfile: (input) => executeUpdateProfile(deps, input),
    deleteAccount: (openid) => executeDeleteAccount(deps, openid),
    checkText: (openid, text) => moderator.checkText(openid, text),
    ...buildIdentityMaintenanceMethods(repository),
  };
}
