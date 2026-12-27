/** 服务端核对新放的货运站、客运站和地铁站：等级、占地、地形，火车站还要压着一条笔直的铁轨。 */

import type { SyncFacilityObject, SyncRailSegment } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { validateFacilityTerrain } from './facility-catalog';
import type { FacilityFootprintRect } from './facility-catalog';
import { buildRailLayout } from './rail-network';
import type { RailLayout } from './rail-network';
import { RAIL_UNLOCK_LEVEL } from './rail-planner';
import { isRailStationFacility } from './rail-station-rules';
import type { RailStationKind } from './rail-station-rules';
import { findStationTrack, isStandaloneBorderFreightStation } from './rail-station-track';
import type { FacilityMutationKind } from './sync-facility-verify';
import { MAP_GRID_SIZE } from './sync-verify-types';
import type { ClipCollector, SyncClipReason } from './sync-verify-types';
import type { SimTerrainView } from './terrain-view';
import { isMetroStationFacility, TRANSIT_MODE_RULES } from './transit-lines';

const RAIL_STATION_KIND_BY_SUBTYPE: ReadonlyMap<string, RailStationKind> = new Map([
  ['railFreightStation', 'rail_freight_station'],
  ['railPassengerStation', 'rail_passenger_station'],
]);

/** 火车站的种类有两种写法，统一成一种，免得换个写法就绕过检查。 */
export function normalizeStationSubtype(facility: SyncFacilityObject): SyncFacilityObject {
  if (facility.kind !== 'transport_facility') return facility;
  const subtype = RAIL_STATION_KIND_BY_SUBTYPE.get(facility.subtype);
  return subtype ? { ...facility, subtype } : facility;
}

/** 核对车站所需的已核数据。 */
export interface StationVerifyContext {
  readonly cityLevel: number;
  readonly terrain: SimTerrainView | undefined;
  readonly config: BalanceConfig;
  /** 本批铁轨改动生效以后的布局，用到时才算。 */
  readonly getRailLayout: () => RailLayout;
  /** 允许独立放置边界货运站的邻居铁路线头边界格索引集合。 */
  readonly allowedBorderStationTiles?: ReadonlySet<number>;
}

/** 按已核铁轨建一份用到时才算、算一次就复用的布局。 */
export function createLazyRailLayout(
  railsMap: ReadonlyMap<number, SyncRailSegment>,
): () => RailLayout {
  let layout: RailLayout | undefined;
  return () => {
    layout ??= buildRailLayout([...railsMap.values()].map(({ tiles }) => tiles));
    return layout;
  };
}

interface StationRule {
  readonly unlockLevel: number;
  readonly footprints: readonly Pick<FacilityFootprintRect, 'width' | 'depth'>[];
  readonly needsRail: boolean;
}

function getStationRule(
  facility: SyncFacilityObject,
  config: BalanceConfig,
): StationRule | undefined {
  const { metroStation, railFreightStation, railPassengerStation } = config.map.transportFootprints;
  if (isMetroStationFacility(facility)) {
    return {
      unlockLevel: TRANSIT_MODE_RULES.metro.unlockLevel,
      footprints: [metroStation],
      needsRail: false,
    };
  }
  if (!isRailStationFacility(facility)) return undefined;
  const footprint =
    facility.subtype === 'rail_freight_station' ? railFreightStation : railPassengerStation;
  return {
    unlockLevel: RAIL_UNLOCK_LEVEL,
    footprints: [footprint, { width: footprint.depth, depth: footprint.width }],
    needsRail: true,
  };
}

function isStationPlacementValid(
  facility: SyncFacilityObject,
  rule: StationRule,
  ctx: StationVerifyContext,
): boolean {
  const fits = rule.footprints.some(
    ({ width, depth }) => width === facility.width && depth === facility.depth,
  );
  if (!fits) return false;
  if (!rule.needsRail) return true;
  const layout = ctx.getRailLayout();
  if (findStationTrack(facility, { all: layout, active: layout }, MAP_GRID_SIZE).length > 0) {
    return true;
  }
  return (
    facility.subtype === 'rail_freight_station' &&
    isStandaloneBorderFreightStation(facility, layout, ctx.allowedBorderStationTiles, MAP_GRID_SIZE)
  );
}

function isOnFlatLand(
  facility: SyncFacilityObject,
  { terrain, config }: StationVerifyContext,
): boolean {
  return !terrain || validateFacilityTerrain(terrain, facility, 'flat_land', config).ok;
}

function findRuleViolation(
  facility: SyncFacilityObject,
  rule: StationRule,
  ctx: StationVerifyContext,
): SyncClipReason | undefined {
  if (ctx.cityLevel < rule.unlockLevel) return 'FACILITY_LEVEL_LOCKED';
  if (!isStationPlacementValid(facility, rule, ctx)) return 'FACILITY_REJECTED';
  return isOnFlatLand(facility, ctx) ? undefined : 'FACILITY_TERRAIN_INVALID';
}

/**
 * 核对一座车站能不能写入；不是车站的设施直接放行，地铁站不能换成别的设施。
 *
 * 只核对新放的，已核的车站重报时不再查等级和铁轨。压着的铁轨是否完工不查：车站的钱照付，
 * 少等几分钟没有好处，查了反而会误伤两边时钟有偏差的正常玩家。
 */
export function isStationUpsertAllowed(
  facility: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: FacilityMutationKind,
  ctx: StationVerifyContext,
  clips: ClipCollector,
): boolean {
  if (mutation !== 'new' && mutation !== 'morphed') return true;
  if (prev && isMetroStationFacility(prev)) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  const rule = getStationRule(facility, ctx.config);
  const violation = rule && findRuleViolation(facility, rule, ctx);
  if (violation) clips.add(violation);
  return violation === undefined;
}
