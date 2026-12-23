/** 找出铁轨和地面道路相交的位置，供地图画道口和跨线桥。 */

import type { RoadGrade } from '@city-link/protocol';
import { SIM_MAP_SIZE, tileXOf, tileYOf } from '@city-link/sim';

/** 和普通路平交；和高速相交时，铁路总是从高速上面跨过，和谁先修无关。 */
export type RailCrossingKind = 'level' | 'rail_over';

/** 一步的方向，两个分量各是 -1、0 或 1。 */
export interface StepDirection {
  readonly dx: number;
  readonly dy: number;
}

/** 一处铁轨和道路相交。 */
export interface RailCrossingSite {
  readonly kind: RailCrossingKind;
  /** 相交点的格子坐标；两条斜线在四格中间相交时带半格。 */
  readonly x: number;
  readonly y: number;
  readonly railDir: StepDirection;
  readonly roadDir: StepDirection;
}

interface CrossingRoad {
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly tiles: readonly number[];
}

interface CrossingRail {
  readonly tiles: readonly number[];
}

interface RoadPass {
  readonly grade: RoadGrade;
  readonly dir: StepDirection;
}

function stepBetween(from: number, to: number): StepDirection {
  return {
    dx: tileXOf(to, SIM_MAP_SIZE) - tileXOf(from, SIM_MAP_SIZE),
    dy: tileYOf(to, SIM_MAP_SIZE) - tileYOf(from, SIM_MAP_SIZE),
  };
}

/** 路径经过第 `index` 格时的走向；端点取相邻的一步，只有一格时没有走向。 */
export function getPathDirection(
  tiles: readonly number[],
  index: number,
): StepDirection | undefined {
  const from = tiles[index] ?? tiles[0];
  const next = tiles[index + 1];
  if (from !== undefined && next !== undefined) return stepBetween(from, next);
  const previous = tiles[index - 1];
  return from === undefined || previous === undefined ? undefined : stepBetween(previous, from);
}

/** 斜着的一步所在的 2×2 格子块，用左上角的格子编号表示。 */
function diagonalBlockOf(from: number, { dx, dy }: StepDirection): number {
  return from + Math.min(0, dx) + Math.min(0, dy) * SIM_MAP_SIZE;
}

function isDiagonal({ dx, dy }: StepDirection): boolean {
  return dx !== 0 && dy !== 0;
}

/** 两步不在同一条直线上。 */
function crosses(a: StepDirection, b: StepDirection): boolean {
  return a.dx * b.dy !== a.dy * b.dx;
}

function indexRoads(roads: readonly CrossingRoad[]) {
  const byTile = new Map<number, RoadPass>();
  const byDiagonalBlock = new Map<number, RoadPass>();
  for (const { grade, elevated, tiles } of roads) {
    if (elevated) continue;
    tiles.forEach((tile, i) => {
      const dir = getPathDirection(tiles, i);
      if (!dir) return;
      byTile.set(tile, { grade, dir });
      if (i + 1 < tiles.length && isDiagonal(dir)) {
        byDiagonalBlock.set(diagonalBlockOf(tile, dir), { grade, dir });
      }
    });
  }
  return { byTile, byDiagonalBlock };
}

/** 列出全部铁轨和地面道路相交的位置；高架路不和铁轨相交。 */
export function findRailCrossingSites(
  rails: readonly CrossingRail[],
  roads: readonly CrossingRoad[],
): RailCrossingSite[] {
  if (rails.length === 0) return [];
  const { byTile, byDiagonalBlock } = indexRoads(roads);
  const sites: RailCrossingSite[] = [];
  const seen = new Set<string>();
  const addSite = (
    railDir: StepDirection,
    pass: RoadPass | undefined,
    at: { readonly x: number; readonly y: number },
  ): void => {
    const key = `${String(at.x)},${String(at.y)}`;
    if (!pass || !crosses(railDir, pass.dir) || seen.has(key)) return;
    seen.add(key);
    const kind = pass.grade === 'highway' ? 'rail_over' : 'level';
    sites.push({ kind, ...at, railDir, roadDir: pass.dir });
  };
  for (const { tiles } of rails) {
    tiles.forEach((tile, i) => {
      const dir = getPathDirection(tiles, i);
      if (!dir) return;
      const x = tileXOf(tile, SIM_MAP_SIZE);
      const y = tileYOf(tile, SIM_MAP_SIZE);
      addSite(dir, byTile.get(tile), { x, y });
      if (i + 1 < tiles.length && isDiagonal(dir)) {
        const pass = byDiagonalBlock.get(diagonalBlockOf(tile, dir));
        addSite(dir, pass, { x: x + dir.dx / 2, y: y + dir.dy / 2 });
      }
    });
  }
  return sites;
}
