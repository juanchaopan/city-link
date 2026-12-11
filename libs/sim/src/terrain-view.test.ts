import { describe, expect, it } from 'vitest';
import {
  canPassTileInDirection,
  canTurnOnTile,
  decodeTerrainMineral,
  decodeTerrainWater,
  encodeTerrainSurfaceByte,
  getTileCorners,
  getTileShape,
  getTileSlopeVector,
  hasForestAt,
  isClearedForestBit,
  isCutAndFillSlope,
  isFlatTile,
  isInTerrainBounds,
  isLakeOrSeaAt,
  isLakeOrSeaSurface,
  isRiverAt,
  isRiverSurface,
  isSaddleTile,
  isSlopeTile,
  isTerrainSurfaceForest,
  isWaterAt,
  isWaterSurface,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  TILE_SHAPE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function makeTerrain(size = 8): SimTerrainView {
  return {
    size,
    heights: new Uint8Array((size + 1) * (size + 1)),
    surface: new Uint8Array(size * size),
  };
}

function setTileCorners(
  terrain: SimTerrainView,
  x: number,
  y: number,
  corners: { nw: number; ne: number; se: number; sw: number },
): void {
  const v = terrain.size + 1;
  const i0 = y * v + x;
  terrain.heights[i0] = corners.nw;
  terrain.heights[i0 + 1] = corners.ne;
  terrain.heights[i0 + v + 1] = corners.se;
  terrain.heights[i0 + v] = corners.sw;
}

describe('terrain-view', () => {
  it('地表字节编解码与水体/森林/矿产判定与 libs/terrain 编码一致', () => {
    const land = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, false, TERRAIN_MINERAL.NONE);
    const forest = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, TERRAIN_MINERAL.NONE);
    const forestIron = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, TERRAIN_MINERAL.IRON);
    const river = encodeTerrainSurfaceByte(TERRAIN_SURFACE.RIVER, true, TERRAIN_MINERAL.COAL);
    const lake = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAKE, false, TERRAIN_MINERAL.NONE);
    const sea = encodeTerrainSurfaceByte(TERRAIN_SURFACE.SEA, false, TERRAIN_MINERAL.NONE);

    expect(land).toBe(0);
    expect(forest).toBe(TERRAIN_SURFACE.FOREST);
    expect(isWaterSurface(land)).toBe(false);
    expect(isTerrainSurfaceForest(forest)).toBe(true);
    expect(isTerrainSurfaceForest(forestIron)).toBe(true);
    expect(decodeTerrainMineral(forestIron)).toBe(TERRAIN_MINERAL.IRON);

    expect(decodeTerrainWater(river)).toBe(TERRAIN_SURFACE.RIVER);
    expect(isWaterSurface(river)).toBe(true);
    expect(isRiverSurface(river)).toBe(true);
    expect(isLakeOrSeaSurface(river)).toBe(false);
    expect(isTerrainSurfaceForest(river)).toBe(false);
    expect(decodeTerrainMineral(river)).toBe(TERRAIN_MINERAL.NONE);

    expect(isLakeOrSeaSurface(lake)).toBe(true);
    expect(isLakeOrSeaSurface(sea)).toBe(true);
    expect(isRiverSurface(lake)).toBe(false);
  });

  it('按索引水体与已清森林位图判定准确处理边界与清除状态', () => {
    const terrain = makeTerrain(8);
    const tForest = tileIndexOf(2, 3, 8);
    const tRiver = tileIndexOf(4, 3, 8);
    const tLake = tileIndexOf(5, 3, 8);
    const tSea = tileIndexOf(6, 3, 8);

    expect(tileXOf(tForest, 8)).toBe(2);
    expect(tileYOf(tForest, 8)).toBe(3);

    terrain.surface[tForest] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tRiver] = TERRAIN_SURFACE.RIVER;
    terrain.surface[tLake] = TERRAIN_SURFACE.LAKE;
    terrain.surface[tSea] = TERRAIN_SURFACE.SEA;

    const clearedBits = new Uint8Array(8);
    expect(hasForestAt(terrain, clearedBits, tForest)).toBe(true);
    expect(isClearedForestBit(clearedBits, tForest)).toBe(false);

    clearedBits[tForest >> 3] = (clearedBits[tForest >> 3] ?? 0) | (1 << (tForest & 7));
    expect(isClearedForestBit(clearedBits, tForest)).toBe(true);
    expect(hasForestAt(terrain, clearedBits, tForest)).toBe(false);

    expect(isWaterAt(terrain, tRiver)).toBe(true);
    expect(isRiverAt(terrain, tRiver)).toBe(true);
    expect(isLakeOrSeaAt(terrain, tRiver)).toBe(false);
    expect(isLakeOrSeaAt(terrain, tLake)).toBe(true);
    expect(isLakeOrSeaAt(terrain, tSea)).toBe(true);
    expect(isWaterAt(terrain, -1)).toBe(false);
    expect(isWaterAt(terrain, 999)).toBe(false);
    expect(hasForestAt(terrain, clearedBits, -1)).toBe(false);
  });

  it('精确区分平地、直坡、角坡、对角鞍形与高差超 1 的陡崖', () => {
    const terrain = makeTerrain(8);

    // 平地
    setTileCorners(terrain, 1, 1, { nw: 2, ne: 2, se: 2, sw: 2 });
    expect(getTileShape(terrain, 1, 1)).toBe(TILE_SHAPE.FLAT);
    expect(isFlatTile(terrain, 1, 1)).toBe(true);
    expect(isSlopeTile(terrain, 1, 1)).toBe(false);
    expect(isSaddleTile(terrain, 1, 1)).toBe(false);
    expect(getTileSlopeVector(terrain, 1, 1)).toEqual({ dx: 0, dy: 0 });

    // 直坡（东高西低）
    setTileCorners(terrain, 3, 1, { nw: 1, ne: 2, se: 2, sw: 1 });
    expect(getTileShape(terrain, 3, 1)).toBe(TILE_SHAPE.RAMP);
    expect(isSlopeTile(terrain, 3, 1)).toBe(true);
    expect(getTileSlopeVector(terrain, 3, 1)).toEqual({ dx: 2, dy: 0 });

    // 角坡（仅东南角高）
    setTileCorners(terrain, 5, 1, { nw: 0, ne: 0, se: 1, sw: 0 });
    expect(getTileShape(terrain, 5, 1)).toBe(TILE_SHAPE.CORNER);
    expect(isSlopeTile(terrain, 5, 1)).toBe(true);
    expect(getTileSlopeVector(terrain, 5, 1)).toEqual({ dx: 1, dy: 1 });

    // 对角鞍形 1010（NW 与 SE 高）
    setTileCorners(terrain, 1, 4, { nw: 2, ne: 1, se: 2, sw: 1 });
    expect(getTileShape(terrain, 1, 4)).toBe(TILE_SHAPE.SADDLE);
    expect(isSaddleTile(terrain, 1, 4)).toBe(true);
    expect(getTileSlopeVector(terrain, 1, 4)).toEqual({ dx: 0, dy: 0 });

    // 对角鞍形 0101（NE 与 SW 高）
    setTileCorners(terrain, 3, 4, { nw: 0, ne: 1, se: 0, sw: 1 });
    expect(getTileShape(terrain, 3, 4)).toBe(TILE_SHAPE.SADDLE);

    // 陡崖（高差 2）归为鞍形禁行
    setTileCorners(terrain, 5, 4, { nw: 0, ne: 2, se: 2, sw: 0 });
    expect(getTileCorners(terrain, 5, 4).mask).toBe(-1);
    expect(getTileShape(terrain, 5, 4)).toBe(TILE_SHAPE.SADDLE);

    // 越界归为禁行
    expect(isInTerrainBounds(terrain, -1, 0)).toBe(false);
    expect(getTileShape(terrain, 8, 0)).toBe(TILE_SHAPE.SADDLE);
  });

  it('按 ADR-0001 判定八方向通行、转向限制与切坡路基', () => {
    const terrain = makeTerrain(8);
    // 平地 (1,1)
    setTileCorners(terrain, 1, 1, { nw: 1, ne: 1, se: 1, sw: 1 });
    // 南高北低直坡 (3,1) -> slopeVector = (0, +2)
    setTileCorners(terrain, 3, 1, { nw: 1, ne: 1, se: 2, sw: 2 });
    // 鞍形 (5,1)
    setTileCorners(terrain, 5, 1, { nw: 1, ne: 2, se: 1, sw: 2 });
    // 河流平地 (1,3)
    terrain.surface[tileIndexOf(1, 3, 8)] = TERRAIN_SURFACE.RIVER;

    expect(canTurnOnTile(terrain, 1, 1)).toBe(true);
    expect(canTurnOnTile(terrain, 3, 1)).toBe(false);
    expect(canTurnOnTile(terrain, 5, 1)).toBe(false);
    expect(canTurnOnTile(terrain, 1, 3)).toBe(false);

    // 坡地允许八方向直行通过，鞍形与水体拒绝
    expect(canPassTileInDirection(terrain, 3, 1, 0, 1)).toBe(true);
    expect(canPassTileInDirection(terrain, 3, 1, 1, 1)).toBe(true);
    expect(canPassTileInDirection(terrain, 3, 1, 1, 0)).toBe(true);
    expect(canPassTileInDirection(terrain, 3, 1, 0, 0)).toBe(false);
    expect(canPassTileInDirection(terrain, 3, 1, 2, 0)).toBe(false);
    expect(canPassTileInDirection(terrain, 5, 1, 1, 0)).toBe(false);
    expect(canPassTileInDirection(terrain, 1, 3, 1, 0)).toBe(false);

    // 顺坡直行无需切坡，45° 斜行或横切需切坡路基
    expect(isCutAndFillSlope(terrain, 1, 1, 1, 1)).toBe(false);
    expect(isCutAndFillSlope(terrain, 3, 1, 0, 1)).toBe(false);
    expect(isCutAndFillSlope(terrain, 3, 1, 0, -1)).toBe(false);
    expect(isCutAndFillSlope(terrain, 3, 1, 1, 1)).toBe(true);
    expect(isCutAndFillSlope(terrain, 3, 1, 1, 0)).toBe(true);
    expect(isCutAndFillSlope(terrain, 5, 1, 1, 1)).toBe(false);
  });
});
