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
  previewPlaceFacility,
  type SimTerrainView,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';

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

/** 将 `TerrainData` 或 `SimTerrainView` 归一化为 `SimTerrainView`。 */
export function toSimTerrainView(terrain: TerrainData | SimTerrainView): SimTerrainView {
  if ('header' in terrain) {
    return {
      size: terrain.header.mapSize,
      heights: terrain.heights,
      surface: terrain.surface,
      navigableBits: terrain.navigableBits,
      coastal: terrain.header.flags.coastal,
    };
  }
  return terrain;
}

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

function scanHorizontalSegments(ctx: RoadScanContext): ScoredRoadCandidate | null {
  const { flatMask, dist, hasRiver, size, length, margin } = ctx;
  let best: ScoredRoadCandidate | null = null;
  const maxY = size - 1 - margin;
  const maxX = size - 1 - margin;
  for (let y = margin; y <= maxY; y += 1) {
    let run = 0;
    const rowOffset = y * size;
    for (let x = margin; x <= maxX; x += 1) {
      run = flatMask[rowOffset + x] === 1 ? run + 1 : 0;
      if (run < length) continue;
      const cand = scoreSegment({
        startX: x - length + 1,
        startY: y,
        length,
        orientation: 'horizontal',
        size,
        dist,
        hasRiver,
      });
      if (isBetterRoadCandidate(cand, best)) best = cand;
    }
  }
  return best;
}

function scanVerticalSegments(ctx: RoadScanContext): ScoredRoadCandidate | null {
  const { flatMask, dist, hasRiver, size, length, margin } = ctx;
  let best: ScoredRoadCandidate | null = null;
  const maxY = size - 1 - margin;
  const maxX = size - 1 - margin;
  for (let x = margin; x <= maxX; x += 1) {
    let run = 0;
    for (let y = margin; y <= maxY; y += 1) {
      run = flatMask[y * size + x] === 1 ? run + 1 : 0;
      if (run < length) continue;
      const cand = scoreSegment({
        startX: x,
        startY: y - length + 1,
        length,
        orientation: 'vertical',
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
  const hBest = scanHorizontalSegments(ctx);
  const vBest = scanVerticalSegments(ctx);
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
  return Array.from(candidateKeys)
    .sort((a, b) => a - b)
    .map((idx) => ({ x: tileXOf(idx, size), y: tileYOf(idx, size) }));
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
  const candidates = collectAnchorsNearNavigableRiver(view);
  const validAnchors: GridPoint[] = [];

  for (const anchor of candidates) {
    const preview = previewPlaceFacility(
      state,
      view,
      {
        kind: 'utility_plant',
        subtype: 'waterPlant',
        level: 1,
        anchorX: anchor.x,
        anchorY: anchor.y,
        cityClimate: climate,
      },
      config,
    );
    if (preview.valid) validAnchors.push(anchor);
  }

  const roadPoints = collectRoadPoints(state, view.size);
  return {
    validAnchors,
    highlightTiles: collectFootprintTiles(validAnchors, 2, 2, view.size),
    recommendedAnchor: pickRecommendedAnchor(validAnchors, roadPoints, view.size),
  };
}

function collectAnchorsNearRoads(roadPoints: readonly GridPoint[], size: number): GridPoint[] {
  const candidateKeys = new Set<number>();
  for (const pt of roadPoints) {
    addNearby2x2Anchors(pt.x, pt.y, size, candidateKeys);
  }
  return Array.from(candidateKeys)
    .sort((a, b) => a - b)
    .map((idx) => ({ x: tileXOf(idx, size), y: tileYOf(idx, size) }));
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

  const candidates = collectAnchorsNearRoads(roadPoints, view.size);
  const validAnchors: GridPoint[] = [];
  for (const anchor of candidates) {
    const preview = previewPlaceFacility(
      state,
      view,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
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
    recommendedAnchor: pickRecommendedAnchor(validAnchors, findRoadCentroid(roadPoints), view.size),
  };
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
