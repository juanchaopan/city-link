/**
 * 拆除工具的只读预览：解析选区命中的道路、铁轨、楼、设施和选中的线路，并估算断路影响。
 *
 * 道路和铁轨都按两个路口（交汇点）或端点之间的一段来选；火车站压着的铁轨要先拆车站，
 * 框里连车站一起选中时，框内的铁轨跟着拆。
 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { sumPopulationByIds } from './plan-helpers';
import { selectRailSections } from './rail-sections';
import type { RailSection } from './rail-sections';
import { collectOperationalNormalRoadTiles, hasNormalRoadAdjacentToRect } from './road-geometry';
import {
  collectRemainingNormalRoadTiles,
  listRemainingRoads,
  selectRoadSections,
} from './road-sections';
import type { RemainingRoads, RoadSection } from './road-sections';
import { SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { findStationsOnlyServing, findTransitLinesToSuspend } from './transit-demolish';

export type { RailSection } from './rail-sections';
export type { RoadSection } from './road-sections';

/** 网格轴对齐矩形选区。 */
export interface TileRectInput {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** 拆除工具选区输入（支持点选、拖动连选、点格或框选）。 */
export interface DemolishSelectionInput {
  /** 按编号选中整条路；点格和框选只选中碰到的那几段。 */
  readonly roadSegmentIds?: readonly number[];
  readonly buildingIds?: readonly number[];
  readonly facilityIds?: readonly number[];
  readonly tiles?: readonly number[];
  readonly rect?: TileRectInput;
  /** 只选铁轨的格子；道口上要单独拆铁轨、不动道路时用。 */
  readonly railTiles?: readonly number[];
  /** 整条拆掉的公交线和地铁线；只能按编号选，点格和框选选不到线。 */
  readonly transitLineIds?: readonly number[];
}

/** 拆除预览结果（免费且负资金可用）。 */
export interface DemolishPreview {
  readonly valid: boolean;
  readonly canAfford: true;
  readonly canConfirm: boolean;
  readonly totalCost: 0;
  readonly shortfall: 0;
  readonly undoWindowSec: number;
  /** 有路段要拆的道路，升序；具体拆哪几段见 `roadSections`。 */
  readonly roadSegmentIds: readonly number[];
  /** 要拆的路段，按道路编号和起始下标升序。 */
  readonly roadSections?: readonly RoadSection[];
  readonly buildingIds: readonly number[];
  /** 要拆的设施，含只属于所拆地铁线的站。 */
  readonly facilityIds: readonly number[];
  /** 要拆的铁轨，按铁轨编号和起始下标升序。 */
  readonly railSections?: readonly RailSection[];
  /** 压着选中铁轨、必须先拆的车站；被压着的铁轨不在 `railSections` 里。 */
  readonly blockingStationIds?: readonly number[];
  /** 要整条拆掉的线路。 */
  readonly transitLineIds?: readonly number[];
  /** 拆掉选中的路和地铁站以后会暂停的线路。 */
  readonly suspendedTransitLineIds?: readonly number[];
  readonly disconnectedBuildingIds: readonly number[];
  readonly disconnectedBuildingCount: number;
  readonly disconnectedPopulation: number;
  readonly demolishedBuildingPopulation: number;
  readonly totalAffectedPopulation: number;
}

/** 点选的格子和框里的格子；出界的不算。 */
function collectSelectedTiles({ tiles, rect }: DemolishSelectionInput): Set<number> {
  const selected = new Set(tiles?.filter((tile) => tile >= 0 && tile < SIM_TILE_COUNT));
  if (!rect) return selected;
  const minX = clampInt(Math.min(rect.x0, rect.x1), 0, SIM_MAP_SIZE - 1);
  const maxX = clampInt(Math.max(rect.x0, rect.x1), 0, SIM_MAP_SIZE - 1);
  const minY = clampInt(Math.min(rect.y0, rect.y1), 0, SIM_MAP_SIZE - 1);
  const maxY = clampInt(Math.max(rect.y0, rect.y1), 0, SIM_MAP_SIZE - 1);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      selected.add(tileIndexOf(x, y, SIM_MAP_SIZE));
    }
  }
  return selected;
}

function listGridIds(grid: Uint32Array, tiles: ReadonlySet<number>): number[] {
  return [...tiles].map((tile) => grid[tile] ?? 0).filter((id) => id > 0);
}

