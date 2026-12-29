import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockCloudState {
  tables: Map<string, Map<string, Record<string, unknown>>>;
  files: Map<string, Buffer>;
  inboxUpdateCount: number;
  lastOrderBy: { field: string; order: string } | null;
}

const mockCloud: MockCloudState = vi.hoisted(() => ({
  tables: new Map(),
  files: new Map(),
  inboxUpdateCount: 0,
  lastOrderBy: null,
}));

function getTable(name: string): Map<string, Record<string, unknown>> {
  let table = mockCloud.tables.get(name);
  if (!table) {
    table = new Map();
    mockCloud.tables.set(name, table);
  }
  return table;
}

function matchWhereValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected !== 'object' || expected === null) return actual === expected;
  if ('$gt' in expected)
    return typeof actual === 'number' && actual > (expected as { $gt: number }).$gt;
  if ('$lt' in expected)
    return typeof actual === 'number' && actual < (expected as { $lt: number }).$lt;
  if ('$lte' in expected)
    return typeof actual === 'number' && actual <= (expected as { $lte: number }).$lte;
  if ('$in' in expected) return (expected as { $in: unknown[] }).$in.includes(actual);
  return actual === expected;
}

function matchWhere(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  return Object.entries(cond).every(([k, v]) => matchWhereValue(doc[k], v));
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    uploadFile: ({ cloudPath, fileContent }: { cloudPath: string; fileContent: Buffer }) => {
      const fileID = `cloud://env/${cloudPath}`;
      mockCloud.files.set(fileID, Buffer.from(fileContent));
      return Promise.resolve({ fileID });
    },
    downloadFile: ({ fileID }: { fileID: string }) => {
      const content = mockCloud.files.get(fileID);
      if (!content) return Promise.reject(new Error('FILE_NOT_FOUND'));
      return Promise.resolve({ fileContent: Buffer.from(content) });
    },
    deleteFile: ({ fileList }: { fileList: string[] }) => {
      for (const fileID of fileList) mockCloud.files.delete(fileID);
      return Promise.resolve({ fileList });
    },
    database: () => ({
      command: {
        gt: (v: unknown) => ({ $gt: v }),
        lt: (v: unknown) => ({ $lt: v }),
        lte: (v: unknown) => ({ $lte: v }),
        in: (v: readonly unknown[]) => ({ $in: v }),
        inc: (delta: number) => ({ $inc: delta }),
      },
      collection: (name: string) => ({
        where: (cond: Record<string, unknown>) => {
          let orderField = 'seq';
          let orderDir: 'asc' | 'desc' = 'asc';
          let limitCount = 1000;
          const query = {
            field: () => query,
            orderBy: (field: string, order: 'asc' | 'desc') => {
              orderField = field;
              orderDir = order;
              mockCloud.lastOrderBy = { field, order };
              return query;
            },
            limit: (max: number) => {
              limitCount = max;
              return query;
            },
            get: () => {
              const data = Array.from(getTable(name).values())
                .filter((d) => matchWhere(d, cond))
                .sort((a, b) => {
                  const diff = Number(a[orderField] ?? 0) - Number(b[orderField] ?? 0);
                  return orderDir === 'desc' ? -diff : diff;
                })
                .slice(0, limitCount)
                .map((d) => ({ ...d }));
              return Promise.resolve({ data });
            },
            update: ({ data }: { data: Record<string, unknown> }) => {
              const table = getTable(name);
              let updated = 0;
              for (const doc of table.values()) {
                if (matchWhere(doc, cond)) {
                  Object.assign(doc, data);
                  updated += 1;
                }
              }
              return Promise.resolve({ stats: { updated } });
            },
            remove: () => {
              const table = getTable(name);
              let removed = 0;
              for (const [id, d] of Array.from(table.entries())) {
                if (matchWhere(d, cond)) {
                  table.delete(id);
                  removed += 1;
                }
              }
              return Promise.resolve({ stats: { removed } });
            },
          };
          return query;
        },
        doc: (id: string) => ({
          get: () => {
            const doc = getTable(name).get(id);
            if (!doc) return Promise.reject(new Error('document does not exist'));
            return Promise.resolve({ data: { ...doc } });
          },
          set: ({ data }: { data: Record<string, unknown> }) => {
            getTable(name).set(id, { _id: id, ...data });
            return Promise.resolve({ stats: { updated: 1 } });
          },
        }),
        add: ({ data }: { data: Record<string, unknown> }) => {
          const id = String(data._id);
          if (getTable(name).has(id)) {
            return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
          }
          getTable(name).set(id, { ...data });
          return Promise.resolve({ _id: id });
        },
      }),
      runTransaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> =>
        run({
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => {
                const doc = getTable(name).get(id);
                if (!doc) return Promise.reject(new Error('document does not exist'));
                return Promise.resolve({ data: { ...doc } });
              },
              update: ({ data }: { data: Record<string, unknown> }) => {
                if (name === 'city_inbox') {
                  mockCloud.inboxUpdateCount += 1;
                }
                const doc = getTable(name).get(id);
                if (doc) Object.assign(doc, data);
                return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
              },
            }),
            add: ({ data }: { data: Record<string, unknown> }) => {
              const id = String(data._id);
              if (getTable(name).has(id)) {
                return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
              }
              getTable(name).set(id, { ...data });
              return Promise.resolve({ _id: id });
            },
          }),
        }),
    }),
  },
}));

