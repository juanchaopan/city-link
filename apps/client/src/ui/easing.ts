/** 界面动效共用缓动函数。 */

/** 三次缓出曲线，将输入夹紧到 [0, 1]。 */
export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return 1 - inv * inv * inv;
}
