/**
 * 新手引导纯函数几何计算（无 Pixi 依赖、全整数确定性）。
 *
 * 提供：
 * - `findRecommendedRoadSegment`：寻找离通航河最近的 8–10 格平地直段（无通航河时优雅回退至地图中心附近平地）；
 * - `findRiverWaterPlantTiles`：复用 `libs/sim` 校验规则计算沿通航河可建水厂格与推荐落点；
 * - `findRoadAdjacentPowerPlantTiles`：复用 `libs/sim` 校验规则计算贴路可建火电厂格与推荐落点；
 * - `findNavigableRiverBoatPath`：沿本城通航河位图提取有序穿城河道点列，供结束河船动效使用。
 */

import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CitySimState,
  isFlatTile,
  isNavigableRiverAt,
  isWaterAt,
  listRoadSegments,
  OBJECT_STATUS_CODE,
  previewPlaceFacility,
  previewZoneBrush,
  type SimTerrainView,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import { toSimTerrainView } from './city-sim-bridge';

/** 整数格坐标点。 */
export interface GridPoint {
  readonly x: number;
  readonly y: number;
}

/** 第 1 步推荐画路直段几何描述。 */
export interface RecommendedRoadSegment {
  readonly tiles: readonly number[];
  readonly start: GridPoint;
  readonly end: GridPoint;
  readonly orientation: 'horizontal' | 'vertical';
  readonly nearNavigableRiver: boolean;
}

/** 水厂 / 火电厂引导高亮候选格与推荐落点。 */
export interface UtilityPlacementCandidates {
  readonly validAnchors: readonly GridPoint[];
  readonly highlightTiles: readonly number[];
  readonly recommendedAnchor: GridPoint | null;
}

/** 第 3 步划区地图引导候选区域（紧贴玩家实际已建道路并经 `previewZoneBrush` 校验）。 */
export interface ZoneGuideCandidate {
  readonly tiles: readonly number[];
  readonly start: GridPoint;
  readonly end: GridPoint;
}

const PREFERRED_ROAD_LENGTHS = [10, 9, 8] as const;
const FALLBACK_ROAD_LENGTHS = [7, 6, 5, 4, 3, 2] as const;
const NEAR_RIVER_DIST_THRESHOLD = 4;
const PREFERRED_EDGE_MARGIN = 3;
const BOAT_PATH_SAMPLE_STEP = 4;

const DIRS_4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DIRS_8: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

function buildFlatLandMask(view: SimTerrainView): Uint8Array {
  const { size } = view;
  const mask = new Uint8Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * size;
    for (let x = 0; x < size; x += 1) {
      const idx = rowOffset + x;
      if (!isWaterAt(view, idx) && isFlatTile(view, x, y)) {
        mask[idx] = 1;
      }
    }
  }
  return mask;
}

function enqueueNeighborsForRiverDist(
  cur: number,
  size: number,
  dist: Int16Array,
  queue: Int32Array,
  tail: number,
): number {
  let nextTail = tail;
  const nextDist = (dist[cur] ?? 0) + 1;
  const cx = cur % size;
  const cy = Math.trunc(cur / size);
  for (const [dx, dy] of DIRS_4) {
    const nx = cx + dx;
    const ny = cy + dy;
    if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
    const nIdx = ny * size + nx;
    if (dist[nIdx] !== -1) continue;
    dist[nIdx] = nextDist;
    queue[nextTail++] = nIdx;
  }
  return nextTail;
}

function buildDistanceToNavigableRiver(view: SimTerrainView): {
  readonly dist: Int16Array;
  readonly hasRiver: boolean;
} {
  const { size } = view;
  const total = size * size;
  const dist = new Int16Array(total).fill(-1);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  for (let idx = 0; idx < total; idx += 1) {
    if (isNavigableRiverAt(view, idx)) {
      dist[idx] = 0;
      queue[tail++] = idx;
    }
  }

  const hasRiver = tail > 0;
  while (head < tail) {
    tail = enqueueNeighborsForRiverDist(queue[head++] ?? 0, size, dist, queue, tail);
  }
  return { dist, hasRiver };
}

