import { describe, expect, it } from 'vitest';
import {
  CHUNK_SIZE,
  CLIMATE_COLD,
  CLIMATE_HOT,
  CLIMATE_TEMPERATE,
  EDGE_DIRECTIONS,
  HEIGHT_LEVELS,
  MAP_SIZE,
  MAX_BRIDGE_SPAN,
  MAX_BRIDGEABLE_GAP,
  MINERAL_COAL,
  MINERAL_IRON,
  MINERAL_MIXED,
  MINERAL_NONE,
  MINERAL_STONE,
  MIN_BUILDABLE_RATIO_BPS,
  MIN_SHARED_EDGE_BUILDABLE_SPAN,
  NAVIGABLE_RIVER_WIDTH,
  REGION_GRID_SIZE,
  SLOPE_RUN_TILES,
  SLOTS_PER_REGION,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_HEADER_BYTES,
  TERRAIN_VERSION,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
  byteToFlags,
  climateToCode,
  codeToClimate,
  computeTerrainSummary,
  decodeSurfaceMineral,
  decodeSurfaceWater,
  decodeTerrain,
  encodeSurfaceByte,
  encodeTerrain,
  extractEdgeSpans,
  flagsToByte,
  isEdgeCellBuildable,
  isNavigableTile,
  isSurfaceForest,
  packNavigableBits,
  packTerrainRaw,
  terrainRawByteLength,
  unpackNavigableBits,
  unpackTerrainRaw,
} from './codec';
import type { TerrainData } from './codec';

function createSyntheticTerrain(mapSize = 16): TerrainData {
  const v = mapSize + 1;
  const tileCount = mapSize * mapSize;
  const heights = new Uint8Array(v * v);
  const surface = new Uint8Array(tileCount);
  const navigableBytes = new Uint8Array(tileCount);
  const edgeBuildableBits = new Uint8Array((mapSize >> 3) * 4);

  heights[0] = 0;
  heights[v + 1] = 1;
  heights[2 * v + 2] = 3;
  heights[3 * v + 3] = 4;

  surface[0] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
  surface[1] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
  surface[2] = encodeSurfaceByte(WATER_NONE, false, MINERAL_IRON);
  surface[3] = encodeSurfaceByte(WATER_NONE, true, MINERAL_COAL);
  surface[4] = encodeSurfaceByte(WATER_LAKE, true, MINERAL_STONE);
  surface[5] = encodeSurfaceByte(WATER_SEA, false, MINERAL_MIXED);

  navigableBytes[0] = 1;
  navigableBytes[mapSize + 5] = 1;

  // N 边设置 [2..5] 与 [10..15] 两段可建区间
  for (const cell of [2, 3, 4, 5, 10, 11, 12, 13, 14, 15]) {
    edgeBuildableBits[cell >> 3] = (edgeBuildableBits[cell >> 3] ?? 0) | (1 << (cell & 7));
  }
  // E 边设置 [0..3]
  for (let cell = 0; cell <= 3; cell++) {
    const bitIdx = mapSize + cell;
    edgeBuildableBits[bitIdx >> 3] = (edgeBuildableBits[bitIdx >> 3] ?? 0) | (1 << (bitIdx & 7));
  }

  return {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'cold',
      seed: 0x1234abcd,
      salt: 0x89abcdef,
      terrainScore: 742,
      mineralArea: 2,
      flags: { coastal: true, gateway: false, confluence: true, inland: false },
      terrainVersion: TERRAIN_VERSION,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navigableBytes),
    edgeBuildableBits,
  };
}

