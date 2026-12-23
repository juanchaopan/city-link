/**
 * 铁轨与道路交叉的统一判定：新画铁轨穿过已有的路、新画的路穿过已有铁轨，走同一套规则。
 *
 * - 与两车道、四车道直着相交成为平交道口，平地和坡上都行，不能落在路口格、桥和水面上；
 * - 与地面高速直着相交时后修的一方架跨线桥，每处只架一格，客户端报价和服务端核价都按这里算；
 * - 高架高速和铁轨互不影响。
 */

import { addPathDirMasks, crossingDiagonal, forEachPathEdge, tileEdgeKey } from './rail-network';
import type { RailLayout } from './rail-network';
import type { RoadOccupancyLookup } from './road-geometry';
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

/** 被一条线穿过的那些线占着的格子和相邻边。 */
export interface CrossedLines {
  readonly hasTile: (tile: number) => boolean;
  /** 参数是 `tileEdgeKey` 的键。 */
  readonly hasEdge: (edgeKey: number) => boolean;
}

function toCrossedLines(layer: Pick<RailLayout, 'dirMasks' | 'edges'>): CrossedLines {
  return {
    hasTile: (tile) => layer.dirMasks.has(tile),
    hasEdge: (edgeKey) => layer.edges.has(edgeKey),
  };
}

/** 两条斜线在四格中间交叉的位置：线自己的两格，和被穿过的线的两格。 */
interface DiagonalSite {
  readonly from: number;
  readonly to: number;
  readonly crossed: readonly [number, number];
}

interface CrossingSites {
  /** 同格相交的格子。 */
  readonly sharedTiles: readonly number[];
  readonly diagonalSites: readonly DiagonalSite[];
}

function collectCrossingSites(tiles: readonly number[], crossed: CrossedLines): CrossingSites {
  const diagonalSites: DiagonalSite[] = [];
  forEachPathEdge(tiles, (from, to) => {
    const other = crossingDiagonal(from, to);
    if (other && crossed.hasEdge(tileEdgeKey(other[0], other[1]))) {
      diagonalSites.push({ from, to, crossed: other });
    }
  });
  return { sharedTiles: [...new Set(tiles)].filter(crossed.hasTile), diagonalSites };
}

/** 一条线穿过另一些线时，跨线桥架在哪几格的判断输入。 */
export interface OverpassInput {
  readonly tiles: readonly number[];
  readonly crossed: CrossedLines;
  /** 这一格原来就有这条线，不是这次修的。 */
  readonly isLaid: (tile: number) => boolean;
}

/**
 * 一条线上架跨线桥的格子，每处相交一格。
 *
 * 同格相交时桥就在这一格；两条斜线在四格中间相交时，桥算在这次新修的一格上，两格都是新修的
 * 算编号小的一格，所以价钱和画线的方向、线在哪里分段都没有关系。
 */
export function findOverpassTiles({ tiles, crossed, isLaid }: OverpassInput): Set<number> {
  const { sharedTiles, diagonalSites } = collectCrossingSites(tiles, crossed);
  const bridgeTileOf = ({ from, to }: DiagonalSite): number => {
    if (isLaid(from) !== isLaid(to)) return isLaid(from) ? to : from;
    return Math.min(from, to);
  };
  return new Set([...sharedTiles, ...diagonalSites.map(bridgeTileOf)]);
}

/** 这条边斜着从已有的线中间穿过。 */
export function crossesDiagonally(
  from: number,
  to: number,
  edges: Pick<ReadonlySet<number>, 'has'>,
): boolean {
  const other = crossingDiagonal(from, to);
  return other !== undefined && edges.has(tileEdgeKey(other[0], other[1]));
}

/** 地面高速跨过铁轨的格子按跨普通道路计价，其余格子照原来的占位。 */
export function withOverpassTiles(
  lookup: RoadOccupancyLookup,
  overpassTiles: ReadonlySet<number>,
): RoadOccupancyLookup {
  if (overpassTiles.size === 0) return lookup;
  return (tile) =>
    overpassTiles.has(tile) ? { ...lookup(tile), hasGroundNormal: true } : lookup(tile);
}

/** 一条线路和另一层线路的交叉检查输入。 */
interface PlanCrossingContext {
  readonly planTiles: readonly number[];
  readonly rail: RailLayout;
  readonly road: RoadLayer;
  /** 被新画线路穿过的已有线路。 */
  readonly crossed: CrossedLines;
}

/** 同格相交处都是两条直线相交。 */
function crossesStraight({ rail, road }: PlanCrossingContext, tiles: readonly number[]): boolean {
  return tiles.every((tile) => {
    const railMask = rail.dirMasks.get(tile);
    const roadMask = road.dirMasks.get(tile);
    if (railMask === undefined || roadMask === undefined) return true;
    return isStraightDirMask(railMask) && isStraightDirMask(roadMask) && railMask !== roadMask;
  });
}

/** 平交道口占到的全部格子都要在陆地上，且都不在路口上。 */
function analyzeLevelCrossings(
  ctx: PlanCrossingContext,
  isBlocked: (tile: number) => boolean,
): { readonly valid: boolean; readonly tiles: readonly number[] } {
  const { sharedTiles, diagonalSites } = collectCrossingSites(ctx.planTiles, ctx.crossed);
  const siteTiles = diagonalSites.flatMap(({ from, to, crossed }) => [from, to, ...crossed]);
  const tiles = [...new Set([...sharedTiles, ...siteTiles])].sort((a, b) => a - b);
  return { valid: crossesStraight(ctx, sharedTiles) && !tiles.some(isBlocked), tiles };
}

/** 与地面高速的交叉：是否都直着穿过，以及线路上要架跨线桥的格子。 */
function analyzeOverpasses(
  ctx: PlanCrossingContext,
  isLaid: (tile: number) => boolean,
): { readonly valid: boolean; readonly tiles: ReadonlySet<number> } {
  const { planTiles, crossed } = ctx;
  return {
    valid: crossesStraight(ctx, planTiles.filter(crossed.hasTile)),
    tiles: findOverpassTiles({ tiles: planTiles, crossed, isLaid }),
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

/** 新画铁轨时的交叉检查输入。 */
export interface RailPlanCrossingInput {
  readonly planTiles: readonly number[];
  /** 已有铁轨加上新画铁轨的布局。 */
  readonly combined: RailLayout;
  /** 可以沿用的已有铁轨。 */
  readonly usable: RailLayout;
}

/** 检查新画铁轨与已有地面道路的交叉。 */
export function analyzeRailPlanCrossings(
  state: CitySimState,
  terrain: SimTerrainView,
  { planTiles, combined, usable }: RailPlanCrossingInput,
): RailCrossingAnalysis {
  if (state.roads.count === 0) return NO_CROSSINGS;
  const contextOf = (kind: GroundRoadLayer): PlanCrossingContext => {
    const road = collectGroundRoadLayer(state, kind);
    return { planTiles, rail: combined, road, crossed: toCrossedLines(road) };
  };
  const level = analyzeLevelCrossings(
    contextOf('normal'),
    createLevelCrossingBlocker(state, terrain, NO_TILES),
  );
  const over = analyzeOverpasses(contextOf('highway'), (tile) => usable.dirMasks.has(tile));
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
  /** 规划沿用的同层旧路占着这一格。 */
  readonly isLaid: (tile: number) => boolean;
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
  const ctx = { planTiles, rail, road, crossed: toCrossedLines(rail) };
  if (layer === 'highway') {
    const over = analyzeOverpasses(ctx, input.isLaid);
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
