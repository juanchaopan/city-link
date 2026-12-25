/** 点选和拆除用的“一段”：一条路或铁轨上两个路口（交汇点）或端点之间的部分，道路和铁轨共用。 */

import { containsSection, cutPath, isClosedPath, rotateClosedPath } from './line-path';
import type { PathPiece } from './line-path';

/** 一条线上的一段，两头的格子都包含在内。 */
export interface LineSection {
  /** 在这条线的格子序列里的起止下标；一圈的线从第一个路口数起。 */
  readonly startIndex: number;
  readonly endIndex: number;
  readonly tiles: readonly number[];
}

/** 把一条线在各个路口处分成几段；没有路口的线整条是一段。 */
export function splitIntoSections(
  tiles: readonly number[],
  isJunction: (tile: number) => boolean,
): LineSection[] {
  if (tiles.length === 1) return [{ startIndex: 0, endIndex: 0, tiles }];
  const firstJunction = isClosedPath(tiles) ? tiles.findIndex(isJunction) : 0;
  const path = firstJunction > 0 ? rotateClosedPath(tiles, firstJunction) : tiles;
  const sections: LineSection[] = [];
  let startIndex = 0;
  for (let i = 1; i < path.length; i++) {
    if (i < path.length - 1 && !isJunction(path[i] ?? 0)) continue;
    sections.push({ startIndex, endIndex: i, tiles: path.slice(startIndex, i + 1) });
    startIndex = i;
  }
  return sections;
}

/**
 * 路口属于好几段：点到中间的格子就选中这一段，只点到路口时要整段都被点到才算。
 */
export function isSectionHit(
  section: LineSection,
  isJunction: (tile: number) => boolean,
  hitTiles: ReadonlySet<number>,
): boolean {
  return (
    section.tiles.some((tile) => hitTiles.has(tile) && !isJunction(tile)) ||
    section.tiles.every((tile) => hitTiles.has(tile))
  );
}

/** 一条线和要从它上面拆掉的部分。 */
export interface LineCut<TLine> {
  readonly line: TLine;
  /** 拆掉的和留下的各截，按走向排列；只有一截时整条拆掉。 */
  readonly pieces: readonly PathPiece[];
}

/**
 * 找到每一段现在属于哪条线，算出要怎么切。
 *
 * 预览之后线可能和邻居合成了一条，所以编号对不上时按格子找；找不到的段不切。
 */
export function planLineCuts<
  TLine extends { readonly id: number; readonly tiles: readonly number[] },
>(
  sections: readonly { readonly lineId: number; readonly tiles: readonly number[] }[],
  lookup: {
    readonly byId: (id: number) => TLine | undefined;
    readonly byTiles: (tiles: readonly number[]) => TLine | undefined;
  },
): LineCut<TLine>[] {
  const groups = new Map<number, { line: TLine; parts: (readonly number[])[] }>();
  for (const { lineId, tiles } of sections) {
    const named = lookup.byId(lineId);
    const line = named && containsSection(named.tiles, tiles) ? named : lookup.byTiles(tiles);
    if (!line) continue;
    const group = groups.get(line.id);
    if (group) group.parts.push(tiles);
    else groups.set(line.id, { line, parts: [tiles] });
  }
  return [...groups.values()].map(({ line, parts }) => ({
    line,
    pieces: cutPath(line.tiles, parts),
  }));
}
