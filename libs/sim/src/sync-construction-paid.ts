/** 服务端把这一批实际收到的钱分给上报的工程：每个工程记下的钱不超过它自己的造价和还没分出去的钱。 */

import type {
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncTransitLine,
} from '@city-link/protocol';
import { isIntersectionConversion } from './intersection-works';
import {
  isClearForestConstruction,
  isZoneUndoWindowConstruction,
} from './sync-construction-cancel';
import { listStationsFundedBy } from './sync-transit-construction';
import type { ClipCollector } from './sync-verify-types';
import type { WorkLedgerBook } from './sync-work-ledger';

/** 分钱时要查的对象，和还没分出去的各种造价。 */
export interface ConstructionPaidContext {
  ledgers: WorkLedgerBook;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  linesMap: ReadonlyMap<number, SyncTransitLine>;
  remainingBuildCostByObjectId: Map<number, number>;
  remainingUpgradeCostByObjectId: Map<number, number>;
  /** 本批收到的全部清林费；修路、设施和单独清林都从这里分，合起来不会超过收到的。 */
  remainingForestCost: { value: number };
  /** 每个对象压到的森林最多可以认多少清林费。 */
  remainingBuildForestCostById: Map<number, number>;
  /** 单独清林的工程合起来最多可以认多少清林费。 */
  remainingIndependentClearForestCost: { value: number };
  remainingZoneBuildCost: { value: number };
  /** 本批换路口一共至少要花的钱。 */
  intersectionCostFloor: { value: number };
}

/** 编号是不是一条路或铁轨。 */
export function hasRoadOrRail(
  objectId: number,
  { roadsMap, railsMap }: Pick<ConstructionPaidContext, 'roadsMap' | 'railsMap'>,
): boolean {
  return roadsMap.has(objectId) || railsMap.has(objectId);
}

function consumeFromCostMap(map: Map<number, number>, id: number, requested: number): number {
  const avail = map.get(id) ?? 0;
  const taken = Math.min(requested, avail);
  map.set(id, avail - taken);
  return taken;
}

function consumeBuildForestCostForObject(
  objectId: number,
  needed: number,
  ctx: ConstructionPaidContext,
): number {
  if (needed <= 0) return 0;
  const available = Math.min(needed, ctx.remainingForestCost.value);
  const paid = consumeFromCostMap(ctx.remainingBuildForestCostById, objectId, available);
  ctx.remainingForestCost.value -= paid;
  return paid;
}

function consumeIndependentClearingCost(requested: number, ctx: ConstructionPaidContext): number {
  const { remainingForestCost, remainingIndependentClearForestCost } = ctx;
  const paid = Math.min(
    requested,
    remainingForestCost.value,
    remainingIndependentClearForestCost.value,
  );
  remainingForestCost.value -= paid;
  remainingIndependentClearForestCost.value -= paid;
  return paid;
}

function allocateBuildConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionPaidContext,
): number {
  let paid = consumeFromCostMap(ctx.remainingBuildCostByObjectId, raw.objectId, raw.paid);
  if (paid < raw.paid && (hasRoadOrRail(raw.objectId, ctx) || ctx.objectsMap.has(raw.objectId))) {
    paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
  }
  return paid;
}

/** 线路工程的钱：先算挖线路的，再算它出钱建的每座站和站占地上的清林费。 */
function allocateLineConstructionPaid(raw: SyncConstruction, ctx: ConstructionPaidContext): number {
  const trackCosts =
    raw.kind === 'upgrade' ? ctx.remainingUpgradeCostByObjectId : ctx.remainingBuildCostByObjectId;
  let paid = consumeFromCostMap(trackCosts, raw.objectId, raw.paid);
  for (const { id } of listStationsFundedBy(raw.id, ctx.objectsMap)) {
    paid += consumeFromCostMap(ctx.remainingBuildCostByObjectId, id, raw.paid - paid);
    paid += consumeBuildForestCostForObject(id, raw.paid - paid, ctx);
  }
  return paid;
}

function allocateObjectConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionPaidContext,
): number {
  if (hasRoadOrRail(raw.objectId, ctx) && !ctx.ledgers.claim(raw)) return 0;
  if (raw.kind !== 'upgrade') return allocateBuildConstructionPaid(raw, ctx);
  let paid = consumeFromCostMap(ctx.remainingUpgradeCostByObjectId, raw.objectId, raw.paid);
  if (paid < raw.paid && ctx.objectsMap.has(raw.objectId)) {
    paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
  }
  return paid;
}

/** 按工程的种类从对应的造价里分钱，返回分到多少。 */
function allocatePaidByKind(raw: SyncConstruction, ctx: ConstructionPaidContext): number {
  if (raw.kind === 'demolish') return 0;
  if (isIntersectionConversion(raw)) {
    ctx.intersectionCostFloor.value += raw.paid;
    return raw.paid;
  }
  if (isClearForestConstruction(raw)) return consumeIndependentClearingCost(raw.paid, ctx);
  if (ctx.linesMap.has(raw.objectId)) return allocateLineConstructionPaid(raw, ctx);
  if (isZoneUndoWindowConstruction(raw, ctx)) {
    const paid = Math.min(raw.paid, ctx.remainingZoneBuildCost.value);
    ctx.remainingZoneBuildCost.value -= paid;
    return paid;
  }
  return allocateObjectConstructionPaid(raw, ctx);
}

/** 工程记下多少钱；少于上报的就记一次截断。 */
export function allocateConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionPaidContext,
  clips: ClipCollector,
): number {
  const paid = allocatePaidByKind(raw, ctx);
  if (paid !== raw.paid) clips.add('CONSTRUCTION_PAID_CLAMPED');
  return paid;
}
