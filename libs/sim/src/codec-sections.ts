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
const MAX_ZONE_PATCHES = MAP_TILE_COUNT;
const MAX_BUILDINGS = 65_536;
const MAX_ROADS = 65_536;
const MAX_RAILS = 65_536;
const MAX_FACILITIES = 16_384;
const MAX_CONSTRUCTIONS = 16_384;
const MAX_TILES_PER_SEGMENT = 4_096;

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

/** 编码 RLE 分区段数组。 */
export function encodeZonePatchesSection(patches: readonly ZonePatch[]): Uint8Array {
  const writer = new ByteWriter(4 + patches.length * 6);
  writer.writeU32(patches.length);
  for (const patch of patches) {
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
    if (runCount < 1 || start + runCount > MAP_TILE_COUNT) {
      throw new Error(
        `ZonePatch out of 256x256 bounds: start=${String(start)}, count=${String(runCount)}`,
      );
    }
    result.push({ start, count: runCount, zone, densityCap });
  }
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
  if (
    width < 1 ||
    depth < 1 ||
    anchorX + width > MAP_GRID_SIZE ||
    anchorY + depth > MAP_GRID_SIZE
  ) {
    throw new Error(`Building #${String(id)} footprint exceeds 256x256 bounds`);
  }
  if (stars < 1 || stars > 4) {
    throw new Error(`Building #${String(id)} invalid stars: ${String(stars)}`);
  }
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
  return result;
}

function writeTilesArray(writer: ByteWriter, tiles: readonly number[]): void {
  writer.writeU16(tiles.length);
  for (const tile of tiles) {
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

/** 解码道路段列表。 */
export function decodeRoadsSection(bytes: Uint8Array): SyncRoadSegment[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_ROADS, 'roads');
  const result: SyncRoadSegment[] = [];
  for (let i = 0; i < count; i++) {
    const id = reader.readU32();
    const grade = codeToEnum(ROAD_GRADES, reader.readU8(), 'RoadGrade');
    const elevated = reader.readBool();
    const length = reader.readU32();
    const tiles = readTilesArray(reader);
    result.push({ id, grade, elevated, length, tiles });
  }
  return result;
}

/** 编码铁路段列表。 */
export function encodeRailsSection(rails: readonly SyncRailSegment[]): Uint8Array {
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
  return result;
}

/** 编码设施对象列表。 */
export function encodeFacilitiesSection(objects: readonly SyncFacilityObject[]): Uint8Array {
  const writer = new ByteWriter(4 + objects.length * 40);
  writer.writeU32(objects.length);
  for (const obj of objects) {
    writer.writeU32(obj.id);
    writer.writeU8(enumToCode(FACILITY_KINDS, obj.kind, 'FacilityKind'));
    writer.writeString(obj.subtype);
    writer.writeU8(obj.level);
    writer.writeU8(obj.anchorX);
    writer.writeU8(obj.anchorY);
    writer.writeU8(obj.width);
    writer.writeU8(obj.depth);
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
    const width = reader.readU8();
    const depth = reader.readU8();
    const status = codeToEnum(OBJECT_STATUSES, reader.readU8(), 'ObjectStatus');
    const startedAt = reader.readSafeInt64();
    const finishAt = reader.readSafeInt64();
    if (
      width < 1 ||
      depth < 1 ||
      anchorX + width > MAP_GRID_SIZE ||
      anchorY + depth > MAP_GRID_SIZE
    ) {
      throw new Error(`Facility #${String(id)} footprint exceeds 256x256 bounds`);
    }
    if (finishAt < startedAt) {
      throw new Error(`Facility #${String(id)} finishAt precedes startedAt`);
    }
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
  return result;
}

/** 编码在建/拆除中工程记录列表。 */
export function encodeConstructionsSection(constructions: readonly SyncConstruction[]): Uint8Array {
  const writer = new ByteWriter(4 + constructions.length * 48);
  writer.writeU32(constructions.length);
  for (const c of constructions) {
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
    if (finishAt < startedAt) {
      throw new Error(`Construction #${String(id)} finishAt precedes startedAt`);
    }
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
  return result;
}
