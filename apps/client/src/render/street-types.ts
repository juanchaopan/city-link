/** 车开在上面的路网：一条条有方向的路、路上的车道、路口里的走法，以及路上的车。 */

import type { WorldBounds } from './map-camera';
import type { PathRange } from './plane-geometry';
import type { LightWindow } from './signal-cycle';
import type { TrackPath } from './track-path';
import type { VehicleKind } from './vehicle-spec';

export type LaneSlot = 'outer' | 'inner';

/** 在路口往哪边走。 */
export type Turn = 'straight' | 'right' | 'left';

/** 一条路上有多少车。 */
export interface RunTraffic {
  readonly load: number;
  readonly capacity: number;
  readonly busTrips: number;
}

/** 两个路口、接头或断头之间，朝一个方向开的路。 */
export interface StreetRun {
  /** 起点和出发方向连成的名字，重建路网后还能对上同一条路。 */
  readonly key: string;
  /** 同一段路反方向的名字。 */
  readonly reverseKey: string;
  /** 依次经过的点；高速和匝道上没有。 */
  readonly nodeKeys: readonly number[];
  /** 按最新的交通结果读；重新发布时路还是同一条，不用重算形状。 */
  readonly traffic: RunTraffic;
  /** 大约多长（世界像素），分配车数用。 */
  readonly size: number;
  readonly bounds: WorldBounds;
  /** 外侧车道在前；两车道只有外侧。 */
  readonly lanes: readonly StreetLane[];
  /** 尽头的路口或接头；断头路没有。 */
  readonly end: StreetCrossing | null;
}

/** 一条车道的走线。 */
export interface LaneTrace {
  readonly path: TrackPath;
  /** 每个弯从哪里到哪里，同一条路的两条车道次序一致。 */
  readonly bends: readonly PathRange[];
}

export interface StreetLane extends LaneTrace {
  readonly run: StreetRun;
  readonly slot: LaneSlot;
  /** 车道上的车，最前面的排第一。 */
  readonly vehicles: StreetVehicle[];
  /** 已经放行、正朝这条车道开来的车，它们的位置要留着。 */
  readonly inbound: StreetVehicle[];
}

/** 从一条路出口的一种走法。 */
export interface RunExit {
  readonly run: StreetRun;
  readonly turn: Turn;
}

/** 环岛里的一条走法和环道的关系，距离都沿走法量。 */
export interface RingSpan {
  /** 从哪里并进环道，到哪里离开。 */
  readonly mergeAt: number;
  readonly divergeAt: number;
  /** 并进去的地方在环道一圈里的位置，和一圈的长度。 */
  readonly mergePosition: number;
  readonly lapLength: number;
}

/** 从一条车道穿过路口，到另一条车道。 */
export interface StreetMovement {
  readonly crossing: StreetCrossing;
  readonly from: StreetLane;
  readonly to: StreetLane;
  readonly turn: Turn;
  readonly path: TrackPath;
  /** 管这条走法的灯；没有灯时为 null。 */
  readonly light: LightWindow | null;
  /** 左转小车的车头开到路口里哪里等对面的车过完；不能进路口等时为 null。 */
  readonly pocketFront: number | null;
  readonly ring: RingSpan | null;
}

/** 两条走法会碰上的地方。 */
export interface MovementConflict {
  /** 自己是小车时，车头开到多远开始碰到。 */
  readonly ownFront: number;
  /** 对方车身中心开到多远以后不再碰；到尽头仍然碰着时是无穷远。 */
  readonly otherEnd: number;
}

export type CrossingControl = 'signal' | 'ring' | 'open';

/** 路口，或者两条路首尾相接的接头。 */
export interface StreetCrossing {
  readonly key: string;
  readonly control: CrossingControl;
  /** 接了哪些路；重建路网时对比，不同就是换了样子。 */
  readonly signature: string;
  /** 开进来的路。 */
  readonly inboundRuns: readonly StreetRun[];
  /** 已经放行、车尾还没离开路口的车。 */
  readonly inside: StreetVehicle[];
  /** 到这一刻以后才放行；刚换了样子的路口先等原来的车淡出。 */
  opensAtMs: number;
  exitsOf(run: StreetRun): readonly RunExit[];
  movementBetween(from: StreetLane, to: StreetLane): StreetMovement;
  conflictBetween(own: StreetMovement, other: StreetMovement): MovementConflict | null;
}

/** 一辆车在路上、放行后朝路口开、在路口里，还是车头出了路口、车尾没出。 */
export type VehiclePhase = 'road' | 'entering' | 'crossing' | 'clearing';

export interface StreetVehicle {
  readonly kind: VehicleKind;
  /** 车身颜色的随机编号。 */
  readonly paint: number;
  readonly halfLength: number;
  phase: VehiclePhase;
  /** 所在的车道；在路口里时是要开去的那条。 */
  lane: StreetLane;
  /** 车身中心离车道起点多远；在路口里时离走法的起点。 */
  at: number;
  /** 每秒开多远。 */
  speed: number;
  /** 放行的走法；车尾离开路口后清掉。 */
  movement: StreetMovement | null;
  /** 左转车在路口里等的时候还没有确定走。 */
  isCommitted: boolean;
  /** 下一个路口往哪条路走，和再下一条；没有路可走时为 null。 */
  nextRun: StreetRun | null;
  runAfter: StreetRun | null;
  /** 在停车线后面等了多久，其中多久是因为出口放不下。 */
  waitedMs: number;
  blockedMs: number;
  ageMs: number;
  /** 还有多久完全淡出；正常开的车是 null。 */
  vanishMs: number | null;
}

/**
 * 全部路和路口；道路变了就换新的一份，没变的路和路口在新旧两份里是同一个对象。
 *
 * 路口和每条路的细节都在用到时才算：车只在视野里开，用得到的是一小片。
 */
export interface StreetNetwork {
  readonly runs: readonly StreetRun[];
  readonly runsByKey: ReadonlyMap<string, StreetRun>;
  readonly crossings: ReadonlyMap<string, StreetCrossing>;
  /** 和上一份路网比，接着的路变过的路口。 */
  readonly changedCrossingKeys: Iterable<string>;
  /** 已经有车用到过的路口；别的都还是空的。 */
  listUsedCrossings(): Iterable<StreetCrossing>;
  /** 外框碰到 `bounds` 的路，次序和 `runs` 一样。 */
  listRunsIn(bounds: WorldBounds): readonly StreetRun[];
  /** 最新的路网里，从一个点开到相邻一点的是哪条路。 */
  findRunAt(fromNode: number, toNode: number): StreetRun | undefined;
}
