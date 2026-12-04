import { createInitialCitySave } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCloudSavePath,
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  CLOUD_SAVE_UPLOAD_INTERVAL_MS,
  createSaveManager,
  type SaveBinaryStorage,
  type SaveCloudStorage,
  type SaveKvStorage,
} from './save-manager';

function createMemoryBinaryStorage(): SaveBinaryStorage & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    readLocalBytes: (k) => map.get(k)?.slice() ?? null,
    writeLocalBytes: (k, bytes) => {
      map.set(k, bytes.slice());
    },
    removeLocalBytes: (k) => {
      map.delete(k);
    },
  };
}

function createMemoryKvStorage(): SaveKvStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

function createMemoryCloudStorage(): SaveCloudStorage & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    uploadCloudFile: vi.fn((cloudPath: string, bytes: Uint8Array) => {
      files.set(cloudPath, bytes.slice());
      return Promise.resolve(`cloud://${cloudPath}`);
    }),
    downloadCloudFile: vi.fn((fileIdOrPath: string) => {
      const key = fileIdOrPath.replace(/^cloud:\/\//, '');
      const hit = files.get(key);
      if (!hit) return Promise.reject(new Error(`missing ${fileIdOrPath}`));
      return Promise.resolve(hit.slice());
    }),
  };
}

