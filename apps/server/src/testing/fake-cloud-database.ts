import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

/** 云数据库里的一份文档，主键在 `_id`。 */
export type FakeRecord = Record<string, unknown>;

interface FakeOrder {
  readonly field: string;
  readonly order: 'asc' | 'desc';
}

/** 一次数据库调用；查询条件和写入内容都是 SDK 编码以后、发给服务器的样子。 */
export interface FakeDbCall {
  readonly op: 'get' | 'query' | 'add' | 'set' | 'update' | 'updateMany' | 'remove' | 'transaction';
  /** 开始事务时为空。 */
  readonly collection: string;
  readonly id?: string;
  readonly where?: FakeRecord;
  readonly data?: FakeRecord;
  readonly orders?: readonly FakeOrder[];
}

interface FakeQuery {
  field(projection: FakeRecord): FakeQuery;
  orderBy(field: string, order: FakeOrder['order']): FakeQuery;
  limit(max: number): FakeQuery;
  get(): Promise<{ data: FakeRecord[] }>;
}

interface WriteOptions {
  readonly data: FakeRecord;
}

interface SdkSerializer {
  encodeEJSON(value: FakeRecord, raw: boolean): string;
}

type FakeTable = Map<string, FakeRecord>;
type UndoWrite = () => void;

const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 1_000;

/**
 * 取出 wx-server-sdk 实际使用的那一份数据库指令和序列化代码。
 *
 * 云函数里的指令识别、条件编码和更新编码都由它完成，假数据库用同一份代码，才测得出编码带来的问题。
 */
function loadSdkInternals() {
  const fromServer = createRequire(import.meta.url);
  const fromWxSdk = createRequire(fromServer.resolve('wx-server-sdk'));
  const fromNodeSdk = createRequire(fromWxSdk.resolve('@cloudbase/node-sdk'));
  const load = (path: string): unknown =>
    fromNodeSdk(`@cloudbase/database/dist/commonjs/${path}.js`);
  const { Command } = load('command') as { Command: object };
  const { UpdateSerializer } = load('serializer/update') as { UpdateSerializer: SdkSerializer };
  const { QuerySerializer } = load('serializer/query') as { QuerySerializer: SdkSerializer };
  const { serialize } = load('serializer/datatype') as { serialize: (value: unknown) => unknown };
  const { stringifyByEJSON, parseByEJSON } = load('utils/utils') as {
    stringifyByEJSON: (value: unknown) => string;
    parseByEJSON: (text: string) => FakeRecord;
  };
  return {
    command: Command,
    encodeDocument: (data: FakeRecord) => parseByEJSON(stringifyByEJSON(serialize(data))),
    encodeUpdate: (data: FakeRecord) => parseByEJSON(UpdateSerializer.encodeEJSON(data, false)),
    encodeWhere: (where: FakeRecord) => parseByEJSON(QuerySerializer.encodeEJSON(where, false)),
  };
}

const sdk = loadSdkInternals();

function isRecord(value: unknown): value is FakeRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPath(doc: FakeRecord, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((current, part) => (isRecord(current) ? current[part] : undefined), doc);
}

/** 找到点号路径最后一段所在的对象；和 MongoDB 一样补上缺失的上级，上级是 `null` 或基本类型时报错。 */
function resolveUpdateTarget(doc: FakeRecord, path: string): { parent: FakeRecord; key: string } {
  const parts = path.split('.');
  let parent = doc;
  for (const [index, part] of parts.slice(0, -1).entries()) {
    if (parent[part] === undefined) parent[part] = {};
    const child = parent[part];
    if (!isRecord(child)) {
      const field = String(parts[index + 1]);
      throw new Error(`Cannot create field '${field}' in element {${part}: ${String(child)}}`);
    }
    parent = child;
  }
  return { parent, key: String(parts.at(-1)) };
}

function applyOperator(
  doc: FakeRecord,
  operator: string,
  [path, value]: readonly [string, unknown],
): void {
  const { parent, key } = resolveUpdateTarget(doc, path);
  if (operator === '$set') {
    parent[key] = value;
    return;
  }
  if (operator !== '$inc') throw new Error(`假数据库没有实现更新操作 ${operator}`);
  const previous = parent[key] === undefined ? 0 : parent[key];
  if (typeof previous !== 'number') {
    throw new Error(`Cannot apply $inc to a value of non-numeric type: ${path}`);
  }
  parent[key] = previous + Number(value);
}

