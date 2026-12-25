/**
 * 交通分配的持久状态：上一次发布的结果，以及当天做到一半的进度。
 *
 * 负荷按路网图的边（两个路口或端点之间的一段）存，键是这一段起头的两格和收尾的两格，
 * 和路段编号无关：路段合并、拆开或换编号以后，没变的部分仍能对上自己的负荷。
 */

/** 地图每边分成几个交通大区。 */
export const TRAFFIC_ZONES_PER_SIDE = 8;

/** 全城的交通大区数。 */
export const TRAFFIC_ZONE_COUNT = TRAFFIC_ZONES_PER_SIDE * TRAFFIC_ZONES_PER_SIDE;

/** 大区到大区的表的长度，下标是 `起点大区 × TRAFFIC_ZONE_COUNT + 终点大区`。 */
export const TRAFFIC_ZONE_PAIR_COUNT = TRAFFIC_ZONE_COUNT * TRAFFIC_ZONE_COUNT;

/** 时间和格数里表示“走不通”或“还不知道”的值。 */
export const UNREACHABLE_ZONE_TIME = 0xffff_ffff;

/**
 * 一组路段的键，各列等长，按（层、起头、收尾）升序，不重复。
 *
 * `head` 和 `tail` 各由两格合成：`端点格 × 65536 + 往里一格`，较小的一头是 `head`。
 * 高架可以和地面道路上下重叠，所以还要带上层。
 */
export interface LinkKeys {
  readonly layer: Uint8Array;
  readonly head: Uint32Array;
  readonly tail: Uint32Array;
}

/** 一组路段两个方向的负荷（PCU/游戏日），和键一一对应。 */
export interface LinkLoads {
  readonly keys: LinkKeys;
  /** 从 `head` 开往 `tail` 的负荷。 */
  readonly forward: Uint32Array;
  /** 从 `tail` 开往 `head` 的负荷。 */
  readonly backward: Uint32Array;
}

/** 有负荷的路口，按格索引升序。 */
export interface IntersectionLoads {
  readonly tiles: Uint16Array;
  readonly loads: Uint32Array;
}

/** 当天有跨区出行的门口，各列等长，按（对象编号、门口格）升序。 */
export interface DoorTrips {
  /** 楼或设施的对象编号；外来车流没有对象，记 0。 */
  readonly objectId: Uint32Array;
  readonly doorTile: Uint16Array;
  /** 从门口开出去的车次。 */
  readonly outbound: Uint32Array;
  /** 开到门口的车次。 */
  readonly inbound: Uint32Array;
  /** 门口到大区代表节点的通行时间（0.01 游戏分），最后一轮填写。 */
  readonly accessTime: Uint32Array;
  /** 门口到大区代表节点的格数，最后一轮填写。 */
  readonly accessTiles: Uint32Array;
}

/** 一栋住宅到一个公司，从门口到门口找出来的路。 */
export interface DirectCommute {
  readonly residentialId: number;
  readonly employerId: number;
  /** 通行时间（0.01 游戏分）。 */
  readonly time: number;
  readonly tiles: number;
}

/** 上一次发布的结果，画面、坐车时间和尾气都读这一份；整组替换，不就地修改。 */
export interface TrafficPublication {
  readonly loads: LinkLoads;
  readonly intersections: IntersectionLoads;
  /** 大区代表节点之间的通行时间（0.01 游戏分），走不通为 `UNREACHABLE_ZONE_TIME`。 */
  readonly zoneTimes: Uint32Array;
  /** 放上路网的车次。 */
  readonly routedTrips: number;
  /** 没有路可走的车次。 */
  readonly unroutedTrips: number;
}

