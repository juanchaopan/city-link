/**
 * 路和铁轨的整理时机：工程完工、取消、撤销或拆除生效以后，把附近首尾相接的线合成一条。
 *
 * 撤销窗口里的工程、和它切口相邻的线都不动，所以撤销和取消总能按原来的编号还原；
 * 等窗口过了再整理。第一次见到的城市（新建或读档）整张图整理一遍，之后只看变动的格子附近。
 */

import type { SyncConstruction, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import { toSyncRoad } from './action-types';
import { decodeRoadGrade } from './codec-sections';
import type { LineRecord } from './line-joints';
import { tidyLineLayer } from './line-merge';
import type { LineRewrite, TidiedLine } from './line-merge';
import {
  addRoadSegment,
  allocateObjectId,
  getRailSegment,
  getRoadSegment,
  getRoadSegmentTiles,
  listRailSegments,
  OBJECT_STATUS_CODE,
  removeRailSegment,
  removeRoadSegment,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  upsertRailSegment,
} from './sim-state';
import type { CitySimState } from './sim-state';

/** 一次整理换掉的线：先删 `remove`，再写入 `upsert`；同一个编号可以两边都有。 */
export interface LineTidyChange {
  readonly roadsRemove: readonly number[];
  readonly roadsUpsert: readonly SyncRoadSegment[];
  readonly railsRemove: readonly number[];
  readonly railsUpsert: readonly SyncRailSegment[];
}

type TilesByLineId = ReadonlyMap<number, readonly number[]>;

interface LineTracker {
  /** 上一次看到的、还有工程记录的线；记录没了就说明这条线变了。 */
  underWork: TilesByLineId;
  /** 等着整理的格子；`all` 表示整张图。 */
  pending: Set<number> | 'all';
  /** 有线因为撤销窗口还没过而没整理，到这个时刻以后再试。 */
  retryAfterMs: number;
}

const NO_LINES: TilesByLineId = new Map();
const TRACKERS = new WeakMap<CitySimState, LineTracker>();

/** 要看接法的格子。 */
const CORE_BIT = 1;
/** 再往外扩一格，用来找全碰到这些格子的线。 */
const NEAR_BIT = 2;

function readLinesUnderWork(state: CitySimState, known: TilesByLineId): TilesByLineId {
  if (state.constructions.size === 0) return NO_LINES;
  const lines = new Map<number, readonly number[]>();
  for (const { objectId } of state.constructions.values()) {
    const tiles =
      known.get(objectId) ??
      (getRoadSegment(state, objectId) ?? getRailSegment(state, objectId))?.tiles;
    if (tiles) lines.set(objectId, tiles);
  }
  return lines;
}

function refreshTracker(state: CitySimState): LineTracker {
  const tracker = TRACKERS.get(state) ?? { underWork: NO_LINES, pending: 'all', retryAfterMs: 0 };
  TRACKERS.set(state, tracker);
  const underWork = readLinesUnderWork(state, tracker.underWork);
  for (const [id, tiles] of tracker.underWork) {
    if (underWork.has(id)) continue;
    tracker.retryAfterMs = 0;
    if (tracker.pending === 'all') continue;
    for (const tile of tiles) tracker.pending.add(tile);
  }
  tracker.underWork = underWork;
  return tracker;
}

function markAround(marks: Uint8Array, tile: number, reach: number, bit: number): void {
  const x = tile & 255;
  const y = tile >> 8;
  for (let ny = Math.max(0, y - reach); ny <= Math.min(SIM_MAP_SIZE - 1, y + reach); ny++) {
    for (let nx = Math.max(0, x - reach); nx <= Math.min(SIM_MAP_SIZE - 1, x + reach); nx++) {
      const index = ny * SIM_MAP_SIZE + nx;
      marks[index] = (marks[index] ?? 0) | bit;
    }
  }
}

function markPendingArea(pending: Set<number> | 'all'): Uint8Array {
  const marks = new Uint8Array(SIM_TILE_COUNT);
  if (pending === 'all') return marks.fill(CORE_BIT | NEAR_BIT);
  for (const tile of pending) {
    markAround(marks, tile, 1, CORE_BIT);
    markAround(marks, tile, 2, NEAR_BIT);
  }
  return marks;
}

interface UndoWindowArea {
  /** 撤销窗口里的线占的格子和邻格；端点落在这里的线可能是切口留下的，先不动。 */
  readonly marks: Uint8Array;
  readonly closesAtMs: number;
}

function readUndoWindows(
  state: CitySimState,
  underWork: TilesByLineId,
  simNowMs: number,
): UndoWindowArea {
  const marks = new Uint8Array(SIM_TILE_COUNT);
  let closesAtMs = 0;
  const isOpen = ({ undoUntil }: SyncConstruction): boolean => simNowMs <= undoUntil;
  for (const construction of state.constructions.values()) {
    const tiles = underWork.get(construction.objectId);
    if (!tiles || !isOpen(construction)) continue;
    closesAtMs = Math.max(closesAtMs, construction.undoUntil);
    for (const tile of tiles) markAround(marks, tile, 1, CORE_BIT);
  }
  return { marks, closesAtMs };
}

interface TidyPass {
  readonly state: CitySimState;
  readonly area: Uint8Array;
  readonly underWork: TilesByLineId;
  readonly undoMarks: Uint8Array;
  /** 有线因为撤销窗口没有整理。 */
  postponed: boolean;
}

function touchesArea(tiles: readonly number[] | Uint16Array, area: Uint8Array): boolean {
  for (const tile of tiles) {
    if (((area[tile] ?? 0) & NEAR_BIT) !== 0) return true;
  }
  return false;
}

function toLineRecord(
  pass: TidyPass,
  line: { readonly id: number; readonly kind: number; readonly isActive: boolean },
  tiles: readonly number[],
): LineRecord {
  const isMarked = (tile = 0): boolean => (pass.undoMarks[tile] ?? 0) !== 0;
  const isNearCut = isMarked(tiles[0]) || isMarked(tiles[tiles.length - 1]);
  if (isNearCut) pass.postponed = true;
  const settled = line.isActive && !isNearCut && !pass.underWork.has(line.id);
  return { id: line.id, kind: line.kind, settled, tiles };
}

/** 普通路、地面高速、高架高速互不相接，各成一层。 */
function collectRoadLayers(pass: TidyPass): LineRecord[][] {
  const { roads } = pass.state;
  const layers: LineRecord[][] = [[], [], []];
  for (let slot = 0; slot < roads.count; slot++) {
    const tiles = getRoadSegmentTiles(pass.state, slot);
    if (!touchesArea(tiles, pass.area)) continue;
    const grade = roads.grade[slot] ?? 0;
    const elevated = roads.elevated[slot] ?? 0;
    const line = {
      id: roads.id[slot] ?? 0,
      kind: grade * 2 + elevated,
      isActive: roads.status[slot] === OBJECT_STATUS_CODE.ACTIVE,
    };
    const layer = grade === ROAD_GRADE_CODE.HIGHWAY ? 1 + elevated : 0;
    layers[layer]?.push(toLineRecord(pass, line, Array.from(tiles)));
  }
  return layers;
}

function collectRails(pass: TidyPass): LineRecord[] {
  return listRailSegments(pass.state)
    .filter(({ tiles }) => touchesArea(tiles, pass.area))
    .map(({ id, tiles }) =>
      toLineRecord(pass, { id, kind: 0, isActive: pass.state.rails.has(id) }, tiles),
    );
}

/**
 * 有两个端点碰在一起的格子也要看，哪怕离变动的地方很远：一圈线在别处断开以后，
 * 原来的接头就成了两条线相接的地方；还是一圈的，要知道接头能不能换到别的格子。
 */
function coverSharedEnds(area: Uint8Array, layer: readonly LineRecord[]): boolean {
  const seen = new Set<number>();
  let grown = false;
  for (const { tiles } of layer) {
    const ends = tiles.length > 1 ? [tiles[0] ?? 0, tiles[tiles.length - 1] ?? 0] : tiles;
    for (const tile of ends) {
      if (seen.has(tile) && ((area[tile] ?? 0) & CORE_BIT) === 0) {
        markAround(area, tile, 0, CORE_BIT);
        markAround(area, tile, 1, NEAR_BIT);
        grown = true;
      }
      seen.add(tile);
    }
  }
  return grown;
}

interface TidyLayers {
  readonly roads: readonly LineRecord[][];
  readonly rails: LineRecord[];
}

/** 这次要整理的各层线，每层按编号升序。 */
function readLayers(pass: TidyPass): TidyLayers {
  let layers: TidyLayers;
  let grownCount: number;
  do {
    layers = { roads: collectRoadLayers(pass), rails: collectRails(pass) };
    grownCount = [...layers.roads, layers.rails].filter((layer) =>
      coverSharedEnds(pass.area, layer),
    ).length;
  } while (grownCount > 0);
  for (const layer of [...layers.roads, layers.rails]) layer.sort((a, b) => a.id - b.id);
  return layers;
}

function rewriteRoads(
  state: CitySimState,
  { released, lines, reoriented }: LineRewrite,
): SyncRoadSegment[] {
  for (const id of released) removeRoadSegment(state, id);
  for (const { id } of [...lines, ...reoriented]) {
    if (id !== undefined) removeRoadSegment(state, id);
  }
  const add = ({ id, kind, tiles }: TidiedLine): SyncRoadSegment[] => {
    const addedId = addRoadSegment(state, {
      ...(id === undefined ? {} : { id }),
      grade: decodeRoadGrade(kind >> 1),
      elevated: kind % 2 === 1,
      tiles,
      status: 'active',
    });
    const segment = getRoadSegment(state, addedId);
    return segment ? [toSyncRoad(segment)] : [];
  };
  reoriented.forEach(add);
  return lines.flatMap(add);
}

function rewriteRails(
  state: CitySimState,
  { released, lines, reoriented }: LineRewrite,
): SyncRailSegment[] {
  for (const id of released) removeRailSegment(state, id);
  const write = ({ id, tiles }: TidiedLine): SyncRailSegment => {
    const rail = { id: id ?? allocateObjectId(state), tiles: [...tiles], length: tiles.length };
    upsertRailSegment(state, rail);
    return rail;
  };
  reoriented.forEach(write);
  return lines.map(write);
}

/** 整理不改变哪一格有路、哪里相通，只有路网图要按新的分段重建，其余派生结果照旧有效。 */
function keepDerivedResults<T>(state: CitySimState, rewrite: () => T): T {
  const {
    utilitiesDirty,
    serviceCoverageDirty,
    envDynamicDirty,
    nearbyMallDirty,
    zoneCandidatesDirty,
  } = state;
  const result = rewrite();
  Object.assign(state, {
    utilitiesDirty,
    serviceCoverageDirty,
    envDynamicDirty,
    nearbyMallDirty,
    zoneCandidatesDirty,
  });
  return result;
}

function runTidyPass(pass: TidyPass): LineTidyChange | undefined {
  const { state } = pass;
  const { roads, rails } = readLayers(pass);
  const isCore = (tile: number): boolean => ((pass.area[tile] ?? 0) & CORE_BIT) !== 0;
  const roadRewrites = roads.map((layer) => tidyLineLayer(layer, isCore));
  const railRewrite = tidyLineLayer(rails, isCore);
  const { roadsUpsert, railsUpsert } = keepDerivedResults(state, () => ({
    roadsUpsert: roadRewrites.flatMap((rewrite) => rewriteRoads(state, rewrite)),
    railsUpsert: rewriteRails(state, railRewrite),
  }));
  const roadsRemove = roadRewrites.flatMap(({ released }) => released).sort((a, b) => a - b);
  const railsRemove = railRewrite.released;
  const changeCount =
    roadsRemove.length + roadsUpsert.length + railsRemove.length + railsUpsert.length;
  return changeCount > 0 ? { roadsRemove, roadsUpsert, railsRemove, railsUpsert } : undefined;
}

/** 整理上次之后变动过的路和铁轨，返回换掉的线；没有变化时返回 undefined。 */
export function tidyLines(state: CitySimState, simNowMs: number): LineTidyChange | undefined {
  const tracker = refreshTracker(state);
  const { pending, underWork } = tracker;
  if (pending !== 'all' && pending.size === 0) return undefined;
  if (simNowMs <= tracker.retryAfterMs) return undefined;

  const undo = readUndoWindows(state, underWork, simNowMs);
  const pass: TidyPass = {
    state,
    area: markPendingArea(pending),
    underWork,
    undoMarks: undo.marks,
    postponed: false,
  };
  const change = runTidyPass(pass);
  if (pass.postponed) tracker.retryAfterMs = undo.closesAtMs;
  else tracker.pending = new Set();
  return change;
}