interface ScoredRoadCandidate {
  readonly startX: number;
  readonly startY: number;
  readonly length: number;
  readonly orientation: 'horizontal' | 'vertical';
  readonly nearRiver: boolean;
  readonly minRiverDist: number;
  readonly sumRiverDist: number;
  readonly centerDist: number;
}

function isBetterRoadCandidate(a: ScoredRoadCandidate, b: ScoredRoadCandidate | null): boolean {
  if (!b) return true;
  if (a.nearRiver !== b.nearRiver) return a.nearRiver;
  if (a.minRiverDist !== b.minRiverDist) return a.minRiverDist < b.minRiverDist;
  if (a.sumRiverDist !== b.sumRiverDist) return a.sumRiverDist < b.sumRiverDist;
  if (a.centerDist !== b.centerDist) return a.centerDist < b.centerDist;
  if (a.orientation !== b.orientation) return a.orientation === 'horizontal';
  if (a.startY !== b.startY) return a.startY < b.startY;
  return a.startX < b.startX;
}

function scoreSegment(params: {
  readonly startX: number;
  readonly startY: number;
  readonly length: number;
  readonly orientation: 'horizontal' | 'vertical';
  readonly size: number;
  readonly dist: Int16Array;
  readonly hasRiver: boolean;
}): ScoredRoadCandidate {
  const { startX, startY, length, orientation, size, dist, hasRiver } = params;
  const dx = orientation === 'horizontal' ? 1 : 0;
  const dy = orientation === 'vertical' ? 1 : 0;
  let minRiverDist = hasRiver ? size * 2 : 0;
  let sumRiverDist = 0;
  for (let i = 0; i < length; i += 1) {
    const d = dist[(startY + dy * i) * size + (startX + dx * i)] ?? 0;
    if (hasRiver && d >= 0) {
      if (d < minRiverDist) minRiverDist = d;
      sumRiverDist += d;
    }
  }
  const midX = startX + Math.trunc((dx * (length - 1)) / 2);
  const midY = startY + Math.trunc((dy * (length - 1)) / 2);
  const center = Math.trunc(size / 2);
  return {
    startX,
    startY,
    length,
    orientation,
    nearRiver: hasRiver && minRiverDist <= NEAR_RIVER_DIST_THRESHOLD,
    minRiverDist,
    sumRiverDist,
    centerDist: Math.abs(midX - center) + Math.abs(midY - center),
  };
}

interface RoadScanContext {
  readonly flatMask: Uint8Array;
  readonly dist: Int16Array;
  readonly hasRiver: boolean;
  readonly size: number;
  readonly length: number;
  readonly margin: number;
}

function scanSegmentsByAxis(
  ctx: RoadScanContext,
  orientation: 'horizontal' | 'vertical',
): ScoredRoadCandidate | null {
  const { flatMask, dist, hasRiver, size, length, margin } = ctx;
  const horizontal = orientation === 'horizontal';
  let best: ScoredRoadCandidate | null = null;
  const maxBound = size - 1 - margin;
  for (let outer = margin; outer <= maxBound; outer += 1) {
    let run = 0;
    for (let inner = margin; inner <= maxBound; inner += 1) {
      const x = horizontal ? inner : outer;
      const y = horizontal ? outer : inner;
      run = flatMask[y * size + x] === 1 ? run + 1 : 0;
      if (run < length) continue;
      const cand = scoreSegment({
        startX: horizontal ? x - length + 1 : x,
        startY: horizontal ? y : y - length + 1,
        length,
        orientation,
        size,
        dist,
        hasRiver,
      });
      if (isBetterRoadCandidate(cand, best)) best = cand;
    }
  }
  return best;
}

function findBestSegmentOfLength(ctx: RoadScanContext): ScoredRoadCandidate | null {
  if (ctx.length <= 0 || ctx.size <= ctx.margin * 2 || ctx.length > ctx.size - ctx.margin * 2) {
    return null;
  }
  const hBest = scanSegmentsByAxis(ctx, 'horizontal');
  const vBest = scanSegmentsByAxis(ctx, 'vertical');
  if (!hBest) return vBest;
  if (!vBest) return hBest;
  return isBetterRoadCandidate(hBest, vBest) ? hBest : vBest;
}

