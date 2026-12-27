/**
 * 穿城最短路基础代价（服务端基于已核路网/铁路网）与穿城拥堵系数（客户端基于交通分配结果）。
 *
 * 严格隔离公路网与铁路网（铁路进、公路出永不连通），全整数确定性计算，客户端与服务端共用。
 */

import type {
  BorderPortKind,
  EdgeDirection,
  ThroughRouteCongestionItem,
} from '@city-link/protocol';
import { evaluateBorderPortMatch } from './border-connectivity';
import type {
  BorderBuildingInput,
  BorderFacilityInput,
  BorderRailSegmentInput,
  BorderRoadSegmentInput,
} from './border-connectivity';
import { getBorderTileIndex } from './border-rules';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv } from './fixed-math';
import { popMin, pushMin } from './int-heap';
import { crossingDiagonal, forEachPathEdge, tileEdgeKey } from './rail-network';
import { ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import { i32At, u16At, u32At, u8At } from './sim-helpers';
import { ROAD_LAYER_KIND, SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';
import { prepareTrafficCosts } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { getTrafficNetwork } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';
import { NOT_REACHED, TrafficSearch } from './traffic-search';
import { createZeroLoads } from './traffic-state';
import type { TrafficSteps } from './traffic-steps';

const HIGHWAY_TILE_COST = 100;
const RAMP_HALF_COST = 65;
const INTERCHANGE_HALF_COST = 50;
const FOUR_LANE_TILE_COST = 180;
const TWO_LANE_TILE_COST = 240;
const BASE_COST_REF_RAW = 25_600;
const BASE_COST_SCALE_BPS = 10_000;
const MIN_BASE_COST_BPS = 1_000;
const MAX_BASE_COST_BPS = 40_000;
const RAIL_BASE_COST_BPS = 10_000;
const MIN_CONGESTION_MILLI = 1_000;
const MAX_CONGESTION_MILLI = 5_000;
const MAX_CONGESTION_REPORT_ITEMS = 64;

const LAYER_NORMAL = 0;
const LAYER_GROUND_HW = 1;
const LAYER_ELEV_HW = 2;
const LAYER_BRIDGE = 3;
const HEAP_NODE_STRIDE = 131_072;
const HEAP_NODE_MASK = HEAP_NODE_STRIDE - 1;
const DIST_INF = 0x3fff_ffff;

/** 穿城计算用的城市边界接口描述。 */
export interface ThroughRouteBorderPort {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly kind: BorderPortKind;
  /** 是否两边都已接好；未传时默认视为 `true`。 */
  readonly matched?: boolean;
}

/** 服务端穿城计算所需的精简已核状态（`VerifiedCityState` 直接满足）。 */
export interface VerifiedStateForThroughRoutes {
  readonly roads: readonly BorderRoadSegmentInput[];
  readonly rails: readonly BorderRailSegmentInput[];
  readonly objects: readonly BorderFacilityInput[];
  readonly buildings: readonly BorderBuildingInput[];
}

/** 单条已核穿城路线（规范序：`fromPairId < toPairId`）。 */
export interface VerifiedThroughRouteEntry {
  readonly fromPairId: string;
  readonly fromKind: BorderPortKind;
  readonly toPairId: string;
  readonly toKind: BorderPortKind;
  readonly baseCostBps: number;
}

/** 服务端穿城最短路与本城主路网可达接口计算结果。 */
export interface VerifiedThroughRoutesResult {
  readonly routes: readonly VerifiedThroughRouteEntry[];
  /** 本城主路网（或经贴路货运站）可达的边界接口键列表（格式 `${kind}:${pairId}`，字典序升序）。 */
  readonly connectedPortKeys: readonly string[];
}

/** 统一构造边界接口键（格式 `${kind}:${pairId}`）。 */
export function formatBorderPortKey(pairId: string, kind: BorderPortKind): string {
  return `${kind}:${pairId}`;
}

/** 统一构造枢纽设施口键（格式 `${subtype}:${facilityId}`）。 */
export function formatHubPortKey(subtype: string, facilityId: number): string {
  return `${subtype}:${String(facilityId)}`;
}

interface WeightedEdge {
  readonly to: number;
  readonly cost: number;
}

interface RoadCostGraph {
  readonly nodeKeyToId: Map<number, number>;
  readonly adj: WeightedEdge[][];
  readonly nodeEntryCost: number[];
  readonly bridgeTileToNode: Map<number, number>;
}

function getOrAddNode(graph: RoadCostGraph, key: number, entryCost: number): number {
  const existing = graph.nodeKeyToId.get(key);
  if (existing !== undefined) return existing;
  const id = graph.adj.length;
  graph.nodeKeyToId.set(key, id);
  graph.adj.push([]);
  graph.nodeEntryCost.push(entryCost);
  return id;
}

function addDirectedEdge(graph: RoadCostGraph, from: number, to: number, cost: number): void {
  if (from === to) return;
  graph.adj[from]?.push({ to, cost });
}

function addUndirectedEdge(graph: RoadCostGraph, a: number, b: number, cost: number): void {
  addDirectedEdge(graph, a, b, cost);
  addDirectedEdge(graph, b, a, cost);
}

function isOperationalInput(status: BorderRoadSegmentInput['status']): boolean {
  return status === undefined || isObjectOperational(status);
}

function recordNormalRoadTiles(road: BorderRoadSegmentInput, tileCost: Map<number, number>): void {
  const cost = road.grade === 'four_lane' ? FOUR_LANE_TILE_COST : TWO_LANE_TILE_COST;
  for (const tile of road.tiles) {
    if (tile < 0 || tile >= SIM_TILE_COUNT) continue;
    const prev = tileCost.get(tile);
    if (prev === undefined || cost < prev) tileCost.set(tile, cost);
  }
}

function buildNormalTileCosts(roads: readonly BorderRoadSegmentInput[]): Map<number, number> {
  const tileCost = new Map<number, number>();
  for (const road of roads) {
    if (road.grade === 'highway' || road.elevated || !isOperationalInput(road.status)) continue;
    recordNormalRoadTiles(road, tileCost);
  }
  return tileCost;
}

function isInsideMap(x: number, y: number): boolean {
  return x >= 0 && x < SIM_MAP_SIZE && y >= 0 && y < SIM_MAP_SIZE;
}

function linkNormalTileNeighbors(
  graph: RoadCostGraph,
  tile: number,
  fromId: number,
  normalTileCost: ReadonlyMap<number, number>,
): void {
  const cx = tileXOf(tile);
  const cy = tileYOf(tile);
  for (let d = 0; d < 8; d++) {
    const nx = cx + (ROAD_DIR8_DX[d] ?? 0);
    const ny = cy + (ROAD_DIR8_DY[d] ?? 0);
    if (!isInsideMap(nx, ny)) continue;
    const nTile = tileIndexOf(nx, ny);
    const nCost = normalTileCost.get(nTile);
    if (nCost === undefined) continue;
    const toId = graph.nodeKeyToId.get(LAYER_NORMAL * SIM_TILE_COUNT + nTile);
    if (toId !== undefined) addDirectedEdge(graph, fromId, toId, nCost);
  }
}

function populateNormalRoadNodesAndEdges(
  graph: RoadCostGraph,
  normalTileCost: ReadonlyMap<number, number>,
): void {
  for (const [tile, cost] of normalTileCost) {
    getOrAddNode(graph, LAYER_NORMAL * SIM_TILE_COUNT + tile, cost);
  }
  for (const [tile] of normalTileCost) {
    const fromId = graph.nodeKeyToId.get(LAYER_NORMAL * SIM_TILE_COUNT + tile);
    if (fromId !== undefined) linkNormalTileNeighbors(graph, tile, fromId, normalTileCost);
  }
}

interface HwEndpoint {
  readonly tile: number;
  readonly dx: number;
  readonly dy: number;
  readonly nodeId: number;
}

function addHighwaySegmentToGraph(
  graph: RoadCostGraph,
  seg: BorderRoadSegmentInput,
  edgeOwners: Map<number, number>,
  endpoints: HwEndpoint[],
): void {
  const layer = seg.elevated ? LAYER_ELEV_HW : LAYER_GROUND_HW;
  const base = layer * SIM_TILE_COUNT;
  const nodeIds: number[] = [];
  for (const tile of seg.tiles) {
    nodeIds.push(getOrAddNode(graph, base + tile, HIGHWAY_TILE_COST));
  }
  for (let i = 1; i < nodeIds.length; i++) {
    addUndirectedEdge(graph, nodeIds[i - 1] ?? 0, nodeIds[i] ?? 0, HIGHWAY_TILE_COST);
  }
  forEachPathEdge(seg.tiles, (a, b) => {
    const nodeA = graph.nodeKeyToId.get(base + a);
    if (nodeA === undefined) return;
    edgeOwners.set(tileEdgeKey(a, b), nodeA);
    const cross = crossingDiagonal(a, b);
    const crossNode = cross ? edgeOwners.get(tileEdgeKey(cross[0], cross[1])) : undefined;
    if (crossNode !== undefined) addUndirectedEdge(graph, nodeA, crossNode, HIGHWAY_TILE_COST);
  });
  recordHighwayEndpoints(seg.tiles, nodeIds, endpoints);
}

function recordHighwayEndpoints(
  tiles: readonly number[],
  nodeIds: readonly number[],
  endpoints: HwEndpoint[],
): void {
  const len = tiles.length;
  if (len === 0) return;
  const first = tiles[0] ?? 0;
  if (len === 1) {
    endpoints.push({ tile: first, dx: 0, dy: 0, nodeId: nodeIds[0] ?? 0 });
    return;
  }
  const second = tiles[1] ?? 0;
  const last = tiles[len - 1] ?? 0;
  const prev = tiles[len - 2] ?? 0;
  endpoints.push({
    tile: first,
    dx: tileXOf(first) - tileXOf(second),
    dy: tileYOf(first) - tileYOf(second),
    nodeId: nodeIds[0] ?? 0,
  });
  endpoints.push({
    tile: last,
    dx: tileXOf(last) - tileXOf(prev),
    dy: tileYOf(last) - tileYOf(prev),
    nodeId: nodeIds[len - 1] ?? 0,
  });
}

function indexEndpointsByTile(endpoints: readonly HwEndpoint[]): Map<number, HwEndpoint[]> {
  const byTile = new Map<number, HwEndpoint[]>();
  for (const ep of endpoints) {
    const list = byTile.get(ep.tile);
    if (list) list.push(ep);
    else byTile.set(ep.tile, [ep]);
  }
  return byTile;
}

function linkSingleAbuttingEndpoint(
  graph: RoadCostGraph,
  ep: HwEndpoint,
  byTile: ReadonlyMap<number, HwEndpoint[]>,
): void {
  if (ep.dx === 0 && ep.dy === 0) return;
  const nx = tileXOf(ep.tile) + ep.dx;
  const ny = tileYOf(ep.tile) + ep.dy;
  if (!isInsideMap(nx, ny)) return;
  for (const target of byTile.get(tileIndexOf(nx, ny)) ?? []) {
    if (target.dx === -ep.dx && target.dy === -ep.dy) {
      addUndirectedEdge(graph, ep.nodeId, target.nodeId, HIGHWAY_TILE_COST);
    }
  }
}

function linkAbuttingHighwayEndpoints(
  graph: RoadCostGraph,
  endpoints: readonly HwEndpoint[],
): void {
  const byTile = indexEndpointsByTile(endpoints);
  for (const list of byTile.values()) {
    const first = list[0];
    if (!first) continue;
    for (let i = 1; i < list.length; i++) {
      const other = list[i];
      if (other) addUndirectedEdge(graph, first.nodeId, other.nodeId, HIGHWAY_TILE_COST);
    }
  }
  for (const ep of endpoints) {
    linkSingleAbuttingEndpoint(graph, ep, byTile);
  }
}

function populateHighways(graph: RoadCostGraph, roads: readonly BorderRoadSegmentInput[]): void {
  const groundEdges = new Map<number, number>();
  const elevEdges = new Map<number, number>();
  const endpoints: HwEndpoint[] = [];
  for (const seg of roads) {
    if (seg.grade !== 'highway' || !isOperationalInput(seg.status)) continue;
    addHighwaySegmentToGraph(graph, seg, seg.elevated ? elevEdges : groundEdges, endpoints);
  }
  linkAbuttingHighwayEndpoints(graph, endpoints);
}

function connectSingleBridgeTile(
  graph: RoadCostGraph,
  bridgeNode: number,
  tile: number,
  isRamp: boolean,
): void {
  const halfCost = isRamp ? RAMP_HALF_COST : INTERCHANGE_HALF_COST;
  const gHw = graph.nodeKeyToId.get(LAYER_GROUND_HW * SIM_TILE_COUNT + tile);
  if (gHw !== undefined) addUndirectedEdge(graph, bridgeNode, gHw, halfCost);
  const eHw = graph.nodeKeyToId.get(LAYER_ELEV_HW * SIM_TILE_COUNT + tile);
  if (eHw !== undefined) addUndirectedEdge(graph, bridgeNode, eHw, halfCost);
  if (!isRamp) return;
  const normal = graph.nodeKeyToId.get(LAYER_NORMAL * SIM_TILE_COUNT + tile);
  if (normal !== undefined) addUndirectedEdge(graph, bridgeNode, normal, halfCost);
}

function populateRoadBridges(graph: RoadCostGraph, objects: readonly BorderFacilityInput[]): void {
  let bridgeSeq = 0;
  for (const fac of objects) {
    if (fac.kind !== 'transport_facility' || !isOperationalInput(fac.status)) continue;
    if (fac.subtype !== 'ramp' && fac.subtype !== 'interchange') continue;
    const isRamp = fac.subtype === 'ramp';
    const bridgeNode = getOrAddNode(
      graph,
      LAYER_BRIDGE * SIM_TILE_COUNT + bridgeSeq,
      isRamp ? RAMP_HALF_COST * 2 : INTERCHANGE_HALF_COST * 2,
    );
    bridgeSeq += 1;
    linkBridgeFacilityPerimeter(graph, fac, bridgeNode, isRamp);
  }
}

function forEachFacilityContact(
  fac: BorderFacilityInput,
  visit: (tile: number, inside: boolean) => void,
): void {
  const x0 = Math.max(0, fac.anchorX - 1);
  const y0 = Math.max(0, fac.anchorY - 1);
  const x1 = Math.min(SIM_MAP_SIZE - 1, fac.anchorX + fac.width);
  const y1 = Math.min(SIM_MAP_SIZE - 1, fac.anchorY + fac.depth);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const outX = x < fac.anchorX || x >= fac.anchorX + fac.width;
      const outY = y < fac.anchorY || y >= fac.anchorY + fac.depth;
      if (outX && outY) continue;
      visit(tileIndexOf(x, y), !outX && !outY);
    }
  }
}

