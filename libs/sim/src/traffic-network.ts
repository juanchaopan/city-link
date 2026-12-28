/**
 * 交通分配用的路网：把路网图的每条边整理成按键排序的“路段”，再记下每个路面格在哪一段、第几格。
 *
 * 路网图只有两端节点不同的边；绕成一圈只碰到一个路口的路、只有一格的路没有边，但路边一样有门口，
 * 所以这里按格子重新走一遍，给它们也各建一段。路段按键排序，编号和修路的先后、路段编号都无关。
 */

import type { BalanceConfig, IntersectionSpec, RoadSegmentSpec } from './config/types';
import { ensureRoadGraphFresh, i32At, u16At, u32At, u8At } from './sim-helpers';
import {
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  OBJECT_STATUS_CODE,
  ROAD_EDGE_GRADE_RAMP,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  ROAD_NODE_KIND,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';
import { TRAFFIC_ZONES_PER_SIDE } from './traffic-state';
import type { LinkKeys } from './traffic-state';

/** 交通分配用的路网；同一张路网图只建一次，建好以后只读。 */
export interface TrafficNetwork {
  readonly graph: RoadGraph;
  readonly keys: LinkKeys;
  readonly linkCount: number;
  /** 路段 `head` 一头和 `tail` 一头的节点。 */
  readonly linkFrom: Int32Array;
  readonly linkTo: Int32Array;
  /** 走完整段要过的格数。 */
  readonly linkLength: Uint16Array;
  /** 不堵时每格的通行时间（0.01 游戏分）。 */
  readonly linkStepTime: Uint16Array;
  /** 两个方向合计的日容量（PCU）。 */
  readonly linkCapacity: Uint32Array;
  /** 路段 `i` 的格子是 `tilePool` 里从 `tileStart[i]` 到 `tileStart[i + 1]` 的一截，从 `head` 到 `tail`。 */
  readonly tileStart: Uint32Array;
  readonly tilePool: Uint16Array;
  /** 每个地面普通路面格所在的路段编号加一，0 表示没有路。 */
  readonly tileLink: Uint32Array;
  /** 这一格离路段 `head` 一头几格。 */
  readonly tilePosition: Uint16Array;
  /** 每个地面或高架高速公路格所在的高速路段编号加一，0 表示该格无高速。 */
  readonly highwayTileLink: Uint32Array;
  /** 这一高速格离对应高速路段 `head` 一头几格。 */
  readonly highwayTilePosition: Uint16Array;
  /** 路口不堵时的延误（0.01 游戏分），端点为 0。 */
  readonly nodeDelay: Uint16Array;
  /** 路口的日容量（PCU），端点为 0。 */
  readonly nodeCapacity: Uint32Array;
  /** 节点 `n` 出发的弧是下标 `arcOffset[n]` 到 `arcOffset[n + 1]`。 */
  readonly arcOffset: Uint32Array;
  /** 弧所在的路段编号 × 2，从 `tail` 开往 `head` 时再加一。 */
  readonly arcCode: Uint32Array;
  readonly arcTarget: Uint32Array;
}

interface LinkDraft {
  readonly layer: number;
  readonly head: number;
  readonly tail: number;
  readonly from: number;
  readonly to: number;
  readonly grade: number;
  readonly tiles: readonly number[];
}

/** 收集路段；同一段路只留先来的一条。 */
type LinkCollector = Map<number, LinkDraft>;

const LAYER_KEY_SPAN = 0x1_0000_0000;
const ZONE_SIDE_SHIFT = 5;

/** 节点查找表：下标是 `层 × 65536 + 格`，值是节点编号加一；每次用完归零。 */
const NODE_BY_LAYER_TILE = new Uint32Array(ROAD_LAYER_KIND.FACILITY_BRIDGE * SIM_TILE_COUNT);

/** 一格所在的交通大区。 */
export function trafficZoneOfTile(tile: number): number {
  return (
    (tile >> (8 + ZONE_SIDE_SHIFT)) * TRAFFIC_ZONES_PER_SIDE + ((tile & 255) >> ZONE_SIDE_SHIFT)
  );
}

/** 从端点格和往里一格合成键。 */
export function linkStub(endTile: number, innerTile: number): number {
  return endTile * 0x1_0000 + innerTile;
}

function addLink(
  links: LinkCollector,
  link: Pick<LinkDraft, 'layer' | 'from' | 'to' | 'grade' | 'tiles'>,
): void {
  const { layer, from, to, tiles } = link;
  const first = tiles[0] ?? 0;
  const last = tiles[tiles.length - 1] ?? first;
  const start = linkStub(first, tiles[1] ?? first);
  const end = linkStub(last, tiles[tiles.length - 2] ?? last);
  const key = layer * LAYER_KEY_SPAN + Math.min(start, end);
  if (links.has(key)) return;
  links.set(
    key,
    start <= end
      ? { ...link, head: start, tail: end }
      : { ...link, head: end, tail: start, from: to, to: from, tiles: [...tiles].reverse() },
  );
}

/** 一格上的节点；几格合成一个路口时都指向同一个节点。 */
function nodeAtTile(state: CitySimState, layer: number, tile: number): number {
  const intersectionId =
    layer === ROAD_LAYER_KIND.GROUND_NORMAL ? u32At(state.intersectionGrid, tile) : 0;
  const nodeTile =
    intersectionId > 0 ? u16At(state.intersections.tileIndex, intersectionId - 1) : tile;
  return u32At(NODE_BY_LAYER_TILE, layer * SIM_TILE_COUNT + nodeTile) - 1;
}

function roadLayer(grade: number, elevated: number): number {
  if (grade !== ROAD_GRADE_CODE.HIGHWAY) return ROAD_LAYER_KIND.GROUND_NORMAL;
  return elevated === 0 ? ROAD_LAYER_KIND.GROUND_HIGHWAY : ROAD_LAYER_KIND.ELEVATED_HIGHWAY;
}

/** 沿一条路把相邻两个节点之间的格子各收成一段；同一个路口里挨着的几格不成段。 */
function collectRoadLinks(
  state: CitySimState,
  links: LinkCollector,
  tiles: Uint16Array,
  meta: { readonly layer: number; readonly grade: number },
): void {
  const first = u16At(tiles, 0);
  let from = nodeAtTile(state, meta.layer, first);
  let start = 0;
  let added = false;
  for (let i = 1; i < tiles.length; i++) {
    const node = nodeAtTile(state, meta.layer, u16At(tiles, i));
    if (node < 0) continue;
    if (node !== from || i - start > 1) {
      addLink(links, { ...meta, from, to: node, tiles: Array.from(tiles.subarray(start, i + 1)) });
      added = true;
    }
    from = node;
    start = i;
  }
  if (!added) addLink(links, { ...meta, from, to: from, tiles: [first] });
}

/** 收集对齐挨着的端点之间、匝道和立交到各条路之间的连接。 */
function collectConnectorLinks(graph: RoadGraph, links: LinkCollector): void {
  for (let edge = 0; edge < graph.edgeCount; edge++) {
    if (u32At(graph.edgeSegmentId, edge) !== 0) continue;
    const from = u32At(graph.edgeFrom, edge);
    const to = u32At(graph.edgeTo, edge);
    const toLayer = u8At(graph.nodeLayer, to);
    const isBridge = u8At(graph.nodeLayer, from) === ROAD_LAYER_KIND.FACILITY_BRIDGE;
    addLink(links, {
      // 同一座立交可以在同一格上接到上下两层，按接到的层分开
      layer: isBridge ? ROAD_LAYER_KIND.FACILITY_BRIDGE + toLayer : toLayer,
      from,
      to,
      grade: u8At(graph.edgeGrade, edge),
      tiles: [u16At(graph.nodeTile, from), u16At(graph.nodeTile, to)],
    });
  }
}

function collectLinks(state: CitySimState, graph: RoadGraph): LinkDraft[] {
  const nodeKeys: number[] = [];
  for (let node = 0; node < graph.nodeCount; node++) {
    const layer = u8At(graph.nodeLayer, node);
    if (layer === ROAD_LAYER_KIND.FACILITY_BRIDGE) continue;
    const key = layer * SIM_TILE_COUNT + u16At(graph.nodeTile, node);
    NODE_BY_LAYER_TILE[key] = node + 1;
    nodeKeys.push(key);
  }
  const links: LinkCollector = new Map();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if (u8At(roads.status, slot) === OBJECT_STATUS_CODE.CONSTRUCTING) continue;
    const grade = u8At(roads.grade, slot);
    const layer = roadLayer(grade, u8At(roads.elevated, slot));
    collectRoadLinks(state, links, getRoadSegmentTiles(state, slot), { layer, grade });
  }
  collectConnectorLinks(graph, links);
  for (const key of nodeKeys) NODE_BY_LAYER_TILE[key] = 0;
  return [...links.values()].sort(
    (a, b) => a.layer - b.layer || a.head - b.head || a.tail - b.tail,
  );
}

