/**
 * 完整城市存档二进制编解码器（CTSV v6，向后兼容读取 v1 到 v5）。
 *
 * 布局：48 字节固定头 + 按段头（u8 sectionId + u32 byteLength）封装的对象与手机本地状态段，
 * 整体经 fflate 确定性 gzipSync 压缩。saveHash 对压缩后的字节流计算纯 TS SHA-256。
 *
 * 存档仅持久化对象层、建筑运行态、就业分配、服务状态、公交和地铁线、交通状态、工程的账、
 * 定下路口类型的工程、工程清掉的森林、经济进度与 24h 账本、本城本地通知信与路口覆写/已清森林集合，
 * 绝不存储派生格子层或路网图；读档时由 `loadCitySaveIntoState` / `restoreCitySimState` 重建全部派生网格与 `RoadGraph`。
 */

import type {
  BudgetByService,
  ObjectStatus,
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
  joinSafeInt64,
  readSections,
  requireSection,
  splitSafeInt64,
  writeMagic4,
  writeSection,
} from './binary-io';
import { decodeConstructionForests, encodeConstructionForests } from './codec-construction-forest';
import type { ConstructionForest } from './codec-construction-forest';
import {
  createDefaultEconomyProgress,
  decodeEconomyProgressSection,
  encodeEconomyProgressSection,
  XP_LEVEL_MILESTONE_COUNT,
} from './codec-economy';
import type { EconomyProgressSectionData } from './codec-economy';
import { decodeIntersectionWorks, encodeIntersectionWorks } from './codec-intersection-works';
import { decodeLocalMailSection, encodeLocalMailSection } from './codec-local-mail';
import type { LocalMailItem } from './codec-local-mail';
import { decodeTradeDeliveredSection, encodeTradeDeliveredSection } from './codec-trade';
import {
  cloneServiceGraceMap,
  createDefaultBudgetByService,
  createDefaultServiceGrace,
  decodeBuildingRuntimeSection,
  decodeBuildingsSection,
  decodeClearedForestSection,
  decodeConstructionsSection,
  decodeFacilitiesSection,
  decodeIntersectionsSection,
  decodeJobAssignmentsSection,
  decodePolicyTier,
  decodeRailsSection,
  decodeRoadsSection,
  decodeServiceStateSection,
  decodeZonePatchesSection,
  encodeBuildingRuntimeSection,
  encodeBuildingsSection,
  encodeClearedForestSection,
  encodeConstructionsSection,
  encodeFacilitiesSection,
  encodeIntersectionsSection,
  encodeJobAssignmentsSection,
  encodePolicyTier,
  encodeRailsSection,
  encodeRoadsSection,
  encodeServiceStateSection,
  encodeZonePatchesSection,
  encodeZoneType,
} from './codec-sections';
import type {
  BuildingRuntimeState,
  ClearedForestRun,
  JobAssignmentRow,
  PendingFacilityUpgrade,
  SavedIntersectionOverride,
  ServiceGraceMap,
  ServiceStateSectionData,
  TaxRateByClass,
} from './codec-sections';
import { decodeTrafficSection, encodeTrafficSection } from './codec-traffic';
import { decodeTransitLinesSection, encodeTransitLinesSection } from './codec-transit';
import type { TransitLinesSectionData } from './codec-transit';
import { decodeWorkLedgers, encodeWorkLedgers } from './codec-work-ledgers';
import type { VerifiedWorkLedger } from './codec-work-ledgers';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { listConstructionForests, restoreConstructionForest } from './construction-forest';
import { crc32, sha256Hex } from './crypto';
import { addIntersectionWork, listIntersectionWorks } from './intersection-works';
import type { IntersectionWork } from './intersection-works';
import { rebuildRoadGridAndGraph } from './road-graph';
import { exportVacatingBaselines, restoreVacatingBaselines } from './sim-helpers';
import {
  addRoadSegment,
  applyClearedForestRuns,
  createCitySimState,
  createDefaultBuildingRuntime,
  createDefaultTaxRateByClass,
  exportClearedForestRuns,
  isForestCleared,
  listRailSegments,
  listRoadSegments,
  rebuildZoneGrids,
  setIntersectionOverride,
  setZoneForestPaid,
  SIM_TILE_COUNT,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
  upsertRailSegment,
  upsertTransitLine,
} from './sim-state';
import type {
  CitySimState,
  PendingZoneDemolition,
  SavedVacatingBaseline,
  TaxHighDays,
} from './sim-state';
import { cloneTrafficState, createEmptyTrafficState } from './traffic-state';
import type { TrafficState } from './traffic-state';
import { cloneTradeDeliveredState, createEmptyTradeDeliveredState } from './trade-smoothing';
import type { TradeDeliveredState } from './trade-smoothing';
import { fromStoredLedger, toStoredLedger } from './work-ledger';

export type {
  BudgetByService,
  BuildingRuntimeState,
  ClearedForestRun,
  IntersectionKind,
  JobAssignmentRow,
  PendingFacilityUpgrade,
  PolicyTier,
  SavedIntersectionOverride,
  ServiceGraceEntry,
  ServiceGraceKey,
  ServiceGraceMap,
  ServiceStateSectionData,
  TaxRateByClass,
} from './codec-sections';
export type { EconomyProgressSectionData, HourlyLedgerEntry } from './codec-economy';
export type { LocalMailItem, LocalMailKind } from './codec-local-mail';
export type { TaxHighDays } from './sim-state';

/** 当前完整存档格式版本号（CTSV v7）。 */
export const SAVE_SCHEMA_VERSION = 7;

/** 解码器支持的最低存档格式版本号（兼容 CTSV v1 到 v7）。 */
export const MIN_SUPPORTED_SAVE_SCHEMA_VERSION = 1;

