import type { LevelUpResult } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  canCityLevelUp,
  capDisplayXp,
  updateXpLevelMilestones,
} from '@city-link/sim';
import type { IdentityService, PlayerDoc } from '../../identity';
import type { OpsService } from '../../ops';
import { AppError } from '../../shared';
import type { TradeService } from '../../trade';
import type { CityDoc, CityRepository } from '../repository/city-repository';

export interface LevelUpDeps {
  repository: CityRepository;
  identity: IdentityService;
  ops: OpsService;
  trade: TradeService;
  now: () => number;
}

export interface LevelUpInput {
  player: PlayerDoc;
  cityId: string;
  sessionId: string;
}

function makeLevelRewardMailId(playerId: string, level: number): string {
  return `level_reward_${playerId}_${String(level)}`;
}

async function classifyLevelUpConflict(
  repository: CityRepository,
  cityId: string,
  sessionId: string,
): Promise<never> {
  const latest = await repository.findCityById(cityId);
  if (latest?.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (latest.session_id !== sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  throw new AppError('SYNC_CONFLICT', '城市等级状态已变更，请重试');
}

function assertCityReadyForLevelUp(city: CityDoc | null, input: LevelUpInput): CityDoc {
  if (city?.player_id !== input.player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (city.status !== 'active') {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  if (city.session_id !== input.sessionId) {
    throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
  }
  if (!canCityLevelUp(city.level, city.xp_total)) {
    throw new AppError('BAD_REQUEST', '当前未满足升级条件');
  }
  return city;
}

async function grantFirstTimeLevelReward(
  deps: LevelUpDeps,
  params: { playerId: string; cityId: string; nextLevel: number; nowMs: number },
): Promise<{
  rewardGranted: boolean;
  rewardMoney: number;
  rewardMailId: string | null;
  mailVersion: number;
}> {
  const { playerId, cityId, nextLevel, nowMs } = params;
  const claimedFlag = await deps.identity.claimLevelRewardFlag(playerId, nextLevel);
  if (!claimedFlag) {
    const inbox = await deps.repository.findCityInbox(cityId);
    return {
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: inbox?.mail_version ?? 0,
    };
  }

  const rewardMoney = BALANCE_CONFIG_V1.money.levelUpRewards[nextLevel - 1] ?? 0;
  const mailId = makeLevelRewardMailId(playerId, nextLevel);
  await deps.trade.createLevelReward({
    mailId,
    playerId,
    cityId,
    level: nextLevel,
    money: rewardMoney,
    nowMs,
  });
  await deps.ops.createMail({
    id: mailId,
    player_id: playerId,
    city_id: cityId,
    category: 'pending',
    kind: 'level_reward',
    payload: { level: nextLevel, money: rewardMoney },
    created_at: nowMs,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  });
  const mailVersion = await deps.repository.incrementCityMailVersion(cityId);
  return {
    rewardGranted: true,
    rewardMoney,
    rewardMailId: mailId,
    mailVersion,
  };
}

/** 联网确认升级：按当前等级条件更新 city.level，并按玩家维度每级仅发一次奖励与站内信。 */
export async function executeLevelUp(
  deps: LevelUpDeps,
  input: LevelUpInput,
): Promise<LevelUpResult> {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }

  const loaded = await deps.repository.findCityById(input.cityId);
  const city = assertCityReadyForLevelUp(loaded, input);
  const nowMs = deps.now();
  const nextLevel = city.level + 1;
  const nextXp = capDisplayXp(city.xp_total, nextLevel);
  const nextXpLevelAt = updateXpLevelMilestones(city.xp_level_at ?? [], city.xp_total, nowMs);

  const upgraded = await deps.repository.upgradeCityLevelConditional({
    cityId: city.id,
    expectedLevel: city.level,
    expectedSessionId: input.sessionId,
    nextLevel,
    nextXp,
    xpLevelAt: nextXpLevelAt,
  });
  if (!upgraded) {
    return classifyLevelUpConflict(deps.repository, city.id, input.sessionId);
  }

  const rewardOutcome = await grantFirstTimeLevelReward(deps, {
    playerId: input.player.id,
    cityId: city.id,
    nextLevel,
    nowMs,
  });
  return {
    serverTime: nowMs,
    level: nextLevel,
    xp: nextXp,
    xpTotal: city.xp_total,
    ...rewardOutcome,
  };
}

async function resolveActivePlayerCityId(
  deps: Pick<LevelUpDeps, 'identity' | 'repository'>,
  playerId: string,
): Promise<string | null> {
  const player = await deps.identity.findPlayerById(playerId);
  if (!player?.city_id) return null;
  const city = await deps.repository.findCityById(player.city_id);
  return city?.status === 'active' ? city.id : null;
}

/** 若玩家当前有在用城市，原子递增其 city_inbox.mail_version 并返回新版本；无在用城返回 0。 */
export async function executeBumpPlayerMailVersion(
  deps: Pick<LevelUpDeps, 'identity' | 'repository'>,
  playerId: string,
): Promise<number> {
  const cityId = await resolveActivePlayerCityId(deps, playerId);
  if (!cityId) return 0;
  return deps.repository.incrementCityMailVersion(cityId);
}

/** 若玩家当前有在用城市，读取其 city_inbox.mail_version；无在用城返回 0。 */
export async function executeGetPlayerMailVersion(
  deps: Pick<LevelUpDeps, 'identity' | 'repository'>,
  playerId: string,
): Promise<number> {
  const cityId = await resolveActivePlayerCityId(deps, playerId);
  if (!cityId) return 0;
  const inbox = await deps.repository.findCityInbox(cityId);
  return inbox?.mail_version ?? 0;
}
