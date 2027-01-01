import { SLOTS_PER_REGION } from '@city-link/terrain/codec';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCountryBundle } from '../../modules/world/service/world-country';
import { FakeCloudDatabase, type FakeDbCall } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { createCloudbaseWorldRepository } from './world-repository';

describe('云开发 world 仓储', () => {
  beforeEach(() => {
    fake.reset();
  });

  it('createCountryBundleIdempotent 先写全量子文档再写 country，中途失败重跑可补齐全部缺失文档', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 1_700_000_000_000);

    // 模拟写第 20 个 slot 时中断：country 尚未提交
    let slotAdds = 0;
    fake.onCall = ({ op, collection }) => {
      if (op !== 'add' || collection !== 'slot') return;
      slotAdds += 1;
      if (slotAdds === 20) throw new Error('network reset during slot batch');
    };
    await expect(repo.createCountryBundleIdempotent(bundle)).rejects.toThrow('network reset');
    expect(fake.table('country').has('c_1')).toBe(false);
    expect(fake.table('slot').size).toBeLessThan(bundle.slots.length);

    // 恢复后重跑幂等补齐全部子文档并在最后提交 country
    const added: string[] = [];
    fake.onCall = ({ op, collection }) => {
      if (op === 'add') added.push(collection);
    };
    const res = await repo.createCountryBundleIdempotent(bundle);
    expect(res.created).toBe(true);
    expect(fake.table('country').has('c_1')).toBe(true);
    expect(fake.table('slot').size).toBe(bundle.slots.length);
    expect(fake.table('region').size).toBe(bundle.regions.length);
    expect(fake.table('gateway').size).toBe(bundle.gateways.length);
    expect(added.at(-1)).toBe('country');

    // 再次调用直接命中 country 返回 created=false
    const dup = await repo.createCountryBundleIdempotent(bundle);
    expect(dup.created).toBe(false);
  });

  it('markRegionOpen 先开放 slot.free 再把 region.state 置为 open，中途失败可幂等重跑', async () => {
    const repo = createCloudbaseWorldRepository();
    fake.table('region').set('c_1_1', {
      _id: 'c_1_1',
      state: 'generating',
      opened_at: null,
      city_count: 0,
    });
    fake.table('slot').set('c_1_1_1', {
      _id: 'c_1_1_1',
      region_id: 'c_1_1',
      city_id: null,
      free: false,
    });

    fake.onCall = ({ op, collection }) => {
      if (op === 'update' && collection === 'region') throw new Error('region update timeout');
    };
    await expect(repo.markRegionOpen('c_1_1', 1234)).rejects.toThrow('region update timeout');
    expect(fake.table('slot').get('c_1_1_1')?.free).toBe(true);
    expect(fake.table('region').get('c_1_1')?.state).toBe('generating');

    const calls: FakeDbCall[] = [];
    fake.onCall = (call) => calls.push(call);
    await repo.markRegionOpen('c_1_1', 1234);
    expect(calls).toMatchObject([
      { op: 'updateMany', collection: 'slot' },
      { op: 'update', collection: 'region', id: 'c_1_1' },
    ]);
    expect(fake.table('region').get('c_1_1')).toMatchObject({ state: 'open', opened_at: 1234 });
  });

  it('incrementRegionCityCount 遇到事务冲突自动重试并在达到 SLOTS_PER_REGION 时标记 full', async () => {
    const repo = createCloudbaseWorldRepository();
    fake.table('region').set('c_1_1', {
      _id: 'c_1_1',
      country_id: 'c_1',
      country_seq: 1,
      seq: 1,
      state: 'open',
      city_count: SLOTS_PER_REGION - 1,
    });

    fake.failTransactions(2);
    const updated = await repo.incrementRegionCityCount('c_1_1');
    expect(updated?.city_count).toBe(SLOTS_PER_REGION);
    expect(updated?.state).toBe('full');
  });

  it('findBorderPairsByIds 空数组直接返回且非空使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseWorldRepository();
    const queries: unknown[] = [];
    fake.onCall = ({ where }) => queries.push(where);
    expect(await repo.findBorderPairsByIds([])).toEqual([]);
    expect(queries).toEqual([]);

    fake.table('border_pair').set('a_b', {
      _id: 'a_b',
      slot_a: 'a',
      slot_b: 'b',
      city_a: null,
      city_b: null,
      ports: {},
    });
    fake.table('border_pair').set('b_c', {
      _id: 'b_c',
      slot_a: 'b',
      slot_b: 'c',
      city_a: null,
      city_b: null,
      ports: {},
    });

    const pairs = await repo.findBorderPairsByIds(['a_b', 'b_c', 'missing']);
    expect(pairs).toHaveLength(2);
    expect(queries).toEqual([{ _id: { $in: ['a_b', 'b_c', 'missing'] } }]);
  });

  it('decrementRegionCityCount 把 full 地区降回 open，findGatewayById 与 findGatewaysBySlotId 按口岸查询', async () => {
    const repo = createCloudbaseWorldRepository();
    fake.table('region').set('c_1_1', {
      _id: 'c_1_1',
      country_id: 'c_1',
      country_seq: 1,
      seq: 1,
      state: 'full',
      city_count: SLOTS_PER_REGION,
    });
    const decremented = await repo.decrementRegionCityCount('c_1_1');
    expect(decremented?.city_count).toBe(SLOTS_PER_REGION - 1);
    expect(decremented?.state).toBe('open');

    fake.table('gateway').set('gw_1', {
      _id: 'gw_1',
      country_id: 'c_1',
      region_a: 'c_1_1',
      region_b: 'c_1_2',
      slot_a: 'c_1_1_4',
      slot_b: 'c_1_2_1',
      kind: 'land',
    });
    expect((await repo.findGatewayById('gw_1'))?.id).toBe('gw_1');
    expect(await repo.findGatewayById('missing')).toBeNull();
    expect((await repo.findGatewaysBySlotId('c_1_1_4')).map((g) => g.id)).toEqual(['gw_1']);
    expect((await repo.findGatewaysBySlotId('c_1_2_1')).map((g) => g.id)).toEqual(['gw_1']);
    expect(await repo.findGatewaysBySlotId('c_1_1_1')).toEqual([]);
  });

  it('listCountries、listDueSettlementRegions、claimRegionSettlementLease 原子租约与河网/口岸查询契约', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 10_000);
    await repo.createCountryBundleIdempotent(bundle);

    const countries = await repo.listCountries();
    expect(countries.map((c) => c.id)).toEqual(['c_1']);

    // 将地区 1 标为 open 且到期、地区 2 标为 full 且更早到期、地区 3 保持 generating（不应被查出）
    await repo.markRegionOpen('c_1_1', 10_000, 20_000);
    const reg2 = fake.table('region').get('c_1_2');
    if (reg2) {
      reg2.state = 'full';
      reg2.next_settle_at = 15_000;
    }
    const reg3 = fake.table('region').get('c_1_3');
    if (reg3) {
      reg3.state = 'generating';
      reg3.next_settle_at = 12_000;
    }

    const due = await repo.listDueSettlementRegions(25_000, 10);
    expect(due.map((r) => r.id)).toEqual(['c_1_2', 'c_1_1']);

    // 原子租约：第一次成功推进，第二次用旧 expectedNextSettleAt 必返回 false
    expect(await repo.claimRegionSettlementLease('c_1_1', 20_000, 30_000)).toBe(true);
    expect(fake.table('region').get('c_1_1')?.next_settle_at).toBe(30_000);
    expect(await repo.claimRegionSettlementLease('c_1_1', 20_000, 40_000)).toBe(false);

    // 河网、口岸与全国家 slot 查询
    expect((await repo.findRiverNetworkByCountry('c_1'))?.country_id).toBe('c_1');
    expect((await repo.listGatewaysByCountry('c_1')).length).toBe(bundle.gateways.length);
    expect((await repo.listSlotsByCountry('c_1')).length).toBe(bundle.slots.length);

    // 批量按 IDs 查询（支持空数组与去重分片）
    expect(await repo.findSlotsByIds([])).toEqual([]);
    expect(await repo.findRegionsByIds([])).toEqual([]);
    expect(await repo.findCountriesByIds([])).toEqual([]);
    const batchSlots = await repo.findSlotsByIds(['c_1_1_1', 'c_1_1_2', 'c_1_1_1', 'missing']);
    expect(batchSlots.map((s) => s.id).sort()).toEqual(['c_1_1_1', 'c_1_1_2']);
    const batchRegions = await repo.findRegionsByIds(['c_1_1', 'c_1_2', 'missing']);
    expect(batchRegions.map((r) => r.id).sort()).toEqual(['c_1_1', 'c_1_2']);
    const batchCountries = await repo.findCountriesByIds(['c_1', 'missing']);
    expect(batchCountries.map((c) => c.id)).toEqual(['c_1']);
  });

  it('purgePlayerSlotsAndOffers、过期清理与 slot 对账契约', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 10_000);
    await repo.createCountryBundleIdempotent(bundle);
    await repo.markRegionOpen('c_1_1', 10_000, 20_000);

    // 1. 留位与 slot_offer 清理（按玩家清理 + 按过期时间清理）
    const s1 = fake.table('slot').get('c_1_1_1');
    const s2 = fake.table('slot').get('c_1_1_2');
    if (s1) {
      s1.held_by = 'p1';
      s1.held_until = 50_000;
      s1.held_for = 'start';
    }
    if (s2) {
      s2.held_by = 'p2';
      s2.held_until = 15_000;
      s2.held_for = 'reroll';
    }
    await repo.createSlotOffer({
      id: 'off_p1',
      player_id: 'p1',
      slot_id: 'c_1_1_1',
      offered_at: 10_000,
      expires_at: 50_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });
    await repo.createSlotOffer({
      id: 'off_exp',
      player_id: 'p2',
      slot_id: 'c_1_1_2',
      offered_at: 10_000,
      expires_at: 15_000,
      via_ad_grant_id: null,
      chosen: false,
      invalidated: false,
      replaced_taken: false,
    });

    await repo.purgePlayerSlotsAndOffers('p1');
    expect(fake.table('slot').get('c_1_1_1')?.held_by).toBeNull();
    expect(fake.table('slot_offer').has('off_p1')).toBe(false);

    expect(await repo.deleteExpiredSlotOffers(20_000, 10)).toEqual({ deleted: 1, hasMore: false });
    expect(await repo.clearExpiredSlotHolds(20_000, 10)).toEqual({ cleared: 1, hasMore: false });
    expect(fake.table('slot').get('c_1_1_2')?.held_by).toBeNull();

    // 2. listOccupiedSlotsPaginated 与 reconcileSlotState（释放扣减 region.city_count / 修正 free=false）
    const reg = fake.table('region').get('c_1_1');
    if (reg) {
      reg.city_count = 16;
      reg.state = 'full';
    }
    const freshS1 = fake.table('slot').get('c_1_1_1');
    const freshS2 = fake.table('slot').get('c_1_1_2');
    if (freshS1) {
      freshS1.city_id = 'ghost_c';
      freshS1.free = false;
    }
    if (freshS2) {
      freshS2.city_id = 'live_c';
      freshS2.free = true;
    }
    expect((await repo.listOccupiedSlotsPaginated(10)).map((s) => s.id)).toEqual([
      'c_1_1_1',
      'c_1_1_2',
    ]);
    expect(
      await repo.reconcileSlotState({
        slotId: 'c_1_1_1',
        expectedCityId: 'ghost_c',
        release: true,
      }),
    ).toEqual({ released: true });
    expect(fake.table('slot').get('c_1_1_1')).toMatchObject({ city_id: null, free: true });
    expect(fake.table('region').get('c_1_1')).toMatchObject({ city_count: 15, state: 'open' });

    expect(
      await repo.reconcileSlotState({
        slotId: 'c_1_1_2',
        expectedCityId: 'live_c',
        release: false,
      }),
    ).toEqual({ released: false });
    expect(fake.table('slot').get('c_1_1_2')?.free).toBe(false);
  });

  it('listOpenRegionsByCountry 仅返回 state !== generating 的已开放地区并按 seq 升序', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 10_000);
    await repo.createCountryBundleIdempotent(bundle);
    await repo.markRegionOpen('c_1_1', 10_000, 20_000);
    const reg2 = fake.table('region').get('c_1_2');
    if (reg2) reg2.state = 'full';

    const open = await repo.listOpenRegionsByCountry('c_1');
    expect(open.map((r) => r.id)).toEqual(['c_1_1', 'c_1_2']);
  });

  it('邀请仓储：幂等创建、按邀请人与地区格批量查、原子消费防并发双花、撤销与过期/注销清理', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 10_000);
    await repo.createCountryBundleIdempotent(bundle);
    await repo.markRegionOpen('c_1_1', 10_000, 20_000);

    const inv1 = {
      id: 'CODE00000001',
      code: 'CODE00000001',
      inviter_player_id: 'p1',
      inviter_city_id: 'p1_1',
      target_slot_id: 'c_1_1_2',
      created_at: 10_000,
      expires_at: 50_000,
      used_by: null,
      used_at: null,
      revoked: false,
    };
    const inv2 = {
      id: 'CODE00000002',
      code: 'CODE00000002',
      inviter_player_id: 'p1',
      inviter_city_id: 'p1_1',
      target_slot_id: 'c_1_1_3',
      created_at: 12_000,
      expires_at: 18_000,
      used_by: null,
      used_at: null,
      revoked: false,
    };

    expect(await repo.createInvitation(inv1)).toBe(true);
    expect(await repo.createInvitation(inv1)).toBe(false);
    expect(await repo.createInvitation(inv2)).toBe(true);
    expect(await repo.findInvitationByCode('CODE00000001')).toEqual(inv1);
    expect(await repo.findInvitationByCode('MISSING')).toBeNull();

    // 批量查本地区槽位邀请（空数组不发查询，非空单次 _.in 查询）
    const queries: FakeDbCall[] = [];
    fake.onCall = (c) => queries.push(c);
    expect(await repo.listActiveInvitationsByRegionSlots([], 15_000)).toEqual([]);
    expect(queries).toHaveLength(0);

    const bySlots = await repo.listActiveInvitationsByRegionSlots(
      ['c_1_1_2', 'c_1_1_3', 'c_1_1_2'],
      15_000,
    );
    expect(bySlots.map((i) => i.code)).toEqual(['CODE00000002', 'CODE00000001']);
    expect(queries).toHaveLength(1);
    fake.onCall = null;

    expect((await repo.listActiveInvitationsByInviter('p1', 15_000)).map((i) => i.code)).toEqual([
      'CODE00000002',
      'CODE00000001',
    ]);
    // 过期后自动过滤 inv2
    expect((await repo.listActiveInvitationsByInviter('p1', 20_000)).map((i) => i.code)).toEqual([
      'CODE00000001',
    ]);

    // 原子消费：仅首次成功，第二次并发消费返回 false；过期邀请不可消费
    expect(await repo.tryConsumeInvitation('CODE00000001', 'p_new', 20_000)).toBe(true);
    expect(await repo.tryConsumeInvitation('CODE00000001', 'p_other', 20_500)).toBe(false);
    expect(await repo.tryConsumeInvitation('CODE00000002', 'p_new', 20_000)).toBe(false);

    // 撤销邀请后不可消费
    await repo.createInvitation({
      ...inv1,
      id: 'CODE00000003',
      code: 'CODE00000003',
      target_slot_id: 'c_1_1_4',
    });
    await repo.revokeInvitation('CODE00000003');
    expect(await repo.tryConsumeInvitation('CODE00000003', 'p_new', 20_000)).toBe(false);

    // 单条删除、批量删除与 clearExpiredSlotHolds / tryHoldSlot 邀请留位保护
    await repo.deleteInvitationByCode('CODE00000002');
    expect(await repo.findInvitationByCode('CODE00000002')).toBeNull();
    expect(await repo.deleteExpiredInvitationsBatch(60_000, 10)).toEqual({
      deleted: 2,
      hasMore: false,
    });

    const s2 = fake.table('slot').get('c_1_1_2');
    const s3 = fake.table('slot').get('c_1_1_3');
    const s4 = fake.table('slot').get('c_1_1_4');
    if (s2) {
      s2.held_by = 'p1';
      s2.held_until = 15_000;
      s2.held_for = 'invite';
    }
    if (s3) {
      s3.held_by = 'p1';
      s3.held_until = 15_000;
      s3.held_for = 'reroll';
    }
    if (s4) {
      s4.held_by = 'p1';
      s4.held_until = 80_000;
      s4.held_for = 'invite';
    }
    expect(await repo.clearExpiredSlotHolds(20_000, 10)).toEqual({ cleared: 2, hasMore: false });
    expect(fake.table('slot').get('c_1_1_2')?.held_by).toBeNull();
    expect(fake.table('slot').get('c_1_1_3')?.held_by).toBeNull();
    expect(fake.table('slot').get('c_1_1_4')?.held_by).toBe('p1');

    // 本人已有有效 invite 留位不可被 tryHoldSlot 覆写，且 releaseSlotHold(..., { excludeHeldFor: 'invite' }) 不释放
    expect(
      await repo.tryHoldSlot({
        slotId: 'c_1_1_4',
        playerId: 'p1',
        heldUntil: 90_000,
        heldFor: 'invite',
        nowMs: 20_000,
      }),
    ).toBe(false);
    await repo.releaseSlotHold('c_1_1_4', 'p1', { excludeHeldFor: 'invite' });
    expect(fake.table('slot').get('c_1_1_4')?.held_by).toBe('p1');

    // 注销通过 purgePlayerSlotsAndOffers 释放该玩家所有留位（含 invite）
    await repo.purgePlayerSlotsAndOffers('p1');
    expect(fake.table('slot').get('c_1_1_4')?.held_by).toBeNull();
  });

  it('好友仓储：规范化主键防双发、批量点查去重与条件状态更新强一致', async () => {
    const repo = createCloudbaseWorldRepository();
    const doc = {
      id: 'p_a_p_b',
      player_a: 'p_b',
      player_b: 'p_a',
      status: 'pending' as const,
      requested_by: 'p_b',
      source: 'request' as const,
      requested_at: 10_000,
      decided_at: null,
      cooldown_until: null,
    };

    expect(await repo.tryCreateFriendship(doc)).toBe(true);
    // 反向入参触发同一规范化 _id，并发创建必返回 false
    expect(await repo.tryCreateFriendship({ ...doc, requested_by: 'p_a' })).toBe(false);

    const found = await repo.findFriendship('p_b', 'p_a');
    expect(found).toMatchObject({
      id: 'p_a_p_b',
      player_a: 'p_a',
      player_b: 'p_b',
      status: 'pending',
      requested_by: 'p_b',
    });

    // 条件更新：状态或 expectedRequestedBy 不符必返回 false
    expect(
      await repo.tryUpdateFriendship({
        id: 'p_a_p_b',
        expectedStatus: 'accepted',
        next: { status: 'rejected' },
      }),
    ).toBe(false);
    expect(
      await repo.tryUpdateFriendship({
        id: 'p_a_p_b',
        expectedStatus: 'pending',
        expectedRequestedBy: 'p_a',
        next: { status: 'accepted', decided_at: 12_000 },
      }),
    ).toBe(false);
    expect(
      await repo.tryUpdateFriendship({
        id: 'p_a_p_b',
        expectedStatus: 'pending',
        expectedRequestedBy: 'p_b',
        next: { status: 'accepted', decided_at: 12_000 },
      }),
    ).toBe(true);

    // 按玩家与状态查询 + 批量目标点查（单次 _.in 且跳过本人）
    await repo.tryCreateFriendship({
      id: 'p_a_p_c',
      player_a: 'p_a',
      player_b: 'p_c',
      status: 'rejected',
      requested_by: 'p_a',
      source: 'request',
      requested_at: 11_000,
      decided_at: 11_500,
      cooldown_until: 99_000,
    });
    expect((await repo.listFriendshipsByPlayer('p_a')).map((f) => f.id).sort()).toEqual([
      'p_a_p_b',
      'p_a_p_c',
    ]);
    expect((await repo.listFriendshipsByPlayer('p_b', 'accepted')).map((f) => f.id)).toEqual([
      'p_a_p_b',
    ]);
    expect(await repo.listFriendshipsByPlayer('p_b', 'pending')).toEqual([]);

    const queries: FakeDbCall[] = [];
    fake.onCall = (c) => queries.push(c);
    const batch = await repo.listFriendshipsWithTargets('p_a', ['p_a', 'p_b', 'p_c', 'p_b', 'p_z']);
    expect(batch.map((f) => f.id).sort()).toEqual(['p_a_p_b', 'p_a_p_c']);
    expect(queries).toHaveLength(1);
  });
});