/** CTSV 固定二进制头部字节数。 */
export const SAVE_HEADER_BYTES = 48;

const SAVE_MAGIC = 'CTSV';
const MAX_SAVE_COMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_SAVE_RAW_BYTES = 8 * 1024 * 1024;
const MAX_SEEN_NEW_TAGS = 512;
const MAX_DEMAND_BAR_BPS = 10_000;
const MAX_PENDING_ZONE_DEMOLITIONS = 1_024;
const MAX_PENDING_DEMOLISH_BUILDINGS = 16_384;
const MAX_TOTAL_PENDING_DEMOLISH_TILES = 65_536;
const MAX_TOTAL_PENDING_DEMOLISH_BUILDINGS = 16_384;
const MAX_VACATING_BASELINES = 16_384;

const SECTION_ZONES = 1;
const SECTION_BUILDINGS = 2;
const SECTION_ROADS = 3;
const SECTION_RAILS = 4;
const SECTION_OBJECTS = 5;
const SECTION_CONSTRUCTIONS = 6;
const SECTION_LOCAL_STATE = 7;
const SECTION_INTERSECTIONS = 8;
const SECTION_CLEARED_FOREST = 9;
const SECTION_BUILDING_RUNTIME = 10;
const SECTION_JOB_ASSIGNMENTS = 11;
const SECTION_SERVICE_STATE = 12;
const SECTION_TRANSIT_LINES = 13;
const SECTION_TRAFFIC = 14;
/** 没有在建的路和铁轨时不写这一段。 */
const SECTION_WORK_LEDGERS = 15;
/** 没有工程定下路口类型时不写这一段。 */
const SECTION_INTERSECTION_WORKS = 16;
/** 没有在建工程清过森林时不写这一段。 */
const SECTION_CONSTRUCTION_FORESTS = 17;
/** CTSV v6 经济进度、经验里程碑、破产本地计时与 24h 环形账本段。 */
const SECTION_ECONOMY_PROGRESS = 18;
/** CTSV v6 仅存手机的本城本地通知信段。 */
const SECTION_LOCAL_MAIL = 19;
/** CTSV v7 地区结算 3 次平滑窗口与最新下发摘要段。 */
const SECTION_TRADE_DELIVERED = 20;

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
  /** CTSV v3 扩展：四类税率档位（读 v1/v2 时缺省按全 normal）。 */
  taxByClass?: TaxRateByClass;
  /** CTSV v3 扩展：累计运行游戏小时数（读 v1/v2 时缺省为 0）。 */
  simHourCount?: number;
  /** CTSV v3 扩展：近 3 游戏日净建造支出滑窗（分，读 v1/v2 时缺省为 [0,0,0]）。 */
  recentBuildSpend?: [number, number, number];
  /** CTSV v3 扩展：四根实时需求条 bps（0..10_000，读 v1/v2 时缺省为 [0,0,0,0]）。 */
  demandBars?: [number, number, number, number];
  /** CTSV v3 扩展：推土机 10 秒撤销期内的待落地“分区 + 楼”拆除批次。 */
  pendingZoneDemolitions?: PendingZoneDemolition[];
  /** CTSV v3 扩展：搬空中建筑的初始人口/岗位基线（防读档二次腰斩）。 */
  vacatingBaselines?: SavedVacatingBaseline[];
}

/** 完整城市存档内存结构。 */
export interface CitySaveData {
  header: CitySaveHeader;
  zonePatches: ZonePatch[];
  buildings: SyncBuilding[];
  roads: SyncRoadSegment[];
  /** 全部铁路段（含在建，在建的由工程记录认出）。 */
  rails: SyncRailSegment[];
  objects: SyncFacilityObject[];
  constructions: SyncConstruction[];
  localState: CitySaveLocalState;
  /** CTSV v2+ 路口类型覆写记录（可选，编码时缺省按空数组处理）。 */
  intersections?: SavedIntersectionOverride[];
  /** CTSV v2+ 已清除森林格升序 RLE 段（可选，编码时缺省按空数组处理）。 */
  clearedForestRuns?: ClearedForestRun[];
  /** CTSV v3 建筑扩展运行态段（可选，编码时缺省按空数组处理）。 */
  buildingRuntime?: BuildingRuntimeState[];
  /** CTSV v3 就业分配表段（可选，编码时缺省按空数组处理）。 */
  jobAssignments?: JobAssignmentRow[];
  /** CTSV v4 公共服务预算档位（可选，编码时缺省按全 normal 处理）。 */
  budgetByService?: BudgetByService;
  /** CTSV v4 八项服务与就近商场在线等待期（可选，读旧档缺省按当前等级初始化）。 */
  serviceGrace?: ServiceGraceMap;
  /** CTSV v4 设施换等级/换种类在建替换元数据（可选，编码时缺省按空数组处理）。 */
  pendingFacilityUpgrades?: PendingFacilityUpgrade[];
  /** CTSV v5 公交线和地铁线，按编号升序（可选，编码时缺省按空数组处理）。 */
  transitLines?: SyncTransitLine[];
  /** CTSV v5 正在改线的线路原来的样子，按编号升序（可选，编码时缺省按空数组处理）。 */
  transitLineOriginals?: SyncTransitLine[];
  /** CTSV v5 交通分配的发布结果和当天进度（可选，编码时缺省按零负荷处理）。 */
  traffic?: TrafficState;
  /**
   * CTSV v5 在建的路和铁轨逐格付了多少钱，按工程编号升序（可选）。
   *
   * 几条线共用一格时，事后看不出是谁付的钱，所以要存；没有记账的工程取消时按平地造价估算。
   */
  workLedgers?: VerifiedWorkLedger[];
  /**
   * CTSV v5 哪些工程定下了路口类型，按路口格升序，同一个路口的按先后排列（可选）。
   *
   * 工程本身不带路口格子和类型，读档后完工和取消都要靠这里。
   */
  intersectionWorks?: IntersectionWork[];
  /**
   * CTSV v5 在建工程各自清掉了哪些森林，按工程编号升序（可选）。
   *
   * 已清森林的集合看不出是哪个工程清的，读档后取消工程要靠这里退清林费、恢复森林。
   * 路和铁轨压到的森林不在这里，由它们的账认出。
   */
  constructionForests?: ConstructionForest[];
  /** CTSV v6 经济进度、经验里程碑、破产本地计时与 24h 环形账本（可选，读 v1–v5 自动补默认空值）。 */
  economyProgress?: EconomyProgressSectionData;
  /** CTSV v6 仅存手机的本城通知信（可选，读 v1–v5 自动补空数组）。 */
  localMails?: LocalMailItem[];
  /** CTSV v7 地区结算 3 次平滑窗口与最新下发摘要（可选，读 v1–v6 自动补空状态）。 */
  tradeDelivered?: TradeDeliveredState;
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

/** 构造一座全新空城的初始完整存档结构（CTSV v6）。 */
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
      taxByClass: createDefaultTaxRateByClass(),
      simHourCount: 0,
      recentBuildSpend: [0, 0, 0],
      demandBars: [0, 0, 0, 0],
    },
    intersections: [],
    clearedForestRuns: [],
    buildingRuntime: [],
    jobAssignments: [],
    budgetByService: createDefaultBudgetByService(),
    serviceGrace: createDefaultServiceGrace(1),
    pendingFacilityUpgrades: [],
    transitLines: [],
    transitLineOriginals: [],
    traffic: createEmptyTrafficState(),
    economyProgress: createDefaultEconomyProgress(),
    localMails: [],
    tradeDelivered: createEmptyTradeDeliveredState(),
  };
}

