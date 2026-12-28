import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateCityTxInput, MailDoc } from '../../modules/city/repository/city-repository';

interface MockDbState {
  tables: Map<string, Map<string, Record<string, unknown>>>;
  txConflictsRemaining: number;
  whereInCalls: number;
  regionInBatchSizes: number[];
}

const mockDb: MockDbState = vi.hoisted(() => ({
  tables: new Map(),
  txConflictsRemaining: 0,
  whereInCalls: 0,
  regionInBatchSizes: [],
}));

function getTable(name: string): Map<string, Record<string, unknown>> {
  let table = mockDb.tables.get(name);
  if (!table) {
    table = new Map();
    mockDb.tables.set(name, table);
  }
  return table;
}

function applyUpdate(doc: Record<string, unknown>, data: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'object' && v !== null && '$inc' in v) {
      const prev = typeof doc[k] === 'number' ? doc[k] : 0;
      doc[k] = prev + (v as { $inc: number }).$inc;
    } else {
      doc[k] = v;
    }
  }
}

function readPath(doc: Record<string, unknown>, path: string): unknown {
  let cur: unknown = doc;
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchGtValue(actual: unknown, bound: unknown): boolean {
  if (typeof actual === 'number' && typeof bound === 'number') return actual > bound;
  if (typeof actual === 'string' && typeof bound === 'string') return actual > bound;
  return false;
}

function matchCondValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected !== 'object' || expected === null) return actual === expected;
  if ('$in' in expected) return (expected as { $in: unknown[] }).$in.includes(actual);
  if ('$lte' in expected) {
    return typeof actual === 'number' && actual <= (expected as { $lte: number }).$lte;
  }
  if ('$gt' in expected) return matchGtValue(actual, expected.$gt);
  if ('$neq' in expected) return actual !== expected.$neq;
  if ('$and' in expected) {
    return (expected as { $and: unknown[] }).$and.every((sub) => matchCondValue(actual, sub));
  }
  return actual === expected;
}