import type { OfflineClaimDoc, RewardDoc } from '../../modules/trade/repository/trade-repository';
import { registerTradeAdContractTests } from '../../testing/trade-ad-contract-suite';
import type { TradeAdContractHarness } from '../../testing/trade-ad-harness';
import { createCloudbaseTradeRepository } from './trade-repository';
import { createCloudbaseVerifiedStorage } from './verified-storage';

describe('云开发 trade 仓储与已核数据云存储', () => {
  beforeEach(() => {
    mockCloud.tables.clear();
    mockCloud.files.clear();
    mockCloud.inboxUpdateCount = 0;
    mockCloud.lastOrderBy = null;
  });

  it('云开发入账保证防重且 seq 连续，过路费仅首次入账成功时扣减 toll_pending，受 cityGuard 保护', async () => {
    const repo = createCloudbaseTradeRepository();
    getTable('city').set('p1_1', { _id: 'p1_1', status: 'active', sync_seq: 1 });
    getTable('credit_counter').set('p1_1', { _id: 'p1_1', city_id: 'p1_1', next_seq: 2 });
    getTable('city_inbox').set('p1_1', {
      _id: 'p1_1',
      city_id: 'p1_1',
      credit_seq: 1,
      toll_pending: 4_000,
      toll_upto: 5,
      toll_credited_at: 0,
    });

    // 1. 正常防重入账
    const g1 = await repo.grantCreditIdempotent({
      cityId: 'p1_1',
      source: 'ad_money',
      sourceId: 'ad-1',
      amount: 1_200_000,
      gameDate: 1,
      nowMs: 1_000,
    });
    expect(g1).toMatchObject({ status: 'created', credit: { seq: 2 } });

    const g1Dup = await repo.grantCreditIdempotent({
      cityId: 'p1_1',
      source: 'ad_money',
      sourceId: 'ad-1',
      amount: 1_200_000,
      gameDate: 1,
      nowMs: 1_000,
    });
    expect(g1Dup).toMatchObject({ status: 'existing', credit: { seq: 2 } });
    expect(getTable('credit_counter').get('p1_1')?.next_seq).toBe(3);

    // 2. 过路费入账写成了才扣 toll_pending（且单事务仅更新一次 city_inbox），重复执行不扣
    mockCloud.inboxUpdateCount = 0;
    const t1 = await repo.transferTollToCredit({
      cityId: 'p1_1',
      amount: 4_000,
      tollUpto: 5,
      gameDate: 5,
      nowMs: 2_000,
      cityGuard: { expectedSyncSeq: 1 },
    });
    expect(t1).toMatchObject({ status: 'created', credit: { seq: 3, amount: 4_000 } });
    expect(mockCloud.inboxUpdateCount).toBe(1);
    expect(getTable('city_inbox').get('p1_1')?.toll_pending).toBe(0);

    const inbox = getTable('city_inbox').get('p1_1');
    if (inbox) inbox.toll_pending = 2_500;
    const t1Dup = await repo.transferTollToCredit({
      cityId: 'p1_1',
      amount: 4_000,
      tollUpto: 5,
      gameDate: 5,
      nowMs: 3_000,
      cityGuard: { expectedSyncSeq: 1 },
    });
    expect(t1Dup.status).toBe('already_credited');
    expect(getTable('city_inbox').get('p1_1')?.toll_pending).toBe(2_500);

    // 3. cityGuard 优先于 amount <= 0 检查：旧 syncSeq 即使 amount=0 也返回 stale（与内存适配器一致）
    const staleZero = await repo.transferTollToCredit({
      cityId: 'p1_1',
      amount: 0,
      tollUpto: 6,
      gameDate: 6,
      nowMs: 4_000,
      cityGuard: { expectedSyncSeq: 0 },
    });
    expect(staleZero.status).toBe('stale');

    // 4. listCredits 升序返回，且分页截断时 latestSeq 取 counter/inbox 最大值不漏拉
    const pageLimit1 = await repo.listCredits('p1_1', 1, 1);
    expect(pageLimit1.credits.map((c) => c.seq)).toEqual([2]);
    expect(pageLimit1.latestSeq).toBe(3);

    // 当 inbox.credit_seq 落后于 credit_counter 时仍取 (next_seq - 1)
    if (inbox) inbox.credit_seq = 1;
    const pageFromCounter = await repo.listCredits('p1_1', 1, 1);
    expect(pageFromCounter.latestSeq).toBe(3);

    // 5. listVerifiedAdGrants 按 shown_at 升序返回
    getTable('ad_grant').set('ad-late', {
      _id: 'ad-late',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'video_money',
      target_id: 'p1_1',
      state: 'verified',
      shown_at: 2_000,
    });
    getTable('ad_grant').set('ad-early', {
      _id: 'ad-early',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'video_money',
      target_id: 'p1_1',
      state: 'verified',
      shown_at: 1_000,
    });
    const grants = await repo.listVerifiedAdGrants('p1', 'p1_1');
    expect(grants.map((g) => g.id)).toEqual(['ad-early', 'ad-late']);
    expect(mockCloud.lastOrderBy).toEqual({ field: 'shown_at', order: 'asc' });

    // 6. findLatestRegionResult 支持指定游戏日回查与不传游戏日查最新
    getTable('region_result').set('c_1_1_4', {
      _id: 'c_1_1_4',
      region_id: 'c_1_1',
      game_date: 4,
      per_city: {},
    });
    getTable('region_result').set('c_1_1_6', {
      _id: 'c_1_1_6',
      region_id: 'c_1_1',
      game_date: 6,
      per_city: {},
    });
    expect((await repo.findLatestRegionResult('c_1_1', 5))?.game_date).toBe(4);
    expect((await repo.findLatestRegionResult('c_1_1'))?.game_date).toBe(6);
  });

  it('无状态云存储 VerifiedDataStorage 持久化 fileID，跨实例可读写，缺失文件抛 INTERNAL 而非静默返回 null', async () => {
    const writer = createCloudbaseVerifiedStorage();
    const reader = createCloudbaseVerifiedStorage();
    const path = 'verified/p1_1/1_attempt1.ctvf.gz';
    const payload = new Uint8Array([1, 2, 3, 4, 5]);

    const fileId = await writer.write(path, payload);
    expect(fileId).toBe(`cloud://env/${path}`);

    // 另一冷启动实例直接凭持久化 fileId 即可读取，无进程内 Map 依赖
    const readBack = await reader.read(fileId);
    expect(readBack).toEqual(payload);

    // 空路径显式返回 null
    expect(await reader.read('')).toBeNull();

    // 删除后读取必须抛 AppError('INTERNAL')，严禁静默吞为 null
    await reader.remove(fileId);
    await expect(reader.read(fileId)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('claimLevelRewardTransaction 单事务入账当前活跃城（含跨城领取）、无活跃城拒 CITY_ENDED、拒绝越权并幂等补全站内信', async () => {
    const repo = createCloudbaseTradeRepository();
    getTable('player').set('p1', { _id: 'p1', city_id: null });
    getTable('city').set('p1_1', { _id: 'p1_1', status: 'history' });
    getTable('city').set('p1_2', { _id: 'p1_2', status: 'active' });
    getTable('credit_counter').set('p1_2', { _id: 'p1_2', city_id: 'p1_2', next_seq: 2 });
    getTable('city_inbox').set('p1_2', {
      _id: 'p1_2',
      city_id: 'p1_2',
      credit_seq: 1,
      mail_version: 3,
    });
    getTable('reward').set('level_reward_p1_2', {
      _id: 'level_reward_p1_2',
      mail_id: 'level_reward_p1_2',
      player_id: 'p1',
      city_id: 'p1_1',
      level: 2,
      money: 1_500_000,
      claimed_at: null,
      doubled: false,
      created_at: 1_000,
    });
    getTable('mail').set('level_reward_p1_2', {
      _id: 'level_reward_p1_2',
      player_id: 'p1',
      city_id: 'p1_1',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, money: 1_500_000 },
      created_at: 1_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    // 1. 越权领取 -> NOT_FOUND
    await expect(
      repo.claimLevelRewardTransaction({
        mailId: 'level_reward_p1_2',
        playerId: 'p2',
        nowMs: 2_000,
        gameDate: 1,
        mailExpiresAt: 32_000,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 2. 无在用城市（player.city_id=null）-> CITY_ENDED 且零副作用
    await expect(
      repo.claimLevelRewardTransaction({
        mailId: 'level_reward_p1_2',
        playerId: 'p1',
        nowMs: 2_000,
        gameDate: 1,
        mailExpiresAt: 32_000,
      }),
    ).rejects.toMatchObject({ code: 'CITY_ENDED' });
    expect(getTable('reward').get('level_reward_p1_2')?.claimed_at).toBeNull();
    expect(getTable('mail').get('level_reward_p1_2')?.resolved_at).toBeNull();

    // 3. 玩家新开活跃二城 p1_2 后领取旧城 p1_1 的未领奖励 -> 单事务入账 p1_2、推进 credit_seq 与 mail_version、解决站内信
    getTable('player').set('p1', { _id: 'p1', city_id: 'p1_2' });
    mockCloud.inboxUpdateCount = 0;
    const first = await repo.claimLevelRewardTransaction({
      mailId: 'level_reward_p1_2',
      playerId: 'p1',
      nowMs: 2_000,
      gameDate: 1,
      mailExpiresAt: 32_000,
    });
    expect(first.alreadyClaimed).toBe(false);
    expect(first.credit).toMatchObject({
      id: 'level_reward:level_reward_p1_2',
      city_id: 'p1_2',
      seq: 2,
      amount: 1_500_000,
    });
    expect(first.reward.credited_city_id).toBe('p1_2');
    expect(first.mail).toMatchObject({
      resolved_at: 2_000,
      read_at: 2_000,
      expires_at: 32_000,
    });
    expect(first.mailVersion).toBe(4);
    expect(mockCloud.inboxUpdateCount).toBe(1);
    expect(getTable('city_inbox').get('p1_2')).toMatchObject({ credit_seq: 2, mail_version: 4 });

    // 4. 重复领取幂等返回，不重复推进 credit_seq/mail_version
    const second = await repo.claimLevelRewardTransaction({
      mailId: 'level_reward_p1_2',
      playerId: 'p1',
      nowMs: 3_000,
      gameDate: 2,
      mailExpiresAt: 33_000,
    });
    expect(second.alreadyClaimed).toBe(true);
    expect(second.credit).toEqual(first.credit);
    expect(second.mailVersion).toBe(4);
    expect(getTable('credit_counter').get('p1_2')?.next_seq).toBe(3);

    // 5. 跨城重复领旧城已存在 credit（模拟 reward.claimed_at 未落盘）时，credited_city_id 回填旧城 credit.city_id
    getTable('city').set('p1_3', { _id: 'p1_3', status: 'active' });
    getTable('city_inbox').set('p1_3', {
      _id: 'p1_3',
      city_id: 'p1_3',
      credit_seq: 1,
      mail_version: 0,
    });
    getTable('player').set('p1', { _id: 'p1', city_id: 'p1_3' });
    getTable('reward').set('level_reward_p1_2', {
      _id: 'level_reward_p1_2',
      mail_id: 'level_reward_p1_2',
      player_id: 'p1',
      city_id: 'p1_1',
      credited_city_id: null,
      level: 2,
      money: 1_500_000,
      claimed_at: null,
      doubled: false,
      created_at: 1_000,
    });
    const crossCityReplay = await repo.claimLevelRewardTransaction({
      mailId: 'level_reward_p1_2',
      playerId: 'p1',
      nowMs: 4_000,
      gameDate: 2,
      mailExpiresAt: 34_000,
    });
    expect(crossCityReplay.alreadyClaimed).toBe(true);
    expect(crossCityReplay.credit.city_id).toBe('p1_2');
    expect(crossCityReplay.reward.credited_city_id).toBe('p1_2');
    expect(getTable('reward').get('level_reward_p1_2')?.credited_city_id).toBe('p1_2');

    // 6. 盖章破产 postCommitDone=false 窗口（status='active' 且 cityEndReason='bankrupt'）拦截未领奖励返回 CITY_ENDED
    getTable('city').set('p1_3', {
      _id: 'p1_3',
      status: 'active',
      last_batch_result: {
        syncSeq: 1,
        adjustDelta: 0,
        gameDate: 2,
        offlineClaimDraft: null,
        cityEndReason: 'bankrupt',
        immediateOps: [],
        postCommitDone: false,
      },
    });
    getTable('reward').set('level_reward_p1_3', {
      _id: 'level_reward_p1_3',
      mail_id: 'level_reward_p1_3',
      player_id: 'p1',
      city_id: 'p1_3',
      credited_city_id: null,
      level: 3,
      money: 2_500_000,
      claimed_at: null,
      doubled: false,
      created_at: 4_000,
    });
    getTable('mail').set('level_reward_p1_3', {
      _id: 'level_reward_p1_3',
      player_id: 'p1',
      city_id: 'p1_3',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 3, money: 2_500_000 },
      created_at: 4_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    await expect(
      repo.claimLevelRewardTransaction({
        mailId: 'level_reward_p1_3',
        playerId: 'p1',
        nowMs: 5_000,
        gameDate: 2,
        mailExpiresAt: 35_000,
      }),
    ).rejects.toMatchObject({ code: 'CITY_ENDED' });
    expect(getTable('reward').get('level_reward_p1_3')?.claimed_at).toBeNull();
    expect(getTable('credit').has('level_reward:level_reward_p1_3')).toBe(false);
  });

  it('region_result、national_demand、foreign_market 三集合读写、按国日批查与过期清理契约', async () => {
    const repo = createCloudbaseTradeRepository();

    // 1. region_result 幂等保存、按主键查询、按国家+游戏日批量查询、按 created_at 过期清理
    await repo.saveRegionResult({
      id: 'c_1_1_1',
      region_id: 'c_1_1',
      country_id: 'c_1',
      game_date: 1,
      per_city: {
        p1_1: {
          sale_rates: { 'consumerGood:2': 800 },
          visitors_short: 10,
          visitors_long: 2,
          shoppers: 5,
        },
      },
      leftover_demand: { consumerGood: 100 },
      created_at: 1_000,
    });
    await repo.saveRegionResult({
      id: 'c_1_2_1',
      region_id: 'c_1_2',
      country_id: 'c_1',
      game_date: 1,
      per_city: {},
      leftover_demand: { consumerGood: 200 },
      created_at: 10_000,
    });

    expect((await repo.findRegionResultById('c_1_1_1'))?.leftover_demand).toEqual({
      consumerGood: 100,
    });
    expect(await repo.findRegionResultById('missing')).toBeNull();

    const byRegionIds = await repo.listRegionResultsByCountryGameDate('c_1', 1, ['c_1_1', 'c_1_2']);
    expect(byRegionIds.map((d) => d.id).sort()).toEqual(['c_1_1_1', 'c_1_2_1']);

    const byCountryDate = await repo.listRegionResultsByCountryGameDate('c_1', 1);
    expect(byCountryDate).toHaveLength(2);

    const removed = await repo.deleteExpiredRegionResults(5_000);
    expect(removed).toEqual({ deleted: 1, hasMore: false });
    expect(getTable('region_result').has('c_1_1_1')).toBe(false);
    expect(getTable('region_result').has('c_1_2_1')).toBe(true);

    // 1b. 有界分批删除：5 条过期记录按 limit=2 分 3 批删净，未过期记录保留
    for (let i = 1; i <= 5; i += 1) {
      await repo.saveRegionResult({
        id: `exp_${String(i)}`,
        region_id: 'c_1_1',
        country_id: 'c_1',
        game_date: 10 + i,
        per_city: {},
        created_at: 1_000 + i,
      });
    }
    const batch1 = await repo.deleteExpiredRegionResults(5_000, 2);
    expect(batch1).toEqual({ deleted: 2, hasMore: true });
    const batch2 = await repo.deleteExpiredRegionResults(5_000, 2);
    expect(batch2).toEqual({ deleted: 2, hasMore: true });
    const batch3 = await repo.deleteExpiredRegionResults(5_000, 2);
    expect(batch3).toEqual({ deleted: 1, hasMore: false });
    expect(getTable('region_result').has('c_1_2_1')).toBe(true);

    // 2. national_demand 保存、主键查、批量查重（超 100 分片）与查最新
    await repo.saveNationalDemand({
      id: 'c_1_1',
      country_id: 'c_1',
      game_date: 1,
      by_region: { c_1_1: { national: { consumerGood: 50 }, foreign: { consumerGood: 20 } } },
      created_at: 2_000,
    });
    await repo.saveNationalDemand({
      id: 'c_1_2',
      country_id: 'c_1',
      game_date: 2,
      by_region: { c_1_1: { national: { consumerGood: 80 }, foreign: { consumerGood: 40 } } },
      created_at: 3_000,
    });
    expect((await repo.findNationalDemandById('c_1_1'))?.game_date).toBe(1);
    expect((await repo.findLatestNationalDemand('c_1'))?.game_date).toBe(2);
    const probeIds = [
      'c_1_1',
      ...Array.from({ length: 105 }, (_, idx) => `c_missing_${String(idx)}`),
      'c_1_2',
    ];
    const existingIds = await repo.listExistingNationalDemandIds(probeIds);
    expect(Array.from(existingIds).sort()).toEqual(['c_1_1', 'c_1_2']);

    // 3. foreign_market 批量 upsert 与按国列表
    await repo.upsertForeignMarkets([
      {
        id: 'c_1_consumerGood',
        country_id: 'c_1',
        category: 'consumerGood',
        demand_cap: 500,
        cities_with_gateway: 2,
        price_factor_airport: 8_000,
        price_factor_port: 9_000,
        foreign_names: ['苍蓝国'],
        updated_at: 4_000,
      },
      {
        id: 'c_1_agriculture',
        country_id: 'c_1',
        category: 'agriculture',
        demand_cap: 300,
        cities_with_gateway: 2,
        price_factor_airport: 8_000,
        price_factor_port: 9_000,
        foreign_names: ['苍蓝国'],
        updated_at: 4_000,
      },
    ]);
    const markets = await repo.listForeignMarketsByCountry('c_1');
    expect(markets.map((m) => m.category)).toEqual(['agriculture', 'consumerGood']);
    expect(markets[1]?.demand_cap).toBe(500);
  });

  registerTradeAdContractTests((): TradeAdContractHarness => {
    mockCloud.tables.clear();
    const repo = createCloudbaseTradeRepository();
    return {
      repo,
      seedPlayerAndCity({
        playerId,
        cityId,
        status = 'active',
        syncSeq = 0,
        mailVersion = 0,
        lastOfflineClaimId,
      }) {
        getTable('player').set(playerId, {
          _id: playerId,
          city_id: status === 'active' ? cityId : null,
        });
        getTable('city').set(cityId, {
          _id: cityId,
          player_id: playerId,
          status,
          sync_seq: syncSeq,
          ...(lastOfflineClaimId ? { last_offline_claim_id: lastOfflineClaimId } : {}),
        });
        getTable('city_inbox').set(cityId, {
          _id: cityId,
          city_id: cityId,
          credit_seq: 0,
          mail_version: mailVersion,
        });
      },
      seedRewardAndMail({
        mailId,
        playerId,
        cityId,
        level,
        money,
        claimedAt = null,
        doubled = false,
      }) {
        getTable('reward').set(mailId, {
          _id: mailId,
          mail_id: mailId,
          player_id: playerId,
          city_id: cityId,
          level,
          money,
          claimed_at: claimedAt,
          doubled,
          created_at: 1_000,
        });
        getTable('mail').set(mailId, {
          _id: mailId,
          player_id: playerId,
          city_id: cityId,
          category: 'pending',
          kind: 'level_reward',
          payload: { level, money },
          created_at: 1_000,
          read_at: null,
          resolved_at: null,
          expires_at: null,
        });
      },
      seedOfflineClaim(claim) {
        const { id, ...rest } = claim;
        getTable('offline_claim').set(id, { _id: id, ...rest });
      },
      getCreditCount(cityId) {
        return Array.from(getTable('credit').values()).filter((c) => c.city_id === cityId).length;
      },
      getReward(mailId) {
        const raw = getTable('reward').get(mailId);
        if (!raw) return null;
        const { _id, ...rest } = raw;
        return { id: String(_id), ...rest } as unknown as RewardDoc;
      },
      getOfflineClaim(id) {
        const raw = getTable('offline_claim').get(id);
        if (!raw) return null;
        const { _id, ...rest } = raw;
        return { id: String(_id), ...rest } as unknown as OfflineClaimDoc;
      },
      seedDoneCityEndJob(cityId) {
        getTable('job_queue').set(`city_end_${cityId}`, {
          _id: `city_end_${cityId}`,
          kind: 'city_end',
          key: cityId,
          step: 1,
          state: 'done',
          payload: { cityId, endReason: 'old' },
          lease_until: 0,
          owner: null,
          retries: 0,
          updated_at: 1_000,
        });
      },
      getJobState(jobId) {
        const raw = getTable('job_queue').get(jobId);
        if (!raw) return null;
        return {
          state: String(raw.state),
          payload: { ...(raw.payload as Record<string, unknown>) },
        };
      },
    };
  });
});
