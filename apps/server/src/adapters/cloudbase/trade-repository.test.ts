import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockCloudState {
  tables: Map<string, Map<string, Record<string, unknown>>>;
  files: Map<string, Buffer>;
}

const mockCloud: MockCloudState = vi.hoisted(() => ({
  tables: new Map(),
  files: new Map(),
}));

function getTable(name: string): Map<string, Record<string, unknown>> {
  let table = mockCloud.tables.get(name);
  if (!table) {
    table = new Map();
    mockCloud.tables.set(name, table);
  }
  return table;
}

function matchWhere(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(cond)) {
    if (typeof v === 'object' && v !== null && '$gt' in v) {
      if (typeof doc[k] !== 'number' || doc[k] <= (v as { $gt: number }).$gt) return false;
      continue;
    }
    if (doc[k] !== v) return false;
  }
  return true;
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
        in: (v: readonly unknown[]) => ({ $in: v }),
        inc: (delta: number) => ({ $inc: delta }),
      },
      collection: (name: string) => ({
        where: (cond: Record<string, unknown>) => {
          const query = {
            orderBy: () => query,
            limit: () => query,
            get: () => {
              const data = Array.from(getTable(name).values())
                .filter((d) => matchWhere(d, cond))
                .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
                .map((d) => ({ ...d }));
              return Promise.resolve({ data });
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

import { createCloudbaseTradeRepository } from './trade-repository';
import { createCloudbaseVerifiedStorage } from './verified-storage';

describe('云开发 trade 仓储与已核数据云存储', () => {
  beforeEach(() => {
    mockCloud.tables.clear();
    mockCloud.files.clear();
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

    // 2. 过路费入账写成了才扣 toll_pending，重复执行不扣
    const t1 = await repo.transferTollToCredit({
      cityId: 'p1_1',
      amount: 4_000,
      tollUpto: 5,
      gameDate: 5,
      nowMs: 2_000,
      cityGuard: { expectedSyncSeq: 1 },
    });
    expect(t1).toMatchObject({ status: 'created', credit: { seq: 3, amount: 4_000 } });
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

    // 3. cityGuard 不匹配直接 stale 停手
    const stale = await repo.transferTollToCredit({
      cityId: 'p1_1',
      amount: 2_500,
      tollUpto: 6,
      gameDate: 6,
      nowMs: 4_000,
      cityGuard: { expectedSyncSeq: 0 },
    });
    expect(stale.status).toBe('stale');

    // 4. listCredits 升序返回
    const page = await repo.listCredits('p1_1', 1, 100);
    expect(page.credits.map((c) => c.seq)).toEqual([2, 3]);
    expect(page.latestSeq).toBe(3);
  });

  it('云存储 VerifiedDataStorage 支持 write / read / remove', async () => {
    const storage = createCloudbaseVerifiedStorage('cloud://env');
    const path = 'verified/p1_1/1.ctvf.gz';
    const payload = new Uint8Array([1, 2, 3, 4, 5]);

    await storage.write(path, payload);
    const readBack = await storage.read(path);
    expect(readBack).toEqual(payload);

    await storage.remove(path);
    expect(await storage.read(path)).toBeNull();
  });
});
