/** 地形二进制文件存储接口：云端由云存储实现，内存后端由进程内 Map 实现。 */
export interface TerrainStorage {
  putTerrainFile(path: string, bytes: Uint8Array): Promise<string>;
  getTerrainFile(fileId: string): Promise<Uint8Array | null>;
}