function linkBridgeFacilityPerimeter(
  graph: RoadCostGraph,
  fac: BorderFacilityInput,
  bridgeNode: number,
  isRamp: boolean,
): void {
  forEachFacilityContact(fac, (tile, inside) => {
    if (isRamp && inside && !graph.bridgeTileToNode.has(tile)) {
      graph.bridgeTileToNode.set(tile, bridgeNode);
    }
    connectSingleBridgeTile(graph, bridgeNode, tile, isRamp);
  });
}

function buildRoadCostGraph(state: VerifiedStateForThroughRoutes): RoadCostGraph {
  const graph: RoadCostGraph = {
    nodeKeyToId: new Map(),
    adj: [],
    nodeEntryCost: [],
    bridgeTileToNode: new Map(),
  };
  const normalTileCost = buildNormalTileCosts(state.roads);
  populateNormalRoadNodesAndEdges(graph, normalTileCost);
  populateHighways(graph, state.roads);
  populateRoadBridges(graph, state.objects);
  return graph;
}

function findHighwayPortNode(graph: RoadCostGraph, tile: number): number | undefined {
  return (
    graph.nodeKeyToId.get(LAYER_GROUND_HW * SIM_TILE_COUNT + tile) ??
    graph.nodeKeyToId.get(LAYER_ELEV_HW * SIM_TILE_COUNT + tile) ??
    graph.bridgeTileToNode.get(tile) ??
    graph.nodeKeyToId.get(LAYER_NORMAL * SIM_TILE_COUNT + tile)
  );
}

