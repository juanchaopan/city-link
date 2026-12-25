/** 把地面普通路变成“点和腿”的图：每格一个点，通往相邻格的每个方向一条腿，路口按城里的合并结果归组。 */

import type { IntersectionKind } from '@city-link/sim';
import type {
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
} from '../game/city-sim-bridge';
import { MAP_SIZE } from './map-camera';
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
  /** 城里这个路口的编号；路还没修好、城里没有登记时为 null。 */
  readonly id: number | null;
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
  readonly intersections: readonly Pick<
    ReadonlyIntersectionRenderItem,
    'id' | 'tileIndex' | 'tiles' | 'kind'
  >[];
  readonly levelOf: (tile: number) => RoadSurfaceLevel;
}

interface DraftNode extends Omit<RoadNode, 'legs' | 'junction'> {
  readonly legs: RoadLeg[];
  junction: RoadJunction | null;
}

type RoadKinds = Map<number, RoadKind>;

const DIRECTION_COUNT = 8;
const HALF_TURN = DIRECTION_COUNT / 2;
const DIAGONAL = Math.SQRT1_2;
const EAST: PlaneVector = { x: 1, y: 0 };
const UNITS: readonly PlaneVector[] = [
  EAST,
  { x: DIAGONAL, y: DIAGONAL },
  { x: 0, y: 1 },
  { x: -DIAGONAL, y: DIAGONAL },
  { x: -1, y: 0 },
  { x: -DIAGONAL, y: -DIAGONAL },
  { x: 0, y: -1 },
  { x: DIAGONAL, y: -DIAGONAL },
];
/** 每段路只记在编号小的那一格上，方向只有东、东南、南、西南四种；这是走一格编号加多少。 */
const FORWARD_STEPS: readonly number[] = [1, MAP_SIZE + 1, MAP_SIZE, MAP_SIZE - 1];
const SOUTH_EAST = 1;
const SOUTH_WEST = 3;
/** 格角上的点的编号从这里开始，和格子的编号错开。 */
const CORNER_KEY_BASE = MAP_SIZE * MAP_SIZE;
/** 这么多条腿才是路口。 */
const JUNCTION_MIN_LEGS = 3;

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

const edgeKey = (tile: number, direction: number): number => tile * DIRECTION_COUNT + direction;

function widen(kinds: RoadKinds, key: number, kind: RoadKind): void {
  if (kinds.get(key) !== 'four_lane') kinds.set(key, kind);
}

function addEdge(edges: RoadKinds, a: number, b: number, kind: RoadKind): void {
  const direction = FORWARD_STEPS.indexOf(Math.abs(b - a));
  if (direction >= 0) widen(edges, edgeKey(Math.min(a, b), direction), kind);
}

function collectRoadKinds({ roads, endpointLinks }: RoadNetworkInput): {
  readonly tiles: RoadKinds;
  readonly edges: RoadKinds;
} {
  const tiles: RoadKinds = new Map();
  const edges: RoadKinds = new Map();
  const normalRoads = roads.filter(isNormalRoad);
  for (const { grade, tiles: path } of normalRoads) {
    path.forEach((tile, i) => {
      widen(tiles, tile, grade);
      const next = path[i + 1];
      if (next !== undefined) addEdge(edges, tile, next, grade);
    });
  }
  for (const { id, tiles: path } of normalRoads) {
    for (const { endpointIdx, neighborTile } of endpointLinks.get(id) ?? []) {
      const tile = path[endpointIdx] ?? neighborTile;
      const isWide = [tile, neighborTile].some((t) => tiles.get(t) === 'four_lane');
      addEdge(edges, tile, neighborTile, isWide ? 'four_lane' : 'two_lane');
    }
  }
  return { tiles, edges };
}

function createTileNode(tile: number, kind: RoadKind, level: RoadSurfaceLevel): DraftNode {
  const x = tile % MAP_SIZE;
  const y = (tile - x) / MAP_SIZE;
  return { key: tile, tile, kind, x, y, ...level, legs: [], junction: null };
}

/** 两格之间的斜路在格角上被另一条斜路穿过时，返回格角左上方的格。 */
function findCrossedCorner(edges: RoadKinds, tile: number, direction: number): number | null {
  if (direction === SOUTH_EAST && edges.has(edgeKey(tile + 1, SOUTH_WEST))) return tile;
  if (direction === SOUTH_WEST && edges.has(edgeKey(tile - 1, SOUTH_EAST))) return tile - 1;
  return null;
}

