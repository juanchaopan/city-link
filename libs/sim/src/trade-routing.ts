/**
 * 地区货运选路引擎：公路/铁路穿城图（严格隔离）、全国河网水运选路（跨他区免过路费）
 * 与本地区/全国/外国出口节点纯成本自动降级选路（纯整数确定性）。
 */

import type {
  BorderPortKind,
  RegionResultPortKind,
  RegionResultTransitMode,
} from '@city-link/protocol';
import type { MarketCommodityKey } from './building-catalog';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, mulDivFloor } from './fixed-math';
import { popMin, pushMin } from './int-heap';
import { formatBorderPortKey, formatHubPortKey } from './through-routes';

const LOGISTICS_PARK_FACTOR_BPS = 7_500;
const RAIL_THROUGH_COST_BPS = 10_000;
const WATER_LOCAL_CITY_BASE_BPS = 10_000;
const WATER_EMPTY_OR_FOREIGN_SLOT_COST_BPS = 2_000;
const ORIGIN_BASE_COST_BPS = 10_000;
const MIN_FACTOR_MILLI = 1_000;
const MAX_FACTOR_MILLI = 5_000;
const COST_INF = 0x3fff_ffff;

/** 枢纽子类型枚举（用于地区结算输入）。 */
export type SettlementHubSubtype =
  'riverPort' | 'domesticAirport' | 'internationalAirport' | 'internationalPort';

/** 城市摘要中的单条穿城路线（服务端基础代价 + 客户端夹紧后的拥堵系数）。 */
export interface SettlementThroughRoute {
  readonly fromPairId: string;
  readonly fromKind: BorderPortKind;
  readonly toPairId: string;
  readonly toKind: BorderPortKind;
  readonly baseCostBps: number;
  readonly factorMilli?: number;
}

/** 城市摘要中的单个在用交通枢纽设施。 */
export interface SettlementHubFacility {
  readonly facilityId: number;
  readonly subtype: SettlementHubSubtype;
}

/** 城市奖励建筑对外地客人的吸引力与倍率汇总。 */
export interface SettlementRewardAttraction {
  readonly shortAttraction: number;
  readonly longAttraction: number;
  readonly shortPerNeighbor: number;
  readonly shopperMultiplierBps: number;
}

/** 参与地区结算的单座非 `ended` 城市摘要。 */
export interface SettlementCityInput {
  readonly cityId: string;
  readonly slotId: string;
  readonly syncSeq: number;
  readonly inMarket: boolean;
  readonly population: number;
  readonly taxPerGameDay: number;
  readonly exportSupply: Readonly<Record<string, number>>;
  readonly verifiedSupply: Readonly<Record<string, number>>;
  readonly unmetDemand: Readonly<Record<string, number>>;
  readonly throughRoutes: readonly SettlementThroughRoute[];
  readonly connectedPortKeys: readonly string[];
  readonly docks: readonly number[];
  readonly facilities: readonly SettlementHubFacility[];
  readonly rewardAttraction: SettlementRewardAttraction;
  readonly hasLogisticsPark: boolean;
  readonly hasValidPassengerStation: boolean;
  readonly mallCap2Plus: number;
}

/** 地区内两边接好的边界接口对或跨地区陆路口岸。 */
export interface SettlementBorderPairInput {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly cityAId: string;
  readonly cityBId: string | null;
  readonly isGateway: boolean;
  readonly targetRegionId?: string;
  readonly targetRegionName?: string;
}

/** 全国河网单位置邻接条目（`river_network.slot_entries`）。 */
export interface SettlementRiverSlotEntry {
  readonly slotId: string;
  readonly regionId: string;
  readonly neighbors: readonly string[];
}

/** 途经一城的一次过境或借用出口节点收费事件。 */
export interface RouteTransitHop {
  readonly cityId: string;
  readonly fromPortKey: string;
  readonly toPortKey: string;
  readonly mode: RegionResultTransitMode;
  readonly tollRateBps: number;
  /** 本跳是否属于过境穿城（计入 `transitFlows`）；水运无实体接口对，按河流过境记录。 */
  readonly recordTransitFlow: boolean;
  /** 借用他城出口节点时的设施/口岸口键，供计入 `byPort`。 */
  readonly portKind: RegionResultPortKind;
  readonly pairId?: string;
  readonly facilityId?: number;
}

/** 路径起点或终点在端口统计上的归属。 */
export interface RouteEndpointPort {
  readonly cityId: string;
  readonly portKey: string;
  readonly kind: RegionResultPortKind;
  readonly pairId?: string;
  readonly facilityId?: number;
}

/** 选路输出的确定性最低代价路径。 */
export interface ResolvedFreightPath {
  readonly totalCostBps: number;
  readonly modePriority: number;
  readonly tieKey: string;
  readonly mode: RegionResultTransitMode;
  /** 售出率保留比例 bps（10_000 表示无折扣，6_500 表示水运 35% 折扣）。 */
  readonly retainBps: number;
  readonly originPort: RouteEndpointPort;
  readonly destinationPort?: RouteEndpointPort;
  readonly hops: readonly RouteTransitHop[];
  readonly targetRegionName?: string;
}

