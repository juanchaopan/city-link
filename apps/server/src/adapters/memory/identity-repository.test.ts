import { describe, expect, it } from 'vitest';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import { createMemoryIdentityRepository } from './identity-repository';
import { createMemoryDatabase } from './store';

function makeSamplePlayer(id: string): PlayerDoc {
  return {
    id,
    kind: 'human',
    nickname: '',
    avatar_id: 3,
    name_status: 'default',
    privacy_version: 1,
    privacy_agreed_at: 1_700_000_000_000,
    created_at: 1_700_000_000_000,
    last_online_at: 1_700_000_000_000,
    status: 'active',
    city_id: null,
    city_count: 0,
    levels_rewarded: [],
    guide_connect_done: false,
  };
}

describe('内存 identity 仓储', () => {
  it('markConnectGuideDone 将 guide_connect_done 置为 true，不存在玩家时抛错', async () => {
    const db = createMemoryDatabase();
    const repo = createMemoryIdentityRepository(db);
    await repo.createPlayerWithOpenid('hash-guide', makeSamplePlayer('p-guide'));

    expect((await repo.findPlayerById('p-guide'))?.guide_connect_done).toBe(false);
    await repo.markConnectGuideDone('p-guide');
    expect((await repo.findPlayerById('p-guide'))?.guide_connect_done).toBe(true);
    expect((await repo.findPlayerByOpenidHash('hash-guide'))?.guide_connect_done).toBe(true);

    await expect(repo.markConnectGuideDone('missing-player')).rejects.toThrow('玩家档案不存在');
  });

  it('读取缺省 guide_connect_done 的存量玩家文档时安全默认返回 false', async () => {
    const db = createMemoryDatabase();
    const repo = createMemoryIdentityRepository(db);
    const legacy = { ...makeSamplePlayer('p-legacy'), city_id: 'p-legacy_1' } as Record<
      string,
      unknown
    >;
    delete legacy.guide_connect_done;
    db.playerOpenids.set('hash-legacy', 'p-legacy');
    db.players.set('p-legacy', legacy as unknown as PlayerDoc);

    const byId = await repo.findPlayerById('p-legacy');
    const byHash = await repo.findPlayerByOpenidHash('hash-legacy');
    const byIds = await repo.findPlayersByIds(['p-legacy']);
    const withCity = await repo.listPlayersWithCityId(10);

    expect(byId?.guide_connect_done).toBe(false);
    expect(byHash?.guide_connect_done).toBe(false);
    expect(byIds[0]?.guide_connect_done).toBe(false);
    expect(withCity[0]?.guide_connect_done).toBe(false);
  });
});