function filterSortedIds(ids: Iterable<number>, isActive: (id: number) => boolean): number[] {
  return [...new Set(ids)].filter(isActive).sort((a, b) => a - b);
}

function resolveDemolishSelection(state: CitySimState, selection: DemolishSelectionInput) {
  const selectedTiles = collectSelectedTiles(selection);
  const transitLineIds = filterSortedIds(
    selection.transitLineIds ?? [],
    (id) => state.transitLines.get(id)?.status === 'active',
  );
  const hitFacilityIds = listGridIds(state.facilityGrid, selectedTiles);
  const facilityIds = filterSortedIds(
    [
      ...(selection.facilityIds ?? []),
      ...hitFacilityIds,
      ...findStationsOnlyServing(state, transitLineIds),
    ],
    (id) => state.facilities.get(id)?.status === 'active',
  );
  const roadSections = selectRoadSections(state, {
    roadIds: new Set(selection.roadSegmentIds),
    tiles: selectedTiles,
  });
  return {
    roadSegmentIds: [...new Set(roadSections.map(({ roadId }) => roadId))],
    roadSections,
    buildingIds: filterSortedIds(
      [...(selection.buildingIds ?? []), ...listGridIds(state.buildingGrid, selectedTiles)],
      (id) => state.buildings.get(id)?.status === 'active',
    ),
    facilityIds,
    transitLineIds,
    ...selectRailSections(state, {
      tiles: new Set([...selectedTiles, ...(selection.railTiles ?? [])]),
      // 只点一格是在点车站本身，铁轨留下
      boxedStationIds: new Set(selectedTiles.size > 1 ? facilityIds : []),
    }),
  };
}

function findDisconnectedBuildings(
  state: CitySimState,
  remainingRoads: RemainingRoads,
  removedBuildingSet: ReadonlySet<number>,
): number[] {
  if (remainingRoads.cutRoadIds.size === 0 || state.buildings.size === 0) return [];
  const beforeMask = collectOperationalNormalRoadTiles(state);
  const afterMask = collectRemainingNormalRoadTiles(state, remainingRoads);
  const ids: number[] = [];
  for (const b of state.buildings.values()) {
    if (removedBuildingSet.has(b.id) || b.status === 'vacating' || b.status === 'demolishing') {
      continue;
    }
    if (hasNormalRoadAdjacentToRect(b, beforeMask) && !hasNormalRoadAdjacentToRect(b, afterMask)) {
      ids.push(b.id);
    }
  }
  ids.sort((a, b) => a - b);
  return ids;
}

/**
 * 预览拆除选中的道路、铁轨、建筑、设施和线路，计算因拆路而失去贴路门面的建筑、受影响人口，
 * 以及会暂停的公交线和地铁线。
 *
 * 仅将生效中的普通道路（两车道/四车道）计为建筑可开门道路，地面与高架高速不计入。
 */
export function previewDemolish(
  state: CitySimState,
  selection: DemolishSelectionInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): DemolishPreview {
  const targets = resolveDemolishSelection(state, selection);
  const remainingRoads = listRemainingRoads(state, targets.roadSections);
  const disconnectedBuildingIds = findDisconnectedBuildings(
    state,
    remainingRoads,
    new Set(targets.buildingIds),
  );
  const disconnectedPopulation = sumPopulationByIds(state, disconnectedBuildingIds);
  const demolishedBuildingPopulation = sumPopulationByIds(state, targets.buildingIds);
  const valid = [
    targets.roadSections,
    targets.buildingIds,
    targets.facilityIds,
    targets.railSections,
    targets.transitLineIds,
  ].some((selected) => selected.length > 0);

  return {
    valid,
    canAfford: true,
    canConfirm: valid,
    totalCost: 0,
    shortfall: 0,
    undoWindowSec: config.time.operation.undoWindowSec,
    ...targets,
    suspendedTransitLineIds: findTransitLinesToSuspend(
      state,
      { ...targets, remainingRoads },
      config,
    ),
    disconnectedBuildingIds,
    disconnectedBuildingCount: disconnectedBuildingIds.length,
    disconnectedPopulation,
    demolishedBuildingPopulation,
    totalAffectedPopulation: disconnectedPopulation + demolishedBuildingPopulation,
  };
}
