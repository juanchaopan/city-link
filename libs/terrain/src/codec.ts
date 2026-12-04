import { gunzipSync, gzipSync } from 'fflate';

/** 地形二进制文件格式版本。 */
export const TERRAIN_FORMAT_VERSION = 1;

/** 当前地形生成算法版本号。 */
export const TERRAIN_VERSION = 1;

/** 地形二进制文件头固定字节数。 */
export const TERRAIN_HEADER_BYTES = 32;

/** 一座城市的地图边长，单位是格。 */
export const MAP_SIZE = 256;

/** 地形的高度层数（取值 0..4）。 */
export const HEIGHT_LEVELS = 5;

/** 地图分块绘制时的块边长，单位是格。 */
export const CHUNK_SIZE = 16;

/** 单个地区的网格边长（4×4 = 16 个位置）。 */
export const REGION_GRID_SIZE = 4;

/** 单个地区包含的位置总数。 */
export const SLOTS_PER_REGION = REGION_GRID_SIZE * REGION_GRID_SIZE;

/** 一层坡所占的格数。 */
export const SLOPE_RUN_TILES = 1;

/** 通航河道标准宽度，单位是格。 */
export const NAVIGABLE_RIVER_WIDTH = 5;

/** 跨河桥梁允许的最大跨度，单位是格。 */
export const MAX_BRIDGE_SPAN = 8;

/** 通航河沿线相邻可架桥点允许的最大间隔，单位是格。 */
export const MAX_BRIDGEABLE_GAP = 24;

/** 城市纯平地可建面积保底万分比（6000 = 60%）。 */
export const MIN_BUILDABLE_RATIO_BPS = 6000;

/** 共享边连续可建地段保底长度，单位是格。 */
export const MIN_SHARED_EDGE_BUILDABLE_SPAN = 24;

/** 地表水体编码：无水体（陆地）。 */
export const WATER_NONE = 0;
/** 地表水体编码：河流。 */
export const WATER_RIVER = 1;
/** 地表水体编码：湖泊。 */
export const WATER_LAKE = 2;
/** 地表水体编码：海洋。 */
export const WATER_SEA = 3;

/** 矿种编码：无矿。 */
export const MINERAL_NONE = 0;
/** 矿种编码：石材。 */
export const MINERAL_STONE = 1;
/** 矿种编码：煤炭。 */
export const MINERAL_COAL = 2;
/** 矿种编码：铁矿。 */
export const MINERAL_IRON = 3;
/** 矿种编码：铜矿。 */
export const MINERAL_COPPER = 4;
/** 矿种编码：稀有矿。 */
export const MINERAL_RARE = 5;
/** 矿种编码：混合矿。 */
export const MINERAL_MIXED = 6;

/** 气候编码：寒冷。 */
export const CLIMATE_COLD = 0;
/** 气候编码：温和。 */
export const CLIMATE_TEMPERATE = 1;
/** 气候编码：炎热。 */
export const CLIMATE_HOT = 2;

/** 城市四条边界的固定顺序。 */
export const EDGE_DIRECTIONS = ['N', 'E', 'S', 'W'] as const;

/** 气候带标识。 */
export type Climate = 'cold' | 'temperate' | 'hot';

/** 城市边界方向。 */
export type EdgeDirection = (typeof EDGE_DIRECTIONS)[number];

/** 单条边界上的连续可建区间（含起止格坐标）。 */
export interface EdgeBuildableSpan {
  start: number;
  end: number;
}

/** 城市四条边界的可建区间摘要。 */
export type EdgeBuildableSummary = Record<EdgeDirection, EdgeBuildableSpan[]>;

/** 位置地理特征标志。 */
export interface SlotTerrainFlags {
  coastal: boolean;
  gateway: boolean;
  confluence: boolean;
  inland: boolean;
}

/** CTLN v1 二进制文件头。 */
export interface TerrainHeader {
  formatVersion: number;
  mapSize: number;
  heightLevels: number;
  slopeRun: number;
  riverWidth: number;
  climate: Climate;
  seed: number;
  salt: number;
  terrainScore: number;
  mineralArea: number;
  flags: SlotTerrainFlags;
  terrainVersion: number;
}