function materializeRoadSegment(cand: ScoredRoadCandidate, size: number): RecommendedRoadSegment {
  const dx = cand.orientation === 'horizontal' ? 1 : 0;
  const dy = cand.orientation === 'vertical' ? 1 : 0;
  const tiles: number[] = [];
  for (let i = 0; i < cand.length; i += 1) {
    tiles.push(tileIndexOf(cand.startX + dx * i, cand.startY + dy * i, size));
  }
  return {
    tiles,
    start: { x: cand.startX, y: cand.startY },
    end: { x: cand.startX + dx * (cand.length - 1), y: cand.startY + dy * (cand.length - 1) },
    orientation: cand.orientation,
    nearNavigableRiver: cand.nearRiver,
  };
}

/**
 * 寻找新手第 1 步推荐画路直段（8–10 格水平或垂直全陆地平地）：
 * - 优先贴近本城通航河且避开地图边缘；
 * - 极端无通航河地形时优雅回退至地图中心附近平地；全水/无平地地形返回 null。
 */
export function findRecommendedRoadSegment(
  terrain: TerrainData | SimTerrainView,
): RecommendedRoadSegment | null {
  const view = toSimTerrainView(terrain);
  const { size } = view;
  const flatMask = buildFlatLandMask(view);
  const { dist, hasRiver } = buildDistanceToNavigableRiver(view);
  const margins = size > PREFERRED_EDGE_MARGIN * 2 + 10 ? [PREFERRED_EDGE_MARGIN, 0] : [0];

  for (const margin of margins) {
    for (const length of PREFERRED_ROAD_LENGTHS) {
      const hit = findBestSegmentOfLength({ flatMask, dist, hasRiver, size, length, margin });
      if (hit) return materializeRoadSegment(hit, size);
    }
  }
  for (const length of FALLBACK_ROAD_LENGTHS) {
    const hit = findBestSegmentOfLength({ flatMask, dist, hasRiver, size, length, margin: 0 });
    if (hit) return materializeRoadSegment(hit, size);
  }
  return null;
}

function collectRoadPoints(state: CitySimState, size: number): GridPoint[] {
  const seen = new Set<number>();
  const points: GridPoint[] = [];
  for (const seg of listRoadSegments(state)) {
    for (const tile of seg.tiles) {
      if (seen.has(tile)) continue;
      seen.add(tile);
      points.push({ x: tileXOf(tile, size), y: tileYOf(tile, size) });
    }
  }
  return points;
}

function computeDistanceToPoints(
  anchor: GridPoint,
  targets: readonly GridPoint[],
  centerFallback: number,
): number {
  if (targets.length === 0) {
    return Math.abs(anchor.x - centerFallback) + Math.abs(anchor.y - centerFallback);
  }
  let best = Number.MAX_SAFE_INTEGER;
  for (const pt of targets) {
    const d = Math.abs(anchor.x - pt.x) + Math.abs(anchor.y - pt.y);
    if (d < best) best = d;
  }
  return best;
}

function pickRecommendedAnchor(
  anchors: readonly GridPoint[],
  targets: readonly GridPoint[],
  size: number,
): GridPoint | null {
  if (anchors.length === 0) return null;
  const center = Math.trunc(size / 2);
  let bestAnchor: GridPoint | null = null;
  let bestDist = Number.MAX_SAFE_INTEGER;
  for (const anchor of anchors) {
    const dist = computeDistanceToPoints(anchor, targets, center);
    const isCloser =
      dist < bestDist ||
      (dist === bestDist &&
        bestAnchor !== null &&
        (anchor.y < bestAnchor.y || (anchor.y === bestAnchor.y && anchor.x < bestAnchor.x)));
    if (isCloser) {
      bestDist = dist;
      bestAnchor = anchor;
    }
  }
  return bestAnchor;
}

function collectFootprintTiles(
  anchors: readonly GridPoint[],
  width: number,
  depth: number,
  size: number,
): number[] {
  const tileSet = new Set<number>();
  for (const anchor of anchors) {
    for (let dy = 0; dy < depth; dy += 1) {
      for (let dx = 0; dx < width; dx += 1) {
        tileSet.add(tileIndexOf(anchor.x + dx, anchor.y + dy, size));
      }
    }
  }
  return Array.from(tileSet).sort((a, b) => a - b);
}

