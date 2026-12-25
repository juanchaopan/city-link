/** 一条路、铁轨或线路的格子序列：走向、比较、闭合判断、统一起头的一端，以及按走向切成几截。 */

const MAP_ROW = 256;

/** 相邻两格之间的方向序号（0 到 7，位序见 `ROAD_DIR8_DX`），相反的方向相加等于 7；不相邻时为 -1。 */
export function stepDir(from: number, to: number): number {
  const dx = (to & 255) - (from & 255);
  const dy = (to >> 8) - (from >> 8);
  if (from === to || Math.abs(dx) > 1 || Math.abs(dy) > 1) return -1;
  const index = (dy + 1) * 3 + dx + 1;
  return index > 4 ? index - 1 : index;
}

/** 从 `from` 走到相邻的 `to` 以后，再直着往前一格；出了地图时返回 undefined。 */
export function tileStraightAhead(from: number, to: number): number | undefined {
  const x = 2 * (to & 255) - (from & 255);
  const y = 2 * (to >> 8) - (from >> 8);
  if (stepDir(from, to) < 0 || x < 0 || y < 0 || x >= MAP_ROW || y >= MAP_ROW) return undefined;
  return y * MAP_ROW + x;
}

/** 两串格子逐格相同，走向也相同。 */
export function isSamePath(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((tile, i) => tile === b[i]);
}

/** 绕成一圈的线首尾是同一格。 */
export function isClosedPath(tiles: ArrayLike<number>): boolean {
  return tiles.length > 3 && tiles[0] === tiles[tiles.length - 1];
}

/** 让一圈线从第 `index` 格起头，仍然首尾同格。 */
export function rotateClosedPath(tiles: readonly number[], index: number): number[] {
  const ring = tiles.slice(0, -1);
  return [...ring.slice(index), ...ring.slice(0, index), ring[index] ?? 0];
}

/** 从编号小的一头走向另一头；两头是同一格时，先走编号小的邻格。 */
export function orientPath(tiles: readonly number[]): readonly number[] {
  const last = tiles.length - 1;
  const order = (tiles[0] ?? 0) - (tiles[last] ?? 0) || (tiles[1] ?? 0) - (tiles[last - 1] ?? 0);
  return order > 0 ? [...tiles].reverse() : tiles;
}

/** 没有断开处的一圈从编号最小的一格起头；这一格在最上面一行，线不会两次经过它。 */
export function orientRing(tiles: readonly number[]): readonly number[] {
  const start = tiles.reduce((best, tile, i) => (tile < (tiles[best] ?? 0) ? i : best), 0);
  return orientPath(start === 0 ? tiles : rotateClosedPath(tiles, start));
}

/** 切下来的一截。 */
export interface PathPiece {
  readonly tiles: readonly number[];
  readonly removed: boolean;
}

/** 线上一截的起止下标；一圈的线上跨过接头的一截，止点超出圈长。 */
interface PathRange {
  readonly start: number;
  readonly end: number;
}

function findRange(path: readonly number[], part: readonly number[]): PathRange | undefined {
  if (part.length === 0) return undefined;
  for (let start = 0; start + part.length <= path.length; start++) {
    if (part.every((tile, i) => path[start + i] === tile)) {
      return { start, end: start + part.length - 1 };
    }
  }
  return undefined;
}

/** 顺着 `path` 的走向找一截；一圈的线首尾相接着找。 */
function findRangeAround(path: readonly number[], part: readonly number[]): PathRange | undefined {
  return findRange(isClosedPath(path) ? [...path.slice(0, -1), ...path] : path, part);
}

/** 判断一条线里有没有这一截，正反方向都算。 */
export function containsSection(tiles: readonly number[], part: readonly number[]): boolean {
  return (
    findRangeAround(tiles, part) !== undefined ||
    findRangeAround(tiles, [...part].reverse()) !== undefined
  );
}

/**
 * 让一圈线从一处切口起头，要切的每一截因此都不跨接头。
 *
 * 优先选前面留着的切口，免得挨着的几截被接头分开；整圈都要切时，从哪个切口起头都一样。
 */
function rotateToCut(
  path: readonly number[],
  parts: readonly (readonly number[])[],
): readonly number[] {
  const ringLength = path.length - 1;
  const ranges = parts.flatMap(
    (part) => findRangeAround(path, part) ?? findRangeAround(path, [...part].reverse()) ?? [],
  );
  const isAfterKept = ({ start }: PathRange): boolean =>
    ranges.every((other) => {
      const offset = (start - other.start + ringLength) % ringLength;
      return offset === 0 || offset > other.end - other.start;
    });
  const first = ranges.find(isAfterKept) ?? ranges[0];
  return first ? rotateClosedPath(path, first.start % ringLength) : path;
}

function joinRanges(ranges: readonly PathRange[]): PathRange[] {
  const joined: PathRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = joined[joined.length - 1];
    if (last && range.start <= last.end) {
      joined[joined.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      joined.push(range);
    }
  }
  return joined;
}

/**
 * 从线上切掉几截，挨着的几截合成一截；按走向列出切掉的和留下的，相邻两截共用切口那一格。
 *
 * 走向跟着第一截；只剩一格的边角料不留，线里找不到要切的部分时返回空数组。
 */
export function cutPath(
  tiles: readonly number[],
  parts: readonly (readonly number[])[],
): PathPiece[] {
  const isForward = findRangeAround(tiles, parts[0] ?? []) !== undefined;
  const directed = isForward ? tiles : [...tiles].reverse();
  const path = isClosedPath(directed) ? rotateToCut(directed, parts) : directed;
  const ranges = joinRanges(
    parts.flatMap((part) => findRange(path, part) ?? findRange(path, [...part].reverse()) ?? []),
  );
  if (ranges.length === 0) return [];
  const pieces: PathPiece[] = [];
  let keptFrom = 0;
  const keepUntil = (end: number): void => {
    if (end > keptFrom) pieces.push({ tiles: path.slice(keptFrom, end + 1), removed: false });
  };
  for (const { start, end } of ranges) {
    keepUntil(start);
    pieces.push({ tiles: path.slice(start, end + 1), removed: true });
    keptFrom = end;
  }
  keepUntil(path.length - 1);
  return pieces;
}
