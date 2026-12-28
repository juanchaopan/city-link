/**
 * 服务端已核数据文件二进制编解码器（CTVF v1）。
 *
 * 路径格式：verified/<cityId>/<syncSeq>.ctvf.gz（仅云函数读写）。
 * 布局：20 字节固定头（magic='CTVF'、verifiedVersion、configVersion、syncSeq、payloadByteLength、payloadCrc32）
 * + 按段头封装的分区、建筑、设施、路网、铁路、工程、汇总、接口与售出率上限段，
 * 以及只在有内容时才写的可选段（段 10 到 15），整体同步 gzip 压缩。
 */

import type {
  BorderPortKind,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
  ZonePatch,
} from '@city-link/protocol';
import {
  assertBoundedCount,
  assertMagic4,
  ByteReader,
  ByteWriter,
  compressGzipDeterministic,
  decompressGzipBounded,
  readSections,
  requireSection,
  writeMagic4,
  writeSection,
} from './binary-io';
import {
  decodeBorderPortKind,
  decodeBuildingsSection,
  decodeClearedForestSection,
  decodeConstructionsSection,
  decodeDensityTier,
  decodeFacilitiesSection,
  decodeRailsSection,
  decodeRoadsSection,
  decodeZonePatchesSection,
  decodeZoneType,
  encodeBorderPortKind,
  encodeBuildingsSection,
  encodeClearedForestSection,
  encodeConstructionsSection,
  encodeFacilitiesSection,
  encodeRailsSection,
  encodeRoadsSection,
  encodeZonePatchesSection,
} from './codec-sections';
import type { ClearedForestRun } from './codec-sections';
import {
  decodeSaleCapHistorySection,
  deriveMaxSaleCapsFromHistory,
  encodeSaleCapHistorySection,
  recordRegionResultIntoSaleCapHistory,
} from './codec-trade';
import type { VerifiedSaleCapHistoryEntry } from './codec-trade';
import { decodeTransitLines, encodeTransitLines } from './codec-transit';

export { deriveMaxSaleCapsFromHistory, recordRegionResultIntoSaleCapHistory };
export type { VerifiedSaleCapHistoryEntry };
import { decodeWorkLedgers, encodeWorkLedgers } from './codec-work-ledgers';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import { CONFIG_VERSION } from './config/balance-v1';
import { crc32 } from './crypto';

/** 当前已核数据文件格式版本号。 */
export const VERIFIED_DATA_VERSION = 1;

/** CTVF v1 固定头部字节数。 */
export const VERIFIED_HEADER_BYTES = 20;

const VERIFIED_MAGIC = 'CTVF';
const MAX_VERIFIED_COMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_VERIFIED_RAW_BYTES = 8 * 1024 * 1024;
const MAX_PORTS = 256;
const MAX_SALE_CAP_ENTRIES = 1_024;
const MAX_SALE_RATE_MILLI = 1_000;
const MAP_TILE_COUNT = 256 * 256;
const MAX_PAID_FOREST_CREDIT = MAP_TILE_COUNT;
const MAX_ZONE_UNDO_WINDOWS = 256;
const MAX_TOTAL_ZONE_UNDO_RUNS = MAP_TILE_COUNT;
const MAX_ZONE_UNDO_RUN_COUNT = 65_535;
const MAX_FACILITY_UPGRADE_ROLLBACKS = 1_024;
const MAX_ROLLBACK_CLEARED_FOREST_TILES = 128;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_SUBTYPE_LENGTH = 64;
const MAP_GRID_SIZE = 256;
const MAX_U32 = 0xffff_ffff;

const SECTION_ZONES = 1;
const SECTION_BUILDINGS = 2;
const SECTION_OBJECTS = 3;
const SECTION_ROADS = 4;
const SECTION_RAILS = 5;
const SECTION_CONSTRUCTIONS = 6;
const SECTION_TOTALS = 7;
const SECTION_PORTS = 8;
const SECTION_SALE_CAPS = 9;
const SECTION_CLEARED_FOREST = 10;
const SECTION_PAID_FOREST_CREDIT = 11;
const SECTION_ZONE_UNDO_WINDOWS = 12;
const SECTION_FACILITY_UPGRADE_ROLLBACK = 13;
const SECTION_TRANSIT_LINES = 14;
const SECTION_WORK_LEDGERS = 15;
const SECTION_SALE_CAP_HISTORY = 16;

