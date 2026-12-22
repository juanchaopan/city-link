/**
 * 同一层里几条线在每一格上怎样相接：格子上有几条腿、哪些端点对齐地挨着、哪些拐弯处要断开。
 *
 * 路网图把“端点正对着挨在一起”也算相通，这里用同一个判断，把这样的一对端点当作一条看不见的腿。
 */

import { addToGroup } from './grouping';
import { isClosedPath, rotateClosedPath, stepDir, tileStraightAhead } from './line-path';
import { forEachPathEdge, tileEdgeKey } from './rail-network';

const TILE_COUNT = 0x10000;
/** 只有一格的线没有朝向。 */
const NO_DIR = -1;

/** 参与整理的一条线。 */
export interface LineRecord {
  readonly id: number;
  /** 等级和高架相同的线才能合成一条。 */
  readonly kind: number;
  /** 已完工、不在施工和拆除中，撤销窗口也过了，可以改动。 */
  readonly settled: boolean;
  readonly tiles: readonly number[];
}

/** 一条线的一头；一圈的线首尾同格，也算两头。 */
export interface LineEnd {
  readonly line: LineRecord;
  readonly atStart: boolean;
  readonly tile: number;
  /** 从这一头往线里走的方向。 */
  readonly inward: number;
}

/** 一对对齐着挨在一起的端点；`to` 可以是只有一格的线。 */
export interface EndLink {
  readonly from: LineEnd;
  readonly to: LineEnd;
}

/** 一层线的相接情况。 */
export interface LineTopology {
  readonly endsByTile: ReadonlyMap<number, readonly LineEnd[]>;
  readonly links: readonly EndLink[];
  /** 每格上线自己的腿数，不含看不见的腿。 */
  readonly ownArms: Uint8Array;
  readonly linkArms: Uint8Array;
  /** 每格上可以改动的线的腿数，含看不见的腿。 */
  readonly settledArms: Uint8Array;
}

function bump(counts: Uint8Array, tile: number): void {
  counts[tile] = Math.min(255, (counts[tile] ?? 0) + 1);
}

/** 只有一格的线。 */
export function isSingleTile(line: LineRecord): boolean {
  return line.tiles.length === 1;
}

function listEnds(line: LineRecord): LineEnd[] {
  const { tiles } = line;
  const last = tiles.length - 1;
  const first = tiles[0] ?? 0;
  if (last < 1) return [{ line, atStart: true, tile: first, inward: NO_DIR }];
  const end = tiles[last] ?? 0;
  return [
    { line, atStart: true, tile: first, inward: stepDir(first, tiles[1] ?? 0) },
    { line, atStart: false, tile: end, inward: stepDir(end, tiles[last - 1] ?? 0) },
  ];
}

function innerNeighbor({ line, atStart }: LineEnd): number {
  return line.tiles[atStart ? 1 : line.tiles.length - 2] ?? 0;
}

/** 从端点再往前一格也是端点，而且两边方向对齐，中间又没有别的线连着。 */
function findLinks(
  ends: readonly LineEnd[],
  endsByTile: ReadonlyMap<number, readonly LineEnd[]>,
  dirMask: Uint8Array,
): EndLink[] {
  return ends.flatMap((from) => {
    const outward = 7 - from.inward;
    const next = from.inward < 0 ? undefined : tileStraightAhead(innerNeighbor(from), from.tile);
    if (next === undefined || ((dirMask[from.tile] ?? 0) & (1 << outward)) !== 0) return [];
    return (endsByTile.get(next) ?? [])
      .filter((to) => to.inward === NO_DIR || (to.inward === outward && from.tile < to.tile))
      .map((to) => ({ from, to }));
  });
}

interface ArmCounts {
  readonly ownArms: Uint8Array;
  readonly settledArms: Uint8Array;
  /** 每格上线通向的方向。 */
  readonly dirMask: Uint8Array;
}

