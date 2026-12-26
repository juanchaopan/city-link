/**
 * 边界接口几何、正交接入、对面 5×4 净空与修到边界 6 项前置检查（纯整数确定性）。
 *
 * 客户端 D3b/D3c 实时预览与服务端 `border.checkEdge` / `city.sync` `build_border`
 * 共用同一套判定函数，不读本地时间，不使用任何浮点数学函数。
 */

import type {
  BorderCellRange,
  BorderPortHead,
  BorderPortKind,
  EdgeDirection,
  ImmediateOpReasonCode,
  SyncRailSegment,
  SyncRoadSegment,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { ceilDiv, clampInt } from './fixed-math';
import type { GridPoint } from './road-geometry';
import { SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';

const MAX_COORD = SIM_MAP_SIZE - 1;
const MS_PER_DAY = 86_400_000;

/** 边界接口最小合法格号（避开四角 4 格）。 */
export const MIN_BORDER_CELL = 4;

/** 边界接口最大合法格号（避开四角 4 格）。 */
export const MAX_BORDER_CELL = 251;

/** 对面边界向城内检查的净空深度（含边界格本身，深度 0..3 共 4 格）。 */
export const BORDER_CHECK_DEPTH = 4;

/** 对面边界沿边向两侧扩展的净空半宽（-2..+2 共 5 格宽）。 */
export const BORDER_CHECK_HALF_WIDTH = 2;

/** 5×4 净空区对高速/铁路干线与已有接口额外外扩的缓冲格数。 */
export const BORDER_TRUNK_BUFFER = 1;

/** 客户端拖动虚影首次触发 `border.checkEdge` 的离边距离（格）。 */
export const BORDER_DRAG_TRIGGER_DIST = 8;

const OPPOSITE_EDGE: Readonly<Record<EdgeDirection, EdgeDirection>> = {
  N: 'S',
  S: 'N',
  W: 'E',
  E: 'W',
};

const EDGE_SORT_ORDER: Readonly<Record<EdgeDirection, number>> = {
  N: 0,
  E: 1,
  S: 2,
  W: 3,
};

/** 道路或铁路段中提取出的单处合法正交贴边接入点。 */
export interface OrthogonalBorderEntry {
  readonly edge: EdgeDirection;
  readonly cell: number;
  readonly tileIndex: number;
}

/** 带通道类型的合法正交贴边接入点。 */
export interface TypedOrthogonalBorderEntry extends OrthogonalBorderEntry {
  readonly kind: BorderPortKind;
}

/** 对面边界 5×4 净空与干线缓冲检查输入。 */
export interface NeighborBorderClearanceInput {
  /** 邻居侧对应的边界方向（我方 N 边对应邻居 S 边，可通过 `oppositeEdge(ourEdge)` 获得）。 */
  readonly neighborEdge: EdgeDirection;
  /** 邻居已核设施矩形占位列表。 */
  readonly neighborObjects: readonly FacilityFootprintRect[];
  /** 邻居已核高速干线与铁路干线所占格索引集合（0..65535）。 */
  readonly neighborTrunkTiles: Iterable<number>;
  /** 邻居在 `neighborEdge` 边上已有的接口格号列表。 */
  readonly neighborExistingEdgePortCells?: readonly number[];
}

/** 计算单条边界可建格闭区间列表的输入。 */
export interface AllowedBorderCellRangesInput extends NeighborBorderClearanceInput {
  /** 邻居对应边的地形可建区间（`slot.edge_buildable`）。 */
  readonly edgeBuildableRanges: readonly BorderCellRange[];
  /** 同 `border_pair` 另一种 `kind` 的已有接口格号（无则为 null / undefined）。 */
  readonly otherKindCell?: number | null;
  readonly config?: BalanceConfig;
}

/** 整边可建性前置检查输入（不含具体选点，供 `border.checkEdge` 与 D3c 共用）。 */
export interface BorderEdgeBlockCheckInput {
  /** 对面位置是否有在用城市。 */
  readonly hasNeighborCity: boolean;
  /** 对面在用城市保护期到期时刻（ms，null 表示不在保护期）。 */
  readonly neighborProtectedUntil: number | null;
  /** 同 `border_pair` 同种 `kind` 本侧当前线头类型。 */
  readonly ourHead: BorderPortHead;
  /** 同 `border_pair` 同种 `kind` 对侧当前线头类型。 */
  readonly neighborHead: BorderPortHead;
  /** 本侧冷却期到期时刻（ms，null 表示无冷却）。 */
  readonly cooldownUntil: number | null;
  /** 当前服务端时间（ms）。 */
  readonly nowMs: number;
}

/** 修到边界完整 6 项前置检查输入（供客户端确认与服务端 `build_border` 共用）。 */
export interface BuildBorderPrecheckInput extends BorderEdgeBlockCheckInput {
  /** 拟修建边界接口的格号。 */
  readonly cell: number;
  /** 经地形、间距与对面 5×4 净空裁剪后的可建格区间。 */
  readonly allowedCellRanges: readonly BorderCellRange[];
  /** 同 `border_pair` 另一种 `kind` 的已有接口格号（用于区分 `TOO_CLOSE` 与 `CELL_UNBUILDABLE`）。 */
  readonly otherKindCell?: number | null;
  /** 本侧方案是否垂直（正交）顶到边界格 `cell`。 */
  readonly orthogonalEntry: boolean;
  /** 本侧方案合入路网/铁路网后是否连到本城主片普通路网。 */
  readonly connectedToMainNet: boolean;
  readonly config?: BalanceConfig;
}

/** 返回与指定边界相对的邻居侧边界方向（N↔S、E↔W）。 */
export function oppositeEdge(edge: EdgeDirection): EdgeDirection {
  return OPPOSITE_EDGE[edge];
}

/** 判断格号是否为避开四角 4 格的合法整数边界格（4..251）。 */
export function isValidBorderCell(cell: number): boolean {
  return Number.isSafeInteger(cell) && cell >= MIN_BORDER_CELL && cell <= MAX_BORDER_CELL;
}

/** 计算指定边与格号对应的边界格坐标（N→(cell,0)、S→(cell,255)、W→(0,cell)、E→(255,cell)）。 */
export function getBorderTileCoord(edge: EdgeDirection, cell: number): GridPoint {
  switch (edge) {
    case 'N':
      return { x: cell, y: 0 };
    case 'S':
      return { x: cell, y: MAX_COORD };
    case 'W':
      return { x: 0, y: cell };
    case 'E':
      return { x: MAX_COORD, y: cell };
  }
}

/** 计算指定边与格号对应的边界格行主序索引。 */
export function getBorderTileIndex(edge: EdgeDirection, cell: number): number {
  const pt = getBorderTileCoord(edge, cell);
  return tileIndexOf(pt.x, pt.y);
}

/** 计算从边界格向城内推进 `depth` 格（默认 1 格）的坐标。 */
export function getBorderInwardTileCoord(edge: EdgeDirection, cell: number, depth = 1): GridPoint {
  switch (edge) {
    case 'N':
      return { x: cell, y: depth };
    case 'S':
      return { x: cell, y: MAX_COORD - depth };
    case 'W':
      return { x: depth, y: cell };
    case 'E':
      return { x: MAX_COORD - depth, y: cell };
  }
}

/** 计算从边界格向城内推进 `depth` 格（默认 1 格）的行主序索引。 */
export function getBorderInwardTileIndex(edge: EdgeDirection, cell: number, depth = 1): number {
  const pt = getBorderInwardTileCoord(edge, cell, depth);
  return tileIndexOf(pt.x, pt.y);
}

/**
 * 计算某边某格向城内延伸的 5×4 净空矩形（`buffer = 0`）或外扩缓冲矩形（`buffer = 1`）。
 */
export function getBorderClearanceRect(
  edge: EdgeDirection,
  cell: number,
  buffer = 0,
): FacilityFootprintRect {
  const halfW = BORDER_CHECK_HALF_WIDTH + buffer;
  const maxDepth = BORDER_CHECK_DEPTH - 1 + buffer;
  const latMin = clampInt(cell - halfW, 0, MAX_COORD);
  const latMax = clampInt(cell + halfW, 0, MAX_COORD);
  if (edge === 'N' || edge === 'S') {
    const y0 = edge === 'N' ? 0 : clampInt(MAX_COORD - maxDepth, 0, MAX_COORD);
    const y1 = edge === 'N' ? clampInt(maxDepth, 0, MAX_COORD) : MAX_COORD;
    return { anchorX: latMin, anchorY: y0, width: latMax - latMin + 1, depth: y1 - y0 + 1 };
  }
  const x0 = edge === 'W' ? 0 : clampInt(MAX_COORD - maxDepth, 0, MAX_COORD);
  const x1 = edge === 'W' ? clampInt(maxDepth, 0, MAX_COORD) : MAX_COORD;
  return { anchorX: x0, anchorY: latMin, width: x1 - x0 + 1, depth: latMax - latMin + 1 };
}

function hasOnlyInwardNeighbors(
  tiles: readonly number[],
  index: number,
  inwardTile: number,
): boolean {
  const prev = index > 0 ? tiles[index - 1] : undefined;
  const next = index + 1 < tiles.length ? tiles[index + 1] : undefined;
  if (prev !== undefined && prev !== inwardTile) return false;
  if (next !== undefined && next !== inwardTile) return false;
  return prev === inwardTile || next === inwardTile;
}

/**
 * 校验道路/铁路段进入边界格 `(edge, cell)` 的最后一步是否垂直（正交）顶到该边界。
 *
 * 仅当路径包含 `(inward, border)` 或 `(border, inward)` 且路径上所有与 `border` 相邻的步均为 `inward`
 * 时返回 `true`；斜着顶到边界、沿边平行贴行或四角越界均返回 `false`。
 */
export function isOrthogonalBorderEntry(
  edge: EdgeDirection,
  cell: number,
  tiles: readonly number[],
): boolean {
  if (!isValidBorderCell(cell) || tiles.length < 2) return false;
  const borderTile = getBorderTileIndex(edge, cell);
  const inwardTile = getBorderInwardTileIndex(edge, cell, 1);
  let hasBorderStep = false;
  for (let i = 0; i < tiles.length; i++) {
    if (tiles[i] !== borderTile) continue;
    if (!hasOnlyInwardNeighbors(tiles, i, inwardTile)) return false;
    hasBorderStep = true;
  }
  return hasBorderStep;
}

function isInMapTileIndex(tileIndex: number): boolean {
  return Number.isSafeInteger(tileIndex) && tileIndex >= 0 && tileIndex < SIM_TILE_COUNT;
}

function classifyBorderTile(tileIndex: number): OrthogonalBorderEntry | null {
  if (!isInMapTileIndex(tileIndex)) return null;
  const x = tileXOf(tileIndex);
  const y = tileYOf(tileIndex);
  if (isValidBorderCell(x)) {
    if (y === 0) return { edge: 'N', cell: x, tileIndex };
    if (y === MAX_COORD) return { edge: 'S', cell: x, tileIndex };
  }
  if (isValidBorderCell(y)) {
    if (x === 0) return { edge: 'W', cell: y, tileIndex };
    if (x === MAX_COORD) return { edge: 'E', cell: y, tileIndex };
  }
  return null;
}

function compareBorderEntries(a: OrthogonalBorderEntry, b: OrthogonalBorderEntry): number {
  const edgeDiff = EDGE_SORT_ORDER[a.edge] - EDGE_SORT_ORDER[b.edge];
  return edgeDiff !== 0 ? edgeDiff : a.cell - b.cell;
}

/** 从单条道路或铁路格序列中提取所有合法正交贴边接入点（去重并按边与格号升序排列）。 */
export function extractOrthogonalBorderEntriesFromTiles(
  tiles: readonly number[],
): OrthogonalBorderEntry[] {
  if (tiles.length < 2) return [];
  const found = new Map<number, OrthogonalBorderEntry>();
  for (const tile of tiles) {
    if (found.has(tile)) continue;
    const candidate = classifyBorderTile(tile);
    if (candidate && isOrthogonalBorderEntry(candidate.edge, candidate.cell, tiles)) {
      found.set(tile, candidate);
    }
  }
  return Array.from(found.values()).sort(compareBorderEntries);
}

/** 从一批道路段与铁路段中提取所有贴边且正交接入的高速/铁路边界接口候选（去重并排序）。 */
export function extractOrthogonalBorderEntries(input: {
  readonly roads?: readonly Pick<SyncRoadSegment, 'grade' | 'tiles'>[];
  readonly rails?: readonly Pick<SyncRailSegment, 'tiles'>[];
}): TypedOrthogonalBorderEntry[] {
  const found = new Map<string, TypedOrthogonalBorderEntry>();
  const collect = (tiles: readonly number[], kind: BorderPortKind): void => {
    for (const entry of extractOrthogonalBorderEntriesFromTiles(tiles)) {
      const key = `${kind}:${entry.edge}:${String(entry.cell)}`;
      if (!found.has(key)) found.set(key, { ...entry, kind });
    }
  };
  for (const road of input.roads ?? []) {
    if (road.grade === 'highway') collect(road.tiles, 'highway');
  }
  for (const rail of input.rails ?? []) {
    collect(rail.tiles, 'rail');
  }
  return Array.from(found.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'highway' ? -1 : 1;
    return compareBorderEntries(a, b);
  });
}

/** 从已核道路段与铁路段中收集全部高速干线与铁路干线格索引。 */
export function collectTrunkTilesFromSegments(
  roads: readonly Pick<SyncRoadSegment, 'grade' | 'tiles'>[],
  rails: readonly Pick<SyncRailSegment, 'tiles'>[],
): Set<number> {
  const trunkTiles = new Set<number>();
  for (const road of roads) {
    if (road.grade !== 'highway') continue;
    for (const tile of road.tiles) trunkTiles.add(tile);
  }
  for (const rail of rails) {
    for (const tile of rail.tiles) trunkTiles.add(tile);
  }
  return trunkTiles;
}

/** 合并并规范化闭区间列表（自动丢弃非法区间，输出按 `start` 升序的不重叠区间）。 */
export function mergeBorderCellRanges(ranges: readonly BorderCellRange[]): BorderCellRange[] {
  const valid = ranges
    .filter(
      (r) =>
        Number.isSafeInteger(r.start) &&
        Number.isSafeInteger(r.end) &&
        r.start <= r.end &&
        r.end >= 0 &&
        r.start <= MAX_COORD,
    )
    .map((r) => ({ start: clampInt(r.start, 0, MAX_COORD), end: clampInt(r.end, 0, MAX_COORD) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: BorderCellRange[] = [];
  for (const cur of valid) {
    const prev = merged[merged.length - 1];
    if (prev && cur.start <= prev.end + 1) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, cur.end) };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/** 判断指定格号是否落在有序或无序闭区间列表内。 */
export function isCellInBorderRanges(cell: number, ranges: readonly BorderCellRange[]): boolean {
  if (!Number.isSafeInteger(cell)) return false;
  for (const range of ranges) {
    if (cell >= range.start && cell <= range.end) return true;
  }
  return false;
}

function rectsOverlap(a: FacilityFootprintRect, b: FacilityFootprintRect): boolean {
  return (
    a.anchorX < b.anchorX + b.width &&
    b.anchorX < a.anchorX + a.width &&
    a.anchorY < b.anchorY + b.depth &&
    b.anchorY < a.anchorY + a.depth
  );
}

function isTileInsideRect(tileIndex: number, rect: FacilityFootprintRect): boolean {
  if (tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) return false;
  const x = tileXOf(tileIndex);
  const y = tileYOf(tileIndex);
  return (
    x >= rect.anchorX &&
    x < rect.anchorX + rect.width &&
    y >= rect.anchorY &&
    y < rect.anchorY + rect.depth
  );
}

/**
 * 单格检查邻居侧 `neighborEdge` 上格号 `cell` 是否满足 5×4 设施净空及外扩 1 格干线/接口缓冲。
 */
export function isNeighborBorderCellClear(
  cell: number,
  input: NeighborBorderClearanceInput,
): boolean {
  if (!isValidBorderCell(cell)) return false;
  const clearanceRect = getBorderClearanceRect(input.neighborEdge, cell, 0);
  for (const obj of input.neighborObjects) {
    if (rectsOverlap(clearanceRect, obj)) return false;
  }
  const bufferRect = getBorderClearanceRect(input.neighborEdge, cell, BORDER_TRUNK_BUFFER);
  for (const tile of input.neighborTrunkTiles) {
    if (isTileInsideRect(tile, bufferRect)) return false;
  }
  const bufferHalfW = BORDER_CHECK_HALF_WIDTH + BORDER_TRUNK_BUFFER;
  for (const portCell of input.neighborExistingEdgePortCells ?? []) {
    if (Math.abs(cell - portCell) <= bufferHalfW) return false;
  }
  return true;
}

function clearMaskInterval(mask: Uint8Array, from: number, to: number): void {
  const start = clampInt(from, MIN_BORDER_CELL, MAX_BORDER_CELL);
  const end = clampInt(to, MIN_BORDER_CELL, MAX_BORDER_CELL);
  if (from > MAX_BORDER_CELL || to < MIN_BORDER_CELL) return;
  for (let c = start; c <= end; c++) {
    mask[c] = 0;
  }
}

function getObjectLateralSpanInDepth(
  obj: FacilityFootprintRect,
  edge: EdgeDirection,
  maxDepth: number,
): { readonly start: number; readonly end: number } | null {
  if (edge === 'N') {
    return obj.anchorY <= maxDepth
      ? { start: obj.anchorX, end: obj.anchorX + obj.width - 1 }
      : null;
  }
  if (edge === 'S') {
    return obj.anchorY + obj.depth - 1 >= MAX_COORD - maxDepth
      ? { start: obj.anchorX, end: obj.anchorX + obj.width - 1 }
      : null;
  }
  if (edge === 'W') {
    return obj.anchorX <= maxDepth
      ? { start: obj.anchorY, end: obj.anchorY + obj.depth - 1 }
      : null;
  }
  return obj.anchorX + obj.width - 1 >= MAX_COORD - maxDepth
    ? { start: obj.anchorY, end: obj.anchorY + obj.depth - 1 }
    : null;
}

function getTileDepthAndLateral(
  tileIndex: number,
  edge: EdgeDirection,
): { readonly depth: number; readonly lateral: number } | null {
  if (tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) return null;
  const x = tileXOf(tileIndex);
  const y = tileYOf(tileIndex);
  if (edge === 'N') return { depth: y, lateral: x };
  if (edge === 'S') return { depth: MAX_COORD - y, lateral: x };
  if (edge === 'W') return { depth: x, lateral: y };
  return { depth: MAX_COORD - x, lateral: y };
}

function applyMaskConstraints(
  allowed: Uint8Array,
  input: AllowedBorderCellRangesInput,
  minSpacing: number,
): void {
  if (input.otherKindCell != null && Number.isSafeInteger(input.otherKindCell)) {
    clearMaskInterval(
      allowed,
      input.otherKindCell - (minSpacing - 1),
      input.otherKindCell + (minSpacing - 1),
    );
  }
  const objMaxDepth = BORDER_CHECK_DEPTH - 1;
  for (const obj of input.neighborObjects) {
    const span = getObjectLateralSpanInDepth(obj, input.neighborEdge, objMaxDepth);
    if (span) {
      clearMaskInterval(
        allowed,
        span.start - BORDER_CHECK_HALF_WIDTH,
        span.end + BORDER_CHECK_HALF_WIDTH,
      );
    }
  }
  const trunkMaxDepth = objMaxDepth + BORDER_TRUNK_BUFFER;
  const trunkHalfW = BORDER_CHECK_HALF_WIDTH + BORDER_TRUNK_BUFFER;
  for (const tile of input.neighborTrunkTiles) {
    const pos = getTileDepthAndLateral(tile, input.neighborEdge);
    if (pos && pos.depth <= trunkMaxDepth) {
      clearMaskInterval(allowed, pos.lateral - trunkHalfW, pos.lateral + trunkHalfW);
    }
  }
  for (const portCell of input.neighborExistingEdgePortCells ?? []) {
    clearMaskInterval(allowed, portCell - trunkHalfW, portCell + trunkHalfW);
  }
}

/**
 * 计算某条共享边上所有允许新修线头的合并闭区间列表：
 * 1. 将 `edgeBuildableRanges` 裁剪到 `[4, 251]`；
 * 2. 排除与同 `border_pair` 异种接口间距 `< minBorderPortSpacing (8)` 的格；
 * 3. 排除对面 5×4 矩形内有邻居设施，或外扩 1 格缓冲内有高速/铁路干线或已有接口的格；
 * 4. 合并为有序闭区间数组 `{ start, end }[]`。
 */
export function computeAllowedBorderCellRanges(
  input: AllowedBorderCellRangesInput,
): BorderCellRange[] {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const allowed = new Uint8Array(SIM_MAP_SIZE);
  for (const range of input.edgeBuildableRanges) {
    if (range.start > range.end) continue;
    const start = Math.max(MIN_BORDER_CELL, range.start);
    const end = Math.min(MAX_BORDER_CELL, range.end);
    for (let c = start; c <= end; c++) {
      allowed[c] = 1;
    }
  }
  applyMaskConstraints(allowed, input, config.map.worldRules.minBorderPortSpacing);

  const result: BorderCellRange[] = [];
  let runStart = -1;
  for (let c = MIN_BORDER_CELL; c <= MAX_BORDER_CELL; c++) {
    if (allowed[c] === 1) {
      if (runStart < 0) runStart = c;
    } else if (runStart >= 0) {
      result.push({ start: runStart, end: c - 1 });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    result.push({ start: runStart, end: MAX_BORDER_CELL });
  }
  return result;
}

/** 计算距离到期时刻 `untilMs` 剩余的向上取整现实天数（已到期或为空返回 0）。 */
export function computeRemainingDaysCeil(
  untilMs: number | null | undefined,
  nowMs: number,
): number {
  if (untilMs == null || untilMs <= nowMs) return 0;
  return ceilDiv(untilMs - nowMs, MS_PER_DAY);
}

/** 计算拆掉无人接线头后的冷却期剩余天数（向上取整，无冷却返回 0）。 */
export function computeCooldownDaysLeft(
  cooldownUntil: number | null | undefined,
  nowMs: number,
): number {
  return computeRemainingDaysCeil(cooldownUntil, nowMs);
}

/** 计算新城市保护期剩余天数（向上取整，已过保护期返回 0）。 */
export function computeProtectionDaysLeft(
  protectedUntil: number | null | undefined,
  nowMs: number,
): number {
  return computeRemainingDaysCeil(protectedUntil, nowMs);
}

/**
 * 整边前置检查（6 项检查的前 4 项：空白位置、保护期、唯一性/已被占、冷却期）。
 *
 * 供 `border.checkEdge` 与 `evaluateBuildBorderPrecheck` 共用。
 */
export function evaluateEdgeLevelBorderBlock(
  input: BorderEdgeBlockCheckInput,
): ImmediateOpReasonCode | null {
  if (!input.hasNeighborCity) return 'EMPTY_SLOT';
  if (input.neighborProtectedUntil != null && input.neighborProtectedUntil > input.nowMs) {
    return 'NEIGHBOR_PROTECTED';
  }
  if (input.ourHead !== 'none') return 'ALREADY_EXISTS';
  if (input.neighborHead !== 'none') return 'TAKEN_BY_NEIGHBOR';
  if (input.cooldownUntil != null && input.cooldownUntil > input.nowMs) return 'COOLDOWN';
  return null;
}

/**
 * 修到边界 6 项共用检查，按设计优先级返回首个拒绝原因码，全部通过返回 `null`：
 * 1. 对面空白位置 → `EMPTY_SLOT`
 * 2. 对面保护期内 → `NEIGHBOR_PROTECTED`
 * 3. 同 pair 同种已有 → 本侧 `ALREADY_EXISTS` / 对侧 `TAKEN_BY_NEIGHBOR`
 * 4. 本侧冷却期内 → `COOLDOWN`
 * 5. 格号越界、与异种接口过近（`TOO_CLOSE`）、不在可建区间或非正交接入（`CELL_UNBUILDABLE`）
 * 6. 未连到本城主路网 → `NOT_CONNECTED_MAIN_NET`
 */
export function evaluateBuildBorderPrecheck(
  input: BuildBorderPrecheckInput,
): ImmediateOpReasonCode | null {
  const edgeBlock = evaluateEdgeLevelBorderBlock(input);
  if (edgeBlock !== null) return edgeBlock;
  if (!isValidBorderCell(input.cell)) return 'CELL_UNBUILDABLE';

  const config = input.config ?? BALANCE_CONFIG_V1;
  const minSpacing = config.map.worldRules.minBorderPortSpacing;
  if (input.otherKindCell != null && Math.abs(input.cell - input.otherKindCell) < minSpacing) {
    return 'TOO_CLOSE';
  }
  if (!input.orthogonalEntry || !isCellInBorderRanges(input.cell, input.allowedCellRanges)) {
    return 'CELL_UNBUILDABLE';
  }
  if (!input.connectedToMainNet) return 'NOT_CONNECTED_MAIN_NET';
  return null;
}
