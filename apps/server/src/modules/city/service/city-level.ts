import type { LevelUpResult } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, canCityLevelUp } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, isCityEndedOrEnding } from '../../shared';
import type { CityDoc, UpgradeCityLevelTxResult } from '../repository/city-repository';
import { recoverPendingPostCommit, type PostCommitDeps } from './city-sync-postcommit';

export type LevelUpDeps = PostCommitDeps;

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

async function loadReadyCityForLevelUp(deps: LevelUpDeps, input: LevelUpInput): Promise<CityDoc> {
  const initial = assertCityReadyForLevelUp(
    await deps.repository.findCityById(input.cityId),
    input,
  );
  const hadPending = await recoverPendingPostCommit(deps, initial);
  if (!hadPending) return initial;
  return assertCityReadyForLevelUp(await deps.repository.findCityById(input.cityId), input);
}

/**
 * 联网确认升级：先补做尚未完成的盖章后写入，再在单事务内按 expectedSyncSeq 原子升级 city.level/sync_seq。
 * 若仅因并发 city.sync 推进了 sync_seq 而发生冲突，补做该次盖章写入后重试一次。
 */
export async function executeLevelUp(
  deps: LevelUpDeps,
  input: LevelUpInput,
): Promise<LevelUpResult> {
  if (input.player.status !== 'active') {
    throw new AppError('ACCOUNT_RESTRICTED', '账号状态受限');
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const city = await loadReadyCityForLevelUp(deps, input);
    const nowMs = deps.now();
    const nextLevel = city.level + 1;
    const rewardMoney = BALANCE_CONFIG_V1.money.levelUpRewards[nextLevel - 1] ?? 0;
    const rewardMailId = makeLevelRewardMailId(input.player.id, nextLevel);

    const outcome = await deps.repository.upgradeCityLevelTransaction({
      cityId: city.id,
      playerId: input.player.id,
      expectedLevel: city.level,
      expectedSessionId: input.sessionId,
      expectedSyncSeq: city.sync_seq,
      rewardMoney,
      rewardMailId,
      nowMs,
    });
    if (outcome.status === 'level_conflict' && attempt === 0) {
      const latest = await deps.repository.findCityById(city.id);
      if (latest?.status === 'active' && latest.level === city.level) {
        continue;
      }
    }
    return unwrapUpgradeOutcome(outcome, nowMs);
  }
  throw new AppError('SYNC_CONFLICT', '城市等级状态已变更，请重试');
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
