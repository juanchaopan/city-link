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

export interface CloudbaseQuery {
  field(projection: Record<string, boolean | number>): CloudbaseQuery;
  orderBy(field: string, order: 'asc' | 'desc'): CloudbaseQuery;
  limit(max: number): CloudbaseQuery;
  get<T>(): Promise<CloudbaseQueryResult<T>>;
  update(options: { data: Record<string, unknown> }): Promise<CloudbaseUpdateResult>;
  remove(): Promise<CloudbaseRemoveResult>;
}

export interface CloudbaseDocument {
  get<T>(): Promise<CloudbaseDocGetResult<T>>;
  update(options: { data: Record<string, unknown> }): Promise<CloudbaseUpdateResult>;
  set(options: { data: Record<string, unknown> }): Promise<unknown>;
}

export interface CloudbaseCollection {
  where(condition: Record<string, unknown>): CloudbaseQuery;
  doc(id: string): CloudbaseDocument;
  add(options: { data: Record<string, unknown> }): Promise<unknown>;
  orderBy(field: string, order: 'asc' | 'desc'): CloudbaseQuery;
  limit(max: number): CloudbaseQuery;
}

export interface CloudbaseTxCollection {
  doc(id: string): CloudbaseDocument;
  add(options: { data: Record<string, unknown> }): Promise<unknown>;
}

export interface CloudbaseTransaction {
  collection(name: string): CloudbaseTxCollection;
}

export interface CloudbaseCommand {
  gt(value: unknown): unknown;
  lt(value: unknown): unknown;
  lte(value: unknown): unknown;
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

/** 获取类型化的云数据库实例。 */
export function getDatabase(): CloudbaseDatabase {
  return cloud.database() as unknown as CloudbaseDatabase;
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
