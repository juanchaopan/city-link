/** 执行公交线和地铁线的规划：扣款、开工、建站、清林、征收，并生成 10 秒撤销记录。 */

import type { SyncFacilityObject, SyncTransitLine } from '@city-link/protocol';
import {
  applyClearance,
  beginPaidAction,
  checkActionFunds,
  recordConstruction,
} from './action-helpers';
import type { ActionContext } from './action-helpers';
import { createEmptyUndoRecord } from './action-types';
import type { ActionFailure, CommitActionSuccess } from './action-types';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { allocateObjectId, upsertFacility, upsertTransitLine } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { settleTransitLine } from './transit-lifecycle';
import type { TransitLinePlan } from './transit-plan';

/** 造线或改线成功返回类型。 */
export interface CommitTransitLineSuccess extends CommitActionSuccess {
  readonly lineId: number;
}

export type CommitTransitLineResult = CommitTransitLineSuccess | ActionFailure;

function checkPlan(state: CitySimState, plan: TransitLinePlan): ActionFailure | undefined {
  if (state.level < plan.requiredLevel) return { ok: false, errorCode: 'LEVEL_LOCKED' };
  const isTargetReady =
    plan.lineId === undefined || state.transitLines.get(plan.lineId)?.status === 'active';
  if (!plan.valid || !isTargetReady) {
    return { ok: false, errorCode: 'INVALID_PLAN', planErrorCodes: plan.errorCodes };
  }
  return checkActionFunds(state, plan.totalCost);
}

function startStations(ctx: ActionContext, plan: TransitLinePlan): SyncFacilityObject[] {
  return plan.newStationRects.map((rect) => {
    const station: SyncFacilityObject = {
      id: allocateObjectId(ctx.state),
      kind: 'metro_station',
      subtype: 'metro_station',
      level: 1,
      ...rect,
      status: 'constructing',
      startedAt: ctx.nowMs,
      finishAt: ctx.nowMs + plan.durationSec * 1_000,
    };
    upsertFacility(ctx.state, station);
    ctx.syncDelta.objectsUpsert.push(station);
    return station;
  });
}

/** 改线期间原走向照常运营，新走向先记在线路上，完工后生效。 */
function startLine(ctx: ActionContext, plan: TransitLinePlan): SyncTransitLine {
  const { state } = ctx;
  const existing = plan.lineId === undefined ? undefined : state.transitLines.get(plan.lineId);
  if (existing) {
    settleTransitLine(state, existing.id);
    state.transitLineOriginals.set(existing.id, existing);
  }
  const line: SyncTransitLine = {
    id: existing?.id ?? allocateObjectId(state),
    mode: plan.mode,
    number: plan.number,
    loop: plan.loop,
    stops: [...plan.stops],
    path: [...plan.pathTiles],
    suspended: false,
    status: existing ? 'upgrading' : 'constructing',
    startedAt: ctx.nowMs,
    finishAt: ctx.nowMs + plan.durationSec * 1_000,
  };
  upsertTransitLine(state, line);
  ctx.syncDelta.transitLinesUpsert.push(line);
  return line;
}

/** 执行造线或改线的预览。一条线和它的新站共用一个工程。 */
export function commitTransitLine(
  state: CitySimState,
  terrain: SimTerrainView,
  plan: TransitLinePlan,
  nowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CommitTransitLineResult {
  const failure = checkPlan(state, plan);
  if (failure) return failure;

  const ctx = beginPaidAction(state, plan.totalCost, nowMs, config);
  const line = startLine(ctx, plan);
  const isEdit = line.status === 'upgrading';
  // 取消和完工时靠编号相连找回这个工程建的站，所以工程紧跟在站后面登记
  const stationIds = startStations(ctx, plan).map(({ id }) => id);
  const constructionId = recordConstruction(ctx, {
    objectId: line.id,
    kind: isEdit ? 'upgrade' : 'build',
    fromLevel: isEdit ? 1 : 0,
    toLevel: 1,
    paid: plan.totalCost,
    durationSec: plan.durationSec,
  });
  const clearance = applyClearance(ctx, terrain, plan);
  if (clearance.clearedForestTiles.length > 0) {
    state.roadConstructionForestMeta.set(constructionId, {
      clearedTiles: clearance.clearedForestTiles,
      roadOnlyCostFloor: plan.buildCost,
    });
  }
  return {
    ok: true,
    batchId: ctx.batchId,
    lineId: line.id,
    createdConstructionIds: ctx.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: stationIds,
    undoRecord: {
      ...createEmptyUndoRecord(
        ctx.batchId,
        'transit_line',
        { startedAt: nowMs, undoUntil: ctx.undoUntil, paid: plan.totalCost },
        ctx.createdConstructionIds,
      ),
      ...clearance,
      facilitySnapshots: stationIds.map((id) => ({ id, existed: false })),
      transitLineSnapshots: [{ id: line.id, existed: isEdit }],
    },
    syncDelta: ctx.syncDelta,
  };
}