function encodePendingZoneDemolitions(
  writer: ByteWriter,
  items: readonly PendingZoneDemolition[],
): void {
  assertBoundedCount(items.length, MAX_PENDING_ZONE_DEMOLITIONS, 'pendingZoneDemolitions');
  writer.writeU16(items.length);
  let totalTiles = 0;
  let totalBuildings = 0;
  for (const item of items) {
    assertBoundedCount(item.zoneTiles.length, SIM_TILE_COUNT, 'pendingZoneDemolition.zoneTiles');
    totalTiles += item.zoneTiles.length;
    assertBoundedCount(
      totalTiles,
      MAX_TOTAL_PENDING_DEMOLISH_TILES,
      'pendingZoneDemolitions.totalZoneTiles',
    );
    assertBoundedCount(
      item.buildingIds.length,
      MAX_PENDING_DEMOLISH_BUILDINGS,
      'pendingZoneDemolition.buildingIds',
    );
    totalBuildings += item.buildingIds.length;
    assertBoundedCount(
      totalBuildings,
      MAX_TOTAL_PENDING_DEMOLISH_BUILDINGS,
      'pendingZoneDemolitions.totalBuildingIds',
    );
    writer.writeU32(item.batchId >>> 0);
    writer.writeSafeInt64(item.undoUntil);
    writer.writeU32(item.zoneTiles.length);
    for (const tile of item.zoneTiles) {
      if (!Number.isSafeInteger(tile) || tile < 0 || tile >= SIM_TILE_COUNT) {
        throw new Error(`Invalid pendingZoneDemolition tile: ${String(tile)}`);
      }
      writer.writeU16(tile);
    }
    writer.writeU16(item.buildingIds.length);
    for (const bId of item.buildingIds) {
      writer.writeU32(bId >>> 0);
    }
  }
}

function encodeVacatingBaselines(
  writer: ByteWriter,
  items: readonly SavedVacatingBaseline[],
): void {
  assertBoundedCount(items.length, MAX_VACATING_BASELINES, 'vacatingBaselines');
  writer.writeU16(items.length);
  for (const item of items) {
    writer.writeU32(item.buildingId >>> 0);
    writer.writeSafeInt64(item.statusSince);
    for (let i = 0; i < 4; i++) writer.writeU32((item.residentsByEdu[i] ?? 0) >>> 0);
    for (let i = 0; i < 4; i++) writer.writeU32((item.jobsByStars[i] ?? 0) >>> 0);
  }
}

function encodeDemandBars(writer: ByteWriter, bars: readonly number[]): void {
  for (let i = 0; i < 4; i++) {
    const val = bars[i] ?? 0;
    if (!Number.isSafeInteger(val) || val < 0 || val > MAX_DEMAND_BAR_BPS) {
      throw new Error(`Invalid demandBars[${String(i)}] value: ${String(val)}`);
    }
    writer.writeU16(val);
  }
}

function encodeLocalStateExtTail(writer: ByteWriter, local: CitySaveLocalState): void {
  const pendingDemolitions = local.pendingZoneDemolitions ?? [];
  const vacatingBaselines = local.vacatingBaselines ?? [];
  if (pendingDemolitions.length === 0 && vacatingBaselines.length === 0) return;
  encodePendingZoneDemolitions(writer, pendingDemolitions);
  encodeVacatingBaselines(writer, vacatingBaselines);
}

function encodeLocalStateTail(writer: ByteWriter, local: CitySaveLocalState): void {
  const taxByClass = local.taxByClass ?? createDefaultTaxRateByClass();
  writer.writeU8(encodePolicyTier(taxByClass.residential));
  writer.writeU8(encodePolicyTier(taxByClass.commercial));
  writer.writeU8(encodePolicyTier(taxByClass.industrial));
  writer.writeU8(encodePolicyTier(taxByClass.agricultural));
  writer.writeU32((local.simHourCount ?? 0) >>> 0);
  const spend = local.recentBuildSpend ?? [0, 0, 0];
  writer.writeSafeInt64(spend[0]);
  writer.writeSafeInt64(spend[1]);
  writer.writeSafeInt64(spend[2]);
  encodeDemandBars(writer, local.demandBars ?? [0, 0, 0, 0]);
  encodeLocalStateExtTail(writer, local);
}