const MODE_PRIORITY: Readonly<Record<string, number>> = {
  rail: 0,
  highway: 1,
  internationalPort: 2,
  internationalAirport: 3,
  domesticAirport: 4,
  waterway: 5,
};

const DOMESTIC_AIRPORT_CATEGORIES: ReadonlySet<MarketCommodityKey> = new Set([
  'highTech',
  'consumerGood',
  'officeService',
]);

function comparePath(a: ResolvedFreightPath, b: ResolvedFreightPath): number {
  if (a.totalCostBps !== b.totalCostBps) return a.totalCostBps - b.totalCostBps;
  if (a.modePriority !== b.modePriority) return a.modePriority - b.modePriority;
  return a.tieKey.localeCompare(b.tieKey);
}

function pickBetterPath(
  current: ResolvedFreightPath | undefined,
  candidate: ResolvedFreightPath | undefined,
): ResolvedFreightPath | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  return comparePath(candidate, current) < 0 ? candidate : current;
}

function cityLogisticsFactor(city: SettlementCityInput): number {
  return city.hasLogisticsPark ? LOGISTICS_PARK_FACTOR_BPS : BPS_SCALE;
}

function cityOriginCost(city: SettlementCityInput): number {
  return mulDivFloor(ORIGIN_BASE_COST_BPS, cityLogisticsFactor(city), BPS_SCALE);
}

function getCityPrimaryDockId(city: SettlementCityInput): number | undefined {
  const fromFac = city.facilities.find((f) => f.subtype === 'riverPort');
  if (fromFac) return fromFac.facilityId;
  return city.docks[0];
}

function hasActiveDock(city: SettlementCityInput): boolean {
  return getCityPrimaryDockId(city) !== undefined;
}

interface LandNode {
  readonly id: number;
  readonly cityId: string;
  readonly portKey: string;
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly connectedToMain: boolean;
}

interface LandEdge {
  readonly to: number;
  readonly cost: number;
  readonly transit?: RouteTransitHop;
}

interface LandModeGraph {
  readonly kind: BorderPortKind;
  readonly nodes: LandNode[];
  readonly nodeByCityPort: Map<string, number>;
  readonly adj: LandEdge[][];
}

function cityPortMapKey(cityId: string, portKey: string): string {
  return `${cityId}|${portKey}`;
}

function ensureLandNode(
  graph: LandModeGraph,
  city: SettlementCityInput,
  pairId: string,
  connectedSet: ReadonlySet<string>,
): number {
  const portKey = formatBorderPortKey(pairId, graph.kind);
  const key = cityPortMapKey(city.cityId, portKey);
  const existing = graph.nodeByCityPort.get(key);
  if (existing !== undefined) return existing;
  const id = graph.nodes.length;
  graph.nodes.push({
    id,
    cityId: city.cityId,
    portKey,
    pairId,
    kind: graph.kind,
    connectedToMain: connectedSet.has(portKey),
  });
  graph.nodeByCityPort.set(key, id);
  graph.adj.push([]);
  return id;
}

function addLandThroughEdgesForCity(
  graph: LandModeGraph,
  city: SettlementCityInput,
  connectedSet: ReadonlySet<string>,
  config: BalanceConfig,
): void {
  const tollRateBps =
    graph.kind === 'rail'
      ? config.money.freight.tollRateBps.rail
      : config.money.freight.tollRateBps.road;
  const logFactor = cityLogisticsFactor(city);
  for (const r of city.throughRoutes) {
    if (r.fromKind !== graph.kind || r.toKind !== graph.kind) continue;
    const nodeA = ensureLandNode(graph, city, r.fromPairId, connectedSet);
    const nodeB = ensureLandNode(graph, city, r.toPairId, connectedSet);
    const factorMilli = clampInt(
      r.factorMilli ?? MIN_FACTOR_MILLI,
      MIN_FACTOR_MILLI,
      MAX_FACTOR_MILLI,
    );
    const throughBps =
      graph.kind === 'rail'
        ? RAIL_THROUGH_COST_BPS
        : mulDivFloor(Math.max(0, r.baseCostBps), factorMilli, 1_000);
    const hopCost = mulDivFloor(throughBps, logFactor, BPS_SCALE) + tollRateBps;
    const portA = formatBorderPortKey(r.fromPairId, graph.kind);
    const portB = formatBorderPortKey(r.toPairId, graph.kind);
    const mode: RegionResultTransitMode = graph.kind;
    graph.adj[nodeA]?.push({
      to: nodeB,
      cost: hopCost,
      transit: {
        cityId: city.cityId,
        fromPortKey: portA,
        toPortKey: portB,
        mode,
        tollRateBps,
        recordTransitFlow: true,
        portKind: graph.kind,
        pairId: r.toPairId,
      },
    });
    graph.adj[nodeB]?.push({
      to: nodeA,
      cost: hopCost,
      transit: {
        cityId: city.cityId,
        fromPortKey: portB,
        toPortKey: portA,
        mode,
        tollRateBps,
        recordTransitFlow: true,
        portKind: graph.kind,
        pairId: r.fromPairId,
      },
    });
  }
}