/** 单段划区前后精确原格快照游程（用于 10 秒撤销精确核验）。 */
export interface VerifiedZoneUndoRun {
  start: number;
  count: number;
  prevZone: number;
  prevDensity: number;
  newZone: number;
  newDensity: number;
}

/** 服务端持久化在 CTVF 可选段 12 的单条活跃划区撤销窗口。 */
export interface VerifiedZoneUndoWindow {
  constructionId: number;
  undoUntil: number;
  paid: number;
  forestTilesPaid: number;
  runs: VerifiedZoneUndoRun[];
}

/** 服务端持久化在 CTVF 可选段 13 的单条设施换等级/换种类回滚记录。 */
export interface VerifiedFacilityUpgradeRollback {
  constructionId: number;
  facilityId: number;
  fromSubtype: string;
  fromLevel: number;
  fromAnchorX: number;
  fromAnchorY: number;
  fromWidth: number;
  fromDepth: number;
  clearedForestTiles: number[];
}

/** 本城在边界接口对中所处的一侧。 */
export type VerifiedPortSide = 'a' | 'b';

/** 已核数据中记录的本城边界接口引用。 */
export interface VerifiedPort {
  pairId: string;
  kind: BorderPortKind;
  side: VerifiedPortSide;
}

/** 售出率上限表（千分比整数 0..1000）及用到的最新地区结算游戏日。 */
export interface VerifiedSaleCaps {
  ratesMilli: Record<string, number>;
  latestRegionGameDate: number;
}

/** 各分区类型的已核格数汇总。 */
export interface VerifiedZoneTileCounts {
  residential: number;
  commercial: number;
  industrial: number;
  agricultural: number;
  waste: number;
  park: number;
}

/** 从已核对象全量派生出的校验汇总。 */
export interface VerifiedTotals {
  residentsByEdu: [number, number, number, number];
  totalPopulation: number;
  commercialJobsByStars: [number, number, number, number];
  industrialJobsByStars: [number, number, number, number];
  agriculturalJobsByStars: [number, number, number, number];
  agriculturalTiles: number;
  zoneTileCounts: VerifiedZoneTileCounts;
  /** 正常预算基线下的每小时维护费下限（整数分/游戏小时）。 */
  hourlyMaintenanceFloor: number;
}

/** 服务端核对用的精简城市已核数据状态（对应 data-model.md 第 7 节）。 */
export interface VerifiedCityState {
  verifiedVersion: number;
  configVersion: number;
  syncSeq: number;
  zonePatches: ZonePatch[];
  buildings: SyncBuilding[];
  objects: SyncFacilityObject[];
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  constructions: SyncConstruction[];
  totals: VerifiedTotals;
  ports: VerifiedPort[];
  saleCaps: VerifiedSaleCaps;
  /** 已核历史清除的原生森林格升序游程编码（旧 CTVF 缺省为空数组）。 */
  clearedForestRuns: ClearedForestRun[];
  /** 独立清森林刷子已付费但尚未定位到具体格的剩余森林格额度（旧 CTVF 缺省为 0）。 */
  paidForestCredit: number;
  /** 活跃划区 10 秒撤销窗口与精确原格快照（旧 CTVF 缺省为空数组）。 */
  zoneUndoWindows: VerifiedZoneUndoWindow[];
  /** 活跃设施换等级/换种类工单的原规格与本批新清森林格回滚记录（旧 CTVF 缺省为空数组）。 */
  facilityUpgradeRollbacks: VerifiedFacilityUpgradeRollback[];
  /** 已核的公交线和地铁线，按编号升序；没有线路的城市不带这个字段。 */
  transitLines?: SyncTransitLine[];
  /** 还能退钱的路和铁轨工程逐格付过的钱，按工程编号升序；没有这种工程时不带这个字段。 */
  workLedgers?: VerifiedWorkLedger[];
  /** 最近最多 3 份地区结算分档售出率历史（可选段 16，旧 CTVF 缺省为空数组）。 */
  saleCapHistory?: VerifiedSaleCapHistoryEntry[];
}