function matchWhere(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(cond)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchWhere(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchWhere(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (!matchCondValue(readPath(doc, k), v)) return false;
  }
  return true;
}

function compareFieldValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = typeof a === 'string' ? a : '';
  const sb = typeof b === 'string' ? b : '';
  return sa.localeCompare(sb);
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    database: () => ({
      command: {
        gt: (v: unknown) => ({ $gt: v }),
        lte: (v: unknown) => ({ $lte: v }),
        neq: (v: unknown) => ({ $neq: v }),
        in: (v: readonly unknown[]) => ({ $in: v }),
        and: (list: readonly unknown[]) => ({ $and: list }),
        or: (list: readonly Record<string, unknown>[]) => ({ $or: list }),
        inc: (delta: number) => ({ $inc: delta }),
      },
      collection: (name: string) => ({
        where: (cond: Record<string, unknown>) => {
          const orders: { field: string; order: 'asc' | 'desc' }[] = [];
          let limitCount = 1000;
          const query = {
            orderBy: (field: string, order: 'asc' | 'desc') => {
              orders.push({ field, order });
              return query;
            },
            limit: (max: number) => {
              limitCount = max;
              return query;
            },
            get: () => {
              if (cond._id && typeof cond._id === 'object' && '$in' in cond._id) {
                mockDb.whereInCalls += 1;
              }
              if (cond.region_id && typeof cond.region_id === 'object' && '$in' in cond.region_id) {
                const list = (cond.region_id as { $in: unknown[] }).$in;
                mockDb.regionInBatchSizes.push(list.length);
              }
              const matched = Array.from(getTable(name).values()).filter((d) =>
                matchWhere(d, cond),
              );
              if (orders.length > 0) {
                matched.sort((a, b) => {
                  for (const { field, order } of orders) {
                    const diff = compareFieldValues(readPath(a, field), readPath(b, field));
                    if (diff !== 0) return order === 'desc' ? -diff : diff;
                  }
                  return 0;
                });
              }
              const data = matched.slice(0, limitCount);
              return Promise.resolve({ data: data.map((d) => ({ ...d })) });
            },
            update: ({ data }: { data: Record<string, unknown> }) => {
              let updated = 0;
              for (const doc of getTable(name).values()) {
                if (matchWhere(doc, cond)) {
                  applyUpdate(doc, data);
                  updated += 1;
                }
              }
              return Promise.resolve({ stats: { updated } });
            },
          };
          return query;
        },
        doc: (id: string) => ({
          get: () => {
            const doc = getTable(name).get(id);
            if (!doc) return Promise.reject(new Error('document.get:fail document does not exist'));
            return Promise.resolve({ data: { ...doc } });
          },
          update: ({ data }: { data: Record<string, unknown> }) => {
            const doc = getTable(name).get(id);
            if (doc) applyUpdate(doc, data);
            return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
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
      runTransaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => {
        if (mockDb.txConflictsRemaining > 0) {
          mockDb.txConflictsRemaining -= 1;
          throw new Error('DATABASE_TRANSACTION_CONFLICT');
        }
        return run({
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => {
                const doc = getTable(name).get(id);
                if (!doc) return Promise.reject(new Error('document does not exist'));
                return Promise.resolve({ data: { ...doc } });
              },
              update: ({ data }: { data: Record<string, unknown> }) => {
                const doc = getTable(name).get(id);
                if (doc) applyUpdate(doc, data);
                return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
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
        });
      },
    }),
  },
}));

import { createCloudbaseCityRepository } from './city-repository';

function sampleTxInput(playerId: string, slotId: string): CreateCityTxInput {
  const cityId = `${playerId}_1`;
  return {
    slotId,
    playerId,
    nowMs: 1_700_000_000_000,
    syncPlayerNickname: { nickname: '青川市', nameStatus: 'approved' },
    city: {
      id: cityId,
      player_id: playerId,
      slot_id: slotId,
      region_id: 'c_1_1',
      country_id: 'c_1',
      seed: 123,
      created_at: 1_700_000_000_000,
      protected_until: 1_700_259_200_000,
      status: 'active',
      ended_at: null,
      end_reason: null,
      end_seen_at: null,
      session_id: 'sess-1',
      session_at: 1_700_000_000_000,
      config_version: 1,
      schema_version: 1,
      sync_seq: 0,
      last_sync_at: 1_700_000_000_000,
      last_batch_id: null,
      last_batch_result: null,
      verified_file: null,
      verified_version: 1,
      save_file: null,
      save_seq: 0,
      saved_at: null,
      save_hash: null,
      save_money: null,
      save_credits_applied: null,
      name: '青川市',
      name_status: 'approved',
      name_changed_at: null,
      tax_by_class: {
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
        agricultural: 'normal',
      },
      budget_by_service: {
        police: 'normal',
        fire: 'normal',
        hospital: 'normal',
        school: 'normal',
      },
      level: 1,
      xp: 0,
      xp_total: 0,
      money: 0,
      credits_applied: 0,
      adjust_pending: 0,
      verified_tax_by_class: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verified_hours_milli: 0,
      running_port: null,
      bankrupt_since: null,
      bankrupt_deadline: null,
    },
    citySummary: {
      id: cityId,
      city_id: cityId,
      region_id: 'c_1_1',
      sync_seq: 0,
      population: 0,
      tax_per_game_day: 0,
      online_until: 1_700_028_800_000,
      ended: false,
    },
    cityInbox: {
      id: cityId,
      city_id: cityId,
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 0,
      toll_upto: 0,
      toll_credited_at: 1_700_000_000_000,
    },
    creditCounter: { id: cityId, city_id: cityId, next_seq: 2 },
    openingCredit: {
      id: `opening:${cityId}`,
      city_id: cityId,
      seq: 1,
      source: 'opening',
      source_id: cityId,
      amount: 3_500_000,
      game_date: 0,
      created_at: 1_700_000_000_000,
    },
  };
}

function sampleMail(): MailDoc {
  return {
    id: 'move_in_p2_1_p1_1',
    player_id: 'p1',
    city_id: 'p1_1',
    category: 'notice',
    kind: 'neighbor_moved_in',
    payload: { cityId: 'p2_1' },
    created_at: 1_700_000_000_000,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
}

describe('云开发 city 仓储', () => {
  beforeEach(() => {
    mockDb.tables.clear();
    mockDb.txConflictsRemaining = 0;
    mockDb.whereInCalls = 0;
  });

  it('在单个 doc() 事务中写入全部 7 份文档，并拒绝重复建城与抢位', async () => {
    const repo = createCloudbaseCityRepository();
    getTable('player').set('p1', { _id: 'p1', city_id: null, city_count: 0, nickname: '' });
    getTable('player').set('p2', { _id: 'p2', city_id: null, city_count: 0, nickname: '' });
    getTable('slot').set('c_1_1_1', {
      _id: 'c_1_1_1',
      free: true,
      city_id: null,
      held_by: 'p1',
      held_until: 1_700_001_800_000,
      held_for: 'start',
    });

    expect(await repo.createCityTransaction(sampleTxInput('p2', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'SLOT_TAKEN',
    });

    expect(await repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).toEqual({ ok: true });
    expect(getTable('slot').get('c_1_1_1')).toMatchObject({ free: false, city_id: 'p1_1' });
    expect(getTable('player').get('p1')).toMatchObject({ city_id: 'p1_1', city_count: 1 });
    expect(getTable('city').has('p1_1')).toBe(true);
    expect(getTable('city_summary').has('p1_1')).toBe(true);
    expect(getTable('city_inbox').has('p1_1')).toBe(true);
    expect(getTable('credit_counter').has('p1_1')).toBe(true);
    expect(getTable('credit').has('opening:p1_1')).toBe(true);

    expect(await repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'PLAYER_ALREADY_HAS_CITY',
    });
  });

  it('createCityTransaction 写冲突重试；耗尽重试且位置仍空闲时抛 SYNC_CONFLICT 而非误报 SLOT_TAKEN', async () => {
    const repo = createCloudbaseCityRepository();
    getTable('player').set('p1', { _id: 'p1', city_id: null, city_count: 0, nickname: '' });
    getTable('slot').set('c_1_1_1', {
      _id: 'c_1_1_1',
      free: true,
      city_id: null,
      held_by: 'p1',
      held_until: 1_700_001_800_000,
      held_for: 'start',
    });

    // 连续 3 次写冲突且 slot 仍属于 p1 -> 抛 SYNC_CONFLICT，不误判 SLOT_TAKEN
    mockDb.txConflictsRemaining = 3;
    await expect(repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).rejects.toMatchObject({
      code: 'SYNC_CONFLICT',
    });

    // 临时冲突 1 次后重试成功
    mockDb.txConflictsRemaining = 1;
    expect(await repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).toEqual({ ok: true });
  });

  it('deliverMoveInMailIdempotent 区分重复键与 city_inbox 写冲突：冲突未落库时重试并在耗尽后抛错', async () => {
    const repo = createCloudbaseCityRepository();
    getTable('city_inbox').set('p1_1', { _id: 'p1_1', mail_version: 0 });
    const mail = sampleMail();

    // 连续 3 次事务冲突且 mail 实际未写入 -> 必须抛出而非静默返回 false
    mockDb.txConflictsRemaining = 3;
    await expect(repo.deliverMoveInMailIdempotent(mail, 'p1_1')).rejects.toThrow(
      'DATABASE_TRANSACTION_CONFLICT',
    );
    expect(getTable('mail').has(mail.id)).toBe(false);

    // 瞬时冲突 1 次后重试成功，mail_version + 1
    mockDb.txConflictsRemaining = 1;
    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(true);
    expect(getTable('city_inbox').get('p1_1')?.mail_version).toBe(1);

    // 邮件已存在时幂等返回 false
    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(false);
    expect(getTable('city_inbox').get('p1_1')?.mail_version).toBe(1);
  });

  it('findCitiesByIds 使用单次 _.in 批量查询且空数组直接返回', async () => {
    const repo = createCloudbaseCityRepository();
    expect(await repo.findCitiesByIds([])).toEqual([]);
    expect(mockDb.whereInCalls).toBe(0);

    const tx = sampleTxInput('p1', 'c_1_1_1');
    getTable('city').set('p1_1', { _id: 'p1_1', ...tx.city });
    const found = await repo.findCitiesByIds(['p1_1', 'missing']);
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe('p1_1');
    expect(mockDb.whereInCalls).toBe(1);
  });

  it('stampCitySync、applyBorderPairMutationTx、upsertCitySummaryConditional 与 beginCityEndTransaction 严守条件更新', async () => {
    const repo = createCloudbaseCityRepository();
    const tx = sampleTxInput('p1', 'c_1_1_1');
    getTable('player').set('p1', { _id: 'p1', city_id: null, city_count: 0, nickname: '' });
    getTable('slot').set('c_1_1_1', {
      _id: 'c_1_1_1',
      free: true,
      city_id: null,
      held_by: 'p1',
      held_until: 1_700_001_800_000,
      held_for: 'start',
    });
    expect(await repo.createCityTransaction(tx)).toEqual({ ok: true });

    // 错误 session_id 盖章失败
    const badStamp = await repo.stampCitySync({
      cityId: 'p1_1',
      expectedSyncSeq: 0,
      expectedSessionId: 'wrong-sess',
      patch: {
        sync_seq: 1,
        last_sync_at: 1_700_000_060_000,
        last_batch_id: 'b1',
        last_batch_result: {
          syncSeq: 1,
          adjustDelta: 0,
          gameDate: 0,
          offlineClaimDraft: null,
          cityEndReason: null,
          immediateOps: [],
          postCommitDone: false,
        },
        verified_file: 'verified/p1_1/1.ctvf.gz',
        verified_version: 1,
        money: 0,
        xp: 0,
        xp_total: 0,
        credits_applied: 1,
        adjust_pending: 0,
        verified_tax_by_class: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        verified_hours_milli: 0,
      },
    });
    expect(badStamp).toBe(false);

    // 正确条件盖章成功
    const okStamp = await repo.stampCitySync({
      cityId: 'p1_1',
      expectedSyncSeq: 0,
      expectedSessionId: 'sess-1',
      patch: {
        sync_seq: 1,
        last_sync_at: 1_700_000_060_000,
        last_batch_id: 'b1',
        last_batch_result: {
          syncSeq: 1,
          adjustDelta: 0,
          gameDate: 0,
          offlineClaimDraft: null,
          cityEndReason: null,
          immediateOps: [],
          postCommitDone: false,
        },
        verified_file: 'verified/p1_1/1.ctvf.gz',
        verified_version: 1,
        money: 0,
        xp: 0,
        xp_total: 0,
        credits_applied: 1,
        adjust_pending: 0,
        budget_by_service: { police: 'high', fire: 'low', hospital: 'normal', school: 'high' },
        verified_tax_by_class: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        verified_hours_milli: 0,
      },
    });
    expect(okStamp).toBe(true);
    expect((await repo.findCityById('p1_1'))?.budget_by_service).toEqual({
      police: 'high',
      fire: 'low',
      hospital: 'normal',
      school: 'high',
    });

    // 摘要条件写入成功，随后启动城市结束（sync_seq+1 且 summary.ended=true）
    expect(
      await repo.upsertCitySummaryConditional(
        {
          id: 'p1_1',
          city_id: 'p1_1',
          region_id: 'c_1_1',
          sync_seq: 1,
          population: 120,
          tax_per_game_day: 500,
          online_until: 1_700_028_800_000,
          ended: false,
        },
        1,
      ),
    ).toBe('written');

    expect(await repo.beginCityEndTransaction('p1_1', 'bankrupt', 1_700_000_120_000)).toBe(true);
    expect(getTable('city').get('p1_1')).toMatchObject({ status: 'ending', sync_seq: 2 });
    expect(getTable('city_summary').get('p1_1')).toMatchObject({ ended: true });

    // 旧 sync_seq 的残余摘要写入被阻断（stale）
    expect(
      await repo.upsertCitySummaryConditional(
        {
          id: 'p1_1',
          city_id: 'p1_1',
          region_id: 'c_1_1',
          sync_seq: 3,
          population: 999,
          tax_per_game_day: 999,
          online_until: 1_700_028_800_000,
          ended: false,
        },
        1,
      ),
    ).toBe('stale');

    // sync_audit 原子累计：clipped=true 累加截断字段，clipped=false 仅增 checks 不累加截断金额
    await repo.recordSyncAudit({
      cityId: 'p1_1',
      gameDate: 1,
      clipped: true,
      clippedMoney: 500,
      clippedTax: 200,
      clippedXp: 10,
      reasons: ['MONEY_DELTA_CAPPED'],
      nowMs: 1_700_000_200_000,
    });
    await repo.recordSyncAudit({
      cityId: 'p1_1',
      gameDate: 1,
      clipped: false,
      clippedMoney: 999,
      clippedTax: 999,
      clippedXp: 999,
      reasons: ['SHOULD_IGNORE'],
      nowMs: 1_700_000_260_000,
    });
    expect(getTable('sync_audit').get('p1_1_1')).toMatchObject({
      checks: 2,
      clips: 1,
      clipped_money: 500,
      clipped_tax: 200,
      clipped_xp: 10,
      last_reasons: ['MONEY_DELTA_CAPPED'],
    });

    // 并发首写同一游戏日 sync_audit：两个请求先 update 均未命中，随后同时 add 撞主键，落败方回退 inc 累加而不覆盖
    await Promise.all([
      repo.recordSyncAudit({
        cityId: 'p1_1',
        gameDate: 2,
        clipped: true,
        clippedMoney: 300,
        clippedTax: 100,
        clippedXp: 5,
        reasons: ['MONEY_DELTA_CAPPED'],
        nowMs: 1_700_000_300_000,
      }),
      repo.recordSyncAudit({
        cityId: 'p1_1',
        gameDate: 2,
        clipped: true,
        clippedMoney: 400,
        clippedTax: 150,
        clippedXp: 8,
        reasons: ['TAX_DELTA_CAPPED'],
        nowMs: 1_700_000_300_100,
      }),
    ]);
    expect(getTable('sync_audit').get('p1_1_2')).toMatchObject({
      checks: 2,
      clips: 2,
      clipped_money: 700,
      clipped_tax: 250,
      clipped_xp: 13,
    });
  });

  it('updateCitySessionIfActive、applyBorderPairMutationTx 拒已结束邻居、upsertCitySummary 冲突重试与 beginCityEnd 保护新主线头信', async () => {
    const repo = createCloudbaseCityRepository();
    const tx1 = sampleTxInput('p1', 'c_1_1_1');
    const tx2 = sampleTxInput('p2', 'c_1_1_2');
    getTable('player').set('p1', { _id: 'p1', city_id: null, city_count: 0, nickname: '' });
    getTable('player').set('p2', { _id: 'p2', city_id: null, city_count: 0, nickname: '' });
    getTable('slot').set('c_1_1_1', { _id: 'c_1_1_1', free: true, city_id: null, held_by: null });
    getTable('slot').set('c_1_1_2', { _id: 'c_1_1_2', free: true, city_id: null, held_by: null });
    expect(await repo.createCityTransaction(tx1)).toEqual({ ok: true });
    expect(await repo.createCityTransaction(tx2)).toEqual({ ok: true });

    // 1. updateCitySessionIfActive 仅更新在用城并返回最新文档
    const updatedActive = await repo.updateCitySessionIfActive(
      'p1_1',
      'sess-new',
      1_700_000_050_000,
    );
    expect(updatedActive).toMatchObject({ id: 'p1_1', session_id: 'sess-new' });

    // 2. upsertCitySummaryConditional 事务冲突一次后重试成功，耗尽重试返回 skipped
    mockDb.txConflictsRemaining = 1;
    expect(
      await repo.upsertCitySummaryConditional(
        {
          id: 'p1_1',
          city_id: 'p1_1',
          region_id: 'c_1_1',
          sync_seq: 1,
          population: 50,
          tax_per_game_day: 100,
          online_until: 1_700_028_800_000,
          ended: false,
        },
        0,
      ),
    ).toBe('written');
    mockDb.txConflictsRemaining = 10;
    expect(
      await repo.upsertCitySummaryConditional(
        {
          id: 'p1_1',
          city_id: 'p1_1',
          region_id: 'c_1_1',
          sync_seq: 2,
          population: 80,
          tax_per_game_day: 120,
          online_until: 1_700_028_800_000,
          ended: false,
        },
        0,
      ),
    ).toBe('skipped');
    mockDb.txConflictsRemaining = 0;

    // 3. 构造含工程字段的 border_pair，以及两封线头信：高速属于 p2_1，铁路已易主 p3_1
    getTable('border_pair').set('c_1_1_1_c_1_1_2', {
      _id: 'c_1_1_1_c_1_1_2',
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      city_a: 'p1_1',
      city_b: 'p2_1',
      version: 1,
      ports: {
        highway: {
          cell: 100,
          side_a: { head: 'highway', state: 'none', matched: true },
          side_b: {
            head: 'ramp',
            state: 'frozen',
            matched: false,
            deadline: 1_700_100_000_000,
            connect_construction: 11,
            connect_finish: 1_700_050_000_000,
            cancelled_construction: 12,
          },
        },
        rail: {
          cell: 140,
          side_a: { head: 'rail', state: 'none', matched: true },
          side_b: { head: 'freight_station', state: 'connected', matched: true },
        },
      },
    });
    getTable('mail').set('c_1_1_1_c_1_1_2_b_highway', {
      _id: 'c_1_1_1_c_1_1_2_b_highway',
      player_id: 'p2',
      city_id: 'p2_1',
      resolved_at: null,
    });
    getTable('mail').set('c_1_1_1_c_1_1_2_b_rail', {
      _id: 'c_1_1_1_c_1_1_2_b_rail',
      player_id: 'p3',
      city_id: 'p3_1',
      resolved_at: null,
    });

    // 结束 p2_1：beginCityEndTransaction 仅原子更新 city 与 city_summary（不在事务外半截修改 border_pair），
    // 且支持 borderExpiryGuard 事务内复核（side_b 为 frozen 时拒绝误杀）；随后由系统事务清理边界并保护新主线头信
    expect(
      await repo.beginCityEndTransaction('p2_1', 'border_deadline', 1_700_200_000_000, {
        pairId: 'c_1_1_1_c_1_1_2',
        kind: 'highway',
        side: 'b',
      }),
    ).toBe(false);
    expect(getTable('city').get('p2_1')).toMatchObject({ status: 'active' });

    expect(await repo.beginCityEndTransaction('p2_1', 'bankrupt', 1_700_000_300_000)).toBe(true);
    expect(getTable('city').get('p2_1')).toMatchObject({ status: 'ending', sync_seq: 1 });
    expect(getTable('city_summary').get('p2_1')).toMatchObject({ ended: true });

    const beforeClean = await repo.findBorderPairById('c_1_1_1_c_1_1_2');
    expect(beforeClean?.city_b).toBe('p2_1');
    if (!beforeClean) return;
    const cleanedRes = await repo.updateBorderPairSystemTx({
      pairId: beforeClean.id,
      expectedVersion: beforeClean.version,
      nextPair: {
        ...beforeClean,
        city_b: null,
        version: beforeClean.version + 1,
        next_due_at: null,
        ports: {
          ...beforeClean.ports,
          highway: {
            cell: 100,
            side_a: { head: 'highway', state: 'none', matched: true },
            side_b: {
              head: 'none',
              state: 'none',
              matched: false,
              deadline: null,
              connect_construction: null,
              connect_finish: null,
              cancelled_construction: null,
            },
          },
        },
      },
      notifyCityIds: ['p1_1'],
      resolveLineHeadMails: [
        {
          mailId: 'c_1_1_1_c_1_1_2_b_highway',
          cityId: 'p2_1',
          nowMs: 1_700_000_300_000,
          detachOwner: true,
        },
        {
          mailId: 'c_1_1_1_c_1_1_2_b_rail',
          cityId: 'p2_1',
          nowMs: 1_700_000_300_000,
          detachOwner: true,
        },
      ],
    });
    expect(cleanedRes.status).toBe('committed');
    const endedPair = getTable('border_pair').get('c_1_1_1_c_1_1_2') as {
      city_b: string | null;
      version: number;
      ports: { highway: { side_b: Record<string, unknown> } };
    };
    expect(endedPair.city_b).toBeNull();
    expect(endedPair.version).toBe(2);
    expect(endedPair.ports.highway.side_b).toMatchObject({
      head: 'none',
      state: 'none',
      matched: false,
      deadline: null,
      connect_construction: null,
      connect_finish: null,
      cancelled_construction: null,
    });
    expect(getTable('city_inbox').get('p1_1')?.ports_version).toBe(1);
    expect(getTable('mail').get('c_1_1_1_c_1_1_2_b_highway')).toMatchObject({
      city_id: '',
      resolved_at: 1_700_000_300_000,
    });
    expect(getTable('mail').get('c_1_1_1_c_1_1_2_b_rail')).toMatchObject({
      player_id: 'p3',
      city_id: 'p3_1',
      resolved_at: null,
    });

    // 已结束城调用 updateCitySessionIfActive 返回 null 且不覆盖 session_id
    expect(
      await repo.updateCitySessionIfActive('p2_1', 'sess-revive', 1_700_000_400_000),
    ).toBeNull();
    expect(getTable('city').get('p2_1')?.session_id).toBe('sess-1');

    // applyBorderPairMutationTx 严禁给已结束邻居复活 running_port
    const reviveRes = await repo.applyBorderPairMutationTx({
      actorCityId: 'p1_1',
      expectedSyncSeq: 0,
      pairId: 'c_1_1_1_c_1_1_2',
      expectedVersion: 2,
      nextPair: {
        id: 'c_1_1_1_c_1_1_2',
        slot_a: 'c_1_1_1',
        slot_b: 'c_1_1_2',
        city_a: 'p1_1',
        city_b: 'p2_1',
        version: 3,
        ports: {},
      },
      notifyCityId: null,
      lineHeadMail: null,
      runningPortUpdate: {
        targetCityId: 'p2_1',
        expectedRunningPort: null,
        nextRunningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway', side: 'b' },
      },
    });
    expect(reviveRes).toEqual({ status: 'running_port_conflict' });
    expect(getTable('city').get('p2_1')?.running_port).toBeNull();
  });

  it('upsertCitySnapshotIfNewer 按 sync_seq 单调写入且 findCitySnapshotsByIds 使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseCityRepository();
    expect(await repo.findCitySnapshotsByIds([])).toEqual([]);
    expect(mockDb.whereInCalls).toBe(0);

    const snap0 = {
      id: 'p1_1',
      city_id: 'p1_1',
      region_id: 'c_1_1',
      sync_seq: 0,
      trunk_lines: [],
      name: '青川市',
      level: 1,
      avatar_id: 2,
      protected_until: 1_700_259_200_000,
      created_at: 1_700_000_000_000,
    };
    await repo.upsertCitySnapshotIfNewer(snap0);
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({ sync_seq: 0, name: '青川市' });

    // 事务冲突 1 次后重试写入更高 sync_seq=2 的干线快照成功
    mockDb.txConflictsRemaining = 1;
    const snap2 = {
      ...snap0,
      sync_seq: 2,
      level: 3,
      trunk_lines: [
        {
          kind: 'highway' as const,
          points: [
            { x: 10, y: 10 },
            { x: 100, y: 10 },
          ],
        },
      ],
    };
    await repo.upsertCitySnapshotIfNewer(snap2);
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({ sync_seq: 2, level: 3 });

    // 旧 sync_seq=1 与同 sync_seq=2 不得覆盖最新快照
    await repo.upsertCitySnapshotIfNewer({ ...snap0, sync_seq: 1, name: '旧名', level: 1 });
    await repo.upsertCitySnapshotIfNewer({ ...snap0, sync_seq: 2, name: '同序覆盖', level: 1 });
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({
      sync_seq: 2,
      name: '青川市',
      level: 3,
      trunk_lines: snap2.trunk_lines,
    });

    // 写入第二个快照并验证单次 _.in 批量查回
    await repo.upsertCitySnapshotIfNewer({
      ...snap0,
      id: 'p2_1',
      city_id: 'p2_1',
      name: '明月湾',
      avatar_id: 5,
    });
    const batch = await repo.findCitySnapshotsByIds(['p1_1', 'p2_1', 'p1_1', 'missing']);
    expect(mockDb.whereInCalls).toBe(1);
    expect(batch).toHaveLength(2);
    expect(batch.find((s) => s.city_id === 'p1_1')).toEqual(snap2);
    expect(batch.find((s) => s.city_id === 'p2_1')?.name).toBe('明月湾');
  });

  it('upsertCitySnapshotIfNewer 在传入 expectedSyncSeq 时校验 city 状态与序号，且冲突耗尽必须抛错', async () => {
    const repo = createCloudbaseCityRepository();
    const tx = sampleTxInput('p1', 'c_1_1_1');
    getTable('city').set('p1_1', { _id: 'p1_1', ...tx.city, status: 'active', sync_seq: 3 });

    const snap3 = {
      id: 'p1_1',
      city_id: 'p1_1',
      region_id: 'c_1_1',
      sync_seq: 3,
      trunk_lines: [
        {
          kind: 'rail' as const,
          points: [
            { x: 1, y: 1 },
            { x: 5, y: 1 },
          ],
        },
      ],
      name: '青川市',
      level: 2,
      avatar_id: 2,
      protected_until: 1_700_259_200_000,
      created_at: 1_700_000_000_000,
    };

    // 1. expectedSyncSeq 与 city.sync_seq 不一致 -> 返回 stale 且不写入
    expect(await repo.upsertCitySnapshotIfNewer(snap3, 2)).toBe('stale');
    expect(getTable('city_snapshot').has('p1_1')).toBe(false);

    // 2. city 在用且 expectedSyncSeq 一致 -> 写入成功返回 written
    expect(await repo.upsertCitySnapshotIfNewer(snap3, 3)).toBe('written');
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({ sync_seq: 3, level: 2 });

    // 3. 同 sync_seq 再次写入 -> 返回 skipped
    expect(await repo.upsertCitySnapshotIfNewer({ ...snap3, name: '不应覆盖' }, 3)).toBe('skipped');
    expect(getTable('city_snapshot').get('p1_1')?.name).toBe('青川市');

    // 4. city 已结束（status='ending'）-> 即使 sync_seq 匹配也返回 stale 且不写入
    getTable('city').set('p1_1', { _id: 'p1_1', ...tx.city, status: 'ending', sync_seq: 4 });
    expect(await repo.upsertCitySnapshotIfNewer({ ...snap3, sync_seq: 4, level: 9 }, 4)).toBe(
      'stale',
    );
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({ sync_seq: 3, level: 2 });

    // 5. 连续事务冲突耗尽 MAX_TX_RETRIES（4 次）-> 必须抛错而不能静默返回
    getTable('city').set('p1_1', { _id: 'p1_1', ...tx.city, status: 'active', sync_seq: 5 });
    mockDb.txConflictsRemaining = 4;
    await expect(
      repo.upsertCitySnapshotIfNewer({ ...snap3, sync_seq: 5, level: 5 }, 5),
    ).rejects.toThrow('DATABASE_TRANSACTION_CONFLICT');
    expect(getTable('city_snapshot').get('p1_1')).toMatchObject({ sync_seq: 3, level: 2 });
  });

  it('upgradeCityLevelTransaction 单事务原子升级、递增 sync_seq 并按 levels_rewarded 一次性发奖发信', async () => {
    const repo = createCloudbaseCityRepository();
    const tx = sampleTxInput('p1', 'c_1_1_1');
    getTable('player').set('p1', { _id: 'p1', city_id: 'p1_1', city_count: 1 });
    getTable('city').set('p1_1', { _id: 'p1_1', ...tx.city, xp_total: 1_000_000 });
    getTable('city_inbox').set('p1_1', { _id: 'p1_1', ...tx.cityInbox });

    const loaded = await repo.findCityById('p1_1');
    expect(loaded?.xp_level_at).toHaveLength(10);
    expect(loaded?.bankrupt_online_left).toBeNull();

    // 错误 session 返回 session_expired
    expect(
      await repo.upgradeCityLevelTransaction({
        cityId: 'p1_1',
        playerId: 'p1',
        expectedLevel: 1,
        expectedSessionId: 'wrong',
        rewardMoney: 1_500_000,
        rewardMailId: 'level_reward_p1_2',
        nowMs: 1_000,
      }),
    ).toEqual({ status: 'session_expired' });

    // 首次升级：单事务更新 city.level + sync_seq + player.levels_rewarded + reward + mail + mail_version
    const upgraded = await repo.upgradeCityLevelTransaction({
      cityId: 'p1_1',
      playerId: 'p1',
      expectedLevel: 1,
      expectedSessionId: 'sess-1',
      rewardMoney: 1_500_000,
      rewardMailId: 'level_reward_p1_2',
      nowMs: 1_000,
    });
    expect(upgraded).toMatchObject({
      status: 'upgraded',
      level: 2,
      syncSeq: 1,
      rewardGranted: true,
      rewardMoney: 1_500_000,
      rewardMailId: 'level_reward_p1_2',
      mailVersion: 1,
    });
    expect(await repo.findCityById('p1_1')).toMatchObject({ level: 2, sync_seq: 1 });
    expect(getTable('player').get('p1')?.levels_rewarded).toEqual([2]);
    expect(getTable('reward').get('level_reward_p1_2')).toMatchObject({
      player_id: 'p1',
      city_id: 'p1_1',
      level: 2,
      money: 1_500_000,
      claimed_at: null,
    });
    expect(getTable('mail').get('level_reward_p1_2')).toMatchObject({
      player_id: 'p1',
      category: 'pending',
      kind: 'level_reward',
    });

    // 二次按旧等级 1 升级返回 level_conflict
    expect(
      await repo.upgradeCityLevelTransaction({
        cityId: 'p1_1',
        playerId: 'p1',
        expectedLevel: 1,
        expectedSessionId: 'sess-1',
        rewardMoney: 1_500_000,
        rewardMailId: 'level_reward_p1_2',
        nowMs: 2_000,
      }),
    ).toEqual({ status: 'level_conflict' });

    // 第二座城升到 2 级：levels_rewarded 已含 2 -> 不写新 reward/mail、不增 mail_version，仍增 sync_seq
    getTable('city').set('p1_2', { _id: 'p1_2', ...tx.city, id: 'p1_2', xp_total: 1_000_000 });
    getTable('city_inbox').set('p1_2', { _id: 'p1_2', ...tx.cityInbox, city_id: 'p1_2' });
    const secondCityUp = await repo.upgradeCityLevelTransaction({
      cityId: 'p1_2',
      playerId: 'p1',
      expectedLevel: 1,
      expectedSessionId: 'sess-1',
      rewardMoney: 1_500_000,
      rewardMailId: 'level_reward_p1_2',
      nowMs: 3_000,
    });
    expect(secondCityUp).toMatchObject({
      status: 'upgraded',
      level: 2,
      syncSeq: 1,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 0,
    });
    expect(getTable('city_inbox').get('p1_2')?.mail_version).toBe(0);

    expect(await repo.incrementCityMailVersion('p1_1')).toBe(2);
    expect(await repo.incrementCityMailVersion('missing')).toBe(0);

    // 盖章破产 postCommitDone=false 窗口（status 仍为 active 但 last_batch_result.cityEndReason='bankrupt'）拦截升级返回 city_ended
    getTable('city').set('p1_3', {
      _id: 'p1_3',
      ...tx.city,
      id: 'p1_3',
      status: 'active',
      xp_total: 1_000_000,
      last_batch_result: {
        syncSeq: 1,
        adjustDelta: 0,
        gameDate: 1,
        offlineClaimDraft: null,
        cityEndReason: 'bankrupt',
        immediateOps: [],
        postCommitDone: false,
      },
    });
    expect(
      await repo.upgradeCityLevelTransaction({
        cityId: 'p1_3',
        playerId: 'p1',
        expectedLevel: 1,
        expectedSessionId: 'sess-1',
        rewardMoney: 1_500_000,
        rewardMailId: 'level_reward_p1_2',
        nowMs: 4_000,
      }),
    ).toEqual({ status: 'city_ended' });
  });

  it('边界期限调度、系统事务更新、城市结束释放与通知扫描方法全部正常落库', async () => {
    const repo = createCloudbaseCityRepository();
    const tx = sampleTxInput('p1', 'c_1_1_1');
    getTable('player').set('p1', { _id: 'p1', city_id: 'p1_1' });
    getTable('slot').set('c_1_1_1', { _id: 'c_1_1_1', city_id: 'p1_1', free: false });
    getTable('city').set('p1_1', {
      _id: 'p1_1',
      ...tx.city,
      status: 'active',
      protected_until: 5_000,
      bankrupt_deadline: 4_000,
      bankrupt_notified: false,
      running_port: null,
    });
    getTable('city_inbox').set('p1_1', { _id: 'p1_1', ...tx.cityInbox });
    getTable('border_pair').set('c_1_1_1_c_1_1_2', {
      _id: 'c_1_1_1_c_1_1_2',
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      city_a: 'p1_1',
      city_b: 'p2_1',
      version: 1,
      next_due_at: 3_000,
      ports: {
        highway: {
          cell: 80,
          side_a: {
            head: 'none',
            state: 'running',
            since: 1_000,
            deadline: 2_500,
            matched: false,
            notified: 0,
          },
          side_b: { head: 'highway', state: 'connected', matched: true },
        },
      },
    });

    expect((await repo.listDueBorderPairs(3_000, 10)).map((p) => p.id)).toEqual([
      'c_1_1_1_c_1_1_2',
    ]);
    expect((await repo.listRunningBorderPairs(5_000)).map((p) => p.id)).toEqual([
      'c_1_1_1_c_1_1_2',
    ]);

    const pair = await repo.findBorderPairById('c_1_1_1_c_1_1_2');
    expect(pair).not.toBeNull();
    if (!pair) return;
    const sysRes = await repo.updateBorderPairSystemTx({
      pairId: pair.id,
      expectedVersion: 1,
      nextPair: { ...pair, version: 2, next_due_at: 9_000 },
      notifyCityIds: ['p1_1'],
      runningPortUpdate: {
        targetCityId: 'p1_1',
        expectedRunningPort: null,
        nextRunningPort: { pairId: pair.id, kind: 'highway', side: 'a' },
      },
    });
    expect(sysRes.status).toBe('committed');
    expect(getTable('city_inbox').get('p1_1')?.ports_version).toBe(1);
    expect(getTable('city').get('p1_1')?.running_port).toEqual({
      pairId: pair.id,
      kind: 'highway',
      side: 'a',
    });

    await repo.markBorderPortNotified({
      pairId: pair.id,
      kind: 'highway',
      side: 'a',
      notifiedDay: 1,
    });
    const afterMark = await repo.findBorderPairById(pair.id);
    expect(afterMark?.ports.highway?.side_a.notified).toBe(1);

    expect(
      (await repo.listActiveCitiesWithBankruptDeadlineBefore(5_000, 2_000)).map((c) => c.id),
    ).toEqual(['p1_1']);
    expect(
      (await repo.listActiveCitiesWithBankruptDeadlineBefore(5_000, 4_000)).map((c) => c.id),
    ).toEqual([]);
    expect(
      (await repo.listActiveCitiesWithProtectionEndingSoon(2_000, 4_000)).map((c) => c.id),
    ).toEqual(['p1_1']);
    expect(
      (await repo.listActiveCitiesWithProtectionEndingSoon(5_000, 4_000)).map((c) => c.id),
    ).toEqual([]);
    await repo.markCityBankruptNotified('p1_1');
    expect(getTable('city').get('p1_1')?.bankrupt_notified).toBe(true);

    await repo.releaseEndedCitySlotAndPlayer({ cityId: 'p1_1', slotId: 'c_1_1_1', playerId: 'p1' });
    expect(getTable('slot').get('c_1_1_1')).toMatchObject({ city_id: null, free: true });
    expect(getTable('player').get('p1')?.city_id).toBeNull();

    const cityDoc = getTable('city').get('p1_1');
    if (cityDoc) cityDoc.status = 'ending';
    await repo.markCityHistory('p1_1');
    expect(getTable('city').get('p1_1')).toMatchObject({ status: 'history', end_step: 6 });
  });

  it('CloudBase 并发与大批量加固：running 下推分页、findCitiesByIds 分片、markBorderPortNotified 冲突重试增 version、释放位置原子减 region.city_count', async () => {
    const repo = createCloudbaseCityRepository();

    // 1. 1100 条 waiting + 1050 条 running（含相同 next_due_at 同刻并列）：_.or 下推与 (next_due_at, _id) 游标分页不丢任何一条 running
    for (let i = 0; i < 1_100; i += 1) {
      const id = `wait_${String(i).padStart(4, '0')}`;
      getTable('border_pair').set(id, {
        _id: id,
        slot_a: `sa_${String(i)}`,
        slot_b: `sb_${String(i)}`,
        city_a: `ca_${String(i)}`,
        city_b: `cb_${String(i)}`,
        version: 1,
        next_due_at: 1_000 + i,
        ports: {
          highway: {
            cell: 60,
            side_a: { head: 'none', state: 'waiting', matched: false },
            side_b: { head: 'highway', state: 'connected', matched: true },
          },
        },
      });
    }
    for (let i = 0; i < 1_050; i += 1) {
      const id = `run_${String(i).padStart(4, '0')}`;
      const due = i < 50 ? 2_000 : 2_000 + Math.floor(i / 5);
      getTable('border_pair').set(id, {
        _id: id,
        slot_a: `rsa_${String(i)}`,
        slot_b: `rsb_${String(i)}`,
        city_a: `rca_${String(i)}`,
        city_b: `rcb_${String(i)}`,
        version: 1,
        next_due_at: due,
        ports: {
          rail: {
            cell: 90,
            side_a: { head: 'rail', state: 'connected', matched: true },
            side_b: { head: 'none', state: 'running', deadline: due - 3_600_000, matched: false },
          },
        },
      });
    }
    const runningPairs = await repo.listRunningBorderPairs();
    expect(runningPairs).toHaveLength(1_050);
    expect(runningPairs.every((p) => p.id.startsWith('run_'))).toBe(true);

    // 2. findCitiesByIds 超过 100 个 ID 自动按每批 <=100 分片查询并完整返回
    const cityIds: string[] = [];
    for (let i = 0; i < 235; i += 1) {
      const id = `batch_city_${String(i)}`;
      cityIds.push(id);
      getTable('city').set(id, {
        _id: id,
        ...sampleTxInput(`bp_${String(i)}`, `bs_${String(i)}`).city,
      });
    }
    mockDb.whereInCalls = 0;
    const loadedCities = await repo.findCitiesByIds(cityIds);
    expect(loadedCities).toHaveLength(235);
    expect(mockDb.whereInCalls).toBe(3);

    // 3. markBorderPortNotified 事务冲突重试且递增 version
    mockDb.txConflictsRemaining = 2;
    await repo.markBorderPortNotified({
      pairId: 'run_0000',
      kind: 'rail',
      side: 'b',
      notifiedDay: 3,
    });
    const marked = await repo.findBorderPairById('run_0000');
    expect(marked?.ports.rail?.side_b.notified).toBe(3);
    expect(marked?.version).toBe(2);

    // 4. releaseEndedCitySlotAndPlayer 原子释放位置 + 满员地区减 city_count 恢复 open + 重入幂等不重复扣减
    getTable('region').set('c_1_9', { _id: 'c_1_9', state: 'full', city_count: 16 });
    getTable('slot').set('c_1_9_1', { _id: 'c_1_9_1', city_id: 'p9_1', free: false });
    getTable('player').set('p9', { _id: 'p9', city_id: 'p9_1' });
    const rel1 = await repo.releaseEndedCitySlotAndPlayer({
      cityId: 'p9_1',
      slotId: 'c_1_9_1',
      playerId: 'p9',
      regionId: 'c_1_9',
    });
    expect(rel1).toEqual({ slotReleased: true });
    expect(getTable('region').get('c_1_9')).toMatchObject({ state: 'open', city_count: 15 });
    const rel2 = await repo.releaseEndedCitySlotAndPlayer({
      cityId: 'p9_1',
      slotId: 'c_1_9_1',
      playerId: 'p9',
      regionId: 'c_1_9',
    });
    expect(rel2).toEqual({ slotReleased: false });
    expect(getTable('region').get('c_1_9')).toMatchObject({ state: 'open', city_count: 15 });
  });

  it('listCitySummariesByRegion、listBorderPairsByRegion、incrementCityTollPending 与 countActiveCitiesWithForeignGateway 契约', async () => {
    const repo = createCloudbaseCityRepository();
    getTable('city_summary').set('c1', {
      _id: 'c1',
      city_id: 'c1',
      region_id: 'c_1_1',
      sync_seq: 1,
      population: 100,
      tax_per_game_day: 500,
      online_until: 999_999,
      ended: false,
      facilities: { internationalAirport: 1 },
    });
    getTable('city_summary').set('c2', {
      _id: 'c2',
      city_id: 'c2',
      region_id: 'c_1_1',
      sync_seq: 2,
      population: 200,
      tax_per_game_day: 600,
      online_until: 999_999,
      ended: true,
      facilities: { internationalPort: 1 },
    });
    getTable('city_summary').set('c3', {
      _id: 'c3',
      city_id: 'c3',
      region_id: 'c_1_2',
      sync_seq: 1,
      population: 300,
      tax_per_game_day: 700,
      online_until: 999_999,
      ended: false,
      hub_facilities: [{ facilityId: 10, subtype: 'internationalPort' }],
    });

    // C14: 仅返回 ended: false 的未结束城市
    const reg1Summaries = await repo.listCitySummariesByRegion('c_1_1');
    expect(reg1Summaries.map((s) => s.city_id)).toEqual(['c1']);
    expect(await repo.countActiveCitiesWithForeignGateway(['c_1_1', 'c_1_2'])).toBe(2);
    expect(await repo.countActiveCitiesWithForeignGateway([])).toBe(0);

    // C14: countActiveCitiesWithForeignGateway 按每批 60 个地区分片（60 * 16 = 960 <= 1000）
    const manyRegionIds = Array.from({ length: 130 }, (_, idx) => `c_batch_${String(idx + 1)}`);
    getTable('city_summary').set('cb_1', {
      _id: 'cb_1',
      city_id: 'cb_1',
      region_id: 'c_batch_1',
      sync_seq: 1,
      population: 100,
      tax_per_game_day: 100,
      online_until: 999_999,
      ended: false,
      facilities: { internationalAirport: 1 },
    });
    getTable('city_summary').set('cb_130', {
      _id: 'cb_130',
      city_id: 'cb_130',
      region_id: 'c_batch_130',
      sync_seq: 1,
      population: 100,
      tax_per_game_day: 100,
      online_until: 999_999,
      ended: false,
      facilities: { internationalPort: 1 },
    });
    mockDb.regionInBatchSizes = [];
    expect(await repo.countActiveCitiesWithForeignGateway(manyRegionIds)).toBe(2);
    expect(mockDb.regionInBatchSizes).toEqual([60, 60, 10]);

    // listBorderPairsByRegion 合并区内与跨地区口岸
    getTable('border_pair').set('bp_internal', {
      _id: 'bp_internal',
      slot_a: 'c_1_1_1',
      slot_b: 'c_1_1_2',
      region_a: 'c_1_1',
      region_b: 'c_1_1',
      city_a: 'c1',
      city_b: 'c2',
      version: 1,
      ports: {},
    });
    getTable('border_pair').set('bp_gw', {
      _id: 'bp_gw',
      slot_a: 'c_1_1_4',
      slot_b: 'c_1_2_1',
      region_a: 'c_1_1',
      region_b: 'c_1_2',
      city_a: 'c1',
      city_b: 'c3',
      gateway_id: 'gw_1',
      version: 1,
      ports: {},
    });
    getTable('border_pair').set('bp_other', {
      _id: 'bp_other',
      slot_a: 'c_1_3_1',
      slot_b: 'c_1_3_2',
      region_a: 'c_1_3',
      region_b: 'c_1_3',
      city_a: 'c9',
      city_b: 'c10',
      version: 1,
      ports: {},
    });
    const reg1Pairs = await repo.listBorderPairsByRegion('c_1_1');
    expect(reg1Pairs.map((p) => p.id).sort()).toEqual(['bp_gw', 'bp_internal']);

    // incrementCityTollPending 按 gameDate 幂等累加 toll_pending 并推进 toll_upto
    getTable('city_inbox').set('c1', {
      _id: 'c1',
      city_id: 'c1',
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 500,
      toll_upto: 3,
      toll_credited_at: 0,
    });
    mockDb.txConflictsRemaining = 1;
    await repo.incrementCityTollPending('c1', 1_200, 5);
    expect(getTable('city_inbox').get('c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });

    // 同 gameDate 重试与旧 gameDate 均幂等跳过（不重复累加），delta <= 0 不修改
    await repo.incrementCityTollPending('c1', 1_200, 5);
    expect(getTable('city_inbox').get('c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });
    await repo.incrementCityTollPending('c1', 300, 2);
    expect(getTable('city_inbox').get('c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });
    await repo.incrementCityTollPending('c1', 0, 9);
    expect(getTable('city_inbox').get('c1')).toMatchObject({ toll_pending: 1_700, toll_upto: 5 });

    // 次日 gameDate + 1 正常累加
    await repo.incrementCityTollPending('c1', 450, 6);
    expect(getTable('city_inbox').get('c1')).toMatchObject({ toll_pending: 2_150, toll_upto: 6 });
  });
});
