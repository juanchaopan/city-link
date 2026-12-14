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

export const ROAD_DIR8_BIT_BY_DELTA = new Uint8Array([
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

export const ROAD_DIR8_BIT_SW = 1 << 5;
export const ROAD_DIR8_BIT_SE = 1 << 7;
export const ROAD_DIR8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
export const ROAD_DIR8_DY = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

const DIR_BIT_BY_DELTA = ROAD_DIR8_BIT_BY_DELTA;
const DIR_BIT_SW = ROAD_DIR8_BIT_SW;
const DIR_BIT_SE = ROAD_DIR8_BIT_SE;
const DIR_DX = ROAD_DIR8_DX;
const DIR_DY = ROAD_DIR8_DY;

const PRECEDING_MERGE_DX = new Int8Array([-2, -1, 0, 1, 2, -2, -1, 0, 1, 2, -2, -1]);
const PRECEDING_MERGE_DY = new Int8Array([-2, -2, -2, -2, -2, -1, -1, -1, -1, -1, 0, 0]);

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

interface AbuttingEndpointLink {
  readonly keyA: number;
  readonly keyB: number;
  readonly gradeCode: number;
}

interface TopologyScratch {
  readonly dirMask: Uint8Array;
  readonly endpointFlag: Uint8Array;
  readonly touchedMark: Uint8Array;
  readonly tileMaxGrade: Uint8Array;
  readonly diagCrossMark: Uint8Array;
  readonly interIndexByTile: Int32Array;
  readonly tileToNode: Int32Array;
  readonly touchedKeys: Uint32Array;
  readonly junctionKeys: Uint32Array;
  readonly abuttingLinks: AbuttingEndpointLink[];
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
  const interIndexByTile = new Int32Array(SIM_TILE_COUNT);
  interIndexByTile.fill(-1);
  return {
    dirMask: new Uint8Array(TOTAL_LAYER_TILES),
    endpointFlag: new Uint8Array(TOTAL_LAYER_TILES),
    touchedMark: new Uint8Array(TOTAL_LAYER_TILES),
    tileMaxGrade: new Uint8Array(SIM_TILE_COUNT),
    diagCrossMark: new Uint8Array(SIM_TILE_COUNT),
    interIndexByTile,
    tileToNode,
    touchedKeys: new Uint32Array(TOTAL_LAYER_TILES),
    junctionKeys: new Uint32Array(TOTAL_LAYER_TILES),
    abuttingLinks: [],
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
      scratch.diagCrossMark[key] = 0;
      scratch.interIndexByTile[key] = -1;
    }
  }
  scratch.abuttingLinks.length = 0;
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

function resetRoadGridsAndCollectBridgeFacilities(state: CitySimState): SyncFacilityObject[] {
  state.groundRoadGrid.fill(0);
  state.elevatedRoadGrid.fill(0);
  state.intersectionGrid.fill(0);

  const bridgeFacilities: SyncFacilityObject[] = [];
  for (const f of state.facilities.values()) {
    if (isOperationalBridgeFacility(f)) {
      bridgeFacilities.push(f);
    }
  }
  if (bridgeFacilities.length > 1) {
    bridgeFacilities.sort((a, b) => a.id - b.id);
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

interface AbuttingCandidate {
  readonly keyA: number;
  readonly keyB: number;
  readonly dx: number;
  readonly dy: number;
  readonly bitAB: number;
  readonly oppBit: number;
  readonly segId: number;
  readonly gradeCode: number;
}

interface EndpointAlignmentInfo {
  readonly segId: number;
  readonly gradeCode: number;
  readonly dx: number;
  readonly dy: number;
  readonly isSingle: boolean;
}

function isValidMapCoord(x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < SIM_MAP_SIZE && y < SIM_MAP_SIZE;
}

function tryPushEndpointCandidate(
  scratch: TopologyScratch,
  roads: CitySimState['roads'],
  slot: number,
  isEnd: boolean,
  out: AbuttingCandidate[],
): void {
  const off = u32(roads.tileOffset, slot);
  const cnt = u16(roads.tileCount, slot);
  const pool = roads.tilePool;
  const endTile = isEnd ? u16(pool, off + cnt - 1) : u16(pool, off);
  const innerTile = isEnd ? u16(pool, off + cnt - 2) : u16(pool, off + 1);
  const dx = (endTile & 255) - (innerTile & 255);
  const dy = (endTile >> 8) - (innerTile >> 8);
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return;
  const bitAB = u8(DIR_BIT_BY_DELTA, (dy + 1) * 3 + (dx + 1));
  const gradeCode = u8(roads.grade, slot);
  const base = roadLayerOf(gradeCode, u8(roads.elevated, slot)) * SIM_TILE_COUNT;
  const keyA = base + endTile;
  if (bitAB === 0 || (u8(scratch.dirMask, keyA) & bitAB) !== 0) return;
  const bx = (endTile & 255) + dx;
  const by = (endTile >> 8) + dy;
  if (!isValidMapCoord(bx, by)) return;
  const keyB = base + by * SIM_MAP_SIZE + bx;
  if (u8(scratch.endpointFlag, keyB) === 0) return;
  out.push({
    keyA,
    keyB,
    dx,
    dy,
    bitAB,
    oppBit: u8(DIR_BIT_BY_DELTA, (-dy + 1) * 3 + (-dx + 1)),
    segId: u32(roads.id, slot),
    gradeCode,
  });
}

function collectAbuttingCandidates(
  state: CitySimState,
  operationalSlots: Uint32Array,
  scratch: TopologyScratch,
): AbuttingCandidate[] {
  const { roads } = state;
  const candidates: AbuttingCandidate[] = [];
  for (const slot of operationalSlots) {
    if (u16(roads.tileCount, slot) < 2) continue;
    tryPushEndpointCandidate(scratch, roads, slot, false, candidates);
    tryPushEndpointCandidate(scratch, roads, slot, true, candidates);
  }
  return candidates;
}

function pushEndpointAlignment(
  map: Map<number, EndpointAlignmentInfo[]>,
  key: number,
  info: EndpointAlignmentInfo,
): void {
  const list = map.get(key);
  if (list) list.push(info);
  else map.set(key, [info]);
}

function recordSlotEndpointAlignments(
  state: CitySimState,
  slot: number,
  targetKeys: ReadonlySet<number>,
  map: Map<number, EndpointAlignmentInfo[]>,
): void {
  const { roads } = state;
  const cnt = u16(roads.tileCount, slot);
  if (cnt === 0) return;
  const pool = roads.tilePool;
  const off = u32(roads.tileOffset, slot);
  const segId = u32(roads.id, slot);
  const gradeCode = u8(roads.grade, slot);
  const base = roadLayerOf(gradeCode, u8(roads.elevated, slot)) * SIM_TILE_COUNT;
  const first = u16(pool, off);
  if (cnt === 1) {
    if (targetKeys.has(base + first)) {
      pushEndpointAlignment(map, base + first, { segId, gradeCode, dx: 0, dy: 0, isSingle: true });
    }
    return;
  }
  if (targetKeys.has(base + first)) {
    const second = u16(pool, off + 1);
    pushEndpointAlignment(map, base + first, {
      segId,
      gradeCode,
      dx: (first & 255) - (second & 255),
      dy: (first >> 8) - (second >> 8),
      isSingle: false,
    });
  }
  const last = u16(pool, off + cnt - 1);
  if (targetKeys.has(base + last)) {
    const prev = u16(pool, off + cnt - 2);
    pushEndpointAlignment(map, base + last, {
      segId,
      gradeCode,
      dx: (last & 255) - (prev & 255),
      dy: (last >> 8) - (prev >> 8),
      isSingle: false,
    });
  }
}

function buildTargetEndpointAlignments(
  state: CitySimState,
  operationalSlots: Uint32Array,
  targetKeys: ReadonlySet<number>,
): Map<number, EndpointAlignmentInfo[]> {
  const map = new Map<number, EndpointAlignmentInfo[]>();
  for (const slot of operationalSlots) {
    recordSlotEndpointAlignments(state, slot, targetKeys, map);
  }
  return map;
}

function linkAbuttingSegmentEndpoints(
  state: CitySimState,
  operationalSlots: Uint32Array,
  scratch: TopologyScratch,
): void {
  const candidates = collectAbuttingCandidates(state, operationalSlots, scratch);
  if (candidates.length === 0) return;

  const targetKeys = new Set<number>(candidates.map((c) => c.keyB));
  const alignments = buildTargetEndpointAlignments(state, operationalSlots, targetKeys);

  for (const cand of candidates) {
    if ((u8(scratch.dirMask, cand.keyA) & cand.bitAB) !== 0) continue;
    const list = alignments.get(cand.keyB);
    if (!list) continue;
    const matched = list.find(
      (b) => b.segId !== cand.segId && (b.isSingle || (b.dx === -cand.dx && b.dy === -cand.dy)),
    );
    if (!matched) continue;
    scratch.dirMask[cand.keyA] = u8(scratch.dirMask, cand.keyA) | cand.bitAB;
    scratch.dirMask[cand.keyB] = u8(scratch.dirMask, cand.keyB) | cand.oppBit;
    scratch.abuttingLinks.push({
      keyA: cand.keyA,
      keyB: cand.keyB,
      gradeCode: Math.min(cand.gradeCode, matched.gradeCode),
    });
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

function markDiagonalCrossings(scratch: TopologyScratch): void {
  for (let i = 0; i < scratch.touchedCount; i++) {
    const key = u32(scratch.touchedKeys, i);
    if (key >= SIM_TILE_COUNT) continue;
    const x = key & 255;
    const y = key >> 8;
    if (x >= SIM_MAP_SIZE - 1 || y >= SIM_MAP_SIZE - 1) continue;
    if ((u8(scratch.dirMask, key) & DIR_BIT_SE) === 0) continue;
    if ((u8(scratch.dirMask, key + 1) & DIR_BIT_SW) === 0) continue;
    scratch.diagCrossMark[key] = 1;
    scratch.diagCrossMark[key + 1] = 1;
  }
}

function writeIntersectionSlot(
  state: CitySimState,
  canonicalTile: number,
  override: 'signal' | 'roundabout' | undefined,
  meta: { legs: number; maxGradeCode: number },
  config: BalanceConfig,
): { slot: number; id: number } | undefined {
  const { intersections } = state;
  if (intersections.count >= intersections.capacity) return undefined;

  const slot = intersections.count;
  const id = slot + 1;
  const kindCode =
    override !== undefined
      ? encodeIntersectionKind(override)
      : meta.legs >= 5
        ? INTERSECTION_KIND_CODE.ROUNDABOUT
        : INTERSECTION_KIND_CODE.SIGNAL;

  intersections.id[slot] = id;
  intersections.tileIndex[slot] = canonicalTile;
  intersections.kind[slot] = kindCode;
  intersections.userOverride[slot] = override !== undefined ? 1 : 0;
  intersections.legCount[slot] = Math.min(255, meta.legs);
  intersections.capacityPcu[slot] = resolveIntersectionCapacity(
    kindCode,
    meta.maxGradeCode,
    config,
  );
  intersections.count = slot + 1;
  intersections.idToSlot.set(id, slot);
  return { slot, id };
}

function recordSingleIntersectionColumn(
  state: CitySimState,
  tile: number,
  legs: number,
  maxGradeCode: number,
  config: BalanceConfig,
): void {
  const res = writeIntersectionSlot(
    state,
    tile,
    state.intersectionOverrides.get(tile),
    { legs, maxGradeCode },
    config,
  );
  if (!res) return;
  state.intersections.tileToSlot.set(tile, res.slot);
  state.intersectionGrid[tile] = res.id;
}

function recordIntersectionColumn(
  state: CitySimState,
  tiles: readonly number[],
  legs: number,
  maxGradeCode: number,
  config: BalanceConfig,
): void {
  const res = writeIntersectionSlot(
    state,
    tiles[0] ?? 0,
    findGroupIntersectionOverride(state, tiles),
    { legs, maxGradeCode },
    config,
  );
  if (!res) return;
  for (const tile of tiles) {
    state.intersections.tileToSlot.set(tile, res.slot);
    state.intersectionGrid[tile] = res.id;
  }
}

function findGroupIntersectionOverride(
  state: CitySimState,
  tiles: readonly number[],
): 'signal' | 'roundabout' | undefined {
  for (const tile of tiles) {
    const ov = state.intersectionOverrides.get(tile);
    if (ov !== undefined) return ov;
  }
  return undefined;
}

function collectConstructingNormalRoadTiles(state: CitySimState): Set<number> {
  const tiles = new Set<number>();
  const { roads } = state;
  const pool = roads.tilePool;
  for (let slot = 0; slot < roads.count; slot++) {
    if (u8(roads.status, slot) !== OBJECT_STATUS_CODE.CONSTRUCTING) continue;
    if (
      roadLayerOf(u8(roads.grade, slot), u8(roads.elevated, slot)) !== ROAD_LAYER_KIND.GROUND_NORMAL
    ) {
      continue;
    }
    const off = u32(roads.tileOffset, slot);
    const cnt = u16(roads.tileCount, slot);
    for (let i = 0; i < cnt; i++) {
      tiles.add(u16(pool, off + i));
    }
  }
  return tiles;
}

function pruneStaleIntersectionOverrides(state: CitySimState, scratch: TopologyScratch): void {
  if (state.intersectionOverrides.size === 0) return;
  let constructingTiles: Set<number> | undefined;
  for (const tile of state.intersectionOverrides.keys()) {
    if (u8(scratch.diagCrossMark, tile) !== 0) continue;
    if (u8(POPCOUNT_U8, u8(scratch.dirMask, tile)) >= 3) continue;
    constructingTiles ??= collectConstructingNormalRoadTiles(state);
    if (!constructingTiles.has(tile)) {
      state.intersectionOverrides.delete(tile);
    }
  }
}

function isGroundIntersectionKey(scratch: TopologyScratch, key: number): boolean {
  if (key >= SIM_TILE_COUNT) return false;
  if (u8(scratch.diagCrossMark, key) !== 0) return true;
  return u8(POPCOUNT_U8, u8(scratch.dirMask, key)) >= 3;
}

function collectSortedJunctionKeys(scratch: TopologyScratch): Uint32Array {
  let junctionCount = 0;
  for (let i = 0; i < scratch.touchedCount; i++) {
    const key = u32(scratch.touchedKeys, i);
    const legs = u8(POPCOUNT_U8, u8(scratch.dirMask, key));
    const isEnd = u8(scratch.endpointFlag, key) !== 0;
    if (isEnd || legs >= 3 || isGroundIntersectionKey(scratch, key)) {
      scratch.junctionKeys[junctionCount] = key;
      junctionCount += 1;
    }
  }
  const ordered = scratch.junctionKeys.subarray(0, junctionCount);
  ordered.sort();
  return ordered;
}

function isAdjacentGroundRoadConnected(
  tileA: number,
  tileB: number,
  dx: number,
  dy: number,
  dirMaskOf: (tile: number) => number,
): boolean {
  const bit = u8(DIR_BIT_BY_DELTA, (dy + 1) * 3 + (dx + 1));
  if ((dirMaskOf(tileA) & bit) !== 0) return true;
  if (dy === 0 && Math.abs(dx) === 1) {
    const left = dx > 0 ? tileA : tileB;
    const right = dx > 0 ? tileB : tileA;
    return (dirMaskOf(left) & DIR_BIT_SE) !== 0 && (dirMaskOf(right) & DIR_BIT_SW) !== 0;
  }
  return false;
}

function hasTwoStepGroundRoadBridge(
  a: { x: number; y: number; mask: number },
  b: { x: number; y: number },
  dirMaskOf: (tile: number) => number,
): boolean {
  const minMx = Math.max(0, Math.max(a.x, b.x) - 1);
  const maxMx = Math.min(SIM_MAP_SIZE - 1, Math.min(a.x, b.x) + 1);
  const minMy = Math.max(0, Math.max(a.y, b.y) - 1);
  const maxMy = Math.min(SIM_MAP_SIZE - 1, Math.min(a.y, b.y) + 1);
  for (let my = minMy; my <= maxMy; my++) {
    for (let mx = minMx; mx <= maxMx; mx++) {
      const bitAM = u8(DIR_BIT_BY_DELTA, (my - a.y + 1) * 3 + (mx - a.x + 1));
      if ((a.mask & bitAM) === 0) continue;
      const bitMB = u8(DIR_BIT_BY_DELTA, (b.y - my + 1) * 3 + (b.x - mx + 1));
      if ((dirMaskOf(my * SIM_MAP_SIZE + mx) & bitMB) !== 0) return true;
    }
  }
  return false;
}

/** 判断切比雪夫距离 ≤ 2 的两个地面普通路路口格是否存在实际道路连通（含斜路交叉对）。 */
export function areGroundRoadTilesConnectedWithin2(
  tileA: number,
  tileB: number,
  dirMaskOf: (tile: number) => number,
): boolean {
  const x1 = tileA & 255;
  const y1 = tileA >> 8;
  const x2 = tileB & 255;
  const y2 = tileB >> 8;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.max(Math.abs(dx), Math.abs(dy));
  if (dist === 1) return isAdjacentGroundRoadConnected(tileA, tileB, dx, dy, dirMaskOf);
  if (dist === 2) {
    return hasTwoStepGroundRoadBridge(
      { x: x1, y: y1, mask: dirMaskOf(tileA) },
      { x: x2, y: y2 },
      dirMaskOf,
    );
  }
  return false;
}

interface BoundedIntersectionUnion {
  readonly parent: Int32Array;
  readonly minX: Uint8Array;
  readonly maxX: Uint8Array;
  readonly minY: Uint8Array;
  readonly maxY: Uint8Array;
}

function tryBoundedMerge(uf: BoundedIntersectionUnion, idxA: number, idxB: number): boolean {
  const ra = ufFind(uf.parent, idxA);
  const rb = ufFind(uf.parent, idxB);
  if (ra === rb) return false;
  const nextMinX = Math.min(u8(uf.minX, ra), u8(uf.minX, rb));
  const nextMaxX = Math.max(u8(uf.maxX, ra), u8(uf.maxX, rb));
  const nextMinY = Math.min(u8(uf.minY, ra), u8(uf.minY, rb));
  const nextMaxY = Math.max(u8(uf.maxY, ra), u8(uf.maxY, rb));
  if (nextMaxX - nextMinX > 2 || nextMaxY - nextMinY > 2) return false;
  const root = Math.min(ra, rb);
  const child = Math.max(ra, rb);
  uf.parent[child] = root;
  uf.minX[root] = nextMinX;
  uf.maxX[root] = nextMaxX;
  uf.minY[root] = nextMinY;
  uf.maxY[root] = nextMaxY;
  return true;
}

function tryUnionNeighborCoord(
  idx: number,
  tile: number,
  coord: { nx: number; ny: number },
  uf: BoundedIntersectionUnion,
  lookup: { getIdx: (tile: number) => number; dirMaskOf: (tile: number) => number },
): boolean {
  if (coord.nx < 0 || coord.ny < 0 || coord.nx >= SIM_MAP_SIZE || coord.ny >= SIM_MAP_SIZE) {
    return false;
  }
  const nbTile = coord.ny * SIM_MAP_SIZE + coord.nx;
  const nbIdx = lookup.getIdx(nbTile);
  if (nbIdx < 0) return false;
  if (!areGroundRoadTilesConnectedWithin2(nbTile, tile, lookup.dirMaskOf)) return false;
  return tryBoundedMerge(uf, nbIdx, idx);
}

function unionPrecedingNeighbors(
  idx: number,
  tile: number,
  uf: BoundedIntersectionUnion,
  lookup: { getIdx: (tile: number) => number; dirMaskOf: (tile: number) => number },
): boolean {
  const x = tile & 255;
  const y = tile >> 8;
  let merged = false;
  for (let k = 0; k < PRECEDING_MERGE_DX.length; k++) {
    const nx = x + (PRECEDING_MERGE_DX[k] ?? 0);
    const ny = y + (PRECEDING_MERGE_DY[k] ?? 0);
    if (tryUnionNeighborCoord(idx, tile, { nx, ny }, uf, lookup)) {
      merged = true;
    }
  }
  return merged;
}

/**
 * 对按格索引升序排列的路口候选集合执行「道路连通 + 切比雪夫直径 ≤ 2 封顶」的确定性合并。
 */
export function mergeConnectedIntersectionTiles(
  interTiles: readonly number[],
  lookup: {
    setIdx?: (tile: number, idx: number) => void;
    getIdx: (tile: number) => number;
    dirMaskOf: (tile: number) => number;
  },
): { parent: Int32Array; anyMerged: boolean } {
  const count = interTiles.length;
  const uf: BoundedIntersectionUnion = {
    parent: new Int32Array(count),
    minX: new Uint8Array(count),
    maxX: new Uint8Array(count),
    minY: new Uint8Array(count),
    maxY: new Uint8Array(count),
  };
  let anyMerged = false;
  for (let i = 0; i < count; i++) {
    const tile = interTiles[i] ?? 0;
    const x = tile & 255;
    const y = tile >> 8;
    uf.parent[i] = i;
    uf.minX[i] = x;
    uf.maxX[i] = x;
    uf.minY[i] = y;
    uf.maxY[i] = y;
    lookup.setIdx?.(tile, i);
    if (unionPrecedingNeighbors(i, tile, uf, lookup)) {
      anyMerged = true;
    }
  }
  return { parent: uf.parent, anyMerged };
}

function unionNearbyIntersectionTiles(
  interTiles: readonly number[],
  scratch: TopologyScratch,
): { parent: Int32Array; anyMerged: boolean } {
  return mergeConnectedIntersectionTiles(interTiles, {
    setIdx: (tile, idx) => {
      scratch.interIndexByTile[tile] = idx;
    },
    getIdx: (tile) => i32(scratch.interIndexByTile, tile),
    dirMaskOf: (tile) => u8(scratch.dirMask, tile),
  });
}

function isInternalGroupLeg(
  tile: number,
  dirIdx: number,
  groupRoot: number,
  parent: Int32Array,
  scratch: TopologyScratch,
): boolean {
  const dx = DIR_DX[dirIdx] ?? 0;
  const dy = DIR_DY[dirIdx] ?? 0;
  const x = tile & 255;
  const y = tile >> 8;
  for (let step = 1; step <= 2; step++) {
    const nx = x + dx * step;
    const ny = y + dy * step;
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) return false;
    const nbTile = ny * SIM_MAP_SIZE + nx;
    const nbIdx = i32(scratch.interIndexByTile, nbTile);
    if (nbIdx >= 0) return ufFind(parent, nbIdx) === groupRoot;
    if (u8(scratch.endpointFlag, nbTile) !== 0) return false;
  }
  return false;
}

function countMergedGroupExternalLegs(
  tiles: readonly number[],
  groupRoot: number,
  parent: Int32Array,
  scratch: TopologyScratch,
): number {
  if (tiles.length === 1) {
    const only = tiles[0] ?? 0;
    const legs = u8(POPCOUNT_U8, u8(scratch.dirMask, only));
    return u8(scratch.diagCrossMark, only) !== 0 ? Math.max(4, legs) : legs;
  }
  let external = 0;
  for (const tile of tiles) {
    const mask = u8(scratch.dirMask, tile);
    for (let d = 0; d < 8; d++) {
      if ((mask & (1 << d)) === 0) continue;
      if (!isInternalGroupLeg(tile, d, groupRoot, parent, scratch)) {
        external += 1;
      }
    }
  }
  return external;
}

function buildUnmergedGroundIntersections(
  state: CitySimState,
  interTiles: readonly number[],
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  for (const tile of interTiles) {
    scratch.tileToNode[tile] = pushNode(
      scratch,
      tile,
      ROAD_NODE_KIND.INTERSECTION,
      ROAD_LAYER_KIND.GROUND_NORMAL,
    );
    const rawLegs = u8(POPCOUNT_U8, u8(scratch.dirMask, tile));
    const legs = u8(scratch.diagCrossMark, tile) !== 0 ? Math.max(4, rawLegs) : rawLegs;
    recordSingleIntersectionColumn(state, tile, legs, u8(scratch.tileMaxGrade, tile), config);
  }
}

function groupMergedIntersectionTiles(
  interTiles: readonly number[],
  parent: Int32Array,
): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  for (let i = 0; i < interTiles.length; i++) {
    const root = ufFind(parent, i);
    const list = groups.get(root);
    const tile = interTiles[i] ?? 0;
    if (list) list.push(tile);
    else groups.set(root, [tile]);
  }
  return groups;
}

function buildMergedGroundIntersections(
  state: CitySimState,
  interTiles: readonly number[],
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  if (interTiles.length === 0) return;
  const { parent, anyMerged } = unionNearbyIntersectionTiles(interTiles, scratch);
  if (!anyMerged) {
    buildUnmergedGroundIntersections(state, interTiles, scratch, config);
    return;
  }

  const groups = groupMergedIntersectionTiles(interTiles, parent);
  for (const [root, tiles] of groups) {
    const canonicalTile = tiles[0] ?? 0;
    const nodeIdx = pushNode(
      scratch,
      canonicalTile,
      ROAD_NODE_KIND.INTERSECTION,
      ROAD_LAYER_KIND.GROUND_NORMAL,
    );
    let maxGrade = 0;
    for (const tile of tiles) {
      scratch.tileToNode[tile] = nodeIdx;
      const g = u8(scratch.tileMaxGrade, tile);
      if (g > maxGrade) maxGrade = g;
    }
    const legs = countMergedGroupExternalLegs(tiles, root, parent, scratch);
    recordIntersectionColumn(state, tiles, legs, maxGrade, config);
  }
}

function buildNodesAndIntersections(
  state: CitySimState,
  scratch: TopologyScratch,
  config: BalanceConfig,
): void {
  state.intersections.count = 0;
  state.intersections.idToSlot.clear();
  state.intersections.tileToSlot.clear();

  markDiagonalCrossings(scratch);
  pruneStaleIntersectionOverrides(state, scratch);
  const orderedJunctions = collectSortedJunctionKeys(scratch);
  const groundInterTiles: number[] = [];
  const otherKeys: number[] = [];
  for (const key of orderedJunctions) {
    if (isGroundIntersectionKey(scratch, key)) {
      groundInterTiles.push(key);
    } else {
      otherKeys.push(key);
    }
  }
  buildMergedGroundIntersections(state, groundInterTiles, scratch, config);
  for (const key of otherKeys) {
    const layer = key >> 16;
    const tile = key & 0xffff;
    scratch.tileToNode[key] = pushNode(scratch, tile, ROAD_NODE_KIND.ENDPOINT, layer);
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
    if (node === prevNode) {
      prevIdx = i;
      continue;
    }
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

function buildAbuttingEndpointEdges(scratch: TopologyScratch, config: BalanceConfig): void {
  for (const link of scratch.abuttingLinks) {
    const nodeA = i32(scratch.tileToNode, link.keyA);
    const nodeB = i32(scratch.tileToNode, link.keyB);
    if (nodeA < 0 || nodeB < 0 || nodeA === nodeB) continue;
    const spec = roadSpecForGrade(link.gradeCode, config);
    appendEdge(scratch, nodeA, nodeB, {
      segmentId: 0,
      length: 1,
      grade: link.gradeCode,
      lanes: spec.lanes,
      baseTravelTime: spec.baseTravelTimeCentiMinPerTile,
    });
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
  buildAbuttingEndpointEdges(scratch, config);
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
    const bridgeFacilities = resetRoadGridsAndCollectBridgeFacilities(state);
    const sortedSlots = getSortedRoadSlots(state);
    const operationalSlots = populateRoadGridsAndTopology(state, sortedSlots, scratch);
    linkAbuttingSegmentEndpoints(state, operationalSlots, scratch);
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
    state.utilitiesDirty = true;
    state.nearbyMallDirty = true;
    state.zoneCandidatesDirty = true;
    return graph;
  } finally {
    resetScratch(scratch);
  }
}
