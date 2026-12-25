/** E8 建成以后换路口：红绿灯换成环岛，环岛换回红绿灯。换法是一个工程，撤销和取消与其他工程同一套规则。 */

import {
  beginPaidAction,
  changeBuildingsStatus,
  checkActionFunds,
  recordConstruction,
} from './action-helpers';
import { createEmptyUndoRecord } from './action-types';
import type { ActionFailure, ToggleIntersectionResult } from './action-types';
import type { IntersectionKind } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { completeIntersectionWork, recordIntersectionWork } from './intersection-work-state';
import { sumPopulationByIds } from './plan-helpers';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewRoundaboutSite } from './road-intersections';
import {
  isRoundaboutCenter,
  listRoundaboutBuildings,
  listRoundaboutTiles,
} from './roundabout-footprint';
import { clearConvertedForest } from './roundabout-forest';
import type { RoundaboutSite } from './roundabout-site';
import { getIntersectionAtTile } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';

/** 按下以前给玩家看的换法。 */
export interface IntersectionConversionPreview {
  /** 路口的中心格。 */
  readonly tileIndex: number;
  readonly currentKind: IntersectionKind;
  readonly nextKind: IntersectionKind;
  readonly cost: number;
  /** 不能换的原因；能换时没有。 */
  readonly failure?: ActionFailure;
  /** 环岛的占地，按行排列；放不下时也给出来。 */
  readonly footprintTiles: readonly number[];
  /** 要先搬走的楼和农田，升序。 */
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedPopulation: number;
}

/** 换成某种路口的价格。 */
export function getIntersectionConversionCost(
  nextKind: IntersectionKind,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const { roundaboutConversion, signalConversion } = config.money.transportInfra;
  return (nextKind === 'roundabout' ? roundaboutConversion : signalConversion).buildCost;
}

/**
 * 红绿灯正等着变成环岛，或者占地上还有楼在搬，这时不能换。
 *
 * 取消换环岛以后，已经在搬的楼照样搬走，搬完才能再换。
 */
function isSignalBusy(state: CitySimState, center: number): boolean {
  return (
    isRoundaboutCenter(state, center) ||
    listRoundaboutBuildings(state, center).some(
      (id) => state.buildings.get(id)?.status === 'vacating',
    )
  );
}

/** 路口正忙排在最前面，放不下的原因排在钱不够前面。 */
function findConversionFailure(
  state: CitySimState,
  site: RoundaboutSite | undefined,
  isBusy: boolean,
  cost: number,
): ActionFailure | undefined {
  if (isBusy) return { ok: false, errorCode: 'INTERSECTION_BUSY' };
  if (site?.reason) {
    return { ok: false, errorCode: 'ROUNDABOUT_BLOCKED', siteReason: site.reason };
  }
  return checkActionFunds(state, cost);
}

/** 换掉指定格所在的路口要多少钱、拆哪些楼、能不能换；指定格不在路口上时返回 undefined。 */
export function previewIntersectionConversion(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): IntersectionConversionPreview | undefined {
  if (state.roadGraphDirty) rebuildRoadGridAndGraph(state, config);
  const junction = getIntersectionAtTile(state, tileIndex);
  if (!junction) return undefined;

  const { tileIndex: center, kind: currentKind } = junction;
  const nextKind = currentKind === 'roundabout' ? 'signal' : 'roundabout';
  const isBusy = currentKind === 'signal' && isSignalBusy(state, center);
  const site =
    nextKind === 'roundabout' ? previewRoundaboutSite(state, terrain, center) : undefined;
  const cost = getIntersectionConversionCost(nextKind, config);
  const failure = findConversionFailure(state, site, isBusy, cost);
  const expropriatedBuildingIds = site?.buildingIds ?? [];
  return {
    tileIndex: center,
    currentKind,
    nextKind,
    cost,
    ...(failure ? { failure } : {}),
    footprintTiles: listRoundaboutTiles(center),
    expropriatedBuildingIds,
    expropriatedPopulation: sumPopulationByIds(state, expropriatedBuildingIds),
  };
}

/** 让换法当场生效并清掉环岛占地里的森林，清掉的格子记在工程上，撤销和取消时据此恢复。 */
function finishConversionNow(
  state: CitySimState,
  terrain: SimTerrainView,
  constructionId: number,
): number[] {
  completeIntersectionWork(state, constructionId);
  const cleared = clearConvertedForest(state, terrain, constructionId);
  if (cleared.length > 0) state.clearForestConstructionTiles.set(constructionId, cleared);
  return cleared;
}

/**
 * 换路口：扣款并开工。占地上没有楼时马上换好；有楼时工期就是楼搬空的时间，完工前仍是红绿灯。
 *
 * 换成环岛时清掉占地里的森林：马上换好的当场清，要等楼搬空的在完工时由调度器清。
 * 换环岛的价格已经包含清林，所以不计进同步增量的清林格数，服务端按换法的个数抵扣。
 */
export function toggleIntersectionKind(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ToggleIntersectionResult {
  const preview = previewIntersectionConversion(state, terrain, tileIndex, config);
  if (!preview) return { ok: false, errorCode: 'INTERSECTION_NOT_FOUND' };
  if (preview.failure) return preview.failure;

  const { tileIndex: center, currentKind, nextKind, cost, expropriatedBuildingIds } = preview;
  const { batchId, ...ctx } = beginPaidAction(state, cost, nowMs, config);
  const buildingSnapshots = changeBuildingsStatus(ctx, expropriatedBuildingIds, 'vacating');
  const isImmediate = buildingSnapshots.length === 0;
  const durationSec = isImmediate ? 0 : config.time.constructionSec.expropriateOrDisconnectVacate;
  const constructionId = recordConstruction(ctx, {
    objectId: batchId,
    kind: 'upgrade',
    fromLevel: 0,
    toLevel: 0,
    paid: cost,
    durationSec,
  });
  recordIntersectionWork(state, { constructionId, tileIndex: center, toKind: nextKind });
  const clearedForestTiles = isImmediate ? finishConversionNow(state, terrain, constructionId) : [];

  const { createdConstructionIds, syncDelta, undoUntil } = ctx;
  const timing = { startedAt: nowMs, undoUntil, paid: cost };
  return {
    ok: true,
    batchId,
    createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    undoRecord: {
      ...createEmptyUndoRecord(batchId, 'intersection', timing, createdConstructionIds),
      buildingSnapshots,
      clearedForestTiles,
    },
    syncDelta,
    tileIndex: center,
    previousKind: currentKind,
    nextKind,
    cost,
    finishAt: nowMs + durationSec * 1_000,
  };
}