/** 创建零人口零对象的空城已核状态（用于首次同步或重建基线起点）。 */
export function createEmptyVerifiedState(configVersion = CONFIG_VERSION): VerifiedCityState {
  return {
    verifiedVersion: VERIFIED_DATA_VERSION,
    configVersion,
    syncSeq: 0,
    zonePatches: [],
    buildings: [],
    objects: [],
    roads: [],
    rails: [],
    constructions: [],
    totals: {
      residentsByEdu: [0, 0, 0, 0],
      totalPopulation: 0,
      commercialJobsByStars: [0, 0, 0, 0],
      industrialJobsByStars: [0, 0, 0, 0],
      agriculturalJobsByStars: [0, 0, 0, 0],
      agriculturalTiles: 0,
      zoneTileCounts: {
        residential: 0,
        commercial: 0,
        industrial: 0,
        agricultural: 0,
        waste: 0,
        park: 0,
      },
      hourlyMaintenanceFloor: 0,
    },
    ports: [],
    saleCaps: {
      ratesMilli: {},
      latestRegionGameDate: 0,
    },
    clearedForestRuns: [],
    paidForestCredit: 0,
    zoneUndoWindows: [],
    facilityUpgradeRollbacks: [],
    saleCapHistory: [],
  };
}

function writeTuple4(writer: ByteWriter, tuple: readonly [number, number, number, number]): void {
  writer.writeU32(tuple[0]);
  writer.writeU32(tuple[1]);
  writer.writeU32(tuple[2]);
  writer.writeU32(tuple[3]);
}

function readTuple4(reader: ByteReader): [number, number, number, number] {
  return [reader.readU32(), reader.readU32(), reader.readU32(), reader.readU32()];
}

function encodeTotalsSection(totals: VerifiedTotals): Uint8Array {
  const writer = new ByteWriter(128);
  writeTuple4(writer, totals.residentsByEdu);
  writer.writeU32(totals.totalPopulation);
  writeTuple4(writer, totals.commercialJobsByStars);
  writeTuple4(writer, totals.industrialJobsByStars);
  writeTuple4(writer, totals.agriculturalJobsByStars);
  writer.writeU32(totals.agriculturalTiles);
  writer.writeU32(totals.zoneTileCounts.residential);
  writer.writeU32(totals.zoneTileCounts.commercial);
  writer.writeU32(totals.zoneTileCounts.industrial);
  writer.writeU32(totals.zoneTileCounts.agricultural);
  writer.writeU32(totals.zoneTileCounts.waste);
  writer.writeU32(totals.zoneTileCounts.park);
  writer.writeSafeInt64(totals.hourlyMaintenanceFloor);
  return writer.toUint8Array();
}

function decodeTotalsSection(bytes: Uint8Array): VerifiedTotals {
  const reader = new ByteReader(bytes);
  const residentsByEdu = readTuple4(reader);
  const totalPopulation = reader.readU32();
  const commercialJobsByStars = readTuple4(reader);
  const industrialJobsByStars = readTuple4(reader);
  const agriculturalJobsByStars = readTuple4(reader);
  const agriculturalTiles = reader.readU32();
  const zoneTileCounts: VerifiedZoneTileCounts = {
    residential: reader.readU32(),
    commercial: reader.readU32(),
    industrial: reader.readU32(),
    agricultural: reader.readU32(),
    waste: reader.readU32(),
    park: reader.readU32(),
  };
  const hourlyMaintenanceFloor = reader.readSafeInt64();
  return {
    residentsByEdu,
    totalPopulation,
    commercialJobsByStars,
    industrialJobsByStars,
    agriculturalJobsByStars,
    agriculturalTiles,
    zoneTileCounts,
    hourlyMaintenanceFloor,
  };
}

function encodePortsSection(ports: readonly VerifiedPort[]): Uint8Array {
  assertBoundedCount(ports.length, MAX_PORTS, 'ports');
  const writer = new ByteWriter(4 + ports.length * 24);
  writer.writeU16(ports.length);
  for (const port of ports) {
    writer.writeString(port.pairId);
    writer.writeU8(encodeBorderPortKind(port.kind));
    writer.writeU8(port.side === 'a' ? 0 : 1);
  }
  return writer.toUint8Array();
}

function decodePortsSection(bytes: Uint8Array): VerifiedPort[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU16(), MAX_PORTS, 'ports');
  const result: VerifiedPort[] = [];
  for (let i = 0; i < count; i++) {
    const pairId = reader.readString();
    const kind = decodeBorderPortKind(reader.readU8());
    const sideCode = reader.readU8();
    if (sideCode !== 0 && sideCode !== 1) {
      throw new Error(`Invalid VerifiedPort side code: ${String(sideCode)}`);
    }
    result.push({ pairId, kind, side: sideCode === 0 ? 'a' : 'b' });
  }
  return result;
}

