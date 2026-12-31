/**
 * CTSV（完整存档）与 CTVF（已核数据）共用的二进制段编解码器。
 *
 * 统一枚举整数编码与各对象段布局，避免两份编解码器间产生重复代码或格式漂移。
 */

import type {
  BorderPortKind,
  BudgetByService,
  BuildingType,
  ConstructionKind,
  DensityTier,
  FacilityKind,
  ObjectStatus,
  PolicyTier,
  RoadGrade,
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  ZonePatch,
  ZoneType,
} from '@city-link/protocol';
import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_BUILDING_FOOTPRINT_DIM = 16;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_ZONE_PATCHES = MAP_TILE_COUNT;
const MAX_BUILDINGS = 65_536;
const MAX_ROADS = 16_384;
const MAX_TOTAL_ROAD_TILES = 262_144;
const MAX_RAILS = 65_536;
const MAX_FACILITIES = 16_384;
const MAX_CONSTRUCTIONS = 16_384;
const MAX_INTERSECTIONS = 16_384;
const MAX_CLEARED_FOREST_RUNS = MAP_TILE_COUNT;
const MAX_CLEARED_FOREST_RUN_LEN = 65_535;
const MAX_TILES_PER_SEGMENT = 4_096;
const MAX_BUILDING_RUNTIMES = 65_536;
const MAX_JOB_ASSIGNMENTS = 262_144;
const MAX_PENDING_FACILITY_UPGRADES = 1_024;
const MAX_SUBTYPE_LENGTH = 64;
const MAX_UINT16 = 0xffff;
const MIN_INT16 = -32_768;
const MAX_INT16 = 32_767;
const MAX_BPS = 10_000;

export type { BudgetByService, PolicyTier, TaxRateByClass } from '@city-link/protocol';

/** 八项新解锁服务与就近商场的在线等待期固定序列化顺序（CTSV v4 段 12）。 */
export const SERVICE_GRACE_KEYS = [
  'nearbyMall',
  'elementary',
  'police',
  'waste',
  'middle',
  'fire',
  'hospital',
  'gas',
] as const;

/** 单项服务在线等待期键名。 */
export type ServiceGraceKey = (typeof SERVICE_GRACE_KEYS)[number];

/** 八项服务与就近商场的解锁城市等级。 */
export const SERVICE_GRACE_UNLOCK_LEVEL: Readonly<Record<ServiceGraceKey, number>> = {
  nearbyMall: 1,
  elementary: 2,
  police: 2,
  waste: 2,
  middle: 3,
  fire: 3,
  hospital: 4,
  gas: 4,
};

/** 单项服务的在线等待期与计满进度（CTSV v4 段 12，每项定长 4 字节）。 */
export interface ServiceGraceEntry {
  unlocked: boolean;
  remainingOnlineHours: number;
  rampHours: number;
}

/** 八项服务与就近商场的在线等待期状态映射。 */
export type ServiceGraceMap = Record<ServiceGraceKey, ServiceGraceEntry>;

/** 设施换等级 / 换种类在建期间的替换元数据（CTSV v4 段 12）。 */
export interface PendingFacilityUpgrade {
  constructionId: number;
  facilityId: number;
  fromSubtype: string;
  fromLevel: number;
  fromAnchorX: number;
  fromAnchorY: number;
  fromWidth: number;
  fromDepth: number;
  toSubtype: string;
  toLevel: number;
  toAnchorX: number;
  toAnchorY: number;
  toWidth: number;
  toDepth: number;
}

/** CTSV v4 段 12（`SECTION_SERVICE_STATE`）完整内存结构。 */
export interface ServiceStateSectionData {
  budgetByService: BudgetByService;
  serviceGrace: ServiceGraceMap;
  pendingFacilityUpgrades: PendingFacilityUpgrade[];
}

/** 持久化在 CTSV v3 的单栋建筑扩展运行态（段 10，每条定长 30 字节）。 */
export interface BuildingRuntimeState {
  buildingId: number;
  /** 开门朝向（0=N, 1=E, 2=S, 3=W）。 */
  doorDir: number;
  /** 经 3 日平滑后的外观星级（1..4）。 */
  visualStars: number;
  /** 连续低表现游戏日数（低 4 位 0..15 记低计税星 < 0.5★ 天数，高 4 位 0..15 记商场低售出 < 20% 天数）。 */
  lowPerfDays: number;
  /** 运行态位标志（u8）。 */
  flags: number;
  /** 上次密度变化的模拟时刻（u32 秒）。 */
  densitySince: number;
  /** 上次星级变化的模拟时刻（u32 秒）。 */
  starsSince: number;
  /** 上次外观星级变化的模拟时刻（u32 秒）。 */
  visualStarSince: number;
  /** 近 3 游戏日加权收入星级 × 1000（3 × u16）。 */
  incomeDayRing: [number, number, number];
  /** 住宅满意度分（i16，通常 0..1000）。 */
  satisfaction: number;
  /** 占地环境均值分（i16）。 */
  envAvg: number;
}

/** 持久化在 CTSV v3 的单条就业分配记录（段 11，每条定长 16 字节）。 */
export interface JobAssignmentRow {
  residentialId: number;
  employerId: number;
  /** 学历档位（0=无, 1=小学, 2=中学, 3=大学）。 */
  edu: number;
  /** 该组在岗人数（u16）。 */
  count: number;
  /** 公交地铁出行比例（万分比 bps，0..10_000）。 */
  transitRatioBps: number;
  /** 单程通勤游戏分钟数（u16）。 */
  commuteMinutes: number;
}

/** 路口通行控制类型。 */
export type IntersectionKind = 'signal' | 'roundabout';

