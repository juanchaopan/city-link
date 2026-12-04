import type { VerifiedDataStorage } from '../../modules/city/repository/city-repository';
import { createMemoryDatabase, type MemoryDatabase } from './store';

/** 内存版已核数据文件存储（浏览器与单元测试共用，无 Node API）。 */
export function createMemoryVerifiedStorage(
  db: MemoryDatabase = createMemoryDatabase(),
): VerifiedDataStorage {
  return {
    read(path) {
      const bytes = db.verifiedFiles.get(path);
      return Promise.resolve(bytes ? bytes.slice() : null);
    },
    write(path, bytes) {
      db.verifiedFiles.set(path, bytes.slice());
      return Promise.resolve();
    },
    remove(path) {
      db.verifiedFiles.delete(path);
      return Promise.resolve();
    },
  };
}
