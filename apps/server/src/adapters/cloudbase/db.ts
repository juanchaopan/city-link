import { cloud } from './cloud';

/** 微信云数据库单次查询最大条数上限（默认仅 100，批量查询须显式传 1000）。 */
export const CLOUDBASE_MAX_LIMIT = 1000;

const DUPLICATE_CONFLICT_CODES = new Set<string>([
  '11000',
  'E11000',
  'DOCUMENT_ID_EXIST',
  'DuplicateKey',
  'DATABASE_TRANSACTION_CONFLICT',
]);

const DUPLICATE_CONFLICT_PATTERNS = [
  'e11000',
  'document_id_exist',
  'duplicate',
  'database_transaction_conflict',
  'transaction conflict',
  'transaction is conflict',
  'already exist',
];

const NOT_FOUND_CODES = new Set<string>(['DOCUMENT_NOT_FOUND', 'DATABASE_DOCUMENT_NOT_EXIST']);

const NOT_FOUND_PATTERNS = [
  'does not exist',
  'not exist',
  'document_not_found',
  'database_document_not_exist',
];

const COLLECTION_NOT_EXIST_CODES = new Set<string>([
  'DATABASE_COLLECTION_NOT_EXIST',
  'COLLECTION_NOT_EXIST',
  '-502005',
]);

const COLLECTION_NOT_EXIST_PATTERNS = [
  'database collection not exists',
  'collection not exist',
  'database_collection_not_exist',
];

export interface CloudbaseQueryResult<T> {
  data: T[];
}

export interface CloudbaseDocGetResult<T> {
  data?: T | null;
}

export interface CloudbaseUpdateResult {
  stats?: { updated?: number };
}

export interface CloudbaseRemoveResult {
  stats?: { removed?: number };
}

interface CloudbaseWriteOptions {
  data: Record<string, unknown>;
}

export interface CloudbaseQuery {
  field(projection: Record<string, boolean | number>): CloudbaseQuery;
  orderBy(field: string, order: 'asc' | 'desc'): CloudbaseQuery;
  limit(max: number): CloudbaseQuery;
  get<T>(): Promise<CloudbaseQueryResult<T>>;
}

/** `where` 选出的全部文档；批量更新和删除只能直接接在 `where` 后面。 */
export interface CloudbaseSelection extends CloudbaseQuery {
  update(options: CloudbaseWriteOptions): Promise<CloudbaseUpdateResult>;
  remove(): Promise<CloudbaseRemoveResult>;
}

export interface CloudbaseDocument {
  get<T>(): Promise<CloudbaseDocGetResult<T>>;
  update(options: CloudbaseWriteOptions): Promise<CloudbaseUpdateResult>;
  set(options: CloudbaseWriteOptions): Promise<unknown>;
  remove(): Promise<CloudbaseRemoveResult>;
}

export interface CloudbaseTxCollection {
  doc(id: string): CloudbaseDocument;
  add(options: CloudbaseWriteOptions): Promise<unknown>;
}

export interface CloudbaseCollection extends CloudbaseTxCollection {
  where(condition: Record<string, unknown>): CloudbaseSelection;
  orderBy(field: string, order: 'asc' | 'desc'): CloudbaseQuery;
  limit(max: number): CloudbaseQuery;
}

export interface CloudbaseTransaction {
  collection(name: string): CloudbaseTxCollection;
}

export interface CloudbaseCommand {
  gt(value: unknown): unknown;
  gte(value: unknown): unknown;
  lt(value: unknown): unknown;
  lte(value: unknown): unknown;
  neq(value: unknown): unknown;
  in(values: readonly unknown[]): unknown;
  inc(delta: number): unknown;
  and(conditions: readonly unknown[]): unknown;
  or(conditions: readonly Record<string, unknown>[]): unknown;
}

export interface CloudbaseDatabase {
  command: CloudbaseCommand;
  collection(name: string): CloudbaseCollection;
  runTransaction<T>(run: (transaction: CloudbaseTransaction) => Promise<T>): Promise<T>;
}

/** wx-server-sdk 的数据库实例；`set` 指令只在统一的写入编码里用，不向仓储开放。 */
interface SdkDatabase extends CloudbaseDatabase {
  command: CloudbaseCommand & { set(value: unknown): unknown };
}

type UpdateEncoder = (options: CloudbaseWriteOptions) => CloudbaseWriteOptions;

/** SDK 的指令、日期和数组都不是普通对象，所以按原型就能区分。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copyWithoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyWithoutUndefined);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .map(([key, child]) => [key, copyWithoutUndefined(child)]),
  );
}

/**
 * 让 `update` 整体替换值是对象的字段，和内存适配器一致。
 *
 * SDK 会把嵌套的普通对象拆成点号路径逐个 `$set`：库里的字段是 `null` 时 MongoDB 拒绝在它下面建字段，
 * 是对象时少写的键会留下旧值，空对象则整个丢掉。包成 `set` 指令后 SDK 就原样写入整个对象。
 * SDK 不清理指令里数组元素的 `undefined`，会写成 `null`，所以先去掉。
 *
 * 只包装顶层字段，指令要放在顶层；只改对象里的一个字段时，键写成点号路径。
 */
function createUpdateEncoder(command: SdkDatabase['command']): UpdateEncoder {
  return ({ data }) => ({
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key,
        isPlainObject(value) ? command.set(copyWithoutUndefined(value)) : value,
      ]),
    ),
  });
}