/** 持久化在 CTSV v2 的单个路口覆写记录。 */
export interface SavedIntersectionOverride {
  tileIndex: number;
  kind: IntersectionKind;
}

/** 持久化在 CTSV v2 的已清除森林格升序游程编码段（每段长度 1..65535）。 */
export interface ClearedForestRun {
  start: number;
  count: number;
}

const ZONE_TYPES: readonly ZoneType[] = [
  'none',
  'residential',
  'commercial',
  'industrial',
  'agricultural',
  'waste',
  'park',
];

const DENSITY_TIERS: readonly DensityTier[] = ['low', 'medium', 'high'];

const BUILDING_TYPES: readonly BuildingType[] = [
  'residential',
  'commercial',
  'industrial',
  'agricultural',
];

const OBJECT_STATUSES: readonly ObjectStatus[] = [
  'constructing',
  'active',
  'upgrading',
  'rebuilding',
  'vacating',
  'demolishing',
];

const ROAD_GRADES: readonly RoadGrade[] = ['two_lane', 'four_lane', 'highway'];

const FACILITY_KINDS: readonly FacilityKind[] = [
  'public_service',
  'utility_plant',
  'waste_site',
  'park',
  'metro_station',
  'transport_facility',
  'reward_building',
];

const CONSTRUCTION_KINDS: readonly ConstructionKind[] = ['build', 'upgrade', 'demolish'];

const BORDER_PORT_KINDS: readonly BorderPortKind[] = ['highway', 'rail'];

const INTERSECTION_KINDS: readonly IntersectionKind[] = ['signal', 'roundabout'];

const POLICY_TIERS: readonly PolicyTier[] = ['low', 'normal', 'high'];

function enumToCode<T extends string>(table: readonly T[], value: T, label: string): number {
  const idx = table.indexOf(value);
  if (idx < 0) {
    throw new Error(`Unknown ${label} value: ${value}`);
  }
  return idx;
}

function codeToEnum<T extends string>(table: readonly T[], code: number, label: string): T {
  const value = table[code];
  if (value === undefined) {
    throw new Error(`Invalid ${label} code: ${String(code)}`);
  }
  return value;
}

export function encodeZoneType(zone: ZoneType): number {
  return enumToCode(ZONE_TYPES, zone, 'ZoneType');
}

export function decodeZoneType(code: number): ZoneType {
  return codeToEnum(ZONE_TYPES, code, 'ZoneType');
}

export function encodeDensityTier(density: DensityTier): number {
  return enumToCode(DENSITY_TIERS, density, 'DensityTier');
}

export function decodeDensityTier(code: number): DensityTier {
  return codeToEnum(DENSITY_TIERS, code, 'DensityTier');
}

export function encodeBorderPortKind(kind: BorderPortKind): number {
  return enumToCode(BORDER_PORT_KINDS, kind, 'BorderPortKind');
}

export function decodeBorderPortKind(code: number): BorderPortKind {
  return codeToEnum(BORDER_PORT_KINDS, code, 'BorderPortKind');
}

export function encodeRoadGrade(grade: RoadGrade): number {
  return enumToCode(ROAD_GRADES, grade, 'RoadGrade');
}

export function decodeRoadGrade(code: number): RoadGrade {
  return codeToEnum(ROAD_GRADES, code, 'RoadGrade');
}

export function encodeObjectStatus(status: ObjectStatus): number {
  return enumToCode(OBJECT_STATUSES, status, 'ObjectStatus');
}

export function decodeObjectStatus(code: number): ObjectStatus {
  return codeToEnum(OBJECT_STATUSES, code, 'ObjectStatus');
}

export function encodeIntersectionKind(kind: IntersectionKind): number {
  return enumToCode(INTERSECTION_KINDS, kind, 'IntersectionKind');
}

export function decodeIntersectionKind(code: number): IntersectionKind {
  return codeToEnum(INTERSECTION_KINDS, code, 'IntersectionKind');
}

export function encodePolicyTier(tier: PolicyTier): number {
  return enumToCode(POLICY_TIERS, tier, 'PolicyTier');
}

export function decodePolicyTier(code: number): PolicyTier {
  return codeToEnum(POLICY_TIERS, code, 'PolicyTier');
}

export function encodeBuildingType(type: BuildingType): number {
  return enumToCode(BUILDING_TYPES, type, 'BuildingType');
}

export function decodeBuildingType(code: number): BuildingType {
  return codeToEnum(BUILDING_TYPES, code, 'BuildingType');
}

export function encodeFacilityKind(kind: FacilityKind): number {
  return enumToCode(FACILITY_KINDS, kind, 'FacilityKind');
}

export function decodeFacilityKind(code: number): FacilityKind {
  return codeToEnum(FACILITY_KINDS, code, 'FacilityKind');
}

function assertSectionExhausted(reader: ByteReader, label: string): void {
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in ${label} section: ${String(reader.remaining())} unread`);
  }
}

function assertZonePatchBounds(start: number, runCount: number): void {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(runCount) ||
    start < 0 ||
    runCount < 1 ||
    start + runCount > MAP_TILE_COUNT
  ) {
    throw new Error(
      `ZonePatch out of 256x256 bounds: start=${String(start)}, count=${String(runCount)}`,
    );
  }
}

function assertFootprintInBounds(
  id: number,
  label: string,
  dims: { anchorX: number; anchorY: number; width: number; depth: number; maxDim: number },
): void {
  const { anchorX, anchorY, width, depth, maxDim } = dims;
  if (
    width < 1 ||
    depth < 1 ||
    width > maxDim ||
    depth > maxDim ||
    anchorX < 0 ||
    anchorY < 0 ||
    anchorX + width > MAP_GRID_SIZE ||
    anchorY + depth > MAP_GRID_SIZE
  ) {
    throw new Error(`${label} #${String(id)} footprint exceeds bounds`);
  }
}