function addNearby2x2Anchors(x: number, y: number, size: number, candidateKeys: Set<number>): void {
  for (let dy = -2; dy <= 1; dy += 1) {
    for (let dx = -2; dx <= 1; dx += 1) {
      const ax = x + dx;
      const ay = y + dy;
      if (ax >= 0 && ay >= 0 && ax + 1 < size && ay + 1 < size) {
        candidateKeys.add(tileIndexOf(ax, ay, size));
      }
    }
  }
}

function toSortedGridPoints(keys: Iterable<number>, size: number): GridPoint[] {
  return Array.from(keys)
    .sort((a, b) => a - b)
    .map((idx) => ({ x: tileXOf(idx, size), y: tileYOf(idx, size) }));
}

function collectAnchorsNearNavigableRiver(view: SimTerrainView): GridPoint[] {
  const { size } = view;
  const candidateKeys = new Set<number>();
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (isNavigableRiverAt(view, tileIndexOf(x, y, size))) {
        addNearby2x2Anchors(x, y, size, candidateKeys);
      }
    }
  }
  return toSortedGridPoints(candidateKeys, size);
}

function evaluateUtilityPlantCandidates(params: {
  readonly view: SimTerrainView;
  readonly state: CitySimState;
  readonly subtype: 'waterPlant' | 'thermalPowerPlant';
  readonly candidates: readonly GridPoint[];
  readonly referenceTargets: readonly GridPoint[];
  readonly config: BalanceConfig;
  readonly climate: Climate;
}): UtilityPlacementCandidates {
  const { view, state, subtype, candidates, referenceTargets, config, climate } = params;
  const validAnchors: GridPoint[] = [];
  for (const anchor of candidates) {
    const preview = previewPlaceFacility(
      state,
      view,
      {
        kind: 'utility_plant',
        subtype,
        level: 1,
        anchorX: anchor.x,
        anchorY: anchor.y,
        cityClimate: climate,
      },
      config,
    );
    if (preview.valid) validAnchors.push(anchor);
  }
  return {
    validAnchors,
    highlightTiles: collectFootprintTiles(validAnchors, 2, 2, view.size),
    recommendedAnchor: pickRecommendedAnchor(validAnchors, referenceTargets, view.size),
  };
}

/**
 * 计算第 2 步可建 1 级水厂的沿通航河候选格与推荐落点（严格复用 `libs/sim` `previewPlaceFacility`）。
 */
export function findRiverWaterPlantTiles(
  terrain: TerrainData | SimTerrainView,
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  climate: Climate = 'temperate',
): UtilityPlacementCandidates {
  const view = toSimTerrainView(terrain);
  return evaluateUtilityPlantCandidates({
    view,
    state,
    subtype: 'waterPlant',
    candidates: collectAnchorsNearNavigableRiver(view),
    referenceTargets: collectRoadPoints(state, view.size),
    config,
    climate,
  });
}

function collectAnchorsNearRoads(roadPoints: readonly GridPoint[], size: number): GridPoint[] {
  const candidateKeys = new Set<number>();
  for (const pt of roadPoints) {
    addNearby2x2Anchors(pt.x, pt.y, size, candidateKeys);
  }
  return toSortedGridPoints(candidateKeys, size);
}

function findRoadCentroid(roadPoints: readonly GridPoint[]): GridPoint[] {
  if (roadPoints.length === 0) return [];
  let sumX = 0;
  let sumY = 0;
  for (const pt of roadPoints) {
    sumX += pt.x;
    sumY += pt.y;
  }
  return [
    {
      x: Math.trunc(sumX / roadPoints.length),
      y: Math.trunc(sumY / roadPoints.length),
    },
  ];
}

/**
 * 计算第 2 步可建 1 级火电厂的贴路平地候选格与推荐落点（严格复用 `libs/sim` `previewPlaceFacility`）。
 */
