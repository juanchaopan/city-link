/**
 * 只读参观快照二进制编解码器（CTVS v1）。
 *
 * 路径格式：visit/<city_id>/<sync_seq>.bin.gz，供历史城市缩略图（J1）、结束全景（K1）、
 * 历史只读查看（I3b）与后续好友实地参观共用。
 * 严格只包含视觉外观与公开摘要（等级、人口、满意度分档、模拟时间、气候），
 * 严禁包含资金、税率、账本、岗位分配表、模拟队列及任何自由文本。
 */

import type { Climate } from '@city-link/protocol';
import {
  assertMagic4,
  ByteWriter,
  compressGzipDeterministic,
  decompressGzipBounded,
  readSections,
  requireSection,
  writeMagic4,
  writeSection,
} from './binary-io';
import { encodeDensityTier, encodeZoneType } from './codec-sections';
import type { BuildingRuntimeState } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { crc32 } from './crypto';
import { classifyParkVariant, classifyWasteSiteVariant } from './facility-catalog';
import { floorDiv } from './fixed-math';
import { getSatisfactionTier } from './satisfaction-sim';
import type { CitySaveData } from './save-codec';
import {
  assertVisitRangeInt,
  decodeVisitAreasSection,
  decodeVisitBuildingsSection,
  decodeVisitClearedForestSection,
  decodeVisitFacilitiesSection,
  decodeVisitFarmsSection,
  decodeVisitGridSection,
  decodeVisitJunctionsSection,
  decodeVisitRailsSection,
  decodeVisitRoadsSection,
  encodeVisitAreasSection,
  encodeVisitBuildingsSection,
  encodeVisitClearedForestSection,
  encodeVisitFacilitiesSection,
  encodeVisitFarmsSection,
  encodeVisitGridSection,
  encodeVisitJunctionsSection,
  encodeVisitRailsSection,
  encodeVisitRoadsSection,
  VISIT_SNAPSHOT_GRID_SIZE,
  VISIT_SNAPSHOT_TILE_COUNT,
} from './visit-snapshot-sections';
import type {
  VisitAreaKind,
  VisitAreaRecord,
  VisitBuildingRecord,
  VisitFacilityRecord,
  VisitFarmRecord,
  VisitJunctionRecord,
  VisitRailRecord,
  VisitRoadRecord,
} from './visit-snapshot-sections';

export { VISIT_SNAPSHOT_GRID_SIZE };
export type {
  VisitAreaKind,
  VisitAreaRecord,
  VisitBuildingRecord,
  VisitFacilityRecord,
  VisitFarmRecord,
  VisitJunctionRecord,
  VisitRailRecord,
  VisitRoadRecord,
};

/** 当前参观快照格式版本号（CTVS v1）。 */
export const VISIT_SNAPSHOT_VERSION = 1;

/** CTVS v1 固定头部字节数。 */
export const VISIT_SNAPSHOT_HEADER_BYTES = 28;

const VISIT_MAGIC = 'CTVS';
const MAX_VISIT_COMPRESSED_BYTES = 512 * 1024;
const MAX_VISIT_RAW_BYTES = 4 * 1024 * 1024;
const MAX_U32 = 0xffff_ffff;

const SECTION_GRID = 1;
const SECTION_CLEARED_FOREST = 2;
const SECTION_BUILDINGS = 3;
const SECTION_FARMS = 4;
const SECTION_ROADS = 5;
const SECTION_JUNCTIONS = 6;
const SECTION_RAILS = 7;
const SECTION_FACILITIES = 8;
const SECTION_AREAS = 9;

const CLIMATES: readonly Climate[] = ['cold', 'temperate', 'hot'];

/** CTVS v1 只读参观快照完整内存结构。 */
export interface VisitSnapshotData {
  gridSize: number;
  level: number;
  population: number;
  satisfactionTier: number;
  simTime: number;
  climate: Climate;
  zones: Uint8Array;
  densityCaps: Uint8Array;
  clearedForest: Uint8Array;
  buildings: VisitBuildingRecord[];
  farms: VisitFarmRecord[];
  roads: VisitRoadRecord[];
  junctions: VisitJunctionRecord[];
  rails: VisitRailRecord[];
  facilities: VisitFacilityRecord[];
  areas: VisitAreaRecord[];
}

