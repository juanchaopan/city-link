/** 一个路口的 5×5 占地能不能放环岛，放不下的原因，以及要先搬走的楼。 */

import type { FacilityFootprintRect } from './facility-catalog';
import { buildNormalRoadDirMap, countRoadLegs, isDiagonalCrossTile } from './road-dir-map';
import type { RoadDirMap } from './road-dir-map';
import { getAdjacentDir8Bit } from './road-geometry';
import {
  isRoundaboutCenter,
  listRoundaboutBuildings,
  listRoundaboutsNear,
  listRoundaboutTiles,
  listSquareTiles,
  ROUNDABOUT_RADIUS,
} from './roundabout-footprint';
import { getRoadSegmentTiles, isTileReservedByPendingUpgrade, ROAD_GRADE_CODE } from './sim-state';
import type { CitySimState } from './sim-state';
import { getTileCorners, isFlatTile, isWaterAt, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 放不下环岛的原因；有几个时取排在最前面的一个。 */
export type RoundaboutSiteReason =
  | 'NEAR_MAP_EDGE'
  | 'NOT_FLAT'
  | 'HAS_WATER'
  | 'HAS_OTHER_ROAD'
  | 'HAS_RAIL'
  | 'HAS_PUBLIC_BUILDING'
  | 'OVERLAPS_ROUNDABOUT'
  | 'JUNCTIONS_TOO_CLOSE'
  | 'OFF_TILE_CENTER';

/** 占地判断的结果。 */
export interface RoundaboutSite {
  readonly valid: boolean;
  /** 放得下时没有原因。 */
  readonly reason?: RoundaboutSiteReason;
  /** 放得下时，占地上要先搬走的楼和农田，升序。 */
  readonly buildingIds: readonly number[];
}

/** 要判断的路口：代表格和合并在一起的全部路口格。 */
export interface JunctionTiles {
  readonly tileIndex: number;
  readonly mergedTiles: readonly number[];
}

/** 判断占地上有没有别的东西要看的城市，和这次一起规划的东西。 */
interface SiteOccupancyContext {
  readonly state: CitySimState;
  /** 已有的和这次规划的地面普通路。 */
  readonly dirMap: RoadDirMap;
  /** 高速和高架占的格子。 */
  readonly highwayTiles: ReadonlySet<number>;
  /** 公交线停靠的路面格。 */
  readonly busStopTiles: ReadonlySet<number>;
  /** 这次规划里附带修的匝道和立交。 */
  readonly plannedFacilities: readonly FacilityFootprintRect[];
  /** 这次规划里已经选成环岛的路口。 */
  readonly claimedCenters: ReadonlySet<number>;
}

/** 判断占地要看的全部内容，含地形。 */
export interface RoundaboutSiteContext extends SiteOccupancyContext {
  readonly terrain: SimTerrainView;
}

/** 收集全部高速和高架占的格子。 */
export function collectHighwayTiles(state: CitySimState): Set<number> {
  const tiles = new Set<number>();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if (roads.grade[slot] !== ROAD_GRADE_CODE.HIGHWAY && roads.elevated[slot] === 0) continue;
    for (const tile of getRoadSegmentTiles(state, slot)) tiles.add(tile);
  }
  return tiles;
}

/** 收集全部公交站；改线期间原来的站也算。 */
export function collectBusStopTiles(state: CitySimState): Set<number> {
  const lines = [...state.transitLines.values(), ...state.transitLineOriginals.values()];
  return new Set(lines.flatMap(({ mode, stops }) => (mode === 'bus' ? stops : [])));
}

/**
 * 占地里的一格路是不是从中心直着出来的。
 *
 * 靠里一圈只能通向中心和正外方；最外一圈出了占地可以转弯，但不能再分岔。
 */
