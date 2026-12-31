/**
 * CTVS v1 参观快照上传、下载与本地/内存缓存管理器（无 Pixi 依赖）。
 *
 * - 路径约定：`visit/${cityId}/${String(syncSeq)}.bin.gz`；
 * - 上传：从存档提取只读快照并编码为 CTVS v1，上传至云存储后调用 `city.registerVisit` 登记，
 *   按 `(syncSeq, gameDay)` 跳过无变化重复上传，并提供不抛错的 `tryUploadVisitSnapshot`；
 * - 下载：优先命中内存与二进制缓存，失败或缺失安全返回 `null`，供 K1 / J1 / I3b 降级仅用地形渲染。
 */

import type { Climate } from '@city-link/protocol';
import {
  buildVisitSnapshotFromSave,
  type CitySaveData,
  decodeVisitSnapshot,
  encodeVisitSnapshot,
  type VisitSnapshotData,
} from '@city-link/sim';
import { decodeTerrain, type TerrainData } from '@city-link/terrain/codec';
import type { GameClient } from '../net/game-client';
import type { SaveBinaryStorage, SaveCloudStorage } from './save-manager';

/** 上传参观快照入参。 */
export interface UploadVisitSnapshotInput {
  readonly cityId: string;
  readonly syncSeq: number;
  readonly save: CitySaveData;
  readonly level: number;
  readonly climate: Climate;
  readonly satisfactionTier?: number;
  readonly gameDay?: number;
  readonly force?: boolean;
}

/** 上传参观快照结果。 */
export interface UploadVisitSnapshotResult {
  readonly uploaded: boolean;
  readonly skipped: boolean;
  readonly visitFile: string | null;
  readonly snapshot: VisitSnapshotData | null;
  readonly updatedOnServer: boolean;
}

/** 下载只读参观地形入参。 */
export interface LoadCityTerrainForVisitInput {
  readonly terrainFileId: string;
  readonly terrainCacheKey: string;
}

/** 参观快照管理器依赖项。 */
export interface VisitSnapshotManagerOptions {
  readonly client: Pick<GameClient, 'registerVisitSnapshot'> &
    Partial<Pick<GameClient, 'downloadTerrain'>>;
  readonly cloudStorage?: SaveCloudStorage;
  readonly binaryStorage?: SaveBinaryStorage;
}

/** 参观快照上传、下载与缓存管理器。 */
export interface VisitSnapshotManager {
  uploadVisitSnapshot(input: UploadVisitSnapshotInput): Promise<UploadVisitSnapshotResult>;
  tryUploadVisitSnapshot(input: UploadVisitSnapshotInput): Promise<UploadVisitSnapshotResult>;
  loadVisitSnapshot(visitFile: string): Promise<VisitSnapshotData | null>;
  loadCityTerrainForVisit(input: LoadCityTerrainForVisitInput): Promise<TerrainData | null>;
  getCachedSnapshot(visitFile: string): VisitSnapshotData | null;
  clearCache(): void;
}

interface UploadRecord {
  readonly syncSeq: number;
  readonly gameDay: number | undefined;
  readonly visitFile: string;
  readonly snapshot: VisitSnapshotData;
}

interface ManagerRuntime {
  readonly client: VisitSnapshotManagerOptions['client'];
  readonly cloudStorage?: SaveCloudStorage;
  readonly binaryStorage?: SaveBinaryStorage;
  readonly lastUploads: Map<string, UploadRecord>;
  readonly snapshotCache: Map<string, VisitSnapshotData>;
  readonly terrainCache: Map<string, TerrainData>;
}

const MAX_MEMORY_CACHE_ENTRIES = 24;

/** 构造参观快照标准云存储相对路径：`visit/<cityId>/<syncSeq>.bin.gz`。 */
export function buildVisitSnapshotPath(cityId: string, syncSeq: number): string {
  return `visit/${cityId}/${String(Math.max(0, Math.trunc(syncSeq)))}.bin.gz`;
}

function sanitizeCacheKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildSnapshotBinaryKey(visitFile: string): string {
  return `visit_snap_${sanitizeCacheKey(visitFile)}`;
}