function encodeLocalStateSection(local: CitySaveLocalState): Uint8Array {
  assertBoundedCount(local.seenNewTags.length, MAX_SEEN_NEW_TAGS, 'seenNewTags');
  const writer = new ByteWriter(112 + local.seenNewTags.length * 16);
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
  encodeLocalStateTail(writer, local);
  return writer.toUint8Array();
}

function decodePendingZoneDemolitions(reader: ByteReader): PendingZoneDemolition[] {
  const count = assertBoundedCount(
    reader.readU16(),
    MAX_PENDING_ZONE_DEMOLITIONS,
    'pendingZoneDemolitions',
  );
  const items: PendingZoneDemolition[] = [];
  let totalTiles = 0;
  let totalBuildings = 0;
  for (let i = 0; i < count; i++) {
    const batchId = reader.readU32();
    const undoUntil = reader.readSafeInt64();
    const tileCount = assertBoundedCount(
      reader.readU32(),
      SIM_TILE_COUNT,
      'pendingZoneDemolition.zoneTiles',
    );
    totalTiles += tileCount;
    assertBoundedCount(
      totalTiles,
      MAX_TOTAL_PENDING_DEMOLISH_TILES,
      'pendingZoneDemolitions.totalZoneTiles',
    );
    const zoneTiles: number[] = [];
    for (let t = 0; t < tileCount; t++) {
      zoneTiles.push(reader.readU16());
    }
    const bCount = assertBoundedCount(
      reader.readU16(),
      MAX_PENDING_DEMOLISH_BUILDINGS,
      'pendingZoneDemolition.buildingIds',
    );
    totalBuildings += bCount;
    assertBoundedCount(
      totalBuildings,
      MAX_TOTAL_PENDING_DEMOLISH_BUILDINGS,
      'pendingZoneDemolitions.totalBuildingIds',
    );
    const buildingIds: number[] = [];
    for (let b = 0; b < bCount; b++) {
      buildingIds.push(reader.readU32());
    }
    items.push({ batchId, undoUntil, zoneTiles, buildingIds });
  }
  return items;
}

function decodeVacatingBaselines(reader: ByteReader): SavedVacatingBaseline[] {
  const count = assertBoundedCount(reader.readU16(), MAX_VACATING_BASELINES, 'vacatingBaselines');
  const items: SavedVacatingBaseline[] = [];
  for (let i = 0; i < count; i++) {
    const buildingId = reader.readU32();
    const statusSince = reader.readSafeInt64();
    const residentsByEdu: [number, number, number, number] = [
      reader.readU32(),
      reader.readU32(),
      reader.readU32(),
      reader.readU32(),
    ];
    const jobsByStars: [number, number, number, number] = [
      reader.readU32(),
      reader.readU32(),
      reader.readU32(),
      reader.readU32(),
    ];
    items.push({ buildingId, statusSince, residentsByEdu, jobsByStars });
  }
  return items;
}

