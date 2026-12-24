/** 建路、铺轨、建车站、清林和拆除落盘时共用的扣款、开工、清林与改楼状态。 */

import type { SyncConstruction } from '@city-link/protocol';
import { createEmptySyncDelta } from './action-types';
import type { ActionFailure, BuildingStatusSnapshot, MutableSyncDelta } from './action-types';
import type { BalanceConfig } from './config/types';
import { sumCharges } from './line-billing';
import { collectBuildingJobAssignmentsSnapshot } from './sim-helpers';
import {
  allocateObjectId,
  markBuildingDerivedDirty,
  setForestCleared,
  upsertConstruction,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { hasForestAt } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { recordWorkLedger } from './track-work-state';
import type { TrackCharges } from './track-work-state';

/** 一次动作内各步骤共用的状态、时刻和累计结果。 */
export interface ActionContext {
  readonly state: CitySimState;
  readonly nowMs: number;
  readonly undoUntil: number;
  readonly config: BalanceConfig;
  readonly createdConstructionIds: number[];
  readonly syncDelta: MutableSyncDelta;
}

/** 检查资金是否够付；免费动作在负资金时也能做。 */
export function checkActionFunds(
  state: CitySimState,
  totalCost: number,
): ActionFailure | undefined {
  if (totalCost <= 0 || state.money >= totalCost) return undefined;
  return {
    ok: false,
    errorCode: 'INSUFFICIENT_FUNDS',
    requiredMoney: totalCost,
    shortfall: totalCost - state.money,
  };
}

/** 扣款并开始一次动作，返回批次号和各步骤共用的上下文。 */
export function beginPaidAction(
  state: CitySimState,
  totalCost: number,
  nowMs: number,
  config: BalanceConfig,
): ActionContext & { readonly batchId: number } {
  state.money -= totalCost;
  const batchId = allocateObjectId(state);
  const syncDelta = createEmptySyncDelta();
  if (totalCost > 0) {
    syncDelta.moneyDelta = -totalCost;
    syncDelta.expenseReported = totalCost;
  }
  return {
    batchId,
    state,
    nowMs,
    undoUntil: nowMs + config.time.operation.undoWindowSec * 1_000,
    config,
    createdConstructionIds: [],
    syncDelta,
  };
}

/** 登记一个工程并计入同步增量，返回工程编号。 */
export function recordConstruction(
  ctx: ActionContext,
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel' | 'paid'> & {
    readonly durationSec: number;
  },
): number {
  const { durationSec, ...fields } = item;
  const construction: SyncConstruction = {
    ...fields,
    id: allocateObjectId(ctx.state),
    startedAt: ctx.nowMs,
    finishAt: ctx.nowMs + durationSec * 1_000,
    undoUntil: ctx.undoUntil,
  };
  upsertConstruction(ctx.state, construction);
  ctx.createdConstructionIds.push(construction.id);
  ctx.syncDelta.constructionsUpsert.push(construction);
  return construction.id;
}

interface BuildWork {
  readonly objectId: number;
  readonly toLevel: number;
  readonly clearedForestTiles: readonly number[];
  readonly durationSec: number;
}

function recordBuild(
  ctx: ActionContext,
  { objectId, toLevel, clearedForestTiles, durationSec }: BuildWork,
  buildCost: number,
): number {
  return recordConstruction(ctx, {
    objectId,
    kind: 'build',
    fromLevel: 0,
    toLevel,
    paid: buildCost + clearedForestTiles.length * ctx.config.money.clearForestPerTile,
    durationSec,
  });
}

/** 登记一个新建车站、匝道或立交的工程，并记下它清掉的森林，取消时据此恢复。 */
export function recordBuildConstruction(
  ctx: ActionContext,
  work: BuildWork & {
    /** 不含清林费的造价。 */
    readonly buildCost: number;
  },
): void {
  const { buildCost, clearedForestTiles } = work;
  const constructionId = recordBuild(ctx, work, buildCost);
  if (clearedForestTiles.length > 0) {
    ctx.state.roadConstructionForestMeta.set(constructionId, {
      clearedTiles: clearedForestTiles,
      roadOnlyCostFloor: buildCost,
    });
  }
}

/** 登记一个新修路或铺轨的工程，并给每一格记账，取消时据此退款和恢复森林。 */
export function recordTrackConstruction(
  ctx: ActionContext,
  work: BuildWork,
  track: TrackCharges,
): void {
  recordWorkLedger(ctx.state, recordBuild(ctx, work, sumCharges(track.charges)), track);
}

/** 清掉指定格子上还在的森林，返回实际清掉的格子。 */
export function clearForestListInState(
  state: CitySimState,
  terrain: SimTerrainView,
  tiles: readonly number[],
): number[] {
  const cleared: number[] = [];
  for (const tile of tiles) {
    if (
      hasForestAt(terrain, state.clearedForestBits, tile) &&
      setForestCleared(state, tile, true)
    ) {
      cleared.push(tile);
    }
  }
  return cleared;
}

/** 把楼改为搬空或拆除状态，返回可原样恢复的快照。 */
export function changeBuildingsStatus(
  ctx: ActionContext,
  buildingIds: readonly number[],
  status: 'vacating' | 'demolishing',
): BuildingStatusSnapshot[] {
  const snapshots: BuildingStatusSnapshot[] = [];
  for (const id of buildingIds) {
    const b = ctx.state.buildings.get(id);
    if (!b) continue;
    snapshots.push({
      id,
      previousStatus: b.status,
      previousStatusSince: b.statusSince,
      previousResidentsByEdu: [...b.residentsByEdu],
      previousJobsByStars: [...b.jobsByStars],
      previousJobAssignments: collectBuildingJobAssignmentsSnapshot(ctx.state, id),
    });
    b.status = status;
    b.statusSince = ctx.nowMs;
    markBuildingDerivedDirty(ctx.state, b);
    ctx.syncDelta.buildingsUpsert.push({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    });
  }
  return snapshots;
}

/** 清林并征收规划范围内的楼，把结果计入同步增量。 */
export function applyClearance(
  ctx: ActionContext,
  terrain: SimTerrainView,
  targets: {
    readonly clearedForestTiles: readonly number[];
    readonly expropriatedBuildingIds: readonly number[];
  },
): { clearedForestTiles: number[]; buildingSnapshots: BuildingStatusSnapshot[] } {
  const clearedForestTiles = clearForestListInState(ctx.state, terrain, targets.clearedForestTiles);
  ctx.syncDelta.clearedForestTiles = clearedForestTiles.length;
  return {
    clearedForestTiles,
    buildingSnapshots: changeBuildingsStatus(ctx, targets.expropriatedBuildingIds, 'vacating'),
  };
}