/** 从完整存档构造参观快照时附带的城市元信息。 */
export interface VisitSnapshotMeta {
  readonly level: number;
  readonly climate: Climate;
  readonly satisfactionTier?: number;
}

function encodeClimate(climate: Climate): number {
  const idx = CLIMATES.indexOf(climate);
  if (idx < 0) {
    throw new Error(`Unknown climate value: ${climate}`);
  }
  return idx;
}

function decodeClimate(code: number): Climate {
  const value = CLIMATES[code];
  if (value === undefined) {
    throw new Error(`Invalid climate code: ${String(code)}`);
  }
  return value;
}

function validateHeaderFields(data: VisitSnapshotData): void {
  if (data.gridSize !== VISIT_SNAPSHOT_GRID_SIZE) {
    throw new Error(`Unsupported visit snapshot gridSize: ${String(data.gridSize)}`);
  }
  assertVisitRangeInt(data.level, 1, 10, 'visit.level');
  assertVisitRangeInt(data.population, 0, MAX_U32, 'visit.population');
  assertVisitRangeInt(data.satisfactionTier, 0, 4, 'visit.satisfactionTier');
  assertVisitRangeInt(data.simTime, 0, MAX_U32, 'visit.simTime');
  encodeClimate(data.climate);
}

function buildVisitPayload(data: VisitSnapshotData): Uint8Array {
  const writer = new ByteWriter(512);
  writeSection(writer, SECTION_GRID, encodeVisitGridSection(data.zones, data.densityCaps));
  writeSection(writer, SECTION_CLEARED_FOREST, encodeVisitClearedForestSection(data.clearedForest));
  writeSection(writer, SECTION_BUILDINGS, encodeVisitBuildingsSection(data.buildings));
  writeSection(writer, SECTION_FARMS, encodeVisitFarmsSection(data.farms));
  writeSection(writer, SECTION_ROADS, encodeVisitRoadsSection(data.roads));
  writeSection(writer, SECTION_JUNCTIONS, encodeVisitJunctionsSection(data.junctions));
  writeSection(writer, SECTION_RAILS, encodeVisitRailsSection(data.rails));
  writeSection(writer, SECTION_FACILITIES, encodeVisitFacilitiesSection(data.facilities));
  writeSection(writer, SECTION_AREAS, encodeVisitAreasSection(data.areas));
  return writer.toUint8Array();
}

function writeVisitHeader(
  out: Uint8Array,
  data: VisitSnapshotData,
  payloadLength: number,
  payloadCrc32: number,
): void {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  writeMagic4(out, VISIT_MAGIC);
  view.setUint16(4, VISIT_SNAPSHOT_VERSION, true);
  view.setUint16(6, data.gridSize, true);
  view.setUint8(8, data.level);
  view.setUint8(9, data.satisfactionTier);
  view.setUint8(10, encodeClimate(data.climate));
  view.setUint8(11, 0);
  view.setUint32(12, data.population >>> 0, true);
  view.setUint32(16, data.simTime >>> 0, true);
  view.setUint32(20, payloadLength >>> 0, true);
  view.setUint32(24, payloadCrc32 >>> 0, true);
}

interface ParsedVisitHeader {
  gridSize: number;
  level: number;
  satisfactionTier: number;
  climate: Climate;
  population: number;
  simTime: number;
  payloadLength: number;
  payloadCrc32: number;
}

