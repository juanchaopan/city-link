/**
 * 完整城市存档二进制编解码器（CTSV v2，向后兼容读取 v1）。
 *
 * 布局：48 字节固定头 + 按段头（u8 sectionId + u32 byteLength）封装的对象与手机本地状态段，
 * 整体经 fflate 确定性 gzipSync 压缩。saveHash 对压缩后的字节流计算纯 TS SHA-256。
 *
 * 存档仅持久化对象层与路口覆写/已清森林集合，绝不存储派生格子层或路网图；
 * 读档时由 `loadCitySaveIntoState` 重建全部派生网格与 `RoadGraph`。
 */

import type {
  ObjectStatus,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  ZonePatch,
} from '@city-link/protocol';
import {
  assertBoundedCount,
  assertMagic4,
  ByteReader,
  ByteWriter,
  compressGzipDeterministic,
  decompressGzipBounded,
  joinSafeInt64,
  readSections,
  requireSection,
  splitSafeInt64,
  writeMagic4,
  writeSection,
} from './binary-io';
import {
  decodeBuildingsSection,
  decodeClearedForestSection,
  decodeConstructionsSection,
  decodeFacilitiesSection,
  decodeIntersectionsSection,
  decodeRailsSection,
  decodeRoadsSection,
  decodeZonePatchesSection,
  encodeBuildingsSection,
  encodeClearedForestSection,
  encodeConstructionsSection,
  encodeFacilitiesSection,
  encodeIntersectionsSection,
  encodeRailsSection,
  encodeRoadsSection,
  encodeZonePatchesSection,
} from './codec-sections';
import type { ClearedForestRun, SavedIntersectionOverride } from './codec-sections';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { crc32, sha256Hex } from './crypto';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  addRoadSegment,
  applyClearedForestRuns,
  createCitySimState,
  exportClearedForestRuns,
  listRoadSegments,
  setIntersectionOverride,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';
import type { CitySimState, TaxHighDays } from './sim-state';

export type {
  ClearedForestRun,
  IntersectionKind,
  SavedIntersectionOverride,
} from './codec-sections';
export type { TaxHighDays } from './sim-state';

/** 当前完整存档格式版本号（CTSV v2）。 */
export const SAVE_SCHEMA_VERSION = 2;

/** 解码器支持的最低存档格式版本号（兼容 CTSV v1）。 */
export const MIN_SUPPORTED_SAVE_SCHEMA_VERSION = 1;

/** CTSV 固定二进制头部字节数。 */
export const SAVE_HEADER_BYTES = 48;

const SAVE_MAGIC = 'CTSV';
const MAX_SAVE_COMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_SAVE_RAW_BYTES = 8 * 1024 * 1024;
const MAX_SEEN_NEW_TAGS = 512;

const SECTION_ZONES = 1;
const SECTION_BUILDINGS = 2;
const SECTION_ROADS = 3;
const SECTION_RAILS = 4;
const SECTION_OBJECTS = 5;
const SECTION_CONSTRUCTIONS = 6;
const SECTION_LOCAL_STATE = 7;
const SECTION_INTERSECTIONS = 8;
const SECTION_CLEARED_FOREST = 9;

/** 完整存档 48 字节固定头包含的业务元信息。 */
export interface CitySaveHeader {
  schemaVersion: number;
  configVersion: number;
  saveSeq: number;
  simTime: number;
  /** 城市逻辑资金（安全整数分，允许为负）。 */
  money: number;
  creditsApplied: number;
  flags: number;
}

/** 仅客户端使用的城市本地状态（随完整存档上云以便换机恢复）。 */
export interface CitySaveLocalState {
  /** 上次同步确认以来本地临时计入的税减维护费净额（安全整数分）。 */
  localNetSinceAck: number;
  tutorialStep: number;
  firstTaxReported: boolean;
  seenNewTags: string[];
  taxHighDays: TaxHighDays;
  clearedForestTiles: number;
  nextObjectId: number;
}