describe('SaveManager 本地双份写与云端上传调度', () => {
  it('A/B 双槽位交替写入，活动槽损坏时自动无缝回退读取备用槽', () => {
    const bin = createMemoryBinaryStorage();
    const kv = createMemoryKvStorage();
    let nowMs = 1_700_000_000_000;
    const manager = createSaveManager({
      cityId: 'p1_1',
      binaryStorage: bin,
      kvStorage: kv,
      now: () => nowMs,
    });

    const save1 = createInitialCitySave({ saveSeq: 1, money: 3_500_000 });
    const res1 = manager.saveLocal(save1);
    expect(res1.slot).toBe('a');
    expect(manager.readMeta()).toMatchObject({
      activeSlot: 'a',
      saveSeq: 1,
      saveHash: res1.saveHash,
    });

    nowMs += 10_000;
    const save2 = createInitialCitySave({ saveSeq: 2, money: 3_620_000 });
    const res2 = manager.saveLocal(save2);
    expect(res2.slot).toBe('b');
    expect(manager.readMeta()).toMatchObject({
      activeSlot: 'b',
      saveSeq: 2,
      saveHash: res2.saveHash,
    });

    // 正常读取返回最新槽 b。
    const loadedFresh = manager.loadLocal();
    expect(loadedFresh).toMatchObject({
      slot: 'b',
      recoveredFromBackup: false,
      data: { header: { saveSeq: 2, money: 3_620_000 } },
    });

    // 破坏活跃槽 b 的载荷字节（触发 gzip/CRC32 校验失败），自动回退读取槽 a。
    const slotBKey = buildLocalSaveSlotKey('p1_1', 'b');
    const badBytes = Uint8Array.from(bin.map.get(slotBKey) ?? []);
    badBytes[badBytes.length - 1] = (badBytes[badBytes.length - 1] ?? 0) ^ 0xff;
    bin.map.set(slotBKey, badBytes);

    const recovered = manager.loadLocal();
    expect(recovered).toMatchObject({
      slot: 'a',
      recoveredFromBackup: true,
      data: { header: { saveSeq: 1, money: 3_500_000 } },
    });
  });

  it('写入非活跃槽半截损坏时绝不切换指针，保留原活跃槽可读', () => {
    const bin = createMemoryBinaryStorage();
    const kv = createMemoryKvStorage();
    let corruptNextWrite = false;
    const flakyBinary: SaveBinaryStorage = {
      readLocalBytes: (k) => bin.readLocalBytes(k),
      writeLocalBytes: (k, bytes) => {
        if (corruptNextWrite) {
          bin.writeLocalBytes(k, bytes.subarray(0, 12));
          return;
        }
        bin.writeLocalBytes(k, bytes);
      },
      removeLocalBytes: (k) => {
        bin.removeLocalBytes(k);
      },
    };

    const manager = createSaveManager({
      cityId: 'p1_2',
      binaryStorage: flakyBinary,
      kvStorage: kv,
    });
    const first = createInitialCitySave({ saveSeq: 5, money: 4_000_000 });
    manager.saveLocal(first);
    expect(manager.readMeta()?.activeSlot).toBe('a');

    corruptNextWrite = true;
    const second = createInitialCitySave({ saveSeq: 6, money: 4_100_000 });
    expect(() => manager.saveLocal(second)).toThrow();

    // 指针仍在槽 a 且数据完整。
    expect(manager.readMeta()?.activeSlot).toBe('a');
    expect(manager.readMeta()?.saveSeq).toBe(5);
    const loaded = manager.loadLocal();
    expect(loaded?.slot).toBe('a');
    expect(loaded?.data.header.money).toBe(4_000_000);
  });

  it('按脏标记与 5 分钟 / 退后台 / 当场操作节拍上传云存档，并记录待上报 SaveHeader', async () => {
    const bin = createMemoryBinaryStorage();
    const kv = createMemoryKvStorage();
    const cloud = createMemoryCloudStorage();
    let nowMs = 1_700_000_000_000;
    let seq = 1;

    const manager = createSaveManager({
      cityId: 'p1_3',
      binaryStorage: bin,
      kvStorage: kv,
      cloudStorage: cloud,
      now: () => nowMs,
    });
    const getSave = () => createInitialCitySave({ saveSeq: seq, money: 3_500_000 + seq * 1_000 });

    // 未脏时不上传。
    await expect(manager.maybeUploadScheduled(getSave, 'interval')).resolves.toBeNull();
    expect(cloud.uploadCloudFile).not.toHaveBeenCalled();

    // 标脏后首次 interval 立即上传。
    manager.markDirty();
    const h1 = await manager.maybeUploadScheduled(getSave, 'interval');
    expect(h1).not.toBeNull();
    expect(h1?.saveFile).toBe(`cloud://${buildCloudSavePath('p1_3')}`);
    expect(h1?.saveSeq).toBe(1);
    expect(manager.isDirty()).toBe(false);
    expect(manager.getPendingSaveHeader()).toEqual(h1);

    // 确认后清除待上报 SaveHeader。
    expect(h1).not.toBeNull();
    if (h1) manager.acknowledgeSaveHeader(h1.saveHash);
    expect(manager.getPendingSaveHeader()).toBeNull();

    // 未满 5 分钟时 interval 跳过，但 hide 和 immediate_op 立即上传。
    seq = 2;
    manager.markDirty();
    nowMs += CLOUD_SAVE_UPLOAD_INTERVAL_MS - 1_000;
    await expect(manager.maybeUploadScheduled(getSave, 'interval')).resolves.toBeNull();

    const hHide = await manager.maybeUploadScheduled(getSave, 'hide');
    expect(hHide?.saveSeq).toBe(2);

    seq = 3;
    manager.markDirty();
    const hOp = await manager.maybeUploadScheduled(getSave, 'immediate_op');
    expect(hOp?.saveSeq).toBe(3);

    // 满 5 分钟后 interval 触发上传。
    seq = 4;
    manager.markDirty();
    nowMs += CLOUD_SAVE_UPLOAD_INTERVAL_MS;
    const hInterval = await manager.maybeUploadScheduled(getSave, 'interval');
    expect(hInterval?.saveSeq).toBe(4);
    expect(cloud.uploadCloudFile).toHaveBeenCalledTimes(4);

    // 下载并校验云存档。
    const downloaded = await manager.downloadCloudSave(hInterval?.saveFile);
    expect(downloaded.data.header.saveSeq).toBe(4);
    expect(downloaded.saveHash).toBe(hInterval?.saveHash);

    // clearLocal 清理双槽与元信息。
    manager.clearLocal();
    expect(kv.get(buildLocalSaveMetaKey('p1_3'))).toBeNull();
    expect(manager.loadLocal()).toBeNull();
  });
});