function readVisitHeader(raw: Uint8Array): ParsedVisitHeader {
  if (raw.byteLength < VISIT_SNAPSHOT_HEADER_BYTES) {
    throw new Error(`CTVS snapshot truncated: ${String(raw.byteLength)} bytes`);
  }
  assertMagic4(raw, VISIT_MAGIC, 'CTVS visit snapshot');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(4, true);
  if (version !== VISIT_SNAPSHOT_VERSION) {
    throw new Error(`Unsupported CTVS snapshot version: ${String(version)}`);
  }
  const gridSize = view.getUint16(6, true);
  if (gridSize !== VISIT_SNAPSHOT_GRID_SIZE) {
    throw new Error(`Unsupported CTVS gridSize: ${String(gridSize)}`);
  }
  const level = view.getUint8(8);
  const satisfactionTier = view.getUint8(9);
  const climate = decodeClimate(view.getUint8(10));
  assertVisitRangeInt(level, 1, 10, 'visit.level');
  assertVisitRangeInt(satisfactionTier, 0, 4, 'visit.satisfactionTier');
  return {
    gridSize,
    level,
    satisfactionTier,
    climate,
    population: view.getUint32(12, true),
    simTime: view.getUint32(16, true),
    payloadLength: view.getUint32(20, true),
    payloadCrc32: view.getUint32(24, true),
  };
}

/** 将参观快照编码为确定性 gzip 压缩的 CTVS v1 二进制字节流。 */
export function encodeVisitSnapshot(data: VisitSnapshotData): Uint8Array {
  validateHeaderFields(data);
  const payload = buildVisitPayload(data);
  const checksum = crc32(payload);
  const raw = new Uint8Array(VISIT_SNAPSHOT_HEADER_BYTES + payload.byteLength);
  if (raw.byteLength > MAX_VISIT_RAW_BYTES) {
    throw new Error(`Encoded visit snapshot raw size exceeds limit: ${String(raw.byteLength)}`);
  }
  writeVisitHeader(raw, data, payload.byteLength, checksum);
  raw.set(payload, VISIT_SNAPSHOT_HEADER_BYTES);
  const compressed = compressGzipDeterministic(raw);
  if (compressed.byteLength > MAX_VISIT_COMPRESSED_BYTES) {
    throw new Error(
      `Encoded visit snapshot compressed size exceeds limit: ${String(compressed.byteLength)}`,
    );
  }
  return compressed;
}

/** 解压并校验 CTVS v1 参观快照字节流，非法魔数、版本、CRC 或截断均抛错。 */
export function decodeVisitSnapshot(bytes: Uint8Array): VisitSnapshotData {
  const raw = decompressGzipBounded(
    bytes,
    VISIT_SNAPSHOT_HEADER_BYTES,
    MAX_VISIT_COMPRESSED_BYTES,
    MAX_VISIT_RAW_BYTES,
  );
  const header = readVisitHeader(raw);
  const expectedTotal = VISIT_SNAPSHOT_HEADER_BYTES + header.payloadLength;
  if (raw.byteLength !== expectedTotal) {
    throw new Error(
      `CTVS payload length mismatch: got ${String(raw.byteLength - VISIT_SNAPSHOT_HEADER_BYTES)}, expected ${String(header.payloadLength)}`,
    );
  }
  const payload = raw.subarray(VISIT_SNAPSHOT_HEADER_BYTES);
  const actualCrc = crc32(payload);
  if (actualCrc !== header.payloadCrc32) {
    throw new Error(
      `CTVS payload CRC32 mismatch: got 0x${actualCrc.toString(16)}, expected 0x${header.payloadCrc32.toString(16)}`,
    );
  }
  const sections = readSections(payload);
  const { zones, densityCaps } = decodeVisitGridSection(requireSection(sections, SECTION_GRID));
  return {
    gridSize: header.gridSize,
    level: header.level,
    population: header.population,
    satisfactionTier: header.satisfactionTier,
    simTime: header.simTime,
    climate: header.climate,
    zones,
    densityCaps,
    clearedForest: decodeVisitClearedForestSection(
      requireSection(sections, SECTION_CLEARED_FOREST),
    ),
    buildings: decodeVisitBuildingsSection(requireSection(sections, SECTION_BUILDINGS)),
    farms: decodeVisitFarmsSection(requireSection(sections, SECTION_FARMS)),
    roads: decodeVisitRoadsSection(requireSection(sections, SECTION_ROADS)),
    junctions: decodeVisitJunctionsSection(requireSection(sections, SECTION_JUNCTIONS)),
    rails: decodeVisitRailsSection(requireSection(sections, SECTION_RAILS)),
    facilities: decodeVisitFacilitiesSection(requireSection(sections, SECTION_FACILITIES)),
    areas: decodeVisitAreasSection(requireSection(sections, SECTION_AREAS)),
  };
}