function decodeLocalStateTail(reader: ByteReader): {
  taxByClass: TaxRateByClass;
  simHourCount: number;
  recentBuildSpend: [number, number, number];
  demandBars: [number, number, number, number];
  pendingZoneDemolitions: PendingZoneDemolition[];
  vacatingBaselines: SavedVacatingBaseline[];
} {
  if (reader.remaining() === 0) {
    return {
      taxByClass: createDefaultTaxRateByClass(),
      simHourCount: 0,
      recentBuildSpend: [0, 0, 0],
      demandBars: [0, 0, 0, 0],
      pendingZoneDemolitions: [],
      vacatingBaselines: [],
    };
  }
  const taxByClass: TaxRateByClass = {
    residential: decodePolicyTier(reader.readU8()),
    commercial: decodePolicyTier(reader.readU8()),
    industrial: decodePolicyTier(reader.readU8()),
    agricultural: decodePolicyTier(reader.readU8()),
  };
  const simHourCount = reader.readU32();
  const recentBuildSpend: [number, number, number] = [
    reader.readSafeInt64(),
    reader.readSafeInt64(),
    reader.readSafeInt64(),
  ];
  const demandBars: [number, number, number, number] = [
    reader.readU16(),
    reader.readU16(),
    reader.readU16(),
    reader.readU16(),
  ];
  for (let i = 0; i < 4; i++) {
    const val = demandBars[i] ?? 0;
    if (val > MAX_DEMAND_BAR_BPS) {
      throw new Error(`Invalid demandBars[${String(i)}] value: ${String(val)}`);
    }
  }
  const pendingZoneDemolitions = reader.remaining() > 0 ? decodePendingZoneDemolitions(reader) : [];
  const vacatingBaselines = reader.remaining() > 0 ? decodeVacatingBaselines(reader) : [];
  return {
    taxByClass,
    simHourCount,
    recentBuildSpend,
    demandBars,
    pendingZoneDemolitions,
    vacatingBaselines,
  };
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
  const tail = decodeLocalStateTail(reader);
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
    taxByClass: tail.taxByClass,
    simHourCount: tail.simHourCount,
    recentBuildSpend: tail.recentBuildSpend,
    demandBars: tail.demandBars,
    ...(tail.pendingZoneDemolitions.length > 0
      ? { pendingZoneDemolitions: tail.pendingZoneDemolitions }
      : {}),
    ...(tail.vacatingBaselines.length > 0 ? { vacatingBaselines: tail.vacatingBaselines } : {}),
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

/** 写入只在有在建工程时才有的各段。 */
function writeWorkSections(
  writer: ByteWriter,
  { workLedgers = [], intersectionWorks = [], constructionForests = [] }: CitySaveData,
): void {
  if (workLedgers.length > 0) {
    writeSection(writer, SECTION_WORK_LEDGERS, encodeWorkLedgers(workLedgers));
  }
  if (intersectionWorks.length > 0) {
    writeSection(writer, SECTION_INTERSECTION_WORKS, encodeIntersectionWorks(intersectionWorks));
  }
  if (constructionForests.length > 0) {
    writeSection(
      writer,
      SECTION_CONSTRUCTION_FORESTS,
      encodeConstructionForests(constructionForests),
    );
  }
}

/** 写入 CTSV v5 才有的各段。 */
function writeVersion5Sections(writer: ByteWriter, save: CitySaveData): void {
  writeSection(
    writer,
    SECTION_TRANSIT_LINES,
    encodeTransitLinesSection({
      lines: save.transitLines ?? [],
      originals: save.transitLineOriginals ?? [],
    }),
  );
  writeSection(
    writer,
    SECTION_TRAFFIC,
    encodeTrafficSection(save.traffic ?? createEmptyTrafficState()),
  );
  writeWorkSections(writer, save);
}

/** 写入 CTSV v6 与 v7 新增各段。 */
function writeVersion6And7Sections(writer: ByteWriter, save: CitySaveData): void {
  writeSection(
    writer,
    SECTION_ECONOMY_PROGRESS,
    encodeEconomyProgressSection(save.economyProgress ?? createDefaultEconomyProgress()),
  );
  writeSection(writer, SECTION_LOCAL_MAIL, encodeLocalMailSection(save.localMails ?? []));
  writeSection(
    writer,
    SECTION_TRADE_DELIVERED,
    encodeTradeDeliveredSection(save.tradeDelivered ?? createEmptyTradeDeliveredState()),
  );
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
  writeSection(
    writer,
    SECTION_BUILDING_RUNTIME,
    encodeBuildingRuntimeSection(save.buildingRuntime ?? []),
  );
  writeSection(
    writer,
    SECTION_JOB_ASSIGNMENTS,
    encodeJobAssignmentsSection(save.jobAssignments ?? []),
  );
  writeSection(
    writer,
    SECTION_SERVICE_STATE,
    encodeServiceStateSection({
      budgetByService: save.budgetByService ?? createDefaultBudgetByService(),
      serviceGrace: save.serviceGrace ?? createDefaultServiceGrace(1),
      pendingFacilityUpgrades: save.pendingFacilityUpgrades ?? [],
    }),
  );
  writeVersion5Sections(writer, save);
  writeVersion6And7Sections(writer, save);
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

/** 将完整城市存档编码为当前版本的 CTSV gzip 字节流并计算确定性 saveHash。 */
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

function readVersionedSection(
  sections: Map<number, Uint8Array>,
  sectionId: number,
  schemaVersion: number,
  minVersion: number,
): Uint8Array | undefined {
  return schemaVersion >= minVersion
    ? requireSection(sections, sectionId)
    : sections.get(sectionId);
}

function decodeV6AndV7Sections(
  sections: Map<number, Uint8Array>,
  schemaVersion: number,
): {
  economyProgress: EconomyProgressSectionData;
  localMails: LocalMailItem[];
  tradeDelivered: TradeDeliveredState;
} {
  const economyBytes = readVersionedSection(sections, SECTION_ECONOMY_PROGRESS, schemaVersion, 6);
  const localMailBytes = readVersionedSection(sections, SECTION_LOCAL_MAIL, schemaVersion, 6);
  const tradeBytes = readVersionedSection(sections, SECTION_TRADE_DELIVERED, schemaVersion, 7);
  return {
    economyProgress: economyBytes
      ? decodeEconomyProgressSection(economyBytes)
      : createDefaultEconomyProgress(),
    localMails: localMailBytes ? decodeLocalMailSection(localMailBytes) : [],
    tradeDelivered: tradeBytes
      ? decodeTradeDeliveredSection(tradeBytes)
      : createEmptyTradeDeliveredState(),
  };
}

function decodeOptionalVersionedSections(
  sections: Map<number, Uint8Array>,
  schemaVersion: number,
): {
  intersections: SavedIntersectionOverride[];
  clearedForestRuns: ClearedForestRun[];
  buildingRuntime: BuildingRuntimeState[];
  jobAssignments: JobAssignmentRow[];
  serviceState?: ServiceStateSectionData;
  transit: TransitLinesSectionData;
  traffic: TrafficState;
  economyProgress: EconomyProgressSectionData;
  localMails: LocalMailItem[];
  tradeDelivered: TradeDeliveredState;
} {
  const interBytes = readVersionedSection(sections, SECTION_INTERSECTIONS, schemaVersion, 2);
  const forestBytes = readVersionedSection(sections, SECTION_CLEARED_FOREST, schemaVersion, 2);
  const runtimeBytes = readVersionedSection(sections, SECTION_BUILDING_RUNTIME, schemaVersion, 3);
  const jobsBytes = readVersionedSection(sections, SECTION_JOB_ASSIGNMENTS, schemaVersion, 3);
  const serviceBytes = readVersionedSection(sections, SECTION_SERVICE_STATE, schemaVersion, 4);
  const transitBytes = readVersionedSection(sections, SECTION_TRANSIT_LINES, schemaVersion, 5);
  const trafficBytes = readVersionedSection(sections, SECTION_TRAFFIC, schemaVersion, 5);
  return {
    intersections: interBytes ? decodeIntersectionsSection(interBytes) : [],
    clearedForestRuns: forestBytes ? decodeClearedForestSection(forestBytes) : [],
    buildingRuntime: runtimeBytes ? decodeBuildingRuntimeSection(runtimeBytes) : [],
    jobAssignments: jobsBytes ? decodeJobAssignmentsSection(jobsBytes) : [],
    ...(serviceBytes ? { serviceState: decodeServiceStateSection(serviceBytes) } : {}),
    transit: transitBytes ? decodeTransitLinesSection(transitBytes) : { lines: [], originals: [] },
    traffic: trafficBytes ? decodeTrafficSection(trafficBytes) : createEmptyTrafficState(),
    ...decodeV6AndV7Sections(sections, schemaVersion),
  };
}

/** 解码只在有在建工程时才写的各段。 */
function decodeWorkSections(
  sections: Map<number, Uint8Array>,
): Pick<CitySaveData, 'workLedgers' | 'intersectionWorks' | 'constructionForests'> {
  const ledgerBytes = sections.get(SECTION_WORK_LEDGERS);
  const intersectionBytes = sections.get(SECTION_INTERSECTION_WORKS);
  const forestBytes = sections.get(SECTION_CONSTRUCTION_FORESTS);
  return {
    ...(ledgerBytes ? { workLedgers: decodeWorkLedgers(ledgerBytes) } : {}),
    ...(intersectionBytes ? { intersectionWorks: decodeIntersectionWorks(intersectionBytes) } : {}),
    ...(forestBytes ? { constructionForests: decodeConstructionForests(forestBytes) } : {}),
  };
}

/** 解压并校验 CTSV v1 到 v6 完整存档，对魔数、版本、长度、CRC32 与解压上限做严格检查。 */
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
  const versioned = decodeOptionalVersionedSections(sections, header.schemaVersion);
  return {
    header,
    zonePatches: decodeZonePatchesSection(requireSection(sections, SECTION_ZONES)),
    buildings: decodeBuildingsSection(requireSection(sections, SECTION_BUILDINGS)),
    roads: decodeRoadsSection(requireSection(sections, SECTION_ROADS)),
    rails: decodeRailsSection(requireSection(sections, SECTION_RAILS)),
    objects: decodeFacilitiesSection(requireSection(sections, SECTION_OBJECTS)),
    constructions: decodeConstructionsSection(requireSection(sections, SECTION_CONSTRUCTIONS)),
    localState: decodeLocalStateSection(requireSection(sections, SECTION_LOCAL_STATE)),
    intersections: versioned.intersections,
    clearedForestRuns: versioned.clearedForestRuns,
    buildingRuntime: versioned.buildingRuntime,
    jobAssignments: versioned.jobAssignments,
    budgetByService: versioned.serviceState?.budgetByService ?? createDefaultBudgetByService(),
    ...(versioned.serviceState ? { serviceGrace: versioned.serviceState.serviceGrace } : {}),
    pendingFacilityUpgrades: versioned.serviceState?.pendingFacilityUpgrades ?? [],
    transitLines: versioned.transit.lines,
    transitLineOriginals: versioned.transit.originals,
    traffic: versioned.traffic,
    economyProgress: versioned.economyProgress,
    localMails: versioned.localMails,
    tradeDelivered: versioned.tradeDelivered,
    ...decodeWorkSections(sections),
  };
}

function sortById<T extends { readonly id: number }>(items: Iterable<T>): T[] {
  return Array.from(items).sort((a, b) => a.id - b.id);
}

function cloneTransitLine(line: SyncTransitLine): SyncTransitLine {
  return { ...line, stops: [...line.stops], path: [...line.path] };
}

function exportSortedBuildingRuntime(state: CitySimState): BuildingRuntimeState[] {
  return Array.from(state.buildingRuntime.values())
    .sort((a, b) => a.buildingId - b.buildingId)
    .map((item) => ({
      ...item,
      incomeDayRing: [...item.incomeDayRing],
    }));
}

function exportSortedJobAssignments(state: CitySimState): JobAssignmentRow[] {
  return state.jobAssignments
    .map((row) => ({ ...row }))
    .sort(
      (a, b) => a.residentialId - b.residentialId || a.employerId - b.employerId || a.edu - b.edu,
    );
}

function exportSortedPendingZoneDemolitions(state: CitySimState): PendingZoneDemolition[] {
  return Array.from(state.pendingZoneDemolitions.values())
    .sort((a, b) => a.batchId - b.batchId)
    .map((item) => ({
      batchId: item.batchId,
      undoUntil: item.undoUntil,
      zoneTiles: [...item.zoneTiles].sort((a, b) => a - b),
      buildingIds: [...item.buildingIds].sort((a, b) => a - b),
    }));
}

function exportSortedPendingFacilityUpgrades(state: CitySimState): PendingFacilityUpgrade[] {
  return Array.from(state.pendingFacilityUpgrades.values())
    .sort((a, b) => a.constructionId - b.constructionId)
    .map((item) => ({ ...item }));
}

function exportSortedIntersections(state: CitySimState): SavedIntersectionOverride[] {
  return Array.from(state.intersectionOverrides, ([tileIndex, kind]) => ({ tileIndex, kind })).sort(
    (a, b) => a.tileIndex - b.tileIndex,
  );
}

function exportSortedWorkLedgers(state: CitySimState): VerifiedWorkLedger[] {
  return Array.from(state.workLedgers, ([id, ledger]) => toStoredLedger(id, ledger)).sort(
    (a, b) => a.constructionId - b.constructionId,
  );
}

/** 导出在建工程附带的记录；没有的不留字段。 */
function exportWorkRecords(
  state: CitySimState,
): Pick<CitySaveData, 'workLedgers' | 'intersectionWorks' | 'constructionForests'> {
  const workLedgers = exportSortedWorkLedgers(state);
  const intersectionWorks = listIntersectionWorks(state.intersectionWorks);
  const constructionForests = listConstructionForests(state);
  return {
    ...(workLedgers.length > 0 ? { workLedgers } : {}),
    ...(intersectionWorks.length > 0 ? { intersectionWorks } : {}),
    ...(constructionForests.length > 0 ? { constructionForests } : {}),
  };
}

function exportEconomyProgress(state: CitySimState): EconomyProgressSectionData {
  return {
    xp: state.xp,
    xpTotal: state.xpTotal,
    xpLevelAt: Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, i) => state.xpLevelAt[i] ?? 0),
    bankruptSince: state.bankruptSince,
    bankruptDeadline: state.bankruptDeadline,
    bankruptOnlineLeftSec: state.bankruptOnlineLeftSec,
    recentHourlyLedger: state.recentHourlyLedger.map((entry) => ({ ...entry })),
  };
}

