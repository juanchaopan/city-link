import type { VerifiedDataStorage } from '../../modules/city/repository/city-repository';
import { createMemoryDatabase, type MemoryDatabase } from './store';

/** 内存版已核数据与参观快照文件存储（浏览器与单元测试共用，无 Node API）。 */
export function createMemoryVerifiedStorage(
  db: MemoryDatabase = createMemoryDatabase(),
): VerifiedDataStorage {
  return {
    read(fileId) {
      if (fileId.trim().length === 0) return Promise.resolve(null);
      const bytes = db.verifiedFiles.get(fileId);
      return Promise.resolve(bytes ? bytes.slice() : null);
    },
    write(path, bytes) {
      db.verifiedFiles.set(path, bytes.slice());
      return Promise.resolve(path);
    },
    remove(fileId) {
      db.verifiedFiles.delete(fileId);
      return Promise.resolve();
    },
    getTempFileUrl(fileIdOrPath) {
      const target = fileIdOrPath.trim();
      if (target.length === 0) return Promise.resolve(null);
      return Promise.resolve(db.verifiedFiles.has(target) ? target : null);
    },
  };
}
