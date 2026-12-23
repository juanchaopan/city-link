/**
 * 把规划的一笔路分成要新建、要换等级和沿用已有路面的几截，并保证各截和旧路在接口处仍然相通。
 *
 * 路网只认同格相接和笔直对着挨在一起的端点。接口两边笔直相对时各管各的格子；在拐弯处分截、
 * 接到一条路的中间，或接口正好斜着跨过铁轨时，两边共用接口那一格。
 */

import type { RoadGrade } from '@city-link/protocol';
import { stepDir } from './line-path';
import { crossesDiagonally } from './rail-crossing';
import { getAllRailLayout } from './rail-network';
import type { PlannedRoadTile, RoadPlanPreview } from './road-planner';
import { getRoadSegmentTiles, ROAD_GRADE_CODE } from './sim-state';
import type { CitySimState } from './sim-state';

/** 规划里连着的一截，整截同时施工。 */
export type PlannedSubRun =
  | {
      readonly kind: 'upgrade';
      readonly fromGrade: RoadGrade;
      readonly fromElevated: boolean;
      readonly tiles: PlannedRoadTile[];
    }
  | {
      readonly kind: 'build';
      readonly tiles: PlannedRoadTile[];
    };

/** 规划与旧路段重合的格子，按地面和高架分开。 */
export interface OverlappedTilesByElevation {
  readonly ground: ReadonlySet<number>;
  readonly elevated: ReadonlySet<number>;
}

type TileHandling = 'build' | 'upgrade' | 'reuse';

/** 线在第 `index` 格拐弯；两头的格子不算。 */
function turnsAt(tiles: readonly number[], index: number): boolean {
  const before = tiles[index - 1];
  const tile = tiles[index];
  const after = tiles[index + 1];
  if (before === undefined || tile === undefined || after === undefined) return false;
  return stepDir(before, tile) !== stepDir(tile, after);
}

/**
 * 一段旧路去掉要换等级的格子以后剩下的各截。
 *
 * 旧路或规划在断开的那一格拐弯时，剩下的一截带上那一格。
 */
export function extractUncoveredTileRuns(
  tiles: readonly number[],
  coveredSet: ReadonlySet<number>,
  planTiles: readonly number[],
): number[][] {
  const planCorners = new Set(planTiles.filter((_, i) => turnsAt(planTiles, i)));
  const isKept = (index: number): boolean => {
    const tile = tiles[index];
    return tile !== undefined && !coveredSet.has(tile);
  };
  const sharedTile = (index: number): number[] =>
    turnsAt(tiles, index) || planCorners.has(tiles[index] ?? -1)
      ? tiles.slice(index, index + 1)
      : [];
  const runs: number[][] = [];
  tiles.forEach((tile, i) => {
    if (!isKept(i)) return;
    if (!isKept(i - 1)) runs.push(i === 0 ? [] : sharedTile(i - 1));
    runs[runs.length - 1]?.push(tile);
    if (!isKept(i + 1)) runs[runs.length - 1]?.push(...sharedTile(i + 1));
  });
  return runs;
}

function classifyTile(
  tile: PlannedRoadTile,
  overlappedTiles: OverlappedTilesByElevation,
): TileHandling {
  if (tile.existingElevated === undefined) return 'build';
  const overlapped = tile.existingElevated ? overlappedTiles.elevated : overlappedTiles.ground;
  if (!overlapped.has(tile.tileIndex)) return 'build';
  if (tile.action === 'unchanged') return 'reuse';
  return tile.action === 'upgrade' || tile.action === 'downgrade' ? 'upgrade' : 'build';
}

/** 同一层里有一条路正好从 `tile` 起头、朝 `inward` 方向延伸，或者只有这一格。 */
function hasRoadStartingToward(
  state: CitySimState,
  { grade, elevated }: RoadPlanPreview,
  tile: number,
  inward: number,
): boolean {
  const isHighway = grade === 'highway';
  const { roads } = state;
  return Array.from({ length: roads.count }, (_, slot) => slot).some((slot) => {
    if ((roads.grade[slot] === ROAD_GRADE_CODE.HIGHWAY) !== isHighway) return false;
    if (isHighway && (roads.elevated[slot] === 1) !== elevated) return false;
    const path = getRoadSegmentTiles(state, slot);
    const last = path.length - 1;
    if (last === 0) return path[0] === tile;
    return (
      (path[0] === tile && stepDir(tile, path[1] ?? 0) === inward) ||
      (path[last] === tile && stepDir(tile, path[last - 1] ?? 0) === inward)
    );
  });
}

