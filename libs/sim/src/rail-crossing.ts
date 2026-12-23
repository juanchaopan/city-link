/**
 * 铁轨与道路交叉的统一判定：新画铁轨穿过已有的路、新画的路穿过已有铁轨，走同一套规则。
 *
 * - 与两车道、四车道直着相交成为平交道口，平地和坡上都行，不能落在路口格、桥和水面上；
 * - 与地面高速直着相交时后修的一方架跨线桥；
 * - 高架高速和铁轨互不影响。
 */

import { addPathDirMasks, crossingDiagonal, forEachPathEdge, tileEdgeKey } from './rail-network';
import type { RailLayout } from './rail-network';
import { getRoadSegmentTiles, ROAD_GRADE_CODE } from './sim-state';
import type { CitySimState } from './sim-state';
import { isFlatTile, isWaterAt, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 会和铁轨相交的地面道路层。 */
export type GroundRoadLayer = 'normal' | 'highway';

/** 一层地面道路的逐格方向和相邻边。 */
export interface RoadLayer {
  readonly dirMasks: Map<number, number>;
  readonly edges: Set<number>;
}

/** 交叉检查结果。 */
export interface RailCrossingAnalysis {
  readonly valid: boolean;
  /** 平交道口所在的格子，升序。 */
  readonly levelCrossingTiles: readonly number[];
  /** 新画线路需要架跨线桥的格子。 */
  readonly overpassTiles: ReadonlySet<number>;
}

const STRAIGHT_DIR_MASKS: ReadonlySet<number> = new Set([
  (1 << 0) | (1 << 7),
  (1 << 1) | (1 << 6),
  (1 << 2) | (1 << 5),
  (1 << 3) | (1 << 4),
]);

/** 判断方向位是否恰好是一条直线的两头。 */
export function isStraightDirMask(mask: number): boolean {
  return STRAIGHT_DIR_MASKS.has(mask);
}

/** 判断某格是否为平坦的陆地。 */
export function isLevelLand(terrain: SimTerrainView, tile: number): boolean {
  return (
    !isWaterAt(terrain, tile) &&
    isFlatTile(terrain, tileXOf(tile, terrain.size), tileYOf(tile, terrain.size))
  );
}

function addPathToLayer(layer: RoadLayer, tiles: ArrayLike<number>): void {
  addPathDirMasks(layer.dirMasks, tiles);
  forEachPathEdge(tiles, (from, to) => layer.edges.add(tileEdgeKey(from, to)));
}

/** 把同一层的若干条路并成逐格方向和相邻边。 */
export function buildRoadLayer(paths: Iterable<ArrayLike<number>>): RoadLayer {
  const layer: RoadLayer = { dirMasks: new Map(), edges: new Set() };
  for (const tiles of paths) addPathToLayer(layer, tiles);
  return layer;
}

function collectGroundRoadLayer(state: CitySimState, kind: GroundRoadLayer): RoadLayer {
  const paths: ArrayLike<number>[] = [];
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const isHighway = roads.grade[slot] === ROAD_GRADE_CODE.HIGHWAY;
    if (isHighway !== (kind === 'highway') || roads.elevated[slot] !== 0) continue;
    paths.push(getRoadSegmentTiles(state, slot));
  }
  return buildRoadLayer(paths);
}

function crossesStraight(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return isStraightDirMask(a) && isStraightDirMask(b) && a !== b;
}

/** 一条线路和另一层线路的交叉检查输入。 */
export interface CrossingContext {
  readonly planTiles: readonly number[];
  readonly rail: RailLayout;
  readonly road: RoadLayer;
  /** 被新画线路穿过的已有线路的相邻边。 */
  readonly existingEdges: ReadonlySet<number>;
}

interface CrossingSites {
  /** 同格相交处是否都是直着穿过。 */
  readonly straight: boolean;
  /** 同格相交的格子。 */
  readonly sharedTiles: readonly number[];
  /** 两条斜线在四格中间交叉的位置；`from` 是新画线路先经过的一格。 */
  readonly diagonalSites: readonly { readonly from: number; readonly tiles: readonly number[] }[];
}

function collectCrossingSites(ctx: CrossingContext): CrossingSites {
  const { planTiles, rail, road, existingEdges } = ctx;
  const sharedTiles = [...new Set(planTiles)].filter(
    (tile) => rail.dirMasks.has(tile) && road.dirMasks.has(tile),
  );
  const diagonalSites: { from: number; tiles: number[] }[] = [];
  forEachPathEdge(planTiles, (from, to) => {
    const other = crossingDiagonal(from, to);
    if (other && existingEdges.has(tileEdgeKey(other[0], other[1]))) {
      diagonalSites.push({ from, tiles: [from, to, ...other] });
    }
  });
  return {
    straight: sharedTiles.every((tile) =>
      crossesStraight(rail.dirMasks.get(tile), road.dirMasks.get(tile)),
    ),
    sharedTiles,
    diagonalSites,
  };
}