export function findRoadAdjacentPowerPlantTiles(
  terrain: TerrainData | SimTerrainView,
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  climate: Climate = 'temperate',
): UtilityPlacementCandidates {
  const view = toSimTerrainView(terrain);
  const roadPoints = collectRoadPoints(state, view.size);
  if (roadPoints.length === 0) {
    return { validAnchors: [], highlightTiles: [], recommendedAnchor: null };
  }
  return evaluateUtilityPlantCandidates({
    view,
    state,
    subtype: 'thermalPowerPlant',
    candidates: collectAnchorsNearRoads(roadPoints, view.size),
    referenceTargets: findRoadCentroid(roadPoints),
    config,
    climate,
  });
}

interface ZoneRectBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const ZONE_GUIDE_MAX_ROAD_SAMPLES = 48;
const ZONE_GUIDE_TOP_PRECHECK_LIMIT = 8;

function samplePointsEvenly(points: readonly GridPoint[], limit: number): readonly GridPoint[] {
  if (points.length <= limit) return points;
  const sampled: GridPoint[] = [];
  const step = points.length / limit;
  for (let i = 0; i < limit; i += 1) {
    const pt = points[Math.floor(i * step)];
    if (pt) sampled.push(pt);
  }
  return sampled;
}

function collectFacilityOccupiedTiles(state: CitySimState, size: number): Set<number> {
  const occupied = new Set<number>();
  for (const fac of state.facilities.values()) {
    for (let dy = 0; dy < fac.depth; dy += 1) {
      for (let dx = 0; dx < fac.width; dx += 1) {
        occupied.add(tileIndexOf(fac.anchorX + dx, fac.anchorY + dy, size));
      }
    }
  }
  return occupied;
}

function isOrthogonallyAdjacentToRoad(
  x: number,
  y: number,
  size: number,
  roadTiles: ReadonlySet<number>,
): boolean {
  for (const [dx, dy] of DIRS_4) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
    if (roadTiles.has(tileIndexOf(nx, ny, size))) return true;
  }
  return false;
}

function pushClampedZoneRect(out: Map<string, ZoneRectBox>, size: number, box: ZoneRectBox): void {
  const x0 = Math.max(0, Math.min(size - 1, box.minX));
  const y0 = Math.max(0, Math.min(size - 1, box.minY));
  const x1 = Math.max(x0, Math.min(size - 1, box.maxX));
  const y1 = Math.max(y0, Math.min(size - 1, box.maxY));
  const key = `${String(x0)},${String(y0)},${String(x1)},${String(y1)}`;
  if (!out.has(key)) out.set(key, { minX: x0, minY: y0, maxX: x1, maxY: y1 });
}

function buildZoneCandidateRects(
  roadPoints: readonly GridPoint[],
  size: number,
): readonly ZoneRectBox[] {
  const rects = new Map<string, ZoneRectBox>();
  for (const pt of samplePointsEvenly(roadPoints, ZONE_GUIDE_MAX_ROAD_SAMPLES)) {
    // 正交紧贴道路四侧的 4×3 / 3×4 示范框（近路边与道路距离恒为 1）
    pushClampedZoneRect(rects, size, {
      minX: pt.x,
      minY: pt.y - 3,
      maxX: pt.x + 3,
      maxY: pt.y - 1,
    });
    pushClampedZoneRect(rects, size, {
      minX: pt.x,
      minY: pt.y + 1,
      maxX: pt.x + 3,
      maxY: pt.y + 3,
    });
    pushClampedZoneRect(rects, size, {
      minX: pt.x - 3,
      minY: pt.y,
      maxX: pt.x - 1,
      maxY: pt.y + 3,
    });
    pushClampedZoneRect(rects, size, {
      minX: pt.x + 1,
      minY: pt.y,
      maxX: pt.x + 3,
      maxY: pt.y + 3,
    });
  }
  return Array.from(rects.values());
}

interface ScoredZoneCandidate {
  readonly rect: ZoneRectBox;
  readonly tiles: readonly number[];
  readonly adjacentCount: number;
  readonly blockedCount: number;
}

function isBetterZoneCandidate(a: ScoredZoneCandidate, b: ScoredZoneCandidate | null): boolean {
  if (!b) return true;
  if (a.tiles.length !== b.tiles.length) return a.tiles.length > b.tiles.length;
  if (a.adjacentCount !== b.adjacentCount) return a.adjacentCount > b.adjacentCount;
  if (a.blockedCount !== b.blockedCount) return a.blockedCount < b.blockedCount;
  if (a.rect.minY !== b.rect.minY) return a.rect.minY < b.rect.minY;
  return a.rect.minX < b.rect.minX;
}

