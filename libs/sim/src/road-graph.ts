/**
 * 城市派生网格层与路网图（RoadGraph）全量重建器。
 *
 * 从 `CitySimState` 对象层全量重建地面/高架/铁路/路口/建筑/设施网格层、
 * 路口列式数据、列式路网图节点/边、CSR 邻接表与并查集连通分量。
 * 纯整数运算、按编号升序确定性遍历，复用零拷贝 TypedArray 暂存区以将 256×256 大路网重建压至数毫秒内。
 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { encodeIntersectionKind } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig, RoadSegmentSpec } from './config/types';
import {
  INTERSECTION_KIND_CODE,
  OBJECT_STATUS_CODE,
  ROAD_EDGE_GRADE_RAMP,
  ROAD_GRADE_CODE,
  ROAD_LAYER_KIND,
  ROAD_NODE_KIND,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState, RoadGraph } from './sim-state';

const LAYER_COUNT = 3;
const TOTAL_LAYER_TILES = LAYER_COUNT * SIM_TILE_COUNT;
const INITIAL_EDGE_BUF = 8_192;
const INITIAL_NODE_BUF = 4_096;

const DIR_BIT_BY_DELTA = new Uint8Array([
  1 << 0,
  1 << 1,
  1 << 2,
  1 << 3,
  0,
  1 << 4,
  1 << 5,
  1 << 6,
  1 << 7,
]);

const POPCOUNT_U8 = buildPopcountTable();

function u8(arr: Uint8Array, i: number): number {
  return arr[i] ?? 0;
}

function u16(arr: Uint16Array, i: number): number {
  return arr[i] ?? 0;
}

function u32(arr: Uint32Array, i: number): number {
  return arr[i] ?? 0;
}

function i32(arr: Int32Array, i: number): number {
  return arr[i] ?? -1;
}

function buildPopcountTable(): Uint8Array {
  const table = new Uint8Array(256);
  for (let i = 1; i < 256; i++) {
    table[i] = u8(table, i >> 1) + (i & 1);
  }
  return table;
}

interface TopologyScratch {
  readonly dirMask: Uint8Array;
  readonly endpointFlag: Uint8Array;
  readonly touchedMark: Uint8Array;
  readonly tileMaxGrade: Uint8Array;
  readonly tileToNode: Int32Array;
  readonly touchedKeys: Uint32Array;
  readonly junctionKeys: Uint32Array;
  touchedCount: number;
  nodeCount: number;
  nodeTile: Uint16Array;
  nodeKind: Uint8Array;
  nodeLayer: Uint8Array;
  edgeCount: number;
  edgeFrom: Uint32Array;
  edgeTo: Uint32Array;
  edgeSegmentId: Uint32Array;
  edgeLength: Uint16Array;
  edgeGrade: Uint8Array;
  edgeLanes: Uint8Array;
  edgeBaseTravelTime: Uint32Array;
}

function createTopologyScratch(): TopologyScratch {
  const tileToNode = new Int32Array(TOTAL_LAYER_TILES);
  tileToNode.fill(-1);
  return {
    dirMask: new Uint8Array(TOTAL_LAYER_TILES),
    endpointFlag: new Uint8Array(TOTAL_LAYER_TILES),
    touchedMark: new Uint8Array(TOTAL_LAYER_TILES),
    tileMaxGrade: new Uint8Array(SIM_TILE_COUNT),
    tileToNode,
    touchedKeys: new Uint32Array(TOTAL_LAYER_TILES),
    junctionKeys: new Uint32Array(TOTAL_LAYER_TILES),
    touchedCount: 0,
    nodeCount: 0,
    nodeTile: new Uint16Array(INITIAL_NODE_BUF),
    nodeKind: new Uint8Array(INITIAL_NODE_BUF),
    nodeLayer: new Uint8Array(INITIAL_NODE_BUF),
    edgeCount: 0,
    edgeFrom: new Uint32Array(INITIAL_EDGE_BUF),
    edgeTo: new Uint32Array(INITIAL_EDGE_BUF),
    edgeSegmentId: new Uint32Array(INITIAL_EDGE_BUF),
    edgeLength: new Uint16Array(INITIAL_EDGE_BUF),
    edgeGrade: new Uint8Array(INITIAL_EDGE_BUF),
    edgeLanes: new Uint8Array(INITIAL_EDGE_BUF),
    edgeBaseTravelTime: new Uint32Array(INITIAL_EDGE_BUF),
  };
}

const SHARED_SCRATCH: TopologyScratch = createTopologyScratch();

function resetScratch(scratch: TopologyScratch): void {
  const { touchedKeys, touchedCount } = scratch;
  for (let i = 0; i < touchedCount; i++) {
    const key = u32(touchedKeys, i);
    scratch.dirMask[key] = 0;
    scratch.endpointFlag[key] = 0;
    scratch.touchedMark[key] = 0;
    scratch.tileToNode[key] = -1;
    if (key < SIM_TILE_COUNT) {
      scratch.tileMaxGrade[key] = 0;
    }
  }
  scratch.touchedCount = 0;
  scratch.nodeCount = 0;
  scratch.edgeCount = 0;
}

function markTouchedKey(scratch: TopologyScratch, key: number): void {
  if (u8(scratch.touchedMark, key) === 0) {
    scratch.touchedMark[key] = 1;
    scratch.touchedKeys[scratch.touchedCount] = key;
    scratch.touchedCount += 1;
  }
}

function growU16(arr: Uint16Array, nextCap: number): Uint16Array {
  const out = new Uint16Array(nextCap);
  out.set(arr);
  return out;
}

function growU8(arr: Uint8Array, nextCap: number): Uint8Array {
  const out = new Uint8Array(nextCap);
  out.set(arr);
  return out;
}

function growU32(arr: Uint32Array, nextCap: number): Uint32Array {
  const out = new Uint32Array(nextCap);
  out.set(arr);
  return out;
}

function pushNode(scratch: TopologyScratch, tile: number, kind: number, layer: number): number {
  const idx = scratch.nodeCount;
  if (idx >= scratch.nodeTile.length) {
    const nextCap = scratch.nodeTile.length * 2;
    scratch.nodeTile = growU16(scratch.nodeTile, nextCap);
    scratch.nodeKind = growU8(scratch.nodeKind, nextCap);
    scratch.nodeLayer = growU8(scratch.nodeLayer, nextCap);
  }
  scratch.nodeTile[idx] = tile;
  scratch.nodeKind[idx] = kind;
  scratch.nodeLayer[idx] = layer;
  scratch.nodeCount = idx + 1;
  return idx;
}

function ensureEdgeCapacity(scratch: TopologyScratch, needed: number): void {
  if (needed <= scratch.edgeFrom.length) return;
  const nextCap = scratch.edgeFrom.length * 2;
  scratch.edgeFrom = growU32(scratch.edgeFrom, nextCap);
  scratch.edgeTo = growU32(scratch.edgeTo, nextCap);
  scratch.edgeSegmentId = growU32(scratch.edgeSegmentId, nextCap);
  scratch.edgeLength = growU16(scratch.edgeLength, nextCap);
  scratch.edgeGrade = growU8(scratch.edgeGrade, nextCap);
  scratch.edgeLanes = growU8(scratch.edgeLanes, nextCap);
  scratch.edgeBaseTravelTime = growU32(scratch.edgeBaseTravelTime, nextCap);
}

function appendEdge(
  scratch: TopologyScratch,
  from: number,
  to: number,
  meta: {
    segmentId: number;
    length: number;
    grade: number;
    lanes: number;
    baseTravelTime: number;
  },
): void {
  const idx = scratch.edgeCount;
  ensureEdgeCapacity(scratch, idx + 1);
  scratch.edgeFrom[idx] = from;
  scratch.edgeTo[idx] = to;
  scratch.edgeSegmentId[idx] = meta.segmentId;
  scratch.edgeLength[idx] = meta.length;
  scratch.edgeGrade[idx] = meta.grade;
  scratch.edgeLanes[idx] = meta.lanes;
  scratch.edgeBaseTravelTime[idx] = meta.baseTravelTime;
  scratch.edgeCount = idx + 1;
}

function isOperationalStatusCode(statusCode: number): boolean {
  return (
    statusCode === OBJECT_STATUS_CODE.ACTIVE ||
    statusCode === OBJECT_STATUS_CODE.UPGRADING ||
    statusCode === OBJECT_STATUS_CODE.DEMOLISHING
  );
}

function isOperationalBridgeFacility(f: SyncFacilityObject): boolean {
  const isBridge =
    f.kind === 'transport_facility' && (f.subtype === 'ramp' || f.subtype === 'interchange');
  const isActive = f.status === 'active' || f.status === 'upgrading' || f.status === 'demolishing';
  return isBridge && isActive;
}

function roadLayerOf(gradeCode: number, elevatedFlag: number): number {
  if (gradeCode !== ROAD_GRADE_CODE.HIGHWAY) {
    return ROAD_LAYER_KIND.GROUND_NORMAL;
  }
  return elevatedFlag !== 0 ? ROAD_LAYER_KIND.ELEVATED_HIGHWAY : ROAD_LAYER_KIND.GROUND_HIGHWAY;
}

function roadSpecForGrade(gradeCode: number, config: BalanceConfig): RoadSegmentSpec {
  const specs = config.traffic.roadSegments;
  if (gradeCode === ROAD_GRADE_CODE.TWO_LANE) return specs.twoLane;
  if (gradeCode === ROAD_GRADE_CODE.FOUR_LANE) return specs.fourLane;
  return specs.highway;
}

function stepDirBit(fromTile: number, toTile: number): number {
  const dx = (toTile & 255) - (fromTile & 255);
  const dy = (toTile >> 8) - (fromTile >> 8);
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  return u8(DIR_BIT_BY_DELTA, (sy + 1) * 3 + (sx + 1));
}

function getSortedRoadSlots(state: CitySimState): Uint32Array {
  const { roads } = state;
  const count = roads.count;
  const slots = new Uint32Array(count);
  let sorted = true;
  let prevId = 0;
  for (let slot = 0; slot < count; slot++) {
    const id = u32(roads.id, slot);
    slots[slot] = slot;
    if (id < prevId) sorted = false;
    prevId = id;
  }
  if (!sorted) {
    slots.sort((a, b) => u32(roads.id, a) - u32(roads.id, b));
  }
  return slots;
}

function fillRectGrid(
  grid: Uint32Array,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  value: number,
): void {
  const { anchorX, anchorY, width, depth } = rect;
  for (let dy = 0; dy < depth; dy++) {
    const row = (anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < width; dx++) {
      const idx = row + anchorX + dx;
      if (idx >= 0 && idx < SIM_TILE_COUNT) {
        grid[idx] = value;
      }
    }
  }
}

function rebuildRailAndBuildingGrids(state: CitySimState): void {
  if (state.rails.size > 0) {
    const sortedRails = Array.from(state.rails.values()).sort((a, b) => a.id - b.id);
    for (const rail of sortedRails) {
      for (const tile of rail.tiles) {
        state.railGrid[tile] = rail.id;
      }
    }
  }
  if (state.buildings.size > 0) {
    const sortedBuildings = Array.from(state.buildings.values()).sort((a, b) => a.id - b.id);
    for (const b of sortedBuildings) {
      fillRectGrid(state.buildingGrid, b, b.id);
    }
  }
}

function rebuildStaticObjectGrids(state: CitySimState): SyncFacilityObject[] {
  state.groundRoadGrid.fill(0);
  state.elevatedRoadGrid.fill(0);
  state.railGrid.fill(0);
  state.intersectionGrid.fill(0);
  state.buildingGrid.fill(0);
  state.facilityGrid.fill(0);

  rebuildRailAndBuildingGrids(state);

  const bridgeFacilities: SyncFacilityObject[] = [];
  if (state.facilities.size > 0) {
    const sortedFacilities = Array.from(state.facilities.values()).sort((a, b) => a.id - b.id);
    for (const f of sortedFacilities) {
      fillRectGrid(state.facilityGrid, f, f.id);
      if (isOperationalBridgeFacility(f)) {
        bridgeFacilities.push(f);
      }
    }
  }
  return bridgeFacilities;
}

function markSegmentTopology(
  scratch: TopologyScratch,
  pool: Uint16Array,
  off: number,
  cnt: number,
  meta: { layer: number; gradeCode: number },
): void {
  const base = meta.layer * SIM_TILE_COUNT;
  scratch.endpointFlag[base + u16(pool, off)] = 1;
  scratch.endpointFlag[base + u16(pool, off + cnt - 1)] = 1;
  const isNormal = meta.layer === ROAD_LAYER_KIND.GROUND_NORMAL;

  for (let i = 0; i < cnt; i++) {
    const cur = u16(pool, off + i);
    const curKey = base + cur;
    markTouchedKey(scratch, curKey);
    if (isNormal && meta.gradeCode > u8(scratch.tileMaxGrade, cur)) {
      scratch.tileMaxGrade[cur] = meta.gradeCode;
    }
    if (i + 1 < cnt) {
      const next = u16(pool, off + i + 1);
      const nextKey = base + next;
      scratch.dirMask[curKey] = u8(scratch.dirMask, curKey) | stepDirBit(cur, next);
      scratch.dirMask[nextKey] = u8(scratch.dirMask, nextKey) | stepDirBit(next, cur);
    }
  }
}

function populateRoadGridsAndTopology(
  state: CitySimState,
  sortedSlots: Uint32Array,
  scratch: TopologyScratch,
): Uint32Array {
  const { roads } = state;
  const pool = roads.tilePool;
  const operational = new Uint32Array(sortedSlots.length);
  let opCount = 0;

  for (const slot of sortedSlots) {
    const id = u32(roads.id, slot);
    const gradeCode = u8(roads.grade, slot);
    const elevatedFlag = u8(roads.elevated, slot);
    const off = u32(roads.tileOffset, slot);
    const cnt = u16(roads.tileCount, slot);
    const targetGrid = elevatedFlag !== 0 ? state.elevatedRoadGrid : state.groundRoadGrid;
    for (let i = 0; i < cnt; i++) {
      targetGrid[u16(pool, off + i)] = id;
    }
    if (!isOperationalStatusCode(u8(roads.status, slot)) || cnt === 0) continue;
    operational[opCount] = slot;
    opCount += 1;
    markSegmentTopology(scratch, pool, off, cnt, {
      layer: roadLayerOf(gradeCode, elevatedFlag),
      gradeCode,
    });
  }
  return operational.subarray(0, opCount);
}

function forEachFacilityContactTile(
  facility: SyncFacilityObject,
  visit: (tileIdx: number) => void,
): void {
  const x0 = Math.max(0, facility.anchorX - 1);
  const y0 = Math.max(0, facility.anchorY - 1);
  const x1 = Math.min(SIM_MAP_SIZE - 1, facility.anchorX + facility.width);
  const y1 = Math.min(SIM_MAP_SIZE - 1, facility.anchorY + facility.depth);
  for (let y = y0; y <= y1; y++) {
    const row = y * SIM_MAP_SIZE;
    for (let x = x0; x <= x1; x++) {
      const outsideX = x < facility.anchorX || x >= facility.anchorX + facility.width;
      const outsideY = y < facility.anchorY || y >= facility.anchorY + facility.depth;
      if (outsideX && outsideY) continue;
      visit(row + x);
    }
  }
}

function markFacilityContactEndpoints(
  scratch: TopologyScratch,
  facilities: readonly SyncFacilityObject[],
): void {
  for (const fac of facilities) {
    forEachFacilityContactTile(fac, (tile) => {
      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        const key = layer * SIM_TILE_COUNT + tile;
        if (u8(scratch.touchedMark, key) !== 0) {
          scratch.endpointFlag[key] = 1;
        }
      }
    });
  }
}

function resolveIntersectionCapacity(
  kindCode: number,
  maxGradeCode: number,
  config: BalanceConfig,
): number {
  const specs = config.traffic.intersections;
  if (kindCode === INTERSECTION_KIND_CODE.ROUNDABOUT) {
    return specs.roundabout.baseCapacityPcu;
  }
  return maxGradeCode >= ROAD_GRADE_CODE.FOUR_LANE
    ? specs.fourLaneSignal.baseCapacityPcu
    : specs.twoLaneSignal.baseCapacityPcu;
}

function recordIntersectionColumn(
  state: CitySimState,
  tile: number,
  legs: number,
  maxGradeCode: number,
  config: BalanceConfig,
): void {
  const { intersections } = state;
  if (intersections.count >= intersections.capacity) return;

  const slot = intersections.count;
  const id = slot + 1;
  const override = state.intersectionOverrides.get(tile);
  const kindCode =
    override !== undefined
      ? encodeIntersectionKind(override)
      : legs >= 5
        ? INTERSECTION_KIND_CODE.ROUNDABOUT
        : INTERSECTION_KIND_CODE.SIGNAL;

  intersections.id[slot] = id;
  intersections.tileIndex[slot] = tile;
  intersections.kind[slot] = kindCode;
  intersections.userOverride[slot] = override !== undefined ? 1 : 0;
  intersections.legCount[slot] = legs;
  intersections.capacityPcu[slot] = resolveIntersectionCapacity(kindCode, maxGradeCode, config);
  intersections.count = slot + 1;
  intersections.idToSlot.set(id, slot);
  intersections.tileToSlot.set(tile, slot);
  state.intersectionGrid[tile] = id;
}

function collectSortedJunctionKeys(state: CitySimState, scratch: TopologyScratch): Uint32Array {
  const overrides = state.intersectionOverrides;
  let junctionCount = 0;
  for (let i = 0; i < scratch.touchedCount; i++) {
    const key = u32(scratch.touchedKeys, i);
    const legs = u8(POPCOUNT_U8, u8(scratch.dirMask, key));
    const isEnd = u8(scratch.endpointFlag, key) !== 0;
    const isOverriddenGround = key < SIM_TILE_COUNT && legs >= 2 && overrides.has(key);
    if (isEnd || legs >= 3 || isOverriddenGround) {
      scratch.junctionKeys[junctionCount] = key;
      junctionCount += 1;
    }
  }
  const ordered = scratch.junctionKeys.subarray(0, junctionCount);
  ordered.sort();
  return ordered;
}

function buildNodesAndIntersections(
  state: CitySimState,
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  state.intersections.count = 0;
  state.intersections.idToSlot.clear();
  state.intersections.tileToSlot.clear();

  const overrides = state.intersectionOverrides;
  const orderedJunctions = collectSortedJunctionKeys(state, scratch);
  for (const key of orderedJunctions) {
    const layer = key >> 16;
    const tile = key & 0xffff;
    const legs = u8(POPCOUNT_U8, u8(scratch.dirMask, key));
    const isIntersection =
      layer === ROAD_LAYER_KIND.GROUND_NORMAL && (legs >= 3 || (legs >= 2 && overrides.has(tile)));
    const kind = isIntersection ? ROAD_NODE_KIND.INTERSECTION : ROAD_NODE_KIND.ENDPOINT;
    scratch.tileToNode[key] = pushNode(scratch, tile, kind, layer);
    if (isIntersection) {
      recordIntersectionColumn(state, tile, legs, u8(scratch.tileMaxGrade, tile), config);
    }
  }
}

function emitEdgesForSlot(
  state: CitySimState,
  slot: number,
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  const { roads } = state;
  const cnt = u16(roads.tileCount, slot);
  if (cnt < 2) return;

  const pool = roads.tilePool;
  const off = u32(roads.tileOffset, slot);
  const segId = u32(roads.id, slot);
  const gradeCode = u8(roads.grade, slot);
  const base = roadLayerOf(gradeCode, u8(roads.elevated, slot)) * SIM_TILE_COUNT;
  const spec = roadSpecForGrade(gradeCode, config);

  let prevNode = i32(scratch.tileToNode, base + u16(pool, off));
  let prevIdx = 0;
  for (let i = 1; i < cnt; i++) {
    const node = i32(scratch.tileToNode, base + u16(pool, off + i));
    if (node < 0) continue;
    const edgeLen = i - prevIdx;
    appendEdge(scratch, prevNode, node, {
      segmentId: segId,
      length: edgeLen,
      grade: gradeCode,
      lanes: spec.lanes,
      baseTravelTime: edgeLen * spec.baseTravelTimeCentiMinPerTile,
    });
    prevNode = node;
    prevIdx = i;
  }
}

function buildSegmentEdges(
  state: CitySimState,
  operationalSlots: Uint32Array,
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  for (const slot of operationalSlots) {
    emitEdgesForSlot(state, slot, scratch, config);
  }
}

function buildFacilityBridgeNodesAndEdges(
  scratch: TopologyScratch,
  facilities: readonly SyncFacilityObject[],
  config: BalanceConfig,
): void {
  const rampSpec = config.traffic.roadSegments.ramp;
  for (const fac of facilities) {
    const touched = new Set<number>();
    forEachFacilityContactTile(fac, (tile) => {
      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        const node = i32(scratch.tileToNode, layer * SIM_TILE_COUNT + tile);
        if (node >= 0) touched.add(node);
      }
    });
    if (touched.size === 0) continue;

    const cx = fac.anchorX + (fac.width >> 1);
    const cy = fac.anchorY + (fac.depth >> 1);
    const facNode = pushNode(
      scratch,
      cy * SIM_MAP_SIZE + cx,
      fac.subtype === 'interchange' ? ROAD_NODE_KIND.INTERCHANGE : ROAD_NODE_KIND.RAMP_JUNCTION,
      ROAD_LAYER_KIND.FACILITY_BRIDGE,
    );

    const orderedNodes = Array.from(touched).sort((a, b) => a - b);
    for (const targetNode of orderedNodes) {
      appendEdge(scratch, facNode, targetNode, {
        segmentId: 0,
        length: 1,
        grade: ROAD_EDGE_GRADE_RAMP,
        lanes: rampSpec.lanes,
        baseTravelTime: rampSpec.baseTravelTimeCentiMinPerTile,
      });
    }
  }
}

function ufFind(parent: Int32Array, node: number): number {
  let root = node;
  while (i32(parent, root) !== root) {
    root = i32(parent, root);
  }
  let curr = node;
  while (curr !== root) {
    const next = i32(parent, curr);
    parent[curr] = root;
    curr = next;
  }
  return root;
}

function ufUnion(parent: Int32Array, rank: Uint8Array, a: number, b: number): void {
  const ra = ufFind(parent, a);
  const rb = ufFind(parent, b);
  if (ra === rb) return;
  const rankA = u8(rank, ra);
  const rankB = u8(rank, rb);
  if (rankA < rankB) {
    parent[ra] = rb;
  } else if (rankA > rankB) {
    parent[rb] = ra;
  } else {
    parent[rb] = ra;
    rank[ra] = rankA + 1;
  }
}

function computeConnectedComponents(
  nodeCount: number,
  edgeFrom: Uint32Array,
  edgeTo: Uint32Array,
): { nodeComponent: Int32Array; componentCount: number } {
  const parent = new Int32Array(nodeCount);
  const rank = new Uint8Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    parent[i] = i;
  }
  for (let e = 0; e < edgeFrom.length; e++) {
    ufUnion(parent, rank, u32(edgeFrom, e), u32(edgeTo, e));
  }

  const rootToComp = new Int32Array(nodeCount);
  rootToComp.fill(-1);
  const nodeComponent = new Int32Array(nodeCount);
  let componentCount = 0;
  for (let i = 0; i < nodeCount; i++) {
    const root = ufFind(parent, i);
    let comp = i32(rootToComp, root);
    if (comp < 0) {
      comp = componentCount;
      rootToComp[root] = comp;
      componentCount += 1;
    }
    nodeComponent[i] = comp;
  }
  return { nodeComponent, componentCount };
}

function buildCsrAdjacency(
  nodeCount: number,
  edgeFrom: Uint32Array,
  edgeTo: Uint32Array,
): { adjOffset: Uint32Array; adjEdgeIndex: Uint32Array; adjNeighborNode: Uint32Array } {
  const edgeCount = edgeFrom.length;
  const degree = new Uint32Array(nodeCount);
  for (let e = 0; e < edgeCount; e++) {
    const u = u32(edgeFrom, e);
    const v = u32(edgeTo, e);
    degree[u] = u32(degree, u) + 1;
    degree[v] = u32(degree, v) + 1;
  }

  const adjOffset = new Uint32Array(nodeCount + 1);
  for (let i = 0; i < nodeCount; i++) {
    adjOffset[i + 1] = u32(adjOffset, i) + u32(degree, i);
  }

  const cursor = adjOffset.slice(0, nodeCount);
  const adjEdgeIndex = new Uint32Array(edgeCount * 2);
  const adjNeighborNode = new Uint32Array(edgeCount * 2);
  for (let e = 0; e < edgeCount; e++) {
    const u = u32(edgeFrom, e);
    const v = u32(edgeTo, e);
    const pu = u32(cursor, u);
    cursor[u] = pu + 1;
    adjEdgeIndex[pu] = e;
    adjNeighborNode[pu] = v;

    const pv = u32(cursor, v);
    cursor[v] = pv + 1;
    adjEdgeIndex[pv] = e;
    adjNeighborNode[pv] = u;
  }
  return { adjOffset, adjEdgeIndex, adjNeighborNode };
}

function mapSegmentsToComponents(
  state: CitySimState,
  operationalSlots: Uint32Array,
  scratch: TopologyScratch,
  nodeComponent: Int32Array,
): Map<number, number> {
  const segmentComponent = new Map<number, number>();
  const { roads } = state;
  const pool = roads.tilePool;
  for (const slot of operationalSlots) {
    const firstTile = u16(pool, u32(roads.tileOffset, slot));
    const layer = roadLayerOf(u8(roads.grade, slot), u8(roads.elevated, slot));
    const startNode = i32(scratch.tileToNode, layer * SIM_TILE_COUNT + firstTile);
    if (startNode >= 0) {
      segmentComponent.set(u32(roads.id, slot), i32(nodeComponent, startNode));
    }
  }
  return segmentComponent;
}

function finalizeRoadGraph(
  state: CitySimState,
  operationalSlots: Uint32Array,
  scratch: TopologyScratch,
): RoadGraph {
  const { nodeCount, edgeCount } = scratch;
  const edgeFrom = scratch.edgeFrom.slice(0, edgeCount);
  const edgeTo = scratch.edgeTo.slice(0, edgeCount);
  const edgeBaseTravelTime = scratch.edgeBaseTravelTime.slice(0, edgeCount);
  const { nodeComponent, componentCount } = computeConnectedComponents(nodeCount, edgeFrom, edgeTo);
  const { adjOffset, adjEdgeIndex, adjNeighborNode } = buildCsrAdjacency(
    nodeCount,
    edgeFrom,
    edgeTo,
  );
  const segmentComponent = mapSegmentsToComponents(state, operationalSlots, scratch, nodeComponent);

  return {
    nodeCount,
    nodeTile: scratch.nodeTile.slice(0, nodeCount),
    nodeKind: scratch.nodeKind.slice(0, nodeCount),
    nodeLayer: scratch.nodeLayer.slice(0, nodeCount),
    nodeComponent,
    componentCount,
    edgeCount,
    edgeFrom,
    edgeTo,
    edgeSegmentId: scratch.edgeSegmentId.slice(0, edgeCount),
    edgeLength: scratch.edgeLength.slice(0, edgeCount),
    edgeGrade: scratch.edgeGrade.slice(0, edgeCount),
    edgeLanes: scratch.edgeLanes.slice(0, edgeCount),
    edgeBaseTravelTime,
    edgeCurrentTravelTime: edgeBaseTravelTime.slice(),
    adjOffset,
    adjEdgeIndex,
    adjNeighborNode,
    segmentComponent,
  };
}

/**
 * 从 `CitySimState` 对象层全量重建派生网格层、路口列式数据与路网图（含并查集连通分量与 CSR 邻接表）。
 */
export function rebuildRoadGridAndGraph(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): RoadGraph {
  const scratch = SHARED_SCRATCH;
  try {
    const bridgeFacilities = rebuildStaticObjectGrids(state);
    const sortedSlots = getSortedRoadSlots(state);
    const operationalSlots = populateRoadGridsAndTopology(state, sortedSlots, scratch);
    if (bridgeFacilities.length > 0) {
      markFacilityContactEndpoints(scratch, bridgeFacilities);
    }
    buildNodesAndIntersections(state, scratch, config);
    buildSegmentEdges(state, operationalSlots, scratch, config);
    if (bridgeFacilities.length > 0) {
      buildFacilityBridgeNodesAndEdges(scratch, bridgeFacilities, config);
    }

    const graph = finalizeRoadGraph(state, operationalSlots, scratch);
    state.roadGraph = graph;
    state.roadGraphDirty = false;
    return graph;
  } finally {
    resetScratch(scratch);
  }
}