/** 解码后的完整城市地形数据。 */
export interface TerrainData {
  header: TerrainHeader;
  heights: Uint8Array;
  surface: Uint8Array;
  navigableBits: Uint8Array;
  edgeBuildableBits: Uint8Array;
}

/** 地形预览与入库所需的轻量摘要。 */
export interface TerrainSummary {
  hasMountain: boolean;
  hasForest: boolean;
  hasNavigableRiver: boolean;
  mineralArea: number;
  terrainScore: number;
}

const MAGIC_0 = 0x43; // 'C'
const MAGIC_1 = 0x54; // 'T'
const MAGIC_2 = 0x4c; // 'L'
const MAGIC_3 = 0x4e; // 'N'

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const GZIP_MIN_BYTES = 18;
const MAX_MAP_SIZE = 256;
const MIN_MAP_SIZE = 8;
const MAX_HEIGHT_LEVELS = 16;
const MAX_COMPRESSED_BYTES = 262_144;
const MAX_RAW_BYTES = 262_144;

/** 气候标识转二进制编码。 */
export function climateToCode(climate: Climate): number {
  if (climate === 'cold') return CLIMATE_COLD;
  if (climate === 'hot') return CLIMATE_HOT;
  return CLIMATE_TEMPERATE;
}

/** 二进制编码转气候标识，非法值抛错。 */
export function codeToClimate(code: number): Climate {
  if (code === CLIMATE_COLD) return 'cold';
  if (code === CLIMATE_TEMPERATE) return 'temperate';
  if (code === CLIMATE_HOT) return 'hot';
  throw new Error(`Invalid terrain climate code: ${String(code)}`);
}

/** 位置标志转单字节位掩码。 */
export function flagsToByte(flags: SlotTerrainFlags): number {
  return (
    (flags.coastal ? 1 : 0) |
    (flags.gateway ? 2 : 0) |
    (flags.confluence ? 4 : 0) |
    (flags.inland ? 8 : 0)
  );
}

/** 单字节位掩码转位置标志。 */
export function byteToFlags(byte: number): SlotTerrainFlags {
  return {
    coastal: (byte & 1) !== 0,
    gateway: (byte & 2) !== 0,
    confluence: (byte & 4) !== 0,
    inland: (byte & 8) !== 0,
  };
}

/** 将水体、森林与矿种编码为单字节地表值。 */
export function encodeSurfaceByte(water: number, forest: boolean, mineral: number): number {
  const waterBits = water & 3;
  if (waterBits !== WATER_NONE) return waterBits;
  return (forest ? 4 : 0) | ((mineral & 7) << 3);
}

/** 解码地表字节的水体类型（0=陆，1=河，2=湖，3=海）。 */
export function decodeSurfaceWater(surfaceByte: number): number {
  return surfaceByte & 3;
}

/** 判断地表字节是否为陆地森林格。 */
export function isSurfaceForest(surfaceByte: number): boolean {
  return (surfaceByte & 3) === WATER_NONE && (surfaceByte & 4) !== 0;
}

/** 解码地表字节的矿种编号（水体格恒返回 0）。 */
export function decodeSurfaceMineral(surfaceByte: number): number {
  if ((surfaceByte & 3) !== WATER_NONE) return MINERAL_NONE;
  return (surfaceByte >> 3) & 7;
}

/** 查询指定格是否为通航河道（LSB-first 位图）。 */
export function isNavigableTile(
  navigableBits: Uint8Array,
  mapSize: number,
  x: number,
  y: number,
): boolean {
  if (x < 0 || x >= mapSize || y < 0 || y >= mapSize) return false;
  const idx = y * mapSize + x;
  return ((navigableBits[idx >> 3] ?? 0) & (1 << (idx & 7))) !== 0;
}