function linkBorderPairInLandGraph(
  graph: LandModeGraph,
  bp: SettlementBorderPairInput,
  citiesById: ReadonlyMap<string, SettlementCityInput>,
  connectedSetsByCity: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  if (bp.kind !== graph.kind) return;
  const cityA = citiesById.get(bp.cityAId);
  if (!cityA) return;
  const nodeA = ensureLandNode(
    graph,
    cityA,
    bp.pairId,
    connectedSetsByCity.get(cityA.cityId) ?? new Set(),
  );
  const cityB = bp.cityBId ? citiesById.get(bp.cityBId) : undefined;
  if (!cityB) return;
  const nodeB = ensureLandNode(
    graph,
    cityB,
    bp.pairId,
    connectedSetsByCity.get(cityB.cityId) ?? new Set(),
  );
  graph.adj[nodeA]?.push({ to: nodeB, cost: 0 });
  graph.adj[nodeB]?.push({ to: nodeA, cost: 0 });
}

function buildLandModeGraph(
  kind: BorderPortKind,
  citiesById: ReadonlyMap<string, SettlementCityInput>,
  connectedSetsByCity: ReadonlyMap<string, ReadonlySet<string>>,
  borderPairs: readonly SettlementBorderPairInput[],
  config: BalanceConfig,
): LandModeGraph {
  const graph: LandModeGraph = { kind, nodes: [], nodeByCityPort: new Map(), adj: [] };
  for (const bp of borderPairs) {
    linkBorderPairInLandGraph(graph, bp, citiesById, connectedSetsByCity);
  }
  for (const city of citiesById.values()) {
    addLandThroughEdgesForCity(
      graph,
      city,
      connectedSetsByCity.get(city.cityId) ?? new Set(),
      config,
    );
  }
  return graph;
}

interface LandSearchState {
  readonly dist: Int32Array;
  readonly parentNode: Int32Array;
  readonly parentEdge: (LandEdge | undefined)[];
  readonly startNode: Int32Array;
}

function pickNearestUnvisitedNode(dist: Int32Array, visited: Uint8Array): number {
  let bestNode = -1;
  let bestDist = COST_INF;
  for (let i = 0; i < dist.length; i++) {
    if ((visited[i] ?? 0) !== 0) continue;
    const d = dist[i] ?? COST_INF;
    if (d < bestDist) {
      bestDist = d;
      bestNode = i;
    }
  }
  return bestNode;
}

function relaxLandNodeEdges(
  graph: LandModeGraph,
  u: number,
  baseDist: number,
  state: LandSearchState,
): void {
  for (const edge of graph.adj[u] ?? []) {
    const nd = baseDist + edge.cost;
    if (nd < (state.dist[edge.to] ?? COST_INF)) {
      state.dist[edge.to] = nd;
      state.parentNode[edge.to] = u;
      state.parentEdge[edge.to] = edge;
      state.startNode[edge.to] = state.startNode[u] ?? -1;
    }
  }
}

function runLandSearchFromCity(graph: LandModeGraph, seller: SettlementCityInput): LandSearchState {
  const n = graph.nodes.length;
  const state: LandSearchState = {
    dist: new Int32Array(n).fill(COST_INF),
    parentNode: new Int32Array(n).fill(-1),
    parentEdge: new Array<LandEdge | undefined>(n).fill(undefined),
    startNode: new Int32Array(n).fill(-1),
  };
  const visited = new Uint8Array(n);
  const originCost = cityOriginCost(seller);

  for (const node of graph.nodes) {
    if (node.cityId === seller.cityId && node.connectedToMain) {
      state.dist[node.id] = originCost;
      state.startNode[node.id] = node.id;
    }
  }

  for (let step = 0; step < n; step++) {
    const u = pickNearestUnvisitedNode(state.dist, visited);
    if (u < 0) break;
    visited[u] = 1;
    relaxLandNodeEdges(graph, u, state.dist[u] ?? COST_INF, state);
  }
  return state;
}

function collectLandPathHops(
  search: LandSearchState,
  targetNodeId: number,
  extraHop: RouteTransitHop | undefined,
): RouteTransitHop[] {
  const hops: RouteTransitHop[] = [];
  let cur = targetNodeId;
  while (cur >= 0) {
    const edge = search.parentEdge[cur];
    if (edge?.transit) hops.push(edge.transit);
    cur = search.parentNode[cur] ?? -1;
  }
  hops.reverse();
  if (extraHop) hops.push(extraHop);
  return hops;
}

function reconstructLandPath(
  graph: LandModeGraph,
  search: LandSearchState,
  targetNodeId: number,
  extraCost: number,
  opts: {
    readonly retainBps: number;
    readonly modePriority: number;
    readonly tieKey: string;
    readonly destinationPort?: RouteEndpointPort;
    readonly extraHop?: RouteTransitHop;
    readonly targetRegionName?: string;
  },
): ResolvedFreightPath | undefined {
  const baseDist = search.dist[targetNodeId] ?? COST_INF;
  const originNode = graph.nodes[search.startNode[targetNodeId] ?? -1];
  if (baseDist >= COST_INF || !originNode) return undefined;
  return {
    totalCostBps: baseDist + extraCost,
    modePriority: opts.modePriority,
    tieKey: opts.tieKey,
    mode: graph.kind,
    retainBps: opts.retainBps,
    originPort: {
      cityId: originNode.cityId,
      portKey: originNode.portKey,
      kind: graph.kind,
      pairId: originNode.pairId,
    },
    ...(opts.destinationPort ? { destinationPort: opts.destinationPort } : {}),
    hops: collectLandPathHops(search, targetNodeId, opts.extraHop),
    ...(opts.targetRegionName ? { targetRegionName: opts.targetRegionName } : {}),
  };
}

