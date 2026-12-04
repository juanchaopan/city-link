import type { VerifiedDataStorage } from '../../modules/city/repository/city-repository';
import { cloud } from './cloud';

interface CloudVerifiedFileApi {
  uploadFile(options: { cloudPath: string; fileContent: Buffer }): Promise<{ fileID: string }>;
  downloadFile(options: { fileID: string }): Promise<{ fileContent?: Buffer }>;
  deleteFile(options: { fileList: string[] }): Promise<unknown>;
}

/** 微信云存储版已核数据文件存取适配器（路径 verified/<cityId>/<syncSeq>.ctvf.gz，仅云函数读写）。 */
export function createCloudbaseVerifiedStorage(
  envPrefix: string | undefined = process.env.CLOUD_STORAGE_PREFIX,
): VerifiedDataStorage {
  const api = cloud as unknown as CloudVerifiedFileApi;
  const normalizedPrefix = envPrefix?.trim().replace(/\/+$/, '') ?? '';
  const pathToFileId = new Map<string, string>();

  function resolveFileId(path: string): string {
    if (path.startsWith('cloud://')) return path;
    const cached = pathToFileId.get(path);
    if (cached) return cached;
    if (normalizedPrefix.length > 0) {
      return `${normalizedPrefix}/${path}`;
    }
    return path;
  }

  return {
    async read(path) {
      try {
        const result = await api.downloadFile({ fileID: resolveFileId(path) });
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

    async write(path, bytes) {
      const result = await api.uploadFile({
        cloudPath: path,
        fileContent: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
      if (result.fileID) {
        pathToFileId.set(path, result.fileID);
      }
    },

    async remove(path) {
      const fileId = resolveFileId(path);
      pathToFileId.delete(path);
      try {
        await api.deleteFile({ fileList: [fileId] });
      } catch {
        // 清理失败不阻断业务链路。
      }
    },
  };
}