function isStraightArmTile(dirMap: RoadDirMap, center: number, tile: number): boolean {
  const dx = tileXOf(tile) - tileXOf(center);
  const dy = tileYOf(tile) - tileYOf(center);
  const ring = Math.max(Math.abs(dx), Math.abs(dy));
  if (ring === 0) return true;
  const isOnRay = dx === 0 || dy === 0 || Math.abs(dx) === Math.abs(dy);
  if (!isOnRay || isDiagonalCrossTile(dirMap, tile)) return false;
  const step = getAdjacentDir8Bit(center, center + (tile - center) / ring);
  const back = getAdjacentDir8Bit(center + (tile - center) / ring, center);
  const mask = dirMap.get(tile) ?? 0;
  if ((mask & back) === 0) return false;
  return ring === ROUNDABOUT_RADIUS ? countRoadLegs(mask) <= 2 : (mask & ~(step | back)) === 0;
}

function hasOnlyStraightArms(dirMap: RoadDirMap, center: number): boolean {
  return listRoundaboutTiles(center).every(
    (tile) => !dirMap.has(tile) || isStraightArmTile(dirMap, center, tile),
  );
}

/** 修了规划的普通路以后，附近的环岛占地里会不会多出不是朝中心直着来的路。 */
export function crossesRoundabout(
  state: CitySimState,
  dirMap: RoadDirMap,
  plannedTiles: Iterable<number>,
): boolean {
  const centers = new Set<number>();
  // 两条斜路可以在占地外角交叉，路口格落进占地，所以多看一圈
  for (const tile of plannedTiles) {
    for (const center of listRoundaboutsNear(state, tile, ROUNDABOUT_RADIUS + 1)) {
      centers.add(center);
    }
  }
  return [...centers].some((center) => !hasOnlyStraightArms(dirMap, center));
}

function isNearMapEdge(center: number, mapSize: number): boolean {
  const x = tileXOf(center);
  const y = tileYOf(center);
  const max = mapSize - 1 - ROUNDABOUT_RADIUS;
  return Math.min(x, y) < ROUNDABOUT_RADIUS || Math.max(x, y) > max;
}

function isUneven(terrain: SimTerrainView, tiles: readonly number[]): boolean {
  const heights = new Set<number>();
  for (const tile of tiles) {
    if (isWaterAt(terrain, tile)) continue;
    const x = tileXOf(tile);
    const y = tileYOf(tile);
    if (!isFlatTile(terrain, x, y)) return true;
    heights.add(getTileCorners(terrain, x, y).minHeight);
  }
  return heights.size > 1;
}

function isInRect(tile: number, rect: FacilityFootprintRect): boolean {
  const dx = tileXOf(tile) - rect.anchorX;
  const dy = tileYOf(tile) - rect.anchorY;
  return dx >= 0 && dy >= 0 && dx < rect.width && dy < rect.depth;
}

/** 占着一格的设施算路（匝道和立交）还是公共建筑；没有设施时返回 undefined。 */
function classifyFacilityAt(state: CitySimState, tile: number): 'road' | 'building' | undefined {
  const facility = state.facilities.get(state.facilityGrid[tile] ?? 0);
  if (facility) {
    const isRoad = facility.subtype === 'ramp' || facility.subtype === 'interchange';
    return isRoad ? 'road' : 'building';
  }
  return isTileReservedByPendingUpgrade(state, tileXOf(tile), tileYOf(tile))
    ? 'building'
    : undefined;
}

function hasOtherRoad(
  { state, dirMap, highwayTiles, plannedFacilities }: SiteOccupancyContext,
  { tileIndex, mergedTiles }: JunctionTiles,
  tiles: readonly number[],
): boolean {
  const isCrossed = tiles.some(
    (tile) =>
      highwayTiles.has(tile) ||
      classifyFacilityAt(state, tile) === 'road' ||
      plannedFacilities.some((rect) => isInRect(tile, rect)),
  );
  if (isCrossed) return true;
  // 占好几格的路口没有唯一的中心，它自己的路不算别的路，由后面的原因说明
  return mergedTiles.length === 1 && !hasOnlyStraightArms(dirMap, tileIndex);
}