/** 查询指定边界上的某格是否可建（四边顺序 N/E/S/W，LSB-first 位图）。 */
export function isEdgeCellBuildable(
  edgeBuildableBits: Uint8Array,
  side: EdgeDirection,
  cell: number,
  mapSize = MAP_SIZE,
): boolean {
  if (cell < 0 || cell >= mapSize) return false;
  const sideIdx = EDGE_DIRECTIONS.indexOf(side);
  const bitIdx = sideIdx * mapSize + cell;
  return ((edgeBuildableBits[bitIdx >> 3] ?? 0) & (1 << (bitIdx & 7))) !== 0;
}

/** 将逐格通航字节数组打包为 LSB-first 位图。 */
export function packNavigableBits(navigableBytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(navigableBytes.length >> 3);
  for (let i = 0; i < navigableBytes.length; i++) {
    if ((navigableBytes[i] ?? 0) !== 0) {
      const byteIdx = i >> 3;
      out[byteIdx] = (out[byteIdx] ?? 0) | (1 << (i & 7));
    }
  }
  return out;
}

/** 将 LSB-first 通航位图解包为逐格 0/1 字节数组。 */
export function unpackNavigableBits(navigableBits: Uint8Array, tileCount: number): Uint8Array {
  const out = new Uint8Array(tileCount);
  for (let i = 0; i < tileCount; i++) {
    if (((navigableBits[i >> 3] ?? 0) & (1 << (i & 7))) !== 0) {
      out[i] = 1;
    }
  }
  return out;
}

/** 计算给定地图尺寸下 CTLN v1 未压缩二进制总字节数。 */
export function terrainRawByteLength(mapSize: number): number {
  const v = mapSize + 1;
  const tileCount = mapSize * mapSize;
  const navBytes = tileCount >> 3;
  const edgeBytes = (mapSize >> 3) * 4;
  return TERRAIN_HEADER_BYTES + v * v + tileCount + navBytes + edgeBytes;
}

function validateDimensions(header: TerrainHeader): void {
  if (
    header.mapSize < MIN_MAP_SIZE ||
    header.mapSize > MAX_MAP_SIZE ||
    (header.mapSize & 7) !== 0
  ) {
    throw new Error(`Invalid terrain mapSize: ${String(header.mapSize)}`);
  }
  if (header.riverWidth < 1 || header.riverWidth > header.mapSize) {
    throw new Error(`Invalid terrain riverWidth: ${String(header.riverWidth)}`);
  }
}

function validateHeaderValues(header: TerrainHeader): void {
  if (header.formatVersion !== TERRAIN_FORMAT_VERSION) {
    throw new Error(`Unsupported terrain formatVersion: ${String(header.formatVersion)}`);
  }
  validateDimensions(header);
  if (header.heightLevels < 2 || header.heightLevels > MAX_HEIGHT_LEVELS) {
    throw new Error(`Invalid terrain heightLevels: ${String(header.heightLevels)}`);
  }
  if (header.slopeRun < 1 || header.slopeRun > 4) {
    throw new Error(`Invalid terrain slopeRun: ${String(header.slopeRun)}`);
  }
}

function validateSectionLengths(data: TerrainData): void {
  const n = data.header.mapSize;
  const expectedHeights = (n + 1) * (n + 1);
  const expectedTiles = n * n;
  const expectedNav = expectedTiles >> 3;
  const expectedEdge = (n >> 3) * 4;
  if (data.heights.length !== expectedHeights) {
    throw new Error(`Invalid heights length: ${String(data.heights.length)}`);
  }
  if (data.surface.length !== expectedTiles) {
    throw new Error(`Invalid surface length: ${String(data.surface.length)}`);
  }
  if (data.navigableBits.length !== expectedNav) {
    throw new Error(`Invalid navigableBits length: ${String(data.navigableBits.length)}`);
  }
  if (data.edgeBuildableBits.length !== expectedEdge) {
    throw new Error(`Invalid edgeBuildableBits length: ${String(data.edgeBuildableBits.length)}`);
  }
}

