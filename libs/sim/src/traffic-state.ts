/**
 * 交通分配的持久状态：上一次发布的结果，以及当天做到一半的进度。
 *
 * 路段负荷用“路段编号 + 两端的格”作键，和路网图的边下标无关：路网重建后，没变的路段仍能对上自己的负荷。
 * 负荷行和门口车次行一律只读，更新时整组替换，所以导出存档时可以直接共用，不用逐行复制。
 */

/** 地图每边分成几个交通大区。 */
export const TRAFFIC_ZONES_PER_SIDE = 8;

/** 全城的交通大区数。 */
export const TRAFFIC_ZONE_COUNT = TRAFFIC_ZONES_PER_SIDE * TRAFFIC_ZONES_PER_SIDE;

/** 大区到大区的表的长度，下标是 `起点大区 × TRAFFIC_ZONE_COUNT + 终点大区`。 */
export const TRAFFIC_ZONE_PAIR_COUNT = TRAFFIC_ZONE_COUNT * TRAFFIC_ZONE_COUNT;

/** 大区时间表里表示“走不通”的值。 */
export const UNREACHABLE_ZONE_TIME = 0xffff_ffff;

/** 一条路段（两个路网节点之间）两个方向的负荷（PCU/游戏日）。 */
export interface SegmentLoad {
  readonly segmentId: number;
  /** 两端格索引，`tileA ≤ tileB`。 */
  readonly tileA: number;
  readonly tileB: number;
  /** 从 `tileA` 开往 `tileB` 的负荷。 */
  readonly forward: number;
  /** 从 `tileB` 开往 `tileA` 的负荷。 */
  readonly backward: number;
}

/** 一个路口的负荷（PCU/游戏日）。 */
export interface IntersectionLoad {
  readonly tileIndex: number;
  readonly load: number;
}

/** 一组负荷：路段按（编号、两端格）升序，路口按格索引升序，都不重复。 */
export interface TrafficLoads {
  readonly segments: readonly SegmentLoad[];
  readonly intersections: readonly IntersectionLoad[];
}

/** 一栋楼或设施的门口当天的跨区车次。 */
export interface DoorTrips {
  /** 楼或设施的对象编号；外来车流没有对象，记 0。 */
  readonly objectId: number;
  readonly doorTile: number;
  readonly outbound: number;
  readonly inbound: number;
}

/** 上一次发布的结果，画面、通勤时间和尾气都读这一份。 */
export interface TrafficPublication {
  readonly loads: TrafficLoads;
  /** 大区代表节点之间的通行时间（0.01 游戏分），走不通为 `UNREACHABLE_ZONE_TIME`。 */
  readonly zoneTimes: Uint32Array;
  /** 没有路可走的车次。 */
  readonly unroutedTrips: number;
}

/** 当天做到一半的分配进度。 */
export interface TrafficDayProgress {
  /** 当天的跨区出行表（车次折算成 PCU）。 */
  zoneTrips: Uint32Array;
  /** 门口车次，按（对象编号、门口格）升序。 */
  doorTrips: readonly DoorTrips[];
  /** 当天已放上路网的负荷。 */
  placed: TrafficLoads;
  /**
   * 当前通行时间所依据的负荷。
   *
   * 通行时间每轮做完才更新一次，而区内出行和本轮已做完的大区一直在往 `placed` 里加，
   * 单凭 `placed` 还原不出当前的通行时间；存下依据，轮次中间读档后才能得到和不中断相同的结果。
   */
  costBasis: TrafficLoads;
  /** 最后一轮逐个大区填出来的时间表，发布时成为 `TrafficPublication.zoneTimes`。 */
  zoneTimes: Uint32Array;
  /** 已做完的跨区分配轮数。 */
  completedRounds: number;
  /** 当前这一轮已做完的大区数，做满一轮就归零。 */
  completedZones: number;
  /** 区内出行正在做的游戏小时；24 表示当天全部做完。 */
  localHour: number;
  /** 这个小时里最后做完的住宅编号，0 表示还没开始。 */
  localResidentialId: number;
  /** 当天没有路可走的车次。 */
  unroutedTrips: number;
}

/** 交通分配的全部持久状态。 */
export interface TrafficState {
  published: TrafficPublication;
  /** 当天的进度；为 null 时等下一个第 0 小时开始。 */
  day: TrafficDayProgress | null;
}

/** 没有任何负荷的负荷组。 */
export const EMPTY_TRAFFIC_LOADS: TrafficLoads = { segments: [], intersections: [] };

/** 路段负荷的键顺序：路段编号、起端格、末端格。 */
export function compareSegmentLoads(
  a: Pick<SegmentLoad, 'segmentId' | 'tileA' | 'tileB'>,
  b: Pick<SegmentLoad, 'segmentId' | 'tileA' | 'tileB'>,
): number {
  return a.segmentId - b.segmentId || a.tileA - b.tileA || a.tileB - b.tileB;
}

/** 门口车次的键顺序：对象编号、门口格。 */
export function compareDoorTrips(
  a: Pick<DoorTrips, 'objectId' | 'doorTile'>,
  b: Pick<DoorTrips, 'objectId' | 'doorTile'>,
): number {
  return a.objectId - b.objectId || a.doorTile - b.doorTile;
}

/** 构造全部走不通的大区时间表。 */
export function createUnreachableZoneTimes(): Uint32Array {
  return new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT).fill(UNREACHABLE_ZONE_TIME);
}

/** 构造零负荷、等下一个第 0 小时开始分配的交通状态。 */
export function createEmptyTrafficState(): TrafficState {
  return {
    published: {
      loads: EMPTY_TRAFFIC_LOADS,
      zoneTimes: createUnreachableZoneTimes(),
      unroutedTrips: 0,
    },
    day: null,
  };
}

/** 复制交通状态：可变的进度和数表各复制一份，只读的行共用。 */
export function cloneTrafficState(src: TrafficState): TrafficState {
  return {
    published: { ...src.published, zoneTimes: src.published.zoneTimes.slice() },
    day: src.day
      ? {
          ...src.day,
          zoneTrips: src.day.zoneTrips.slice(),
          zoneTimes: src.day.zoneTimes.slice(),
        }
      : null,
  };
}
