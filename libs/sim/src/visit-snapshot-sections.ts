/**
 * CTVS v1 参观快照各数据段的紧凑二进制编解码器。
 *
 * 建筑与农田采用字符串字典 + 列式数组布局，确保满城 1 万栋楼经 gzip 压缩后体积远低于 100 KB。
 * 严格纯整数与 Uint8Array 运算，零平台 API、零浮点、零随机、零自由文本。
 */

import type { BuildingType, DensityTier, FacilityKind, RoadGrade } from '@city-link/protocol';
import { assertBoundedCount, ByteReader, ByteWriter } from './binary-io';
import {
  decodeBuildingType,
  decodeClearedForestSection,
  decodeDensityTier,
  decodeFacilityKind,
  decodeIntersectionKind,
  decodeRoadGrade,
  encodeBuildingType,
  encodeClearedForestSection,
  encodeDensityTier,
  encodeFacilityKind,
  encodeIntersectionKind,
  encodeRoadGrade,
} from './codec-sections';
import type { ClearedForestRun, IntersectionKind } from './codec-sections';

export const VISIT_SNAPSHOT_GRID_SIZE = 256;
export const VISIT_SNAPSHOT_TILE_COUNT = VISIT_SNAPSHOT_GRID_SIZE * VISIT_SNAPSHOT_GRID_SIZE;

const MAX_ZONE_CODE = 6;
const MAX_DENSITY_CODE = 2;
const MAX_BUILDINGS = 65_536;
const MAX_FARMS = 65_536;
const MAX_ROADS = 16_384;
const MAX_JUNCTIONS = 16_384;
const MAX_RAILS = 65_536;
const MAX_FACILITIES = 16_384;
const MAX_AREAS = 16_384;
const MAX_TOTAL_TILES = 262_144;
const MAX_TILES_PER_LINE = 4_096;
const MAX_TILES_PER_JUNCTION = 64;
const MAX_BUILDING_DIM = 16;
const MAX_FACILITY_DIM = 64;
const MAX_DICT_ENTRIES = 1_024;
const MAX_KEY_LENGTH = 64;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffff_ffff;

/** 参观快照中的单栋建筑外观记录（住宅、商业、工业）。 */
export interface VisitBuildingRecord {
  id: number;
  type: BuildingType;
  category: string;
  variant: number;
  styleSeed: number;
  anchorX: number;
  anchorY: number;
  width: number;
  height: number;
  stars: number;
  density: DensityTier;
  residentsOrJobs: number;
}

/** 参观快照中的单个农田外观记录。 */
export interface VisitFarmRecord {
  id: number;
  category: string;
  variant: number;
  anchorX: number;
  anchorY: number;
  width: number;
  height: number;
  stars: number;
}

/** 参观快照中的单条道路段外观记录。 */
export interface VisitRoadRecord {
  id: number;
  grade: RoadGrade;
  elevated: boolean;
  tiles: number[];
}

/** 参观快照中的单个路口外观记录。 */
export interface VisitJunctionRecord {
  id: number;
  kind: IntersectionKind;
  tiles: number[];
}

/** 参观快照中的单条铁路段外观记录。 */
export interface VisitRailRecord {
  id: number;
  tiles: number[];
}

/** 参观快照中的单个设施外观记录（公共服务、公用事业、枢纽、地铁站、奖励建筑）。 */
export interface VisitFacilityRecord {
  id: number;
  kind: FacilityKind;
  level: number;
  anchorX: number;
  anchorY: number;
  width: number;
  height: number;
  subtype?: string;
}

/** 参观快照中的面状用地类型（公园、垃圾处理用地）。 */
export type VisitAreaKind = 'park' | 'waste';

/** 参观快照中的面状用地外观记录。 */
export interface VisitAreaRecord {
  kind: VisitAreaKind;
  tiles: number[];
  variant?: string;
}

