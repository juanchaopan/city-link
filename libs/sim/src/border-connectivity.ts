/**
 * 主路网连通分片、边界接口“接好”判定、纯穿城走廊、升级不算拆与人口换片两连击（纯整数确定性）。
 *
 * 同时兼容服务端已核数据（`VerifiedCityState`）与客户端状态（`CitySimState`），
 * 供客户端 G2/G2d/D3c 高亮与预览、以及服务端 `city.sync` 核验共用。
 */

import type {
  BorderPortHead,
  BorderPortKind,
  EdgeDirection,
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { getBorderTileIndex } from './border-rules';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { crossingDiagonal } from './rail-network';
import { ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import { listRailSegments, listRoadSegments, SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';

const TILE_KEY_SPAN = 0x10000;

/** 供边界连通计算使用的道路段精简输入（兼容 `SyncRoadSegment` 与 `RoadSegmentView`）。 */
export interface BorderRoadSegmentInput {
  readonly id: number;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly tiles: readonly number[];
  readonly status?: ObjectStatus;
}

/** 供边界连通计算使用的铁路段精简输入（兼容 `SyncRailSegment`）。 */
export interface BorderRailSegmentInput {
  readonly id: number;
  readonly tiles: readonly number[];
  readonly status?: ObjectStatus;
}

/** 供边界连通计算使用的设施精简输入（兼容 `SyncFacilityObject`）。 */
export type BorderFacilityInput = Pick<
  SyncFacilityObject,
  'id' | 'kind' | 'subtype' | 'anchorX' | 'anchorY' | 'width' | 'depth' | 'status'
>;

/** 供主路网人口统计使用的建筑精简输入（兼容 `SyncBuilding`）。 */
export type BorderBuildingInput = Pick<
  SyncBuilding,
  'type' | 'anchorX' | 'anchorY' | 'width' | 'depth' | 'doorRoadId' | 'residentsByEdu' | 'status'
>;

/** 计算主路网连通分片与人口分布的输入。 */
export interface MainRoadComponentsInput {
  readonly roads: readonly BorderRoadSegmentInput[];
  readonly buildings: readonly BorderBuildingInput[];
  /** 可选：正在拆除等需排除的道路段编号集合。 */
  readonly excludedRoadIds?: ReadonlySet<number>;
  /** 是否把 `constructing` 状态普通路计入连通（用于新建方案合入预判，默认 `false`）。 */
  readonly includeConstructingRoads?: boolean;
}

/** 主路网连通分片与人口分布输出。 */
export interface MainRoadComponentsResult {
  /** 普通路面格索引 → 1-based 分片编号。 */
  readonly componentByTile: ReadonlyMap<number, number>;
  /** 普通道路段编号 → 1-based 分片编号。 */
  readonly componentByRoadId: ReadonlyMap<number, number>;
  /** 分片编号 → 该片在用住宅总人口。 */
  readonly componentPopulation: ReadonlyMap<number, number>;
  /** 全城挂靠在路网上的住宅总人口。 */
  readonly totalPopulation: number;
  /** 各片中的最大人口值。 */
  readonly maxPopulation: number;
  /** 主片编号集合（总人口为 0 时包含所有非空路网片；否则包含所有人口等于 `maxPopulation` 的并列片）。 */
  readonly mainComponentIds: ReadonlySet<number>;
  /** 全部主片普通路面格索引（升序，供客户端 G2/G2d/D3c 描淡金光高亮）。 */
  readonly mainComponentTiles: readonly number[];
}

/** 单个边界接口的连通查询描述。 */
export interface BorderPortConnectivityQuery {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly kind: BorderPortKind;
  /** 对侧（邻居）是否在该接口有线头/设施（`head !== 'none'`）。 */
  readonly neighborHasHead: boolean;
  /** 对侧（邻居）是否已在邻居城内接好（用于纯穿城走廊有效锚点判定）。 */
  readonly neighborMatched: boolean;
}

/** 批量判定某城全部边界接口是否“接好”的输入。 */
export interface EvaluateBorderPortMatchInput {
  readonly roads: readonly BorderRoadSegmentInput[];
  readonly rails: readonly BorderRailSegmentInput[];
  readonly objects: readonly BorderFacilityInput[];
  readonly buildings: readonly BorderBuildingInput[];
  readonly ports: readonly BorderPortConnectivityQuery[];
  /** 可选：预计算好的主路网分片结果（避免重复计算）。 */
  readonly mainRoadComponents?: MainRoadComponentsResult;
  readonly excludedRoadIds?: ReadonlySet<number>;
  readonly excludedRailIds?: ReadonlySet<number>;
  readonly excludedObjectIds?: ReadonlySet<number>;
  /** 是否将 `constructing` 状态的道路/铁路/设施计入（用于开工合入方案预判，默认 `false`）。 */
  readonly includeConstructing?: boolean;
}

/** 单个边界接口的接好方式。 */
export type BorderPortMatchReason = 'main_net' | 'through_corridor' | 'none';

/** 单个边界接口的连通判定结果。 */
export interface BorderPortMatchItem {
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly kind: BorderPortKind;
  /** 本城物理路网/铁路网/设施上识别到的本侧线头形态。 */
  readonly detectedHead: BorderPortHead;
  /** 是否通过匝道/立交或贴路货运站直连本城主片普通路网。 */
  readonly connectedToMain: boolean;
  /** 是否通过纯穿城走廊连到本城另一个对侧已接好的同种接口。 */
  readonly connectedViaCorridor: boolean;
  /** 本接口沿干线/匝道/货运站可达的全部普通路网分片编号（升序）。 */
  readonly connectedNormalComponentIds: readonly number[];
  /** 本次拓扑检查是否接好（`connectedToMain || connectedViaCorridor`）。 */
  readonly matched: boolean;
  readonly matchReason: BorderPortMatchReason;
}

/** 全城边界接口接好判定输出。 */
export interface EvaluateBorderPortMatchResult {
  readonly mainRoadComponents: MainRoadComponentsResult;
  readonly ports: readonly BorderPortMatchItem[];
}

/** 人口换片两连击判定输入。 */
export interface SplitStrikesInput {
  /** 本次同步前接口是否处于 `matched === true`。 */
  readonly prevMatched: boolean;
  /** 此前已累计的连续换片次数。 */
  readonly prevSplitStrikes: number;
  /** 本次拓扑判定是否已连到主片或纯穿城走廊。 */
  readonly currentlyMatched: boolean;
  /** 本次拓扑判定中该接口仍可达的普通路网分片编号（为空表示已物理拆断）。 */
  readonly connectedNormalComponentIds: readonly number[];
  /** 各普通路网分片人口表。 */
  readonly componentPopulation: ReadonlyMap<number, number>;
  /** 全城最大分片人口（主片人口）。 */
  readonly maxPopulation: number;
  readonly config?: BalanceConfig;
}

/** 人口换片两连击判定输出。 */
export interface SplitStrikesResult {
  readonly matched: boolean;
  readonly splitStrikes: number;
  readonly populationSplitDetected: boolean;
}

function isIncludedByStatus(
  status: ObjectStatus | undefined,
  includeConstructing: boolean,
): boolean {
  if (status === undefined) return true;
  if (status === 'demolishing') return false;
  if (status === 'constructing') return includeConstructing;
  return true;
}

function isNormalRoadOperational(
  road: BorderRoadSegmentInput,
  excludedRoadIds: ReadonlySet<number> | undefined,
  includeConstructing: boolean,
): boolean {
  if (road.grade === 'highway' || road.elevated) return false;
  if (excludedRoadIds?.has(road.id)) return false;
  return isIncludedByStatus(road.status, includeConstructing);
}

function isInGridBounds(x: number, y: number): boolean {
  return x >= 0 && x < SIM_MAP_SIZE && y >= 0 && y < SIM_MAP_SIZE;
}

function expandNormalRoadNeighbors(
  cur: number,
  compId: number,
  state: {
    readonly roadMask: Uint8Array;
    readonly compGrid: Int32Array;
    readonly queue: Int32Array;
    tail: number;
  },
): void {
  const cx = tileXOf(cur);
  const cy = tileYOf(cur);
  for (let d = 0; d < 8; d++) {
    const nx = cx + (ROAD_DIR8_DX[d] ?? 0);
    const ny = cy + (ROAD_DIR8_DY[d] ?? 0);
    if (!isInGridBounds(nx, ny)) continue;
    const nTile = tileIndexOf(nx, ny);
    if (state.roadMask[nTile] === 1 && state.compGrid[nTile] === 0) {
      state.compGrid[nTile] = compId;
      state.queue[state.tail++] = nTile;
    }
  }
}

function bfsNormalRoadComponent(
  startTile: number,
  compId: number,
  roadMask: Uint8Array,
  compGrid: Int32Array,
  queue: Int32Array,
): void {
  const state = { roadMask, compGrid, queue, tail: 0 };
  let head = 0;
  compGrid[startTile] = compId;
  queue[state.tail++] = startTile;
  while (head < state.tail) {
    expandNormalRoadNeighbors(queue[head++] ?? 0, compId, state);
  }
}

function scanBuildingPerimeterRoadComponent(
  building: BorderBuildingInput,
  compGrid: Int32Array,
): number {
  const { anchorX, anchorY, width, depth } = building;
  const checkTile = (x: number, y: number): number => {
    if (x < 0 || x >= SIM_MAP_SIZE || y < 0 || y >= SIM_MAP_SIZE) return 0;
    return compGrid[tileIndexOf(x, y)] ?? 0;
  };
  for (let dx = 0; dx < width; dx++) {
    const top = checkTile(anchorX + dx, anchorY - 1);
    if (top > 0) return top;
    const bottom = checkTile(anchorX + dx, anchorY + depth);
    if (bottom > 0) return bottom;
  }
  for (let dy = 0; dy < depth; dy++) {
    const left = checkTile(anchorX - 1, anchorY + dy);
    if (left > 0) return left;
    const right = checkTile(anchorX + width, anchorY + dy);
    if (right > 0) return right;
  }
  return 0;
}

function accumulateBuildingPopulations(
  buildings: readonly BorderBuildingInput[],
  componentByRoadId: ReadonlyMap<number, number>,
  compGrid: Int32Array,
  componentPopulation: Map<number, number>,
): number {
  let totalPopulation = 0;
  for (const b of buildings) {
    if (b.type !== 'residential') continue;
    if (b.status === 'constructing' || b.status === 'demolishing') continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    if (pop <= 0) continue;
    const compId =
      (b.doorRoadId > 0 ? componentByRoadId.get(b.doorRoadId) : undefined) ??
      scanBuildingPerimeterRoadComponent(b, compGrid);
    if (compId > 0) {
      componentPopulation.set(compId, (componentPopulation.get(compId) ?? 0) + pop);
      totalPopulation += pop;
    }
  }
  return totalPopulation;
}

function buildNormalRoadTileMaps(
  roads: readonly BorderRoadSegmentInput[],
  excludedRoadIds: ReadonlySet<number> | undefined,
  includeConstructing: boolean,
): {
  readonly roadMask: Uint8Array;
  readonly activeRoads: readonly BorderRoadSegmentInput[];
  readonly uniqueRoadTiles: readonly number[];
} {
  const roadMask = new Uint8Array(SIM_TILE_COUNT);
  const activeRoads: BorderRoadSegmentInput[] = [];
  for (const road of roads) {
    if (!isNormalRoadOperational(road, excludedRoadIds, includeConstructing)) continue;
    activeRoads.push(road);
    for (const tile of road.tiles) {
      if (tile >= 0 && tile < SIM_TILE_COUNT) roadMask[tile] = 1;
    }
  }
  const uniqueRoadTiles: number[] = [];
  for (let tile = 0; tile < SIM_TILE_COUNT; tile++) {
    if (roadMask[tile] === 1) uniqueRoadTiles.push(tile);
  }
  return { roadMask, activeRoads, uniqueRoadTiles };
}

function resolveMainComponents(
  componentPopulation: ReadonlyMap<number, number>,
  totalPopulation: number,
  componentCount: number,
): { readonly maxPopulation: number; readonly mainComponentIds: Set<number> } {
  let maxPopulation = 0;
  for (const pop of componentPopulation.values()) {
    if (pop > maxPopulation) maxPopulation = pop;
  }
  const mainComponentIds = new Set<number>();
  for (let cid = 1; cid <= componentCount; cid++) {
    if (totalPopulation === 0 || (componentPopulation.get(cid) ?? 0) === maxPopulation) {
      mainComponentIds.add(cid);
    }
  }
  return { maxPopulation, mainComponentIds };
}

function buildRoadComponentIndexMaps(
  uniqueRoadTiles: readonly number[],
  activeRoads: readonly BorderRoadSegmentInput[],
  compGrid: Int32Array,
  componentCount: number,
): {
  readonly componentByTile: Map<number, number>;
  readonly componentByRoadId: Map<number, number>;
  readonly componentPopulation: Map<number, number>;
} {
  const componentByTile = new Map<number, number>();
  for (const tile of uniqueRoadTiles) {
    componentByTile.set(tile, compGrid[tile] ?? 0);
  }
  const componentByRoadId = new Map<number, number>();
  for (const road of activeRoads) {
    const firstTile = road.tiles[0];
    const cid = firstTile !== undefined ? (compGrid[firstTile] ?? 0) : 0;
    if (cid > 0) componentByRoadId.set(road.id, cid);
  }
  const componentPopulation = new Map<number, number>();
  for (let cid = 1; cid <= componentCount; cid++) componentPopulation.set(cid, 0);
  return { componentByTile, componentByRoadId, componentPopulation };
}

/**
 * 基于在用普通道路按 8 方向邻接划分连通分量，按在用住宅人口判定主路网片。
 *
 * - 全城挂靠路网总人口为 0 时，全部非空普通路网片均视为主片；
 * - 否则人口等于最大值的所有并列片均为主片。
 */
export function findMainRoadComponents(input: MainRoadComponentsInput): MainRoadComponentsResult {
  const includeConstructing = input.includeConstructingRoads ?? false;
  const { roadMask, activeRoads, uniqueRoadTiles } = buildNormalRoadTileMaps(
    input.roads,
    input.excludedRoadIds,
    includeConstructing,
  );
  const compGrid = new Int32Array(SIM_TILE_COUNT);
  const queue = new Int32Array(Math.max(1, uniqueRoadTiles.length));
  let componentCount = 0;
  for (const tile of uniqueRoadTiles) {
    if (compGrid[tile] !== 0) continue;
    componentCount += 1;
    bfsNormalRoadComponent(tile, componentCount, roadMask, compGrid, queue);
  }

  const { componentByTile, componentByRoadId, componentPopulation } = buildRoadComponentIndexMaps(
    uniqueRoadTiles,
    activeRoads,
    compGrid,
    componentCount,
  );
  const totalPopulation = accumulateBuildingPopulations(
    input.buildings,
    componentByRoadId,
    compGrid,
    componentPopulation,
  );
  const { maxPopulation, mainComponentIds } = resolveMainComponents(
    componentPopulation,
    totalPopulation,
    componentCount,
  );
  const mainComponentTiles = uniqueRoadTiles.filter((tile) =>
    mainComponentIds.has(compGrid[tile] ?? 0),
  );
  return {
    componentByTile,
    componentByRoadId,
    componentPopulation,
    totalPopulation,
    maxPopulation,
    mainComponentIds,
    mainComponentTiles,
  };
}

/** 从客户端 `CitySimState` 直接计算主路网连通分片与高亮格集合。 */
export function findMainRoadComponentsFromState(
  state: CitySimState,
  includeConstructingRoads = false,
): MainRoadComponentsResult {
  return findMainRoadComponents({
    roads: listRoadSegments(state),
    buildings: Array.from(state.buildings.values()),
    includeConstructingRoads,
  });
}

/** 小规模并查集（用于高速网与铁路网连通分片）。 */
class DisjointSet {
  private readonly parent: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while ((this.parent[root] ?? root) !== root) {
      root = this.parent[root] ?? root;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur] ?? root;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

function forEachFacilityContactTile(
  fac: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  includeInterior: boolean,
  visit: (tile: number) => void,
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
      if (!includeInterior && !outX && !outY) continue;
      visit(tileIndexOf(x, y));
    }
  }
}

function isBridgeFacility(fac: BorderFacilityInput): boolean {
  return (
    fac.kind === 'transport_facility' && (fac.subtype === 'ramp' || fac.subtype === 'interchange')
  );
}

function isRailFreightStationFacility(fac: BorderFacilityInput): boolean {
  return (
    fac.kind === 'transport_facility' &&
    (fac.subtype === 'rail_freight_station' || fac.subtype === 'railFreightStation')
  );
}

interface TrunkNetworkGraph {
  readonly uf: DisjointSet;
  readonly tileToTrunkNode: ReadonlyMap<number, number>;
  readonly tileToBridgeNode: ReadonlyMap<number, number>;
  readonly normalComponentsByRoot: ReadonlyMap<number, ReadonlySet<number>>;
}

function edgeKey(a: number, b: number): number {
  return a < b ? a * TILE_KEY_SPAN + b : b * TILE_KEY_SPAN + a;
}

function unionSameLayerSegment(
  tiles: readonly number[],
  nodeIdx: number,
  tileOwner: Map<number, number>,
  edgeOwner: Map<number, number>,
  uf: DisjointSet,
): void {
  for (const tile of tiles) {
    const prev = tileOwner.get(tile);
    if (prev === undefined) tileOwner.set(tile, nodeIdx);
    else uf.union(prev, nodeIdx);
  }
  for (let i = 1; i < tiles.length; i++) {
    const a = tiles[i - 1] ?? 0;
    const b = tiles[i] ?? 0;
    edgeOwner.set(edgeKey(a, b), nodeIdx);
    const cross = crossingDiagonal(a, b);
    const crossOwner = cross ? edgeOwner.get(edgeKey(cross[0], cross[1])) : undefined;
    if (crossOwner !== undefined) uf.union(crossOwner, nodeIdx);
  }
}

interface EndpointSpec {
  readonly tile: number;
  readonly dx: number;
  readonly dy: number;
  readonly nodeIdx: number;
}

function collectSegmentEndpoints(tiles: readonly number[], nodeIdx: number): EndpointSpec[] {
  const len = tiles.length;
  if (len === 0) return [];
  const first = tiles[0] ?? 0;
  if (len === 1) return [{ tile: first, dx: 0, dy: 0, nodeIdx }];
  const second = tiles[1] ?? 0;
  const last = tiles[len - 1] ?? 0;
  const beforeLast = tiles[len - 2] ?? 0;
  return [
    {
      tile: first,
      dx: tileXOf(first) - tileXOf(second),
      dy: tileYOf(first) - tileYOf(second),
      nodeIdx,
    },
    {
      tile: last,
      dx: tileXOf(last) - tileXOf(beforeLast),
      dy: tileYOf(last) - tileYOf(beforeLast),
      nodeIdx,
    },
  ];
}

function indexHighwayEndpoints(highways: readonly BorderRoadSegmentInput[]): {
  readonly byTile: Map<number, EndpointSpec[]>;
  readonly allEndpoints: EndpointSpec[];
} {
  const byTile = new Map<number, EndpointSpec[]>();
  const allEndpoints: EndpointSpec[] = [];
  for (let i = 0; i < highways.length; i++) {
    const seg = highways[i];
    if (!seg) continue;
    for (const ep of collectSegmentEndpoints(seg.tiles, i)) {
      allEndpoints.push(ep);
      const list = byTile.get(ep.tile);
      if (list) list.push(ep);
      else byTile.set(ep.tile, [ep]);
    }
  }
  return { byTile, allEndpoints };
}

function unionSharedTileEndpoints(
  byTile: ReadonlyMap<number, EndpointSpec[]>,
  uf: DisjointSet,
): void {
  for (const list of byTile.values()) {
    const first = list[0];
    if (!first) continue;
    for (let i = 1; i < list.length; i++) {
      const other = list[i];
      if (other) uf.union(first.nodeIdx, other.nodeIdx);
    }
  }
}

function unionAbuttingEndpoint(
  ep: EndpointSpec,
  byTile: ReadonlyMap<number, EndpointSpec[]>,
  uf: DisjointSet,
): void {
  if (ep.dx === 0 && ep.dy === 0) return;
  const nx = tileXOf(ep.tile) + ep.dx;
  const ny = tileYOf(ep.tile) + ep.dy;
  if (!isInGridBounds(nx, ny)) return;
  for (const target of byTile.get(tileIndexOf(nx, ny)) ?? []) {
    if (target.dx === -ep.dx && target.dy === -ep.dy) {
      uf.union(ep.nodeIdx, target.nodeIdx);
    }
  }
}

function linkHighwayEndpoints(highways: readonly BorderRoadSegmentInput[], uf: DisjointSet): void {
  const { byTile, allEndpoints } = indexHighwayEndpoints(highways);
  unionSharedTileEndpoints(byTile, uf);
  for (const ep of allEndpoints) {
    unionAbuttingEndpoint(ep, byTile, uf);
  }
}

function collectNormalComponentsByRoot(
  uf: DisjointSet,
  nodeNormalLinks: readonly (readonly [number, number])[],
): Map<number, Set<number>> {
  const map = new Map<number, Set<number>>();
  for (const [nodeIdx, normalCompId] of nodeNormalLinks) {
    const root = uf.find(nodeIdx);
    let set = map.get(root);
    if (!set) {
      set = new Set<number>();
      map.set(root, set);
    }
    set.add(normalCompId);
  }
  return map;
}

function buildHighwayNetworkGraph(
  input: EvaluateBorderPortMatchInput,
  componentByTile: ReadonlyMap<number, number>,
): TrunkNetworkGraph {
  const includeConstructing = input.includeConstructing ?? false;
  const highways = input.roads.filter(
    (r) =>
      r.grade === 'highway' &&
      !input.excludedRoadIds?.has(r.id) &&
      isIncludedByStatus(r.status, includeConstructing),
  );
  const bridges = input.objects.filter(
    (f) =>
      isBridgeFacility(f) &&
      !input.excludedObjectIds?.has(f.id) &&
      isIncludedByStatus(f.status, includeConstructing),
  );
  const uf = new DisjointSet(highways.length + bridges.length);
  const groundTileOwner = new Map<number, number>();
  const groundEdgeOwner = new Map<number, number>();
  const elevTileOwner = new Map<number, number>();
  const elevEdgeOwner = new Map<number, number>();
  const tileToTrunkNode = new Map<number, number>();

  for (let i = 0; i < highways.length; i++) {
    const seg = highways[i];
    if (!seg) continue;
    if (seg.elevated) unionSameLayerSegment(seg.tiles, i, elevTileOwner, elevEdgeOwner, uf);
    else unionSameLayerSegment(seg.tiles, i, groundTileOwner, groundEdgeOwner, uf);
    for (const tile of seg.tiles) {
      if (!tileToTrunkNode.has(tile)) tileToTrunkNode.set(tile, i);
    }
  }
  linkHighwayEndpoints(highways, uf);

  const tileToBridgeNode = new Map<number, number>();
  const nodeNormalLinks: [number, number][] = [];
  for (let b = 0; b < bridges.length; b++) {
    const fac = bridges[b];
    if (!fac) continue;
    const facNode = highways.length + b;
    forEachFacilityContactTile(fac, true, (tile) => {
      const gOwner = groundTileOwner.get(tile);
      if (gOwner !== undefined) uf.union(facNode, gOwner);
      const eOwner = elevTileOwner.get(tile);
      if (eOwner !== undefined) uf.union(facNode, eOwner);
      if (fac.subtype === 'ramp' && !tileToBridgeNode.has(tile))
        tileToBridgeNode.set(tile, facNode);
      const normalComp = componentByTile.get(tile);
      if (normalComp !== undefined) nodeNormalLinks.push([facNode, normalComp]);
    });
  }
  return {
    uf,
    tileToTrunkNode,
    tileToBridgeNode,
    normalComponentsByRoot: collectNormalComponentsByRoot(uf, nodeNormalLinks),
  };
}

function buildRailNetworkGraph(
  input: EvaluateBorderPortMatchInput,
  componentByTile: ReadonlyMap<number, number>,
): TrunkNetworkGraph {
  const includeConstructing = input.includeConstructing ?? false;
  const rails = input.rails.filter(
    (r) => !input.excludedRailIds?.has(r.id) && isIncludedByStatus(r.status, includeConstructing),
  );
  const stations = input.objects.filter(
    (f) =>
      isRailFreightStationFacility(f) &&
      !input.excludedObjectIds?.has(f.id) &&
      isIncludedByStatus(f.status, includeConstructing),
  );
  const uf = new DisjointSet(rails.length + stations.length);
  const railTileOwner = new Map<number, number>();
  const railEdgeOwner = new Map<number, number>();
  for (let i = 0; i < rails.length; i++) {
    const seg = rails[i];
    if (!seg) continue;
    unionSameLayerSegment(seg.tiles, i, railTileOwner, railEdgeOwner, uf);
  }

  const tileToBridgeNode = new Map<number, number>();
  const nodeNormalLinks: [number, number][] = [];
  for (let s = 0; s < stations.length; s++) {
    const fac = stations[s];
    if (!fac) continue;
    const facNode = rails.length + s;
    forEachFacilityContactTile(fac, true, (tile) => {
      const rOwner = railTileOwner.get(tile);
      if (rOwner !== undefined) uf.union(facNode, rOwner);
      if (!tileToBridgeNode.has(tile)) tileToBridgeNode.set(tile, facNode);
    });
    forEachFacilityContactTile(fac, false, (tile) => {
      const normalComp = componentByTile.get(tile);
      if (normalComp !== undefined) nodeNormalLinks.push([facNode, normalComp]);
    });
  }
  return {
    uf,
    tileToTrunkNode: railTileOwner,
    tileToBridgeNode,
    normalComponentsByRoot: collectNormalComponentsByRoot(uf, nodeNormalLinks),
  };
}

interface RawPortConnectivity {
  readonly query: BorderPortConnectivityQuery;
  readonly detectedHead: BorderPortHead;
  readonly componentRoot: number | null;
  readonly connectedNormalComponentIds: readonly number[];
  readonly connectedToMain: boolean;
}

function inspectSinglePort(
  query: BorderPortConnectivityQuery,
  graph: TrunkNetworkGraph,
  mainComponentIds: ReadonlySet<number>,
): RawPortConnectivity {
  const borderTile = getBorderTileIndex(query.edge, query.cell);
  const trunkNode = graph.tileToTrunkNode.get(borderTile);
  const bridgeNode = graph.tileToBridgeNode.get(borderTile);
  let detectedHead: BorderPortHead = 'none';
  let nodeIdx: number | null = null;
  if (trunkNode !== undefined) {
    detectedHead = query.kind;
    nodeIdx = trunkNode;
  } else if (bridgeNode !== undefined) {
    detectedHead = query.kind === 'highway' ? 'ramp' : 'freight_station';
    nodeIdx = bridgeNode;
  }
  if (nodeIdx === null) {
    return {
      query,
      detectedHead: 'none',
      componentRoot: null,
      connectedNormalComponentIds: [],
      connectedToMain: false,
    };
  }
  const root = graph.uf.find(nodeIdx);
  const normalSet = graph.normalComponentsByRoot.get(root);
  const connectedNormalComponentIds = normalSet ? Array.from(normalSet).sort((a, b) => a - b) : [];
  const connectedToMain = connectedNormalComponentIds.some((cid) => mainComponentIds.has(cid));
  return { query, detectedHead, componentRoot: root, connectedNormalComponentIds, connectedToMain };
}

function isIndependentCorridorAnchor(port: RawPortConnectivity): boolean {
  if (port.componentRoot === null || port.detectedHead !== port.query.kind) return false;
  return port.connectedToMain || (port.query.neighborHasHead && port.query.neighborMatched);
}

function finalizePortMatches(rawPorts: readonly RawPortConnectivity[]): BorderPortMatchItem[] {
  return rawPorts.map((raw, i) => {
    const canBeCorridor = raw.componentRoot !== null && raw.detectedHead === raw.query.kind;
    const connectedViaCorridor =
      !raw.connectedToMain &&
      canBeCorridor &&
      rawPorts.some(
        (other, j) =>
          j !== i &&
          other.query.kind === raw.query.kind &&
          other.componentRoot === raw.componentRoot &&
          isIndependentCorridorAnchor(other),
      );
    const matched = raw.connectedToMain || connectedViaCorridor;
    const matchReason: BorderPortMatchReason = raw.connectedToMain
      ? 'main_net'
      : connectedViaCorridor
        ? 'through_corridor'
        : 'none';
    return {
      pairId: raw.query.pairId,
      edge: raw.query.edge,
      cell: raw.query.cell,
      kind: raw.query.kind,
      detectedHead: raw.detectedHead,
      connectedToMain: raw.connectedToMain,
      connectedViaCorridor,
      connectedNormalComponentIds: raw.connectedNormalComponentIds,
      matched,
      matchReason,
    };
  });
}

/**
 * 批量判定本城全部边界接口是否“接好”（含主片连通与迭代不动点纯穿城走廊）。
 *
 * - **高速接口**：边界格有高速线或匝道，沿高速网可达主片普通路网，或经高速干线直通另一端对侧已接好的高速接口；
 * - **铁路接口**：边界格有铁路线或紧邻边界的铁路货运站，沿铁路网经贴路货运站可达主片普通路网，
 *   或经铁路干线直通另一端对侧已接好的铁路接口；
 * - 两个均未连主片且对侧均未接好的孤立接口绝不会互相把对方算作接好。
 */
export function evaluateBorderPortMatch(
  input: EvaluateBorderPortMatchInput,
): EvaluateBorderPortMatchResult {
  const mainRoadComponents =
    input.mainRoadComponents ??
    findMainRoadComponents({
      roads: input.roads,
      buildings: input.buildings,
      excludedRoadIds: input.excludedRoadIds,
      includeConstructingRoads: input.includeConstructing,
    });
  const highwayGraph = buildHighwayNetworkGraph(input, mainRoadComponents.componentByTile);
  const railGraph = buildRailNetworkGraph(input, mainRoadComponents.componentByTile);
  const rawPorts = input.ports.map((query) =>
    inspectSinglePort(
      query,
      query.kind === 'highway' ? highwayGraph : railGraph,
      mainRoadComponents.mainComponentIds,
    ),
  );
  return { mainRoadComponents, ports: finalizePortMatches(rawPorts) };
}

/** 从客户端 `CitySimState` 快速评估一组边界接口的连通情况。 */
export function evaluateBorderPortMatchFromState(
  state: CitySimState,
  ports: readonly BorderPortConnectivityQuery[],
  includeConstructing = false,
): EvaluateBorderPortMatchResult {
  return evaluateBorderPortMatch({
    roads: listRoadSegments(state),
    rails: listRailSegments(state),
    objects: Array.from(state.facilities.values()),
    buildings: Array.from(state.buildings.values()),
    ports,
    includeConstructing,
  });
}

/**
 * 判断边界段线头形态变化是否属于“升级/保留不算拆”。
 *
 * `ramp → highway`、`freight_station → rail` 以及同类保留（含地面高速 ↔ 高架高速换级）
 * 均返回 `true`，保持 `matched = true` 不触发断开。
 */
export function isBorderUpgradeNotDemolish(
  prevHead: BorderPortHead,
  nextHead: BorderPortHead,
): boolean {
  if (prevHead === 'none' || nextHead === 'none') return false;
  if (prevHead === nextHead) return true;
  if (prevHead === 'ramp' && nextHead === 'highway') return true;
  if (prevHead === 'freight_station' && nextHead === 'rail') return true;
  return false;
}

/**
 * 人口换片两连击判定（纯整数 `pop(M) * 10_000 > pop(C) * (10_000 + ratioBps)`）。
 *
 * - 已接好且连到主片/走廊：`matched = true, splitStrikes = 0`；
 * - 此前未接好且当前仍未接好：`matched = false, splitStrikes = 0`；
 * - 此前已接好但物理拆断（不再连到任何普通路网片）：立即 `matched = false, splitStrikes = 0`；
 * - 此前已接好、仍连着某片路网 `C` 且主片 `M` 人口严格超出 `C` 逾 20%：
 *   `splitStrikes + 1`，连续达 2 次才判 `matched = false`，第 1 次仍保持 `matched = true`；
 * - 若差距回落至 `<= 20%`：`splitStrikes = 0, matched = true`。
 */
export function evaluateSplitStrikes(input: SplitStrikesInput): SplitStrikesResult {
  if (input.currentlyMatched) {
    return { matched: true, splitStrikes: 0, populationSplitDetected: false };
  }
  if (!input.prevMatched || input.connectedNormalComponentIds.length === 0) {
    return { matched: false, splitStrikes: 0, populationSplitDetected: false };
  }
  let bestConnectedPop = 0;
  for (const cid of input.connectedNormalComponentIds) {
    const pop = input.componentPopulation.get(cid) ?? 0;
    if (pop > bestConnectedPop) bestConnectedPop = pop;
  }
  const config = input.config ?? BALANCE_CONFIG_V1;
  const ratioBps = config.map.worldRules.mainComponentSwitchRatioBps;
  const requiredStrikes = config.map.worldRules.mainComponentSwitchConsecutiveSyncs;
  const exceedsSwitchRatio =
    input.maxPopulation * BPS_SCALE > bestConnectedPop * (BPS_SCALE + ratioBps);

  if (!exceedsSwitchRatio) {
    return { matched: true, splitStrikes: 0, populationSplitDetected: false };
  }
  const nextStrikes = input.prevSplitStrikes + 1;
  return {
    matched: nextStrikes < requiredStrikes,
    splitStrikes: nextStrikes,
    populationSplitDetected: true,
  };
}

export type { SyncBuilding, SyncFacilityObject, SyncRailSegment, SyncRoadSegment };