function assertBuildingInvariants(
  b: Pick<SyncBuilding, 'id' | 'anchorX' | 'anchorY' | 'width' | 'depth' | 'stars'>,
): void {
  assertFootprintInBounds(b.id, 'Building', {
    anchorX: b.anchorX,
    anchorY: b.anchorY,
    width: b.width,
    depth: b.depth,
    maxDim: MAX_BUILDING_FOOTPRINT_DIM,
  });
  if (b.stars < 1 || b.stars > 4) {
    throw new Error(`Building #${String(b.id)} invalid stars: ${String(b.stars)}`);
  }
}

function assertFacilityInvariants(
  obj: Pick<
    SyncFacilityObject,
    'id' | 'anchorX' | 'anchorY' | 'width' | 'depth' | 'startedAt' | 'finishAt'
  >,
): void {
  assertFootprintInBounds(obj.id, 'Facility', {
    anchorX: obj.anchorX,
    anchorY: obj.anchorY,
    width: obj.width,
    depth: obj.depth,
    maxDim: MAX_FACILITY_FOOTPRINT_DIM,
  });
  if (obj.finishAt < obj.startedAt) {
    throw new Error(`Facility #${String(obj.id)} finishAt precedes startedAt`);
  }
}

function assertConstructionInvariants(
  c: Pick<SyncConstruction, 'id' | 'startedAt' | 'finishAt'>,
): void {
  if (c.finishAt < c.startedAt) {
    throw new Error(`Construction #${String(c.id)} finishAt precedes startedAt`);
  }
}

/** 编码 RLE 分区段数组。 */
export function encodeZonePatchesSection(patches: readonly ZonePatch[]): Uint8Array {
  assertBoundedCount(patches.length, MAX_ZONE_PATCHES, 'zonePatches');
  const writer = new ByteWriter(4 + patches.length * 6);
  writer.writeU32(patches.length);
  for (const patch of patches) {
    assertZonePatchBounds(patch.start, patch.count);
    writer.writeU16(patch.start);
    writer.writeU32(patch.count);
    writer.writeU8(encodeZoneType(patch.zone));
    writer.writeU8(encodeDensityTier(patch.densityCap));
  }
  return writer.toUint8Array();
}

/** 解码 RLE 分区段数组并校验网格边界。 */
export function decodeZonePatchesSection(bytes: Uint8Array): ZonePatch[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_ZONE_PATCHES, 'zonePatches');
  const result: ZonePatch[] = [];
  for (let i = 0; i < count; i++) {
    const start = reader.readU16();
    const runCount = reader.readU32();
    const zone = decodeZoneType(reader.readU8());
    const densityCap = decodeDensityTier(reader.readU8());
    assertZonePatchBounds(start, runCount);
    result.push({ start, count: runCount, zone, densityCap });
  }
  assertSectionExhausted(reader, 'zonePatches');
  return result;
}

function writeTuple4U32(
  writer: ByteWriter,
  tuple: readonly [number, number, number, number],
): void {
  writer.writeU32(tuple[0]);
  writer.writeU32(tuple[1]);
  writer.writeU32(tuple[2]);
  writer.writeU32(tuple[3]);
}

function readTuple4U32(reader: ByteReader): [number, number, number, number] {
  return [reader.readU32(), reader.readU32(), reader.readU32(), reader.readU32()];
}

function writeBuilding(writer: ByteWriter, b: SyncBuilding): void {
  assertBuildingInvariants(b);
  writer.writeU32(b.id);
  writer.writeU8(enumToCode(BUILDING_TYPES, b.type, 'BuildingType'));
  writer.writeU8(b.anchorX);
  writer.writeU8(b.anchorY);
  writer.writeU8(b.width);
  writer.writeU8(b.depth);
  writer.writeU32(b.doorRoadId);
  writer.writeString(b.category);
  writer.writeU16(b.variant);
  writer.writeU32(b.styleSeed);
  writer.writeU16(b.growthCount);
  writer.writeU8(encodeDensityTier(b.density));
  writer.writeU8(b.stars);
  writeTuple4U32(writer, b.residentsByEdu);
  writeTuple4U32(writer, b.jobsByStars);
  writer.writeU8(enumToCode(OBJECT_STATUSES, b.status, 'ObjectStatus'));
  writer.writeSafeInt64(b.statusSince);
}

function readBuilding(reader: ByteReader): SyncBuilding {
  const id = reader.readU32();
  const type = codeToEnum(BUILDING_TYPES, reader.readU8(), 'BuildingType');
  const anchorX = reader.readU8();
  const anchorY = reader.readU8();
  const width = reader.readU8();
  const depth = reader.readU8();
  const doorRoadId = reader.readU32();
  const category = reader.readString();
  const variant = reader.readU16();
  const styleSeed = reader.readU32();
  const growthCount = reader.readU16();
  const density = decodeDensityTier(reader.readU8());
  const stars = reader.readU8();
  const residentsByEdu = readTuple4U32(reader);
  const jobsByStars = readTuple4U32(reader);
  const status = codeToEnum(OBJECT_STATUSES, reader.readU8(), 'ObjectStatus');
  const statusSince = reader.readSafeInt64();
  assertBuildingInvariants({ id, anchorX, anchorY, width, depth, stars });
  return {
    id,
    type,
    anchorX,
    anchorY,
    width,
    depth,
    doorRoadId,
    category,
    variant,
    styleSeed,
    growthCount,
    density,
    stars,
    residentsByEdu,
    jobsByStars,
    status,
    statusSince,
  };
}