export function assertVisitRangeInt(value: number, min: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} out of range [${String(min)}, ${String(max)}]: ${String(value)}`);
  }
}

function assertSectionDone(reader: ByteReader, label: string): void {
  if (reader.remaining() !== 0) {
    throw new Error(`Trailing bytes in visit ${label} section: ${String(reader.remaining())}`);
  }
}

function assertCatalogKey(value: string, label: string): void {
  if (value.length < 1 || value.length > MAX_KEY_LENGTH) {
    throw new Error(`${label} length out of range [1, ${String(MAX_KEY_LENGTH)}]`);
  }
}

function assertFootprint(
  anchorX: number,
  anchorY: number,
  width: number,
  height: number,
  maxDim: number,
): void {
  assertVisitRangeInt(width, 1, maxDim, 'footprint.width');
  assertVisitRangeInt(height, 1, maxDim, 'footprint.height');
  assertVisitRangeInt(anchorX, 0, VISIT_SNAPSHOT_GRID_SIZE - width, 'footprint.anchorX');
  assertVisitRangeInt(anchorY, 0, VISIT_SNAPSHOT_GRID_SIZE - height, 'footprint.anchorY');
}

function buildStringTable(
  values: readonly string[],
  label: string,
): {
  entries: string[];
  indexByValue: Map<string, number>;
} {
  const entries: string[] = [];
  const indexByValue = new Map<string, number>();
  for (const value of values) {
    if (indexByValue.has(value)) continue;
    assertCatalogKey(value, label);
    assertBoundedCount(entries.length + 1, MAX_DICT_ENTRIES, `${label}Dict`);
    indexByValue.set(value, entries.length);
    entries.push(value);
  }
  return { entries, indexByValue };
}

function writeStringTable(writer: ByteWriter, entries: readonly string[]): void {
  writer.writeU16(entries.length);
  for (const entry of entries) {
    writer.writeString(entry);
  }
}

function readStringTable(reader: ByteReader, label: string): string[] {
  const count = assertBoundedCount(reader.readU16(), MAX_DICT_ENTRIES, `${label}Dict`);
  const entries: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const str = reader.readString();
    assertCatalogKey(str, label);
    entries.push(str);
  }
  return entries;
}

function requireDictEntry(entries: readonly string[], index: number, label: string): string {
  const value = entries[index];
  if (value === undefined) {
    throw new Error(`Invalid ${label} dictionary index: ${String(index)}`);
  }
  return value;
}

function writeOptionalStringIndex(
  writer: ByteWriter,
  value: string | undefined,
  indexByValue: Map<string, number>,
): void {
  if (value === undefined) {
    writer.writeU16(0);
    return;
  }
  const idx = indexByValue.get(value);
  if (idx === undefined) {
    throw new Error(`Missing dictionary entry for ${value}`);
  }
  writer.writeU16(idx + 1);
}

function readOptionalDictEntry(
  entries: readonly string[],
  rawIndex: number,
  label: string,
): string | undefined {
  if (rawIndex === 0) return undefined;
  return requireDictEntry(entries, rawIndex - 1, label);
}

function writeTilesU16(
  writer: ByteWriter,
  tiles: readonly number[],
  maxPerItem: number,
  label: string,
): void {
  const count = assertBoundedCount(tiles.length, maxPerItem, label);
  if (count < 1) {
    throw new Error(`${label} cannot be empty`);
  }
  writer.writeU16(count);
  for (const tile of tiles) {
    assertVisitRangeInt(tile, 0, VISIT_SNAPSHOT_TILE_COUNT - 1, `${label}.tile`);
    writer.writeU16(tile);
  }
}

function readTilesU16(
  reader: ByteReader,
  maxPerItem: number,
  label: string,
  budget: { remaining: number },
): number[] {
  const count = assertBoundedCount(reader.readU16(), maxPerItem, label);
  if (count < 1) {
    throw new Error(`${label} cannot be empty`);
  }
  budget.remaining -= count;
  if (budget.remaining < 0) {
    throw new Error(`Total tiles exceeded limit in ${label}`);
  }
  const tiles: number[] = [];
  for (let i = 0; i < count; i += 1) {
    tiles.push(reader.readU16());
  }
  return tiles;
}

function packZoneCellAt(zones: Uint8Array, densityCaps: Uint8Array, index: number): number {
  const zone = zones[index] ?? 0;
  const densityCap = densityCaps[index] ?? 0;
  assertVisitRangeInt(zone, 0, MAX_ZONE_CODE, 'zones[]');
  assertVisitRangeInt(densityCap, 0, MAX_DENSITY_CODE, 'densityCaps[]');
  return (densityCap << 4) | zone;
}

function measureGridRunLength(
  zones: Uint8Array,
  densityCaps: Uint8Array,
  start: number,
  packed: number,
): number {
  let len = 1;
  while (
    start + len < VISIT_SNAPSHOT_TILE_COUNT &&
    len < MAX_U16 &&
    packZoneCellAt(zones, densityCaps, start + len) === packed
  ) {
    len += 1;
  }
  return len;
}

/** 编码分区与密度上限格子层（按单字节 `(densityCap << 4) | zone` 游程压缩）。 */
export function encodeVisitGridSection(zones: Uint8Array, densityCaps: Uint8Array): Uint8Array {
  if (
    zones.length !== VISIT_SNAPSHOT_TILE_COUNT ||
    densityCaps.length !== VISIT_SNAPSHOT_TILE_COUNT
  ) {
    throw new Error('Visit grid layers must have length 65536');
  }
  const runs: { len: number; packed: number }[] = [];
  let cursor = 0;
  while (cursor < VISIT_SNAPSHOT_TILE_COUNT) {
    const packed = packZoneCellAt(zones, densityCaps, cursor);
    const len = measureGridRunLength(zones, densityCaps, cursor, packed);
    runs.push({ len, packed });
    cursor += len;
  }
  const writer = new ByteWriter(4 + runs.length * 3);
  writer.writeU32(runs.length);
  for (const run of runs) {
    writer.writeU16(run.len);
    writer.writeU8(run.packed);
  }
  return writer.toUint8Array();
}

/** 解码分区与密度上限格子层。 */
export function decodeVisitGridSection(bytes: Uint8Array): {
  zones: Uint8Array;
  densityCaps: Uint8Array;
} {
  const reader = new ByteReader(bytes);
  const runCount = assertBoundedCount(reader.readU32(), VISIT_SNAPSHOT_TILE_COUNT, 'gridRuns');
  const zones = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  const densityCaps = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  let cursor = 0;
  for (let i = 0; i < runCount; i += 1) {
    const len = reader.readU16();
    const packed = reader.readU8();
    const zone = packed & 0x0f;
    const densityCap = (packed >> 4) & 0x0f;
    if (len < 1 || cursor + len > VISIT_SNAPSHOT_TILE_COUNT) {
      throw new Error(`Invalid grid RLE run length: ${String(len)}`);
    }
    assertVisitRangeInt(zone, 0, MAX_ZONE_CODE, 'zones[]');
    assertVisitRangeInt(densityCap, 0, MAX_DENSITY_CODE, 'densityCaps[]');
    zones.fill(zone, cursor, cursor + len);
    densityCaps.fill(densityCap, cursor, cursor + len);
    cursor += len;
  }
  if (cursor !== VISIT_SNAPSHOT_TILE_COUNT) {
    throw new Error(`Grid RLE decoded ${String(cursor)} tiles, expected 65536`);
  }
  assertSectionDone(reader, 'grid');
  return { zones, densityCaps };
}

/** 编码已清森林 0/1 格子层（复用 ClearedForestRun 升序游程编码）。 */
export function encodeVisitClearedForestSection(clearedForest: Uint8Array): Uint8Array {
  if (clearedForest.length !== VISIT_SNAPSHOT_TILE_COUNT) {
    throw new Error('Visit clearedForest layer must have length 65536');
  }
  const runs: ClearedForestRun[] = [];
  let i = 0;
  while (i < VISIT_SNAPSHOT_TILE_COUNT) {
    const val = clearedForest[i] ?? 0;
    if (val !== 0 && val !== 1) {
      throw new Error(`Invalid clearedForest value: ${String(val)}`);
    }
    if (val === 0) {
      i += 1;
      continue;
    }
    let count = 1;
    while (
      i + count < VISIT_SNAPSHOT_TILE_COUNT &&
      count < MAX_U16 &&
      clearedForest[i + count] === 1
    ) {
      count += 1;
    }
    runs.push({ start: i, count });
    i += count;
  }
  return encodeClearedForestSection(runs);
}

/** 解码已清森林 0/1 格子层。 */
export function decodeVisitClearedForestSection(bytes: Uint8Array): Uint8Array {
  const runs = decodeClearedForestSection(bytes);
  const clearedForest = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  for (const run of runs) {
    clearedForest.fill(1, run.start, run.start + run.count);
  }
  return clearedForest;
}

function validateVisitBuilding(b: VisitBuildingRecord): void {
  assertVisitRangeInt(b.id, 1, MAX_U32, 'building.id');
  assertFootprint(b.anchorX, b.anchorY, b.width, b.height, MAX_BUILDING_DIM);
  assertVisitRangeInt(b.variant, 0, MAX_U16, 'building.variant');
  assertVisitRangeInt(b.styleSeed, 0, MAX_U32, 'building.styleSeed');
  assertVisitRangeInt(b.stars, 1, 4, 'building.stars');
  assertVisitRangeInt(b.residentsOrJobs, 0, MAX_U32, 'building.residentsOrJobs');
}

function writeBuildingIdentityColumns(
  writer: ByteWriter,
  buildings: readonly VisitBuildingRecord[],
  catIndex: Map<string, number>,
): void {
  for (const b of buildings) writer.writeU32(b.id);
  for (const b of buildings) writer.writeU8(encodeBuildingType(b.type));
  for (const b of buildings) writer.writeU16(catIndex.get(b.category) ?? 0);
  for (const b of buildings) writer.writeU16(b.variant);
  for (const b of buildings) writer.writeU32(b.styleSeed);
}

function writeBuildingLayoutColumns(
  writer: ByteWriter,
  buildings: readonly VisitBuildingRecord[],
): void {
  for (const b of buildings) writer.writeU8(b.anchorX);
  for (const b of buildings) writer.writeU8(b.anchorY);
  for (const b of buildings) writer.writeU8(b.width);
  for (const b of buildings) writer.writeU8(b.height);
  for (const b of buildings) writer.writeU8((encodeDensityTier(b.density) << 4) | b.stars);
  for (const b of buildings) writer.writeU32(b.residentsOrJobs);
}

/** 列式编码建筑外观段。 */
export function encodeVisitBuildingsSection(buildings: readonly VisitBuildingRecord[]): Uint8Array {
  const count = assertBoundedCount(buildings.length, MAX_BUILDINGS, 'buildings');
  for (const b of buildings) validateVisitBuilding(b);
  const dict = buildStringTable(
    buildings.map((b) => b.category),
    'building.category',
  );
  const writer = new ByteWriter(8 + count * 22);
  writer.writeU32(count);
  writeStringTable(writer, dict.entries);
  writeBuildingIdentityColumns(writer, buildings, dict.indexByValue);
  writeBuildingLayoutColumns(writer, buildings);
  return writer.toUint8Array();
}

function readU32Column(reader: ByteReader, count: number): Uint32Array {
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = reader.readU32();
  return out;
}

function readU16Column(reader: ByteReader, count: number): Uint16Array {
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) out[i] = reader.readU16();
  return out;
}

function readU8Column(reader: ByteReader, count: number): Uint8Array {
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) out[i] = reader.readU8();
  return out;
}

function atNum(arr: Uint8Array | Uint16Array | Uint32Array, index: number): number {
  return arr[index] ?? 0;
}

interface BuildingColumns {
  ids: Uint32Array;
  types: Uint8Array;
  catIds: Uint16Array;
  variants: Uint16Array;
  styleSeeds: Uint32Array;
  anchorXs: Uint8Array;
  anchorYs: Uint8Array;
  widths: Uint8Array;
  heights: Uint8Array;
  starsDensities: Uint8Array;
  counts: Uint32Array;
}

function readBuildingColumns(reader: ByteReader, count: number): BuildingColumns {
  return {
    ids: readU32Column(reader, count),
    types: readU8Column(reader, count),
    catIds: readU16Column(reader, count),
    variants: readU16Column(reader, count),
    styleSeeds: readU32Column(reader, count),
    anchorXs: readU8Column(reader, count),
    anchorYs: readU8Column(reader, count),
    widths: readU8Column(reader, count),
    heights: readU8Column(reader, count),
    starsDensities: readU8Column(reader, count),
    counts: readU32Column(reader, count),
  };
}

/** 列式解码建筑外观段。 */
export function decodeVisitBuildingsSection(bytes: Uint8Array): VisitBuildingRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_BUILDINGS, 'buildings');
  const dict = readStringTable(reader, 'building.category');
  const cols = readBuildingColumns(reader, count);
  assertSectionDone(reader, 'buildings');

  const result: VisitBuildingRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const packed = atNum(cols.starsDensities, i);
    const item: VisitBuildingRecord = {
      id: atNum(cols.ids, i),
      type: decodeBuildingType(atNum(cols.types, i)),
      category: requireDictEntry(dict, atNum(cols.catIds, i), 'building.category'),
      variant: atNum(cols.variants, i),
      styleSeed: atNum(cols.styleSeeds, i),
      anchorX: atNum(cols.anchorXs, i),
      anchorY: atNum(cols.anchorYs, i),
      width: atNum(cols.widths, i),
      height: atNum(cols.heights, i),
      stars: packed & 0x0f,
      density: decodeDensityTier((packed >> 4) & 0x0f),
      residentsOrJobs: atNum(cols.counts, i),
    };
    validateVisitBuilding(item);
    result.push(item);
  }
  return result;
}

function validateVisitFarm(f: VisitFarmRecord): void {
  assertVisitRangeInt(f.id, 1, MAX_U32, 'farm.id');
  assertFootprint(f.anchorX, f.anchorY, f.width, f.height, MAX_BUILDING_DIM);
  assertVisitRangeInt(f.variant, 0, MAX_U16, 'farm.variant');
  assertVisitRangeInt(f.stars, 1, 4, 'farm.stars');
}

function writeFarmColumns(
  writer: ByteWriter,
  farms: readonly VisitFarmRecord[],
  catIndex: Map<string, number>,
): void {
  for (const f of farms) writer.writeU32(f.id);
  for (const f of farms) writer.writeU16(catIndex.get(f.category) ?? 0);
  for (const f of farms) writer.writeU16(f.variant);
  for (const f of farms) writer.writeU8(f.anchorX);
  for (const f of farms) writer.writeU8(f.anchorY);
  for (const f of farms) writer.writeU8(f.width);
  for (const f of farms) writer.writeU8(f.height);
  for (const f of farms) writer.writeU8(f.stars);
}

/** 列式编码农田外观段。 */
export function encodeVisitFarmsSection(farms: readonly VisitFarmRecord[]): Uint8Array {
  const count = assertBoundedCount(farms.length, MAX_FARMS, 'farms');
  for (const f of farms) validateVisitFarm(f);
  const dict = buildStringTable(
    farms.map((f) => f.category),
    'farm.category',
  );
  const writer = new ByteWriter(8 + count * 13);
  writer.writeU32(count);
  writeStringTable(writer, dict.entries);
  writeFarmColumns(writer, farms, dict.indexByValue);
  return writer.toUint8Array();
}

/** 列式解码农田外观段。 */
export function decodeVisitFarmsSection(bytes: Uint8Array): VisitFarmRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_FARMS, 'farms');
  const dict = readStringTable(reader, 'farm.category');
  const ids = readU32Column(reader, count);
  const catIds = readU16Column(reader, count);
  const variants = readU16Column(reader, count);
  const anchorXs = readU8Column(reader, count);
  const anchorYs = readU8Column(reader, count);
  const widths = readU8Column(reader, count);
  const heights = readU8Column(reader, count);
  const stars = readU8Column(reader, count);
  assertSectionDone(reader, 'farms');

  const result: VisitFarmRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const item: VisitFarmRecord = {
      id: atNum(ids, i),
      category: requireDictEntry(dict, atNum(catIds, i), 'farm.category'),
      variant: atNum(variants, i),
      anchorX: atNum(anchorXs, i),
      anchorY: atNum(anchorYs, i),
      width: atNum(widths, i),
      height: atNum(heights, i),
      stars: atNum(stars, i),
    };
    validateVisitFarm(item);
    result.push(item);
  }
  return result;
}

/** 编码道路段外观段。 */
export function encodeVisitRoadsSection(roads: readonly VisitRoadRecord[]): Uint8Array {
  assertBoundedCount(roads.length, MAX_ROADS, 'roads');
  const writer = new ByteWriter(4 + roads.length * 16);
  writer.writeU32(roads.length);
  for (const road of roads) {
    assertVisitRangeInt(road.id, 1, MAX_U32, 'road.id');
    writer.writeU32(road.id);
    writer.writeU8((road.elevated ? 0x80 : 0) | encodeRoadGrade(road.grade));
    writeTilesU16(writer, road.tiles, MAX_TILES_PER_LINE, 'road.tiles');
  }
  return writer.toUint8Array();
}

/** 解码道路段外观段。 */
export function decodeVisitRoadsSection(bytes: Uint8Array): VisitRoadRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_ROADS, 'roads');
  const budget = { remaining: MAX_TOTAL_TILES };
  const result: VisitRoadRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = reader.readU32();
    assertVisitRangeInt(id, 1, MAX_U32, 'road.id');
    const flags = reader.readU8();
    const elevated = (flags & 0x80) !== 0;
    const grade = decodeRoadGrade(flags & 0x7f);
    const tiles = readTilesU16(reader, MAX_TILES_PER_LINE, 'road.tiles', budget);
    result.push({ id, grade, elevated, tiles });
  }
  assertSectionDone(reader, 'roads');
  return result;
}

/** 编码路口外观段。 */
export function encodeVisitJunctionsSection(junctions: readonly VisitJunctionRecord[]): Uint8Array {
  assertBoundedCount(junctions.length, MAX_JUNCTIONS, 'junctions');
  const writer = new ByteWriter(4 + junctions.length * 10);
  writer.writeU32(junctions.length);
  for (const junction of junctions) {
    assertVisitRangeInt(junction.id, 1, MAX_U32, 'junction.id');
    writer.writeU32(junction.id);
    writer.writeU8(encodeIntersectionKind(junction.kind));
    writeTilesU16(writer, junction.tiles, MAX_TILES_PER_JUNCTION, 'junction.tiles');
  }
  return writer.toUint8Array();
}

/** 解码路口外观段。 */
export function decodeVisitJunctionsSection(bytes: Uint8Array): VisitJunctionRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_JUNCTIONS, 'junctions');
  const budget = { remaining: VISIT_SNAPSHOT_TILE_COUNT };
  const result: VisitJunctionRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = reader.readU32();
    assertVisitRangeInt(id, 1, MAX_U32, 'junction.id');
    const kind = decodeIntersectionKind(reader.readU8());
    const tiles = readTilesU16(reader, MAX_TILES_PER_JUNCTION, 'junction.tiles', budget);
    result.push({ id, kind, tiles });
  }
  assertSectionDone(reader, 'junctions');
  return result;
}

/** 编码铁路段外观段。 */
export function encodeVisitRailsSection(rails: readonly VisitRailRecord[]): Uint8Array {
  assertBoundedCount(rails.length, MAX_RAILS, 'rails');
  const writer = new ByteWriter(4 + rails.length * 14);
  writer.writeU32(rails.length);
  for (const rail of rails) {
    assertVisitRangeInt(rail.id, 1, MAX_U32, 'rail.id');
    writer.writeU32(rail.id);
    writeTilesU16(writer, rail.tiles, MAX_TILES_PER_LINE, 'rail.tiles');
  }
  return writer.toUint8Array();
}

/** 解码铁路段外观段。 */
export function decodeVisitRailsSection(bytes: Uint8Array): VisitRailRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_RAILS, 'rails');
  const budget = { remaining: MAX_TOTAL_TILES };
  const result: VisitRailRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = reader.readU32();
    assertVisitRangeInt(id, 1, MAX_U32, 'rail.id');
    const tiles = readTilesU16(reader, MAX_TILES_PER_LINE, 'rail.tiles', budget);
    result.push({ id, tiles });
  }
  assertSectionDone(reader, 'rails');
  return result;
}

function validateVisitFacility(f: VisitFacilityRecord): void {
  assertVisitRangeInt(f.id, 1, MAX_U32, 'facility.id');
  assertVisitRangeInt(f.level, 1, 10, 'facility.level');
  assertFootprint(f.anchorX, f.anchorY, f.width, f.height, MAX_FACILITY_DIM);
  if (f.subtype !== undefined) assertCatalogKey(f.subtype, 'facility.subtype');
}

/** 编码设施外观段。 */
export function encodeVisitFacilitiesSection(
  facilities: readonly VisitFacilityRecord[],
): Uint8Array {
  assertBoundedCount(facilities.length, MAX_FACILITIES, 'facilities');
  for (const f of facilities) validateVisitFacility(f);
  const subtypes = facilities
    .map((f) => f.subtype)
    .filter((value): value is string => value !== undefined);
  const dict = buildStringTable(subtypes, 'facility.subtype');
  const writer = new ByteWriter(8 + facilities.length * 14);
  writer.writeU32(facilities.length);
  writeStringTable(writer, dict.entries);
  for (const f of facilities) {
    writer.writeU32(f.id);
    writer.writeU8(encodeFacilityKind(f.kind));
    writer.writeU8(f.level);
    writer.writeU8(f.anchorX);
    writer.writeU8(f.anchorY);
    writer.writeU16(f.width);
    writer.writeU16(f.height);
    writeOptionalStringIndex(writer, f.subtype, dict.indexByValue);
  }
  return writer.toUint8Array();
}

/** 解码设施外观段。 */
export function decodeVisitFacilitiesSection(bytes: Uint8Array): VisitFacilityRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_FACILITIES, 'facilities');
  const dict = readStringTable(reader, 'facility.subtype');
  const result: VisitFacilityRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = reader.readU32();
    const kind = decodeFacilityKind(reader.readU8());
    const level = reader.readU8();
    const anchorX = reader.readU8();
    const anchorY = reader.readU8();
    const width = reader.readU16();
    const height = reader.readU16();
    const subtype = readOptionalDictEntry(dict, reader.readU16(), 'facility.subtype');
    const item: VisitFacilityRecord = {
      id,
      kind,
      level,
      anchorX,
      anchorY,
      width,
      height,
      ...(subtype !== undefined ? { subtype } : {}),
    };
    validateVisitFacility(item);
    result.push(item);
  }
  assertSectionDone(reader, 'facilities');
  return result;
}

function encodeAreaKind(kind: VisitAreaKind): number {
  return kind === 'park' ? 0 : 1;
}

function decodeAreaKind(code: number): VisitAreaKind {
  if (code === 0) return 'park';
  if (code === 1) return 'waste';
  throw new Error(`Invalid VisitAreaKind code: ${String(code)}`);
}

/** 编码面状用地外观段（公园与垃圾处理用地）。 */
export function encodeVisitAreasSection(areas: readonly VisitAreaRecord[]): Uint8Array {
  assertBoundedCount(areas.length, MAX_AREAS, 'areas');
  const variants = areas
    .map((a) => a.variant)
    .filter((value): value is string => value !== undefined);
  const dict = buildStringTable(variants, 'area.variant');
  const writer = new ByteWriter(8 + areas.length * 16);
  writer.writeU32(areas.length);
  writeStringTable(writer, dict.entries);
  for (const area of areas) {
    writer.writeU8(encodeAreaKind(area.kind));
    writeOptionalStringIndex(writer, area.variant, dict.indexByValue);
    const tileCount = assertBoundedCount(
      area.tiles.length,
      VISIT_SNAPSHOT_TILE_COUNT,
      'area.tiles',
    );
    if (tileCount < 1) {
      throw new Error('area.tiles cannot be empty');
    }
    writer.writeU32(tileCount);
    for (const tile of area.tiles) {
      assertVisitRangeInt(tile, 0, VISIT_SNAPSHOT_TILE_COUNT - 1, 'area.tiles[]');
      writer.writeU16(tile);
    }
  }
  return writer.toUint8Array();
}

/** 解码面状用地外观段（公园与垃圾处理用地）。 */
export function decodeVisitAreasSection(bytes: Uint8Array): VisitAreaRecord[] {
  const reader = new ByteReader(bytes);
  const count = assertBoundedCount(reader.readU32(), MAX_AREAS, 'areas');
  const dict = readStringTable(reader, 'area.variant');
  let remainingTiles = VISIT_SNAPSHOT_TILE_COUNT;
  const result: VisitAreaRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const kind = decodeAreaKind(reader.readU8());
    const variant = readOptionalDictEntry(dict, reader.readU16(), 'area.variant');
    const tileCount = assertBoundedCount(reader.readU32(), VISIT_SNAPSHOT_TILE_COUNT, 'area.tiles');
    if (tileCount < 1 || tileCount > remainingTiles) {
      throw new Error(`Invalid area tile count: ${String(tileCount)}`);
    }
    remainingTiles -= tileCount;
    const tiles: number[] = [];
    for (let t = 0; t < tileCount; t += 1) {
      tiles.push(reader.readU16());
    }
    result.push({ kind, tiles, ...(variant !== undefined ? { variant } : {}) });
  }
  assertSectionDone(reader, 'areas');
  return result;
}