/** 完整城市存档内存结构。 */
export interface CitySaveData {
  header: CitySaveHeader;
  zonePatches: ZonePatch[];
  buildings: SyncBuilding[];
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  objects: SyncFacilityObject[];
  constructions: SyncConstruction[];
  localState: CitySaveLocalState;
  /** CTSV v2 路口类型覆写记录（可选，编码时缺省按空数组处理）。 */
  intersections?: SavedIntersectionOverride[];
  /** CTSV v2 已清除森林格升序 RLE 段（可选，编码时缺省按空数组处理）。 */
  clearedForestRuns?: ClearedForestRun[];
}

/** 新建初始存档的可选参数。 */
export interface InitialCitySaveOptions {
  configVersion?: number;
  saveSeq?: number;
  simTime?: number;
  money?: number;
  creditsApplied?: number;
  flags?: number;
}

/** 编码结果：压缩后字节流及其 64 位小写 SHA-256 哈希。 */
export interface EncodedCitySave {
  bytes: Uint8Array;
  saveHash: string;
}

/** 构造一座全新空城的初始完整存档结构（CTSV v2）。 */
export function createInitialCitySave(options: InitialCitySaveOptions = {}): CitySaveData {
  return {
    header: {
      schemaVersion: SAVE_SCHEMA_VERSION,
      configVersion: options.configVersion ?? CONFIG_VERSION,
      saveSeq: options.saveSeq ?? 0,
      simTime: options.simTime ?? 0,
      money: options.money ?? BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: options.creditsApplied ?? 0,
      flags: options.flags ?? 0,
    },
    zonePatches: [],
    buildings: [],
    roads: [],
    rails: [],
    objects: [],
    constructions: [],
    localState: {
      localNetSinceAck: 0,
      tutorialStep: 0,
      firstTaxReported: false,
      seenNewTags: [],
      taxHighDays: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      clearedForestTiles: 0,
      nextObjectId: 1,
    },
    intersections: [],
    clearedForestRuns: [],
  };
}

function encodeLocalStateSection(local: CitySaveLocalState): Uint8Array {
  assertBoundedCount(local.seenNewTags.length, MAX_SEEN_NEW_TAGS, 'seenNewTags');
  const writer = new ByteWriter(64 + local.seenNewTags.length * 16);
  writer.writeSafeInt64(local.localNetSinceAck);
  writer.writeU16(local.tutorialStep);
  writer.writeBool(local.firstTaxReported);
  writer.writeU16(local.taxHighDays.residential);
  writer.writeU16(local.taxHighDays.commercial);
  writer.writeU16(local.taxHighDays.industrial);
  writer.writeU16(local.taxHighDays.agricultural);
  writer.writeU32(local.clearedForestTiles);
  writer.writeU32(local.nextObjectId);
  writer.writeU16(local.seenNewTags.length);
  for (const tag of local.seenNewTags) {
    writer.writeString(tag);
  }
  return writer.toUint8Array();
}

