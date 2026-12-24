/**
 * 把规划的一笔路分成要新建、要换等级和沿用已有路面的几截，并保证各截和旧路在接口处仍然相通。
 *
 * 路网只认同格相接和笔直对着挨在一起的端点。接口两边笔直相对时各管各的格子；在拐弯处分截、
 * 接到一条路的中间，或接口正好斜着跨过铁轨时，两边共用接口那一格。
 *
 * 一笔可以走回头路：走过的一步不再施工，从走过的格子岔出去时另起一截。几截都经过的格子每一截
 * 都带上，只有第一次经过时付钱。
 */

import type { RoadGrade } from '@city-link/protocol';
import { stepDir } from './line-path';
import { splitPathIntoStrokes } from './path-strokes';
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

/** 规划里一格的内容和处理方式。 */
interface HandledTile {
  readonly tile: PlannedRoadTile;
  readonly handling: TileHandling;
}

/** 规划分好的各截。 */
export interface PlannedSubRuns {
  readonly runs: readonly PlannedSubRun[];
  /** 新建和换等级在拐弯处相接的格子；那一格要留一小截旧路，让新建的一截对得上。 */
  readonly cornerTiles: readonly PlannedRoadTile[];
}

/** 逐段把规划分成要施工的各截。 */
class SubRunCollector {
  readonly runs: PlannedSubRun[] = [];
  readonly corners: PlannedRoadTile[] = [];
  private readonly preview: RoadPlanPreview;
  private readonly meetsEndToEnd: (from: number, to: number) => boolean;

  constructor(state: CitySimState, preview: RoadPlanPreview) {
    this.preview = preview;
    this.meetsEndToEnd = createJointCheck(state, preview);
  }

  /** 中间隔着沿用的旧路时各成一截。 */
  addStroke(stroke: readonly HandledTile[]): void {
    const pathTiles = stroke.map(({ tile }) => tile.tileIndex);
    stroke.forEach(({ tile, handling }, i) => {
      if (handling === 'build') this.addBuildTile(stroke, i, tile);
      if (handling !== 'upgrade') return;
      const before = stroke[i - 1]?.handling;
      const isBesideBuild = before === 'build' || stroke[i + 1]?.handling === 'build';
      if (isBesideBuild && turnsAt(pathTiles, i)) this.corners.push(tile);
      this.addUpgradeTile(tile, before === 'upgrade');
    });
  }

  private addUpgradeTile(tile: PlannedRoadTile, continues: boolean): void {
    const fromGrade = tile.existingGrade ?? this.preview.grade;
    const fromElevated = tile.existingElevated ?? this.preview.elevated;
    const last = this.runs[this.runs.length - 1];
    const isSameSpec =
      last?.kind === 'upgrade' &&
      last.fromGrade === fromGrade &&
      last.fromElevated === fromElevated;
    if (continues && isSameSpec) last.tiles.push(tile);
    else this.runs.push({ kind: 'upgrade', fromGrade, fromElevated, tiles: [tile] });
  }

  private addBuildTile(stroke: readonly HandledTile[], index: number, tile: PlannedRoadTile): void {
    const before = stroke[index - 1];
    if (before?.handling !== 'build') {
      this.runs.push({ kind: 'build', tiles: this.listSharedTile(tile, before) });
    }
    const after = this.listSharedTile(tile, stroke[index + 1]);
    this.runs[this.runs.length - 1]?.tiles.push(tile, ...after);
  }

  /** 新建的格子接到沿用的旧路时，两边不能各管各的格子就共用旧路那一格。 */
  private listSharedTile(from: PlannedRoadTile, to: HandledTile | undefined): PlannedRoadTile[] {
    if (to?.handling !== 'reuse') return [];
    return this.meetsEndToEnd(from.tileIndex, to.tile.tileIndex) ? [] : [to.tile];
  }
}

/**
 * 让几截新建的高速在共用的格子处首尾相接。
 *
 * 高速只有首尾相接才共用路面，从另一截中间穿过要另付造价；同一笔里重复的格子只付一次，
 * 所以在别的截也经过的格子处断开，两边都带上那一格，造价算在前一边。
 * 绕回来和自己相交的一截断开以后，断出来的几段又会共用格子，所以要接着断，直到只在两头共用。
 */
function joinHighwayRunsEndToEnd(runs: readonly PlannedSubRun[]): PlannedSubRun[] {
  const runCount = new Map<number, number>();
  for (const { kind, tiles } of runs) {
    if (kind !== 'build') continue;
    for (const tileIndex of new Set(tiles.map((tile) => tile.tileIndex))) {
      runCount.set(tileIndex, (runCount.get(tileIndex) ?? 0) + 1);
    }
  }
  const joined = runs.flatMap((run): PlannedSubRun[] => {
    if (run.kind !== 'build') return [run];
    const pieces: PlannedRoadTile[][] = [[]];
    run.tiles.forEach((tile, i) => {
      pieces[pieces.length - 1]?.push(tile);
      const isInner = i > 0 && i < run.tiles.length - 1;
      if (isInner && (runCount.get(tile.tileIndex) ?? 0) > 1) {
        pieces.push([{ ...tile, tileCost: 0, isLayerHeld: true }]);
      }
    });
    return pieces.map((tiles) => ({ kind: 'build', tiles }));
  });
  return joined.length === runs.length ? joined : joinHighwayRunsEndToEnd(joined);
}

/** 按每格的处理方式把规划分成几截。 */
export function partitionPlannedRoadSubRuns(
  state: CitySimState,
  preview: RoadPlanPreview,
  overlappedTiles: OverlappedTilesByElevation,
): PlannedSubRuns {
  const tiles = preview.tiles.map((tile) => ({
    tile,
    handling: classifyTile(tile, overlappedTiles),
  }));
  const collector = new SubRunCollector(state, preview);
  for (const { start, end } of splitPathIntoStrokes(preview.pathTiles)) {
    collector.addStroke(tiles.slice(start, end + 1));
  }
  const runs = collector.runs.filter(
    (run) => run.kind === 'upgrade' || run.tiles.some((tile) => tile.action !== 'unchanged'),
  );
  return {
    runs: preview.grade === 'highway' ? joinHighwayRunsEndToEnd(runs) : runs,
    cornerTiles: collector.corners,
  };
}