/**
 * 将内存模拟状态导出为 CTSV v6 存档对象（仅含对象层、运行态、就业分配、服务状态、线路、交通状态、
 * 工程的账、定下路口类型的工程、工程清掉的森林、经济进度与 24h 账本、本城通知信、路口覆写与已清森林 RLE，
 * 不含派生网格与路网图）。
 */
export function exportCitySave(state: CitySimState): CitySaveData {
  const pendingZoneDemolitions = exportSortedPendingZoneDemolitions(state);
  const vacatingBaselines = exportVacatingBaselines(state);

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
    rails: listRailSegments(state).map((r) => ({ ...r, tiles: [...r.tiles] })),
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
      taxByClass: { ...state.taxByClass },
      simHourCount: state.simHourCount,
      recentBuildSpend: [...state.recentBuildSpend],
      demandBars: [...state.demandBars],
      ...(pendingZoneDemolitions.length > 0 ? { pendingZoneDemolitions } : {}),
      ...(vacatingBaselines.length > 0 ? { vacatingBaselines } : {}),
    },
    intersections: exportSortedIntersections(state),
    clearedForestRuns: exportClearedForestRuns(state.clearedForestBits),
    buildingRuntime: exportSortedBuildingRuntime(state),
    jobAssignments: exportSortedJobAssignments(state),
    budgetByService: { ...state.budgetByService },
    serviceGrace: cloneServiceGraceMap(state.serviceGrace),
    pendingFacilityUpgrades: exportSortedPendingFacilityUpgrades(state),
    transitLines: sortById(state.transitLines.values()).map(cloneTransitLine),
    transitLineOriginals: sortById(state.transitLineOriginals.values()).map(cloneTransitLine),
    traffic: cloneTrafficState(state.traffic),
    economyProgress: exportEconomyProgress(state),
    localMails: state.localMails.map((mail) => ({ ...mail })),
    tradeDelivered: cloneTradeDeliveredState(state.tradeDelivered),
    ...exportWorkRecords(state),
  };
}