function applyUpdate(doc: FakeRecord, encoded: FakeRecord): FakeRecord {
  const next = structuredClone(doc);
  for (const [operator, fields] of Object.entries(encoded)) {
    for (const entry of Object.entries(fields as FakeRecord)) {
      applyOperator(next, operator, entry);
    }
  }
  return next;
}

/** 不同类型的值不比大小，和 MongoDB 的范围条件一致。 */
function compareSameType(actual: unknown, bound: unknown): number | null {
  if (typeof actual === 'number' && typeof bound === 'number') return actual - bound;
  if (typeof actual === 'string' && typeof bound === 'string') {
    if (actual === bound) return 0;
    return actual < bound ? -1 : 1;
  }
  return null;
}

/** 条件是 `null` 时也选中没有这个字段的文档。 */
function matchEqual(actual: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(actual ?? null, expected);
}

const RANGE_OPERATORS: Readonly<Record<string, (diff: number) => boolean>> = {
  $gt: (diff) => diff > 0,
  $gte: (diff) => diff >= 0,
  $lt: (diff) => diff < 0,
  $lte: (diff) => diff <= 0,
};

function matchOperator(actual: unknown, operator: string, expected: unknown): boolean {
  if (operator === '$in') return (expected as unknown[]).some((item) => matchEqual(actual, item));
  if (operator === '$ne') return !matchEqual(actual, expected);
  const check = RANGE_OPERATORS[operator];
  if (!check) throw new Error(`假数据库没有实现查询条件 ${operator}`);
  const diff = compareSameType(actual, expected);
  return diff !== null && check(diff);
}

function matchField(actual: unknown, expected: unknown): boolean {
  if (isRecord(expected)) {
    const entries = Object.entries(expected);
    if (entries.length > 0 && entries.every(([key]) => key.startsWith('$'))) {
      return entries.every(([operator, value]) => matchOperator(actual, operator, value));
    }
  }
  return matchEqual(actual, expected);
}

function matchWhere(doc: FakeRecord, where: FakeRecord): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$and') return (expected as FakeRecord[]).every((sub) => matchWhere(doc, sub));
    if (key === '$or') return (expected as FakeRecord[]).some((sub) => matchWhere(doc, sub));
    return matchField(readPath(doc, key), expected);
  });
}

function compareByOrders(a: FakeRecord, b: FakeRecord, orders: readonly FakeOrder[]): number {
  for (const { field, order } of orders) {
    const diff = compareSameType(readPath(a, field), readPath(b, field)) ?? 0;
    if (diff !== 0) return order === 'desc' ? -diff : diff;
  }
  return 0;
}

/**
 * 测试用的云数据库，接口和 wx-server-sdk 的 `cloud.database()` 相同。
 *
 * 指令和编码用 SDK 自己的代码，更新按 MongoDB 的规则执行，事务失败时撤销已经写下的内容。
 */
export class FakeCloudDatabase {
  readonly command = sdk.command;

  /** 每次调用执行之前运行，用来记录调用；它抛出的错误就是这次调用的错误。 */
  onCall: ((call: FakeDbCall) => void) | null = null;

  readonly #tables = new Map<string, FakeTable>();
  #conflictsLeft = 0;

  /** 直接读写一个集合，用来造数据和看结果。 */
  table(name: string): FakeTable {
    let table = this.#tables.get(name);
    if (!table) {
      table = new Map();
      this.#tables.set(name, table);
    }
    return table;
  }

  /** 让接下来的这么多次事务都以写冲突失败。 */
  failTransactions(count: number): void {
    this.#conflictsLeft = count;
  }