function buildTerrainBinaryKey(terrainCacheKey: string): string {
  return `visit_terrain_${sanitizeCacheKey(terrainCacheKey)}`;
}

function putBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function tryWriteBinaryCache(
  storage: SaveBinaryStorage | undefined,
  key: string,
  bytes: Uint8Array,
): void {
  if (!storage) return;
  try {
    storage.writeLocalBytes(key, bytes);
  } catch {
    // 忽略本地缓存空间不足或写入失败，不影响主流程。
  }
}

function readCachedBinary<T>(params: {
  readonly memoryCache: Map<string, T>;
  readonly binaryStorage: SaveBinaryStorage | undefined;
  readonly cacheKey: string;
  readonly binaryKey: string;
  readonly decode: (bytes: Uint8Array) => T;
}): T | null {
  const { memoryCache, binaryStorage, cacheKey, binaryKey, decode } = params;
  const mem = memoryCache.get(cacheKey);
  if (mem) return mem;
  if (!binaryStorage) return null;
  const bytes = binaryStorage.readLocalBytes(binaryKey);
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    const decoded = decode(bytes);
    putBoundedCache(memoryCache, cacheKey, decoded);
    return decoded;
  } catch {
    binaryStorage.removeLocalBytes(binaryKey);
    return null;
  }
}

function shouldSkipUpload(
  prev: UploadRecord | undefined,
  input: UploadVisitSnapshotInput,
): boolean {
  if (!prev || input.force) return false;
  return prev.syncSeq === input.syncSeq && prev.gameDay === input.gameDay;
}

function buildSkippedUploadResult(prev: UploadRecord): UploadVisitSnapshotResult {
  return {
    uploaded: false,
    skipped: true,
    visitFile: prev.visitFile,
    snapshot: prev.snapshot,
    updatedOnServer: false,
  };
}

function buildSnapshotFromInput(input: UploadVisitSnapshotInput): VisitSnapshotData {
  return buildVisitSnapshotFromSave(input.save, {
    level: input.level,
    climate: input.climate,
    ...(input.satisfactionTier !== undefined ? { satisfactionTier: input.satisfactionTier } : {}),
  });
}

async function uploadBuiltVisitSnapshot(
  rt: ManagerRuntime,
  input: UploadVisitSnapshotInput,
  snapshot: VisitSnapshotData,
): Promise<UploadVisitSnapshotResult> {
  if (!rt.cloudStorage) {
    return {
      uploaded: false,
      skipped: false,
      visitFile: null,
      snapshot,
      updatedOnServer: false,
    };
  }

  const bytes = encodeVisitSnapshot(snapshot);
  const cloudPath = buildVisitSnapshotPath(input.cityId, input.syncSeq);
  const uploadedFileId = await rt.cloudStorage.uploadCloudFile(cloudPath, bytes);
  const visitFile = uploadedFileId || cloudPath;
  const reg = await rt.client.registerVisitSnapshot({
    cityId: input.cityId,
    visitFile,
    syncSeq: input.syncSeq,
  });

  if (reg.updated) {
    putBoundedCache(rt.snapshotCache, visitFile, snapshot);
    if (reg.visitFile !== visitFile) {
      putBoundedCache(rt.snapshotCache, reg.visitFile, snapshot);
    }
    tryWriteBinaryCache(rt.binaryStorage, buildSnapshotBinaryKey(visitFile), bytes);
    rt.lastUploads.set(input.cityId, {
      syncSeq: input.syncSeq,
      gameDay: input.gameDay,
      visitFile: reg.visitFile,
      snapshot,
    });
  }

  return {
    uploaded: true,
    skipped: false,
    visitFile: reg.visitFile,
    snapshot,
    updatedOnServer: reg.updated,
  };
}

async function runUploadVisitSnapshot(
  rt: ManagerRuntime,
  input: UploadVisitSnapshotInput,
): Promise<UploadVisitSnapshotResult> {
  const prev = rt.lastUploads.get(input.cityId);
  if (prev && shouldSkipUpload(prev, input)) {
    return buildSkippedUploadResult(prev);
  }
  const snapshot = buildSnapshotFromInput(input);
  return uploadBuiltVisitSnapshot(rt, input, snapshot);
}

