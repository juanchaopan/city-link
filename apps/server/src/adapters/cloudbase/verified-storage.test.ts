import { beforeEach, describe, expect, it, vi } from 'vitest';

const uploadFileSpy = vi.fn();
const downloadFileSpy = vi.fn();
const deleteFileSpy = vi.fn();
const getTempFileURLSpy = vi.fn();

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    uploadFile: (...args: unknown[]): unknown => uploadFileSpy(...args),
    downloadFile: (...args: unknown[]): unknown => downloadFileSpy(...args),
    deleteFile: (...args: unknown[]): unknown => deleteFileSpy(...args),
    getTempFileURL: (...args: unknown[]): unknown => getTempFileURLSpy(...args),
  },
}));

import { createCloudbaseVerifiedStorage } from './verified-storage';

describe('云开发 verified/visit 云存储适配器 getTempFileUrl', () => {
  beforeEach(() => {
    uploadFileSpy.mockReset();
    downloadFileSpy.mockReset();
    deleteFileSpy.mockReset();
    getTempFileURLSpy.mockReset();
  });

  it('有效文件返回 https 临时下载链接，空路径不调云端直接返回 null', async () => {
    const storage = createCloudbaseVerifiedStorage();
    expect(await storage.getTempFileUrl('   ')).toBeNull();
    expect(getTempFileURLSpy).not.toHaveBeenCalled();

    getTempFileURLSpy.mockResolvedValueOnce({
      fileList: [
        {
          fileID: 'cloud://env/visit/p1_1/5.bin.gz',
          tempFileURL: 'https://env.tcb.qcloud.la/visit/p1_1/5.bin.gz?sign=abc',
          status: 0,
        },
      ],
    });
    expect(await storage.getTempFileUrl('cloud://env/visit/p1_1/5.bin.gz')).toBe(
      'https://env.tcb.qcloud.la/visit/p1_1/5.bin.gz?sign=abc',
    );
    expect(getTempFileURLSpy).toHaveBeenCalledWith({
      fileList: ['cloud://env/visit/p1_1/5.bin.gz'],
    });
  });

  it('status 非 0、tempFileURL 为空或底层抛错时安全返回 null 且不泄露内部堆栈', async () => {
    const storage = createCloudbaseVerifiedStorage();

    getTempFileURLSpy.mockResolvedValueOnce({
      fileList: [{ fileID: 'cloud://env/visit/missing.bin.gz', status: 1, tempFileURL: '' }],
    });
    expect(await storage.getTempFileUrl('cloud://env/visit/missing.bin.gz')).toBeNull();

    getTempFileURLSpy.mockResolvedValueOnce({
      fileList: [{ fileID: 'cloud://env/visit/empty.bin.gz', status: 0, tempFileURL: '  ' }],
    });
    expect(await storage.getTempFileUrl('cloud://env/visit/empty.bin.gz')).toBeNull();

    getTempFileURLSpy.mockRejectedValueOnce(new Error('secret internal stack'));
    expect(await storage.getTempFileUrl('cloud://env/visit/err.bin.gz')).toBeNull();
  });

  it('强制要求临时链接为 https:// 协议，拒绝 http://、javascript:、file:// 等非安全协议', async () => {
    const storage = createCloudbaseVerifiedStorage();

    for (const unsafeUrl of [
      'http://env.tcb.qcloud.la/visit/p1_1/5.bin.gz',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://',
      'ftp://env.tcb.qcloud.la/a.bin.gz',
    ]) {
      getTempFileURLSpy.mockResolvedValueOnce({
        fileList: [
          { fileID: 'cloud://env/visit/p1_1/5.bin.gz', status: 0, tempFileURL: unsafeUrl },
        ],
      });
      expect(await storage.getTempFileUrl('cloud://env/visit/p1_1/5.bin.gz')).toBeNull();
    }

    getTempFileURLSpy.mockResolvedValueOnce({
      fileList: [
        {
          fileID: 'cloud://env/visit/p1_1/5.bin.gz',
          status: 0,
          tempFileURL: 'HTTPS://env.tcb.qcloud.la/visit/p1_1/5.bin.gz?sign=ok',
        },
      ],
    });
    expect(await storage.getTempFileUrl('cloud://env/visit/p1_1/5.bin.gz')).toBe(
      'HTTPS://env.tcb.qcloud.la/visit/p1_1/5.bin.gz?sign=ok',
    );
  });
});
