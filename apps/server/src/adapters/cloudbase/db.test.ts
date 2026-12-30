import { describe, expect, it, vi } from 'vitest';
import {
  fromStoredDoc,
  getDocOrNull,
  isDocumentNotFoundError,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDocument,
} from './db';

function makeDocRef(getImpl: () => Promise<{ data?: unknown }>): CloudbaseDocument {
  return {
    get: getImpl as CloudbaseDocument['get'],
    update: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
  };
}

describe('云数据库通用辅助（db.ts）', () => {
  it('getDocOrNull 仅对明确文档不存在错误返回 null，非缺失异常必须重新抛出', async () => {
    const existing = makeDocRef(() => Promise.resolve({ data: { _id: 'd1', name: '青川市' } }));
    expect(await getDocOrNull(existing)).toEqual({ _id: 'd1', name: '青川市' });

    const emptyData = makeDocRef(() => Promise.resolve({ data: null }));
    expect(await getDocOrNull(emptyData)).toBeNull();

    const notExistMsg = makeDocRef(() =>
      Promise.reject(new Error('document.get:fail document does not exist')),
    );
    expect(await getDocOrNull(notExistMsg)).toBeNull();

    const notExistCode = makeDocRef(() =>
      Promise.reject(
        Object.assign(new Error('missing'), { errCode: 'DATABASE_DOCUMENT_NOT_EXIST' }),
      ),
    );
    expect(await getDocOrNull(notExistCode)).toBeNull();

    const docNotFoundCode = makeDocRef(() =>
      Promise.reject(Object.assign(new Error('missing'), { code: 'DOCUMENT_NOT_FOUND' })),
    );
    expect(await getDocOrNull(docNotFoundCode)).toBeNull();

    const networkTimeout = makeDocRef(() =>
      Promise.reject(new Error('document.get:fail request network timeout')),
    );
    await expect(getDocOrNull(networkTimeout)).rejects.toThrow('network timeout');

    const txConflict = makeDocRef(() =>
      Promise.reject(new Error('document.get:fail DATABASE_TRANSACTION_CONFLICT')),
    );
    await expect(getDocOrNull(txConflict)).rejects.toThrow('DATABASE_TRANSACTION_CONFLICT');
  });

  it('准确识别主键重复/事务冲突、文档缺失以及 _id/id 双向转换', () => {
    expect(isDocumentNotFoundError(new Error('document.get:fail timeout'))).toBe(false);
    expect(isDocumentNotFoundError(new Error('record not exist'))).toBe(true);
    expect(isDuplicateKeyOrConflictError({ errCode: 'DATABASE_TRANSACTION_CONFLICT' })).toBe(true);
    expect(isDuplicateKeyOrConflictError(new Error('E11000 duplicate key'))).toBe(true);
    expect(isDuplicateKeyOrConflictError(new Error('random error'))).toBe(false);

    const stored = toStoredDoc({ id: 'city_1', name: '临江城' });
    expect(stored).toEqual({ _id: 'city_1', name: '临江城' });
    expect(fromStoredDoc(stored)).toEqual({ id: 'city_1', name: '临江城' });
  });
});