  /** 清空全部集合，取消调用记录和写冲突；之前拿到的集合引用继续有效。 */
  reset(): void {
    for (const table of this.#tables.values()) table.clear();
    this.onCall = null;
    this.#conflictsLeft = 0;
  }

  collection(name: string) {
    return {
      ...this.#documents(name, null),
      where: (where: FakeRecord) => this.#selection(name, sdk.encodeWhere(where)),
      orderBy: (field: string, order: FakeOrder['order']) =>
        this.#query(name, {}, [{ field, order }]),
      limit: (max: number) => this.#query(name, {}, []).limit(max),
    };
  }

  async runTransaction<T>(run: (transaction: unknown) => Promise<T>): Promise<T> {
    await this.#invoke({ op: 'transaction', collection: '' }, () => {
      if (this.#conflictsLeft === 0) return;
      this.#conflictsLeft -= 1;
      throw new Error('DATABASE_TRANSACTION_CONFLICT');
    });
    const undoWrites: UndoWrite[] = [];
    try {
      return await run({ collection: (name: string) => this.#documents(name, undoWrites) });
    } catch (error) {
      for (const undo of undoWrites.reverse()) undo();
      throw error;
    }
  }

  #invoke<T>(call: FakeDbCall, action: () => T): Promise<T> {
    return new Promise((resolve) => {
      this.onCall?.(call);
      resolve(action());
    });
  }

  #write(collection: string, doc: FakeRecord, undoWrites: UndoWrite[] | null): void {
    const table = this.table(collection);
    const id = String(doc._id);
    const previous = table.get(id);
    undoWrites?.push(() => {
      if (previous) table.set(id, previous);
      else table.delete(id);
    });
    table.set(id, doc);
  }

  #documents(collection: string, undoWrites: UndoWrite[] | null) {
    const table = this.table(collection);
    return {
      add: ({ data }: WriteOptions) => {
        const doc = sdk.encodeDocument(data);
        const id = String(doc._id);
        return this.#invoke({ op: 'add', collection, id, data: doc }, () => {
          if (table.has(id)) throw new Error('DOCUMENT_ID_EXIST');
          this.#write(collection, doc, undoWrites);
          return { _id: id };
        });
      },
      doc: (id: string) => ({
        get: () =>
          this.#invoke({ op: 'get', collection, id }, () => {
            const doc = table.get(id);
            if (!doc) throw new Error('document.get:fail document does not exist');
            return { data: structuredClone(doc) };
          }),
        set: ({ data }: WriteOptions) => {
          const doc = { ...sdk.encodeDocument(data), _id: id };
          return this.#invoke({ op: 'set', collection, id, data: doc }, () => {
            this.#write(collection, doc, undoWrites);
            return { stats: { updated: 1 } };
          });
        },
        update: ({ data }: WriteOptions) => {
          const encoded = sdk.encodeUpdate(data);
          return this.#invoke({ op: 'update', collection, id, data: encoded }, () => {
            const doc = table.get(id);
            if (doc) this.#write(collection, applyUpdate(doc, encoded), undoWrites);
            return { stats: { updated: doc ? 1 : 0 } };
          });
        },
        remove: () =>
          this.#invoke({ op: 'remove', collection, id }, () => {
            const previous = table.get(id);
            if (previous) {
              undoWrites?.push(() => {
                table.set(id, previous);
              });
              table.delete(id);
            }
            return { stats: { removed: previous ? 1 : 0 } };
          }),
      }),
    };
  }

  #findAll(collection: string, where: FakeRecord): FakeRecord[] {
    return Array.from(this.table(collection).values()).filter((doc) => matchWhere(doc, where));
  }

  #query(
    collection: string,
    where: FakeRecord,
    orders: readonly FakeOrder[],
    limit = DEFAULT_QUERY_LIMIT,
  ): FakeQuery {
    const query: FakeQuery = {
      field: () => query,
      orderBy: (field, order) =>
        this.#query(collection, where, [...orders, { field, order }], limit),
      limit: (max) => this.#query(collection, where, orders, Math.min(max, MAX_QUERY_LIMIT)),
      get: () =>
        this.#invoke({ op: 'query', collection, where, orders }, () => ({
          data: this.#findAll(collection, where)
            .sort((a, b) => compareByOrders(a, b, orders))
            .slice(0, limit)
            .map((doc) => structuredClone(doc)),
        })),
    };
    return query;
  }

  #selection(collection: string, where: FakeRecord) {
    return {
      ...this.#query(collection, where, []),
      update: ({ data }: WriteOptions) => {
        const encoded = sdk.encodeUpdate(data);
        return this.#invoke({ op: 'updateMany', collection, where, data: encoded }, () => {
          const matched = this.#findAll(collection, where);
          for (const doc of matched) this.#write(collection, applyUpdate(doc, encoded), null);
          return { stats: { updated: matched.length } };
        });
      },
      remove: () =>
        this.#invoke({ op: 'remove', collection, where }, () => {
          const matched = this.#findAll(collection, where);
          for (const doc of matched) this.table(collection).delete(String(doc._id));
          return { stats: { removed: matched.length } };
        }),
    };
  }
}