async function runTryUploadVisitSnapshot(
  rt: ManagerRuntime,
  input: UploadVisitSnapshotInput,
): Promise<UploadVisitSnapshotResult> {
  const prev = rt.lastUploads.get(input.cityId);
  if (prev && shouldSkipUpload(prev, input)) {
    return buildSkippedUploadResult(prev);
  }
  let snapshot: VisitSnapshotData | null = null;
  try {
    snapshot = buildSnapshotFromInput(input);
    return await uploadBuiltVisitSnapshot(rt, input, snapshot);
  } catch {
    return {
      uploaded: false,
      skipped: false,
      visitFile: null,
      snapshot,
      updatedOnServer: false,
    };
  }
}

async function runLoadVisitSnapshot(
  rt: ManagerRuntime,
  visitFile: string,
): Promise<VisitSnapshotData | null> {
  if (!visitFile) return null;
  const cached = readCachedBinary({
    memoryCache: rt.snapshotCache,
    binaryStorage: rt.binaryStorage,
    cacheKey: visitFile,
    binaryKey: buildSnapshotBinaryKey(visitFile),
    decode: decodeVisitSnapshot,
  });
  if (cached) return cached;
  if (!rt.cloudStorage) return null;
  try {
    const bytes = await rt.cloudStorage.downloadCloudFile(visitFile);
    const decoded = decodeVisitSnapshot(bytes);
    putBoundedCache(rt.snapshotCache, visitFile, decoded);
    tryWriteBinaryCache(rt.binaryStorage, buildSnapshotBinaryKey(visitFile), bytes);
    return decoded;
  } catch {
    return null;
  }
}

async function downloadTerrainBytesForVisit(
  rt: ManagerRuntime,
  input: LoadCityTerrainForVisitInput,
): Promise<Uint8Array | null> {
  if (rt.client.downloadTerrain) {
    try {
      return await rt.client.downloadTerrain(input.terrainFileId, input.terrainCacheKey);
    } catch {
      if (!rt.cloudStorage) return null;
    }
  }
  if (!rt.cloudStorage) return null;
  return rt.cloudStorage.downloadCloudFile(input.terrainFileId);
}

async function runLoadCityTerrainForVisit(
  rt: ManagerRuntime,
  input: LoadCityTerrainForVisitInput,
): Promise<TerrainData | null> {
  if (!input.terrainFileId || !input.terrainCacheKey) return null;
  const cached = readCachedBinary({
    memoryCache: rt.terrainCache,
    binaryStorage: rt.binaryStorage,
    cacheKey: input.terrainCacheKey,
    binaryKey: buildTerrainBinaryKey(input.terrainCacheKey),
    decode: decodeTerrain,
  });
  if (cached) return cached;
  try {
    const bytes = await downloadTerrainBytesForVisit(rt, input);
    if (!bytes) return null;
    const decoded = decodeTerrain(bytes);
    putBoundedCache(rt.terrainCache, input.terrainCacheKey, decoded);
    tryWriteBinaryCache(rt.binaryStorage, buildTerrainBinaryKey(input.terrainCacheKey), bytes);
    return decoded;
  } catch {
    return null;
  }
}

/** 创建 CTVS v1 参观快照上传、下载与缓存管理器。 */
export function createVisitSnapshotManager(
  options: VisitSnapshotManagerOptions,
): VisitSnapshotManager {
  const rt: ManagerRuntime = {
    client: options.client,
    cloudStorage: options.cloudStorage,
    binaryStorage: options.binaryStorage,
    lastUploads: new Map(),
    snapshotCache: new Map(),
    terrainCache: new Map(),
  };

  return {
    uploadVisitSnapshot: (input) => runUploadVisitSnapshot(rt, input),
    tryUploadVisitSnapshot: (input) => runTryUploadVisitSnapshot(rt, input),
    loadVisitSnapshot: (visitFile) => runLoadVisitSnapshot(rt, visitFile),
    loadCityTerrainForVisit: (input) => runLoadCityTerrainForVisit(rt, input),
    getCachedSnapshot: (visitFile) => rt.snapshotCache.get(visitFile) ?? null,
    clearCache() {
      rt.lastUploads.clear();
      rt.snapshotCache.clear();
      rt.terrainCache.clear();
    },
  };
}