function isTileBlockedForZonePrecheck(params: {
  readonly view: SimTerrainView;
  readonly state: CitySimState;
  readonly roadTiles: ReadonlySet<number>;
  readonly facilityTiles: ReadonlySet<number>;
  readonly x: number;
  readonly y: number;
  readonly idx: number;
}): boolean {
  const { view, state, roadTiles, facilityTiles, x, y, idx } = params;
  return (
    isWaterAt(view, idx) ||
    !isFlatTile(view, x, y) ||
    roadTiles.has(idx) ||
    facilityTiles.has(idx) ||
    (state.zoneGrid[idx] ?? 0) !== 0
  );
}

function precheckZoneRect(params: {
  readonly rect: ZoneRectBox;
  readonly view: SimTerrainView;
  readonly state: CitySimState;
  readonly roadTiles: ReadonlySet<number>;
  readonly facilityTiles: ReadonlySet<number>;
}): ScoredZoneCandidate | null {
  const { rect, view, state, roadTiles, facilityTiles } = params;
  const tiles: number[] = [];
  let adjacentCount = 0;
  let blockedCount = 0;
  for (let y = rect.minY; y <= rect.maxY; y += 1) {
    for (let x = rect.minX; x <= rect.maxX; x += 1) {
      const idx = tileIndexOf(x, y, view.size);
      if (isTileBlockedForZonePrecheck({ view, state, roadTiles, facilityTiles, x, y, idx })) {
        blockedCount += 1;
        continue;
      }
      tiles.push(idx);
      if (isOrthogonallyAdjacentToRoad(x, y, view.size, roadTiles)) adjacentCount += 1;
    }
  }
  return adjacentCount > 0 && tiles.length > 0
    ? { rect, tiles, adjacentCount, blockedCount }
    : null;
}

function toZoneGuideCandidateFromTiles(tiles: readonly number[], size: number): ZoneGuideCandidate {
  let minX = size;
  let minY = size;
  let maxX = 0;
  let maxY = 0;
  for (const idx of tiles) {
    const x = tileXOf(idx, size);
    const y = tileYOf(idx, size);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    tiles,
    start: { x: minX, y: minY },
    end: { x: maxX, y: maxY },
  };
}

function evaluateRectWithPreviewZoneBrush(params: {
  readonly rect: ZoneRectBox;
  readonly view: SimTerrainView;
  readonly state: CitySimState;
  readonly zoneType: 'residential' | 'industrial';
  readonly roadTiles: ReadonlySet<number>;
  readonly config: BalanceConfig;
}): ScoredZoneCandidate | null {
  const { rect, view, state, zoneType, roadTiles, config } = params;
  const preview = previewZoneBrush(
    state,
    view,
    {
      zone: zoneType,
      densityCap: 'low',
      rect: { x0: rect.minX, y0: rect.minY, x1: rect.maxX, y1: rect.maxY },
    },
    config,
  );
  if (!preview.valid) return null;
  const tiles: number[] = [];
  let adjacentCount = 0;
  for (const tile of preview.tiles) {
    if (tile.action !== 'new' || tile.unbuildableSlope || !isFlatTile(view, tile.x, tile.y)) {
      continue;
    }
    tiles.push(tile.tileIndex);
    if (isOrthogonallyAdjacentToRoad(tile.x, tile.y, view.size, roadTiles)) adjacentCount += 1;
  }
  if (adjacentCount === 0 || tiles.length === 0) return null;
  const blockedCount = preview.excludedWaterTiles.length + preview.slopeTiles.length;
  return { rect, tiles, adjacentCount, blockedCount };
}

function rankZonePrechecks(
  rects: readonly ZoneRectBox[],
  view: SimTerrainView,
  state: CitySimState,
  roadTiles: ReadonlySet<number>,
): ScoredZoneCandidate[] {
  const facilityTiles = collectFacilityOccupiedTiles(state, view.size);
  const scored: ScoredZoneCandidate[] = [];
  for (const rect of rects) {
    const res = precheckZoneRect({ rect, view, state, roadTiles, facilityTiles });
    if (res) scored.push(res);
  }
  scored.sort((a, b) => (isBetterZoneCandidate(a, b) ? -1 : 1));
  return scored;
}

