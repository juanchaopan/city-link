import type { SaveHeader } from '@city-link/protocol';
import { type CitySaveData, computeSaveHash, decodeCitySave, encodeCitySave } from '@city-link/sim';

/** 城内有改动时完整存档上云周期（5 个现实分钟）。 */
export const CLOUD_SAVE_UPLOAD_INTERVAL_MS = 5 * 60 * 1_000;

export type SaveSlotName = 'a' | 'b';
export type CloudUploadTrigger = 'interval' | 'hide' | 'immediate_op';

/** 本地二进制存储契约（与平台层结构兼容，避免 game 反向依赖 platform）。 */
export interface SaveBinaryStorage {
  readLocalBytes(key: string): Uint8Array | null;
  writeLocalBytes(key: string, bytes: Uint8Array): void;
  removeLocalBytes(key: string): void;
}

/** 轻量键值存储契约（用于写入 A/B 槽位元信息指针）。 */
export interface SaveKvStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** 云存储文件读写契约（与平台层结构兼容，避免 game 反向依赖 platform）。 */
export interface SaveCloudStorage {
  uploadCloudFile: (cloudPath: string, bytes: Uint8Array) => Promise<string>;
  downloadCloudFile: (fileIdOrPath: string) => Promise<Uint8Array>;
}

/** 落在 city_save_<cityId>_meta 中的双槽位指针元信息。 */
export interface LocalSaveMeta {
  readonly activeSlot: SaveSlotName;
  readonly saveSeq: number;
  readonly saveHash: string;
  readonly savedAt: number;
}

export interface LocalSaveWriteResult {
  readonly slot: SaveSlotName;
  readonly bytes: Uint8Array;
  readonly saveHash: string;
  readonly meta: LocalSaveMeta;
}

export interface LocalSaveLoadResult {
  readonly slot: SaveSlotName;
  readonly data: CitySaveData;
  readonly bytes: Uint8Array;
  readonly saveHash: string;
  readonly recoveredFromBackup: boolean;
}

export interface CloudSaveDownloadResult {
  readonly data: CitySaveData;
  readonly bytes: Uint8Array;
  readonly saveHash: string;
}

export interface SaveManagerOptions {
  readonly cityId: string;
  readonly binaryStorage: SaveBinaryStorage;
  readonly kvStorage: SaveKvStorage;
  readonly cloudStorage?: SaveCloudStorage;
  readonly uploadIntervalMs?: number;
  readonly now?: () => number;
}

export interface SaveManager {
  saveLocal(data: CitySaveData): LocalSaveWriteResult;
  loadLocal(): LocalSaveLoadResult | null;
  readMeta(): LocalSaveMeta | null;
  clearLocal(): void;
  markDirty(): void;
  isDirty(): boolean;
  getPendingSaveHeader(): SaveHeader | null;
  acknowledgeSaveHeader(saveHash: string): void;
  uploadSave(data: CitySaveData): Promise<SaveHeader>;
  maybeUploadScheduled(
    getSaveData: () => CitySaveData,
    trigger: CloudUploadTrigger,
  ): Promise<SaveHeader | null>;
  downloadCloudSave(fileIdOrPath?: string): Promise<CloudSaveDownloadResult>;
}

/** 构造本地 A/B 槽位存档键名。 */
export function buildLocalSaveSlotKey(cityId: string, slot: SaveSlotName): string {
  return `city_save_${cityId}_${slot}`;
}

/** 构造本地双槽位元信息指针键名。 */
export function buildLocalSaveMetaKey(cityId: string): string {
  return `city_save_${cityId}_meta`;
}

/** 构造云存储完整存档固定路径。 */
export function buildCloudSavePath(cityId: string): string {
  return `saves/${cityId}/full.ctsv.gz`;
}

function flipSlot(slot: SaveSlotName): SaveSlotName {
  return slot === 'a' ? 'b' : 'a';
}

function parseMeta(raw: string | null): LocalSaveMeta | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      (rec.activeSlot !== 'a' && rec.activeSlot !== 'b') ||
      typeof rec.saveSeq !== 'number' ||
      typeof rec.saveHash !== 'string' ||
      typeof rec.savedAt !== 'number'
    ) {
      return null;
    }
    return {
      activeSlot: rec.activeSlot,
      saveSeq: rec.saveSeq,
      saveHash: rec.saveHash,
      savedAt: rec.savedAt,
    };
  } catch {
    return null;
  }
}

