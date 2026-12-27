/** 火车站压着的铁轨：占地的两行里要有一行正好是连续、笔直的铁轨，沿长边穿过。预览和服务端核对共用。 */

import { isValidBorderCell } from './border-rules';
import type { FacilityFootprintRect } from './facility-catalog';
import { tileEdgeKey } from './rail-network';
import type { RailLayout } from './rail-network';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';

/** 找车站铁轨要用的两份铁轨布局。 */
export interface StationTrackLayouts {
  /** 全部铁轨，含在建和拆除中的；用来识别岔出去的线和交汇点。 */
  readonly all: RailLayout;
  /** 已完工且不在拆除中的铁轨。 */
  readonly active: RailLayout;
}

/** 长边方向：横放沿东西，竖放沿南北；位序见 `ROAD_DIR8_DX`。 */
const HORIZONTAL_DIR_MASK = (1 << 3) | (1 << 4);
const VERTICAL_DIR_MASK = (1 << 1) | (1 << 6);

/** 占地内沿长边的各行，每行按走向列出格子。 */
export function listLengthwiseRows(rect: FacilityFootprintRect, mapSize: number): number[][] {
  const { anchorX, anchorY, width, depth } = rect;
  const horizontal = width > depth;
  return Array.from({ length: Math.min(width, depth) }, (_, row) =>
    Array.from({ length: Math.max(width, depth) }, (__, i) =>
      horizontal
        ? tileIndexOf(anchorX + i, anchorY + row, mapSize)
        : tileIndexOf(anchorX + row, anchorY + i, mapSize),
    ),
  );
}

function isStraightActiveTrack(
  tiles: readonly number[],
  axisMask: number,
  layouts: StationTrackLayouts,
): boolean {
  return tiles.every((tile, i) => {
    const next = tiles[i + 1];
    const linked = next === undefined || layouts.active.edges.has(tileEdgeKey(tile, next));
    const strays = (layouts.all.dirMasks.get(tile) ?? 0) & ~axisMask;
    return linked && strays === 0 && !layouts.all.junctionTiles.has(tile);
  });
}

/** 找出从占地里穿过的那一行铁轨；另一行上不能再有铁轨。 */
export function findStationTrack(
  rect: FacilityFootprintRect,
  layouts: StationTrackLayouts,
  mapSize: number,
): number[] {
  const axisMask = rect.width > rect.depth ? HORIZONTAL_DIR_MASK : VERTICAL_DIR_MASK;
  const trackRows = listLengthwiseRows(rect, mapSize).filter((row) =>
    row.some((tile) => layouts.all.dirMasks.has(tile)),
  );
  const [track] = trackRows;
  if (!track || trackRows.length > 1) return [];
  return isStraightActiveTrack(track, axisMask, layouts) ? track : [];
}

function isValidBorderStubTile(tile: number, mapSize: number): boolean {
  const x = tileXOf(tile, mapSize);
  const y = tileYOf(tile, mapSize);
  const max = mapSize - 1;
  const onX = x === 0 || x === max;
  const onY = y === 0 || y === max;
  if (onX === onY) return false;
  return onY ? isValidBorderCell(x) : isValidBorderCell(y);
}

/**
 * 判断 4×2 / 2×4 货运站矩形是否紧贴指定邻居铁路线头边界格且占地内无冲突铁轨，
 * 满足时允许无城内直轨独立放置（G3 接邻居铁路线头）。
 */
export function isStandaloneBorderFreightStation(
  rect: FacilityFootprintRect,
  allRails: RailLayout,
  allowedBorderStationTiles: ReadonlySet<number> | undefined,
  mapSize: number,
): boolean {
  if (!allowedBorderStationTiles || allowedBorderStationTiles.size === 0) return false;
  const tiles = listLengthwiseRows(rect, mapSize).flat();
  if (tiles.some((tile) => allRails.dirMasks.has(tile))) return false;
  return tiles.some(
    (tile) => allowedBorderStationTiles.has(tile) && isValidBorderStubTile(tile, mapSize),
  );
}
