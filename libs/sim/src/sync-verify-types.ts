/** 同步核验各步骤共用的上限、审计原因、截断收集器和按编号索引的帮手。 */

import type { SyncConstruction } from '@city-link/protocol';
import { clampInt } from './fixed-math';
import type { BuildingVerifyClipReason } from './sync-building-verify';
import type { FacilityVerifyClipReason } from './sync-facility-verify';

export const MAP_GRID_SIZE = 256;
export const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
export const MS_PER_SEC = 1_000;

/** 同步校验触发的截断/修正原因标识。 */
export type SyncClipReason =
  | BuildingVerifyClipReason
  | FacilityVerifyClipReason
  | 'STARTED_AT_CLAMPED'
  | 'FINISH_AT_CLAMPED'
  | 'PREMATURE_COMPLETION'
  | 'ROAD_REJECTED'
  | 'RAIL_REJECTED'
  | 'TRANSIT_LINE_REJECTED'
  | 'CONSTRUCTION_REJECTED'
  | 'CONSTRUCTION_PAID_CLAMPED'
  | 'UNKNOWN_CANCELLED_CONSTRUCTION'
  | 'ZONE_PATCH_LIMIT_EXCEEDED'
  | 'TAX_SPLIT_LOCKED'
  | 'TAX_CAPPED_RESIDENTIAL'
  | 'TAX_CAPPED_COMMERCIAL'
  | 'TAX_CAPPED_INDUSTRIAL'
  | 'TAX_CAPPED_AGRICULTURAL'
  | 'EXPENSE_UNDERREPORTED'
  | 'MONEY_DELTA_CAPPED'
  | 'XP_DELTA_CAPPED'
  | 'XP_DELTA_FLOORED';

/** 单次同步校验的审计与截断汇总。 */
export interface SyncAuditClip {
  clipped: boolean;
  reasons: SyncClipReason[];
  /** 资金负向截断的绝对金额（= -adjustDelta，整数分）。 */
  clippedMoney: number;
  /** 四类税收合计被截断的金额（整数分）。 */
  clippedTax: number;
  /** 经验增量被修正的绝对值。 */
  clippedXp: number;
}

/** 收集一次核验里出现过的截断原因，同一原因只记一次。 */
export class ClipCollector {
  private readonly reasonSet = new Set<SyncClipReason>();

  add(reason: SyncClipReason): void {
    this.reasonSet.add(reason);
  }

  toAudit(clippedMoney: number, clippedTax: number, clippedXp: number): SyncAuditClip {
    const reasons = [...this.reasonSet];
    return {
      clipped: reasons.length > 0,
      reasons,
      clippedMoney,
      clippedTax,
      clippedXp,
    };
  }
}

export function indexById<T extends { id: number }>(items: readonly T[]): Map<number, T> {
  const map = new Map<number, T>();
  for (const item of items) {
    map.set(item.id, item);
  }
  return map;
}

export function sortedValuesById<T extends { id: number }>(map: ReadonlyMap<number, T>): T[] {
  return [...map.values()].sort((a, b) => a.id - b.id);
}

export function addCostById(map: Map<number, number>, id: number, amount: number): void {
  if (amount > 0) {
    map.set(id, (map.get(id) ?? 0) + amount);
  }
}

/** 对象没有了，指向它们的工程一起了结；全部工程只扫一遍，一批移除很多对象时也不会变慢。 */
export function deleteConstructionsForObjects(
  constructionsMap: Map<number, SyncConstruction>,
  objectIds: Iterable<number>,
): void {
  const deletedIds = new Set(objectIds);
  if (deletedIds.size === 0) return;
  for (const { id, objectId } of constructionsMap.values()) {
    if (deletedIds.has(objectId)) constructionsMap.delete(id);
  }
}

export function deleteConstructionsForObject(
  constructionsMap: Map<number, SyncConstruction>,
  objectId: number,
): void {
  deleteConstructionsForObjects(constructionsMap, [objectId]);
}

/** 开工时刻沿用已核的；没有已核的就把上报值夹进本次同步的时间窗。 */
export function resolveVerifiedStartedAt(
  reported: number,
  prevStartedAt: number | undefined,
  windowStart: number,
  serverNow: number,
  clips: ClipCollector,
): number {
  if (prevStartedAt !== undefined) {
    return prevStartedAt;
  }
  const clamped = clampInt(reported, windowStart, serverNow);
  if (clamped !== reported) {
    clips.add('STARTED_AT_CLAMPED');
  }
  return clamped;
}

export function computeMinFinishAt(
  startedAt: number,
  durationMs: number,
  speedupMs: number,
): number {
  return startedAt + Math.max(0, durationMs - speedupMs);
}
