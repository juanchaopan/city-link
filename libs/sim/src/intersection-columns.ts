/** 把路网图识别出的地面路口写进路口列：编号、红绿灯还是环岛、接了几条路和容量。 */

import type { BalanceConfig } from './config/types';
import { listRoundaboutBuildings } from './roundabout-footprint';
import { INTERSECTION_KIND_CODE, ROAD_GRADE_CODE } from './sim-state';
import type { CitySimState } from './sim-state';

/** 路网图识别出的一个地面路口。 */
export interface GroundJunction {
  /** 合并在一起的全部路口格，第一个是代表格。 */
  readonly tiles: readonly number[];
  /** 是不是斜路在格角交叉形成的。 */
  readonly isDiagonalCross: boolean;
  readonly legCount: number;
  /** 接进来的路里最高的等级编码。 */
  readonly maxGradeCode: number;
}

/**
 * 定下的类型是环岛、路口只占一格、占地上的楼也都搬空了，才是环岛；其余都是红绿灯。
 *
 * 换法还没完工时类型没有定下，路口照常是红绿灯。
 */
function resolveKindCode(state: CitySimState, { tiles, isDiagonalCross }: GroundJunction): number {
  const center = tiles[0] ?? 0;
  const isRoundabout =
    tiles.length === 1 &&
    !isDiagonalCross &&
    state.intersectionOverrides.get(center) === 'roundabout' &&
    listRoundaboutBuildings(state, center).length === 0;
  return isRoundabout ? INTERSECTION_KIND_CODE.ROUNDABOUT : INTERSECTION_KIND_CODE.SIGNAL;
}

function resolveCapacity(kindCode: number, maxGradeCode: number, config: BalanceConfig): number {
  const specs = config.traffic.intersections;
  if (kindCode === INTERSECTION_KIND_CODE.ROUNDABOUT) return specs.roundabout.baseCapacityPcu;
  return maxGradeCode >= ROAD_GRADE_CODE.FOUR_LANE
    ? specs.fourLaneSignal.baseCapacityPcu
    : specs.twoLaneSignal.baseCapacityPcu;
}

/** 清空路口列，准备按新的路网重写。 */
export function resetIntersectionColumns({ intersections }: CitySimState): void {
  intersections.count = 0;
  intersections.idToSlot.clear();
  intersections.tileToSlot.clear();
}

/** 写入一个路口；列满时略去。 */
export function writeIntersection(
  state: CitySimState,
  junction: GroundJunction,
  config: BalanceConfig,
): void {
  const { intersections, intersectionOverrides } = state;
  if (intersections.count >= intersections.capacity) return;

  const { tiles, legCount, maxGradeCode } = junction;
  const slot = intersections.count;
  const id = slot + 1;
  const kindCode = resolveKindCode(state, junction);
  intersections.id[slot] = id;
  intersections.tileIndex[slot] = tiles[0] ?? 0;
  intersections.kind[slot] = kindCode;
  intersections.userOverride[slot] = tiles.some((tile) => intersectionOverrides.has(tile)) ? 1 : 0;
  intersections.legCount[slot] = Math.min(255, legCount);
  intersections.capacityPcu[slot] = resolveCapacity(kindCode, maxGradeCode, config);
  intersections.count = slot + 1;
  intersections.idToSlot.set(id, slot);
  for (const tile of tiles) {
    intersections.tileToSlot.set(tile, slot);
    state.intersectionGrid[tile] = id;
  }
}