function sumTuple4(tuple: readonly [number, number, number, number]): number {
  return tuple[0] + tuple[1] + tuple[2] + tuple[3];
}

function collectRectTiles(
  anchorX: number,
  anchorY: number,
  width: number,
  depth: number,
): number[] {
  const tiles: number[] = [];
  for (let dy = 0; dy < depth; dy += 1) {
    const rowBase = (anchorY + dy) * VISIT_SNAPSHOT_GRID_SIZE;
    for (let dx = 0; dx < width; dx += 1) {
      tiles.push(rowBase + anchorX + dx);
    }
  }
  return tiles;
}

function extractSaveGridLayers(save: CitySaveData): {
  zones: Uint8Array;
  densityCaps: Uint8Array;
  clearedForest: Uint8Array;
} {
  const zones = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  const densityCaps = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  for (const patch of save.zonePatches) {
    const end = Math.min(VISIT_SNAPSHOT_TILE_COUNT, patch.start + patch.count);
    zones.fill(encodeZoneType(patch.zone), patch.start, end);
    densityCaps.fill(encodeDensityTier(patch.densityCap), patch.start, end);
  }
  const clearedForest = new Uint8Array(VISIT_SNAPSHOT_TILE_COUNT);
  for (const run of save.clearedForestRuns ?? []) {
    const end = Math.min(VISIT_SNAPSHOT_TILE_COUNT, run.start + run.count);
    clearedForest.fill(1, run.start, end);
  }
  return { zones, densityCaps, clearedForest };
}

interface SatisfactionAccumulator {
  population: number;
  weightedSat: number;
  satPop: number;
  houseSatSum: number;
  houseCount: number;
}

function resolveSnapshotSatisfactionTier(
  meta: VisitSnapshotMeta,
  acc: SatisfactionAccumulator,
): number {
  if (meta.satisfactionTier !== undefined) {
    assertVisitRangeInt(meta.satisfactionTier, 0, 4, 'meta.satisfactionTier');
    return meta.satisfactionTier;
  }
  const baseScore = BALANCE_CONFIG_V1.growth.satisfaction.baseScore;
  let avgScore = baseScore;
  if (acc.satPop > 0) {
    avgScore = floorDiv(acc.weightedSat, acc.satPop);
  } else if (acc.houseCount > 0) {
    avgScore = floorDiv(acc.houseSatSum, acc.houseCount);
  }
  return getSatisfactionTier(avgScore, BALANCE_CONFIG_V1);
}

function recordResidentialStats(
  acc: SatisfactionAccumulator,
  building: CitySaveData['buildings'][number],
  people: number,
  runtime: BuildingRuntimeState | undefined,
): void {
  acc.population += people;
  if (building.status === 'constructing') return;
  const sat = runtime?.satisfaction ?? BALANCE_CONFIG_V1.growth.satisfaction.baseScore;
  acc.weightedSat += sat * people;
  acc.satPop += people;
  acc.houseSatSum += sat;
  acc.houseCount += 1;
}

function toVisitBuildingRecord(
  b: CitySaveData['buildings'][number],
  stars: number,
  people: number,
): VisitBuildingRecord {
  return {
    id: b.id,
    type: b.type,
    category: b.category,
    variant: b.variant,
    styleSeed: b.styleSeed,
    anchorX: b.anchorX,
    anchorY: b.anchorY,
    width: b.width,
    height: b.depth,
    stars,
    density: b.density,
    residentsOrJobs: people,
  };
}