function encodeSaleCapsSection(saleCaps: VerifiedSaleCaps): Uint8Array {
  const keys = Object.keys(saleCaps.ratesMilli).sort();
  assertBoundedCount(keys.length, MAX_SALE_CAP_ENTRIES, 'saleCaps');
  const writer = new ByteWriter(8 + keys.length * 20);
  writer.writeU32(saleCaps.latestRegionGameDate);
  writer.writeU16(keys.length);
  for (const key of keys) {
    const rate = saleCaps.ratesMilli[key] ?? 0;
    if (!Number.isSafeInteger(rate) || rate < 0 || rate > MAX_SALE_RATE_MILLI) {
      throw new Error(`Invalid saleCap rate for "${key}": ${String(rate)}`);
    }
    writer.writeString(key);
    writer.writeU16(rate);
  }
  return writer.toUint8Array();
}

function decodeSaleCapsSection(bytes: Uint8Array): VerifiedSaleCaps {
  const reader = new ByteReader(bytes);
  const latestRegionGameDate = reader.readU32();
  const count = assertBoundedCount(reader.readU16(), MAX_SALE_CAP_ENTRIES, 'saleCaps');
  const ratesMilli: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const key = reader.readString();
    const rate = reader.readU16();
    if (rate > MAX_SALE_RATE_MILLI) {
      throw new Error(`SaleCap rate out of range for "${key}": ${String(rate)}`);
    }
    ratesMilli[key] = rate;
  }
  return { ratesMilli, latestRegionGameDate };
}

function encodePaidForestCreditSection(credit: number): Uint8Array {
  assertBoundedCount(credit, MAX_PAID_FOREST_CREDIT, 'paidForestCredit');
  const writer = new ByteWriter(4);
  writer.writeU32(credit);
  return writer.toUint8Array();
}

