import type { VerifiedDataStorage } from '../../modules/city/repository/city-repository';
import { AppError } from '../../modules/shared';
import { cloud, type CloudStorageFileApi } from './cloud';

/** 微信云存储版已核数据与参观快照文件存取适配器（无状态，直接持久化并使用云存储返回的 fileID）。 */
export function createCloudbaseVerifiedStorage(): VerifiedDataStorage {
  const api = cloud as unknown as CloudStorageFileApi;

  return {
    async read(fileId) {
      if (fileId.trim().length === 0) return null;
      try {
        const result = await api.downloadFile({ fileID: fileId });
        if (!result.fileContent) {
          throw new AppError('INTERNAL', '读取已核数据文件失败');
        }
        return new Uint8Array(
          result.fileContent.buffer,
          result.fileContent.byteOffset,
          result.fileContent.byteLength,
        ).slice();
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError('INTERNAL', '读取已核数据文件失败');
      }
    },

    async write(path, bytes) {
      const result = await api.uploadFile({
        cloudPath: path,
        fileContent: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
      if (!result.fileID) {
        throw new AppError('INTERNAL', '上传已核数据文件失败');
      }
      return result.fileID;
    },

    async remove(fileId) {
      if (fileId.trim().length === 0) return;
      try {
        await api.deleteFile({ fileList: [fileId] });
      } catch {
        // 清理失败不阻断业务链路。
      }
    },

    async getTempFileUrl(fileIdOrPath) {
      const target = fileIdOrPath.trim();
      if (target.length === 0) return null;
      try {
        const result = await api.getTempFileURL({ fileList: [target] });
        const item = result.fileList?.[0];
        if (!item) return null;
        if (item.status !== undefined && item.status !== 0) return null;
        const url = typeof item.tempFileURL === 'string' ? item.tempFileURL.trim() : '';
        return /^https:\/\/\S+/i.test(url) ? url : null;
      } catch {
        return null;
      }
    },
  };
}
