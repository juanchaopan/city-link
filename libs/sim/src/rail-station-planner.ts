/**
 * 货运站和客运站的放置预览。
 *
 * 车站横放或竖放由铁轨走向决定：占地的两行里要有一行正好是连续、笔直、平坦、已完工的铁轨，沿长边穿过。
 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { validateFacilityTerrain } from './facility-catalog';
import type { FacilityFootprintRect, FacilityTerrainErrorCode } from './facility-catalog';
import { collectClearanceTargets, computeShortfall, sumPopulationByIds } from './plan-helpers';
import { buildRailLayout, collectDemolishingRailIds, getAllRailLayout } from './rail-network';
import { RAIL_UNLOCK_LEVEL } from './rail-planner';
import type { RailStationKind } from './rail-station-rules';
import {
  findStationTrack,
  isStandaloneBorderFreightStation,
  listLengthwiseRows,
} from './rail-station-track';
import type { StationTrackLayouts } from './rail-station-track';
import { hasRoundaboutOnTiles } from './roundabout-footprint';
import { ensureRoadGraphFresh, isFacilityConnectedToRoad } from './sim-helpers';
import { isTileReservedByPendingUpgrade } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 不能放车站的原因。 */
export type RailStationErrorCode =
  | 'LEVEL_LOCKED'
  | 'TERRAIN_INVALID'
  | 'BLOCKED_BY_ROUNDABOUT'
  | 'BLOCKED_BY_ROAD'
  | 'BLOCKED_BY_FACILITY'
  | 'NEEDS_STRAIGHT_RAIL';

/** 放置车站的输入；锚点是占地左上角的格子。 */
export interface RailStationInput {
  readonly kind: RailStationKind;
  readonly anchorX: number;
  readonly anchorY: number;
  /** 可选指定横/竖朝向；用于无铁轨的独立边界货运站。 */
  readonly orientation?: 'horizontal' | 'vertical';
  /** 允许独立放置边界货运站的邻居铁路线头边界格索引集合。 */
  readonly allowedBorderStationTiles?: ReadonlySet<number>;
}

