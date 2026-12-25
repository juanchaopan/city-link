/**
 * 修路时出现的路口：识别、斜路在格角交叉的吸附、隔 1 格合并，以及每个路口是红绿灯还是环岛。
 *
 * 全部采用纯整数几何与确定性遍历，供 `road-planner` 预览与客户端虚影渲染共用。
 */

import type { IntersectionKind } from './codec-sections';
import type { FacilityFootprintRect } from './facility-catalog';
import {
  addPathToDirMap,
  buildNormalRoadDirMap,
  countRoadLegs,
  hasDiagonalCrossAt,
  isDiagonalCrossTile,
} from './road-dir-map';
import type { RoadDirMap } from './road-dir-map';
import { mergeConnectedIntersectionTiles, ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import { isRoundaboutCenter } from './roundabout-footprint';
import {
  checkRoundaboutSite,
  collectBusStopTiles,
  collectHighwayTiles,
  crossesRoundabout,
} from './roundabout-site';
import type { RoundaboutSite, RoundaboutSiteContext } from './roundabout-site';
import { SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { isFlatTile, isWaterAt, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 接了这么多条路的新路口，放得下环岛、占地上也没有楼时默认是环岛。 */
const ROUNDABOUT_DEFAULT_LEGS = 5;

/** 接了这么多条路才算路口。 */
const JUNCTION_MIN_LEGS = 3;

/** 路口不能修的原因。 */
export type IntersectionErrorCode = 'INTERSECTION_NOT_FLAT' | 'BLOCKED_BY_ROUNDABOUT';

/** 预览期识别到的单个路口（含隔 1 格合并结果）。 */
export interface PlannedIntersectionItem {
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
  readonly mergedTiles: number[];
  readonly legCount: number;
  readonly defaultKind: IntersectionKind;
  readonly kind: IntersectionKind;
  /** 类型由这次修路决定：新出现的路口，和接到 5 条路以上的红绿灯；其余路口保持原样。 */
  readonly isKindChoosable: boolean;
  /** 能不能选环岛、放不下的原因和占地上的楼。 */
  readonly roundaboutSite: RoundaboutSite;
  /** 这次选成环岛、要先搬走的楼；没有选环岛时为空。 */
  readonly expropriatedBuildingIds: readonly number[];
  readonly isNew: boolean;
  readonly snappedFromDiagonalCross: boolean;
  readonly valid: boolean;
  readonly errorCode?: 'INTERSECTION_NOT_FLAT';
}

/** 路口分析与合并结果。 */
export interface PlannedIntersectionAnalysis {
  readonly valid: boolean;
  readonly intersections: PlannedIntersectionItem[];
  /** 合并映射：每个成员格索引 -> 合并后大路口规范格索引。 */
  readonly mergeMap: Record<number, number>;
  readonly errorCodes: IntersectionErrorCode[];
}

/** 路口分析的可选输入。 */
export interface IntersectionAnalysisOptions {
  /** 玩家在预览里点选的类型（路口格 -> 类型）。 */
  readonly kindOverrides?: Readonly<Record<number, IntersectionKind>>;
  /** 这次规划里附带修的匝道和立交，环岛要避开。 */
  readonly plannedFacilities?: readonly FacilityFootprintRect[];
}

type CrossTileTest = (tile: number) => boolean;

function findIntersectionCandidates(dirMap: RoadDirMap, isCrossTile: CrossTileTest): number[] {
  return [...dirMap]
    .filter(([tile, mask]) => countRoadLegs(mask) >= JUNCTION_MIN_LEGS || isCrossTile(tile))
    .map(([tile]) => tile)
    .sort((a, b) => a - b);
}

/** 斜路交叉的四格里有规划的路，这处交叉才由这次规划吸附成路口。 */
function createPlannedCrossTest(
  dirMap: RoadDirMap,
  plannedTiles: ReadonlySet<number>,
): CrossTileTest {
  const isPlannedAt = (left: number): boolean =>
    hasDiagonalCrossAt(dirMap, left) &&
    [left, left + 1, left + SIM_MAP_SIZE, left + SIM_MAP_SIZE + 1].some((t) => plannedTiles.has(t));
  return (tile) => isPlannedAt(tile) || isPlannedAt(tile - 1);
}

function findGroupRoot(parent: Int32Array, idx: number): number {
  let root = idx;
  while ((parent[root] ?? root) !== root) root = parent[root] ?? root;
  return root;
}

function mergeCandidates(candidates: readonly number[], dirMap: RoadDirMap): number[][] {
  const tileToIdx = new Map<number, number>();
  const { parent } = mergeConnectedIntersectionTiles(candidates, {
    setIdx: (tile, idx) => {
      tileToIdx.set(tile, idx);
    },
    getIdx: (tile) => tileToIdx.get(tile) ?? -1,
    dirMaskOf: (tile) => dirMap.get(tile) ?? 0,
  });
  const groups = new Map<number, number[]>();
  candidates.forEach((tile, i) => {
    const root = findGroupRoot(parent, i);
    const list = groups.get(root);
    if (list) list.push(tile);
    else groups.set(root, [tile]);
  });
  return [...groups.values()];
}

function isStepInternalToGroup(
  tile: number,
  dirIdx: number,
  groupSet: ReadonlySet<number>,
): boolean {
  const dx = ROAD_DIR8_DX[dirIdx] ?? 0;
  const dy = ROAD_DIR8_DY[dirIdx] ?? 0;
  const x = tile & 255;
  const y = tile >> 8;
  for (let step = 1; step <= 2; step++) {
    const nx = x + dx * step;
    const ny = y + dy * step;
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) return false;
    if (groupSet.has(ny * SIM_MAP_SIZE + nx)) return true;
  }
  return false;
}

function computeGroupLegCount(
  groupTiles: readonly number[],
  dirMap: RoadDirMap,
  isCrossTile: CrossTileTest,
): number {
  if (groupTiles.length === 1) {
    const only = groupTiles[0] ?? 0;
    const legs = countRoadLegs(dirMap.get(only) ?? 0);
    return isCrossTile(only) ? Math.max(4, legs) : legs;
  }
  const groupSet = new Set(groupTiles);
  let external = 0;
  for (const tile of groupTiles) {
    const mask = dirMap.get(tile) ?? 0;
    for (let d = 0; d < 8; d++) {
      if ((mask & (1 << d)) === 0) continue;
      if (!isStepInternalToGroup(tile, d, groupSet)) external += 1;
    }
  }
  return external;
}

function isFlatLandTile(terrain: SimTerrainView, tileIndex: number): boolean {
  if (tileIndex < 0 || tileIndex >= terrain.surface.length) return false;
  if (isWaterAt(terrain, tileIndex)) return false;
  return isFlatTile(terrain, tileXOf(tileIndex, terrain.size), tileYOf(tileIndex, terrain.size));
}

interface IntersectionPlanContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly existingDirMap: RoadDirMap;
  readonly dirMap: RoadDirMap;
  readonly isCrossTile: CrossTileTest;
  readonly kindOverrides: Readonly<Record<number, IntersectionKind>>;
}

/** 还没有决定类型的路口。 */
type JunctionShape = Omit<
  PlannedIntersectionItem,
  'defaultKind' | 'kind' | 'roundaboutSite' | 'expropriatedBuildingIds'
>;

/** 这次修路前还没有这个路口，或者它是红绿灯、这次接上新路以后到了 5 条以上。 */
function isKindDecidedByPlan(
  { state, existingDirMap }: IntersectionPlanContext,
  tile: number,
  legCount: number,
): boolean {
  if (isRoundaboutCenter(state, tile)) return false;
  const existingLegs = countRoadLegs(existingDirMap.get(tile) ?? 0);
  const existed = existingLegs >= JUNCTION_MIN_LEGS || isDiagonalCrossTile(existingDirMap, tile);
  return !existed || (legCount >= ROUNDABOUT_DEFAULT_LEGS && legCount > existingLegs);
}

function describeJunction(ctx: IntersectionPlanContext, mergedTiles: number[]): JunctionShape {
  const { terrain, dirMap, existingDirMap, isCrossTile } = ctx;
  const tileIndex = mergedTiles[0] ?? 0;
  const legCount = computeGroupLegCount(mergedTiles, dirMap, isCrossTile);
  const valid = mergedTiles.every((tile) => isFlatLandTile(terrain, tile));
  return {
    tileIndex,
    x: tileXOf(tileIndex, terrain.size),
    y: tileYOf(tileIndex, terrain.size),
    mergedTiles,
    legCount,
    isKindChoosable: isKindDecidedByPlan(ctx, tileIndex, legCount),
    isNew: mergedTiles.some(
      (tile) => countRoadLegs(existingDirMap.get(tile) ?? 0) < JUNCTION_MIN_LEGS,
    ),
    snappedFromDiagonalCross: mergedTiles.some(isCrossTile),
    valid,
    ...(valid ? {} : { errorCode: 'INTERSECTION_NOT_FLAT' as const }),
  };
}

function findKindOverride(
  { kindOverrides }: IntersectionPlanContext,
  { mergedTiles }: JunctionShape,
): IntersectionKind | undefined {
  const tile = mergedTiles.find((t) => kindOverrides[t] !== undefined);
  return tile === undefined ? undefined : kindOverrides[tile];
}

function resolveKind(
  ctx: IntersectionPlanContext,
  shape: JunctionShape,
  site: RoundaboutSite,
): Pick<PlannedIntersectionItem, 'defaultKind' | 'kind'> {
  if (!shape.isKindChoosable) {
    const isRoundabout = shape.mergedTiles.some((tile) => isRoundaboutCenter(ctx.state, tile));
    const kind = isRoundabout ? 'roundabout' : 'signal';
    return { defaultKind: kind, kind };
  }
  const prefersRoundabout =
    shape.legCount >= ROUNDABOUT_DEFAULT_LEGS && site.valid && site.buildingIds.length === 0;
  const defaultKind = prefersRoundabout ? 'roundabout' : 'signal';
  return {
    defaultKind,
    kind: site.valid ? (findKindOverride(ctx, shape) ?? defaultKind) : 'signal',
  };
}

function createSiteContext(
  base: Pick<RoundaboutSiteContext, 'state' | 'terrain' | 'dirMap'>,
  plannedFacilities: readonly FacilityFootprintRect[],
  claimedCenters: ReadonlySet<number>,
): RoundaboutSiteContext {
  return {
    ...base,
    highwayTiles: collectHighwayTiles(base.state),
    busStopTiles: collectBusStopTiles(base.state),
    plannedFacilities,
    claimedCenters,
  };
}

/** 定下每个路口的类型：玩家点选成环岛的先占地，其余的再按格子顺序判断。 */
function decideKinds(
  ctx: IntersectionPlanContext,
  shapes: readonly JunctionShape[],
  plannedFacilities: readonly FacilityFootprintRect[],
): PlannedIntersectionItem[] {
  const claimedCenters = new Set<number>();
  const siteCtx = createSiteContext(ctx, plannedFacilities, claimedCenters);
  const isPicked = (shape: JunctionShape): boolean =>
    shape.isKindChoosable && findKindOverride(ctx, shape) === 'roundabout';
  const ordered = [...shapes.filter(isPicked), ...shapes.filter((shape) => !isPicked(shape))];
  return ordered
    .map((shape) => {
      const roundaboutSite = checkRoundaboutSite(siteCtx, shape);
      const kinds = resolveKind(ctx, shape, roundaboutSite);
      const isChosen = shape.isKindChoosable && kinds.kind === 'roundabout';
      if (isChosen) claimedCenters.add(shape.tileIndex);
      const expropriatedBuildingIds = isChosen ? roundaboutSite.buildingIds : [];
      return { ...shape, ...kinds, roundaboutSite, expropriatedBuildingIds };
    })
    .sort((a, b) => a.tileIndex - b.tileIndex);
}

/**
 * 分析普通道路规划产生的新路口、斜路交叉吸附与隔 1 格路口合并（切比雪夫距离 ≤ 2），
 * 给出每个路口的类型，并检查规划的路有没有修进环岛占地。
 */
export function analyzePlannedIntersections(
  state: CitySimState,
  terrain: SimTerrainView,
  plannedTiles: readonly number[],
  { kindOverrides = {}, plannedFacilities = [] }: IntersectionAnalysisOptions = {},
): PlannedIntersectionAnalysis {
  const existingDirMap = buildNormalRoadDirMap(state);
  const dirMap = new Map(existingDirMap);
  addPathToDirMap(dirMap, plannedTiles);
  const plannedTileSet = new Set(plannedTiles);
  const isCrossTile = createPlannedCrossTest(dirMap, plannedTileSet);
  const groups = mergeCandidates(findIntersectionCandidates(dirMap, isCrossTile), dirMap);

  const mergeMap: Record<number, number> = {};
  for (const group of groups) {
    for (const tile of group) mergeMap[tile] = group[0] ?? 0;
  }
  const ctx = { state, terrain, existingDirMap, dirMap, isCrossTile, kindOverrides };
  const shapes = groups
    .filter((group) => group.some((tile) => plannedTileSet.has(tile) || isCrossTile(tile)))
    .map((group) => describeJunction(ctx, group));
  const intersections = decideKinds(ctx, shapes, plannedFacilities);

  const errorCodes: IntersectionErrorCode[] = [];
  if (intersections.some(({ valid }) => !valid)) errorCodes.push('INTERSECTION_NOT_FLAT');
  if (crossesRoundabout(state, dirMap, plannedTileSet)) errorCodes.push('BLOCKED_BY_ROUNDABOUT');
  return { valid: errorCodes.length === 0, intersections, mergeMap, errorCodes };
}

/**
 * 判断一个已经建成的路口能不能放环岛；指定格不在路口上时返回 undefined。
 *
 * 在建的路也算在内，免得完工以后和环岛冲突。
 */
export function previewRoundaboutSite(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
): RoundaboutSite | undefined {
  const dirMap = buildNormalRoadDirMap(state);
  const candidates = findIntersectionCandidates(dirMap, (tile) =>
    isDiagonalCrossTile(dirMap, tile),
  );
  const mergedTiles = mergeCandidates(candidates, dirMap).find((group) =>
    group.includes(tileIndex),
  );
  if (!mergedTiles) return undefined;
  return checkRoundaboutSite(createSiteContext({ state, terrain, dirMap }, [], new Set()), {
    tileIndex: mergedTiles[0] ?? tileIndex,
    mergedTiles,
  });
}