interface WaterSearchResult {
  readonly dist: Int32Array;
  readonly parent: Int32Array;
}

function relaxWaterSlotNeighbors(
  u: number,
  nextDist: number,
  stride: number,
  state: { readonly dist: Int32Array; readonly parent: Int32Array; readonly heap: number[] },
  neighbors: readonly number[],
): void {
  for (const nextIdx of neighbors) {
    if (nextDist < (state.dist[nextIdx] ?? COST_INF)) {
      state.dist[nextIdx] = nextDist;
      state.parent[nextIdx] = u;
      pushMin(state.heap, nextDist * stride + nextIdx);
    }
  }
}

function runWaterSearchFromSlot(
  startSlotId: string,
  originCost: number,
  ctx: Pick<
    FreightRoutingContext,
    | 'regionId'
    | 'riverBySlot'
    | 'riverSlots'
    | 'riverSlotIndex'
    | 'riverNeighbors'
    | 'cityBySlot'
    | 'config'
  >,
): WaterSearchResult {
  const n = ctx.riverSlots.length;
  const dist = new Int32Array(n).fill(COST_INF);
  const parent = new Int32Array(n).fill(-1);
  const startIdx = ctx.riverSlotIndex.get(startSlotId);
  if (startIdx === undefined) return { dist, parent };

  const stride = Math.max(1, n);
  const heap: number[] = [];
  dist[startIdx] = originCost;
  pushMin(heap, originCost * stride + startIdx);

  while (heap.length > 0) {
    const key = popMin(heap);
    if (key === undefined) break;
    const u = key % stride;
    const baseDist = Math.trunc(key / stride);
    if (baseDist > (dist[u] ?? COST_INF)) continue;
    const slotId = ctx.riverSlots[u];
    const entry = slotId !== undefined ? ctx.riverBySlot.get(slotId) : undefined;
    if (!entry) continue;
    const exitCost =
      u === startIdx
        ? 0
        : computeWaterSlotTransitCost(entry, ctx.regionId, ctx.cityBySlot, ctx.config);
    relaxWaterSlotNeighbors(
      u,
      baseDist + exitCost,
      stride,
      { dist, parent, heap },
      ctx.riverNeighbors[u] ?? [],
    );
  }
  return { dist, parent };
}

function computeWaterSlotTransitCost(
  entry: SettlementRiverSlotEntry,
  regionId: string,
  cityBySlot: ReadonlyMap<string, SettlementCityInput>,
  config: BalanceConfig,
): number {
  if (entry.regionId !== regionId) return WATER_EMPTY_OR_FOREIGN_SLOT_COST_BPS;
  const city = cityBySlot.get(entry.slotId);
  if (!city) return WATER_EMPTY_OR_FOREIGN_SLOT_COST_BPS;
  return (
    mulDivFloor(WATER_LOCAL_CITY_BASE_BPS, cityLogisticsFactor(city), BPS_SCALE) +
    config.money.freight.tollRateBps.waterway
  );
}

function buildWaterTransitHopForSlot(
  slotIdx: number,
  waterTollBps: number,
  ctx: FreightRoutingContext,
): RouteTransitHop | undefined {
  const slotId = ctx.riverSlots[slotIdx];
  if (!slotId || ctx.riverBySlot.get(slotId)?.regionId !== ctx.regionId) return undefined;
  const midCity = ctx.cityBySlot.get(slotId);
  if (!midCity) return undefined;
  const dockId = getCityPrimaryDockId(midCity);
  const portKey = dockId !== undefined ? formatHubPortKey('riverPort', dockId) : 'waterway:river';
  return {
    cityId: midCity.cityId,
    fromPortKey: portKey,
    toPortKey: portKey,
    mode: 'waterway',
    tollRateBps: waterTollBps,
    recordTransitFlow: false,
    portKind: 'riverPort',
    ...(dockId !== undefined ? { facilityId: dockId } : {}),
  };
}

function collectWaterTransitHops(
  sellerSlotIdx: number,
  buyerSlotIdx: number,
  waterSearch: WaterSearchResult,
  ctx: FreightRoutingContext,
): RouteTransitHop[] {
  const midIndices: number[] = [];
  let cur = waterSearch.parent[buyerSlotIdx] ?? -1;
  while (cur >= 0 && cur !== sellerSlotIdx) {
    midIndices.push(cur);
    cur = waterSearch.parent[cur] ?? -1;
  }
  midIndices.reverse();

  const hops: RouteTransitHop[] = [];
  const waterTollBps = ctx.config.money.freight.tollRateBps.waterway;
  for (const slotIdx of midIndices) {
    const hop = buildWaterTransitHopForSlot(slotIdx, waterTollBps, ctx);
    if (hop) hops.push(hop);
  }
  return hops;
}

