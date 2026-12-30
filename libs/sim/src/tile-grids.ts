/** 在 256×256 的格子上扩散和涂格子的小工具，几种重算共用一份暂存区。 */

import type { SyncBuilding } from '@city-link/protocol';
import { i16At, i8At } from './sim-helpers';
import { SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';

/** 扩散时每格离最近的起点几步，没走到的是 -1；一次扩散从开始到用完结果，中间不能插进另一次。 */
export const BFS_DIST = new Int16Array(SIM_TILE_COUNT);
/** 扩散的队列，存格子编号。 */
export const BFS_QUEUE = new Uint16Array(SIM_TILE_COUNT);

/** 把 `cur` 周围还没走到的格子排进队尾，返回新的队尾。 */
export function expandBfsNeighbors(
  cur: number,
  nextDist: number,
  dxArr: Int8Array,
  dyArr: Int8Array,
  tail: number,
): number {
  const cx = cur & 255;
  const cy = cur >> 8;
  let nextTail = tail;
  for (let k = 0; k < dxArr.length; k++) {
    const nx = cx + i8At(dxArr, k);
    const ny = cy + i8At(dyArr, k);
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const nIdx = (ny << 8) | nx;
    if (i16At(BFS_DIST, nIdx) !== -1) continue;
    BFS_DIST[nIdx] = nextDist;
    BFS_QUEUE[nextTail] = nIdx;
    nextTail += 1;
  }
  return nextTail;
}

/** 把一栋楼占的格子在 `mask` 里都标成 1。 */
export function fillBuildingMask(mask: Uint8Array, b: SyncBuilding): void {
  for (let dy = 0; dy < b.depth; dy++) {
    const row = (b.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < b.width; dx++) {
      const idx = row + b.anchorX + dx;
      if (idx >= 0 && idx < SIM_TILE_COUNT) {
        mask[idx] = 1;
      }
    }
  }
}
