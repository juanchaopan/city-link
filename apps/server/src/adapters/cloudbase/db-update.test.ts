import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeCloudDatabase,
  type FakeDbCall,
  type FakeRecord,
} from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { getDatabase } from './db';

type Update = (data: FakeRecord) => Promise<unknown>;

/** 三种能更新文档的写法，都更新 `city` 集合的 `c1`。 */
const UPDATE_ENTRIES: readonly { name: string; update: Update }[] = [
  {
    name: '集合的 doc().update',
    update: (data) => getDatabase().collection('city').doc('c1').update({ data }),
  },
  {
    name: '集合的 where().update',
    update: (data) => getDatabase().collection('city').where({ _id: 'c1' }).update({ data }),
  },
  {
    name: '事务的 doc().update',
    update: (data) =>
      getDatabase().runTransaction((tx) => tx.collection('city').doc('c1').update({ data })),
  },
];

function readCity(): FakeRecord | undefined {
  return fake.table('city').get('c1');
}

describe('云数据库统一写入（getDatabase）', () => {
  beforeEach(() => {
    fake.reset();
    fake.table('city').set('c1', { _id: 'c1', result: null, count: 1 });
  });

  it('SDK 原本的编码会拆开嵌套对象，父字段是 null 时写不进去，是对象时留下旧值', async () => {
    const doc = fake.collection('city').doc('c1');
    await expect(doc.update({ data: { result: { draft: { tax: 1 } } } })).rejects.toThrow(
      "Cannot create field 'draft' in element {result: null}",
    );

    fake.table('city').set('c1', { _id: 'c1', result: { kept: 1 } });
    await doc.update({ data: { result: { added: 2 } } });
    expect(readCity()).toEqual({ _id: 'c1', result: { kept: 1, added: 2 } });
  });

  describe.each(UPDATE_ENTRIES)('$name', ({ update }) => {
    it('值是对象的字段整体替换：从 null 变对象、换掉键、清空，再变回 null', async () => {
      const values = [
        { draft: { tax: 1 }, list: [{ id: 1 }] },
        { draft: null },
        { draft: { tax: 2 } },
        {},
        null,
      ];
      for (const result of values) {
        await update({ result });
        expect(readCity()).toEqual({ _id: 'c1', result, count: 1 });
      }
    });

    it('发给服务器的是一个完整的 $set，指令、日期、数组和点号路径保持原样', async () => {
      const calls: FakeDbCall[] = [];
      fake.onCall = (call) => {
        if (call.data) calls.push(call);
      };
      const at = new Date(1_700_000_000_000);
      const { command } = getDatabase();
      await update({ result: { draft: { tax: 1 }, planned: null } });
      await update({
        'result.draft.tax': 5,
        'result.planned': { amount: 3 },
        count: command.inc(2),
        list: [{ id: 1 }],
        at,
        text: 'a',
        empty: null,
      });

      expect(calls.map((call) => call.data)).toEqual([
        { $set: { result: { draft: { tax: 1 }, planned: null } } },
        {
          $set: {
            'result.draft.tax': 5,
            'result.planned': { amount: 3 },
            list: [{ id: 1 }],
            at,
            text: 'a',
            empty: null,
          },
          $inc: { count: 2 },
        },
      ]);
      expect(readCity()).toEqual({
        _id: 'c1',
        result: { draft: { tax: 5 }, planned: { amount: 3 } },
        count: 3,
        list: [{ id: 1 }],
        at,
        text: 'a',
        empty: null,
      });
    });

    it('去掉各层的 undefined，不写成 null，也不改动传入的对象', async () => {
      const result = { gone: undefined, ops: [{ id: 1, reason: undefined }], at: new Date(0) };
      await update({ result, skipped: undefined });

      expect(readCity()).toStrictEqual({
        _id: 'c1',
        result: { ops: [{ id: 1 }], at: new Date(0) },
        count: 1,
      });
      expect(result).toStrictEqual({
        gone: undefined,
        ops: [{ id: 1, reason: undefined }],
        at: new Date(0),
      });
    });
  });
});