/** 放置车站的完整预览。 */
export interface RailStationPreview {
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly kind: RailStationKind;
  readonly requiredLevel: number;
  readonly rect: FacilityFootprintRect;
  /** 车站压着的铁轨格，按走向顺序；位置不对时为空。 */
  readonly trackTiles: readonly number[];
  /** 有一条边贴着两车道或四车道才起作用；没贴路也能放。 */
  readonly connectedToRoad: boolean;
  readonly clearedForestTiles: readonly number[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedPopulation: number;
  readonly buildCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly errorCodes: readonly RailStationErrorCode[];
  readonly terrainErrorCode?: FacilityTerrainErrorCode;
}

const STATION_CONFIG_KEYS = {
  rail_freight_station: 'railFreightStation',
  rail_passenger_station: 'railPassengerStation',
} as const satisfies Record<RailStationKind, string>;

function readTrackLayouts(state: CitySimState): StationTrackLayouts {
  const demolishingIds = collectDemolishingRailIds(state);
  const activeRails = [...state.rails.values()].filter((rail) => !demolishingIds.has(rail.id));
  return {
    all: getAllRailLayout(state),
    active: buildRailLayout(activeRails.map((rail) => rail.tiles)),
  };
}

function isRectInMap(rect: FacilityFootprintRect, mapSize: number): boolean {
  return (
    rect.anchorX >= 0 &&
    rect.anchorY >= 0 &&
    rect.anchorX + rect.width <= mapSize &&
    rect.anchorY + rect.depth <= mapSize
  );
}

function tryStandaloneBorderStationPlacement(
  candidates: readonly [FacilityFootprintRect, FacilityFootprintRect],
  layouts: StationTrackLayouts,
  input: RailStationInput,
  mapSize: number,
): FacilityFootprintRect | null {
  if (input.kind !== 'rail_freight_station' || !input.allowedBorderStationTiles) return null;
  const borderRects: readonly FacilityFootprintRect[] = input.orientation
    ? [candidates[0]]
    : candidates;
  for (const rect of borderRects) {
    if (!isRectInMap(rect, mapSize)) continue;
    if (
      isStandaloneBorderFreightStation(rect, layouts.all, input.allowedBorderStationTiles, mapSize)
    ) {
      return rect;
    }
  }
  return null;
}

/** 同一锚点横竖两种放法最多只有一种压得住笔直的铁轨；独立边界货运站按合法边界线头匹配，都压不住时按默认朝向显示。 */
function chooseStationPlacement(
  layouts: StationTrackLayouts,
  input: RailStationInput,
  mapSize: number,
  config: BalanceConfig,
): {
  readonly rect: FacilityFootprintRect;
  readonly trackTiles: number[];
  readonly isBorderStubStation: boolean;
} {
  const { width, depth } = config.map.transportFootprints[STATION_CONFIG_KEYS[input.kind]];
  const anchor = { anchorX: input.anchorX, anchorY: input.anchorY };
  const horizontal: FacilityFootprintRect = { ...anchor, width, depth };
  const vertical: FacilityFootprintRect = { ...anchor, width: depth, depth: width };
  const candidates: readonly [FacilityFootprintRect, FacilityFootprintRect] =
    input.orientation === 'vertical' ? [vertical, horizontal] : [horizontal, vertical];

  for (const rect of candidates) {
    if (!isRectInMap(rect, mapSize)) continue;
    const trackTiles = findStationTrack(rect, layouts, mapSize);
    if (trackTiles.length > 0) return { rect, trackTiles, isBorderStubStation: false };
  }

  const standalone = tryStandaloneBorderStationPlacement(candidates, layouts, input, mapSize);
  if (standalone) return { rect: standalone, trackTiles: [], isBorderStubStation: true };
  return { rect: candidates[0], trackTiles: [], isBorderStubStation: false };
}

function collectStationErrors(
  state: CitySimState,
  tiles: readonly number[],
  mapSize: number,
  checks: { readonly terrainOk: boolean; readonly hasTrack: boolean },
): RailStationErrorCode[] {
  const hasRoad = tiles.some(
    (tile) => (state.groundRoadGrid[tile] ?? 0) !== 0 || (state.elevatedRoadGrid[tile] ?? 0) !== 0,
  );
  const hasFacility = tiles.some(
    (tile) =>
      (state.facilityGrid[tile] ?? 0) !== 0 ||
      isTileReservedByPendingUpgrade(state, tileXOf(tile, mapSize), tileYOf(tile, mapSize)),
  );
  const results: readonly (readonly [RailStationErrorCode, boolean])[] = [
    ['LEVEL_LOCKED', state.level < RAIL_UNLOCK_LEVEL],
    ['TERRAIN_INVALID', !checks.terrainOk],
    ['BLOCKED_BY_ROUNDABOUT', hasRoundaboutOnTiles(state, tiles)],
    ['BLOCKED_BY_ROAD', hasRoad],
    ['BLOCKED_BY_FACILITY', hasFacility],
    ['NEEDS_STRAIGHT_RAIL', !checks.hasTrack],
  ];
  return results.filter(([, failed]) => failed).map(([code]) => code);
}

/** 预览放置货运站或客运站：占地、压着的铁轨、贴路、清林、征收、造价和不能放的原因。 */
export function previewRailStation(
  state: CitySimState,
  terrain: SimTerrainView,
  input: RailStationInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RailStationPreview {
  ensureRoadGraphFresh(state, config);
  const mapSize = terrain.size;
  const layouts = readTrackLayouts(state);
  const { rect, trackTiles, isBorderStubStation } = chooseStationPlacement(
    layouts,
    input,
    mapSize,
    config,
  );
  const inMap = isRectInMap(rect, mapSize);
  const tiles = inMap ? listLengthwiseRows(rect, mapSize).flat() : [];
  const terrainCheck = validateFacilityTerrain(terrain, rect, 'flat_land', config);
  const errorCodes = collectStationErrors(state, tiles, mapSize, {
    terrainOk: terrainCheck.ok,
    hasTrack: trackTiles.length > 0 || isBorderStubStation,
  });

  const configKey = STATION_CONFIG_KEYS[input.kind];
  const { buildCost, dailyMaintenance } = config.money.transportInfra[configKey];
  const sec = config.time.constructionSec;
  const targets = collectClearanceTargets(state, terrain, tiles, []);
  const forestCount = targets.clearedForestTiles.length;
  const forestCost = forestCount * config.money.clearForestPerTile;
  const workSec = sec[configKey] + forestCount * sec.clearForestPerTile;
  const buildingCount = targets.expropriatedBuildingIds.length;
  const totalCost = buildCost + forestCost;
  const shortfall = computeShortfall(state.money, totalCost);
  const valid = errorCodes.length === 0;
  return {
    valid,
    canAfford: shortfall === 0,
    canConfirm: valid && shortfall === 0,
    kind: input.kind,
    requiredLevel: RAIL_UNLOCK_LEVEL,
    rect,
    trackTiles,
    connectedToRoad: inMap && isFacilityConnectedToRoad(state, rect, config),
    ...targets,
    expropriatedBuildingCount: buildingCount,
    expropriatedPopulation: sumPopulationByIds(state, targets.expropriatedBuildingIds),
    buildCost,
    forestCost,
    totalCost,
    shortfall,
    dailyMaintenance,
    durationSec: buildingCount > 0 ? Math.max(workSec, sec.expropriateOrDisconnectVacate) : workSec,
    errorCodes,
    ...(terrainCheck.errorCode ? { terrainErrorCode: terrainCheck.errorCode } : {}),
  };
}
