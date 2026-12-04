import type { TerrainStorage } from '../../modules/terrain/repository/terrain-storage';
import { cloud } from './cloud';

interface CloudFileApi {
  uploadFile(options: { cloudPath: string; fileContent: Buffer }): Promise<{ fileID: string }>;
  downloadFile(options: { fileID: string }): Promise<{ fileContent?: Buffer }>;
}

/** 微信云存储版地形文件存取适配器，仅由云函数读写。 */
export function createCloudbaseTerrainStorage(): TerrainStorage {
  const api = cloud as unknown as CloudFileApi;

  return {
    async putTerrainFile(path, bytes) {
      const result = await api.uploadFile({
        cloudPath: path,
        fileContent: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
      return result.fileID;
    },

    async getTerrainFile(fileId) {
      try {
        const result = await api.downloadFile({ fileID: fileId });
        if (!result.fileContent) return null;
        return new Uint8Array(
          result.fileContent.buffer,
          result.fileContent.byteOffset,
          result.fileContent.byteLength,
        ).slice();
      } catch {
        return null;
      }
    },
  };
}
