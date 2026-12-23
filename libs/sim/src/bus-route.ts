/**
 * 公交走向：在两车道和四车道的路面格上，按不堵时的通行时间（路段时间加路口延误）找最短路。
 *
 * 逐格找路，得到的走向就是公交车经过的每一格；接法和路网图一致：同格相交、斜路在四格中间交叉、
 * 两个路段端点对齐地挨着，都算相通。相不相通只看格子和方向，同一条路分成几段存都得到一样的走向。
 */

import { MAX_TRANSIT_PATH_TILES } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import { addToGroup } from './grouping';
import { popMin, pushMin } from './int-heap';
import { crossingDiagonal, forEachPathEdge } from './rail-network';
import { getAdjacentDir8Bit } from './road-geometry';
import { ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import type { KeptRoadPiece } from './road-sections';
import {
  ensureRoadGraphFresh,
  i32At,
  i8At,
  isOperationalNormalRoadSlot,
  u32At,
  u8At,
} from './sim-helpers';
import {
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';

/** 公交能走的路面网。 */
export interface BusRoadNetwork {
  /** 每格通向相邻路面格的方向位（位序见 `ROAD_DIR8_DX`）。 */
  readonly dirMask: Uint8Array;
  /** 上面这些方向里属于四车道的。 */
  readonly fourLaneMask: Uint8Array;
  /** 每格所在的连通片，从 1 开始；0 表示没有公交能走的路。 */
  readonly component: Int32Array;
  /** 每格所在的路口编号；0 表示不在路口。 */
  readonly intersectionGrid: Uint32Array;
  /** 按路口编号查不堵时的延误。 */
  readonly delayByIntersection: ReadonlyMap<number, number>;
  readonly twoLaneStepTime: number;
  readonly fourLaneStepTime: number;
}

/** 依次连接各站得到的走向。 */
export interface BusRoute {
  /** 依次经过每一站的格子；环线回到第一站结束。 */
  readonly path: readonly number[];
  /** 走不通的站间，用出发站的序号表示。 */
  readonly brokenLegs: readonly number[];
}

interface SegmentEnd {
  readonly tile: number;
  /** 从路段往外延伸的方向位序号；只有一格的路段朝哪边都能接，记为 -1。 */
  readonly outward: number;
  readonly isFourLane: boolean;
}

interface NetworkDraft {
  readonly dirMask: Uint8Array;
  readonly fourLaneMask: Uint8Array;
  readonly intersectionGrid: Uint32Array;
  readonly roadTiles: Set<number>;
  readonly endsByTile: Map<number, SegmentEnd[]>;
  readonly fourLaneIntersections: Set<number>;
}

const TILE_KEY_SPAN = 0x10000;
const DIR_SOUTH_WEST = 5;
const DIR_SOUTH_EAST = 7;

function createNetworkDraft(intersectionGrid: Uint32Array): NetworkDraft {
  return {
    dirMask: new Uint8Array(SIM_TILE_COUNT),
    fourLaneMask: new Uint8Array(SIM_TILE_COUNT),
    intersectionGrid,
    roadTiles: new Set(),
    endsByTile: new Map(),
    fourLaneIntersections: new Set(),
  };
}

function dirIndexOf(from: number, to: number): number {
  return 31 - Math.clz32(getAdjacentDir8Bit(from, to));
}

function neighborTile(tile: number, dirIndex: number): number | undefined {
  const x = (tile & 255) + i8At(ROAD_DIR8_DX, dirIndex);
  const y = (tile >> 8) + i8At(ROAD_DIR8_DY, dirIndex);
  if (x < 0 || y < 0 || x >= SIM_MAP_SIZE || y >= SIM_MAP_SIZE) return undefined;
  return y * SIM_MAP_SIZE + x;
}

function hasDir(mask: Uint8Array, tile: number, dirIndex: number): boolean {
  return (u8At(mask, tile) & (1 << dirIndex)) !== 0;
}

function forEachLinkedTile(
  dirMask: Uint8Array,
  tile: number,
  visit: (next: number, dirIndex: number) => void,
): void {
  for (let dir = 0; dir < 8; dir++) {
    const next = hasDir(dirMask, tile, dir) ? neighborTile(tile, dir) : undefined;
    if (next !== undefined) visit(next, dir);
  }
}

function linkTiles(draft: NetworkDraft, a: number, b: number, isFourLane: boolean): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const bit = getAdjacentDir8Bit(from, to);
    draft.dirMask[from] = u8At(draft.dirMask, from) | bit;
    if (isFourLane) draft.fourLaneMask[from] = u8At(draft.fourLaneMask, from) | bit;
  }
}

