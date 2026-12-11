/**
 * CTSV（完整存档）与 CTVF（已核数据）共用的二进制段编解码器。
 *
 * 统一枚举整数编码与各对象段布局，避免两份编解码器间产生重复代码或格式漂移。
 */

import type {
  BorderPortKind,
  BuildingType,
  ConstructionKind,
  DensityTier,
  FacilityKind,
  ObjectStatus,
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
