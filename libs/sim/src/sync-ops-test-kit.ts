/** 同步测试用的玩家操作：铺轨、放站、拆除、撤销和取消，不成功就抛错。 */

import type { DemolishSelectionInput } from './demolish-planner';
import { commitRailPlan, commitRailStation } from './rail-actions';
import type { CommitRailPlanSuccess } from './rail-actions';
import { previewRailPlan } from './rail-planner';
import { previewRailStation } from './rail-station-planner';
import { cancelConstruction, commitDemolish, undoLastAction } from './road-actions';
import { previewDemolish } from './road-planner';
import { traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

type UndoRecord = Parameters<typeof undoLastAction>[1];

function expectOk<T extends { readonly ok: boolean }>(
  result: T,
  planErrors: readonly string[] = [],
): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`${JSON.stringify(result)} ${planErrors.join(',')}`);
  return result as Extract<T, { ok: true }>;
}

/** 从一格直着铺轨到另一格。 */
export function drawRail(city: TransitTestCity, from: Point, to: Point): CommitRailPlanSuccess {
  const plan = previewRailPlan(city.state, city.terrain, { segments: [traceTiles(from, to)] });
  return expectOk(commitRailPlan(city.state, city.terrain, plan, city.now), plan.errorCodes);
}

/** 在铁轨上放一座货运站。 */
export function placeFreightStation(city: TransitTestCity, [anchorX, anchorY]: Point): void {
  const kind = 'rail_freight_station';
  const plan = previewRailStation(city.state, city.terrain, { kind, anchorX, anchorY });
  expectOk(commitRailStation(city.state, city.terrain, plan, city.now), plan.errorCodes);
}

/** 拆掉选中的东西，返回撤销记录。 */
export function demolish(city: TransitTestCity, selection: DemolishSelectionInput): UndoRecord {
  const plan = previewDemolish(city.state, selection);
  return expectOk(commitDemolish(city.state, plan, city.now)).undoRecord;
}

/** 撤销一次操作，返回一起取消的工程编号。 */
export function undo(city: TransitTestCity, record: UndoRecord): number[] {
  const result = expectOk(undoLastAction(city.state, record, city.now));
  return result.syncDelta.cancelledConstructionIds;
}

/** 取消一个工程，返回取消的工程编号。 */
export function cancel(city: TransitTestCity, constructionId = 0): number[] {
  const result = expectOk(cancelConstruction(city.state, constructionId, city.now));
  return result.syncDelta.cancelledConstructionIds;
}