function decodePaidForestCreditSection(bytes: Uint8Array): number {
  const reader = new ByteReader(bytes);
  const credit = assertBoundedCount(reader.readU32(), MAX_PAID_FOREST_CREDIT, 'paidForestCredit');
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in paidForestCredit section: ${String(reader.remaining())} unread`,
    );
  }
  return credit;
}

function assertValidZoneUndoRun(run: VerifiedZoneUndoRun): void {
  if (
    !Number.isSafeInteger(run.start) ||
    !Number.isSafeInteger(run.count) ||
    run.start < 0 ||
    run.start >= MAP_TILE_COUNT ||
    run.count < 1 ||
    run.count > MAX_ZONE_UNDO_RUN_COUNT ||
    run.start + run.count > MAP_TILE_COUNT
  ) {
    throw new Error(
      `ZoneUndoRun out of bounds: start=${String(run.start)}, count=${String(run.count)}`,
    );
  }
  decodeZoneType(run.prevZone);
  decodeDensityTier(run.prevDensity);
  decodeZoneType(run.newZone);
  decodeDensityTier(run.newDensity);
}

function assertValidZoneUndoWindowMeta(win: VerifiedZoneUndoWindow): void {
  if (
    !Number.isSafeInteger(win.constructionId) ||
    win.constructionId < 0 ||
    win.constructionId > MAX_U32
  ) {
    throw new Error(`Invalid zoneUndoWindow constructionId: ${String(win.constructionId)}`);
  }
  if (!Number.isSafeInteger(win.undoUntil) || win.undoUntil < 0) {
    throw new Error(`Invalid zoneUndoWindow undoUntil: ${String(win.undoUntil)}`);
  }
  if (!Number.isSafeInteger(win.paid) || win.paid < 0 || win.paid > MAX_U32) {
    throw new Error(`Invalid zoneUndoWindow paid: ${String(win.paid)}`);
  }
  assertBoundedCount(win.forestTilesPaid, MAX_PAID_FOREST_CREDIT, 'zoneUndoWindow.forestTilesPaid');
}

function encodeZoneUndoWindowsSection(windows: readonly VerifiedZoneUndoWindow[]): Uint8Array {
  assertBoundedCount(windows.length, MAX_ZONE_UNDO_WINDOWS, 'zoneUndoWindows');
  const writer = new ByteWriter(8 + windows.length * 32);
  writer.writeU16(windows.length);
  let totalRuns = 0;
  for (const win of windows) {
    assertValidZoneUndoWindowMeta(win);
    totalRuns += win.runs.length;
    assertBoundedCount(totalRuns, MAX_TOTAL_ZONE_UNDO_RUNS, 'zoneUndoWindows.totalRuns');
    writer.writeU32(win.constructionId >>> 0);
    writer.writeSafeInt64(win.undoUntil);
    writer.writeU32(win.paid >>> 0);
    writer.writeU32(win.forestTilesPaid >>> 0);
    writer.writeU32(win.runs.length >>> 0);
    for (const run of win.runs) {
      assertValidZoneUndoRun(run);
      writer.writeU16(run.start);
      writer.writeU16(run.count);
      writer.writeU8(run.prevZone);
      writer.writeU8(run.prevDensity);
      writer.writeU8(run.newZone);
      writer.writeU8(run.newDensity);
    }
  }
  return writer.toUint8Array();
}

function decodeSingleZoneUndoWindow(
  reader: ByteReader,
  totalRunsRef: { value: number },
): VerifiedZoneUndoWindow {
  const constructionId = reader.readU32();
  const undoUntil = reader.readSafeInt64();
  const paid = reader.readU32();
  const forestTilesPaid = assertBoundedCount(
    reader.readU32(),
    MAX_PAID_FOREST_CREDIT,
    'zoneUndoWindow.forestTilesPaid',
  );
  if (undoUntil < 0) {
    throw new Error(`Invalid zoneUndoWindow undoUntil: ${String(undoUntil)}`);
  }
  const runCount = assertBoundedCount(
    reader.readU32(),
    MAX_TOTAL_ZONE_UNDO_RUNS,
    'zoneUndoWindow.runs',
  );
  totalRunsRef.value += runCount;
  assertBoundedCount(totalRunsRef.value, MAX_TOTAL_ZONE_UNDO_RUNS, 'zoneUndoWindows.totalRuns');
  const runs: VerifiedZoneUndoRun[] = [];
  for (let r = 0; r < runCount; r++) {
    const run: VerifiedZoneUndoRun = {
      start: reader.readU16(),
      count: reader.readU16(),
      prevZone: reader.readU8(),
      prevDensity: reader.readU8(),
      newZone: reader.readU8(),
      newDensity: reader.readU8(),
    };
    assertValidZoneUndoRun(run);
    runs.push(run);
  }
  return { constructionId, undoUntil, paid, forestTilesPaid, runs };
}

function decodeZoneUndoWindowsSection(bytes: Uint8Array): VerifiedZoneUndoWindow[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU16(), MAX_ZONE_UNDO_WINDOWS, 'zoneUndoWindows');
  const totalRunsRef = { value: 0 };
  const windows: VerifiedZoneUndoWindow[] = [];
  for (let i = 0; i < count; i++) {
    windows.push(decodeSingleZoneUndoWindow(reader, totalRunsRef));
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in zoneUndoWindows section: ${String(reader.remaining())} unread`,
    );
  }
  return windows;
}

function assertRollbackIntRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} out of range [${String(min)}, ${String(max)}]: ${String(value)}`);
  }
}

function assertValidFacilityUpgradeRollback(item: VerifiedFacilityUpgradeRollback): void {
  assertRollbackIntRange(item.constructionId, 1, MAX_U32, 'facilityUpgradeRollback.constructionId');
  assertRollbackIntRange(item.facilityId, 1, MAX_U32, 'facilityUpgradeRollback.facilityId');
  if (item.fromSubtype.length < 1 || item.fromSubtype.length > MAX_SUBTYPE_LENGTH) {
    throw new Error(`Invalid facilityUpgradeRollback.fromSubtype length`);
  }
  assertRollbackIntRange(item.fromLevel, 1, 10, 'facilityUpgradeRollback.fromLevel');
  assertRollbackIntRange(
    item.fromWidth,
    1,
    MAX_FACILITY_FOOTPRINT_DIM,
    'facilityUpgradeRollback.fromWidth',
  );
  assertRollbackIntRange(
    item.fromDepth,
    1,
    MAX_FACILITY_FOOTPRINT_DIM,
    'facilityUpgradeRollback.fromDepth',
  );
  assertRollbackIntRange(
    item.fromAnchorX,
    0,
    MAP_GRID_SIZE - item.fromWidth,
    'facilityUpgradeRollback.fromAnchorX',
  );
  assertRollbackIntRange(
    item.fromAnchorY,
    0,
    MAP_GRID_SIZE - item.fromDepth,
    'facilityUpgradeRollback.fromAnchorY',
  );
  assertBoundedCount(
    item.clearedForestTiles.length,
    MAX_ROLLBACK_CLEARED_FOREST_TILES,
    'facilityUpgradeRollback.clearedForestTiles',
  );
  for (const tile of item.clearedForestTiles) {
    assertRollbackIntRange(
      tile,
      0,
      MAP_TILE_COUNT - 1,
      'facilityUpgradeRollback.clearedForestTile',
    );
  }
}

function writeSingleFacilityUpgradeRollback(
  writer: ByteWriter,
  item: VerifiedFacilityUpgradeRollback,
): void {
  assertValidFacilityUpgradeRollback(item);
  writer.writeU32(item.constructionId >>> 0);
  writer.writeU32(item.facilityId >>> 0);
  writer.writeString(item.fromSubtype);
  writer.writeU8(item.fromLevel);
  writer.writeU8(item.fromAnchorX);
  writer.writeU8(item.fromAnchorY);
  writer.writeU8(item.fromWidth);
  writer.writeU8(item.fromDepth);
  writer.writeU8(item.clearedForestTiles.length);
  for (const tile of item.clearedForestTiles) {
    writer.writeU16(tile);
  }
}

function encodeFacilityUpgradeRollbacksSection(
  items: readonly VerifiedFacilityUpgradeRollback[],
): Uint8Array {
  assertBoundedCount(items.length, MAX_FACILITY_UPGRADE_ROLLBACKS, 'facilityUpgradeRollbacks');
  const writer = new ByteWriter(4 + items.length * 40);
  writer.writeU16(items.length);
  const seenIds = new Set<number>();
  for (const item of items) {
    if (seenIds.has(item.constructionId)) {
      throw new Error(
        `Duplicate facilityUpgradeRollback constructionId: ${String(item.constructionId)}`,
      );
    }
    seenIds.add(item.constructionId);
    writeSingleFacilityUpgradeRollback(writer, item);
  }
  return writer.toUint8Array();
}

function readSingleFacilityUpgradeRollback(reader: ByteReader): VerifiedFacilityUpgradeRollback {
  const constructionId = reader.readU32();
  const facilityId = reader.readU32();
  const fromSubtype = reader.readString();
  const fromLevel = reader.readU8();
  const fromAnchorX = reader.readU8();
  const fromAnchorY = reader.readU8();
  const fromWidth = reader.readU8();
  const fromDepth = reader.readU8();
  const tileCount = assertBoundedCount(
    reader.readU8(),
    MAX_ROLLBACK_CLEARED_FOREST_TILES,
    'facilityUpgradeRollback.clearedForestTiles',
  );
  const clearedForestTiles: number[] = [];
  for (let t = 0; t < tileCount; t++) {
    clearedForestTiles.push(reader.readU16());
  }
  const item: VerifiedFacilityUpgradeRollback = {
    constructionId,
    facilityId,
    fromSubtype,
    fromLevel,
    fromAnchorX,
    fromAnchorY,
    fromWidth,
    fromDepth,
    clearedForestTiles,
  };
  assertValidFacilityUpgradeRollback(item);
  return item;
}

function decodeFacilityUpgradeRollbacksSection(
  bytes: Uint8Array,
): VerifiedFacilityUpgradeRollback[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(
    reader.readU16(),
    MAX_FACILITY_UPGRADE_ROLLBACKS,
    'facilityUpgradeRollbacks',
  );
  const items: VerifiedFacilityUpgradeRollback[] = [];
  const seenIds = new Set<number>();
  for (let i = 0; i < count; i++) {
    const item = readSingleFacilityUpgradeRollback(reader);
    if (seenIds.has(item.constructionId)) {
      throw new Error(
        `Duplicate facilityUpgradeRollback constructionId: ${String(item.constructionId)}`,
      );
    }
    seenIds.add(item.constructionId);
    items.push(item);
  }
  if (reader.remaining() !== 0) {
    throw new Error(
      `Trailing bytes in facilityUpgradeRollbacks section: ${String(reader.remaining())} unread`,
    );
  }
  return items;
}

function validateVerifiedHeader(verifiedVersion: number, configVersion: number): void {
  if (verifiedVersion !== VERIFIED_DATA_VERSION) {
    throw new Error(`Unsupported verifiedVersion: ${String(verifiedVersion)}`);
  }
  if (!Number.isSafeInteger(configVersion) || configVersion < 1) {
    throw new Error(`Invalid verified configVersion: ${String(configVersion)}`);
  }
}

function writeOptionalArraySection<T>(
  writer: ByteWriter,
  sectionId: number,
  items: readonly T[] | undefined,
  encode: (values: readonly T[]) => Uint8Array,
): void {
  if (items && items.length > 0) {
    writeSection(writer, sectionId, encode(items));
  }
}

function writeOptionalVerifiedSections(writer: ByteWriter, state: VerifiedCityState): void {
  writeOptionalArraySection(
    writer,
    SECTION_CLEARED_FOREST,
    state.clearedForestRuns,
    encodeClearedForestSection,
  );
  if (state.paidForestCredit > 0) {
    writeSection(
      writer,
      SECTION_PAID_FOREST_CREDIT,
      encodePaidForestCreditSection(state.paidForestCredit),
    );
  }
  writeOptionalArraySection(
    writer,
    SECTION_ZONE_UNDO_WINDOWS,
    state.zoneUndoWindows,
    encodeZoneUndoWindowsSection,
  );
  writeOptionalArraySection(
    writer,
    SECTION_FACILITY_UPGRADE_ROLLBACK,
    state.facilityUpgradeRollbacks,
    encodeFacilityUpgradeRollbacksSection,
  );
  writeOptionalArraySection(writer, SECTION_TRANSIT_LINES, state.transitLines, encodeTransitLines);
  writeOptionalArraySection(writer, SECTION_WORK_LEDGERS, state.workLedgers, encodeWorkLedgers);
  writeOptionalArraySection(
    writer,
    SECTION_SALE_CAP_HISTORY,
    state.saleCapHistory,
    encodeSaleCapHistorySection,
  );
}

function buildVerifiedPayload(state: VerifiedCityState): Uint8Array {
  assertBoundedCount(state.paidForestCredit, MAX_PAID_FOREST_CREDIT, 'paidForestCredit');
  const writer = new ByteWriter(512);
  writeSection(writer, SECTION_ZONES, encodeZonePatchesSection(state.zonePatches));
  writeSection(writer, SECTION_BUILDINGS, encodeBuildingsSection(state.buildings));
  writeSection(writer, SECTION_OBJECTS, encodeFacilitiesSection(state.objects));
  writeSection(writer, SECTION_ROADS, encodeRoadsSection(state.roads));
  writeSection(writer, SECTION_RAILS, encodeRailsSection(state.rails));
  writeSection(writer, SECTION_CONSTRUCTIONS, encodeConstructionsSection(state.constructions));
  writeSection(writer, SECTION_TOTALS, encodeTotalsSection(state.totals));
  writeSection(writer, SECTION_PORTS, encodePortsSection(state.ports));
  writeSection(writer, SECTION_SALE_CAPS, encodeSaleCapsSection(state.saleCaps));
  writeOptionalVerifiedSections(writer, state);
  return writer.toUint8Array();
}

/** 将服务端已核数据编码并同步 gzip 压缩为确定性 CTVF v1 字节流。 */
export function encodeVerifiedState(state: VerifiedCityState): Uint8Array {
  validateVerifiedHeader(state.verifiedVersion, state.configVersion);
  const payload = buildVerifiedPayload(state);
  const checksum = crc32(payload);
  const raw = new Uint8Array(VERIFIED_HEADER_BYTES + payload.byteLength);
  if (raw.byteLength > MAX_VERIFIED_RAW_BYTES) {
    throw new Error(`Encoded verified state raw size exceeds limit: ${String(raw.byteLength)}`);
  }
  const view = new DataView(raw.buffer);
  writeMagic4(raw, VERIFIED_MAGIC);
  view.setUint16(4, state.verifiedVersion, true);
  view.setUint16(6, state.configVersion, true);
  view.setUint32(8, state.syncSeq >>> 0, true);
  view.setUint32(12, payload.byteLength >>> 0, true);
  view.setUint32(16, checksum >>> 0, true);
  raw.set(payload, VERIFIED_HEADER_BYTES);
  const compressed = compressGzipDeterministic(raw);
  if (compressed.byteLength > MAX_VERIFIED_COMPRESSED_BYTES) {
    throw new Error(
      `Encoded verified state compressed size exceeds limit: ${String(compressed.byteLength)}`,
    );
  }
  return compressed;
}

function decodeOptionalVerifiedSections(
  sections: Map<number, Uint8Array>,
): Pick<
  VerifiedCityState,
  | 'clearedForestRuns'
  | 'paidForestCredit'
  | 'zoneUndoWindows'
  | 'facilityUpgradeRollbacks'
  | 'transitLines'
  | 'workLedgers'
  | 'saleCapHistory'
> {
  const clearedForestBytes = sections.get(SECTION_CLEARED_FOREST);
  const paidForestCreditBytes = sections.get(SECTION_PAID_FOREST_CREDIT);
  const zoneUndoWindowsBytes = sections.get(SECTION_ZONE_UNDO_WINDOWS);
  const upgradeRollbacksBytes = sections.get(SECTION_FACILITY_UPGRADE_ROLLBACK);
  const transitLinesBytes = sections.get(SECTION_TRANSIT_LINES);
  const workLedgersBytes = sections.get(SECTION_WORK_LEDGERS);
  const saleCapHistoryBytes = sections.get(SECTION_SALE_CAP_HISTORY);
  return {
    clearedForestRuns: clearedForestBytes ? decodeClearedForestSection(clearedForestBytes) : [],
    paidForestCredit: paidForestCreditBytes
      ? decodePaidForestCreditSection(paidForestCreditBytes)
      : 0,
    zoneUndoWindows: zoneUndoWindowsBytes ? decodeZoneUndoWindowsSection(zoneUndoWindowsBytes) : [],
    facilityUpgradeRollbacks: upgradeRollbacksBytes
      ? decodeFacilityUpgradeRollbacksSection(upgradeRollbacksBytes)
      : [],
    ...(transitLinesBytes ? { transitLines: decodeTransitLines(transitLinesBytes) } : {}),
    ...(workLedgersBytes ? { workLedgers: decodeWorkLedgers(workLedgersBytes) } : {}),
    saleCapHistory: saleCapHistoryBytes ? decodeSaleCapHistorySection(saleCapHistoryBytes) : [],
  };
}

/** 解压并严格校验 CTVF v1 已核数据文件（检查魔数、版本、长度、CRC32 与解压上限）。 */
export function decodeVerifiedState(bytes: Uint8Array): VerifiedCityState {
  const raw = decompressGzipBounded(
    bytes,
    VERIFIED_HEADER_BYTES,
    MAX_VERIFIED_COMPRESSED_BYTES,
    MAX_VERIFIED_RAW_BYTES,
  );
  if (raw.byteLength < VERIFIED_HEADER_BYTES) {
    throw new Error(`Verified state truncated: ${String(raw.byteLength)} bytes`);
  }
  assertMagic4(raw, VERIFIED_MAGIC, 'CTVF verified state');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const verifiedVersion = view.getUint16(4, true);
  const configVersion = view.getUint16(6, true);
  const syncSeq = view.getUint32(8, true);
  const payloadByteLength = view.getUint32(12, true);
  const payloadCrc32 = view.getUint32(16, true);
  validateVerifiedHeader(verifiedVersion, configVersion);

  const expectedTotal = VERIFIED_HEADER_BYTES + payloadByteLength;
  if (raw.byteLength !== expectedTotal) {
    throw new Error(
      `Verified payload length mismatch: got ${String(raw.byteLength - VERIFIED_HEADER_BYTES)}, expected ${String(payloadByteLength)}`,
    );
  }
  const payload = raw.subarray(VERIFIED_HEADER_BYTES);
  const actualCrc = crc32(payload);
  if (actualCrc !== payloadCrc32) {
    throw new Error(
      `Verified payload CRC32 mismatch: got 0x${actualCrc.toString(16)}, expected 0x${payloadCrc32.toString(16)}`,
    );
  }

  const sections = readSections(payload);
  return {
    verifiedVersion,
    configVersion,
    syncSeq,
    zonePatches: decodeZonePatchesSection(requireSection(sections, SECTION_ZONES)),
    buildings: decodeBuildingsSection(requireSection(sections, SECTION_BUILDINGS)),
    objects: decodeFacilitiesSection(requireSection(sections, SECTION_OBJECTS)),
    roads: decodeRoadsSection(requireSection(sections, SECTION_ROADS)),
    rails: decodeRailsSection(requireSection(sections, SECTION_RAILS)),
    constructions: decodeConstructionsSection(requireSection(sections, SECTION_CONSTRUCTIONS)),
    totals: decodeTotalsSection(requireSection(sections, SECTION_TOTALS)),
    ports: decodePortsSection(requireSection(sections, SECTION_PORTS)),
    saleCaps: decodeSaleCapsSection(requireSection(sections, SECTION_SALE_CAPS)),
    ...decodeOptionalVerifiedSections(sections),
  };
}
