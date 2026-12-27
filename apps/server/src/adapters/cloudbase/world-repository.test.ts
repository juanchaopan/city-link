import { SLOTS_PER_REGION } from '@city-link/terrain/codec';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCountryBundle } from '../../modules/world/service/world-country';

const state = vi.hoisted(() => ({
  tables: new Map<string, Map<string, Record<string, unknown>>>(),
  opLog: [] as string[],
  failOnSlotAddCount: 0,
  slotAddCalls: 0,
  failOnRegionOpen: false,
  incrementConflictsRemaining: 0,
  whereInCalls: 0,
}));

function colMap(name: string): Map<string, Record<string, unknown>> {
  let map = state.tables.get(name);
  if (!map) {
    map = new Map();
    state.tables.set(name, map);
  }
  return map;
}

function matchCondValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected !== 'object' || expected === null) return actual === expected;
  if ('$in' in expected) return (expected as { $in: unknown[] }).$in.includes(actual);
  if ('$lte' in expected) {
    return typeof actual === 'number' && actual <= (expected as { $lte: number }).$lte;
  }
  return actual === expected;
}

function matchCond(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(cond)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchCond(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (!matchCondValue(doc[k], v)) return false;
  }
  return true;
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    database: () => ({
      command: {
        gt: (v: unknown) => ({ $gt: v }),
        lte: (v: unknown) => ({ $lte: v }),
        in: (v: readonly unknown[]) => ({ $in: v }),
        or: (list: readonly Record<string, unknown>[]) => ({ $or: list }),
      },
      collection: (name: string) => ({
        add: ({ data }: { data: Record<string, unknown> }) => {
          state.opLog.push(`add:${name}`);
          if (name === 'slot') {
            state.slotAddCalls += 1;
            if (state.failOnSlotAddCount > 0 && state.slotAddCalls === state.failOnSlotAddCount) {
              return Promise.reject(new Error('network reset during slot batch'));
            }
          }
          const id = String(data._id);
          if (colMap(name).has(id)) return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
          colMap(name).set(id, { ...data });
          return Promise.resolve({ _id: id });
        },
        doc: (id: string) => ({
          get: () => {
            const doc = colMap(name).get(id);
            if (!doc) return Promise.reject(new Error('document does not exist'));
            return Promise.resolve({ data: { ...doc } });
          },
          update: ({ data }: { data: Record<string, unknown> }) => {
            state.opLog.push(`doc.update:${name}:${id}`);
            if (name === 'region' && state.failOnRegionOpen) {
              return Promise.reject(new Error('region update timeout'));
            }
            const doc = colMap(name).get(id);
            if (doc) Object.assign(doc, data);
            return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
          },
        }),
        where: (cond: Record<string, unknown>) => {
          const query = {
            orderBy: () => query,
            limit: () => query,
            get: () => {
              if (cond._id && typeof cond._id === 'object' && '$in' in cond._id) {
                state.whereInCalls += 1;
              }
              const data = Array.from(colMap(name).values()).filter((d) => matchCond(d, cond));
              return Promise.resolve({ data });
            },
            update: ({ data }: { data: Record<string, unknown> }) => {
              state.opLog.push(`where.update:${name}`);
              let updated = 0;
              for (const doc of colMap(name).values()) {
                if (matchCond(doc, cond)) {
                  Object.assign(doc, data);
                  updated += 1;
                }
              }
              return Promise.resolve({ stats: { updated } });
            },
          };
          return query;
        },
      }),
      runTransaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => {
        if (state.incrementConflictsRemaining > 0) {
          state.incrementConflictsRemaining -= 1;
          throw new Error('DATABASE_TRANSACTION_CONFLICT');
        }
        return run({
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => {
                const doc = colMap(name).get(id);
                if (!doc) return Promise.reject(new Error('document does not exist'));
                return Promise.resolve({ data: { ...doc } });
              },
              update: ({ data }: { data: Record<string, unknown> }) => {
                const doc = colMap(name).get(id);
                if (doc) Object.assign(doc, data);
                return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
              },
            }),
          }),
        });
      },
    }),
  },
}));

import { createCloudbaseWorldRepository } from './world-repository';