function overlapsRoundabout(
  { state, claimedCenters }: SiteOccupancyContext,
  { tileIndex, mergedTiles }: JunctionTiles,
): boolean {
  return listSquareTiles(tileIndex, ROUNDABOUT_RADIUS * 2).some(
    (tile) =>
      !mergedTiles.includes(tile) && (claimedCenters.has(tile) || isRoundaboutCenter(state, tile)),
  );
}

/** 路口只是两条斜路在格角交叉，没有再和别的路口合并。 */
function isPlainDiagonalCross(dirMap: RoadDirMap, mergedTiles: readonly number[]): boolean {
  return mergedTiles.length <= 2 && mergedTiles.every((tile) => isDiagonalCrossTile(dirMap, tile));
}

type SiteCheck = readonly [reason: RoundaboutSiteReason, failed: boolean];

function findFailedReason(checks: readonly SiteCheck[]): RoundaboutSiteReason | undefined {
  return checks.find(([, failed]) => failed)?.[0];
}

/** 占地上放不下的东西；楼和农田可以搬走，不算在内。 */
function findOccupancyReason(
  ctx: SiteOccupancyContext,
  junction: JunctionTiles,
  tiles: readonly number[],
): RoundaboutSiteReason | undefined {
  const { state, busStopTiles } = ctx;
  return findFailedReason([
    ['HAS_OTHER_ROAD', hasOtherRoad(ctx, junction, tiles)],
    ['HAS_RAIL', tiles.some((tile) => (state.railGrid[tile] ?? 0) !== 0)],
    [
      'HAS_PUBLIC_BUILDING',
      tiles.some(
        (tile) => busStopTiles.has(tile) || classifyFacilityAt(state, tile) === 'building',
      ),
    ],
    ['OVERLAPS_ROUNDABOUT', overlapsRoundabout(ctx, junction)],
  ]);
}

function findSiteReason(
  ctx: RoundaboutSiteContext,
  junction: JunctionTiles,
): RoundaboutSiteReason | undefined {
  const { terrain, dirMap } = ctx;
  const { tileIndex, mergedTiles } = junction;
  if (isNearMapEdge(tileIndex, terrain.size)) return 'NEAR_MAP_EDGE';
  const tiles = listRoundaboutTiles(tileIndex);
  const isOffCenter = isPlainDiagonalCross(dirMap, mergedTiles);
  return (
    findFailedReason([
      ['NOT_FLAT', isUneven(terrain, tiles)],
      ['HAS_WATER', tiles.some((tile) => isWaterAt(terrain, tile))],
    ]) ??
    findOccupancyReason(ctx, junction, tiles) ??
    findFailedReason([
      ['JUNCTIONS_TOO_CLOSE', mergedTiles.length > 1 && !isOffCenter],
      ['OFF_TILE_CENTER', isOffCenter],
    ])
  );
}

/** 判断一个路口的占地能不能放环岛；已经是环岛的路口不和自己冲突。 */
export function checkRoundaboutSite(
  ctx: RoundaboutSiteContext,
  junction: JunctionTiles,
): RoundaboutSite {
  const reason = findSiteReason(ctx, junction);
  if (reason) return { valid: false, reason, buildingIds: [] };
  return { valid: true, buildingIds: listRoundaboutBuildings(ctx.state, junction.tileIndex) };
}

/** 刚拆掉环岛的占地还能不能直接放回去：没有修上别的东西，也没有楼；地形没变过，不用再看。 */
export function hasRoomForRoundabout(state: CitySimState, center: number): boolean {
  if (listRoundaboutBuildings(state, center).length > 0) return false;
  const ctx: SiteOccupancyContext = {
    state,
    dirMap: buildNormalRoadDirMap(state),
    highwayTiles: collectHighwayTiles(state),
    busStopTiles: collectBusStopTiles(state),
    plannedFacilities: [],
    claimedCenters: new Set(),
  };
  const junction: JunctionTiles = { tileIndex: center, mergedTiles: [center] };
  return findOccupancyReason(ctx, junction, listRoundaboutTiles(center)) === undefined;
}
