/**
 * 拆除工具的只读预览：解析选区命中的道路、铁轨、楼、设施和选中的线路，并估算断路影响。
 *
 * 铁轨按两个交汇点（或端点）之间的一段来选；火车站压着的那一段要先拆车站。
 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { sumPopulationByIds } from './plan-helpers';
import { buildRailLayout, collectDemolishingRailIds } from './rail-network';
import { findRailStationsOnTiles } from './rail-station-rules';
import { collectOperationalNormalRoadTiles, hasNormalRoadAdjacentToRect } from './road-geometry';
import {
  getRoadSegment,
  getRoadSegmentTiles,
  listRailSegments,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { findStationsOnlyServing, findTransitLinesToSuspend } from './transit-demolish';

/** 网格轴对齐矩形选区。 */
export interface TileRectInput {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** 拆除工具选区输入（支持点选、拖动连选、点格或框选）。 */
export interface DemolishSelectionInput {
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

/** 铁轨段上两个交汇点（或端点）之间的一段，两头的格子都包含在内。 */
export interface RailSection {
  readonly railId: number;
  /** 在所属铁轨段格序列里的起止下标。 */
  readonly startIndex: number;
  readonly endIndex: number;
  readonly tiles: readonly number[];
}

/** 拆除预览结果（免费且负资金可用）。 */
export interface DemolishPreview {
  readonly valid: boolean;
  readonly canAfford: true;
  readonly canConfirm: boolean;
  readonly totalCost: 0;
  readonly shortfall: 0;
  readonly undoWindowSec: number;
  readonly roadSegmentIds: readonly number[];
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

interface HitTargets {
  readonly roads: Set<number>;
  readonly buildings: Set<number>;
  readonly facilities: Set<number>;
  readonly tiles: Set<number>;
}

function addPositiveId(set: Set<number>, value: number | undefined): void {
  if (value !== undefined && value > 0) set.add(value);
}

function collectTileHitTargets(state: CitySimState, tileIdx: number, hits: HitTargets): void {
  if (tileIdx < 0 || tileIdx >= SIM_TILE_COUNT) return;
  hits.tiles.add(tileIdx);
  addPositiveId(hits.roads, state.groundRoadGrid[tileIdx]);
  addPositiveId(hits.roads, state.elevatedRoadGrid[tileIdx]);
  addPositiveId(hits.buildings, state.buildingGrid[tileIdx]);
  addPositiveId(hits.facilities, state.facilityGrid[tileIdx]);
}

function collectRectHitTargets(state: CitySimState, rect: TileRectInput, hits: HitTargets): void {
  const minX = clampInt(Math.min(rect.x0, rect.x1), 0, SIM_MAP_SIZE - 1);
  const maxX = clampInt(Math.max(rect.x0, rect.x1), 0, SIM_MAP_SIZE - 1);
  const minY = clampInt(Math.min(rect.y0, rect.y1), 0, SIM_MAP_SIZE - 1);
  const maxY = clampInt(Math.max(rect.y0, rect.y1), 0, SIM_MAP_SIZE - 1);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      collectTileHitTargets(state, tileIndexOf(x, y, SIM_MAP_SIZE), hits);
    }
  }
}

function collectRoadSegmentsInTileSet(
  state: CitySimState,
  tileSet: ReadonlySet<number>,
  out: Set<number>,
): void {
  if (tileSet.size === 0) return;
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const tiles = getRoadSegmentTiles(state, slot);
    for (const tile of tiles) {
      if (tileSet.has(tile)) {
        out.add(roads.id[slot] ?? 0);
        break;
      }
    }
  }
}

function splitRailIntoSections(
  railId: number,
  tiles: readonly number[],
  junctionTiles: ReadonlySet<number>,
): RailSection[] {
  const sections: RailSection[] = [];
  let startIndex = 0;
  for (let i = 1; i < tiles.length; i++) {
    if (i < tiles.length - 1 && !junctionTiles.has(tiles[i] ?? 0)) continue;
    sections.push({ railId, startIndex, endIndex: i, tiles: tiles.slice(startIndex, i + 1) });
    startIndex = i;
  }
  return sections;
}

interface RailSelection {
  readonly railSections: readonly RailSection[];
  readonly blockingStationIds: readonly number[];
}