/** `exportCitySave` 的语义别名：捕获当前城市模拟状态为 CTSV v6 存档快照。 */
export const snapshotCitySimState = exportCitySave;

function deriveLinearStatusMap(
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
  const taxByClass = local.taxByClass ?? createDefaultTaxRateByClass();
  state.taxByClass.residential = taxByClass.residential;
  state.taxByClass.commercial = taxByClass.commercial;
  state.taxByClass.industrial = taxByClass.industrial;
  state.taxByClass.agricultural = taxByClass.agricultural;
  state.simHourCount = local.simHourCount ?? 0;
  const spend = local.recentBuildSpend ?? [0, 0, 0];
  state.recentBuildSpend = [spend[0], spend[1], spend[2]];
  const bars = local.demandBars ?? [0, 0, 0, 0];
  state.demandBars = [bars[0], bars[1], bars[2], bars[3]];
  for (const tag of local.seenNewTags) {
    state.seenNewTags.add(tag);
  }
  state.zonePatches = save.zonePatches.map((patch) => ({ ...patch }));
  rebuildZoneGrids(state);
  for (const pending of local.pendingZoneDemolitions ?? []) {
    state.pendingZoneDemolitions.set(pending.batchId, {
      batchId: pending.batchId,
      undoUntil: pending.undoUntil,
      zoneTiles: [...pending.zoneTiles],
      buildingIds: [...pending.buildingIds],
    });
  }
}

const BRUSH_ZONE_CODE_SET = new Set<number>([
  encodeZoneType('residential'),
  encodeZoneType('commercial'),
  encodeZoneType('industrial'),
  encodeZoneType('agricultural'),
]);

function restorePaidZoneForestBits(state: CitySimState): void {
  state.paidZoneForestBits.fill(0);
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (BRUSH_ZONE_CODE_SET.has(state.zoneGrid[tile] ?? 0) && !isForestCleared(state, tile)) {
      setZoneForestPaid(state, tile, true);
    }
  }
}

function loadSaveRuntimeAndJobs(state: CitySimState, save: CitySaveData): void {
  for (const runtime of save.buildingRuntime ?? []) {
    if (!state.buildings.has(runtime.buildingId)) continue;
    state.buildingRuntime.set(runtime.buildingId, {
      ...runtime,
      incomeDayRing: [...runtime.incomeDayRing],
    });
  }
  for (const building of state.buildings.values()) {
    if (!state.buildingRuntime.has(building.id)) {
      state.buildingRuntime.set(building.id, createDefaultBuildingRuntime(building, state.simTime));
    }
  }
  state.jobAssignments = (save.jobAssignments ?? [])
    .filter((row) => state.buildings.has(row.residentialId) && state.buildings.has(row.employerId))
    .map((row) => ({ ...row }));
}

