/** 公交线的只读预览：检查每一站的位置，按不堵时的通行时间连出走向。 */

import { getBusRoadNetwork, planBusRoute } from './bus-route';
import type { BusRoadNetwork } from './bus-route';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { isLevelLand, isStraightDirMask } from './rail-crossing';
import { createRoadOccupancyFromState } from './road-geometry';
import type { RoadOccupancyLookup } from './road-geometry';
import { findRoundaboutCovering } from './roundabout-footprint';
import { i32At, u32At, u8At } from './sim-helpers';
import { getRoadSegment } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { finishTransitPlan, resolveTransitLineTarget } from './transit-plan';
import type { InvalidTransitStop, TransitLinePlan, TransitStopErrorCode } from './transit-plan';

/** 公交线规划输入。 */
export interface BusLineInput {
  /** 改线时传原线路的对象编号。 */
  readonly lineId?: number;
  /** 依次停靠的路面格。 */
  readonly stopTiles: readonly number[];
  readonly loop: boolean;
}

/** 公交线预览。 */
export interface BusLinePreview extends TransitLinePlan {
  /** 走不通的站间，用出发站在 `stops` 里的序号表示。 */
  readonly brokenLegs: readonly number[];
}

interface BusStopContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly network: BusRoadNetwork;
  readonly roadAt: RoadOccupancyLookup;
}

/** 路的尽头只有一个方向，也算直路段。 */
function isStraightRoadMask(mask: number): boolean {
  return isStraightDirMask(mask) || (mask !== 0 && (mask & (mask - 1)) === 0);
}

function checkBusStop(ctx: BusStopContext, tile: number): TransitStopErrorCode | undefined {
  const { state, terrain, network } = ctx;
  const road = ctx.roadAt(tile);
  const segment = getRoadSegment(state, road.groundNormalSegmentId ?? 0);
  if (i32At(network.component, tile) === 0 || segment?.status === 'demolishing') {
    return 'NOT_ON_ROAD';
  }
  if (findRoundaboutCovering(state, tile) !== undefined) return 'BLOCKED_BY_ROUNDABOUT';
  const inIntersection = u32At(network.intersectionGrid, tile) !== 0;
  if (inIntersection || !isStraightRoadMask(u8At(network.dirMask, tile))) {
    return 'NOT_STRAIGHT_ROAD';
  }
  return road.hasGroundHighway || !isLevelLand(terrain, tile) ? 'NOT_FLAT' : undefined;
}

function collectInvalidStops(
  ctx: BusStopContext,
  stopTiles: readonly number[],
  keptStops: ReadonlySet<number>,
): InvalidTransitStop[] {
  const seen = new Set<number>();
  return stopTiles.flatMap((tile) => {
    const isDuplicate = seen.has(tile);
    seen.add(tile);
    // 线上原有的站只要还有路就能留着，旁边后来修出路口也不影响
    const isKept = keptStops.has(tile) && i32At(ctx.network.component, tile) !== 0;
    const errorCode = isDuplicate ? 'DUPLICATE_STOP' : isKept ? undefined : checkBusStop(ctx, tile);
    return errorCode ? [{ tile, errorCode }] : [];
  });
}

/** 预览新建或修改一条公交线。 */
export function previewBusLine(
  state: CitySimState,
  terrain: SimTerrainView,
  input: BusLineInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): BusLinePreview {
  const network = getBusRoadNetwork(state, config);
  const target = resolveTransitLineTarget(state, 'bus', input.lineId);
  const { path, brokenLegs } = planBusRoute(network, input.stopTiles, input.loop);
  const ctx = { state, terrain, network, roadAt: createRoadOccupancyFromState(state) };
  const { busStop, busLine } = config.time.constructionSec;
  const plan = finishTransitPlan(
    state,
    target,
    {
      loop: input.loop,
      stops: input.stopTiles,
      pathTiles: path,
      newStationRects: [],
      clearedForestTiles: [],
      expropriatedBuildingIds: [],
      buildCost: 0,
      durationSec: Math.max(busStop, busLine),
      invalidStops: collectInvalidStops(ctx, input.stopTiles, new Set(target.existing?.stops)),
      errorCodes: brokenLegs.length > 0 ? ['NO_ROUTE'] : [],
    },
    config,
  );
  return { ...plan, brokenLegs };
}