/** 编码建筑列表段。 */
export function encodeBuildingsSection(buildings: readonly SyncBuilding[]): Uint8Array {
  assertBoundedCount(buildings.length, MAX_BUILDINGS, 'buildings');
  const writer = new ByteWriter(4 + buildings.length * 72);
  writer.writeU32(buildings.length);
  for (const building of buildings) {
    writeBuilding(writer, building);
  }
  return writer.toUint8Array();
}

/** 解码建筑列表段。 */
export function decodeBuildingsSection(bytes: Uint8Array): SyncBuilding[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_BUILDINGS, 'buildings');
  const result: SyncBuilding[] = [];
  for (let i = 0; i < count; i++) {
    result.push(readBuilding(reader));
  }
  assertSectionExhausted(reader, 'buildings');
  return result;
}

function writeTilesArray(writer: ByteWriter, tiles: readonly number[]): void {
  const count = assertBoundedCount(tiles.length, MAX_TILES_PER_SEGMENT, 'segment.tiles');
  if (count < 1) {
    throw new Error('Segment tiles cannot be empty');
  }
  writer.writeU16(count);
  for (const tile of tiles) {
    if (!Number.isSafeInteger(tile) || tile < 0 || tile >= MAP_TILE_COUNT) {
      throw new Error(`Segment tile index out of range: ${String(tile)}`);
    }
    writer.writeU16(tile);
  }
}

function readTilesArray(reader: ByteReader): number[] {
  const count = assertBoundedCount(reader.readU16(), MAX_TILES_PER_SEGMENT, 'segment.tiles');
  if (count < 1) {
    throw new Error('Segment tiles cannot be empty');
  }
  const tiles: number[] = [];
  for (let i = 0; i < count; i++) {
    tiles.push(reader.readU16());
  }
  return tiles;
}

/** 编码道路段列表。 */
export function encodeRoadsSection(roads: readonly SyncRoadSegment[]): Uint8Array {
  assertBoundedCount(roads.length, MAX_ROADS, 'roads');
  const writer = new ByteWriter(4 + roads.length * 24);
  writer.writeU32(roads.length);
  for (const road of roads) {
    writer.writeU32(road.id);
    writer.writeU8(enumToCode(ROAD_GRADES, road.grade, 'RoadGrade'));
    writer.writeBool(road.elevated);
    writer.writeU32(road.length);
    writeTilesArray(writer, road.tiles);
  }
  return writer.toUint8Array();
}

/** 解码道路段列表，校验 ID 唯一且 >= 1、有效长度 >= 1、总格数上限及无尾随垃圾字节。 */
export function decodeRoadsSection(bytes: Uint8Array): SyncRoadSegment[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_ROADS, 'roads');
  const result: SyncRoadSegment[] = [];
  const seenIds = new Set<number>();
  let totalTiles = 0;
  for (let i = 0; i < count; i++) {
    const id = reader.readU32();
    if (id < 1) {
      throw new Error(`Road segment ID must be >= 1, got ${String(id)}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate road segment ID: ${String(id)}`);
    }
    seenIds.add(id);
    const grade = codeToEnum(ROAD_GRADES, reader.readU8(), 'RoadGrade');
    const elevated = reader.readBool();
    const length = reader.readU32();
    if (length < 1) {
      throw new Error(`Road segment #${String(id)} length must be >= 1`);
    }
    const tiles = readTilesArray(reader);
    totalTiles += tiles.length;
    if (totalTiles > MAX_TOTAL_ROAD_TILES) {
      throw new Error(`Total road tiles exceeds limit: ${String(totalTiles)}`);
    }
    result.push({ id, grade, elevated, length, tiles });
  }
  assertSectionExhausted(reader, 'roads');
  return result;
}

/** 编码铁路段列表。 */
export function encodeRailsSection(rails: readonly SyncRailSegment[]): Uint8Array {
  assertBoundedCount(rails.length, MAX_RAILS, 'rails');
  const writer = new ByteWriter(4 + rails.length * 20);
  writer.writeU32(rails.length);
  for (const rail of rails) {
    writer.writeU32(rail.id);
    writer.writeU32(rail.length);
    writeTilesArray(writer, rail.tiles);
  }
  return writer.toUint8Array();
}

/** 解码铁路段列表。 */
export function decodeRailsSection(bytes: Uint8Array): SyncRailSegment[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_RAILS, 'rails');
  const result: SyncRailSegment[] = [];
  for (let i = 0; i < count; i++) {
    const id = reader.readU32();
    const length = reader.readU32();
    const tiles = readTilesArray(reader);
    result.push({ id, length, tiles });
  }
  assertSectionExhausted(reader, 'rails');
  return result;
}

/** 编码设施对象列表。 */
export function encodeFacilitiesSection(objects: readonly SyncFacilityObject[]): Uint8Array {
  assertBoundedCount(objects.length, MAX_FACILITIES, 'objects');
  const writer = new ByteWriter(4 + objects.length * 42);
  writer.writeU32(objects.length);
  for (const obj of objects) {
    assertFacilityInvariants(obj);
    writer.writeU32(obj.id);
    writer.writeU8(enumToCode(FACILITY_KINDS, obj.kind, 'FacilityKind'));
    writer.writeString(obj.subtype);
    writer.writeU8(obj.level);
    writer.writeU8(obj.anchorX);
    writer.writeU8(obj.anchorY);
    writer.writeU16(obj.width);
    writer.writeU16(obj.depth);
    writer.writeU8(enumToCode(OBJECT_STATUSES, obj.status, 'ObjectStatus'));
    writer.writeSafeInt64(obj.startedAt);
    writer.writeSafeInt64(obj.finishAt);
  }
  return writer.toUint8Array();
}