function appendUpgradeTile(
  runs: PlannedSubRun[],
  tile: PlannedRoadTile,
  preview: RoadPlanPreview,
  continues: boolean,
): void {
  const fromGrade = tile.existingGrade ?? preview.grade;
  const fromElevated = tile.existingElevated ?? preview.elevated;
  const last = runs[runs.length - 1];
  const isSameGrade =
    last?.kind === 'upgrade' && last.fromGrade === fromGrade && last.fromElevated === fromElevated;
  if (continues && isSameGrade) last.tiles.push(tile);
  else runs.push({ kind: 'upgrade', fromGrade, fromElevated, tiles: [tile] });
}

/**
 * 新建的一截和沿用的旧路能不能各管各的格子。
 *
 * 地面高速在接口处斜着跨过铁轨时不能：新建的一截要带上旧路那一格，路段里才看得到跨过铁轨的
 * 这一步，核价时才知道桥是它架的。
 */
function createJointCheck(
  state: CitySimState,
  preview: RoadPlanPreview,
): (from: number, to: number) => boolean {
  const railEdges =
    preview.grade === 'highway' && !preview.elevated
      ? getAllRailLayout(state).edges
      : new Set<number>();
  return (from, to) =>
    !crossesDiagonally(from, to, railEdges) &&
    hasRoadStartingToward(state, preview, to, stepDir(from, to));
}

/** 规划分好的各截。 */
export interface PlannedSubRuns {
  readonly runs: readonly PlannedSubRun[];
  /** 新建和换等级在拐弯处相接的格子；那一格要留一小截旧路，让新建的一截对得上。 */
  readonly cornerTiles: readonly PlannedRoadTile[];
}

/** 按每格的处理方式把规划分成几截；中间隔着沿用的旧路时各成一截。 */
export function partitionPlannedRoadSubRuns(
  state: CitySimState,
  preview: RoadPlanPreview,
  overlappedTiles: OverlappedTilesByElevation,
): PlannedSubRuns {
  const { tiles } = preview;
  const handling = tiles.map((tile) => classifyTile(tile, overlappedTiles));
  const pathTiles = tiles.map(({ tileIndex }) => tileIndex);
  const meetsEndToEnd = createJointCheck(state, preview);
  /** 新建的一截从第 `from` 格接到沿用的第 `to` 格；不能各管各的格子时共用那一格。 */
  const sharedTile = (from: number, to: number): PlannedRoadTile[] =>
    meetsEndToEnd(pathTiles[from] ?? 0, pathTiles[to] ?? 0) ? [] : tiles.slice(to, to + 1);
  const runs: PlannedSubRun[] = [];
  tiles.forEach((tile, i) => {
    const before = handling[i - 1];
    if (handling[i] === 'upgrade') {
      appendUpgradeTile(runs, tile, preview, before === 'upgrade');
      return;
    }
    if (handling[i] === 'reuse') return;
    if (before !== 'build') {
      runs.push({ kind: 'build', tiles: before === 'reuse' ? sharedTile(i, i - 1) : [] });
    }
    const run = runs[runs.length - 1];
    run?.tiles.push(tile);
    if (handling[i + 1] === 'reuse') run?.tiles.push(...sharedTile(i, i + 1));
  });
  return {
    runs: runs.filter(
      (run) => run.kind === 'upgrade' || run.tiles.some((tile) => tile.action !== 'unchanged'),
    ),
    cornerTiles: tiles.filter(
      (_, i) =>
        handling[i] === 'upgrade' &&
        turnsAt(pathTiles, i) &&
        (handling[i - 1] === 'build' || handling[i + 1] === 'build'),
    ),
  };
}