describe('地形常量与编解码辅助', () => {
  it('核心定型常量与 256 格二进制总长度符合设计稿 4.1 节', () => {
    expect(TERRAIN_FORMAT_VERSION).toBe(1);
    expect(TERRAIN_VERSION).toBe(1);
    expect(TERRAIN_HEADER_BYTES).toBe(32);
    expect(MAP_SIZE).toBe(256);
    expect(HEIGHT_LEVELS).toBe(5);
    expect(CHUNK_SIZE).toBe(16);
    expect(REGION_GRID_SIZE).toBe(4);
    expect(SLOTS_PER_REGION).toBe(16);
    expect(SLOPE_RUN_TILES).toBe(1);
    expect(NAVIGABLE_RIVER_WIDTH).toBe(5);
    expect(MAX_BRIDGE_SPAN).toBe(8);
    expect(MAX_BRIDGEABLE_GAP).toBe(24);
    expect(MIN_BUILDABLE_RATIO_BPS).toBe(6000);
    expect(MIN_SHARED_EDGE_BUILDABLE_SPAN).toBe(24);
    expect(EDGE_DIRECTIONS).toEqual(['N', 'E', 'S', 'W']);
    expect(terrainRawByteLength(256)).toBe(139_937);
  });

  it('气候与标志位转换准确', () => {
    expect(climateToCode('cold')).toBe(CLIMATE_COLD);
    expect(climateToCode('temperate')).toBe(CLIMATE_TEMPERATE);
    expect(climateToCode('hot')).toBe(CLIMATE_HOT);
    expect(codeToClimate(CLIMATE_COLD)).toBe('cold');
    expect(codeToClimate(CLIMATE_TEMPERATE)).toBe('temperate');
    expect(codeToClimate(CLIMATE_HOT)).toBe('hot');
    expect(() => codeToClimate(9)).toThrow();

    const flags = { coastal: true, gateway: true, confluence: false, inland: false };
    expect(flagsToByte(flags)).toBe(3);
    expect(byteToFlags(3)).toEqual(flags);
  });

  it('地表字节位段编解码符合规范且水体屏蔽森林与矿产', () => {
    const landForestIron = encodeSurfaceByte(WATER_NONE, true, MINERAL_IRON);
    expect(decodeSurfaceWater(landForestIron)).toBe(WATER_NONE);
    expect(isSurfaceForest(landForestIron)).toBe(true);
    expect(decodeSurfaceMineral(landForestIron)).toBe(MINERAL_IRON);

    const waterMasked = encodeSurfaceByte(WATER_LAKE, true, MINERAL_MIXED);
    expect(waterMasked).toBe(WATER_LAKE);
    expect(decodeSurfaceWater(waterMasked)).toBe(WATER_LAKE);
    expect(isSurfaceForest(waterMasked)).toBe(false);
    expect(decodeSurfaceMineral(waterMasked)).toBe(MINERAL_NONE);
  });

  it('通航位图与边界可建位图支持精确查询与区间提取', () => {
    const data = createSyntheticTerrain(16);
    expect(isNavigableTile(data.navigableBits, 16, 0, 0)).toBe(true);
    expect(isNavigableTile(data.navigableBits, 16, 5, 1)).toBe(true);
    expect(isNavigableTile(data.navigableBits, 16, 1, 0)).toBe(false);
    expect(isNavigableTile(data.navigableBits, 16, -1, 0)).toBe(false);
    expect(isNavigableTile(data.navigableBits, 16, 16, 0)).toBe(false);

    const unpackedNav = unpackNavigableBits(data.navigableBits, 256);
    expect(unpackedNav[0]).toBe(1);
    expect(unpackedNav[21]).toBe(1);
    expect(unpackedNav[2]).toBe(0);

    expect(isEdgeCellBuildable(data.edgeBuildableBits, 'N', 2, 16)).toBe(true);
    expect(isEdgeCellBuildable(data.edgeBuildableBits, 'N', 6, 16)).toBe(false);
    expect(isEdgeCellBuildable(data.edgeBuildableBits, 'N', -1, 16)).toBe(false);
    expect(isEdgeCellBuildable(data.edgeBuildableBits, 'E', 0, 16)).toBe(true);

    const spans = extractEdgeSpans(data.edgeBuildableBits, 16);
    expect(spans).toEqual({
      N: [
        { start: 2, end: 5 },
        { start: 10, end: 15 },
      ],
      E: [{ start: 0, end: 3 }],
      S: [],
      W: [],
    });
  });

  it('摘要统计正确识别山地、森林、通航河、矿产面积与评分', () => {
    const data = createSyntheticTerrain(16);
    expect(computeTerrainSummary(data)).toEqual({
      hasMountain: true,
      hasForest: true,
      hasNavigableRiver: true,
      mineralArea: 2,
      terrainScore: 742,
    });

    const plain: TerrainData = {
      ...data,
      heights: new Uint8Array(17 * 17).fill(1),
      surface: new Uint8Array(16 * 16),
      navigableBits: new Uint8Array(32),
    };
    expect(computeTerrainSummary(plain)).toEqual({
      hasMountain: false,
      hasForest: false,
      hasNavigableRiver: false,
      mineralArea: 0,
      terrainScore: 742,
    });
  });
});