function validateHeightValues(heights: Uint8Array, heightLevels: number): void {
  for (const level of heights) {
    if (level >= heightLevels) {
      throw new Error(`Terrain height out of range: ${String(level)} >= ${String(heightLevels)}`);
    }
  }
}

function writeHeader(view: DataView, out: Uint8Array, header: TerrainHeader): void {
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;
  view.setUint16(4, header.formatVersion, true);
  view.setUint16(6, header.mapSize, true);
  view.setUint8(8, header.heightLevels);
  view.setUint8(9, header.slopeRun);
  view.setUint8(10, header.riverWidth);
  view.setUint8(11, climateToCode(header.climate));
  view.setUint32(12, header.seed >>> 0, true);
  view.setUint32(16, header.salt >>> 0, true);
  view.setUint16(20, header.terrainScore & 0xffff, true);
  view.setUint16(22, header.mineralArea & 0xffff, true);
  view.setUint8(24, flagsToByte(header.flags));
  view.setUint16(25, header.terrainVersion & 0xffff, true);
  out.fill(0, 27, TERRAIN_HEADER_BYTES);
}

function readHeader(bytes: Uint8Array): TerrainHeader {
  if (bytes.byteLength < TERRAIN_HEADER_BYTES) {
    throw new Error(`Terrain payload truncated: ${String(bytes.byteLength)} bytes`);
  }
  if (
    bytes[0] !== MAGIC_0 ||
    bytes[1] !== MAGIC_1 ||
    bytes[2] !== MAGIC_2 ||
    bytes[3] !== MAGIC_3
  ) {
    throw new Error('Invalid terrain magic header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header: TerrainHeader = {
    formatVersion: view.getUint16(4, true),
    mapSize: view.getUint16(6, true),
    heightLevels: view.getUint8(8),
    slopeRun: view.getUint8(9),
    riverWidth: view.getUint8(10),
    climate: codeToClimate(view.getUint8(11)),
    seed: view.getUint32(12, true),
    salt: view.getUint32(16, true),
    terrainScore: view.getUint16(20, true),
    mineralArea: view.getUint16(22, true),
    flags: byteToFlags(view.getUint8(24)),
    terrainVersion: view.getUint16(25, true),
  };
  validateHeaderValues(header);
  return header;
}

/** 将地形结构打包为未压缩 CTLN v1 二进制字节流。 */
export function packTerrainRaw(data: TerrainData): Uint8Array {
  validateHeaderValues(data.header);
  validateSectionLengths(data);
  validateHeightValues(data.heights, data.header.heightLevels);

  const totalBytes = terrainRawByteLength(data.header.mapSize);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  writeHeader(view, out, data.header);

  let offset = TERRAIN_HEADER_BYTES;
  out.set(data.heights, offset);
  offset += data.heights.length;
  out.set(data.surface, offset);
  offset += data.surface.length;
  out.set(data.navigableBits, offset);
  offset += data.navigableBits.length;
  out.set(data.edgeBuildableBits, offset);
  return out;
}

/** 从未压缩 CTLN v1 二进制字节流解包并校验地形数据。 */
export function unpackTerrainRaw(bytes: Uint8Array): TerrainData {
  const header = readHeader(bytes);
  const expectedTotal = terrainRawByteLength(header.mapSize);
  if (bytes.byteLength !== expectedTotal) {
    throw new Error(
      `Invalid terrain raw byte length: got ${String(bytes.byteLength)}, expected ${String(expectedTotal)}`,
    );
  }

  const v = header.mapSize + 1;
  const hLen = v * v;
  const sLen = header.mapSize * header.mapSize;
  const navLen = sLen >> 3;
  const edgeLen = (header.mapSize >> 3) * 4;

  let offset = TERRAIN_HEADER_BYTES;
  const heights = bytes.slice(offset, offset + hLen);
  offset += hLen;
  const surface = bytes.slice(offset, offset + sLen);
  offset += sLen;
  const navigableBits = bytes.slice(offset, offset + navLen);
  offset += navLen;
  const edgeBuildableBits = bytes.slice(offset, offset + edgeLen);

  validateHeightValues(heights, header.heightLevels);
  return { header, heights, surface, navigableBits, edgeBuildableBits };
}

/** 打包并同步 gzip 压缩为确定性 `.bin.gz` 字节流（mtime 固定为 0）。 */
export function encodeTerrain(data: TerrainData): Uint8Array {
  const raw = packTerrainRaw(data);
  return gzipSync(raw, { mtime: 0 });
}

/** 解压 `.bin.gz` 字节流并执行严格边界、长度、魔数与版本校验。 */
export function decodeTerrain(gzBytes: Uint8Array): TerrainData {
  if (gzBytes.byteLength < GZIP_MIN_BYTES || gzBytes.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error(`Invalid compressed terrain size: ${String(gzBytes.byteLength)}`);
  }
  if (gzBytes[0] !== GZIP_MAGIC_0 || gzBytes[1] !== GZIP_MAGIC_1) {
    throw new Error('Invalid gzip header');
  }
  const view = new DataView(gzBytes.buffer, gzBytes.byteOffset, gzBytes.byteLength);
  const declaredSize = view.getUint32(gzBytes.byteLength - 4, true);
  if (declaredSize < TERRAIN_HEADER_BYTES || declaredSize > MAX_RAW_BYTES) {
    throw new Error(`Invalid uncompressed terrain size in gzip trailer: ${String(declaredSize)}`);
  }

  const outBuf = new Uint8Array(declaredSize + 1);
  const raw = gunzipSync(gzBytes, { out: outBuf });
  if (raw.byteLength !== declaredSize) {
    throw new Error(
      `Decompressed terrain size mismatch: got ${String(raw.byteLength)}, declared ${String(declaredSize)}`,
    );
  }
  return unpackTerrainRaw(raw);
}

function extractSideSpans(
  edgeBuildableBits: Uint8Array,
  side: EdgeDirection,
  mapSize: number,
): EdgeBuildableSpan[] {
  const spans: EdgeBuildableSpan[] = [];
  let runStart = -1;
  for (let cell = 0; cell < mapSize; cell++) {
    const buildable = isEdgeCellBuildable(edgeBuildableBits, side, cell, mapSize);
    if (buildable && runStart < 0) {
      runStart = cell;
    } else if (!buildable && runStart >= 0) {
      spans.push({ start: runStart, end: cell - 1 });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    spans.push({ start: runStart, end: mapSize - 1 });
  }
  return spans;
}

/** 按 N/E/S/W 四条边提取连续可建区间摘要（起止格坐标均包含）。 */
export function extractEdgeSpans(
  edgeBuildableBits: Uint8Array,
  mapSize = MAP_SIZE,
): EdgeBuildableSummary {
  return {
    N: extractSideSpans(edgeBuildableBits, 'N', mapSize),
    E: extractSideSpans(edgeBuildableBits, 'E', mapSize),
    S: extractSideSpans(edgeBuildableBits, 'S', mapSize),
    W: extractSideSpans(edgeBuildableBits, 'W', mapSize),
  };
}

/** 快速统计地形预览摘要：山地、森林、通航河、矿产面积与综合评分。 */
export function computeTerrainSummary(data: TerrainData): TerrainSummary {
  const mountainThreshold = Math.max(1, data.header.heightLevels - 2);
  let hasMountain = false;
  for (const level of data.heights) {
    if (level >= mountainThreshold) {
      hasMountain = true;
      break;
    }
  }

  let hasForest = false;
  let mineralArea = 0;
  for (const tile of data.surface) {
    if (isSurfaceForest(tile)) hasForest = true;
    if (decodeSurfaceMineral(tile) !== MINERAL_NONE) mineralArea++;
  }

  let hasNavigableRiver = false;
  for (const byte of data.navigableBits) {
    if (byte !== 0) {
      hasNavigableRiver = true;
      break;
    }
  }

  return {
    hasMountain,
    hasForest,
    hasNavigableRiver,
    mineralArea,
    terrainScore: data.header.terrainScore,
  };
}
