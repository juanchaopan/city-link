/** 16×16 分块在世界里的包围盒，和按视口挑出看得见的分块。 */

import {
  CHUNK_TILES,
  CHUNKS_PER_AXIS,
  ELEV_STEP,
  MAX_HEIGHT_LEVEL,
  TILE_H,
  TILE_W,
  tileToWorld,
  type WorldBounds,
} from './map-camera';

/** 精细模式下单个 16×16 分块的 1:1 等距像素缓冲尺寸。 */
export const DETAILED_CHUNK_WIDTH = CHUNK_TILES * TILE_W;
export const CHUNK_TOP_PAD = MAX_HEIGHT_LEVEL * ELEV_STEP;
export const CHUNK_SLAB_DEPTH = 8;
export const DETAILED_CHUNK_HEIGHT = CHUNK_TOP_PAD + CHUNK_TILES * TILE_H + CHUNK_SLAB_DEPTH;

/** 描边、影子和桥身侧面多占的一圈。 */
const DRAWING_PAD = 8;

const CHUNK_HALF_WORLD_W = DETAILED_CHUNK_WIDTH / 2;
const CHUNK_HALF_WORLD_H = (CHUNK_TILES * TILE_H) / 2;

export interface ChunkCoord {
  readonly cx: number;
  readonly cy: number;
  readonly index: number;
}

function computeChunkWorldBounds(cx: number, cy: number): WorldBounds {
  const anchor = tileToWorld(cx * CHUNK_TILES, cy * CHUNK_TILES, 0);
  return {
    minX: anchor.x - CHUNK_HALF_WORLD_W,
    maxX: anchor.x + CHUNK_HALF_WORLD_W,
    minY: anchor.y - CHUNK_TOP_PAD,
    maxY: anchor.y + CHUNK_TILES * TILE_H + CHUNK_SLAB_DEPTH,
  };
}

function buildChunkWorldBounds(): readonly WorldBounds[] {
  const bounds: WorldBounds[] = [];
  for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
    for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
      bounds.push(computeChunkWorldBounds(cx, cy));
    }
  }
  return bounds;
}

const CHUNK_WORLD_BOUNDS: readonly WorldBounds[] = buildChunkWorldBounds();

export function isChunkInMap(cx: number, cy: number): boolean {
  return cx >= 0 && cx < CHUNKS_PER_AXIS && cy >= 0 && cy < CHUNKS_PER_AXIS;
}

/** 计算第 (cx, cy) 个 16×16 分块包含最大高度与底板厚度后的世界包围盒（复用静态预计算表）。 */
export function getChunkWorldBounds(cx: number, cy: number): WorldBounds {
  const cached = isChunkInMap(cx, cy) ? CHUNK_WORLD_BOUNDS[cy * CHUNKS_PER_AXIS + cx] : undefined;
  return cached ?? computeChunkWorldBounds(cx, cy);
}

function boundsIntersect(a: WorldBounds, b: WorldBounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** 按当前世界视口包围盒反算可见的 16×16 分块（外扩 marginChunks 块缓冲，按画家顺序输出）。 */
export function computeVisibleChunks(
  viewportWorldBounds: WorldBounds,
  marginChunks = 1,
): ChunkCoord[] {
  const padChunks = Math.max(0, marginChunks);
  const padX = padChunks * CHUNK_HALF_WORLD_W;
  const padY = padChunks * CHUNK_HALF_WORLD_H;
  const expanded: WorldBounds = {
    minX: viewportWorldBounds.minX - padX,
    maxX: viewportWorldBounds.maxX + padX,
    minY: viewportWorldBounds.minY - padY,
    maxY: viewportWorldBounds.maxY + padY,
  };

  const visible: ChunkCoord[] = [];
  for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
    const rowBase = cy * CHUNKS_PER_AXIS;
    for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
      const index = rowBase + cx;
      const bounds = CHUNK_WORLD_BOUNDS[index];
      if (bounds && boundsIntersect(bounds, expanded)) {
        visible.push({ cx, cy, index });
      }
    }
  }
  return visible;
}

/** 一个图层里的东西最多伸出所属分块多远。 */
export interface ChunkReach {
  /** 往西、往北，和往东、往南各伸出几格。 */
  readonly tilesBefore: number;
  readonly tilesAfter: number;
  /** 高出地面多少（世界像素）。 */
  readonly rise: number;
}

/** 一个分块画出来以后，会不会有一部分落在屏幕上。 */
export type ScreenTest = (chunkIdx: number, reach: ChunkReach) => boolean;

const distanceToRange = (at: number, min: number, max: number): number =>
  Math.max(min - at, at - max, 0);

/**
 * 按画出来的菱形判断，比包围盒准：包围盒的四个角是空的，挑出来的分块会多出近一倍。
 *
 * 只会多算不会漏算，漏了的分块会让楼从屏幕边上突然冒出来。
 */
export function createScreenTest({ minX, maxX, minY, maxY }: WorldBounds): ScreenTest {
  return (chunkIdx, { tilesBefore, tilesAfter, rise }) => {
    const cx = chunkIdx % CHUNKS_PER_AXIS;
    const cy = Math.floor(chunkIdx / CHUNKS_PER_AXIS);
    const span = tilesBefore + CHUNK_TILES + tilesAfter;
    const middle = span / 2 - tilesBefore;
    const center = tileToWorld(cx * CHUNK_TILES + middle, cy * CHUNK_TILES + middle, 0);
    const dx = distanceToRange(center.x, minX - DRAWING_PAD, maxX + DRAWING_PAD);
    const dy = distanceToRange(center.y, minY - DRAWING_PAD, maxY + CHUNK_TOP_PAD + rise);
    return dx / ((span * TILE_W) / 2) + dy / ((span * TILE_H) / 2) <= 1;
  };
}