function tryDecodeSlot(
  binaryStorage: SaveBinaryStorage,
  cityId: string,
  slot: SaveSlotName,
  recoveredFromBackup: boolean,
  expectedHash?: string,
): LocalSaveLoadResult | null {
  const bytes = binaryStorage.readLocalBytes(buildLocalSaveSlotKey(cityId, slot));
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    const saveHash = computeSaveHash(bytes);
    if (expectedHash && saveHash !== expectedHash) {
      return null;
    }
    const data = decodeCitySave(bytes);
    return {
      slot,
      data,
      bytes,
      saveHash,
      recoveredFromBackup,
    };
  } catch {
    return null;
  }
}

function writeAndVerifyLocalSlot(params: {
  cityId: string;
  binaryStorage: SaveBinaryStorage;
  kvStorage: SaveKvStorage;
  data: CitySaveData;
  now: () => number;
}): LocalSaveWriteResult {
  const { cityId, binaryStorage, kvStorage, data, now } = params;
  const metaKey = buildLocalSaveMetaKey(cityId);
  const currentMeta = parseMeta(kvStorage.get(metaKey));
  const targetSlot: SaveSlotName = currentMeta ? flipSlot(currentMeta.activeSlot) : 'a';
  const slotKey = buildLocalSaveSlotKey(cityId, targetSlot);

  const encoded = encodeCitySave(data);
  binaryStorage.writeLocalBytes(slotKey, encoded.bytes);

  const readBack = binaryStorage.readLocalBytes(slotKey);
  if (!readBack) {
    throw new Error(`本地存档回读校验失败：${slotKey}`);
  }
  decodeCitySave(readBack);
  if (computeSaveHash(readBack) !== encoded.saveHash) {
    throw new Error(`本地存档回读哈希不匹配：${slotKey}`);
  }

  const meta: LocalSaveMeta = {
    activeSlot: targetSlot,
    saveSeq: data.header.saveSeq,
    saveHash: encoded.saveHash,
    savedAt: now(),
  };
  kvStorage.set(metaKey, JSON.stringify(meta));
  return { slot: targetSlot, bytes: encoded.bytes, saveHash: encoded.saveHash, meta };
}

function loadLocalWithFallback(
  cityId: string,
  binaryStorage: SaveBinaryStorage,
  kvStorage: SaveKvStorage,
): LocalSaveLoadResult | null {
  const meta = parseMeta(kvStorage.get(buildLocalSaveMetaKey(cityId)));
  if (meta) {
    const primary = tryDecodeSlot(binaryStorage, cityId, meta.activeSlot, false, meta.saveHash);
    if (primary) return primary;
    return tryDecodeSlot(binaryStorage, cityId, flipSlot(meta.activeSlot), true);
  }

  const slotA = tryDecodeSlot(binaryStorage, cityId, 'a', false);
  const slotB = tryDecodeSlot(binaryStorage, cityId, 'b', false);
  if (!slotA) return slotB;
  if (!slotB) return slotA;
  return slotB.data.header.saveSeq > slotA.data.header.saveSeq ? slotB : slotA;
}

interface SaveManagerRuntime {
  readonly cityId: string;
  readonly binaryStorage: SaveBinaryStorage;
  readonly kvStorage: SaveKvStorage;
  readonly cloudStorage?: SaveCloudStorage;
  readonly uploadIntervalMs: number;
  readonly now: () => number;
  readonly metaKey: string;
  dirty: boolean;
  dirtyVersion: number;
  generation: number;
  lastUploadAtMs: number | null;
  pendingSaveHeader: SaveHeader | null;
  inflightUpload: Promise<SaveHeader> | null;
}