function addSegment(
  draft: NetworkDraft,
  tiles: readonly number[] | Uint16Array,
  isFourLane: boolean,
): void {
  for (const tile of tiles) {
    draft.roadTiles.add(tile);
    const intersectionId = u32At(draft.intersectionGrid, tile);
    if (isFourLane && intersectionId > 0) draft.fourLaneIntersections.add(intersectionId);
  }
  forEachPathEdge(tiles, (from, to) => {
    linkTiles(draft, from, to, isFourLane);
  });
  const addEnd = (tile: number, outward: number): void => {
    addToGroup(draft.endsByTile, tile, { tile, outward, isFourLane });
  };
  const first = tiles[0] ?? 0;
  const second = tiles[1];
  if (second === undefined) {
    addEnd(first, -1);
    return;
  }
  const last = tiles[tiles.length - 1] ?? 0;
  const beforeLast = tiles[tiles.length - 2] ?? 0;
  addEnd(first, dirIndexOf(second, first));
  addEnd(last, dirIndexOf(beforeLast, last));
}

/** 从端点再往前一格，正好也是端点，而且两边方向对齐；绕成一圈的路，两头可以属于同一段。 */
function findAlignedEnds(draft: NetworkDraft, end: SegmentEnd): SegmentEnd[] {
  const next = end.outward < 0 ? undefined : neighborTile(end.tile, end.outward);
  if (next === undefined) return [];
  return (draft.endsByTile.get(next) ?? []).filter(
    ({ outward }) => outward < 0 || outward === 7 - end.outward,
  );
}

function linkAlignedEnds(draft: NetworkDraft): void {
  for (const end of [...draft.endsByTile.values()].flat()) {
    for (const other of findAlignedEnds(draft, end)) {
      linkTiles(draft, end.tile, other.tile, end.isFourLane && other.isFourLane);
    }
  }
}

/** 两条斜路在四格中间交叉时，从上面两格之间换到另一条路。 */
function linkDiagonalCrossings(draft: NetworkDraft): void {
  const crossings = [...draft.roadTiles].filter((tile) => {
    const below = neighborTile(tile, DIR_SOUTH_EAST);
    const other = below === undefined ? undefined : crossingDiagonal(tile, below);
    return (
      other !== undefined &&
      hasDir(draft.dirMask, tile, DIR_SOUTH_EAST) &&
      hasDir(draft.dirMask, other[0], DIR_SOUTH_WEST)
    );
  });
  for (const tile of crossings) linkTiles(draft, tile, tile + 1, false);
}

function labelComponents({ roadTiles, dirMask }: NetworkDraft): Int32Array {
  const component = new Int32Array(SIM_TILE_COUNT);
  let label = 0;
  const stack: number[] = [];
  const mark = (tile: number): void => {
    if (i32At(component, tile) !== 0) return;
    component[tile] = label;
    stack.push(tile);
  };
  for (const start of roadTiles) {
    if (i32At(component, start) !== 0) continue;
    label += 1;
    mark(start);
    for (let tile = stack.pop(); tile !== undefined; tile = stack.pop()) {
      forEachLinkedTile(dirMask, tile, mark);
    }
  }
  return component;
}

/** 路段全部加进来以后，补上跨路段的接法，再标出连通片。 */
function connectDraft(draft: NetworkDraft): Int32Array {
  linkAlignedEnds(draft);
  linkDiagonalCrossings(draft);
  return labelComponents(draft);
}

/** 一组公交能走的路各格所在的连通片，从 1 开始；0 表示没有路。 */
export function labelConnectedRoadTiles(paths: Iterable<readonly number[]>): Int32Array {
  const draft = createNetworkDraft(new Uint32Array(SIM_TILE_COUNT));
  for (const tiles of paths) addSegment(draft, tiles, false);
  return connectDraft(draft);
}

function readIntersectionDelays(
  state: CitySimState,
  fourLaneIntersections: ReadonlySet<number>,
  config: BalanceConfig,
): Map<number, number> {
  const { roundabout, fourLaneSignal, twoLaneSignal } = config.traffic.intersections;
  const { intersections } = state;
  const delays = new Map<number, number>();
  for (let slot = 0; slot < intersections.count; slot++) {
    const id = u32At(intersections.id, slot);
    const signal = fourLaneIntersections.has(id) ? fourLaneSignal : twoLaneSignal;
    const isRoundabout = u8At(intersections.kind, slot) === INTERSECTION_KIND_CODE.ROUNDABOUT;
    delays.set(id, (isRoundabout ? roundabout : signal).baseDelayCentiMin);
  }
  return delays;
}

/**
 * 从当前路网算出公交路面网；`excludedRoadIds` 里的路段当作已经拆掉，
 * `keptPieces` 是这些路段拆开后留下的部分。
 */
export function buildBusRoadNetwork(
  state: CitySimState,
  config: BalanceConfig,
  excludedRoadIds?: ReadonlySet<number>,
  keptPieces: readonly KeptRoadPiece[] = [],
): BusRoadNetwork {
  ensureRoadGraphFresh(state, config);
  const draft = createNetworkDraft(state.intersectionGrid);
  for (let slot = 0; slot < state.roads.count; slot++) {
    if (excludedRoadIds?.has(u32At(state.roads.id, slot))) continue;
    if (!isOperationalNormalRoadSlot(state, slot)) continue;
    const isFourLane = u8At(state.roads.grade, slot) === ROAD_GRADE_CODE.FOUR_LANE;
    addSegment(draft, getRoadSegmentTiles(state, slot), isFourLane);
  }
  for (const { grade, tiles } of keptPieces) {
    if (grade !== 'highway') addSegment(draft, tiles, grade === 'four_lane');
  }
  const component = connectDraft(draft);
  const { twoLane, fourLane } = config.traffic.roadSegments;
  return {
    dirMask: draft.dirMask,
    fourLaneMask: draft.fourLaneMask,
    component,
    intersectionGrid: state.intersectionGrid,
    delayByIntersection: readIntersectionDelays(state, draft.fourLaneIntersections, config),
    twoLaneStepTime: twoLane.baseTravelTimeCentiMinPerTile,
    fourLaneStepTime: fourLane.baseTravelTimeCentiMinPerTile,
  };
}