function segmentSpec(grade: number, config: BalanceConfig): RoadSegmentSpec {
  const { twoLane, fourLane, highway, ramp } = config.traffic.roadSegments;
  if (grade === ROAD_EDGE_GRADE_RAMP) return ramp;
  if (grade === ROAD_GRADE_CODE.HIGHWAY) return highway;
  return grade === ROAD_GRADE_CODE.FOUR_LANE ? fourLane : twoLane;
}

function intersectionSpec(
  state: CitySimState,
  graph: RoadGraph,
  node: number,
  meta: { readonly isFourLane: boolean; readonly config: BalanceConfig },
): IntersectionSpec | undefined {
  const specs = meta.config.traffic.intersections;
  const kind = u8At(graph.nodeKind, node);
  if (kind === ROAD_NODE_KIND.RAMP_JUNCTION) return specs.rampJunction;
  if (kind === ROAD_NODE_KIND.INTERCHANGE) return specs.interchange;
  if (kind !== ROAD_NODE_KIND.INTERSECTION) return undefined;
  const slot = u32At(state.intersectionGrid, u16At(graph.nodeTile, node)) - 1;
  if (u8At(state.intersections.kind, slot) === INTERSECTION_KIND_CODE.ROUNDABOUT) {
    return specs.roundabout;
  }
  return meta.isFourLane ? specs.fourLaneSignal : specs.twoLaneSignal;
}

