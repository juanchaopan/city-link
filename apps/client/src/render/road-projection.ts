import type { RoadGrade } from '@city-link/protocol';
import { decodeSurfaceWater, type TerrainData, WATER_RIVER } from '@city-link/terrain/codec';
import type { ReadonlyRoadRenderItem, ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import {
  CHUNK_TILES,
  CHUNKS_PER_AXIS,
  ELEV_STEP,
  MAP_SIZE,
  TILE_H,
  TILE_W,
  type TilePoint,
  type WorldPoint,
  worldToTile,
} from './map-camera';

/** 高架高速公路相对地面的视觉抬升像素高度。 */
export const ELEVATED_VISUAL_OFFSET_Y = 14;

/** 预画档（全城/街区）各道路等级快速着色 RGB 表。 */
export const BAKED_ROAD_COLOR = {
  twoLane: 0x56606b,
  fourLane: 0x434d57,
  highwayGround: 0x353f48,
  highwayElevated: 0x4b5c6b,
  constructing: 0xd9b24c,
  demolishing: 0xc94a3e,
} as const;

/** 单个地块的四角高程与平均高度信息。 */
export interface TileHeightInfo {
  readonly avgH: number;
  readonly isFlat: boolean;
  readonly minH: number;
  readonly maxH: number;
}

/** 2:1 等距菱形四个顶点（顶、右、底、左）。 */
export interface IsoDiamondQuad {
  readonly topX: number;
  readonly topY: number;
  readonly rightX: number;
  readonly rightY: number;
  readonly bottomX: number;
  readonly bottomY: number;
  readonly leftX: number;
  readonly leftY: number;
}

/** 采样单个地块四角顶点高度与是否平地。 */
export function sampleTileHeightInfo(terrain: TerrainData, tx: number, ty: number): TileHeightInfo {
  const size = terrain.header.mapSize;
  const cx = Math.max(0, Math.min(size - 1, Math.floor(tx)));
  const cy = Math.max(0, Math.min(size - 1, Math.floor(ty)));
  const stride = size + 1;
  const row0 = cy * stride + cx;
  const row1 = row0 + stride;
  const h00 = terrain.heights[row0] ?? 0;
  const h10 = terrain.heights[row0 + 1] ?? 0;
  const h01 = terrain.heights[row1] ?? 0;
  const h11 = terrain.heights[row1 + 1] ?? 0;
  const minH = Math.min(h00, h10, h01, h11);
  const maxH = Math.max(h00, h10, h01, h11);
  return {
    avgH: (h00 + h10 + h01 + h11) / 4,
    isFlat: minH === maxH,
    minH,
    maxH,
  };
}

/** 将整数格坐标投影到与 `chunk-atlas` / `terrain-raster` 精确对齐的地块中心世界坐标。 */
export function tileCenterToWorld(
  terrain: TerrainData,
  tx: number,
  ty: number,
  extraLiftPx = 0,
): WorldPoint {
  const info = sampleTileHeightInfo(terrain, tx, ty);
  const elevPx = Math.round(info.avgH * ELEV_STEP);
  return {
    x: (tx - ty) * (TILE_W / 2),
    y: (tx + ty) * (TILE_H / 2) + TILE_H / 2 - elevPx - extraLiftPx,
  };
}

/** 计算以世界坐标 `(cx, cy)` 为中心的 2:1 等距菱形四顶点（支持缩放比例 `scale`）。 */
export function makeIsoDiamondQuad(cx: number, cy: number, scale = 1): IsoDiamondQuad {
  const hw = (TILE_W / 2) * scale;
  const hh = (TILE_H / 2) * scale;
  return {
    topX: cx,
    topY: cy - hh,
    rightX: cx + hw,
    rightY: cy,
    bottomX: cx,
    bottomY: cy + hh,
    leftX: cx - hw,
    leftY: cy,
  };
}

function clampTileCoord(v: number, size: number): number {
  if (v < 0) return 0;
  if (v >= size) return size - 1;
  return v;
}

interface TilePickAccumulator {
  hitTx: number;
  hitTy: number;
  hitDepth: number;
  bestDist: number;
  bestTx: number;
  bestTy: number;
}

function testCandidateTile(
  terrain: TerrainData,
  worldX: number,
  worldY: number,
  coord: TilePoint,
  acc: TilePickAccumulator,
): void {
  const center = tileCenterToWorld(terrain, coord.tx, coord.ty, 0);
  const dist =
    Math.abs(worldX - center.x) / (TILE_W / 2) + Math.abs(worldY - center.y) / (TILE_H / 2);
  if (dist <= 1.001 && coord.tx + coord.ty > acc.hitDepth) {
    acc.hitDepth = coord.tx + coord.ty;
    acc.hitTx = coord.tx;
    acc.hitTy = coord.ty;
  }
  if (dist < acc.bestDist) {
    acc.bestDist = dist;
    acc.bestTx = coord.tx;
    acc.bestTy = coord.ty;
  }
}

/**
 * 考虑地形 5 层高程遮挡关系的等距世界坐标 → 格坐标精确反投影。
 *
 * 按画家顺序从前到后（`tx + ty` 由大到小）检测点是否落入候选用格的菱形内；
 * 未直接命中时退回菱形距离最近的合法格。
 */
export function worldToTileWithElevation(
  terrain: TerrainData,
  worldX: number,
  worldY: number,
): TilePoint {
  const size = terrain.header.mapSize;
  const flatApprox = worldToTile(worldX, worldY);
  const baseTx = Math.floor(flatApprox.tx);
  const baseTy = Math.floor(flatApprox.ty);

  const acc: TilePickAccumulator = {
    hitTx: -1,
    hitTy: -1,
    hitDepth: -1,
    bestDist: Number.POSITIVE_INFINITY,
    bestTx: clampTileCoord(baseTx, size),
    bestTy: clampTileCoord(baseTy, size),
  };

  for (let dy = -1; dy <= 3; dy += 1) {
    const ty = baseTy + dy;
    if (ty < 0 || ty >= size) continue;
    for (let dx = -1; dx <= 3; dx += 1) {
      const tx = baseTx + dx;
      if (tx < 0 || tx >= size) continue;
      testCandidateTile(terrain, worldX, worldY, { tx, ty }, acc);
    }
  }

  return acc.hitDepth >= 0 ? { tx: acc.hitTx, ty: acc.hitTy } : { tx: acc.bestTx, ty: acc.bestTy };
}

/** 计算单格所属的 16×16 分块线性索引（0..255）。 */
export function chunkIndexOfTile(tileIndex: number): number {
  const tx = tileIndex % MAP_SIZE;
  const ty = Math.floor(tileIndex / MAP_SIZE);
  return Math.floor(ty / CHUNK_TILES) * CHUNKS_PER_AXIS + Math.floor(tx / CHUNK_TILES);
}

/** 判断地形该格是否为河流（用于桥身与水面阴影渲染）。 */
export function isTerrainRiverTile(terrain: TerrainData, tileIndex: number): boolean {
  const raw = terrain.surface[tileIndex] ?? 0;
  return decodeSurfaceWater(raw) === WATER_RIVER;
}

/** 根据已建道路快照构造 O(1) 预画图集道路颜色查询表（供 `ChunkAtlasMap` 使用）。 */
export function buildBakedRoadColorLookup(
  snapshot: ReadonlyRoadRenderSnapshot | null,
): (tileIndex: number) => number {
  if (!snapshot || snapshot.roads.length === 0) {
    return () => -1;
  }
  const byTile = new Map<number, number>();
  for (const road of snapshot.roads) {
    const rgb = resolveBakedRoadRgb(road);
    for (const tile of road.tiles) {
      const existing = byTile.get(tile);
      if (existing === undefined || road.elevated || road.grade === 'highway') {
        byTile.set(tile, rgb);
      }
    }
  }
  return (tileIndex) => byTile.get(tileIndex) ?? -1;
}

function resolveBakedRoadRgb(road: ReadonlyRoadRenderItem): number {
  if (road.status === 'demolishing') return BAKED_ROAD_COLOR.demolishing;
  if (road.status === 'constructing' || road.status === 'upgrading') {
    return BAKED_ROAD_COLOR.constructing;
  }
  return resolveRoadGradeBakedRgb(road.grade, road.elevated);
}

function resolveRoadGradeBakedRgb(grade: RoadGrade, elevated: boolean): number {
  if (grade === 'highway') {
    return elevated ? BAKED_ROAD_COLOR.highwayElevated : BAKED_ROAD_COLOR.highwayGround;
  }
  return grade === 'four_lane' ? BAKED_ROAD_COLOR.fourLane : BAKED_ROAD_COLOR.twoLane;
}