function countOwnArms(lines: readonly LineRecord[]): ArmCounts {
  const ownArms = new Uint8Array(TILE_COUNT);
  const settledArms = new Uint8Array(TILE_COUNT);
  const dirMask = new Uint8Array(TILE_COUNT);
  const addArm = (tile: number, dir: number, settled: boolean): void => {
    dirMask[tile] = (dirMask[tile] ?? 0) | (1 << dir);
    bump(ownArms, tile);
    if (settled) bump(settledArms, tile);
  };
  for (const { tiles, settled } of lines) {
    forEachPathEdge(tiles, (from, to) => {
      const dir = stepDir(from, to);
      if (dir < 0) return;
      addArm(from, dir, settled);
      addArm(to, 7 - dir, settled);
    });
  }
  return { ownArms, settledArms, dirMask };
}

/** 看不见的腿：同一对格子之间不论有几对端点，只算一条。 */
function countLinkArms(links: readonly EndLink[], settledArms: Uint8Array): Uint8Array {
  const linkArms = new Uint8Array(TILE_COUNT);
  const counted = new Set<number>();
  for (const { from, to } of links) {
    const key = tileEdgeKey(from.tile, to.tile);
    if (counted.has(key)) continue;
    counted.add(key);
    for (const { tile } of [from, to]) {
      bump(linkArms, tile);
      if (from.line.settled && to.line.settled) bump(settledArms, tile);
    }
  }
  return linkArms;
}

/** 数清一层里每格的腿数，找出对齐着挨在一起的端点。 */
export function readLineTopology(lines: readonly LineRecord[]): LineTopology {
  const { ownArms, settledArms, dirMask } = countOwnArms(lines);
  const ends = lines.flatMap(listEnds);
  const endsByTile = new Map<number, LineEnd[]>();
  for (const end of ends) addToGroup(endsByTile, end.tile, end);
  const links = findLinks(ends, endsByTile, dirMask);
  return { endsByTile, links, ownArms, linkArms: countLinkArms(links, settledArms), settledArms };
}

/** 线在第 `index` 格拐弯；一圈的线第 0 格的前一格是倒数第二格。 */
function turnsAt(tiles: readonly number[], index: number): boolean {
  const tile = tiles[index] ?? 0;
  const before = tiles[index === 0 ? tiles.length - 2 : index - 1] ?? 0;
  return stepDir(tile, before) + stepDir(tile, tiles[index + 1] ?? 0) !== 7;
}

/** 岔路口上只有笔直穿过的线保持一条，拐弯的线在那一格断开；返回要断开的下标，升序。 */
function findBends(
  { tiles }: LineRecord,
  { settledArms }: LineTopology,
  isCore: (tile: number) => boolean,
): number[] {
  const bends: number[] = [];
  for (let i = isClosedPath(tiles) ? 0 : 1; i < tiles.length - 1; i++) {
    const tile = tiles[i] ?? 0;
    if ((settledArms[tile] ?? 0) > 2 && isCore(tile) && turnsAt(tiles, i)) bends.push(i);
  }
  return bends;
}

/** 一条线在岔路口断开后的各截，按走向排列。 */
export interface LineFragments {
  readonly paths: readonly (readonly number[])[];
  /** 仍然是没有断开处的一圈。 */
  readonly isRing: boolean;
  /** 线原来的两头仍是这些截的两头；一圈的线在别处断开后，原来的接头就不再是端点。 */
  readonly keepsEnds: boolean;
}

/** 在拐弯的岔路口断开一条线。 */
export function splitAtBends(
  line: LineRecord,
  topology: LineTopology,
  isCore: (tile: number) => boolean,
): LineFragments {
  const bends = findBends(line, topology, isCore);
  const closed = isClosedPath(line.tiles);
  const [firstBend] = bends;
  if (firstBend === undefined) return { paths: [line.tiles], isRing: closed, keepsEnds: !closed };
  const path = closed ? rotateClosedPath(line.tiles, firstBend) : line.tiles;
  const cuts = closed ? bends.map((index) => index - firstBend) : [0, ...bends];
  return {
    paths: cuts.map((start, i) => path.slice(start, (cuts[i + 1] ?? path.length - 1) + 1)),
    isRing: false,
    keepsEnds: !closed || firstBend === 0,
  };
}
