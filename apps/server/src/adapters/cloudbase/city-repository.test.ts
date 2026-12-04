import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateCityTxInput, MailDoc } from '../../modules/city/repository/city-repository';

interface MockDbState {
  tables: Map<string, Map<string, Record<string, unknown>>>;
}

const mockDb: MockDbState = vi.hoisted(() => ({
  tables: new Map(),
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

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    database: () => ({
      command: {
        gt: (v: unknown) => ({ $gt: v }),
        inc: (delta: number) => ({ $inc: delta }),
      },
      collection: (name: string) => ({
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
                const doc = getTable(name).get(id);
                if (doc) applyUpdate(doc, data);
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
      session_id: 'sess-1',
      session_at: 1_700_000_000_000,
      config_version: 1,
      schema_version: 1,
      sync_seq: 0,
      last_sync_at: 1_700_000_000_000,
      name: '青川市',
      name_status: 'approved',
      name_changed_at: null,
      level: 1,
      xp: 0,
      xp_total: 0,
      money: 0,
      credits_applied: 0,
      adjust_pending: 0,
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
      border_version: 0,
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

describe('云开发 city 仓储', () => {
  beforeEach(() => {
    mockDb.tables.clear();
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

    // p2 不能抢占 p1 有效留位
    expect(await repo.createCityTransaction(sampleTxInput('p2', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'SLOT_TAKEN',
    });

    // p1 成功提交 7 文档事务
    expect(await repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).toEqual({ ok: true });
    expect(getTable('slot').get('c_1_1_1')).toMatchObject({ free: false, city_id: 'p1_1' });
    expect(getTable('player').get('p1')).toMatchObject({ city_id: 'p1_1', city_count: 1 });
    expect(getTable('city').has('p1_1')).toBe(true);
    expect(getTable('city_summary').has('p1_1')).toBe(true);
    expect(getTable('city_inbox').has('p1_1')).toBe(true);
    expect(getTable('credit_counter').has('p1_1')).toBe(true);
    expect(getTable('credit').has('opening:p1_1')).toBe(true);

    // 同一玩家并发再次建城返回 PLAYER_ALREADY_HAS_CITY
    expect(await repo.createCityTransaction(sampleTxInput('p1', 'c_1_1_1'))).toEqual({
      ok: false,
      reason: 'PLAYER_ALREADY_HAS_CITY',
    });
  });

  it('deliverMoveInMailIdempotent 仅首次写入站内信并递增 mail_version', async () => {
    const repo = createCloudbaseCityRepository();
    getTable('city_inbox').set('p1_1', { _id: 'p1_1', mail_version: 0 });
    const mail: MailDoc = {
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

    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(true);
    expect(getTable('city_inbox').get('p1_1')?.mail_version).toBe(1);

    expect(await repo.deliverMoveInMailIdempotent(mail, 'p1_1')).toBe(false);
    expect(getTable('city_inbox').get('p1_1')?.mail_version).toBe(1);
  });
});