function buildWaterPathBetweenCities(
  seller: SettlementCityInput,
  buyer: SettlementCityInput,
  waterSearch: WaterSearchResult,
  ctx: FreightRoutingContext,
): ResolvedFreightPath | undefined {
  const sellerDock = getCityPrimaryDockId(seller);
  const buyerDock = getCityPrimaryDockId(buyer);
  const sellerSlotIdx = ctx.riverSlotIndex.get(seller.slotId);
  const buyerSlotIdx = ctx.riverSlotIndex.get(buyer.slotId);
  const baseDist = buyerSlotIdx !== undefined ? waterSearch.dist[buyerSlotIdx] : undefined;
  if (
    sellerDock === undefined ||
    buyerDock === undefined ||
    sellerSlotIdx === undefined ||
    buyerSlotIdx === undefined ||
    baseDist === undefined ||
    baseDist >= COST_INF
  ) {
    return undefined;
  }
  const discountBps = ctx.config.money.freight.waterwayDiscountBps;
  return {
    totalCostBps: baseDist + discountBps,
    modePriority: MODE_PRIORITY.waterway ?? 5,
    tieKey: `waterway:${seller.cityId}:${buyer.cityId}`,
    mode: 'waterway',
    retainBps: BPS_SCALE - discountBps,
    originPort: {
      cityId: seller.cityId,
      portKey: formatHubPortKey('riverPort', sellerDock),
      kind: 'riverPort',
      facilityId: sellerDock,
    },
    destinationPort: {
      cityId: buyer.cityId,
      portKey: formatHubPortKey('riverPort', buyerDock),
      kind: 'riverPort',
      facilityId: buyerDock,
    },
    hops: collectWaterTransitHops(sellerSlotIdx, buyerSlotIdx, waterSearch, ctx),
  };
}

/** 预构建的地区货运选路上下文（单次结算内所有货类共享）。 */
export interface FreightRoutingContext {
  readonly regionId: string;
  readonly config: BalanceConfig;
  readonly cities: readonly SettlementCityInput[];
  readonly citiesById: ReadonlyMap<string, SettlementCityInput>;
  readonly cityBySlot: ReadonlyMap<string, SettlementCityInput>;
  readonly connectedSetsByCity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly borderPairs: readonly SettlementBorderPairInput[];
  readonly riverBySlot: ReadonlyMap<string, SettlementRiverSlotEntry>;
  readonly riverSlots: readonly string[];
  readonly riverSlotIndex: ReadonlyMap<string, number>;
  readonly riverNeighbors: readonly (readonly number[])[];
  readonly highwayGraph: LandModeGraph;
  readonly railGraph: LandModeGraph;
  readonly highwaySearches: Map<string, LandSearchState>;
  readonly railSearches: Map<string, LandSearchState>;
  readonly waterSearches: Map<string, WaterSearchResult>;
  readonly regionalPathCache: Map<string, ResolvedFreightPath | null>;
}

function buildRiverSlotIndex(riverBySlot: ReadonlyMap<string, SettlementRiverSlotEntry>): {
  readonly riverSlots: readonly string[];
  readonly riverSlotIndex: ReadonlyMap<string, number>;
  readonly riverNeighbors: readonly (readonly number[])[];
} {
  const riverSlots = [...riverBySlot.keys()].sort();
  const riverSlotIndex = new Map<string, number>();
  for (let i = 0; i < riverSlots.length; i++) {
    const slotId = riverSlots[i];
    if (slotId !== undefined) riverSlotIndex.set(slotId, i);
  }
  const riverNeighbors = riverSlots.map((slotId) => {
    const out: number[] = [];
    for (const nextSlot of riverBySlot.get(slotId)?.neighbors ?? []) {
      const idx = riverSlotIndex.get(nextSlot);
      if (idx !== undefined) out.push(idx);
    }
    return out;
  });
  return { riverSlots, riverSlotIndex, riverNeighbors };
}

/** 构造一次地区结算复用的选路上下文。 */
export function createFreightRoutingContext(
  regionId: string,
  cities: readonly SettlementCityInput[],
  borderPairs: readonly SettlementBorderPairInput[],
  riverSlotEntries: readonly SettlementRiverSlotEntry[],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): FreightRoutingContext {
  const sortedCities = [...cities].sort((a, b) => a.cityId.localeCompare(b.cityId));
  const citiesById = new Map<string, SettlementCityInput>();
  const cityBySlot = new Map<string, SettlementCityInput>();
  const connectedSetsByCity = new Map<string, ReadonlySet<string>>();
  for (const c of sortedCities) {
    citiesById.set(c.cityId, c);
    cityBySlot.set(c.slotId, c);
    connectedSetsByCity.set(c.cityId, new Set(c.connectedPortKeys));
  }
  const riverBySlot = new Map<string, SettlementRiverSlotEntry>();
  for (const e of riverSlotEntries) riverBySlot.set(e.slotId, e);
  const { riverSlots, riverSlotIndex, riverNeighbors } = buildRiverSlotIndex(riverBySlot);

  const highwayGraph = buildLandModeGraph(
    'highway',
    citiesById,
    connectedSetsByCity,
    borderPairs,
    config,
  );
  const railGraph = buildLandModeGraph(
    'rail',
    citiesById,
    connectedSetsByCity,
    borderPairs,
    config,
  );
  return {
    regionId,
    config,
    cities: sortedCities,
    citiesById,
    cityBySlot,
    connectedSetsByCity,
    borderPairs,
    riverBySlot,
    riverSlots,
    riverSlotIndex,
    riverNeighbors,
    highwayGraph,
    railGraph,
    highwaySearches: new Map(),
    railSearches: new Map(),
    waterSearches: new Map(),
    regionalPathCache: new Map(),
  };
}

