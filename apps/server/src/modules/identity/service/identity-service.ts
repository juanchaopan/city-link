import type { EnterResult } from '@city-link/protocol';
import type {
  IdentityRepository,
  NewPlayerRecord,
  OpenidHasher,
  PlayerDoc,
} from '../repository/identity-repository';

const BEIJING_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

export interface IdentityServiceDependencies {
  repository: IdentityRepository;
  hashOpenid: OpenidHasher;
  now: () => number;
}

export interface IdentityService {
  enter(openid: string): Promise<EnterResult>;
}

function beijingCalendarDay(timestampMs: number): number {
  return Math.floor((timestampMs + BEIJING_OFFSET_MS) / DAY_MS);
}

function createInitialPlayerRecord(nowMs: number): NewPlayerRecord {
  return {
    kind: 'human',
    nickname: '',
    avatar_id: 1,
    name_status: 'default',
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
): Promise<void> {
  if (beijingCalendarDay(player.last_online_at) !== beijingCalendarDay(nowMs)) {
    await repository.updateLastOnlineAt(player.id, nowMs);
  }
}

/** 身份模块服务：按 openid 哈希查找或事务建档，并在跨北京时间自然日时刷新活跃时间。 */
export function createIdentityService({
  repository,
  hashOpenid,
  now,
}: IdentityServiceDependencies): IdentityService {
  return {
    async enter(openid) {
      if (openid.trim().length === 0) {
        throw new Error('缺少玩家身份标识');
      }

      const openidHash = hashOpenid(openid);
      const nowMs = now();
      const existing = await repository.findPlayerByOpenidHash(openidHash);
      if (existing) {
        await touchLastOnlineIfDayChanged(repository, existing, nowMs);
        return { playerId: existing.id, serverTime: nowMs };
      }

      const created = await repository.createPlayerWithOpenid(
        openidHash,
        createInitialPlayerRecord(nowMs),
      );
      if (created.created) {
        return { playerId: created.player.id, serverTime: nowMs };
      }

      const raced = await repository.findPlayerByOpenidHash(openidHash);
      if (!raced) {
        throw new Error('玩家映射已存在但读取玩家档案失败');
      }
      await touchLastOnlineIfDayChanged(repository, raced, nowMs);
      return { playerId: raced.id, serverTime: nowMs };
    },
  };
}