function runRoadDijkstra(graph: RoadCostGraph, startNode: number): Int32Array {
  const n = graph.adj.length;
  const dist = new Int32Array(n).fill(DIST_INF);
  const heap: number[] = [];
  const startCost = graph.nodeEntryCost[startNode] ?? HIGHWAY_TILE_COST;
  dist[startNode] = startCost;
  pushMin(heap, startCost * HEAP_NODE_STRIDE + startNode);
  while (heap.length > 0) {
    const key = popMin(heap);
    if (key === undefined) break;
    const u = key & HEAP_NODE_MASK;
    const d = Math.trunc(key / HEAP_NODE_STRIDE);
    if (d > (dist[u] ?? DIST_INF)) continue;
    for (const edge of graph.adj[u] ?? []) {
      const nd = d + edge.cost;
      if (nd < (dist[edge.to] ?? DIST_INF)) {
        dist[edge.to] = nd;
        pushMin(heap, nd * HEAP_NODE_STRIDE + edge.to);
      }
    }
  }
  return dist;
}

function computeHighwayThroughRoutes(
  state: VerifiedStateForThroughRoutes,
  hwPorts: readonly ThroughRouteBorderPort[],
): VerifiedThroughRouteEntry[] {
  if (hwPorts.length < 2) return [];
  const graph = buildRoadCostGraph(state);
  const sorted = [...hwPorts].sort((a, b) => a.pairId.localeCompare(b.pairId));
  const portNodes = sorted.map((p) =>
    findHighwayPortNode(graph, getBorderTileIndex(p.edge, p.cell)),
  );
  const routes: VerifiedThroughRouteEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const srcNode = portNodes[i];
    const portA = sorted[i];
    if (srcNode === undefined || !portA) continue;
    const dist = runRoadDijkstra(graph, srcNode);
    for (let j = i + 1; j < sorted.length; j++) {
      const dstNode = portNodes[j];
      const portB = sorted[j];
      if (dstNode === undefined || !portB) continue;
      const rawCost = dist[dstNode] ?? DIST_INF;
      if (rawCost >= DIST_INF) continue;
      const baseCostBps = clampInt(
        floorDiv(rawCost * BASE_COST_SCALE_BPS, BASE_COST_REF_RAW),
        MIN_BASE_COST_BPS,
        MAX_BASE_COST_BPS,
      );
      routes.push({
        fromPairId: portA.pairId,
        fromKind: 'highway',
        toPairId: portB.pairId,
        toKind: 'highway',
        baseCostBps,
      });
    }
  }
  return routes;
}