function resolveZoneAnchorPoints(
  view: SimTerrainView,
  state: CitySimState,
): { readonly points: readonly GridPoint[]; readonly hasBuiltRoads: boolean } {
  const builtRoadPoints = collectRoadPoints(state, view.size);
  if (builtRoadPoints.length > 0) {
    return { points: builtRoadPoints, hasBuiltRoads: true };
  }
  const fallback = findRecommendedRoadSegment(view);
  const points =
    fallback?.tiles.map((idx) => ({
      x: tileXOf(idx, view.size),
      y: tileYOf(idx, view.size),
    })) ?? [];
  return { points, hasBuiltRoads: false };
}

function hasConstructingRoad(state: CitySimState): boolean {
  for (let slot = 0; slot < state.roads.count; slot += 1) {
    if (state.roads.status[slot] === OBJECT_STATUS_CODE.CONSTRUCTING) return true;
  }
  return false;
}

function pickBestVerifiedZoneCandidate(params: {
  readonly topCandidates: readonly ScoredZoneCandidate[];
  readonly view: SimTerrainView;
  readonly state: CitySimState;
  readonly zoneType: 'residential' | 'industrial';
  readonly roadTiles: ReadonlySet<number>;
  readonly config: BalanceConfig;
}): ScoredZoneCandidate | null {
  const { topCandidates, view, state, zoneType, roadTiles, config } = params;
  let best: ScoredZoneCandidate | null = null;
  const limit = Math.min(topCandidates.length, ZONE_GUIDE_TOP_PRECHECK_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    const cand = topCandidates[i];
    if (!cand) continue;
    const verified = evaluateRectWithPreviewZoneBrush({
      rect: cand.rect,
      view,
      state,
      zoneType,
      roadTiles,
      config,
    });
    if (verified && isBetterZoneCandidate(verified, best)) best = verified;
  }
  if (best) return best;
  // 若玩家所修道路尚在施工中（previewZoneBrush 仅认已完工普通路），回退到已预检的贴路平地示范框
  return hasConstructingRoad(state) ? (topCandidates[0] ?? null) : null;
}

/**
 * 计算第 3 步住宅 / 工业划区地图引导候选区域：
 * - 优先基于玩家实际已建道路生成正交紧贴道路（距离 = 1）的候选矩形并经 `previewZoneBrush` 校验；
 * - 尚未修路时优雅回退至 `findRecommendedRoadSegment` 旁平地候选格；
 * - 避开水体、坡地、已有设施与已有分区，保证示范格可真实长楼。
 */
export function findZoneGuideCandidate(
  terrain: TerrainData | SimTerrainView,
  state: CitySimState,
  zoneType: 'residential' | 'industrial',
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ZoneGuideCandidate | null {
  const view = toSimTerrainView(terrain);
  const { points, hasBuiltRoads } = resolveZoneAnchorPoints(view, state);
  if (points.length === 0) return null;

  const roadTiles = new Set(points.map((pt) => tileIndexOf(pt.x, pt.y, view.size)));
  const topCandidates = rankZonePrechecks(
    buildZoneCandidateRects(points, view.size),
    view,
    state,
    roadTiles,
  );
  if (topCandidates.length === 0) return null;

  const chosen = hasBuiltRoads
    ? pickBestVerifiedZoneCandidate({ topCandidates, view, state, zoneType, roadTiles, config })
    : (topCandidates[0] ?? null);
  return chosen ? toZoneGuideCandidateFromTiles(chosen.tiles, view.size) : null;
}

function bfsComponent(
  startIdx: number,
  riverMask: Uint8Array,
  visited: Uint8Array,
  size: number,
  queue: Int32Array,
): number[] {
  const comp: number[] = [];
  let head = 0;
  let tail = 0;
  visited[startIdx] = 1;
  queue[tail++] = startIdx;
  while (head < tail) {
    const cur = queue[head++] ?? 0;
    comp.push(cur);
    const cx = cur % size;
    const cy = Math.trunc(cur / size);
    for (const [dx, dy] of DIRS_8) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const nIdx = ny * size + nx;
      if (riverMask[nIdx] !== 1 || visited[nIdx] === 1) continue;
      visited[nIdx] = 1;
      queue[tail++] = nIdx;
    }
  }
  return comp;
}

