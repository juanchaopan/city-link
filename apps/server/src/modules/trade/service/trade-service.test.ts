import { describe, expect, it } from 'vitest';
import { createMemoryDatabase, type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { buildInitialCityDoc } from '../../city/service/city-bootstrap';
import { createTradeService } from './trade-service';

function seedCityForTrade(db: MemoryDatabase, cityId: string, nowMs: number): void {
  const city = buildInitialCityDoc(
    {
      player: {
        id: 'p1',
        kind: 'human',
        nickname: '青川市',
        avatar_id: 1,
        name_status: 'approved',
        privacy_version: 1,
        privacy_agreed_at: nowMs,
        created_at: nowMs,
        last_online_at: nowMs,
        status: 'active',
        city_id: cityId,
        city_count: 1,
        levels_rewarded: [],
        guide_connect_done: false,
      },
      slotCtx: {
        slot: {
          id: 'c_1_1_1',
          country_id: 'c_1',
          country_seq: 1,
          region_id: 'c_1_1',
          region_seq: 1,
          layout_slot_id: 0,
          x: 0,
          y: 0,
          gx: 0,
          gy: 0,
          seq: 1,
          order_key: 1,
          free: false,
          coastal: false,
          gateway: false,
          confluence: false,
          inland: true,
          gateway_id: null,
          edge: [],
          river_edges: [],
          terrain_ready: true,
          terrain_version: 1,
          terrain_file_id: 'memory://t',
          terrain_score: 80,
          mineral_area: 0,
          edge_buildable: null,
          has_mountain: false,
          has_forest: false,
          has_navigable_river: true,
          city_id: cityId,
          held_by: null,
          held_until: null,
          held_for: null,
        },
        region: {
          id: 'c_1_1',
          country_id: 'c_1',
          country_seq: 1,
          seq: 1,
          layout_region_id: 0,
          name: '第一地区',
          grid_x: 0,
          grid_y: 0,
          climate: 'temperate',
          settle_offset: 0,
          next_settle_at: nowMs,
          state: 'open',
          city_count: 1,
          opened_at: nowMs,
        },
        country: {
          id: 'c_1',
          seq: 1,
          name: '第一国家',
          seed: 123,
          terrain_version: 1,
          clock_origin: nowMs,
          shape: [],
          created_at: nowMs,
        },
      },
      finalName: '青川市',
      nameStatus: 'approved',
      sessionId: 'sess-1',
      nowMs,
    },
    cityId,
  );
  db.cities.set(cityId, city);
  db.cityInboxes.set(cityId, {
    id: cityId,
    city_id: cityId,
    credit_seq: 1,
    ports_version: 0,
    mail_version: 0,
    adjust_flag: false,
    toll_pending: 0,
    toll_upto: 0,
    toll_credited_at: nowMs,
  });
  db.creditCounters.set(cityId, { id: cityId, city_id: cityId, next_seq: 2 });
  db.credits.set(`opening:${cityId}`, {
    id: `opening:${cityId}`,
    city_id: cityId,
    seq: 1,
    source: 'opening',
    source_id: cityId,
    amount: 3_500_000,
    game_date: 0,
    created_at: nowMs,
  });
}

describe('贸易与入账模块（trade）', () => {
  it('原子防重入账保证 seq 连续无空洞，重复 _id 直接返回已有记录且不推进 next_seq', async () => {
    const db = createMemoryDatabase();
    const nowMs = 1_700_000_000_000;
    seedCityForTrade(db, 'p1_1', nowMs);
    const trade = createTradeService({
      repository: createMemoryTradeRepository(db),
      now: () => nowMs,
    });

    const r1 = await trade.grantCredit({
      cityId: 'p1_1',
      source: 'level_reward',
      sourceId: 'mail-lvl-2',
      amount: 1_500_000,
      gameDate: 1,
    });
    expect(r1).toMatchObject({ status: 'created', credit: { seq: 2, amount: 1_500_000 } });

    // 重复同一 source:sourceId -> 不推进 next_seq
    const r1Dup = await trade.grantCredit({
      cityId: 'p1_1',
      source: 'level_reward',
      sourceId: 'mail-lvl-2',
      amount: 1_500_000,
      gameDate: 1,
    });
    expect(r1Dup).toMatchObject({ status: 'existing', credit: { seq: 2 } });
    expect(db.creditCounters.get('p1_1')?.next_seq).toBe(3);

    const r2 = await trade.grantCredit({
      cityId: 'p1_1',
      source: 'ad_money',
      sourceId: 'ad-1',
      amount: 1_200_000,
      gameDate: 1,
    });
    expect(r2).toMatchObject({ status: 'created', credit: { seq: 3 } });
    expect(db.cityInboxes.get('p1_1')?.credit_seq).toBe(3);

    const page = await trade.listCredits('p1_1', 1);
    expect(page.credits.map((c) => c.seq)).toEqual([2, 3]);
    expect(page.latestSeq).toBe(3);
  });

  it('offline_claim 与离线 credit 同事务幂等写入，重跑不重复入账', async () => {
    const db = createMemoryDatabase();
    const nowMs = 1_700_000_000_000;
    seedCityForTrade(db, 'p1_1', nowMs);
    const trade = createTradeService({
      repository: createMemoryTradeRepository(db),
      now: () => nowMs,
    });

    const draft = {
      id: 'p1_1_1700000000000',
      city_id: 'p1_1',
      from_time: 1_700_000_000_000,
      to_time: 1_700_003_600_000,
      cap_hours: 480,
      extra_hours: 240,
      tax_rate_by_class: {
        residential: 'normal' as const,
        commercial: 'normal' as const,
        industrial: 'normal' as const,
        agricultural: 'normal' as const,
      },
      tax_by_class: { residential: 1000, commercial: 500, industrial: 0, agricultural: 0 },
      maintenance: 200,
      tolls_shown: 0,
      total_tax: 1500,
      game_date: 2,
    };

    const first = await trade.createOfflineClaimWithCredit(draft, nowMs, { expectedSyncSeq: 0 });
    expect(first.status).toBe('created');
    const second = await trade.createOfflineClaimWithCredit(draft, nowMs, { expectedSyncSeq: 0 });
    expect(second.status).toBe('existing');
    expect(db.offlineClaims.size).toBe(1);
    expect(db.creditCounters.get('p1_1')?.next_seq).toBe(3);

    // 序号已推进时被 cityGuard 阻断
    const stale = await trade.createOfflineClaimWithCredit(
      { ...draft, id: 'p1_1_999', from_time: 999 },
      nowMs,
      { expectedSyncSeq: 99 },
    );
    expect(stale.status).toBe('stale');
    expect(db.offlineClaims.has('p1_1_999')).toBe(false);
  });

  it('过路费入账写成了才扣 toll_pending，重复执行同一 tollUpto 不重复扣减', async () => {
    const db = createMemoryDatabase();
    const nowMs = 1_700_000_000_000;
    seedCityForTrade(db, 'p1_1', nowMs);
    const inbox = db.cityInboxes.get('p1_1');
    if (inbox) {
      inbox.toll_pending = 5_000;
      inbox.toll_upto = 10;
    }

    const trade = createTradeService({
      repository: createMemoryTradeRepository(db),
      now: () => nowMs + 3_600_000,
    });

    const r1 = await trade.transferTollToCredit({
      cityId: 'p1_1',
      amount: 5_000,
      tollUpto: 10,
      gameDate: 10,
    });
    expect(r1).toMatchObject({ status: 'created', credit: { seq: 2, amount: 5_000 } });
    expect(db.cityInboxes.get('p1_1')?.toll_pending).toBe(0);
    expect(db.cityInboxes.get('p1_1')?.toll_credited_at).toBe(nowMs + 3_600_000);

    // 之后又累计了新的 toll_pending，但重跑旧 tollUpto=10 时因为 credit 已存在，绝不能扣新的 toll_pending
    if (inbox) inbox.toll_pending = 3_000;
    const r2 = await trade.transferTollToCredit({
      cityId: 'p1_1',
      amount: 5_000,
      tollUpto: 10,
      gameDate: 10,
    });
    expect(r2.status).toBe('already_credited');
    expect(db.cityInboxes.get('p1_1')?.toll_pending).toBe(3_000);
  });

  it('执行已确认 ad_grant（加速工程与视频资金）并按北京时间计算今日剩余直接领取次数', async () => {
    const db = createMemoryDatabase();
    const nowMs = Date.UTC(2026, 11, 4, 16, 30, 0); // 北京时间 2026-12-05 00:30
    seedCityForTrade(db, 'p1_1', nowMs);
    db.adGrants.set('ad-speed-1', {
      id: 'ad-speed-1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'speed_up_construction',
      target_id: '101',
      state: 'verified',
      transaction_id: 'tx-1',
      shown_at: nowMs - 5_000,
      verified_at: nowMs - 1_000,
      executed_at: null,
      result: null,
    });
    db.adGrants.set('ad-money-1', {
      id: 'ad-money-1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'video_money',
      target_id: 'p1_1',
      state: 'verified',
      transaction_id: 'tx-2',
      shown_at: nowMs - 4_000,
      verified_at: nowMs - 1_000,
      executed_at: null,
      result: null,
    });
    db.freeGrants.set('p1_video_money_2026-12-05_1', {
      id: 'p1_video_money_2026-12-05_1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'video_money',
      target_id: 'p1_1',
      date: '2026-12-05',
      seq: 1,
    });

    const trade = createTradeService({
      repository: createMemoryTradeRepository(db),
      now: () => nowMs,
    });

    const execRes = await trade.executeConfirmedAdGrants({
      playerId: 'p1',
      cityId: 'p1_1',
      level: 1,
      gameDate: 1,
      cityGuard: { expectedSyncSeq: 0 },
    });
    expect(execRes.aborted).toBe(false);
    expect(execRes.results).toHaveLength(2);
    expect(execRes.results[0]).toMatchObject({
      adGrantId: 'ad-speed-1',
      purpose: 'speed_up_construction',
      speedupSec: 1_800,
    });
    expect(execRes.results[1]).toMatchObject({
      adGrantId: 'ad-money-1',
      purpose: 'video_money',
      creditSeq: 2,
    });

    const speedups = await trade.getConstructionAdSpeedups('p1_1');
    expect(speedups[101]).toBe(1_800);

    const remaining = await trade.getFreeGrantRemaining('p1', nowMs);
    expect(remaining.video_money).toBe(4);
    expect(remaining.speed_up_construction).toBe(5);
  });
});