class SmallUnionFind {
  private readonly parent: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let r = x;
    while ((this.parent[r] ?? r) !== r) r = this.parent[r] ?? r;
    let c = x;
    while (c !== r) {
      const n = this.parent[c] ?? r;
      this.parent[c] = r;
      c = n;
    }
    return r;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function isFreightStation(fac: BorderFacilityInput): boolean {
  return (
    fac.kind === 'transport_facility' &&
    isOperationalInput(fac.status) &&
    (fac.subtype === 'rail_freight_station' || fac.subtype === 'railFreightStation')
  );
}

function connectStationToRailTiles(
  fac: BorderFacilityInput,
  facNode: number,
  railTileOwner: ReadonlyMap<number, number>,
  stationTileOwner: Map<number, number>,
  uf: SmallUnionFind,
): void {
  forEachFacilityContact(fac, (tile, inside) => {
    const rOwner = railTileOwner.get(tile);
    if (rOwner !== undefined) uf.union(facNode, rOwner);
    if (inside && !stationTileOwner.has(tile)) stationTileOwner.set(tile, facNode);
  });
}

function buildRailConnectivity(state: VerifiedStateForThroughRoutes): {
  readonly uf: SmallUnionFind;
  readonly tileOwner: Map<number, number>;
} {
  const rails = state.rails.filter((r) => isOperationalInput(r.status));
  const stations = state.objects.filter(isFreightStation);
  const uf = new SmallUnionFind(rails.length + stations.length);
  const railTileOwner = new Map<number, number>();
  const edgeOwner = new Map<number, number>();
  for (let i = 0; i < rails.length; i++) {
    const seg = rails[i];
    if (!seg) continue;
    for (const tile of seg.tiles) {
      const prev = railTileOwner.get(tile);
      if (prev === undefined) railTileOwner.set(tile, i);
      else uf.union(prev, i);
    }
    forEachPathEdge(seg.tiles, (a, b) => {
      edgeOwner.set(tileEdgeKey(a, b), i);
      const cross = crossingDiagonal(a, b);
      const crossOwner = cross ? edgeOwner.get(tileEdgeKey(cross[0], cross[1])) : undefined;
      if (crossOwner !== undefined) uf.union(crossOwner, i);
    });
  }
  const tileOwner = new Map<number, number>(railTileOwner);
  for (let s = 0; s < stations.length; s++) {
    const fac = stations[s];
    if (fac) connectStationToRailTiles(fac, rails.length + s, railTileOwner, tileOwner, uf);
  }
  return { uf, tileOwner };
}

function computeRailThroughRoutes(
  state: VerifiedStateForThroughRoutes,
  railPorts: readonly ThroughRouteBorderPort[],
): VerifiedThroughRouteEntry[] {
  if (railPorts.length < 2) return [];
  const { uf, tileOwner } = buildRailConnectivity(state);
  const sorted = [...railPorts].sort((a, b) => a.pairId.localeCompare(b.pairId));
  const roots = sorted.map((p) => {
    const node = tileOwner.get(getBorderTileIndex(p.edge, p.cell));
    return node === undefined ? -1 : uf.find(node);
  });
  const routes: VerifiedThroughRouteEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const rootA = roots[i] ?? -1;
    const portA = sorted[i];
    if (rootA < 0 || !portA) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const portB = sorted[j];
      if (!portB || (roots[j] ?? -1) !== rootA) continue;
      routes.push({
        fromPairId: portA.pairId,
        fromKind: 'rail',
        toPairId: portB.pairId,
        toKind: 'rail',
        baseCostBps: RAIL_BASE_COST_BPS,
      });
    }
  }
  return routes;
}