/** 解码设施对象列表。 */
export function decodeFacilitiesSection(bytes: Uint8Array): SyncFacilityObject[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_FACILITIES, 'objects');
  const result: SyncFacilityObject[] = [];
  for (let i = 0; i < count; i++) {
    const id = reader.readU32();
    const kind = codeToEnum(FACILITY_KINDS, reader.readU8(), 'FacilityKind');
    const subtype = reader.readString();
    const level = reader.readU8();
    const anchorX = reader.readU8();
    const anchorY = reader.readU8();
    const width = reader.readU16();
    const depth = reader.readU16();
    const status = codeToEnum(OBJECT_STATUSES, reader.readU8(), 'ObjectStatus');
    const startedAt = reader.readSafeInt64();
    const finishAt = reader.readSafeInt64();
    assertFacilityInvariants({ id, anchorX, anchorY, width, depth, startedAt, finishAt });
    result.push({
      id,
      kind,
      subtype,
      level,
      anchorX,
      anchorY,
      width,
      depth,
      status,
      startedAt,
      finishAt,
    });
  }
  assertSectionExhausted(reader, 'objects');
  return result;
}

/** 编码在建/拆除中工程记录列表。 */
export function encodeConstructionsSection(constructions: readonly SyncConstruction[]): Uint8Array {
  assertBoundedCount(constructions.length, MAX_CONSTRUCTIONS, 'constructions');
  const writer = new ByteWriter(4 + constructions.length * 48);
  writer.writeU32(constructions.length);
  for (const c of constructions) {
    assertConstructionInvariants(c);
    writer.writeU32(c.id);
    writer.writeU32(c.objectId);
    writer.writeU8(enumToCode(CONSTRUCTION_KINDS, c.kind, 'ConstructionKind'));
    writer.writeU8(c.fromLevel);
    writer.writeU8(c.toLevel);
    writer.writeSafeInt64(c.paid);
    writer.writeSafeInt64(c.startedAt);
    writer.writeSafeInt64(c.finishAt);
    writer.writeSafeInt64(c.undoUntil);
    writer.writeBool(c.borderPortRef !== undefined);
    if (c.borderPortRef !== undefined) {
      writer.writeString(c.borderPortRef);
    }
  }
  return writer.toUint8Array();
}

/** 解码工程记录列表。 */
export function decodeConstructionsSection(bytes: Uint8Array): SyncConstruction[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_CONSTRUCTIONS, 'constructions');
  const result: SyncConstruction[] = [];
  for (let i = 0; i < count; i++) {
    const id = reader.readU32();
    const objectId = reader.readU32();
    const kind = codeToEnum(CONSTRUCTION_KINDS, reader.readU8(), 'ConstructionKind');
    const fromLevel = reader.readU8();
    const toLevel = reader.readU8();
    const paid = reader.readSafeInt64();
    const startedAt = reader.readSafeInt64();
    const finishAt = reader.readSafeInt64();
    const undoUntil = reader.readSafeInt64();
    const hasBorderPortRef = reader.readBool();
    const borderPortRef = hasBorderPortRef ? reader.readString() : undefined;
    assertConstructionInvariants({ id, startedAt, finishAt });
    const item: SyncConstruction = {
      id,
      objectId,
      kind,
      fromLevel,
      toLevel,
      paid,
      startedAt,
      finishAt,
      undoUntil,
    };
    if (borderPortRef !== undefined) {
      item.borderPortRef = borderPortRef;
    }
    result.push(item);
  }
  assertSectionExhausted(reader, 'constructions');
  return result;
}

function assertClearedForestRunBounds(start: number, count: number, prevEnd: number): void {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(count) ||
    start < 0 ||
    count < 1 ||
    count > MAX_CLEARED_FOREST_RUN_LEN ||
    start + count > MAP_TILE_COUNT
  ) {
    throw new Error(
      `ClearedForestRun out of 256x256 bounds: start=${String(start)}, count=${String(count)}`,
    );
  }
  if (start < prevEnd) {
    throw new Error(
      `ClearedForestRun must be ascending and non-overlapping: start=${String(start)} < prevEnd=${String(prevEnd)}`,
    );
  }
}