function buildNodeColumns(
  state: CitySimState,
  graph: RoadGraph,
  links: readonly LinkDraft[],
  config: BalanceConfig,
): Pick<TrafficNetwork, 'nodeDelay' | 'nodeCapacity'> {
  const fourLaneNodes = new Uint8Array(graph.nodeCount);
  for (const { grade, from, to } of links) {
    if (grade !== ROAD_GRADE_CODE.FOUR_LANE) continue;
    fourLaneNodes[from] = 1;
    fourLaneNodes[to] = 1;
  }
  const nodeDelay = new Uint16Array(graph.nodeCount);
  const nodeCapacity = new Uint32Array(graph.nodeCount);
  for (let node = 0; node < graph.nodeCount; node++) {
    const isFourLane = u8At(fourLaneNodes, node) !== 0;
    const spec = intersectionSpec(state, graph, node, { isFourLane, config });
    nodeDelay[node] = spec?.baseDelayCentiMin ?? 0;
    nodeCapacity[node] = spec?.baseCapacityPcu ?? 0;
  }
  return { nodeDelay, nodeCapacity };
}

/** 从节点查出发的弧；两头是同一个节点的路段对找路没有用，不算在内。 */
function buildArcs(
  nodeCount: number,
  links: readonly LinkDraft[],
): Pick<TrafficNetwork, 'arcOffset' | 'arcCode' | 'arcTarget'> {
  const arcOffset = new Uint32Array(nodeCount + 1);
  for (const { from, to } of links) {
    if (from === to) continue;
    arcOffset[from + 1] = u32At(arcOffset, from + 1) + 1;
    arcOffset[to + 1] = u32At(arcOffset, to + 1) + 1;
  }
  for (let node = 0; node < nodeCount; node++) {
    arcOffset[node + 1] = u32At(arcOffset, node + 1) + u32At(arcOffset, node);
  }
  const arcCount = u32At(arcOffset, nodeCount);
  const arcCode = new Uint32Array(arcCount);
  const arcTarget = new Uint32Array(arcCount);
  const cursor = arcOffset.slice();
  const addArc = (source: number, target: number, code: number): void => {
    const arc = u32At(cursor, source);
    cursor[source] = arc + 1;
    arcCode[arc] = code;
    arcTarget[arc] = target;
  };
  links.forEach(({ from, to }, link) => {
    if (from === to) return;
    addArc(from, to, link * 2);
    addArc(to, from, link * 2 + 1);
  });
  return { arcOffset, arcCode, arcTarget };
}

