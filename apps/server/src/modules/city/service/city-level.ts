import type { LevelUpResult } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, canCityLevelUp } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, isCityEndedOrEnding } from '../../shared';
import type {
  CityDoc,
  CityRepository,
  UpgradeCityLevelTxResult,
} from '../repository/city-repository';

export interface LevelUpDeps {
  repository: CityRepository;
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

function assertCityReadyForLevelUp(city: CityDoc | null, input: LevelUpInput): CityDoc {
  if (city?.player_id !== input.player.id) {
    throw new AppError('NOT_FOUND', '城市不存在');
  }
  if (isCityEndedOrEnding(city)) {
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

function unwrapUpgradeOutcome(
  outcome: UpgradeCityLevelTxResult,
  serverTime: number,
): LevelUpResult {
  switch (outcome.status) {
    case 'upgraded':
      return {
        serverTime,
        level: outcome.level,
        xp: outcome.xp,
        xpTotal: outcome.xpTotal,
        rewardGranted: outcome.rewardGranted,
        rewardMoney: outcome.rewardMoney,
        rewardMailId: outcome.rewardMailId,
        mailVersion: outcome.mailVersion,
      };
    case 'not_found':
      throw new AppError('NOT_FOUND', '城市不存在');
    case 'city_ended':
      throw new AppError('CITY_ENDED', '城市已结束');
    case 'session_expired':
      throw new AppError('SESSION_EXPIRED', '在另一台设备上打开了');
    case 'not_eligible':
      throw new AppError('BAD_REQUEST', '当前未满足升级条件');
    case 'level_conflict':
      throw new AppError('SYNC_CONFLICT', '城市等级状态已变更，请重试');
  }
}

/** 联网确认升级：在单事务内原子升级 city.level/sync_seq，并按玩家维度每级仅发一次奖励与站内信。 */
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
  const rewardMoney = BALANCE_CONFIG_V1.money.levelUpRewards[nextLevel - 1] ?? 0;
  const rewardMailId = makeLevelRewardMailId(input.player.id, nextLevel);

  const outcome = await deps.repository.upgradeCityLevelTransaction({
    cityId: city.id,
    playerId: input.player.id,
    expectedLevel: city.level,
    expectedSessionId: input.sessionId,
    rewardMoney,
    rewardMailId,
    nowMs,
  });
  return unwrapUpgradeOutcome(outcome, nowMs);
}

/** 若玩家当前有在用城市，原子递增其 city_inbox.mail_version 并返回新版本；无在用城返回 0。 */
export async function executeBumpPlayerMailVersion(
  deps: Pick<LevelUpDeps, 'repository'>,
  cityId: string | null,
): Promise<number> {
  if (!cityId) return 0;
  const city = await deps.repository.findCityById(cityId);
  if (city?.status !== 'active') return 0;
  return deps.repository.incrementCityMailVersion(city.id);
}

/** 若玩家当前有在用城市，读取其 city_inbox.mail_version；无在用城返回 0。 */
export async function executeGetPlayerMailVersion(
  deps: Pick<LevelUpDeps, 'repository'>,
  cityId: string | null,
): Promise<number> {
  if (!cityId) return 0;
  const [city, inbox] = await Promise.all([
    deps.repository.findCityById(cityId),
    deps.repository.findCityInbox(cityId),
  ]);
  return city?.status === 'active' ? (inbox?.mail_version ?? 0) : 0;
}