const NETWORK_CACHE = new WeakMap<RoadGraph, BusRoadNetwork>();

/** 当前路网的公交路面网；路网没有重建时复用上次的结果。 */
export function getBusRoadNetwork(state: CitySimState, config: BalanceConfig): BusRoadNetwork {
  const graph = ensureRoadGraphFresh(state, config);
  const cached = NETWORK_CACHE.get(graph);
  if (cached) return cached;
  const network = buildBusRoadNetwork(state, config);
  NETWORK_CACHE.set(graph, network);
  return network;
}

/** 每次找路用新的轮次号，旧的数值自动作废，不必清空整张表。 */
const SEARCH = {
  round: 0,
  seenRound: new Uint32Array(SIM_TILE_COUNT),
  time: new Int32Array(SIM_TILE_COUNT),
  previous: new Uint16Array(SIM_TILE_COUNT),
};

function beginSearch(): void {
  SEARCH.round += 1;
  if (SEARCH.round > 0xffff_fffe) {
    SEARCH.seenRound.fill(0);
    SEARCH.round = 1;
  }
}

/** 走一步的时间；进入路口时加一次延误，在同一个路口里走动不重复加。 */
function stepTime(network: BusRoadNetwork, from: number, to: number, dirIndex: number): number {
  const intersectionId = u32At(network.intersectionGrid, to);
  const entersIntersection =
    intersectionId !== 0 && intersectionId !== u32At(network.intersectionGrid, from);
  return (
    (hasDir(network.fourLaneMask, from, dirIndex)
      ? network.fourLaneStepTime
      : network.twoLaneStepTime) +
    (entersIntersection ? (network.delayByIntersection.get(intersectionId) ?? 0) : 0)
  );
}

function traceBack(from: number, to: number): number[] {
  const path = [to];
  for (let tile = to; tile !== from;) {
    tile = SEARCH.previous[tile] ?? from;
    path.push(tile);
  }
  return path.reverse();
}

/** 两站之间最快的走法，含首尾两格；走不通时返回 undefined。 */
function findFastestLeg(network: BusRoadNetwork, from: number, to: number): number[] | undefined {
  const component = i32At(network.component, from);
  if (component === 0 || component !== i32At(network.component, to)) return undefined;
  const minStep = Math.min(network.twoLaneStepTime, network.fourLaneStepTime);
  const remaining = (tile: number): number =>
    minStep * Math.max(Math.abs((tile & 255) - (to & 255)), Math.abs((tile >> 8) - (to >> 8)));

  beginSearch();
  const heap: number[] = [];
  const visit = (tile: number, time: number, previous: number): void => {
    const seen = SEARCH.seenRound[tile] === SEARCH.round;
    if (seen && i32At(SEARCH.time, tile) <= time) return;
    SEARCH.seenRound[tile] = SEARCH.round;
    SEARCH.time[tile] = time;
    SEARCH.previous[tile] = previous;
    pushMin(heap, (time + remaining(tile)) * TILE_KEY_SPAN + tile);
  };
  visit(from, 0, from);
  for (let key = popMin(heap); key !== undefined; key = popMin(heap)) {
    const tile = key % TILE_KEY_SPAN;
    if (tile === to) return traceBack(from, to);
    const time = i32At(SEARCH.time, tile);
    if (floorDiv(key, TILE_KEY_SPAN) > time + remaining(tile)) continue;
    forEachLinkedTile(network.dirMask, tile, (next, dirIndex) => {
      visit(next, time + stepTime(network, tile, next, dirIndex), tile);
    });
  }
  return undefined;
}

/** 按站的顺序连出整条走向；环线最后回到第一站。 */
export function planBusRoute(
  network: BusRoadNetwork,
  stops: readonly number[],
  loop: boolean,
): BusRoute {
  const targets = loop ? [...stops, ...stops.slice(0, 1)] : stops;
  const path = [...targets.slice(0, 1)];
  const brokenLegs: number[] = [];
  let legIndex = 0;
  forEachPathEdge(targets, (from, to) => {
    const leg = findFastestLeg(network, from, to);
    if (leg) path.push(...leg.slice(1));
    else brokenLegs.push(legIndex);
    legIndex += 1;
  });
  return { path, brokenLegs };
}

/** 走向每一段都通，而且长度在单条线路的上限之内。 */
export function isUsableBusRoute(route: BusRoute): boolean {
  return (
    route.brokenLegs.length === 0 &&
    route.path.length > 1 &&
    route.path.length <= MAX_TRANSIT_PATH_TILES
  );
}