/** 路口里没有被任何一段经过的格子，算在这个路口编号最小的一段路的端点上。 */
function assignLeftoverTiles(
  state: CitySimState,
  links: readonly LinkDraft[],
  lookup: Pick<TrafficNetwork, 'tileLink' | 'tilePosition'>,
): void {
  const { tileLink, tilePosition } = lookup;
  const firstEnd = new Map<number, { readonly link: number; readonly position: number }>();
  links.forEach(({ layer, tiles }, link) => {
    if (layer !== ROAD_LAYER_KIND.GROUND_NORMAL) return;
    for (const position of [0, tiles.length - 1]) {
      const intersectionId = u32At(state.intersectionGrid, tiles[position] ?? 0);
      if (!firstEnd.has(intersectionId)) firstEnd.set(intersectionId, { link, position });
    }
  });
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    const intersectionId = u32At(state.intersectionGrid, tile);
    if (intersectionId === 0 || u32At(tileLink, tile) !== 0) continue;
    const end = firstEnd.get(intersectionId);
    if (!end) continue;
    tileLink[tile] = end.link + 1;
    tilePosition[tile] = end.position;
  }
}

/** 路口的一格属于好几段时，取等级高的，再取编号小的。 */
function buildTileLookup(
  state: CitySimState,
  links: readonly LinkDraft[],
): Pick<TrafficNetwork, 'tileLink' | 'tilePosition'> {
  const lookup = {
    tileLink: new Uint32Array(SIM_TILE_COUNT),
    tilePosition: new Uint16Array(SIM_TILE_COUNT),
  };
  links.forEach(({ layer, grade, tiles }, link) => {
    if (layer !== ROAD_LAYER_KIND.GROUND_NORMAL) return;
    tiles.forEach((tile, position) => {
      const existing = links[u32At(lookup.tileLink, tile) - 1];
      if (existing && existing.grade >= grade) return;
      lookup.tileLink[tile] = link + 1;
      lookup.tilePosition[tile] = position;
    });
  });
  assignLeftoverTiles(state, links, lookup);
  return lookup;
}

/** 为地面和高架高速格建路段索引，供高速边界接口作为外部出行起止点接入寻路。 */
function buildHighwayTileLookup(
  links: readonly LinkDraft[],
): Pick<TrafficNetwork, 'highwayTileLink' | 'highwayTilePosition'> {
  const highwayTileLink = new Uint32Array(SIM_TILE_COUNT);
  const highwayTilePosition = new Uint16Array(SIM_TILE_COUNT);
  const recordLayer = (onlyHighwayGrade: boolean): void => {
    links.forEach(({ layer, grade, tiles }, link) => {
      if (layer !== ROAD_LAYER_KIND.GROUND_HIGHWAY && layer !== ROAD_LAYER_KIND.ELEVATED_HIGHWAY) {
        return;
      }
      if (onlyHighwayGrade && grade !== ROAD_GRADE_CODE.HIGHWAY) return;
      tiles.forEach((tile, position) => {
        if (u32At(highwayTileLink, tile) !== 0) return;
        highwayTileLink[tile] = link + 1;
        highwayTilePosition[tile] = position;
      });
    });
  };
  recordLayer(true);
  recordLayer(false);
  return { highwayTileLink, highwayTilePosition };
}