describe('CTLN v1 二进制与 gzip 编解码', () => {
  it('原始打包与解包往返逐字节一致，保留字节严格置 0', () => {
    const data = createSyntheticTerrain(16);
    const raw = packTerrainRaw(data);
    expect(raw.byteLength).toBe(terrainRawByteLength(16));
    expect(Array.from(raw.slice(27, 32))).toEqual([0, 0, 0, 0, 0]);

    const unpacked = unpackTerrainRaw(raw);
    expect(unpacked.header).toEqual(data.header);
    expect(unpacked.heights).toEqual(data.heights);
    expect(unpacked.surface).toEqual(data.surface);
    expect(unpacked.navigableBits).toEqual(data.navigableBits);
    expect(unpacked.edgeBuildableBits).toEqual(data.edgeBuildableBits);

    const repacked = packTerrainRaw(unpacked);
    expect(repacked).toEqual(raw);
  });

  it('gzip 压缩与解压往返一致且两次编码逐字节确定', () => {
    const data = createSyntheticTerrain(16);
    const gz1 = encodeTerrain(data);
    const gz2 = encodeTerrain(data);
    expect(gz1).toEqual(gz2);

    const decoded = decodeTerrain(gz1);
    expect(decoded.header).toEqual(data.header);
    expect(decoded.heights).toEqual(data.heights);
    expect(decoded.surface).toEqual(data.surface);
    expect(decoded.navigableBits).toEqual(data.navigableBits);
    expect(decoded.edgeBuildableBits).toEqual(data.edgeBuildableBits);
  });

  it('非法魔数、不支持版本、截断、超界高度与畸形 gzip 均抛错', () => {
    const data = createSyntheticTerrain(16);
    const raw = packTerrainRaw(data);

    const badMagic = raw.slice();
    badMagic[0] = 0x58;
    expect(() => unpackTerrainRaw(badMagic)).toThrow(/magic/i);

    const badVersion = raw.slice();
    new DataView(badVersion.buffer).setUint16(4, 2, true);
    expect(() => unpackTerrainRaw(badVersion)).toThrow(/formatVersion/i);

    const truncated = raw.slice(0, raw.byteLength - 1);
    expect(() => unpackTerrainRaw(truncated)).toThrow(/byte length/i);

    const tooShort = raw.slice(0, 10);
    expect(() => unpackTerrainRaw(tooShort)).toThrow(/truncated/i);

    const badHeight = raw.slice();
    badHeight[TERRAIN_HEADER_BYTES] = HEIGHT_LEVELS;
    expect(() => unpackTerrainRaw(badHeight)).toThrow(/height out of range/i);

    const gz = encodeTerrain(data);
    expect(() => decodeTerrain(new Uint8Array(4))).toThrow(/compressed/i);

    const badGzipMagic = gz.slice();
    badGzipMagic[0] = 0x00;
    expect(() => decodeTerrain(badGzipMagic)).toThrow(/gzip header/i);

    // 伪造超大 ISIZE（防解压 OOM 炸弹）
    const spoofedHuge = gz.slice();
    new DataView(spoofedHuge.buffer).setUint32(spoofedHuge.byteLength - 4, 100_000_000, true);
    expect(() => decodeTerrain(spoofedHuge)).toThrow(/uncompressed/i);

    // 伪造偏小 ISIZE（触发解压实际长度不符校验）
    const spoofedSmall = gz.slice();
    new DataView(spoofedSmall.buffer).setUint32(spoofedSmall.byteLength - 4, 64, true);
    expect(() => decodeTerrain(spoofedSmall)).toThrow(/mismatch/i);
  });
});