function wrapTxCollection(
  collection: CloudbaseTxCollection,
  encode: UpdateEncoder,
): CloudbaseTxCollection {
  return {
    doc: (id) => {
      const document = collection.doc(id);
      return {
        get: () => document.get(),
        set: (options) => document.set(options),
        update: (options) => document.update(encode(options)),
        remove: () => document.remove(),
      };
    },
    add: (options) => collection.add(options),
  };
}

function wrapCollection(
  collection: CloudbaseCollection,
  encode: UpdateEncoder,
): CloudbaseCollection {
  return {
    ...wrapTxCollection(collection, encode),
    where: (condition) => {
      const selection = collection.where(condition);
      return {
        field: (projection) => selection.field(projection),
        orderBy: (field, order) => selection.orderBy(field, order),
        limit: (max) => selection.limit(max),
        get: () => selection.get(),
        update: (options) => selection.update(encode(options)),
        remove: () => selection.remove(),
      };
    },
    orderBy: (field, order) => collection.orderBy(field, order),
    limit: (max) => collection.limit(max),
  };
}

/** 获取类型化的云数据库实例；集合、条件和事务上的 `update` 都整体替换值是对象的字段。 */
export function getDatabase(): CloudbaseDatabase {
  const database = cloud.database() as unknown as SdkDatabase;
  const encode = createUpdateEncoder(database.command);
  return {
    command: database.command,
    collection: (name) => wrapCollection(database.collection(name), encode),
    runTransaction: (run) =>
      database.runTransaction((transaction) =>
        run({ collection: (name) => wrapTxCollection(transaction.collection(name), encode) }),
      ),
  };
}

function extractErrorText(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const parts = [record.message, record.errMsg].filter(
      (value): value is string => typeof value === 'string',
    );
    return parts.join(' ');
  }
  return typeof error === 'string' ? error : '';
}

function hasErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  for (const key of ['errCode', 'code']) {
    const value = record[key];
    if ((typeof value === 'string' || typeof value === 'number') && codes.has(String(value))) {
      return true;
    }
  }
  return false;
}

/** 判断云数据库异常是否为主键重复或事务写冲突。 */
export function isDuplicateKeyOrConflictError(error: unknown): boolean {
  if (hasErrorCode(error, DUPLICATE_CONFLICT_CODES)) return true;
  const normalized = extractErrorText(error).toLowerCase();
  return DUPLICATE_CONFLICT_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** 判断 doc(id).get() 异常是否为文档不存在（wx-server-sdk 在单文档缺失时会抛错）。 */
export function isDocumentNotFoundError(error: unknown): boolean {
  if (hasErrorCode(error, NOT_FOUND_CODES)) return true;
  const normalized = extractErrorText(error).toLowerCase();
  return NOT_FOUND_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** 判断集合尚未在云端创建导致的异常（供清理未来扩展集合时容错）。 */
export function isCollectionNotExistError(error: unknown): boolean {
  if (hasErrorCode(error, COLLECTION_NOT_EXIST_CODES)) return true;
  const normalized = extractErrorText(error).toLowerCase();
  return COLLECTION_NOT_EXIST_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** 云数据库集合中以 _id 为主键的文档形态。 */
export type StoredDoc<T extends { id: string }> = Omit<T, 'id'> & { _id: string };

/** 领域文档（id）转为云数据库文档（_id）。 */
export function toStoredDoc<T extends { id: string }>(doc: T): StoredDoc<T> {
  const { id, ...rest } = doc;
  return { _id: id, ...rest };
}

/** 云数据库文档（_id）还原为领域文档（id）。 */
export function fromStoredDoc<T extends { id: string }>(record: StoredDoc<T>): T {
  const { _id, ...rest } = record;
  return { id: _id, ...rest } as unknown as T;
}

const DEFAULT_TX_RETRIES = 3;

/** 执行云数据库事务，在主键重复或写冲突时自动重试指定次数。 */
export async function runWithTxRetries<T>(
  fn: () => Promise<T>,
  maxRetries = DEFAULT_TX_RETRIES,
): Promise<T> {
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= maxRetries) {
        throw error;
      }
    }
  }
  throw new Error('事务重试耗尽');
}

const MAX_ID_QUERY_BATCH = 100;

/** 安全按主键读取单个文档，不存在时返回 null。 */
export async function getDocOrNull<T>(docRef: CloudbaseDocument): Promise<T | null> {
  try {
    const result = await docRef.get<T>();
    return result.data ?? null;
  } catch (error) {
    if (isDocumentNotFoundError(error)) return null;
    throw error;
  }
}

/** 分片去重批量按主键（`_id`）读取文档并还原为领域文档（`id`）。 */
export async function findDocsByIds<T extends { id: string }>(
  db: CloudbaseDatabase,
  collection: string,
  ids: readonly string[],
): Promise<T[]> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return [];
  const results: T[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_ID_QUERY_BATCH) {
    const batch = uniqueIds.slice(i, i + MAX_ID_QUERY_BATCH);
    const res = await db
      .collection(collection)
      .where({ _id: db.command.in(batch) })
      .limit(MAX_ID_QUERY_BATCH)
      .get<StoredDoc<T>>();
    for (const doc of res.data) {
      results.push(fromStoredDoc(doc));
    }
  }
  return results;
}
