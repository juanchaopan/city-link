/** 每栋楼每天轮到一次的小时：按编号除以一天的小时数取余，判定和换岗共用。 */

import type { SyncBuilding } from '@city-link/protocol';

/** 除法的余数，负数也落在 `[0, divisor)`。 */
function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

/** 截至 `hourSlot` 的 `hours` 个小时，每个小时占一位。 */
export function hourSlotMask(hourSlot: number, hours: number, hoursPerDay: number): number {
  let mask = 0;
  for (let back = 0; back < Math.min(hours, hoursPerDay); back++) {
    mask |= 1 << positiveModulo(hourSlot - back, hoursPerDay);
  }
  return mask;
}

/** 一栋楼轮到的那个小时比 `hourSlot` 早几个小时，不到一天。 */
export function hoursSinceSlot(buildingId: number, hourSlot: number, hoursPerDay: number): number {
  return positiveModulo(hourSlot - buildingId, hoursPerDay);
}

/** 这些小时里轮到的楼，按编号升序；只有一个小时时直接用按小时分好的一组。 */
export function listBuildingsInSlots(
  all: readonly SyncBuilding[],
  bySlot: readonly (readonly SyncBuilding[])[],
  slotMask: number,
): readonly SyncBuilding[] {
  const isSingleHour = (slotMask & (slotMask - 1)) === 0;
  if (isSingleHour) return bySlot[31 - Math.clz32(slotMask)] ?? [];
  return all.filter(({ id }) => (slotMask & (1 << (id % bySlot.length))) !== 0);
}