/** 编码 CTSV v2 路口类型覆写段（u32 count + 每项 u16 tileIndex, u8 kind）。 */
export function encodeIntersectionsSection(
  intersections: readonly SavedIntersectionOverride[],
): Uint8Array {
  assertBoundedCount(intersections.length, MAX_INTERSECTIONS, 'intersections');
  const writer = new ByteWriter(4 + intersections.length * 3);
  writer.writeU32(intersections.length);
  for (const item of intersections) {
    if (
      !Number.isSafeInteger(item.tileIndex) ||
      item.tileIndex < 0 ||
      item.tileIndex >= MAP_TILE_COUNT
    ) {
      throw new Error(`Intersection tileIndex out of range: ${String(item.tileIndex)}`);
    }
    writer.writeU16(item.tileIndex);
    writer.writeU8(encodeIntersectionKind(item.kind));
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v2 路口类型覆写段。 */
export function decodeIntersectionsSection(bytes: Uint8Array): SavedIntersectionOverride[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_INTERSECTIONS, 'intersections');
  const result: SavedIntersectionOverride[] = [];
  for (let i = 0; i < count; i++) {
    const tileIndex = reader.readU16();
    const kind = decodeIntersectionKind(reader.readU8());
    result.push({ tileIndex, kind });
  }
  assertSectionExhausted(reader, 'intersections');
  return result;
}

/** 编码 CTSV v2 已清除森林格升序 RLE 段（u32 count + 每项 u16 start, u16 count）。 */
export function encodeClearedForestSection(runs: readonly ClearedForestRun[]): Uint8Array {
  assertBoundedCount(runs.length, MAX_CLEARED_FOREST_RUNS, 'clearedForestRuns');
  const writer = new ByteWriter(4 + runs.length * 4);
  writer.writeU32(runs.length);
  let prevEnd = 0;
  for (const run of runs) {
    assertClearedForestRunBounds(run.start, run.count, prevEnd);
    writer.writeU16(run.start);
    writer.writeU16(run.count);
    prevEnd = run.start + run.count;
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v2 已清除森林格升序 RLE 段并校验非重叠升序约束。 */
export function decodeClearedForestSection(bytes: Uint8Array): ClearedForestRun[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_CLEARED_FOREST_RUNS, 'clearedForestRuns');
  const result: ClearedForestRun[] = [];
  let prevEnd = 0;
  for (let i = 0; i < count; i++) {
    const start = reader.readU16();
    const runCount = reader.readU16();
    assertClearedForestRunBounds(start, runCount, prevEnd);
    result.push({ start, count: runCount });
    prevEnd = start + runCount;
  }
  assertSectionExhausted(reader, 'clearedForestRuns');
  return result;
}

/** 读取低计税星（< 0.5★）连续天数（低 4 位，0..15）。 */
export function getLowEffectiveStarDays(lowPerfDays: number): number {
  return lowPerfDays & 0x0f;
}

/** 读取商场低售出（< 20%）连续天数（高 4 位，0..15）。 */
export function getMallLowSaleDays(lowPerfDays: number): number {
  return (lowPerfDays >> 4) & 0x0f;
}

/** 打包低计税星连续天数（低 4 位，0..15）与商场低售出连续天数（高 4 位，0..15）为单个 u8。 */
export function packLowPerfDays(lowEffStarDays: number, mallLowSaleDays: number): number {
  const low = Math.max(0, Math.min(15, lowEffStarDays | 0));
  const high = Math.max(0, Math.min(15, mallLowSaleDays | 0));
  return (high << 4) | low;
}

function assertRangeInt(value: number, min: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} out of range [${String(min)}, ${String(max)}]: ${String(value)}`);
  }
}

function assertBuildingRuntimeInvariants(item: BuildingRuntimeState): void {
  assertRangeInt(item.buildingId, 1, 0xffff_ffff, 'buildingRuntime.buildingId');
  assertRangeInt(item.doorDir, 0, 3, 'buildingRuntime.doorDir');
  assertRangeInt(item.visualStars, 1, 4, 'buildingRuntime.visualStars');
  assertRangeInt(item.lowPerfDays, 0, 255, 'buildingRuntime.lowPerfDays');
  assertRangeInt(item.flags, 0, 255, 'buildingRuntime.flags');
  assertRangeInt(item.densitySince, 0, 0xffff_ffff, 'buildingRuntime.densitySince');
  assertRangeInt(item.starsSince, 0, 0xffff_ffff, 'buildingRuntime.starsSince');
  assertRangeInt(item.visualStarSince, 0, 0xffff_ffff, 'buildingRuntime.visualStarSince');
  for (let i = 0; i < 3; i++) {
    assertRangeInt(item.incomeDayRing[i] ?? 0, 0, MAX_UINT16, 'buildingRuntime.incomeDayRing');
  }
  assertRangeInt(item.satisfaction, MIN_INT16, MAX_INT16, 'buildingRuntime.satisfaction');
  assertRangeInt(item.envAvg, MIN_INT16, MAX_INT16, 'buildingRuntime.envAvg');
}

/** 编码 CTSV v3 建筑扩展运行态段（段 10，每条定长 30 字节）。 */
export function encodeBuildingRuntimeSection(items: readonly BuildingRuntimeState[]): Uint8Array {
  assertBoundedCount(items.length, MAX_BUILDING_RUNTIMES, 'buildingRuntime');
  const writer = new ByteWriter(4 + items.length * 30);
  writer.writeU32(items.length);
  for (const item of items) {
    assertBuildingRuntimeInvariants(item);
    writer.writeU32(item.buildingId);
    writer.writeU8(item.doorDir);
    writer.writeU8(item.visualStars);
    writer.writeU8(item.lowPerfDays);
    writer.writeU8(item.flags);
    writer.writeU32(item.densitySince);
    writer.writeU32(item.starsSince);
    writer.writeU32(item.visualStarSince);
    writer.writeU16(item.incomeDayRing[0]);
    writer.writeU16(item.incomeDayRing[1]);
    writer.writeU16(item.incomeDayRing[2]);
    writer.writeI16(item.satisfaction);
    writer.writeI16(item.envAvg);
  }
  return writer.toUint8Array();
}

function readSingleBuildingRuntime(reader: ByteReader): BuildingRuntimeState {
  const item: BuildingRuntimeState = {
    buildingId: reader.readU32(),
    doorDir: reader.readU8(),
    visualStars: reader.readU8(),
    lowPerfDays: reader.readU8(),
    flags: reader.readU8(),
    densitySince: reader.readU32(),
    starsSince: reader.readU32(),
    visualStarSince: reader.readU32(),
    incomeDayRing: [reader.readU16(), reader.readU16(), reader.readU16()],
    satisfaction: reader.readI16(),
    envAvg: reader.readI16(),
  };
  assertBuildingRuntimeInvariants(item);
  return item;
}

/** 解码 CTSV v3 建筑扩展运行态段（段 10），校验 ID 唯一与字段边界。 */
export function decodeBuildingRuntimeSection(bytes: Uint8Array): BuildingRuntimeState[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_BUILDING_RUNTIMES, 'buildingRuntime');
  const result: BuildingRuntimeState[] = [];
  const seenIds = new Set<number>();
  for (let i = 0; i < count; i++) {
    const item = readSingleBuildingRuntime(reader);
    if (seenIds.has(item.buildingId)) {
      throw new Error(`Duplicate buildingRuntime buildingId: ${String(item.buildingId)}`);
    }
    seenIds.add(item.buildingId);
    result.push(item);
  }
  assertSectionExhausted(reader, 'buildingRuntime');
  return result;
}

function assertJobAssignmentInvariants(row: JobAssignmentRow): void {
  assertRangeInt(row.residentialId, 1, 0xffff_ffff, 'jobAssignment.residentialId');
  assertRangeInt(row.employerId, 1, 0xffff_ffff, 'jobAssignment.employerId');
  assertRangeInt(row.edu, 0, 3, 'jobAssignment.edu');
  assertRangeInt(row.count, 0, MAX_UINT16, 'jobAssignment.count');
  assertRangeInt(row.transitRatioBps, 0, MAX_BPS, 'jobAssignment.transitRatioBps');
  assertRangeInt(row.commuteMinutes, 0, MAX_UINT16, 'jobAssignment.commuteMinutes');
}

/** 编码 CTSV v3 就业分配表段（段 11，每条定长 16 字节）。 */
export function encodeJobAssignmentsSection(rows: readonly JobAssignmentRow[]): Uint8Array {
  assertBoundedCount(rows.length, MAX_JOB_ASSIGNMENTS, 'jobAssignments');
  const writer = new ByteWriter(4 + rows.length * 16);
  writer.writeU32(rows.length);
  for (const row of rows) {
    assertJobAssignmentInvariants(row);
    writer.writeU32(row.residentialId);
    writer.writeU32(row.employerId);
    writer.writeU8(row.edu);
    writer.writeU8(0);
    writer.writeU16(row.count);
    writer.writeU16(row.transitRatioBps);
    writer.writeU16(row.commuteMinutes);
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v3 就业分配表段（段 11）。 */
export function decodeJobAssignmentsSection(bytes: Uint8Array): JobAssignmentRow[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_JOB_ASSIGNMENTS, 'jobAssignments');
  const result: JobAssignmentRow[] = [];
  for (let i = 0; i < count; i++) {
    const residentialId = reader.readU32();
    const employerId = reader.readU32();
    const edu = reader.readU8();
    reader.readU8();
    const row: JobAssignmentRow = {
      residentialId,
      employerId,
      edu,
      count: reader.readU16(),
      transitRatioBps: reader.readU16(),
      commuteMinutes: reader.readU16(),
    };
    assertJobAssignmentInvariants(row);
    result.push(row);
  }
  assertSectionExhausted(reader, 'jobAssignments');
  return result;
}

/** 构造默认的四类正常公共服务预算档位。 */
export function createDefaultBudgetByService(): BudgetByService {
  return {
    police: 'normal',
    fire: 'normal',
    hospital: 'normal',
    school: 'normal',
  };
}

/** 按指定城市等级初始化八项服务的在线等待期（已解锁项设为 72 小时等待期，未解锁项为未激活）。 */
export function createDefaultServiceGrace(
  cityLevel = 1,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ServiceGraceMap {
  const graceHours = config.growth.satisfaction.newServiceGraceGameHours;
  const makeEntry = (key: ServiceGraceKey): ServiceGraceEntry => {
    const unlocked = cityLevel >= SERVICE_GRACE_UNLOCK_LEVEL[key];
    return {
      unlocked,
      remainingOnlineHours: unlocked ? graceHours : 0,
      rampHours: 0,
    };
  };
  return {
    nearbyMall: makeEntry('nearbyMall'),
    elementary: makeEntry('elementary'),
    police: makeEntry('police'),
    waste: makeEntry('waste'),
    middle: makeEntry('middle'),
    fire: makeEntry('fire'),
    hospital: makeEntry('hospital'),
    gas: makeEntry('gas'),
  };
}

/** 深拷贝八项服务在线等待期映射。 */
export function cloneServiceGraceMap(src: ServiceGraceMap): ServiceGraceMap {
  return {
    nearbyMall: { ...src.nearbyMall },
    elementary: { ...src.elementary },
    police: { ...src.police },
    waste: { ...src.waste },
    middle: { ...src.middle },
    fire: { ...src.fire },
    hospital: { ...src.hospital },
    gas: { ...src.gas },
  };
}

function assertSubtypeText(value: string, label: string): void {
  if (value.length < 1 || value.length > MAX_SUBTYPE_LENGTH) {
    throw new Error(`${label} length out of range [1, ${String(MAX_SUBTYPE_LENGTH)}]`);
  }
}

function assertServiceGraceEntry(key: ServiceGraceKey, entry: ServiceGraceEntry): void {
  assertRangeInt(entry.remainingOnlineHours, 0, 255, `serviceGrace.${key}.remainingOnlineHours`);
  assertRangeInt(entry.rampHours, 0, 255, `serviceGrace.${key}.rampHours`);
}

function assertPendingFacilityUpgrade(item: PendingFacilityUpgrade): void {
  assertRangeInt(item.constructionId, 1, 0xffff_ffff, 'pendingFacilityUpgrade.constructionId');
  assertRangeInt(item.facilityId, 1, 0xffff_ffff, 'pendingFacilityUpgrade.facilityId');
  assertSubtypeText(item.fromSubtype, 'pendingFacilityUpgrade.fromSubtype');
  assertRangeInt(item.fromLevel, 1, 10, 'pendingFacilityUpgrade.fromLevel');
  assertFootprintInBounds(item.facilityId, 'PendingFacilityUpgrade.from', {
    anchorX: item.fromAnchorX,
    anchorY: item.fromAnchorY,
    width: item.fromWidth,
    depth: item.fromDepth,
    maxDim: MAX_FACILITY_FOOTPRINT_DIM,
  });
  assertSubtypeText(item.toSubtype, 'pendingFacilityUpgrade.toSubtype');
  assertRangeInt(item.toLevel, 1, 10, 'pendingFacilityUpgrade.toLevel');
  assertFootprintInBounds(item.facilityId, 'PendingFacilityUpgrade', {
    anchorX: item.toAnchorX,
    anchorY: item.toAnchorY,
    width: item.toWidth,
    depth: item.toDepth,
    maxDim: MAX_FACILITY_FOOTPRINT_DIM,
  });
}

function writePendingFacilityUpgrade(writer: ByteWriter, item: PendingFacilityUpgrade): void {
  assertPendingFacilityUpgrade(item);
  writer.writeU32(item.constructionId);
  writer.writeU32(item.facilityId);
  writer.writeString(item.fromSubtype);
  writer.writeU8(item.fromLevel);
  writer.writeU8(item.fromAnchorX);
  writer.writeU8(item.fromAnchorY);
  writer.writeU8(item.fromWidth);
  writer.writeU8(item.fromDepth);
  writer.writeString(item.toSubtype);
  writer.writeU8(item.toLevel);
  writer.writeU8(item.toAnchorX);
  writer.writeU8(item.toAnchorY);
  writer.writeU8(item.toWidth);
  writer.writeU8(item.toDepth);
}

function readPendingFacilityUpgrade(reader: ByteReader): PendingFacilityUpgrade {
  const item: PendingFacilityUpgrade = {
    constructionId: reader.readU32(),
    facilityId: reader.readU32(),
    fromSubtype: reader.readString(),
    fromLevel: reader.readU8(),
    fromAnchorX: reader.readU8(),
    fromAnchorY: reader.readU8(),
    fromWidth: reader.readU8(),
    fromDepth: reader.readU8(),
    toSubtype: reader.readString(),
    toLevel: reader.readU8(),
    toAnchorX: reader.readU8(),
    toAnchorY: reader.readU8(),
    toWidth: reader.readU8(),
    toDepth: reader.readU8(),
  };
  assertPendingFacilityUpgrade(item);
  return item;
}

/** 编码 CTSV v4 公共服务预算、等待期与设施升级替换元数据段（段 12）。 */
export function encodeServiceStateSection(data: ServiceStateSectionData): Uint8Array {
  assertBoundedCount(
    data.pendingFacilityUpgrades.length,
    MAX_PENDING_FACILITY_UPGRADES,
    'pendingFacilityUpgrades',
  );
  const writer = new ByteWriter(40 + data.pendingFacilityUpgrades.length * 48);
  writer.writeU8(encodePolicyTier(data.budgetByService.police));
  writer.writeU8(encodePolicyTier(data.budgetByService.fire));
  writer.writeU8(encodePolicyTier(data.budgetByService.hospital));
  writer.writeU8(encodePolicyTier(data.budgetByService.school));

  for (const key of SERVICE_GRACE_KEYS) {
    const entry = data.serviceGrace[key];
    assertServiceGraceEntry(key, entry);
    writer.writeBool(entry.unlocked);
    writer.writeU8(entry.remainingOnlineHours);
    writer.writeU8(entry.rampHours);
    writer.writeU8(0);
  }

  writer.writeU16(data.pendingFacilityUpgrades.length);
  for (const upgrade of data.pendingFacilityUpgrades) {
    writePendingFacilityUpgrade(writer, upgrade);
  }
  return writer.toUint8Array();
}

/** 解码 CTSV v4 公共服务预算、等待期与设施升级替换元数据段（段 12）。 */
export function decodeServiceStateSection(bytes: Uint8Array): ServiceStateSectionData {
  const reader = new ByteReader(bytes);
  const budgetByService: BudgetByService = {
    police: decodePolicyTier(reader.readU8()),
    fire: decodePolicyTier(reader.readU8()),
    hospital: decodePolicyTier(reader.readU8()),
    school: decodePolicyTier(reader.readU8()),
  };

  const serviceGrace = createDefaultServiceGrace(1);
  for (const key of SERVICE_GRACE_KEYS) {
    const unlocked = reader.readBool();
    const remainingOnlineHours = reader.readU8();
    const rampHours = reader.readU8();
    reader.readU8();
    serviceGrace[key] = { unlocked, remainingOnlineHours, rampHours };
  }

  const count = assertBoundedCount(
    reader.readU16(),
    MAX_PENDING_FACILITY_UPGRADES,
    'pendingFacilityUpgrades',
  );
  const pendingFacilityUpgrades: PendingFacilityUpgrade[] = [];
  const seenConstructionIds = new Set<number>();
  for (let i = 0; i < count; i++) {
    const item = readPendingFacilityUpgrade(reader);
    if (seenConstructionIds.has(item.constructionId)) {
      throw new Error(
        `Duplicate pendingFacilityUpgrade constructionId: ${String(item.constructionId)}`,
      );
    }
    seenConstructionIds.add(item.constructionId);
    pendingFacilityUpgrades.push(item);
  }

  assertSectionExhausted(reader, 'serviceState');
  return { budgetByService, serviceGrace, pendingFacilityUpgrades };
}