function buildTilePool(
  links: readonly LinkDraft[],
): Pick<TrafficNetwork, 'tileStart' | 'tilePool'> {
  const tileStart = new Uint32Array(links.length + 1);
  links.forEach(({ tiles }, link) => {
    tileStart[link + 1] = u32At(tileStart, link) + tiles.length;
  });
  const tilePool = new Uint16Array(u32At(tileStart, links.length));
  links.forEach(({ tiles }, link) => {
    tilePool.set(tiles, u32At(tileStart, link));
  });
  return { tileStart, tilePool };
}

function buildTrafficNetwork(
  state: CitySimState,
  graph: RoadGraph,
  config: BalanceConfig,
): TrafficNetwork {
  const links = collectLinks(state, graph);
  const specs = links.map(({ grade }) => segmentSpec(grade, config));
  return {
    graph,
    keys: {
      layer: Uint8Array.from(links, ({ layer }) => layer),
      head: Uint32Array.from(links, ({ head }) => head),
      tail: Uint32Array.from(links, ({ tail }) => tail),
    },
    linkCount: links.length,
    linkFrom: Int32Array.from(links, ({ from }) => from),
    linkTo: Int32Array.from(links, ({ to }) => to),
    linkLength: Uint16Array.from(links, ({ tiles }) => tiles.length - 1),
    linkStepTime: Uint16Array.from(specs, (spec) => spec.baseTravelTimeCentiMinPerTile),
    linkCapacity: Uint32Array.from(specs, (spec) => spec.lanes * spec.laneDailyCapacityPcu),
    ...buildTilePool(links),
    ...buildTileLookup(state, links),
    ...buildHighwayTileLookup(links),
    ...buildNodeColumns(state, graph, links, config),
    ...buildArcs(graph.nodeCount, links),
  };
}

const NETWORK_CACHE = new WeakMap<RoadGraph, TrafficNetwork>();

/** 当前路网的交通分配路网；路网没有重建时复用上次的结果。 */
export function getTrafficNetwork(state: CitySimState, config: BalanceConfig): TrafficNetwork {
  const graph = ensureRoadGraphFresh(state, config);
  const cached = NETWORK_CACHE.get(graph);
  if (cached) return cached;
  const network = buildTrafficNetwork(state, graph, config);
  NETWORK_CACHE.set(graph, network);
  return network;
}

/** 一个路面格所在的连通片；不是地面普通道路时返回 -1。 */
export function getTileComponent(network: TrafficNetwork, tile: number): number {
  const link = u32At(network.tileLink, tile) - 1;
  return link < 0 ? -1 : i32At(network.graph.nodeComponent, i32At(network.linkFrom, link));
}

/** 查一个格所在路段与格位；普通地面路优先，未命中且允许高速时回退到地面/高架高速路段。 */
export function findTileLinkPosition(
  network: TrafficNetwork,
  tile: number,
  allowHighway = false,
): { readonly link: number; readonly position: number } | undefined {
  if (tile < 0 || tile >= SIM_TILE_COUNT) return undefined;
  const normalLink = u32At(network.tileLink, tile) - 1;
  if (normalLink >= 0) {
    return { link: normalLink, position: u16At(network.tilePosition, tile) };
  }
  if (!allowHighway) return undefined;
  const hwLink = u32At(network.highwayTileLink, tile) - 1;
  return hwLink < 0
    ? undefined
    : { link: hwLink, position: u16At(network.highwayTilePosition, tile) };
}

/** 一段路从 `head` 到 `tail` 的全部格子。 */
export function getLinkTiles(network: TrafficNetwork, link: number): Uint16Array {
  return network.tilePool.subarray(
    u32At(network.tileStart, link),
    u32At(network.tileStart, link + 1),
  );
}