/**
 * 交汇点属于好几段铁轨：点到中间的格子就选中这一段，只点到交汇点则要整段都被选中才算；
 * 车站两头接出去的铁轨和车站共用交汇点，拆它不影响车站，所以交汇点不算被车站压着。
 */
function selectRailSections(state: CitySimState, hitTiles: ReadonlySet<number>): RailSelection {
  const railSections: RailSection[] = [];
  const blockingIds = new Set<number>();
  const demolishingIds = collectDemolishingRailIds(state);
  const { junctionTiles } = buildRailLayout(listRailSegments(state).map((rail) => rail.tiles));
  const activeRails = [...state.rails.values()]
    .filter((rail) => !demolishingIds.has(rail.id))
    .sort((a, b) => a.id - b.id);
  for (const rail of activeRails) {
    for (const section of splitRailIntoSections(rail.id, rail.tiles, junctionTiles)) {
      const innerTiles = section.tiles.filter((tile) => !junctionTiles.has(tile));
      const selected =
        innerTiles.some((tile) => hitTiles.has(tile)) ||
        section.tiles.every((tile) => hitTiles.has(tile));
      if (!selected) continue;
      const stationIds = findRailStationsOnTiles(state, innerTiles);
      if (stationIds.length === 0) railSections.push(section);
      for (const id of stationIds) blockingIds.add(id);
    }
  }
  return { railSections, blockingStationIds: [...blockingIds].sort((a, b) => a - b) };
}

function filterSortedIds(ids: Iterable<number>, isActive: (id: number) => boolean): number[] {
  return Array.from(ids)
    .filter(isActive)
    .sort((a, b) => a - b);
}

function resolveDemolishSelection(state: CitySimState, selection: DemolishSelectionInput) {
  const transitLineIds = filterSortedIds(
    new Set(selection.transitLineIds),
    (id) => state.transitLines.get(id)?.status === 'active',
  );
  const hits: HitTargets = {
    roads: new Set<number>(selection.roadSegmentIds),
    buildings: new Set<number>(selection.buildingIds),
    facilities: new Set<number>([
      ...(selection.facilityIds ?? []),
      ...findStationsOnlyServing(state, transitLineIds),
    ]),
    tiles: new Set<number>(),
  };
  for (const tile of selection.tiles ?? []) collectTileHitTargets(state, tile, hits);
  if (selection.rect) collectRectHitTargets(state, selection.rect, hits);
  collectRoadSegmentsInTileSet(state, hits.tiles, hits.roads);

  return {
    roadSegmentIds: filterSortedIds(
      hits.roads,
      (id) => getRoadSegment(state, id)?.status === 'active',
    ),
    buildingIds: filterSortedIds(
      hits.buildings,
      (id) => state.buildings.get(id)?.status === 'active',
    ),
    facilityIds: filterSortedIds(
      hits.facilities,
      (id) => state.facilities.get(id)?.status === 'active',
    ),
    transitLineIds,
    ...selectRailSections(state, new Set([...hits.tiles, ...(selection.railTiles ?? [])])),
  };
}

function findDisconnectedBuildings(
  state: CitySimState,
  removedRoadSet: ReadonlySet<number>,
  removedBuildingSet: ReadonlySet<number>,
): number[] {
  if (removedRoadSet.size === 0 || state.buildings.size === 0) return [];
  const beforeMask = collectOperationalNormalRoadTiles(state);
  const afterMask = collectOperationalNormalRoadTiles(state, removedRoadSet);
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
  const disconnectedBuildingIds = findDisconnectedBuildings(
    state,
    new Set(targets.roadSegmentIds),
    new Set(targets.buildingIds),
  );
  const disconnectedPopulation = sumPopulationByIds(state, disconnectedBuildingIds);
  const demolishedBuildingPopulation = sumPopulationByIds(state, targets.buildingIds);
  const valid = [
    targets.roadSegmentIds,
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
    suspendedTransitLineIds: findTransitLinesToSuspend(state, targets, config),
    disconnectedBuildingIds,
    disconnectedBuildingCount: disconnectedBuildingIds.length,
    disconnectedPopulation,
    demolishedBuildingPopulation,
    totalAffectedPopulation: disconnectedPopulation + demolishedBuildingPopulation,
  };
}