describe('云开发 world 仓储', () => {
  beforeEach(() => {
    state.tables.clear();
    state.opLog = [];
    state.failOnSlotAddCount = 0;
    state.slotAddCalls = 0;
    state.failOnRegionOpen = false;
    state.incrementConflictsRemaining = 0;
    state.whereInCalls = 0;
  });

  it('createCountryBundleIdempotent 先写全量子文档再写 country，中途失败重跑可补齐全部缺失文档', async () => {
    const repo = createCloudbaseWorldRepository();
    const bundle = buildCountryBundle(1, 1_700_000_000_000);

    // 模拟写第 20 个 slot 时中断：country 尚未提交
    state.failOnSlotAddCount = 20;
    await expect(repo.createCountryBundleIdempotent(bundle)).rejects.toThrow('network reset');
    expect(colMap('country').has('c_1')).toBe(false);
    expect(colMap('slot').size).toBeLessThan(bundle.slots.length);

    // 恢复后重跑幂等补齐全部子文档并在最后提交 country
    state.failOnSlotAddCount = 0;
    state.opLog = [];
    const res = await repo.createCountryBundleIdempotent(bundle);
    expect(res.created).toBe(true);
    expect(colMap('country').has('c_1')).toBe(true);
    expect(colMap('slot').size).toBe(bundle.slots.length);
    expect(colMap('region').size).toBe(bundle.regions.length);
    expect(colMap('gateway').size).toBe(bundle.gateways.length);
    expect(state.opLog[state.opLog.length - 1]).toBe('add:country');

    // 再次调用直接命中 country 返回 created=false
    const dup = await repo.createCountryBundleIdempotent(bundle);
    expect(dup.created).toBe(false);
  });

  it('markRegionOpen 先开放 slot.free 再把 region.state 置为 open，中途失败可幂等重跑', async () => {
    const repo = createCloudbaseWorldRepository();
    colMap('region').set('c_1_1', {
      _id: 'c_1_1',
      state: 'generating',
      opened_at: null,
      city_count: 0,
    });
    colMap('slot').set('c_1_1_1', {
      _id: 'c_1_1_1',
      region_id: 'c_1_1',
      city_id: null,
      free: false,
    });

    state.failOnRegionOpen = true;
    await expect(repo.markRegionOpen('c_1_1', 1234)).rejects.toThrow('region update timeout');
    expect(colMap('slot').get('c_1_1_1')?.free).toBe(true);
    expect(colMap('region').get('c_1_1')?.state).toBe('generating');

    state.failOnRegionOpen = false;
    state.opLog = [];
    await repo.markRegionOpen('c_1_1', 1234);
    expect(state.opLog).toEqual(['where.update:slot', 'doc.update:region:c_1_1']);
    expect(colMap('region').get('c_1_1')).toMatchObject({ state: 'open', opened_at: 1234 });
  });

  it('incrementRegionCityCount 遇到事务冲突自动重试并在达到 SLOTS_PER_REGION 时标记 full', async () => {
    const repo = createCloudbaseWorldRepository();
    colMap('region').set('c_1_1', {
      _id: 'c_1_1',
      country_id: 'c_1',
      country_seq: 1,
      seq: 1,
      state: 'open',
      city_count: SLOTS_PER_REGION - 1,
    });

    state.incrementConflictsRemaining = 2;
    const updated = await repo.incrementRegionCityCount('c_1_1');
    expect(updated?.city_count).toBe(SLOTS_PER_REGION);
    expect(updated?.state).toBe('full');
  });

  it('findBorderPairsByIds 空数组直接返回且非空使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseWorldRepository();
    expect(await repo.findBorderPairsByIds([])).toEqual([]);
    expect(state.whereInCalls).toBe(0);

    colMap('border_pair').set('a_b', {
      _id: 'a_b',
      slot_a: 'a',
      slot_b: 'b',
      city_a: null,
      city_b: null,
      ports: {},
    });
    colMap('border_pair').set('b_c', {
      _id: 'b_c',
      slot_a: 'b',
      slot_b: 'c',
      city_a: null,
      city_b: null,
      ports: {},
    });

    const pairs = await repo.findBorderPairsByIds(['a_b', 'b_c', 'missing']);
    expect(pairs).toHaveLength(2);
    expect(state.whereInCalls).toBe(1);
  });

  it('decrementRegionCityCount 把 full 地区降回 open，findGatewayById 与 findGatewaysBySlotId 按口岸查询', async () => {
    const repo = createCloudbaseWorldRepository();
    colMap('region').set('c_1_1', {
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

    colMap('gateway').set('gw_1', {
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
    const reg2 = colMap('region').get('c_1_2');
    if (reg2) {
      reg2.state = 'full';
      reg2.next_settle_at = 15_000;
    }
    const reg3 = colMap('region').get('c_1_3');
    if (reg3) {
      reg3.state = 'generating';
      reg3.next_settle_at = 12_000;
    }

    const due = await repo.listDueSettlementRegions(25_000, 10);
    expect(due.map((r) => r.id)).toEqual(['c_1_2', 'c_1_1']);

    // 原子租约：第一次成功推进，第二次用旧 expectedNextSettleAt 必返回 false
    expect(await repo.claimRegionSettlementLease('c_1_1', 20_000, 30_000)).toBe(true);
    expect(colMap('region').get('c_1_1')?.next_settle_at).toBe(30_000);
    expect(await repo.claimRegionSettlementLease('c_1_1', 20_000, 40_000)).toBe(false);

    // 河网、口岸与全国家 slot 查询
    expect((await repo.findRiverNetworkByCountry('c_1'))?.country_id).toBe('c_1');
    expect((await repo.listGatewaysByCountry('c_1')).length).toBe(bundle.gateways.length);
    expect((await repo.listSlotsByCountry('c_1')).length).toBe(bundle.slots.length);
  });
});