function getLandSearch(
  ctx: FreightRoutingContext,
  kind: BorderPortKind,
  seller: SettlementCityInput,
): LandSearchState {
  const cache = kind === 'rail' ? ctx.railSearches : ctx.highwaySearches;
  let search = cache.get(seller.cityId);
  if (!search) {
    search = runLandSearchFromCity(kind === 'rail' ? ctx.railGraph : ctx.highwayGraph, seller);
    cache.set(seller.cityId, search);
  }
  return search;
}

function getWaterSearch(
  ctx: FreightRoutingContext,
  seller: SettlementCityInput,
): WaterSearchResult {
  let search = ctx.waterSearches.get(seller.cityId);
  if (!search) {
    search = runWaterSearchFromSlot(seller.slotId, cityOriginCost(seller), ctx);
    ctx.waterSearches.set(seller.cityId, search);
  }
  return search;
}

function findBestLandPathToCityMain(
  ctx: FreightRoutingContext,
  kind: BorderPortKind,
  seller: SettlementCityInput,
  targetCityId: string,
): ResolvedFreightPath | undefined {
  const graph = kind === 'rail' ? ctx.railGraph : ctx.highwayGraph;
  const search = getLandSearch(ctx, kind, seller);
  let best: ResolvedFreightPath | undefined;
  for (const node of graph.nodes) {
    if (node.cityId !== targetCityId || !node.connectedToMain) continue;
    const cand = reconstructLandPath(graph, search, node.id, 0, {
      retainBps: BPS_SCALE,
      modePriority: MODE_PRIORITY[kind] ?? 1,
      tieKey: `${kind}:${seller.cityId}:${targetCityId}:${node.portKey}`,
      destinationPort: {
        cityId: targetCityId,
        portKey: node.portKey,
        kind,
        pairId: node.pairId,
      },
    });
    best = pickBetterPath(best, cand);
  }
  return best;
}

/** 查询本地区内 `sellerId -> buyerId` 的最低代价路径（综合公路、铁路、水运自动降级）。 */
export function findBestRegionalPath(
  ctx: FreightRoutingContext,
  sellerId: string,
  buyerId: string,
): ResolvedFreightPath | undefined {
  if (sellerId === buyerId) return undefined;
  const key = `${sellerId}|${buyerId}`;
  const cached = ctx.regionalPathCache.get(key);
  if (cached !== undefined) return cached ?? undefined;
  const seller = ctx.citiesById.get(sellerId);
  const buyer = ctx.citiesById.get(buyerId);
  if (!seller || !buyer) return undefined;

  let best: ResolvedFreightPath | undefined;
  best = pickBetterPath(best, findBestLandPathToCityMain(ctx, 'rail', seller, buyerId));
  best = pickBetterPath(best, findBestLandPathToCityMain(ctx, 'highway', seller, buyerId));
  if (hasActiveDock(seller) && hasActiveDock(buyer)) {
    best = pickBetterPath(
      best,
      buildWaterPathBetweenCities(seller, buyer, getWaterSearch(ctx, seller), ctx),
    );
  }
  ctx.regionalPathCache.set(key, best ?? null);
  return best;
}

function expandRegionalComponentBfs(
  ctx: FreightRoutingContext,
  startCityId: string,
  visited: Set<string>,
): string[] {
  const comp: string[] = [];
  const queue: string[] = [startCityId];
  visited.add(startCityId);
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++] ?? '';
    comp.push(cur);
    for (const other of ctx.cities) {
      if (visited.has(other.cityId)) continue;
      if (
        findBestRegionalPath(ctx, cur, other.cityId) !== undefined ||
        findBestRegionalPath(ctx, other.cityId, cur) !== undefined
      ) {
        visited.add(other.cityId);
        queue.push(other.cityId);
      }
    }
  }
  return comp.sort();
}

/** 按“本地区内公路、铁路或水运任一可达”划分无向连通分量（返回排序后的城市 ID 分组）。 */
export function partitionRegionalComponents(ctx: FreightRoutingContext): string[][] {
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const city of ctx.cities) {
    if (!visited.has(city.cityId)) {
      components.push(expandRegionalComponentBfs(ctx, city.cityId, visited));
    }
  }
  return components;
}