function findLargestNavigableComponent(view: SimTerrainView): {
  readonly riverMask: Uint8Array;
  readonly component: number[];
} {
  const { size } = view;
  const total = size * size;
  const riverMask = new Uint8Array(total);
  const visited = new Uint8Array(total);
  let hasAny = false;
  for (let idx = 0; idx < total; idx += 1) {
    if (isNavigableRiverAt(view, idx)) {
      riverMask[idx] = 1;
      hasAny = true;
    }
  }
  if (!hasAny) return { riverMask, component: [] };

  const queue = new Int32Array(total);
  let largest: number[] = [];
  for (let idx = 0; idx < total; idx += 1) {
    if (riverMask[idx] !== 1 || visited[idx] === 1) continue;
    const comp = bfsComponent(idx, riverMask, visited, size, queue);
    if (comp.length > largest.length) largest = comp;
  }
  return { riverMask, component: largest };
}

function bfsFarthestInRiver(
  startIdx: number,
  riverMask: Uint8Array,
  size: number,
): { readonly farthestIdx: number; readonly parent: Int32Array } {
  const total = size * size;
  const parent = new Int32Array(total).fill(-2);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  parent[startIdx] = -1;
  queue[tail++] = startIdx;
  let farthestIdx = startIdx;

  while (head < tail) {
    const cur = queue[head++] ?? 0;
    farthestIdx = cur;
    const cx = cur % size;
    const cy = Math.trunc(cur / size);
    for (const [dx, dy] of DIRS_8) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const nIdx = ny * size + nx;
      if (riverMask[nIdx] !== 1 || parent[nIdx] !== -2) continue;
      parent[nIdx] = cur;
      queue[tail++] = nIdx;
    }
  }
  return { farthestIdx, parent };
}

function traceRiverPath(endIdx: number, parent: Int32Array, size: number): GridPoint[] {
  const raw: GridPoint[] = [];
  let cur = endIdx;
  while (cur >= 0) {
    raw.push({ x: tileXOf(cur, size), y: tileYOf(cur, size) });
    cur = parent[cur] ?? -1;
  }
  raw.reverse();
  const first = raw[0];
  const last = raw[raw.length - 1];
  if (first && last && (first.y > last.y || (first.y === last.y && first.x > last.x))) {
    raw.reverse();
  }
  return raw;
}

function reconstructAndSamplePath(
  endIdx: number,
  parent: Int32Array,
  size: number,
): readonly GridPoint[] {
  const raw = traceRiverPath(endIdx, parent, size);
  if (raw.length <= BOAT_PATH_SAMPLE_STEP * 2) return raw;
  const sampled: GridPoint[] = [];
  for (let i = 0; i < raw.length; i += BOAT_PATH_SAMPLE_STEP) {
    const pt = raw[i];
    if (pt) sampled.push(pt);
  }
  const tailPt = raw[raw.length - 1];
  const lastSampled = sampled[sampled.length - 1];
  if (tailPt && (lastSampled?.x !== tailPt.x || lastSampled.y !== tailPt.y)) {
    sampled.push(tailPt);
  }
  return sampled;
}

/**
 * 沿本城通航河位图提取穿城有序路径点列，供引导结束河船航行动效使用。
 * 无通航河格时返回空数组，优雅降级不抛错。
 */
export function findNavigableRiverBoatPath(
  terrain: TerrainData | SimTerrainView,
): readonly GridPoint[] {
  const view = toSimTerrainView(terrain);
  const { riverMask, component } = findLargestNavigableComponent(view);
  if (component.length === 0) return [];
  if (component.length === 1) {
    const only = component[0] ?? 0;
    return [{ x: tileXOf(only, view.size), y: tileYOf(only, view.size) }];
  }

  const seed = component[0] ?? 0;
  const pass1 = bfsFarthestInRiver(seed, riverMask, view.size);
  const pass2 = bfsFarthestInRiver(pass1.farthestIdx, riverMask, view.size);
  return reconstructAndSamplePath(pass2.farthestIdx, pass2.parent, view.size);
}