function extractSaveBuildingsAndFarms(
  save: CitySaveData,
  meta: VisitSnapshotMeta,
): {
  buildings: VisitBuildingRecord[];
  farms: VisitFarmRecord[];
  population: number;
  satisfactionTier: number;
} {
  const runtimeById = new Map<number, BuildingRuntimeState>();
  for (const rt of save.buildingRuntime ?? []) {
    runtimeById.set(rt.buildingId, rt);
  }
  const buildings: VisitBuildingRecord[] = [];
  const farms: VisitFarmRecord[] = [];
  const acc: SatisfactionAccumulator = {
    population: 0,
    weightedSat: 0,
    satPop: 0,
    houseSatSum: 0,
    houseCount: 0,
  };

  for (const b of save.buildings) {
    const rt = runtimeById.get(b.id);
    const stars = rt?.visualStars ?? b.stars;
    if (b.type === 'agricultural') {
      farms.push({
        id: b.id,
        category: b.category,
        variant: b.variant,
        anchorX: b.anchorX,
        anchorY: b.anchorY,
        width: b.width,
        height: b.depth,
        stars,
      });
      continue;
    }
    const isRes = b.type === 'residential';
    const people = isRes ? sumTuple4(b.residentsByEdu) : sumTuple4(b.jobsByStars);
    if (isRes) recordResidentialStats(acc, b, people, rt);
    buildings.push(toVisitBuildingRecord(b, stars, people));
  }

  return {
    buildings,
    farms,
    population: acc.population,
    satisfactionTier: resolveSnapshotSatisfactionTier(meta, acc),
  };
}

function extractSaveFacilitiesAndAreas(save: CitySaveData): {
  facilities: VisitFacilityRecord[];
  areas: VisitAreaRecord[];
} {
  const facilities: VisitFacilityRecord[] = [];
  const areas: VisitAreaRecord[] = [];
  for (const obj of save.objects) {
    if (obj.kind === 'park' || obj.kind === 'waste_site') {
      const tiles = collectRectTiles(obj.anchorX, obj.anchorY, obj.width, obj.depth);
      const areaKind: VisitAreaKind = obj.kind === 'park' ? 'park' : 'waste';
      const variant =
        areaKind === 'park'
          ? classifyParkVariant(tiles.length, false)
          : classifyWasteSiteVariant(tiles.length);
      areas.push({ kind: areaKind, tiles, variant });
      continue;
    }
    facilities.push({
      id: obj.id,
      kind: obj.kind,
      level: obj.level,
      anchorX: obj.anchorX,
      anchorY: obj.anchorY,
      width: obj.width,
      height: obj.depth,
      ...(obj.subtype.length > 0 ? { subtype: obj.subtype } : {}),
    });
  }
  return { facilities, areas };
}

/**
 * 从完整存档提取严格只读的参观快照外观数据。
 * 绝不导出资金、税率、账本、岗位分配表、模拟队列、在建工程或任何自由文本。
 */
export function buildVisitSnapshotFromSave(
  save: CitySaveData,
  meta: VisitSnapshotMeta,
): VisitSnapshotData {
  assertVisitRangeInt(meta.level, 1, 10, 'meta.level');
  encodeClimate(meta.climate);
  const { zones, densityCaps, clearedForest } = extractSaveGridLayers(save);
  const { buildings, farms, population, satisfactionTier } = extractSaveBuildingsAndFarms(
    save,
    meta,
  );
  const { facilities, areas } = extractSaveFacilitiesAndAreas(save);

  return {
    gridSize: VISIT_SNAPSHOT_GRID_SIZE,
    level: meta.level,
    population,
    satisfactionTier,
    simTime: save.header.simTime,
    climate: meta.climate,
    zones,
    densityCaps,
    clearedForest,
    buildings,
    farms,
    roads: save.roads.map((road) => ({
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: [...road.tiles],
    })),
    junctions: (save.intersections ?? []).map((item, idx) => ({
      id: idx + 1,
      kind: item.kind,
      tiles: [item.tileIndex],
    })),
    rails: save.rails.map((rail) => ({
      id: rail.id,
      tiles: [...rail.tiles],
    })),
    facilities,
    areas,
  };
}