function runCloudUpload(rt: SaveManagerRuntime, data: CitySaveData): Promise<SaveHeader> {
  if (!rt.cloudStorage) {
    return Promise.reject(new Error('未配置云存储通道，无法上传完整存档'));
  }
  if (rt.inflightUpload) return rt.inflightUpload;

  const capturedDirtyVersion = rt.dirtyVersion;
  const capturedGeneration = rt.generation;
  const localWritten = writeAndVerifyLocalSlot({
    cityId: rt.cityId,
    binaryStorage: rt.binaryStorage,
    kvStorage: rt.kvStorage,
    data,
    now: rt.now,
  });
  const cloudPath = buildCloudSavePath(rt.cityId);

  const task = rt.cloudStorage
    .uploadCloudFile(cloudPath, localWritten.bytes)
    .then((fileId) => {
      const header: SaveHeader = {
        saveSeq: data.header.saveSeq,
        saveFile: fileId || cloudPath,
        saveHash: localWritten.saveHash,
        saveMoney: data.header.money,
        creditsApplied: data.header.creditsApplied,
        schemaVersion: data.header.schemaVersion,
        configVersion: data.header.configVersion,
      };
      if (rt.generation !== capturedGeneration) {
        return header;
      }
      rt.pendingSaveHeader = header;
      rt.lastUploadAtMs = rt.now();
      if (rt.dirtyVersion === capturedDirtyVersion) {
        rt.dirty = false;
      }
      return header;
    })
    .finally(() => {
      if (rt.inflightUpload === task) {
        rt.inflightUpload = null;
      }
    });
  rt.inflightUpload = task;
  return task;
}

async function maybeRunScheduledUpload(
  rt: SaveManagerRuntime,
  getSaveData: () => CitySaveData,
  trigger: CloudUploadTrigger,
): Promise<SaveHeader | null> {
  if (!rt.dirty || !rt.cloudStorage) return null;
  if (
    trigger === 'interval' &&
    rt.lastUploadAtMs !== null &&
    rt.now() - rt.lastUploadAtMs < rt.uploadIntervalMs
  ) {
    return null;
  }
  return runCloudUpload(rt, getSaveData());
}

async function runCloudDownload(
  rt: SaveManagerRuntime,
  fileIdOrPath?: string,
): Promise<CloudSaveDownloadResult> {
  if (!rt.cloudStorage) throw new Error('未配置云存储通道，无法下载完整存档');
  const bytes = await rt.cloudStorage.downloadCloudFile(
    fileIdOrPath ?? buildCloudSavePath(rt.cityId),
  );
  const data = decodeCitySave(bytes);
  return { data, bytes, saveHash: computeSaveHash(bytes) };
}

/** 创建城市本地双份（A/B 槽位）与云端存档管理器。 */
export function createSaveManager(options: SaveManagerOptions): SaveManager {
  const rt: SaveManagerRuntime = {
    cityId: options.cityId,
    binaryStorage: options.binaryStorage,
    kvStorage: options.kvStorage,
    cloudStorage: options.cloudStorage,
    uploadIntervalMs: options.uploadIntervalMs ?? CLOUD_SAVE_UPLOAD_INTERVAL_MS,
    now: options.now ?? (() => Date.now()),
    metaKey: buildLocalSaveMetaKey(options.cityId),
    dirty: false,
    dirtyVersion: 0,
    generation: 0,
    lastUploadAtMs: null,
    pendingSaveHeader: null,
    inflightUpload: null,
  };

  return {
    saveLocal: (data) =>
      writeAndVerifyLocalSlot({
        cityId: rt.cityId,
        binaryStorage: rt.binaryStorage,
        kvStorage: rt.kvStorage,
        data,
        now: rt.now,
      }),
    loadLocal: () => loadLocalWithFallback(rt.cityId, rt.binaryStorage, rt.kvStorage),
    readMeta: () => parseMeta(rt.kvStorage.get(rt.metaKey)),
    clearLocal() {
      rt.generation += 1;
      rt.binaryStorage.removeLocalBytes(buildLocalSaveSlotKey(rt.cityId, 'a'));
      rt.binaryStorage.removeLocalBytes(buildLocalSaveSlotKey(rt.cityId, 'b'));
      rt.kvStorage.remove(rt.metaKey);
      rt.pendingSaveHeader = null;
      rt.dirty = false;
      rt.lastUploadAtMs = null;
      rt.inflightUpload = null;
    },
    markDirty() {
      rt.dirty = true;
      rt.dirtyVersion += 1;
    },
    isDirty: () => rt.dirty,
    getPendingSaveHeader: () => rt.pendingSaveHeader,
    acknowledgeSaveHeader(saveHash) {
      if (rt.pendingSaveHeader?.saveHash === saveHash) rt.pendingSaveHeader = null;
    },
    uploadSave: (data) => runCloudUpload(rt, data),
    maybeUploadScheduled: (getSaveData, trigger) =>
      maybeRunScheduledUpload(rt, getSaveData, trigger),
    downloadCloudSave: (fileIdOrPath) => runCloudDownload(rt, fileIdOrPath),
  };
}
