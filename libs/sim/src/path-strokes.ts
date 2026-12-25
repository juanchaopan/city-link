/** 一笔可以走回头路：把画的路径拆成每一步只走一次的几段。 */

import { tileEdgeKey } from './rail-network';

/** 路径里连着的一段，两头的下标都算在内。 */
export interface PathStroke {
  readonly start: number;
  readonly end: number;
}

/** 从 `index` 走到下一格的一步要不要铺；重走的和已经有线的不铺。 */
function listLaidSteps(
  pathTiles: readonly number[],
  isLaid: (edgeKey: number) => boolean,
): boolean[] {
  const walked = new Set<number>();
  return pathTiles.slice(1).map((tile, index) => {
    const key = tileEdgeKey(pathTiles[index] ?? tile, tile);
    const isNeeded = !isLaid(key) && !walked.has(key);
    walked.add(key);
    return isNeeded;
  });
}

/**
 * 按走过的步子拆开路径；`isLaid` 为真的一步已经有线，和走过的一样跳过。
 *
 * 从走过的格子再岔出去时，新的一段从那一格开始。只经过同一格、没有重走一步的，
 * 例如闭合或和自己相交，仍是一段。只有一格的路径自成一段。
 */
export function splitPathIntoStrokes(
  pathTiles: readonly number[],
  isLaid: (edgeKey: number) => boolean = () => false,
): PathStroke[] {
  if (pathTiles.length === 1) return [{ start: 0, end: 0 }];
  const strokes: { start: number; end: number }[] = [];
  let open: { start: number; end: number } | undefined;
  listLaidSteps(pathTiles, isLaid).forEach((isNeeded, start) => {
    if (!isNeeded) {
      open = undefined;
      return;
    }
    if (!open) {
      open = { start, end: start };
      strokes.push(open);
    }
    open.end = start + 1;
  });
  return strokes;
}
