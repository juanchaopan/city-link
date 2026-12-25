/** 工程完工、撤销、取消和路口消失时，路口类型和占地怎么跟着变。 */

import { prorateCancelRefund } from './cancel-refund';
import type { IntersectionKind } from './codec-sections';
import {
  addIntersectionWork,
  isIntersectionConversion,
  listIntersectionWorks,
  takeAbandonedRoundabouts,
  takeRevertedIntersections,
} from './intersection-works';
import type { IntersectionWork, RevertedIntersection } from './intersection-works';
import { buildNormalRoadDirMap, countRoadLegs } from './road-dir-map';
import { JUNCTION_MIN_LEGS } from './road-graph';
import { hasRoomForRoundabout } from './roundabout-site';
import {
  clearIntersectionOverride,
  getIntersectionAtTile,
  markRoadDerivedDirty,
  removeConstruction,
  setIntersectionOverride,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { isClearForestConstruction } from './sync-construction-cancel';

/** 路口消失时跟着取消的换路口工程，和退回来的钱。 */
export interface CancelledConversion {
  readonly constructionId: number;
  readonly refunded: number;
}

function readKind({ intersectionOverrides }: CitySimState, tileIndex: number): IntersectionKind {
  return intersectionOverrides.get(tileIndex) ?? 'signal';
}

/** 没有记录的路口就是红绿灯，所以换回红绿灯是去掉记录。 */
function applyKind(state: CitySimState, tileIndex: number, kind: IntersectionKind): void {
  if (kind === 'signal') clearIntersectionOverride(state, tileIndex);
  else setIntersectionOverride(state, tileIndex, kind);
}

/** 编号是不是一个清林工程。 */
export function isClearingWork({ constructions }: CitySimState, constructionId: number): boolean {
  const construction = constructions.get(constructionId);
  return construction !== undefined && isClearForestConstruction(construction);
}

/**
 * 开工时记下路口原来的类型和要换成的类型；环岛的占地从这一刻起生效。
 *
 * 前面的工程定下的类型可能还没生效，所以原类型先取前面那条要换成的。
 */
export function recordIntersectionWork(
  state: CitySimState,
  work: Omit<IntersectionWork, 'fromKind'>,
): void {
  const { tileIndex } = work;
  const chain = state.intersectionWorks.get(tileIndex) ?? [];
  const fromKind = chain[chain.length - 1]?.toKind ?? readKind(state, tileIndex);
  addIntersectionWork(state.intersectionWorks, { ...work, fromKind });
  markRoadDerivedDirty(state);
}

/** 这个工程定下、还没有生效的类型；同一个路口只看最后一条记录。 */
function listPendingWorks(state: CitySimState, constructionId: number): IntersectionWork[] {
  const pending: IntersectionWork[] = [];
  for (const [tileIndex, chain] of state.intersectionWorks) {
    const last = chain[chain.length - 1];
    if (last?.constructionId === constructionId && last.toKind !== readKind(state, tileIndex)) {
      pending.push(last);
    }
  }
  return pending;
}

/** 这个工程完工时，还有没有路口要换类型。 */
export function hasPendingIntersectionWork(state: CitySimState, constructionId: number): boolean {
  return listPendingWorks(state, constructionId).length > 0;
}

/** 让工程定下的路口类型生效；没有要换的路口时返回 false。 */
export function completeIntersectionWork(state: CitySimState, constructionId: number): boolean {
  const pending = listPendingWorks(state, constructionId);
  for (const { tileIndex, toKind } of pending) applyKind(state, tileIndex, toKind);
  return pending.length > 0;
}

/**
 * 撤销或取消这个工程以后会变回环岛的路口，占地是不是都还放得下环岛。
 *
 * 换回红绿灯以后占地就放开了，玩家可能已经在上面修了路、放了设施。
 */
export function canRevertIntersectionWork(state: CitySimState, constructionId: number): boolean {
  return [...state.intersectionWorks.values()].every((chain) => {
    const last = chain[chain.length - 1];
    const isRestoring =
      last?.constructionId === constructionId &&
      last.fromKind === 'roundabout' &&
      last.toKind === 'signal';
    return !isRestoring || hasRoomForRoundabout(state, last.tileIndex);
  });
}

/** 定下环岛的修路工程都取消了、只剩清林工程的路口：环岛不建了，清林当作普通的清林做完。 */
function takeOrphanedRoundabouts(state: CitySimState): RevertedIntersection[] {
  const { intersectionWorks } = state;
  return listIntersectionWorks(intersectionWorks)
    .filter(
      ({ constructionId, fromKind }) =>
        fromKind === 'signal' && isClearingWork(state, constructionId),
    )
    .flatMap(({ constructionId }) => takeAbandonedRoundabouts(intersectionWorks, constructionId));
}

/**
 * 工程被撤销或取消，把它定下的路口类型恢复成原来的；在工程记录去掉以前调用。
 *
 * 取消修路时选的环岛的清林，环岛就不建了，路留着。
 */
export function revertIntersectionWork(state: CitySimState, constructionId: number): void {
  const { intersectionWorks } = state;
  const reverted = isClearingWork(state, constructionId)
    ? takeAbandonedRoundabouts(intersectionWorks, constructionId)
    : [
        ...takeRevertedIntersections(intersectionWorks, constructionId),
        ...takeOrphanedRoundabouts(state),
      ];
  for (const { tileIndex, kind } of reverted) applyKind(state, tileIndex, kind);
  if (reverted.length > 0) markRoadDerivedDirty(state);
}

/** 了结一个已经消失的路口：去掉记录和换路口的工程，还没完工的按剩余工期退钱。 */
function dropVanishedWorks(
  state: CitySimState,
  tileIndex: number,
  nowMs: number,
): CancelledConversion[] {
  const chain = state.intersectionWorks.get(tileIndex) ?? [];
  state.intersectionWorks.delete(tileIndex);
  state.zoneCandidatesDirty = true;
  return chain.flatMap(({ constructionId }) => {
    const conversion = state.constructions.get(constructionId);
    if (!conversion || !isIntersectionConversion(conversion)) return [];
    removeConstruction(state, constructionId);
    if (nowMs >= conversion.finishAt) return [];
    const refunded = prorateCancelRefund(conversion, conversion.paid, nowMs);
    state.money += refunded;
    return [{ constructionId, refunded }];
  });
}

/** 定下这个路口的路还在修，路网图里可能还没有它。 */
function isAwaitingRoad(
  { constructions }: CitySimState,
  chain: readonly IntersectionWork[],
): boolean {
  return chain.some(({ constructionId }) => {
    const work = constructions.get(constructionId);
    return (
      work !== undefined && !isIntersectionConversion(work) && !isClearForestConstruction(work)
    );
  });
}

/**
 * 拆路以后剩下不到 3 条路，路口已经消失：换路口的工程按取消处理，也不再占地；返回取消了哪些。
 *
 * 每帧在路网图重建以后调用。定成环岛的路口由重建时清理，这里等它清掉再了结；定下路口的路还在修时，
 * 等它修好再看，免得施工期间每帧都数一遍全城的路。别的在建的路也算接着路口，所以查不到路口时
 * 还要数一遍。
 */
export function dropVanishedIntersectionWorks(
  state: CitySimState,
  nowMs: number,
): CancelledConversion[] {
  const { intersectionOverrides, intersectionWorks } = state;
  const missing = [...intersectionWorks]
    .filter(
      ([tile, chain]) =>
        !intersectionOverrides.has(tile) &&
        !getIntersectionAtTile(state, tile) &&
        !isAwaitingRoad(state, chain),
    )
    .map(([tile]) => tile);
  if (missing.length === 0) return [];
  const dirMap = buildNormalRoadDirMap(state);
  return missing
    .filter((tile) => countRoadLegs(dirMap.get(tile) ?? 0) < JUNCTION_MIN_LEGS)
    .flatMap((tile) => dropVanishedWorks(state, tile, nowMs));
}
