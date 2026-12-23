/** 交通视图的三色分档（F1）：按“负荷 ÷ 容量”划分，地图、图例和气泡共用。 */

/** 畅通、繁忙、拥堵，对应绿、黄、红。 */
export type TrafficLoadLevel = 'smooth' | 'busy' | 'jammed';

/** 到这个比例变黄（万分比）。 */
export const BUSY_LOAD_BPS = 7_000;
/** 超过这个比例变红（万分比）。 */
export const JAMMED_LOAD_BPS = 10_000;

const BPS_SCALE = 10_000;

/** 负荷占容量的万分比；没有容量时，有车就算堵死。 */
export function computeLoadRatioBps(load: number, capacity: number): number {
  if (capacity <= 0) return load > 0 ? JAMMED_LOAD_BPS + 1 : 0;
  return Math.floor((load * BPS_SCALE) / capacity);
}

/** 低于 70% 畅通，70% 到 100% 繁忙，超过 100% 拥堵；用乘法比较，刚好压线时不受取整影响。 */
export function classifyTrafficLoad(load: number, capacity: number): TrafficLoadLevel {
  if (capacity <= 0) return load > 0 ? 'jammed' : 'smooth';
  if (load * BPS_SCALE > capacity * JAMMED_LOAD_BPS) return 'jammed';
  return load * BPS_SCALE >= capacity * BUSY_LOAD_BPS ? 'busy' : 'smooth';
}