/** 当天做到一半的分配进度。 */
export interface TrafficDayProgress {
  /** 从建城起算的第几个游戏日。 */
  readonly dayIndex: number;
  /**
   * 当天是否不分大区，全部出行都从门口到门口找路。
   *
   * 第 0 小时按起点数判断一次，当天盖楼、拆楼都不再变，否则同一批车会按两种办法各放一遍。
   */
  readonly isDoorToDoor: boolean;
  /** 当天的跨区出行表（车次折算成 PCU）。 */
  zoneTrips: Uint32Array;
  doors: DoorTrips;
  /** 当天已放上路网的负荷。 */
  placed: LinkLoads;
  /**
   * 当前通行时间所依据的负荷。
   *
   * 通行时间每轮做完才更新一次，而逐户的出行和本轮已做完的大区一直在往 `placed` 里加，
   * 单凭 `placed` 还原不出当前的通行时间；存下依据，轮次中间读档后才能得到和不中断相同的结果。
   */
  costBasis: LinkLoads;
  /** 最后一轮逐个大区填出来的时间表，发布时成为 `TrafficPublication.zoneTimes`。 */
  readonly zoneTimes: Uint32Array;
  /** 和 `zoneTimes` 同一条路的格数，用来算油费。 */
  readonly zoneTiles: Uint32Array;
  /** 当天从门口到门口找过路的通勤，按处理的先后排列。 */
  readonly directCommutes: DirectCommute[];
  /** 已做完的跨区分配轮数。 */
  completedRounds: number;
  /** 当前这一轮已做完的大区数。 */
  completedZones: number;
  /** 正在做的游戏小时；24 表示当天全部做完。 */
  localHour: number;
  /** 这个小时里最后做完逐户出行的住宅编号，0 表示还没开始。 */
  localResidentialId: number;
  routedTrips: number;
  unroutedTrips: number;
}

/** 交通分配的全部持久状态。 */
export interface TrafficState {
  published: TrafficPublication;
  /** 当天的进度；为 null 时等下一个第 0 小时开始。 */
  day: TrafficDayProgress | null;
}

/** 按键的顺序比较两行。 */
export function compareLinkKeys(a: LinkKeys, i: number, b: LinkKeys, j: number): number {
  return (
    (a.layer[i] ?? 0) - (b.layer[j] ?? 0) ||
    (a.head[i] ?? 0) - (b.head[j] ?? 0) ||
    (a.tail[i] ?? 0) - (b.tail[j] ?? 0)
  );
}

/** 给一组路段构造全为零的负荷。 */
export function createZeroLoads(keys: LinkKeys): LinkLoads {
  const { length } = keys.head;
  return { keys, forward: new Uint32Array(length), backward: new Uint32Array(length) };
}

/** 复制负荷；键只读，直接共用。 */
export function cloneLoads(loads: LinkLoads): LinkLoads {
  return { keys: loads.keys, forward: loads.forward.slice(), backward: loads.backward.slice() };
}

/** 没有任何路段的负荷。 */
export function createEmptyLoads(): LinkLoads {
  return createZeroLoads({
    layer: new Uint8Array(0),
    head: new Uint32Array(0),
    tail: new Uint32Array(0),
  });
}

/** 构造全部走不通的大区时间表。 */
export function createUnreachableZoneTimes(): Uint32Array {
  return new Uint32Array(TRAFFIC_ZONE_PAIR_COUNT).fill(UNREACHABLE_ZONE_TIME);
}

/** 构造零负荷、等下一个第 0 小时开始分配的交通状态。 */
export function createEmptyTrafficState(): TrafficState {
  return {
    published: {
      loads: createEmptyLoads(),
      intersections: { tiles: new Uint16Array(0), loads: new Uint32Array(0) },
      zoneTimes: createUnreachableZoneTimes(),
      routedTrips: 0,
      unroutedTrips: 0,
    },
    day: null,
  };
}

function cloneDay(day: TrafficDayProgress): TrafficDayProgress {
  const { doors } = day;
  return {
    ...day,
    zoneTrips: day.zoneTrips.slice(),
    doors: {
      ...doors,
      outbound: doors.outbound.slice(),
      inbound: doors.inbound.slice(),
      accessTime: doors.accessTime.slice(),
      accessTiles: doors.accessTiles.slice(),
    },
    placed: cloneLoads(day.placed),
    zoneTimes: day.zoneTimes.slice(),
    zoneTiles: day.zoneTiles.slice(),
    directCommutes: day.directCommutes.slice(),
  };
}

/** 复制交通状态：分配途中会改的数表各复制一份，发布的结果和通行时间的依据只读，直接共用。 */
export function cloneTrafficState(src: TrafficState): TrafficState {
  return { published: src.published, day: src.day && cloneDay(src.day) };
}