function ensureCornerNode(
  nodes: Map<number, DraftNode>,
  corner: number,
  a: DraftNode,
  b: DraftNode,
): DraftNode {
  const key = cornerNodeKey(corner);
  const existing = nodes.get(key);
  if (existing) return existing;
  const created: DraftNode = {
    ...createTileNode(corner, a.kind, { z: (a.z + b.z) / 2, isBridge: false }),
    key,
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  };
  nodes.set(key, created);
  return created;
}

function connect(a: DraftNode, b: DraftNode, direction: number, kind: RoadKind): void {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const back = direction + HALF_TURN;
  a.legs.push({ from: a, to: b, direction, unit: UNITS[direction] ?? EAST, length, kind });
  b.legs.push({ from: b, to: a, direction: back, unit: UNITS[back] ?? EAST, length, kind });
}

function createNodes(input: RoadNetworkInput): Map<number, DraftNode> {
  const { tiles, edges } = collectRoadKinds(input);
  const nodes = new Map<number, DraftNode>();
  for (const [tile, kind] of tiles) {
    nodes.set(tile, createTileNode(tile, kind, input.levelOf(tile)));
  }
  for (const [key, kind] of edges) {
    const direction = key % DIRECTION_COUNT;
    const tile = (key - direction) / DIRECTION_COUNT;
    const a = nodes.get(tile);
    const b = nodes.get(tile + (FORWARD_STEPS[direction] ?? 0));
    if (!a || !b) continue;
    const corner = findCrossedCorner(edges, tile, direction);
    if (corner === null) {
      connect(a, b, direction, kind);
      continue;
    }
    const middle = ensureCornerNode(nodes, corner, a, b);
    connect(a, middle, direction, kind);
    connect(middle, b, direction, kind);
  }
  for (const { legs } of nodes.values()) legs.sort((a, b) => a.direction - b.direction);
  return nodes;
}

/** 城里登记的路口格对应的点：接了 3 条以上路的格，和两格之间的格角。 */
function findJunctionNodes(
  nodes: ReadonlyMap<number, DraftNode>,
  tiles: readonly number[],
): DraftNode[] {
  return tiles
    .flatMap((tile) => [
      nodes.get(tile),
      tiles.includes(tile + 1) ? nodes.get(cornerNodeKey(tile)) : undefined,
    ])
    .filter((node) => node !== undefined)
    .filter(({ legs }) => legs.length >= JUNCTION_MIN_LEGS);
}

function assignJunctions(
  nodes: ReadonlyMap<number, DraftNode>,
  intersections: RoadNetworkInput['intersections'],
): RoadJunction[] {
  const junctions: RoadJunction[] = [];
  const add = (junction: Omit<RoadJunction, 'nodes'>, members: readonly DraftNode[]): void => {
    if (members.length === 0) return;
    const created: RoadJunction = { ...junction, nodes: members };
    for (const node of members) node.junction = created;
    junctions.push(created);
  };
  for (const { id, tileIndex, tiles, kind } of intersections) {
    add({ id, tileIndex, kind }, findJunctionNodes(nodes, tiles));
  }
  for (const node of nodes.values()) {
    if (node.junction === null && node.legs.length >= JUNCTION_MIN_LEGS) {
      add({ id: null, tileIndex: node.tile, kind: 'signal' }, [node]);
    }
  }
  return junctions;
}

/** 从路口的一个点出去，直接或隔一格就碰到同一个路口的另一个点，这一段是连接段。 */
function collectInnerLegs(junctions: readonly RoadJunction[]): Set<RoadLeg> {
  const inner = new Set<RoadLeg>();
  for (const junction of junctions) {
    if (junction.nodes.length < 2) continue;
    for (const leg of junction.nodes.flatMap(({ legs }) => legs)) {
      const onward = findOnward(leg);
      const passed = onward ? [leg, onward] : [leg];
      if (passed[passed.length - 1]?.to.junction !== junction) continue;
      for (const part of passed) inner.add(part).add(reverseOf(part));
    }
  }
  return inner;
}

export function buildRoadNetwork(input: RoadNetworkInput): RoadNetwork {
  const nodes = createNodes(input);
  const junctions = assignJunctions(nodes, input.intersections);
  return { nodes, junctions, innerLegs: collectInnerLegs(junctions) };
}