/** 统计水运连通的有码头城市对（用于 `region_result.links`）。 */
export function listWaterwayConnectedPairs(ctx: FreightRoutingContext): [string, string][] {
  const dockCities = ctx.cities.filter(hasActiveDock);
  const pairs: [string, string][] = [];
  for (let i = 0; i < dockCities.length; i++) {
    const a = dockCities[i];
    if (!a) continue;
    const search = getWaterSearch(ctx, a);
    for (let j = i + 1; j < dockCities.length; j++) {
      const b = dockCities[j];
      if (!b) continue;
      const bIdx = ctx.riverSlotIndex.get(b.slotId);
      if (bIdx !== undefined && (search.dist[bIdx] ?? COST_INF) < COST_INF) {
        pairs.push([a.cityId, b.cityId]);
      }
    }
  }
  return pairs;
}

function buildDirectOwnHubPath(
  seller: SettlementCityInput,
  hub: SettlementHubFacility,
  discountBps: number,
): ResolvedFreightPath {
  const portKey = formatHubPortKey(hub.subtype, hub.facilityId);
  const mode: RegionResultTransitMode = hub.subtype === 'riverPort' ? 'waterway' : 'air';
  return {
    totalCostBps: cityOriginCost(seller) + discountBps,
    modePriority: MODE_PRIORITY[hub.subtype] ?? 4,
    tieKey: `own:${hub.subtype}:${seller.cityId}:${portKey}`,
    mode,
    retainBps: BPS_SCALE - discountBps,
    originPort: {
      cityId: seller.cityId,
      portKey,
      kind: hub.subtype,
      facilityId: hub.facilityId,
    },
    hops: [],
  };
}

function buildBorrowedHubExportPath(
  ctx: FreightRoutingContext,
  seller: SettlementCityInput,
  host: SettlementCityInput,
  hub: SettlementHubFacility,
  exitDiscountBps: number,
): ResolvedFreightPath | undefined {
  const reach = findBestRegionalPath(ctx, seller.cityId, host.cityId);
  if (!reach) return undefined;
  const gwTollBps = ctx.config.money.freight.tollRateBps.exportGateway;
  const hubPortKey = formatHubPortKey(hub.subtype, hub.facilityId);
  const retainBps = mulDivFloor(reach.retainBps, BPS_SCALE - exitDiscountBps, BPS_SCALE);
  const extraDiscount = BPS_SCALE - retainBps - (BPS_SCALE - reach.retainBps);
  const inPortKey = reach.destinationPort?.portKey ?? hubPortKey;
  const hostHop: RouteTransitHop = {
    cityId: host.cityId,
    fromPortKey: inPortKey,
    toPortKey: hubPortKey,
    mode: reach.mode,
    tollRateBps: gwTollBps,
    recordTransitFlow: reach.mode === 'highway',
    portKind: hub.subtype,
    facilityId: hub.facilityId,
  };
  return {
    totalCostBps: reach.totalCostBps + gwTollBps + Math.max(0, extraDiscount),
    modePriority: MODE_PRIORITY[hub.subtype] ?? 4,
    tieKey: `borrow:${hub.subtype}:${seller.cityId}:${host.cityId}:${hubPortKey}`,
    mode: reach.mode,
    retainBps,
    originPort: reach.originPort,
    hops: [...reach.hops, hostHop],
  };
}

function buildOwnGatewayPath(
  seller: SettlementCityInput,
  bp: SettlementBorderPairInput,
  portKey: string,
): ResolvedFreightPath {
  return {
    totalCostBps: cityOriginCost(seller),
    modePriority: MODE_PRIORITY[bp.kind] ?? 1,
    tieKey: `gw:${bp.kind}:${seller.cityId}:${portKey}`,
    mode: bp.kind,
    retainBps: BPS_SCALE,
    originPort: { cityId: seller.cityId, portKey, kind: bp.kind, pairId: bp.pairId },
    hops: [],
    ...(bp.targetRegionName ? { targetRegionName: bp.targetRegionName } : {}),
  };
}

function mergeBorrowedGatewayHostHop(
  path: ResolvedFreightPath,
  hostCityId: string,
  bp: SettlementBorderPairInput,
  portKey: string,
  gwTollBps: number,
): ResolvedFreightPath {
  const hops = [...path.hops];
  const lastIdx = hops.length - 1;
  const lastHop = lastIdx >= 0 ? hops[lastIdx] : undefined;
  if (lastHop?.cityId === hostCityId && lastHop.toPortKey === portKey) {
    hops[lastIdx] = {
      ...lastHop,
      tollRateBps: gwTollBps,
      portKind: bp.kind,
      pairId: bp.pairId,
    };
    return {
      ...path,
      totalCostBps: path.totalCostBps - lastHop.tollRateBps + gwTollBps,
      hops,
    };
  }
  hops.push({
    cityId: hostCityId,
    fromPortKey: portKey,
    toPortKey: portKey,
    mode: bp.kind,
    tollRateBps: gwTollBps,
    recordTransitFlow: false,
    portKind: bp.kind,
    pairId: bp.pairId,
  });
  return {
    ...path,
    totalCostBps: path.totalCostBps + gwTollBps,
    hops,
  };
}

