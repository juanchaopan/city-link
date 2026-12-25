/** 地面普通路的“点和腿”：每格一个点，通往相邻格的每个方向一条腿，路口按城里的合并结果归组。 */

import type { IntersectionKind } from '@city-link/sim';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { CHUNK_TILES, CHUNKS_PER_AXIS, MAP_SIZE } from './map-camera';
import type { PlaneVector, SurfacePoint } from './plane-geometry';
import type { RoadEndpointLink } from './road-endpoint-links';
import type { RoadKind } from './road-spec';

/** 从一个点出去、到相邻一点为止的路。 */
export interface RoadLeg {
  readonly from: RoadNode;
  readonly to: RoadNode;
  /** 八个方向的编号，从东开始顺时针。 */
  readonly direction: number;
  readonly unit: PlaneVector;
  readonly length: number;
  readonly kind: RoadKind;
}

/** 路上的一格；两条斜路在格角交叉时，格角上另有一个点。 */
export interface RoadNode extends SurfacePoint {
  readonly key: number;
  /** 所在的格；格角上的点记在它左上方那一格。 */
  readonly tile: number;
  /** 这一格上最宽的路。 */
  readonly kind: RoadKind;
  readonly isBridge: boolean;
  /** 按方向编号升序。 */
  readonly legs: readonly RoadLeg[];
  readonly junction: RoadJunction | null;
}

/** 一个路口；合并的大路口有好几个点。 */
export interface RoadJunction {
  readonly tileIndex: number;
  readonly kind: IntersectionKind;
  readonly nodes: readonly RoadNode[];
}

export interface RoadNetwork {
  readonly nodes: ReadonlyMap<number, RoadNode>;
  readonly junctions: readonly RoadJunction[];
  /** 合并路口中间的连接段，两头的腿都在里面。 */
  readonly innerLegs: ReadonlySet<RoadLeg>;
}

/** 一格路面的高度，和是不是桥。 */
export interface RoadSurfaceLevel {
  readonly z: number;
  readonly isBridge: boolean;
}

export interface RoadNetworkInput {
  readonly roads: readonly Pick<ReadonlyRoadRenderItem, 'id' | 'grade' | 'elevated' | 'tiles'>[];
  readonly endpointLinks: ReadonlyMap<number, readonly RoadEndpointLink[]>;
  /** 还没修好的路口城里没有登记，不在这里面。 */
  readonly intersections: readonly Pick<
    ReadonlyIntersectionRenderItem,
    'tileIndex' | 'tiles' | 'kind'
  >[];
  readonly levelOf: (tile: number) => RoadSurfaceLevel;
}

const DIRECTION_COUNT = 8;
const HALF_TURN = DIRECTION_COUNT / 2;
/** 格角上的点的编号从这里开始，和格子的编号错开。 */
const CORNER_KEY_BASE = MAP_SIZE * MAP_SIZE;

/** 地面上的两车道和四车道；高速和高架不在这张图里。 */
export function isNormalRoad<T extends Pick<ReadonlyRoadRenderItem, 'grade' | 'elevated'>>(
  road: T,
): road is T & { readonly grade: RoadKind } {
  return road.grade !== 'highway' && !road.elevated;
}

/** 从一条腿顺时针转到另一条腿要转几个 45°，同一条腿是整圈。 */
export function turnStepsBetween(from: RoadLeg, to: RoadLeg): number {
  return (to.direction - from.direction + DIRECTION_COUNT) % DIRECTION_COUNT || DIRECTION_COUNT;
}

/** 从 `leg` 的起点看，正对面的那条腿。 */
export function findStraightOn({ from, direction }: RoadLeg): RoadLeg | undefined {
  const facing = (direction + HALF_TURN) % DIRECTION_COUNT;
  return from.legs.find((leg) => leg.direction === facing);
}

/** 同一段路从另一头看的那条腿。 */
export function reverseOf(leg: RoadLeg): RoadLeg {
  const back = (leg.direction + HALF_TURN) % DIRECTION_COUNT;
  return leg.to.legs.find(({ direction }) => direction === back) ?? leg;
}

/** 从一条腿走到弯道或直路的一格后，接着往前的那条腿；到了路口或断头时没有。 */
export function findOnward(leg: RoadLeg): RoadLeg | undefined {
  const { legs, junction } = leg.to;
  if (junction || legs.length !== 2) return undefined;
  const back = reverseOf(leg);
  return legs.find((other) => other !== back);
}

/** 沿腿走 `distance` 处的路面高度。 */
export function levelAlong({ from, to, length }: RoadLeg, distance: number): number {
  return from.z + (to.z - from.z) * Math.min(1, Math.max(0, distance / length));
}

export function isRoundabout({ junction }: RoadNode): boolean {
  return junction?.kind === 'roundabout';
}

/** 格角上的点的编号，`tile` 是格角左上方的格。 */
export function cornerNodeKey(tile: number): number {
  return CORNER_KEY_BASE + tile;
}

/** 一个分块里可能有的全部点的编号，升序。 */
export function listNodeKeysOfChunk(chunkIdx: number): number[] {
  const firstX = (chunkIdx % CHUNKS_PER_AXIS) * CHUNK_TILES;
  const firstY = Math.floor(chunkIdx / CHUNKS_PER_AXIS) * CHUNK_TILES;
  const tiles = Array.from(
    { length: CHUNK_TILES * CHUNK_TILES },
    (_, i) => (firstY + Math.floor(i / CHUNK_TILES)) * MAP_SIZE + firstX + (i % CHUNK_TILES),
  );
  return [...tiles, ...tiles.map(cornerNodeKey)];
}
