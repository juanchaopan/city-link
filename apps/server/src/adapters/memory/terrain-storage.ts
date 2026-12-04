import type { TerrainStorage } from '../../modules/terrain/repository/terrain-storage';
import { createMemoryDatabase, type MemoryDatabase } from './store';

/** 内存版地形二进制文件存储，返回与云存储路径同构的本地 fileId。 */
export function createMemoryTerrainStorage(
  db: MemoryDatabase = createMemoryDatabase(),
): TerrainStorage {
  return {
    putTerrainFile(path, bytes) {
      const fileId = `memory://${path}`;
      db.terrainFiles.set(fileId, bytes.slice());
      return Promise.resolve(fileId);
    },
    getTerrainFile(fileId) {
      const bytes = db.terrainFiles.get(fileId);
      return Promise.resolve(bytes ? bytes.slice() : null);
    },
  };
}