function evaluateBorrowedGatewayPath(
  ctx: FreightRoutingContext,
  seller: SettlementCityInput,
  host: SettlementCityInput,
  bp: SettlementBorderPairInput,
  portKey: string,
): ResolvedFreightPath | undefined {
  const graph = bp.kind === 'rail' ? ctx.railGraph : ctx.highwayGraph;
  const gwNodeId = graph.nodeByCityPort.get(cityPortMapKey(host.cityId, portKey));
  if (gwNodeId === undefined) return undefined;
  const basePath = reconstructLandPath(graph, getLandSearch(ctx, bp.kind, seller), gwNodeId, 0, {
    retainBps: BPS_SCALE,
    modePriority: MODE_PRIORITY[bp.kind] ?? 1,
    tieKey: `gw:${bp.kind}:${seller.cityId}:${host.cityId}:${portKey}`,
    ...(bp.targetRegionName ? { targetRegionName: bp.targetRegionName } : {}),
  });
  if (!basePath) return undefined;
  return mergeBorrowedGatewayHostHop(
    basePath,
    host.cityId,
    bp,
    portKey,
    ctx.config.money.freight.tollRateBps.exportGateway,
  );
}

function evaluateGatewayExportCandidate(
  ctx: FreightRoutingContext,
  seller: SettlementCityInput,
  bp: SettlementBorderPairInput,
): ResolvedFreightPath | undefined {
  const host = ctx.citiesById.get(bp.cityAId);
  if (!host) return undefined;
  const portKey = formatBorderPortKey(bp.pairId, bp.kind);
  if (host.cityId === seller.cityId) {
    return ctx.connectedSetsByCity.get(host.cityId)?.has(portKey)
      ? buildOwnGatewayPath(seller, bp, portKey)
      : undefined;
  }
  return evaluateBorrowedGatewayPath(ctx, seller, host, bp, portKey);
}

function listHostExportHubs(host: SettlementCityInput): SettlementHubFacility[] {
  const hubs: SettlementHubFacility[] = [...host.facilities];
  const primaryDock = getCityPrimaryDockId(host);
  if (primaryDock !== undefined && !hubs.some((h) => h.subtype === 'riverPort')) {
    hubs.push({ facilityId: primaryDock, subtype: 'riverPort' });
  }
  return hubs;
}

function evaluateHostHubExports(
  ctx: FreightRoutingContext,
  seller: SettlementCityInput,
  host: SettlementCityInput,
  tier: 'national' | 'foreign',
  category: MarketCommodityKey,
): ResolvedFreightPath | undefined {
  let best: ResolvedFreightPath | undefined;
  for (const hub of listHostExportHubs(host)) {
    if (!isHubAllowedForExport(tier, hub.subtype, category)) continue;
    const discount = hubDiscountBps(hub.subtype, ctx.config);
    const cand =
      host.cityId === seller.cityId
        ? buildDirectOwnHubPath(seller, hub, discount)
        : buildBorrowedHubExportPath(ctx, seller, host, hub, discount);
    best = pickBetterPath(best, cand);
  }
  return best;
}

function isHubAllowedForExport(
  tier: 'national' | 'foreign',
  subtype: SettlementHubSubtype,
  category: MarketCommodityKey,
): boolean {
  if (tier === 'foreign') {
    if (subtype === 'internationalAirport') return true;
    return subtype === 'internationalPort' && category !== 'officeService';
  }
  if (subtype === 'riverPort' || subtype === 'internationalAirport') return true;
  return subtype === 'domesticAirport' && DOMESTIC_AIRPORT_CATEGORIES.has(category);
}

function hubDiscountBps(subtype: SettlementHubSubtype, config: BalanceConfig): number {
  if (subtype === 'riverPort') return config.money.freight.waterwayDiscountBps;
  if (subtype === 'internationalPort') return config.money.freight.portDiscountBps;
  return config.money.freight.airportDiscountBps;
}

/**
 * 查询卖家到指定外部市场档（全国 3★+ / 外国 4★）的最低代价合法出口路径。
 */
export function findBestExportPath(
  ctx: FreightRoutingContext,
  sellerId: string,
  tier: 'national' | 'foreign',
  category: MarketCommodityKey,
): ResolvedFreightPath | undefined {
  const seller = ctx.citiesById.get(sellerId);
  if (!seller) return undefined;
  let best: ResolvedFreightPath | undefined;

  if (tier === 'national') {
    for (const bp of ctx.borderPairs) {
      if (bp.isGateway) {
        best = pickBetterPath(best, evaluateGatewayExportCandidate(ctx, seller, bp));
      }
    }
  }
  for (const host of ctx.cities) {
    best = pickBetterPath(best, evaluateHostHubExports(ctx, seller, host, tier, category));
  }
  return best;
}

/** 找出与本城经地区内两边接好的高速或铁路直接相连的邻居城 ID 集合（去重）。 */
export function listDirectLandNeighborIds(
  ctx: FreightRoutingContext,
  cityId: string,
): readonly string[] {
  const neighbors = new Set<string>();
  for (const bp of ctx.borderPairs) {
    if (bp.isGateway || !bp.cityBId) continue;
    if (bp.cityAId === cityId && ctx.citiesById.has(bp.cityBId)) {
      neighbors.add(bp.cityBId);
    } else if (bp.cityBId === cityId && ctx.citiesById.has(bp.cityAId)) {
      neighbors.add(bp.cityAId);
    }
  }
  return [...neighbors].sort();
}