/**
 * 服务端纯函数：基于已核在用路网与铁路网计算每对已接好同种边界接口的穿城无堵基础代价，
 * 并返回本城主路网/货运站可达的边界接口键列表（严格隔离公路网与铁路网）。
 */
export function computeVerifiedThroughRoutes(
  verifiedState: VerifiedStateForThroughRoutes,
  borderPorts: readonly ThroughRouteBorderPort[],
): VerifiedThroughRoutesResult {
  const matchedPorts = borderPorts.filter((p) => p.matched !== false);
  const hwPorts = matchedPorts.filter((p) => p.kind === 'highway');
  const railPorts = matchedPorts.filter((p) => p.kind === 'rail');
  const routes = [
    ...computeHighwayThroughRoutes(verifiedState, hwPorts),
    ...computeRailThroughRoutes(verifiedState, railPorts),
  ].sort(
    (a, b) =>
      a.fromKind.localeCompare(b.fromKind) ||
      a.fromPairId.localeCompare(b.fromPairId) ||
      a.toPairId.localeCompare(b.toPairId),
  );

  const matchResult = evaluateBorderPortMatch({
    roads: verifiedState.roads,
    rails: verifiedState.rails,
    objects: verifiedState.objects,
    buildings: verifiedState.buildings,
    ports: matchedPorts.map((p) => ({
      pairId: p.pairId,
      edge: p.edge,
      cell: p.cell,
      kind: p.kind,
      neighborHasHead: true,
      neighborMatched: true,
    })),
  });
  const connectedPortKeys = matchResult.ports
    .filter((p) => p.connectedToMain)
    .map((p) => formatBorderPortKey(p.pairId, p.kind))
    .sort();

  return { routes, connectedPortKeys };
}