/** 平交道口占到的全部格子都要在陆地上，且都不在路口上。 */
function analyzeLevelCrossings(
  ctx: CrossingContext,
  isBlocked: (tile: number) => boolean,
): { readonly valid: boolean; readonly tiles: readonly number[] } {
  const { straight, sharedTiles, diagonalSites } = collectCrossingSites(ctx);
  const tiles = [...new Set([...sharedTiles, ...diagonalSites.flatMap((site) => site.tiles)])];
  tiles.sort((a, b) => a - b);
  return { valid: straight && !tiles.some(isBlocked), tiles };
}

/** 与地面高速的交叉：是否都直着穿过，以及线路上要架跨线桥的格子。 */
export function analyzeOverpasses(ctx: CrossingContext): {
  readonly valid: boolean;
  readonly tiles: ReadonlySet<number>;
} {
  const { straight, sharedTiles, diagonalSites } = collectCrossingSites(ctx);
  return {
    valid: straight,
    tiles: new Set([...sharedTiles, ...diagonalSites.map((site) => site.from)]),
  };
}

const NO_TILES: ReadonlySet<number> = new Set<number>();

const NO_CROSSINGS: RailCrossingAnalysis = {
  valid: true,
  levelCrossingTiles: [],
  overpassTiles: NO_TILES,
};

/** 水面上的路和铁轨都是桥，所以桥和水面用同一个判断。 */
function createLevelCrossingBlocker(
  state: CitySimState,
  terrain: SimTerrainView,
  plannedIntersectionTiles: ReadonlySet<number>,
): (tile: number) => boolean {
  return (tile) =>
    isWaterAt(terrain, tile) ||
    plannedIntersectionTiles.has(tile) ||
    (state.intersectionGrid[tile] ?? 0) !== 0;
}

/** 检查新画铁轨与已有地面道路的交叉；`combinedRail` 是已有铁轨加上新画铁轨的布局。 */
export function analyzeRailPlanCrossings(
  state: CitySimState,
  terrain: SimTerrainView,
  planTiles: readonly number[],
  combinedRail: RailLayout,
): RailCrossingAnalysis {
  if (state.roads.count === 0) return NO_CROSSINGS;
  const normal = collectGroundRoadLayer(state, 'normal');
  const highway = collectGroundRoadLayer(state, 'highway');
  const base = { planTiles, rail: combinedRail };
  const level = analyzeLevelCrossings(
    { ...base, road: normal, existingEdges: normal.edges },
    createLevelCrossingBlocker(state, terrain, NO_TILES),
  );
  const over = analyzeOverpasses({ ...base, road: highway, existingEdges: highway.edges });
  return {
    valid: level.valid && over.valid,
    levelCrossingTiles: level.tiles,
    overpassTiles: over.tiles,
  };
}

/** 新画地面道路时的交叉检查输入。 */
export interface RoadPlanCrossingInput {
  readonly planTiles: readonly number[];
  readonly layer: GroundRoadLayer;
  /** 本次规划形成或改动的路口所占格子。 */
  readonly plannedIntersectionTiles: ReadonlySet<number>;
}

/** 检查新画地面道路与已有铁轨的交叉；`rail` 是全部已有铁轨（含在建）的布局。 */
export function analyzeRoadPlanCrossings(
  state: CitySimState,
  terrain: SimTerrainView,
  rail: RailLayout,
  input: RoadPlanCrossingInput,
): RailCrossingAnalysis {
  if (rail.dirMasks.size === 0) return NO_CROSSINGS;
  const { planTiles, layer, plannedIntersectionTiles } = input;
  const road = collectGroundRoadLayer(state, layer);
  addPathToLayer(road, planTiles);
  const ctx = { planTiles, rail, road, existingEdges: rail.edges };
  if (layer === 'highway') {
    const over = analyzeOverpasses(ctx);
    return { ...NO_CROSSINGS, valid: over.valid, overpassTiles: over.tiles };
  }
  const level = analyzeLevelCrossings(
    ctx,
    createLevelCrossingBlocker(state, terrain, plannedIntersectionTiles),
  );
  const intersectionOnRail = [...plannedIntersectionTiles].some((tile) => rail.dirMasks.has(tile));
  return {
    ...NO_CROSSINGS,
    valid: level.valid && !intersectionOnRail,
    levelCrossingTiles: level.tiles,
  };
}

/**
 * 两个方向位能不能是两条直线在一格上相交；只有一个方向或没有方向的，可能是还没拼全的半截线，算能。
 */
export function canCrossStraight(a: number, b: number): boolean {
  const axesOf = (mask: number): number[] =>
    [...STRAIGHT_DIR_MASKS].filter((axis) => (mask & ~axis) === 0);
  const axesOfB = axesOf(b);
  return axesOf(a).some((axis) => axesOfB.some((other) => other !== axis));
}
