import { describe, expect, it } from 'vitest';
import { buildCountryBundle } from '../../modules/world/service/world-country';
import { createMemoryCityRepository } from './city-repository';
import { createMemoryMailRepository } from './ops-repository';
import { createMemoryDatabase } from './store';
import { createMemoryVerifiedStorage } from './verified-storage';
import { createMemoryWorldRepository } from './world-repository';

describe('内存适配器：邀请、好友、地区地图、好友信件与参观快照临时链接', () => {
  it('WorldRepository 内存实现支持已开放地区、邀请生命周期与好友条件更新', async () => {
    const db = createMemoryDatabase();
    const repo = createMemoryWorldRepository(db);
    const bundle = buildCountryBundle(1, 10_000);
    await repo.createCountryBundleIdempotent(bundle);
    await repo.markRegionOpen('c_1_1', 10_000, 20_000);

    expect((await repo.listOpenRegionsByCountry('c_1')).map((r) => r.id)).toEqual(['c_1_1']);

    // 邀请：创建、重复拒建、批量查、消费防双花、撤销、过期删、留位释放
    const inv = {
      id: 'MEMCODE00001',
      code: 'MEMCODE00001',
      inviter_player_id: 'p1',
      inviter_city_id: 'p1_1',
      target_slot_id: 'c_1_1_2',
      created_at: 10_000,
      expires_at: 50_000,
      used_by: null,
      used_at: null,
      revoked: false,
    };
    expect(await repo.createInvitation(inv)).toBe(true);
    expect(await repo.createInvitation(inv)).toBe(false);
    expect(await repo.findInvitationByCode('MEMCODE00001')).toEqual(inv);
    expect((await repo.listActiveInvitationsByInviter('p1', 20_000)).map((i) => i.code)).toEqual([
      'MEMCODE00001',
    ]);
    expect(
      (await repo.listActiveInvitationsByRegionSlots(['c_1_1_2', 'c_1_1_3'], 20_000)).map(
        (i) => i.code,
      ),
    ).toEqual(['MEMCODE00001']);

    expect(await repo.tryConsumeInvitation('MEMCODE00001', 'p2', 25_000)).toBe(true);
    expect(await repo.tryConsumeInvitation('MEMCODE00001', 'p3', 26_000)).toBe(false);

    await repo.createInvitation({
      ...inv,
      id: 'MEMCODE00002',
      code: 'MEMCODE00002',
      target_slot_id: 'c_1_1_3',
      expires_at: 30_000,
    });
    await repo.revokeInvitation('MEMCODE00002');
    expect(await repo.tryConsumeInvitation('MEMCODE00002', 'p4', 25_000)).toBe(false);
    await repo.deleteInvitationByCode('MEMCODE00002');
    expect(await repo.deleteExpiredInvitationsBatch(60_000, 10)).toEqual({
      deleted: 1,
      hasMore: false,
    });

    const slot2 = db.slots.get('c_1_1_2');
    const slot3 = db.slots.get('c_1_1_3');
    if (slot2) {
      slot2.held_by = 'p1';
      slot2.held_until = 15_000;
      slot2.held_for = 'invite';
    }
    if (slot3) {
      slot3.held_by = 'p1';
      slot3.held_until = 90_000;
      slot3.held_for = 'invite';
    }
    expect(await repo.clearExpiredSlotHolds(20_000, 10)).toEqual({ cleared: 1, hasMore: false });
    expect(slot2?.held_by).toBeNull();
    expect(slot3?.held_by).toBe('p1');

    expect(
      await repo.tryHoldSlot({
        slotId: 'c_1_1_3',
        playerId: 'p1',
        heldUntil: 99_000,
        heldFor: 'invite',
        nowMs: 20_000,
      }),
    ).toBe(false);
    await repo.releaseSlotHold('c_1_1_3', 'p1', { excludeHeldFor: 'invite' });
    expect(slot3?.held_by).toBe('p1');
    await repo.purgePlayerSlotsAndOffers('p1');
    expect(slot3?.held_by).toBeNull();

    // 好友：规范化主键、按玩家与目标批量查、条件更新
    expect(
      await repo.tryCreateFriendship({
        id: 'p_a_p_b',
        player_a: 'p_b',
        player_b: 'p_a',
        status: 'pending',
        requested_by: 'p_b',
        source: 'request',
        requested_at: 10_000,
        decided_at: null,
        cooldown_until: null,
      }),
    ).toBe(true);
    expect(
      await repo.tryCreateFriendship({
        id: 'p_a_p_b',
        player_a: 'p_a',
        player_b: 'p_b',
        status: 'pending',
        requested_by: 'p_a',
        source: 'request',
        requested_at: 10_000,
        decided_at: null,
        cooldown_until: null,
      }),
    ).toBe(false);
    expect(await repo.findFriendship('p_a', 'p_b')).toMatchObject({
      player_a: 'p_a',
      player_b: 'p_b',
    });
    expect(
      await repo.tryUpdateFriendship({
        id: 'p_a_p_b',
        expectedStatus: 'pending',
        expectedRequestedBy: 'p_b',
        next: { status: 'accepted', decided_at: 20_000 },
      }),
    ).toBe(true);
    expect((await repo.listFriendshipsByPlayer('p_a', 'accepted')).map((f) => f.id)).toEqual([
      'p_a_p_b',
    ]);
    expect(
      (await repo.listFriendshipsWithTargets('p_a', ['p_a', 'p_b', 'p_c'])).map((f) => f.id),
    ).toEqual(['p_a_p_b']);
  });

  it('VerifiedDataStorage.getTempFileUrl、MailRepository 好友信件与 CityRepository 地区/批量查内存契约', async () => {
    const db = createMemoryDatabase();
    const storage = createMemoryVerifiedStorage(db);
    const mailRepo = createMemoryMailRepository(db);
    const cityRepo = createMemoryCityRepository(db);

    const visitPath = 'visit/p1_1/7.bin.gz';
    expect(await storage.getTempFileUrl(visitPath)).toBeNull();
    expect(await storage.getTempFileUrl('   ')).toBeNull();
    await storage.write(visitPath, new Uint8Array([9, 8, 7]));
    expect(await storage.getTempFileUrl(visitPath)).toBe(visitPath);

    await mailRepo.upsertFriendRequestMail({
      id: 'friend_req_p1_p2',
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p1' },
      created_at: 1_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    expect(await mailRepo.resolveMailById('friend_req_p1_p2', 'p2', 2_000, 9_000)).toBe(true);
    await mailRepo.upsertFriendRequestMail({
      id: 'friend_req_p1_p2',
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p1' },
      created_at: 5_000,
      read_at: 1_500,
      resolved_at: 2_000,
      expires_at: 9_000,
    });
    expect(db.mails.get('friend_req_p1_p2')).toMatchObject({
      created_at: 5_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    await mailRepo.createMailIdempotent({
      id: 'level_reward_p2_2',
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2 },
      created_at: 1_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    expect(await mailRepo.resolveMailById('level_reward_p2_2', 'p2', 2_000, 9_000)).toBe(false);
    expect(db.mails.get('level_reward_p2_2')?.resolved_at).toBeNull();

    expect(await mailRepo.deleteUnresolvedFriendRequestMailsFrom('p1')).toBe(1);
    expect(db.mails.has('friend_req_p1_p2')).toBe(false);

    expect(await cityRepo.listCitiesByPlayerIds([])).toEqual([]);
    expect(await cityRepo.listCitiesByRegion('c_1_1')).toEqual([]);
  });
});