/** 载入工程，以及账、路口和清掉的森林的记录；工程已经不在的记录略去。 */
function loadSaveConstructions(state: CitySimState, save: CitySaveData): void {
  for (const construction of save.constructions) {
    upsertConstruction(state, construction);
  }
  const isKept = ({ constructionId }: { readonly constructionId: number }): boolean =>
    state.constructions.has(constructionId);
  for (const ledger of (save.workLedgers ?? []).filter(isKept)) {
    state.workLedgers.set(ledger.constructionId, fromStoredLedger(ledger));
  }
  for (const work of (save.intersectionWorks ?? []).filter(isKept)) {
    addIntersectionWork(state.intersectionWorks, { ...work });
  }
  for (const forest of (save.constructionForests ?? []).filter(isKept)) {
    restoreConstructionForest(state, forest);
  }
}

function loadSaveObjects(state: CitySimState, save: CitySaveData): void {
  const linearStatusMap = deriveLinearStatusMap(save.constructions);
  for (const road of save.roads) {
    addRoadSegment(state, {
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: road.tiles,
      length: road.length,
      status: linearStatusMap.get(road.id) ?? 'active',
    });
  }
  for (const rail of save.rails) {
    upsertRailSegment(state, rail, linearStatusMap.get(rail.id) === 'constructing');
  }
  for (const building of save.buildings) {
    upsertBuilding(state, building);
  }
  for (const facility of save.objects) {
    upsertFacility(state, facility);
  }
}

function loadSaveTransitAndTraffic(state: CitySimState, save: CitySaveData): void {
  for (const line of save.transitLines ?? []) {
    upsertTransitLine(state, line);
  }
  for (const original of save.transitLineOriginals ?? []) {
    state.transitLineOriginals.set(original.id, cloneTransitLine(original));
  }
  if (save.traffic) state.traffic = cloneTrafficState(save.traffic);
}

function loadSaveServiceState(
  state: CitySimState,
  save: CitySaveData,
  config: BalanceConfig,
): void {
  const budget = save.budgetByService ?? createDefaultBudgetByService();
  state.budgetByService.police = budget.police;
  state.budgetByService.fire = budget.fire;
  state.budgetByService.hospital = budget.hospital;
  state.budgetByService.school = budget.school;

  const grace = save.serviceGrace
    ? cloneServiceGraceMap(save.serviceGrace)
    : createDefaultServiceGrace(state.level, config);
  Object.assign(state.serviceGrace, grace);

  state.pendingFacilityUpgrades.clear();
  for (const item of save.pendingFacilityUpgrades ?? []) {
    if (state.constructions.has(item.constructionId) && state.facilities.has(item.facilityId)) {
      state.pendingFacilityUpgrades.set(item.constructionId, { ...item });
    }
  }
}

function loadSaveEconomyAndLocalMail(state: CitySimState, save: CitySaveData): void {
  const econ = save.economyProgress ?? createDefaultEconomyProgress();
  state.xp = econ.xp;
  state.xpTotal = econ.xpTotal;
  state.xpLevelAt = Array.from(
    { length: XP_LEVEL_MILESTONE_COUNT },
    (_, i) => econ.xpLevelAt[i] ?? 0,
  );
  state.bankruptSince = econ.bankruptSince;
  state.bankruptDeadline = econ.bankruptDeadline;
  state.bankruptOnlineLeftSec = econ.bankruptOnlineLeftSec;
  state.recentHourlyLedger = econ.recentHourlyLedger.map((entry) => ({ ...entry }));
  state.localMails = (save.localMails ?? []).map((mail) => ({ ...mail }));
  state.tradeDelivered = save.tradeDelivered
    ? cloneTradeDeliveredState(save.tradeDelivered)
    : createEmptyTradeDeliveredState();
}

/**
 * 将完整存档载入定长列式 `CitySimState`，自动恢复已清森林位图、服务状态、线路、交通状态、工程的账、
 * 定下路口类型的工程、工程清掉的森林、经济进度与 24h 账本、本城通知信、路口覆写并全量重建派生网格层与路网图。
 */
export function loadCitySaveIntoState(
  save: CitySaveData,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  cityLevel = 1,
): CitySimState {
  const state = createCitySimState({
    configVersion: save.header.configVersion,
    saveSeq: save.header.saveSeq,
    simTime: save.header.simTime,
    money: save.header.money,
    level: Math.max(1, cityLevel),
    creditsApplied: save.header.creditsApplied,
    flags: save.header.flags,
    nextObjectId: save.localState.nextObjectId,
  });

  loadSaveLocalState(state, save);
  loadSaveEconomyAndLocalMail(state, save);
  loadSaveConstructions(state, save);
  loadSaveObjects(state, save);
  loadSaveTransitAndTraffic(state, save);
  loadSaveRuntimeAndJobs(state, save);
  loadSaveServiceState(state, save, config);
  restoreVacatingBaselines(state, save.localState.vacatingBaselines ?? []);

  const runs = save.clearedForestRuns ?? [];
  if (save.header.schemaVersion === 1 && runs.length === 0) {
    state.clearedForestTiles = save.localState.clearedForestTiles;
  } else {
    applyClearedForestRuns(state, runs);
  }
  restorePaidZoneForestBits(state);
  for (const item of save.intersections ?? []) {
    setIntersectionOverride(state, item.tileIndex, item.kind);
  }

  rebuildRoadGridAndGraph(state, config);
  if (state.nextObjectId < save.localState.nextObjectId) {
    state.nextObjectId = save.localState.nextObjectId;
  }
  return state;
}

/** `loadCitySaveIntoState` 的语义别名：从 CTSV v1 到 v6 存档还原城市模拟状态并重建派生网格与路网图。 */
export const restoreCitySimState = loadCitySaveIntoState;