function decodeLocalStateSection(bytes: Uint8Array): CitySaveLocalState {
  const reader = new ByteReader(bytes);
  const localNetSinceAck = reader.readSafeInt64();
  const tutorialStep = reader.readU16();
  const firstTaxReported = reader.readBool();
  const taxHighDays: TaxHighDays = {
    residential: reader.readU16(),
    commercial: reader.readU16(),
    industrial: reader.readU16(),
    agricultural: reader.readU16(),
  };
  const clearedForestTiles = reader.readU32();
  const nextObjectId = reader.readU32();
  const tagCount = assertBoundedCount(reader.readU16(), MAX_SEEN_NEW_TAGS, 'seenNewTags');
  const seenNewTags: string[] = [];
  for (let i = 0; i < tagCount; i++) {
    seenNewTags.push(reader.readString());
  }
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in localState section: ${String(reader.remaining())} unread`);
  }
  return {
    localNetSinceAck,
    tutorialStep,
    firstTaxReported,
    seenNewTags,
    taxHighDays,
    clearedForestTiles,
    nextObjectId,
  };
}

function validateSaveHeader(header: CitySaveHeader): void {
  if (
    header.schemaVersion < MIN_SUPPORTED_SAVE_SCHEMA_VERSION ||
    header.schemaVersion > SAVE_SCHEMA_VERSION
  ) {
    throw new Error(`Unsupported save schemaVersion: ${String(header.schemaVersion)}`);
  }
  if (!Number.isSafeInteger(header.configVersion) || header.configVersion < 1) {
    throw new Error(`Invalid save configVersion: ${String(header.configVersion)}`);
  }
  if (!Number.isSafeInteger(header.money)) {
    throw new Error(`Save money must be a safe integer: ${String(header.money)}`);
  }
}

function buildSavePayload(save: CitySaveData): Uint8Array {
  const writer = new ByteWriter(512);
  writeSection(writer, SECTION_ZONES, encodeZonePatchesSection(save.zonePatches));
  writeSection(writer, SECTION_BUILDINGS, encodeBuildingsSection(save.buildings));
  writeSection(writer, SECTION_ROADS, encodeRoadsSection(save.roads));
  writeSection(writer, SECTION_RAILS, encodeRailsSection(save.rails));
  writeSection(writer, SECTION_OBJECTS, encodeFacilitiesSection(save.objects));
  writeSection(writer, SECTION_CONSTRUCTIONS, encodeConstructionsSection(save.constructions));
  writeSection(writer, SECTION_LOCAL_STATE, encodeLocalStateSection(save.localState));
  writeSection(writer, SECTION_INTERSECTIONS, encodeIntersectionsSection(save.intersections ?? []));
  writeSection(
    writer,
    SECTION_CLEARED_FOREST,
    encodeClearedForestSection(save.clearedForestRuns ?? []),
  );
  return writer.toUint8Array();
}

function writeSaveHeader(
  out: Uint8Array,
  header: CitySaveHeader,
  payloadLength: number,
  payloadChecksum: number,
): void {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const { lo, hi } = splitSafeInt64(header.money);
  writeMagic4(out, SAVE_MAGIC);
  view.setUint16(4, SAVE_SCHEMA_VERSION, true);
  view.setUint16(6, header.configVersion, true);
  view.setUint32(8, header.saveSeq >>> 0, true);
  view.setUint32(12, header.simTime >>> 0, true);
  view.setUint32(16, lo, true);
  view.setInt32(20, hi, true);
  view.setUint32(24, header.creditsApplied >>> 0, true);
  view.setUint32(28, header.flags >>> 0, true);
  view.setUint32(32, payloadLength >>> 0, true);
  view.setUint32(36, payloadChecksum >>> 0, true);
  out.fill(0, 40, SAVE_HEADER_BYTES);
}

function readSaveHeader(raw: Uint8Array): {
  header: CitySaveHeader;
  payloadByteLength: number;
  payloadCrc32: number;
} {
  if (raw.byteLength < SAVE_HEADER_BYTES) {
    throw new Error(`Save file truncated: ${String(raw.byteLength)} bytes`);
  }
  assertMagic4(raw, SAVE_MAGIC, 'CTSV save');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const header: CitySaveHeader = {
    schemaVersion: view.getUint16(4, true),
    configVersion: view.getUint16(6, true),
    saveSeq: view.getUint32(8, true),
    simTime: view.getUint32(12, true),
    money: joinSafeInt64(view.getUint32(16, true), view.getInt32(20, true)),
    creditsApplied: view.getUint32(24, true),
    flags: view.getUint32(28, true),
  };
  validateSaveHeader(header);
  return {
    header,
    payloadByteLength: view.getUint32(32, true),
    payloadCrc32: view.getUint32(36, true),
  };
}

/** 计算压缩后完整存档字节流的 64 位小写 SHA-256 哈希。 */
export function computeSaveHash(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

/** 将完整城市存档编码为 CTSV v2 gzip 字节流并计算确定性 saveHash。 */
export function encodeCitySave(save: CitySaveData): EncodedCitySave {
  validateSaveHeader(save.header);
  const payload = buildSavePayload(save);
  const checksum = crc32(payload);
  const raw = new Uint8Array(SAVE_HEADER_BYTES + payload.byteLength);
  if (raw.byteLength > MAX_SAVE_RAW_BYTES) {
    throw new Error(`Encoded save raw size exceeds limit: ${String(raw.byteLength)}`);
  }
  writeSaveHeader(raw, save.header, payload.byteLength, checksum);
  raw.set(payload, SAVE_HEADER_BYTES);
  const bytes = compressGzipDeterministic(raw);
  if (bytes.byteLength > MAX_SAVE_COMPRESSED_BYTES) {
    throw new Error(`Encoded save compressed size exceeds limit: ${String(bytes.byteLength)}`);
  }
  return { bytes, saveHash: computeSaveHash(bytes) };
}

function decodeOptionalV2Sections(
  sections: Map<number, Uint8Array>,
  schemaVersion: number,
): {
  intersections: SavedIntersectionOverride[];
  clearedForestRuns: ClearedForestRun[];
} {
  if (schemaVersion >= SAVE_SCHEMA_VERSION) {
    return {
      intersections: decodeIntersectionsSection(requireSection(sections, SECTION_INTERSECTIONS)),
      clearedForestRuns: decodeClearedForestSection(
        requireSection(sections, SECTION_CLEARED_FOREST),
      ),
    };
  }
  const interBytes = sections.get(SECTION_INTERSECTIONS);
  const forestBytes = sections.get(SECTION_CLEARED_FOREST);
  return {
    intersections: interBytes ? decodeIntersectionsSection(interBytes) : [],
    clearedForestRuns: forestBytes ? decodeClearedForestSection(forestBytes) : [],
  };
}

/** 解压并校验 CTSV v1/v2 完整存档，对魔数、版本、长度、CRC32 与解压上限做严格检查。 */
export function decodeCitySave(bytes: Uint8Array): CitySaveData {
  const raw = decompressGzipBounded(
    bytes,
    SAVE_HEADER_BYTES,
    MAX_SAVE_COMPRESSED_BYTES,
    MAX_SAVE_RAW_BYTES,
  );
  const { header, payloadByteLength, payloadCrc32 } = readSaveHeader(raw);
  const expectedTotal = SAVE_HEADER_BYTES + payloadByteLength;
  if (raw.byteLength !== expectedTotal) {
    throw new Error(
      `Save payload length mismatch: got ${String(raw.byteLength - SAVE_HEADER_BYTES)}, expected ${String(payloadByteLength)}`,
    );
  }
  const payload = raw.subarray(SAVE_HEADER_BYTES);
  const actualCrc = crc32(payload);
  if (actualCrc !== payloadCrc32) {
    throw new Error(
      `Save payload CRC32 mismatch: got 0x${actualCrc.toString(16)}, expected 0x${payloadCrc32.toString(16)}`,
    );
  }

  const sections = readSections(payload);
  const v2 = decodeOptionalV2Sections(sections, header.schemaVersion);
  return {
    header,
    zonePatches: decodeZonePatchesSection(requireSection(sections, SECTION_ZONES)),
    buildings: decodeBuildingsSection(requireSection(sections, SECTION_BUILDINGS)),
    roads: decodeRoadsSection(requireSection(sections, SECTION_ROADS)),
    rails: decodeRailsSection(requireSection(sections, SECTION_RAILS)),
    objects: decodeFacilitiesSection(requireSection(sections, SECTION_OBJECTS)),
    constructions: decodeConstructionsSection(requireSection(sections, SECTION_CONSTRUCTIONS)),
    localState: decodeLocalStateSection(requireSection(sections, SECTION_LOCAL_STATE)),
    intersections: v2.intersections,
    clearedForestRuns: v2.clearedForestRuns,
  };
}

function sortById<T extends { readonly id: number }>(items: Iterable<T>): T[] {
  return Array.from(items).sort((a, b) => a.id - b.id);
}

/**
 * 将内存模拟状态导出为 CTSV v2 存档对象（仅含对象层、路口覆写与已清森林 RLE，不含派生网格与路网图）。
 */
export function exportCitySave(state: CitySimState): CitySaveData {
  const intersections: SavedIntersectionOverride[] = Array.from(
    state.intersectionOverrides.entries(),
  )
    .map(([tileIndex, kind]) => ({ tileIndex, kind }))
    .sort((a, b) => a.tileIndex - b.tileIndex);

  return {
    header: {
      schemaVersion: SAVE_SCHEMA_VERSION,
      configVersion: state.configVersion,
      saveSeq: state.saveSeq,
      simTime: state.simTime,
      money: state.money,
      creditsApplied: state.creditsApplied,
      flags: state.flags,
    },
    zonePatches: state.zonePatches.map((patch) => ({ ...patch })),
    buildings: sortById(state.buildings.values()).map((b) => ({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    })),
    roads: listRoadSegments(state),
    rails: sortById(state.rails.values()).map((r) => ({ ...r, tiles: [...r.tiles] })),
    objects: sortById(state.facilities.values()).map((f) => ({ ...f })),
    constructions: sortById(state.constructions.values()).map((c) => ({ ...c })),
    localState: {
      localNetSinceAck: state.localNetSinceAck,
      tutorialStep: state.tutorialStep,
      firstTaxReported: state.firstTaxReported,
      seenNewTags: Array.from(state.seenNewTags),
      taxHighDays: { ...state.taxHighDays },
      clearedForestTiles: state.clearedForestTiles,
      nextObjectId: state.nextObjectId,
    },
    intersections,
    clearedForestRuns: exportClearedForestRuns(state.clearedForestBits),
  };
}

function deriveRoadStatusMap(
  constructions: readonly SyncConstruction[],
): Map<number, ObjectStatus> {
  const map = new Map<number, ObjectStatus>();
  for (const c of constructions) {
    if (c.kind === 'build') map.set(c.objectId, 'constructing');
    else if (c.kind === 'upgrade') map.set(c.objectId, 'upgrading');
    else map.set(c.objectId, 'demolishing');
  }
  return map;
}

function loadSaveLocalState(state: CitySimState, save: CitySaveData): void {
  const local = save.localState;
  state.localNetSinceAck = local.localNetSinceAck;
  state.tutorialStep = local.tutorialStep;
  state.firstTaxReported = local.firstTaxReported;
  state.taxHighDays.residential = local.taxHighDays.residential;
  state.taxHighDays.commercial = local.taxHighDays.commercial;
  state.taxHighDays.industrial = local.taxHighDays.industrial;
  state.taxHighDays.agricultural = local.taxHighDays.agricultural;
  for (const tag of local.seenNewTags) {
    state.seenNewTags.add(tag);
  }
  state.zonePatches = save.zonePatches.map((patch) => ({ ...patch }));
}

function loadSaveObjects(state: CitySimState, save: CitySaveData): void {
  for (const construction of save.constructions) {
    upsertConstruction(state, construction);
  }
  const roadStatusMap = deriveRoadStatusMap(save.constructions);
  for (const road of save.roads) {
    addRoadSegment(state, {
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: road.tiles,
      length: road.length,
      status: roadStatusMap.get(road.id) ?? 'active',
    });
  }
  for (const rail of save.rails) {
    upsertRailSegment(state, rail);
  }
  for (const building of save.buildings) {
    upsertBuilding(state, building);
  }
  for (const facility of save.objects) {
    upsertFacility(state, facility);
  }
}

/**
 * 将完整存档载入定长列式 `CitySimState`，自动恢复已清森林位图、路口覆写并全量重建派生网格层与路网图。
 */
export function loadCitySaveIntoState(
  save: CitySaveData,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CitySimState {
  const state = createCitySimState({
    configVersion: save.header.configVersion,
    saveSeq: save.header.saveSeq,
    simTime: save.header.simTime,
    money: save.header.money,
    creditsApplied: save.header.creditsApplied,
    flags: save.header.flags,
    nextObjectId: save.localState.nextObjectId,
  });

  loadSaveLocalState(state, save);
  loadSaveObjects(state, save);

  const runs = save.clearedForestRuns ?? [];
  if (save.header.schemaVersion === 1 && runs.length === 0) {
    state.clearedForestTiles = save.localState.clearedForestTiles;
  } else {
    applyClearedForestRuns(state, runs);
  }
  for (const item of save.intersections ?? []) {
    setIntersectionOverride(state, item.tileIndex, item.kind);
  }

  rebuildRoadGridAndGraph(state, config);
  if (state.nextObjectId < save.localState.nextObjectId) {
    state.nextObjectId = save.localState.nextObjectId;
  }
  return state;
}