function drainSteps<T>(gen: TrafficSteps<T>): T {
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

function findTrafficNetworkNodeForBorderTile(network: TrafficNetwork, tile: number): number {
  const { graph } = network;
  let fallbackNormal = -1;
  let fallbackBridge = -1;
  for (let node = 0; node < graph.nodeCount; node++) {
    if (u16At(graph.nodeTile, node) !== tile) continue;
    const layer = u8At(graph.nodeLayer, node);
    if (layer === ROAD_LAYER_KIND.GROUND_HIGHWAY || layer === ROAD_LAYER_KIND.ELEVATED_HIGHWAY) {
      return node;
    }
    if (layer === ROAD_LAYER_KIND.FACILITY_BRIDGE && fallbackBridge < 0) fallbackBridge = node;
    if (layer === ROAD_LAYER_KIND.GROUND_NORMAL && fallbackNormal < 0) fallbackNormal = node;
  }
  return fallbackBridge >= 0 ? fallbackBridge : fallbackNormal;
}

function findArcIndexBetween(
  network: TrafficNetwork,
  fromNode: number,
  toNode: number,
  arcCode: number,
): number {
  const start = u32At(network.arcOffset, fromNode);
  const end = u32At(network.arcOffset, fromNode + 1);
  for (let arc = start; arc < end; arc++) {
    if (u32At(network.arcTarget, arc) === toNode && u32At(network.arcCode, arc) === arcCode) {
      return arc;
    }
  }
  return -1;
}

function computePathFreeFlowTime(
  search: TrafficSearch,
  targetNode: number,
  freeFlowCosts: TrafficCosts,
): number {
  const { network, arcTime } = freeFlowCosts;
  let freeFlow = 0;
  let cur = targetNode;
  while (cur >= 0) {
    const prev = i32At(search.parentNode, cur);
    if (prev < 0) break;
    const code = i32At(search.parentArcCode, cur);
    const arcIdx = findArcIndexBetween(network, prev, cur, code);
    if (arcIdx < 0) return 0;
    freeFlow += i32At(arcTime, arcIdx);
    cur = prev;
  }
  return freeFlow;
}

/**
 * 客户端纯函数：按前一天已发布的交通负荷，对每对已接好公路边界接口计算
 * “含拥堵通行时间（含路口延误）÷ 同路径无堵时间”，产出夹紧在 `[1000, 5000]` 的千分比拥堵系数列表。
 */
export function computeClientThroughRouteCongestion(
  state: CitySimState,
  matchedPorts: readonly ThroughRouteBorderPort[],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ThroughRouteCongestionItem[] {
  const hwPorts = matchedPorts
    .filter((p) => p.kind === 'highway' && p.matched !== false)
    .sort((a, b) => a.pairId.localeCompare(b.pairId));
  if (hwPorts.length < 2) return [];

  const network = getTrafficNetwork(state, config);
  if (network.graph.nodeCount === 0) return [];
  const actualCosts = drainSteps(
    prepareTrafficCosts(state, network, state.traffic.published.loads, config),
  );
  const freeFlowCosts = drainSteps(
    prepareTrafficCosts(state, network, createZeroLoads(network.keys), config),
  );
  const portNodes = hwPorts.map((p) =>
    findTrafficNetworkNodeForBorderTile(network, getBorderTileIndex(p.edge, p.cell)),
  );
  const search = new TrafficSearch(actualCosts);
  const items: ThroughRouteCongestionItem[] = [];
  for (let i = 0; i < hwPorts.length && items.length < MAX_CONGESTION_REPORT_ITEMS; i++) {
    const srcNode = portNodes[i] ?? -1;
    const portA = hwPorts[i];
    if (srcNode < 0 || !portA) continue;
    search.beginAtNode(srcNode);
    while (!search.runBatch()) {
      // 单次客户端同步汇总，整图同步跑完
    }
    collectPairCongestionItems({ hwPorts, portNodes, i, portA, search, freeFlowCosts }, items);
  }
  return items;
}

function collectPairCongestionItems(
  ctx: {
    readonly hwPorts: readonly ThroughRouteBorderPort[];
    readonly portNodes: readonly number[];
    readonly i: number;
    readonly portA: ThroughRouteBorderPort;
    readonly search: TrafficSearch;
    readonly freeFlowCosts: TrafficCosts;
  },
  items: ThroughRouteCongestionItem[],
): void {
  const { hwPorts, portNodes, i, portA, search, freeFlowCosts } = ctx;
  for (let j = i + 1; j < hwPorts.length && items.length < MAX_CONGESTION_REPORT_ITEMS; j++) {
    const dstNode = portNodes[j] ?? -1;
    const portB = hwPorts[j];
    if (dstNode < 0 || !portB) continue;
    const actualTime = i32At(search.time, dstNode);
    if (actualTime >= NOT_REACHED || actualTime <= 0) continue;
    const freeFlowTime = computePathFreeFlowTime(search, dstNode, freeFlowCosts);
    const factorMilli =
      freeFlowTime > 0
        ? clampInt(
            floorDiv(actualTime * 1_000, freeFlowTime),
            MIN_CONGESTION_MILLI,
            MAX_CONGESTION_MILLI,
          )
        : MIN_CONGESTION_MILLI;
    items.push({
      fromPairId: portA.pairId,
      fromKind: 'highway',
      toPairId: portB.pairId,
      toKind: 'highway',
      factorMilli,
    });
  }
}
