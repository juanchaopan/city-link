/** 工程完工、撤销、取消和路口消失时，路口类型和占地怎么跟着变。 */

import type { IntersectionKind } from './codec-sections';
import {
  addIntersectionWork,
  isIntersectionConversion,
  takeRevertedIntersections,
} from './intersection-works';
import type { IntersectionWork } from './intersection-works';
import { buildNormalRoadDirMap, countRoadLegs, JUNCTION_MIN_LEGS } from './road-dir-map';
import {
  clearIntersectionOverride,
  getIntersectionAtTile,
  markRoadDerivedDirty,
  removeConstruction,
  setIntersectionOverride,
} from './sim-state';
import type { CitySimState } from './sim-state';

function readKind({ intersectionOverrides }: CitySimState, tileIndex: number): IntersectionKind {
  return intersectionOverrides.get(tileIndex) ?? 'signal';
}

/** 没有记录的路口就是红绿灯，所以换回红绿灯是去掉记录。 */
function applyKind(state: CitySimState, tileIndex: number, kind: IntersectionKind): void {
  if (kind === 'signal') clearIntersectionOverride(state, tileIndex);
  else setIntersectionOverride(state, tileIndex, kind);
}

/** 开工时记下路口原来的类型和要换成的类型；环岛的占地从这一刻起生效。 */
export function recordIntersectionWork(
  state: CitySimState,
  work: Omit<IntersectionWork, 'fromKind'>,
): void {
  const fromKind = readKind(state, work.tileIndex);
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

/** 工程被撤销或取消，把它定下的路口类型恢复成原来的。 */
export function revertIntersectionWork(state: CitySimState, constructionId: number): void {
  const reverted = takeRevertedIntersections(state.intersectionWorks, constructionId);
  for (const { tileIndex, kind } of reverted) applyKind(state, tileIndex, kind);
  if (reverted.length > 0) markRoadDerivedDirty(state);
}

/** 了结一个已经消失的路口：去掉记录，换路口的工程也一起去掉。 */
function dropVanishedWorks(state: CitySimState, tileIndex: number): void {
  const chain = state.intersectionWorks.get(tileIndex) ?? [];
  state.intersectionWorks.delete(tileIndex);
  for (const { constructionId } of chain) {
    const construction = state.constructions.get(constructionId);
    if (construction && isIntersectionConversion(construction)) {
      removeConstruction(state, constructionId);
    }
  }
  state.zoneCandidatesDirty = true;
}

/**
 * 拆路以后剩下不到 3 条路，路口已经消失：换路口的工程一起了结，不退钱，也不再占地。
 *
 * 每帧在路网图重建以后调用。定成环岛的路口由重建时清理，这里等它清掉再了结；
 * 在建的路也算接着路口，所以查不到路口时还要数一遍路。
 */
export function dropVanishedIntersectionWorks(state: CitySimState): void {
  const { intersectionOverrides, intersectionWorks } = state;
  const missing = [...intersectionWorks.keys()].filter(
    (tile) => !intersectionOverrides.has(tile) && !getIntersectionAtTile(state, tile),
  );
  if (missing.length === 0) return;
  const dirMap = buildNormalRoadDirMap(state);
  for (const tile of missing) {
    if (countRoadLegs(dirMap.get(tile) ?? 0) < JUNCTION_MIN_LEGS) dropVanishedWorks(state, tile);
  }
}
