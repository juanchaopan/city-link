/**
 * 报了完工、但服务端认定的完工时刻还没到的道路改建。
 *
 * 客户端攒着几批一起发时，前一批会把动工时刻推迟到送达的时刻，完工就显得太早。钱已经付过，所以核对
 * 造价时按客户端看到的样子，路已经换好；写进已核数据时仍是原来的等级，到了完工时刻才换。
 * 已核数据里这种工程的 `fromLevel` 和 `toLevel` 相同。
 */

import type { SyncConstruction, SyncRoadSegment } from '@city-link/protocol';
import { decodeRoadLevelCode, encodeRoadLevelCode } from './road-geometry';
import { MS_PER_SEC } from './sync-verify-types';

type RoadSpec = Pick<SyncRoadSegment, 'grade' | 'elevated'>;

/** 判断工程到没到完工时刻所需的数据。 */
export interface FinishClock {
  readonly serverNow: number;
  readonly adSpeedups: Readonly<Record<number, number>>;
}

/** 工程减去看广告缩短的时间，到没到完工时刻。 */
export function isWorkDue(
  { id, startedAt, finishAt }: SyncConstruction,
  { serverNow, adSpeedups }: FinishClock,
): boolean {
  const speedupSec = Object.hasOwn(adSpeedups, id) ? (adSpeedups[id] ?? 0) : 0;
  return Math.max(startedAt, finishAt - speedupSec * MS_PER_SEC) <= serverNow;
}

/** 一批改动里等着到完工时刻的改建。 */
export class HeldUpgrades {
  /** 按工程编号记下路原来的等级。 */
  private readonly originalSpecs = new Map<number, RoadSpec>();
  private readonly roadsMap: Map<number, SyncRoadSegment>;
  private readonly constructionsMap: Map<number, SyncConstruction>;

  /** 把已核数据里报过完工的路换到新的等级；到了完工时刻的不用再等。 */
  constructor(
    roadsMap: Map<number, SyncRoadSegment>,
    constructionsMap: Map<number, SyncConstruction>,
    clock: FinishClock,
  ) {
    this.roadsMap = roadsMap;
    this.constructionsMap = constructionsMap;
    for (const work of constructionsMap.values()) {
      const road = roadsMap.get(work.objectId);
      const target = decodeRoadLevelCode(work.toLevel);
      if (work.kind !== 'upgrade' || work.fromLevel !== work.toLevel || !road || !target) continue;
      const { grade, elevated } = road;
      constructionsMap.set(work.id, { ...work, fromLevel: encodeRoadLevelCode(grade, elevated) });
      roadsMap.set(road.id, { ...road, ...target });
      if (!isWorkDue(work, clock)) this.hold(work.id, { grade, elevated });
    }
  }

  /** 改建报了完工，路留在原来的等级，等到完工时刻再换。 */
  hold(constructionId: number, { grade, elevated }: RoadSpec): void {
    this.originalSpecs.set(constructionId, { grade, elevated });
  }

  has(constructionId: number): boolean {
    return this.originalSpecs.has(constructionId);
  }

  /** 还在等完工时刻，而且是往贵的等级改。 */
  isRaising(constructionId: number): boolean {
    const original = this.originalSpecs.get(constructionId);
    const work = this.constructionsMap.get(constructionId);
    if (!original || !work) return false;
    return encodeRoadLevelCode(original.grade, original.elevated) < work.toLevel;
  }

  /** 把还在等的路和工程换回写进已核数据的样子。 */
  restoreOriginals(): void {
    for (const [id, original] of this.originalSpecs) {
      const work = this.constructionsMap.get(id);
      const road = work && this.roadsMap.get(work.objectId);
      if (!road || encodeRoadLevelCode(road.grade, road.elevated) !== work.toLevel) continue;
      this.constructionsMap.set(id, { ...work, fromLevel: work.toLevel });
      this.roadsMap.set(road.id, { ...road, ...original });
    }
  }
}
