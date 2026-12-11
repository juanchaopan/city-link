import type {
  ConstructionKind,
  ObjectStatus,
  RoadGrade,
  SyncConstruction,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CitySaveData,
  type CitySimState,
  createCitySimState,
  DEFAULT_FRAME_BUDGET_MS,
  exportCitySave,
  getRoadSegment,
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  type IntersectionKind,
  loadCitySaveIntoState,
  OBJECT_STATUS_CODE,
  rebuildRoadGridAndGraph,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SimScheduler,
  type SimSchedulerEvent,
  type SimStepHandler,
  type SimTerrainView,
  type SimTickResult,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import { computeGameClock, type GameClockSnapshot } from './game-clock';

/** 工程完工后地图金色高亮闪光持续时长（毫秒）。 */
export const COMPLETION_FLASH_DURATION_MS = 400;

const CHUNK_SHIFT = 4;
const CHUNKS_PER_AXIS = SIM_MAP_SIZE >> CHUNK_SHIFT;

/** 发生变更需要重绘的 16×16 渲染分块坐标。 */
export interface DirtyChunkCoord {
  readonly cx: number;
  readonly cy: number;
  readonly index: number;
}

/** 面向渲染与 UI 的只读工程进度项。 */
export interface ReadonlyConstructionProgress {
  readonly constructionId: number;
  readonly objectId: number;
  readonly kind: ConstructionKind;
  readonly fromLevel: number;
  readonly toLevel: number;
  readonly startedAt: number;
  readonly finishAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly progress: number;
  readonly remainingMs: number;
}

/** 面向渲染与 UI 的只读道路段项。 */
export interface ReadonlyRoadRenderItem {
  readonly id: number;
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly status: ObjectStatus;
  readonly tiles: readonly number[];
  readonly length: number;
  readonly construction?: ReadonlyConstructionProgress;
}

/** 面向渲染与 UI 的只读路口项。 */
export interface ReadonlyIntersectionRenderItem {
  readonly id: number;
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
  readonly kind: IntersectionKind;
  readonly userOverride: boolean;
  readonly legCount: number;
  readonly capacityPcu: number;
}

/** 面向渲染与 UI 的只读设施项（匝道、立交、奖励建筑等）。 */
export interface ReadonlyFacilityRenderItem {
  readonly id: number;
  readonly kind: SyncFacilityObject['kind'];
  readonly subtype: string;
  readonly level: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly status: ObjectStatus;
  readonly construction?: ReadonlyConstructionProgress;
}

/** 面向渲染层的只读建筑轮廓项（用于征收与拆除高亮）。 */
export interface ReadonlyBuildingRenderItem {
  readonly id: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly status: ObjectStatus;
}

/** 近期完工闪光项（400 ms 淡出）。 */
export interface CompletionFlashItem {
  readonly objectId: number;
  readonly tiles: readonly number[];
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly intensity: number;
}

/** 供 render 与 ui 层只读消费的城市道路/工地/已清森林快照。 */
export interface ReadonlyRoadRenderSnapshot {
  readonly version: number;
  readonly money: number;
  readonly level: number;
  readonly xp: number;
  readonly simTime: number;
  readonly simNowMs: number;
  readonly roads: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly facilities: readonly ReadonlyFacilityRenderItem[];
  readonly buildings: readonly ReadonlyBuildingRenderItem[];
  readonly constructions: readonly ReadonlyConstructionProgress[];
  readonly clearedForestBits: Uint8Array;
  readonly clearedForestTiles: number;
  readonly completionFlashes: readonly CompletionFlashItem[];
}

/** 单帧模拟推进摘要。 */
export interface SimFrameStepResult {
  readonly tick: SimTickResult;
  readonly events: readonly SimSchedulerEvent[];
  readonly dirtyChunks: readonly DirtyChunkCoord[];
  readonly completedFlashes: readonly CompletionFlashItem[];
  readonly hasActiveFlashes: boolean;
}

/** 构造城市模拟会话的参数。 */
export interface CitySimSessionOptions {
  readonly terrain: TerrainData | SimTerrainView;
  readonly climate?: Climate;
  readonly initialSave?: CitySaveData;
  readonly money?: number;
  readonly level?: number;
  readonly xp?: number;
  readonly clockOriginMs?: number;
  readonly config?: BalanceConfig;
  readonly frameBudgetMs?: number;
  readonly perfNow?: () => number;
}

/** 城市模拟元数据同步补丁。 */
export interface CitySimMetaPatch {
  readonly money?: number;
  readonly level?: number;
  readonly xp?: number;
  readonly saveSeq?: number;
  readonly creditsApplied?: number;
}

/** 封装 `CitySimState` 与 4 ms 预算 `SimScheduler` 的客户端模拟会话。 */
export interface CitySimSession {
  getState(): CitySimState;
  getTerrainView(): SimTerrainView;
  getClimate(): Climate;
  getConfig(): BalanceConfig;
  getVersion(): number;
  getGameClock(simNowMs: number): GameClockSnapshot;
  loadSave(save: CitySaveData, overrides?: CitySimMetaPatch): void;
  exportSave(saveSeq?: number): CitySaveData;
  syncMeta(patch: CitySimMetaPatch): void;
  stepFrame(simNowMs: number, perfNowMs?: number): SimFrameStepResult;
  markTilesDirty(tiles: Iterable<number>): readonly DirtyChunkCoord[];
  markAllChunksDirty(): void;
  consumeDirtyChunks(): readonly DirtyChunkCoord[];
  notifyStateMutated(dirtyTiles?: Iterable<number>, simNowMs?: number): void;
  getRenderSnapshot(simNowMs?: number): ReadonlyRoadRenderSnapshot;
  subscribe(listener: (snapshot: ReadonlyRoadRenderSnapshot) => void): () => void;
  registerRealtimeStep(name: string, run: SimStepHandler): void;
  registerHourlyStep(name: string, run: SimStepHandler): void;
  registerDailyStep(hourSlot: number, name: string, run: SimStepHandler): void;
}

interface ActiveFlashEntry {
  readonly objectId: number;
  readonly tiles: readonly number[];
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}

interface SessionRuntime {
  readonly terrain: SimTerrainView;
  readonly climate: Climate;
  readonly config: BalanceConfig;
  readonly clockOriginMs: number | null;
  scheduler: SimScheduler;
  readonly listeners: Set<(snapshot: ReadonlyRoadRenderSnapshot) => void>;
  readonly pendingDirtyChunkIndices: Set<number>;
  readonly flashes: ActiveFlashEntry[];
  state: CitySimState;
  version: number;
  lastSimNowMs: number | null;
  subSecondRemainderMs: number;
  perfNowOverride: number | null;
  cachedSnapshot: ReadonlyRoadRenderSnapshot | null;
  cachedSnapshotVersion: number;
  cachedSnapshotSimNowMs: number;
}

function isTerrainData(terrain: TerrainData | SimTerrainView): terrain is TerrainData {
  return 'header' in terrain;
}

/** 将 `@city-link/terrain/codec` 的 `TerrainData` 转为 `libs/sim` 所需的轻量地形视图。 */
export function toSimTerrainView(terrain: TerrainData | SimTerrainView): SimTerrainView {
  if (!isTerrainData(terrain)) return terrain;
  return {
    size: terrain.header.mapSize,
    heights: terrain.heights,
    surface: terrain.surface,
  };
}

/** 收集一组格索引涉及的去重 16×16 渲染分块坐标。 */
export function collectChunksForTiles(tiles: Iterable<number>): DirtyChunkCoord[] {
  const seen = new Set<number>();
  const chunks: DirtyChunkCoord[] = [];
  for (const tile of tiles) {
    if (tile < 0 || tile >= SIM_MAP_SIZE * SIM_MAP_SIZE) continue;
    const cx = tileXOf(tile, SIM_MAP_SIZE) >> CHUNK_SHIFT;
    const cy = tileYOf(tile, SIM_MAP_SIZE) >> CHUNK_SHIFT;
    const index = cy * CHUNKS_PER_AXIS + cx;
    if (seen.has(index)) continue;
    seen.add(index);
    chunks.push({ cx, cy, index });
  }
  chunks.sort((a, b) => a.index - b.index);
  return chunks;
}

/** 收集矩形占地涉及的所有格索引。 */
export function collectTilesForRect(rect: {
  anchorX: number;
  anchorY: number;
  width: number;
  depth: number;
}): number[] {
  const tiles: number[] = [];
  for (let dy = 0; dy < rect.depth; dy += 1) {
    const y = rect.anchorY + dy;
    if (y < 0 || y >= SIM_MAP_SIZE) continue;
    for (let dx = 0; dx < rect.width; dx += 1) {
      const x = rect.anchorX + dx;
      if (x < 0 || x >= SIM_MAP_SIZE) continue;
      tiles.push(tileIndexOf(x, y, SIM_MAP_SIZE));
    }
  }
  return tiles;
}

function decodeGradeFromCode(code: number): RoadGrade {
  if (code === ROAD_GRADE_CODE.FOUR_LANE) return 'four_lane';
  if (code === ROAD_GRADE_CODE.HIGHWAY) return 'highway';
  return 'two_lane';
}

function decodeStatusFromCode(code: number): ObjectStatus {
  switch (code) {
    case OBJECT_STATUS_CODE.CONSTRUCTING:
      return 'constructing';
    case OBJECT_STATUS_CODE.UPGRADING:
      return 'upgrading';
    case OBJECT_STATUS_CODE.REBUILDING:
      return 'rebuilding';
    case OBJECT_STATUS_CODE.VACATING:
      return 'vacating';
    case OBJECT_STATUS_CODE.DEMOLISHING:
      return 'demolishing';
    default:
      return 'active';
  }
}

function buildConstructionProgress(
  c: SyncConstruction,
  simNowMs: number,
): ReadonlyConstructionProgress {
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const elapsedMs = Math.max(0, simNowMs - c.startedAt);
  const progress = Math.min(1, elapsedMs / totalMs);
  const remainingMs = Math.max(0, c.finishAt - simNowMs);
  return {
    constructionId: c.id,
    objectId: c.objectId,
    kind: c.kind,
    fromLevel: c.fromLevel,
    toLevel: c.toLevel,
    startedAt: c.startedAt,
    finishAt: c.finishAt,
    undoUntil: c.undoUntil,
    paid: c.paid,
    progress,
    remainingMs,
  };
}

function collectObjectTiles(state: CitySimState, objectId: number): number[] {
  const road = getRoadSegment(state, objectId);
  if (road) return [...road.tiles];
  const fac = state.facilities.get(objectId);
  if (fac) return collectTilesForRect(fac);
  const bld = state.buildings.get(objectId);
  if (bld) return collectTilesForRect(bld);
  return [];
}

function snapshotExpiringTargetTiles(state: CitySimState, simNowMs: number): Map<number, number[]> {
  const tileMap = new Map<number, number[]>();
  for (const c of state.constructions.values()) {
    if (c.kind === 'demolish' && c.undoUntil < simNowMs) {
      tileMap.set(c.objectId, collectObjectTiles(state, c.objectId));
    }
  }
  for (const b of state.buildings.values()) {
    if (b.status === 'vacating') {
      tileMap.set(b.id, collectTilesForRect(b));
    }
  }
  return tileMap;
}

function recordDirtyTiles(rt: SessionRuntime, tiles: Iterable<number>): DirtyChunkCoord[] {
  const chunks = collectChunksForTiles(tiles);
  for (const chunk of chunks) {
    rt.pendingDirtyChunkIndices.add(chunk.index);
  }
  return chunks;
}

function applyMetaPatch(state: CitySimState, patch?: CitySimMetaPatch): void {
  if (!patch) return;
  if (patch.money !== undefined) state.money = patch.money;
  if (patch.level !== undefined) state.level = patch.level;
  if (patch.xp !== undefined) state.xp = patch.xp;
  if (patch.saveSeq !== undefined) state.saveSeq = patch.saveSeq;
  if (patch.creditsApplied !== undefined) state.creditsApplied = patch.creditsApplied;
}

function computeDeltaSimSec(rt: SessionRuntime, simNowMs: number): number {
  if (rt.clockOriginMs !== null) {
    const targetSec = Math.max(0, Math.floor((simNowMs - rt.clockOriginMs) / 1_000));
    return Math.max(0, targetSec - rt.state.simTime);
  }
  if (rt.lastSimNowMs === null) return 0;
  const elapsedMs = Math.max(0, simNowMs - rt.lastSimNowMs) + rt.subSecondRemainderMs;
  const wholeSec = Math.floor(elapsedMs / 1_000);
  rt.subSecondRemainderMs = elapsedMs - wholeSec * 1_000;
  return wholeSec;
}

function buildRoadItems(
  state: CitySimState,
  byObjectId: Map<number, ReadonlyConstructionProgress>,
): ReadonlyRoadRenderItem[] {
  const { roads } = state;
  const items: ReadonlyRoadRenderItem[] = [];
  for (let slot = 0; slot < roads.count; slot += 1) {
    const id = roads.id[slot] ?? 0;
    const tileView = getRoadSegmentTiles(state, slot);
    const construction = byObjectId.get(id);
    items.push({
      id,
      grade: decodeGradeFromCode(roads.grade[slot] ?? 0),
      elevated: (roads.elevated[slot] ?? 0) !== 0,
      status: decodeStatusFromCode(roads.status[slot] ?? 1),
      tiles: Array.from(tileView),
      length: roads.length[slot] ?? tileView.length,
      ...(construction ? { construction } : {}),
    });
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

function buildIntersectionItems(state: CitySimState): ReadonlyIntersectionRenderItem[] {
  const { intersections } = state;
  const items: ReadonlyIntersectionRenderItem[] = [];
  for (let slot = 0; slot < intersections.count; slot += 1) {
    const tileIndex = intersections.tileIndex[slot] ?? 0;
    const kind: IntersectionKind =
      (intersections.kind[slot] ?? 0) === INTERSECTION_KIND_CODE.ROUNDABOUT
        ? 'roundabout'
        : 'signal';
    items.push({
      id: intersections.id[slot] ?? 0,
      tileIndex,
      x: tileXOf(tileIndex, SIM_MAP_SIZE),
      y: tileYOf(tileIndex, SIM_MAP_SIZE),
      kind,
      userOverride: (intersections.userOverride[slot] ?? 0) !== 0,
      legCount: intersections.legCount[slot] ?? 0,
      capacityPcu: intersections.capacityPcu[slot] ?? 0,
    });
  }
  items.sort((a, b) => a.tileIndex - b.tileIndex);
  return items;
}

function buildFacilityItems(
  state: CitySimState,
  byObjectId: Map<number, ReadonlyConstructionProgress>,
): ReadonlyFacilityRenderItem[] {
  const items: ReadonlyFacilityRenderItem[] = [];
  for (const fac of state.facilities.values()) {
    const construction = byObjectId.get(fac.id);
    items.push({
      id: fac.id,
      kind: fac.kind,
      subtype: fac.subtype,
      level: fac.level,
      anchorX: fac.anchorX,
      anchorY: fac.anchorY,
      width: fac.width,
      depth: fac.depth,
      status: fac.status,
      ...(construction ? { construction } : {}),
    });
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

function buildBuildingItems(state: CitySimState): ReadonlyBuildingRenderItem[] {
  const items: ReadonlyBuildingRenderItem[] = [];
  for (const b of state.buildings.values()) {
    items.push({
      id: b.id,
      anchorX: b.anchorX,
      anchorY: b.anchorY,
      width: b.width,
      depth: b.depth,
      status: b.status,
    });
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

function buildFlashItems(
  flashes: readonly ActiveFlashEntry[],
  simNowMs: number,
): CompletionFlashItem[] {
  const out: CompletionFlashItem[] = [];
  for (const f of flashes) {
    if (f.expiresAtMs <= simNowMs) continue;
    const remain = f.expiresAtMs - simNowMs;
    const total = Math.max(1, f.expiresAtMs - f.startedAtMs);
    out.push({
      objectId: f.objectId,
      tiles: f.tiles,
      startedAtMs: f.startedAtMs,
      expiresAtMs: f.expiresAtMs,
      intensity: Math.max(0, Math.min(1, remain / total)),
    });
  }
  return out;
}

function buildRenderSnapshot(rt: SessionRuntime, simNowMs: number): ReadonlyRoadRenderSnapshot {
  if (
    rt.cachedSnapshot &&
    rt.cachedSnapshotVersion === rt.version &&
    rt.cachedSnapshotSimNowMs === simNowMs
  ) {
    return rt.cachedSnapshot;
  }

  const constructions: ReadonlyConstructionProgress[] = [];
  const byObjectId = new Map<number, ReadonlyConstructionProgress>();
  for (const c of rt.state.constructions.values()) {
    const item = buildConstructionProgress(c, simNowMs);
    constructions.push(item);
    byObjectId.set(c.objectId, item);
  }
  constructions.sort((a, b) => a.constructionId - b.constructionId);

  const snapshot: ReadonlyRoadRenderSnapshot = {
    version: rt.version,
    money: rt.state.money,
    level: rt.state.level,
    xp: rt.state.xp,
    simTime: rt.state.simTime,
    simNowMs,
    roads: buildRoadItems(rt.state, byObjectId),
    intersections: buildIntersectionItems(rt.state),
    facilities: buildFacilityItems(rt.state, byObjectId),
    buildings: buildBuildingItems(rt.state),
    constructions,
    clearedForestBits: rt.state.clearedForestBits,
    clearedForestTiles: rt.state.clearedForestTiles,
    completionFlashes: buildFlashItems(rt.flashes, simNowMs),
  };

  rt.cachedSnapshot = snapshot;
  rt.cachedSnapshotVersion = rt.version;
  rt.cachedSnapshotSimNowMs = simNowMs;
  return snapshot;
}

function emitSnapshot(rt: SessionRuntime, simNowMs: number): void {
  if (rt.listeners.size === 0) return;
  const snap = buildRenderSnapshot(rt, simNowMs);
  for (const listener of rt.listeners) {
    listener(snap);
  }
}

function pruneExpiredFlashes(rt: SessionRuntime, simNowMs: number): boolean {
  let removed = false;
  for (let i = rt.flashes.length - 1; i >= 0; i -= 1) {
    const item = rt.flashes[i];
    if (!item || item.expiresAtMs <= simNowMs) {
      rt.flashes.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function handleTickEvents(
  rt: SessionRuntime,
  events: readonly SimSchedulerEvent[],
  preTickTiles: Map<number, number[]>,
  simNowMs: number,
): { dirtyTiles: number[]; newFlashes: CompletionFlashItem[] } {
  const dirtyTiles: number[] = [];
  const newFlashes: CompletionFlashItem[] = [];

  for (const ev of events) {
    if (ev.type === 'construction_completed') {
      const tiles = collectObjectTiles(rt.state, ev.objectId);
      dirtyTiles.push(...tiles);
      if (tiles.length > 0) {
        const entry: ActiveFlashEntry = {
          objectId: ev.objectId,
          tiles,
          startedAtMs: simNowMs,
          expiresAtMs: simNowMs + COMPLETION_FLASH_DURATION_MS,
        };
        rt.flashes.push(entry);
        newFlashes.push({ ...entry, intensity: 1 });
      }
    } else if (ev.type === 'demolition_finalized' || ev.type === 'vacating_removed') {
      const tiles = preTickTiles.get(ev.objectId);
      if (tiles) dirtyTiles.push(...tiles);
    }
  }
  return { dirtyTiles, newFlashes };
}

function runStepFrame(
  rt: SessionRuntime,
  simNowMs: number,
  perfNowMs?: number,
): SimFrameStepResult {
  const deltaSimSec = computeDeltaSimSec(rt, simNowMs);
  rt.lastSimNowMs = simNowMs;
  const preTickTiles = snapshotExpiringTargetTiles(rt.state, simNowMs);

  rt.perfNowOverride = perfNowMs ?? null;
  let tick: SimTickResult;
  try {
    tick = rt.scheduler.tick(rt.state, simNowMs, deltaSimSec);
  } finally {
    rt.perfNowOverride = null;
  }

  const pruned = pruneExpiredFlashes(rt, simNowMs);
  const { dirtyTiles, newFlashes } = handleTickEvents(rt, tick.events, preTickTiles, simNowMs);
  const dirtyChunks = dirtyTiles.length > 0 ? recordDirtyTiles(rt, dirtyTiles) : [];

  const mutated = tick.events.length > 0 || pruned || deltaSimSec > 0;
  if (mutated) {
    rt.version += 1;
    emitSnapshot(rt, simNowMs);
  }

  return {
    tick,
    events: tick.events,
    dirtyChunks,
    completedFlashes: newFlashes,
    hasActiveFlashes: rt.flashes.length > 0,
  };
}

function createInitialState(options: CitySimSessionOptions, config: BalanceConfig): CitySimState {
  if (options.initialSave) {
    const loaded = loadCitySaveIntoState(options.initialSave, config);
    applyMetaPatch(loaded, {
      ...(options.money !== undefined ? { money: options.money } : {}),
      ...(options.level !== undefined ? { level: options.level } : {}),
      ...(options.xp !== undefined ? { xp: options.xp } : {}),
    });
    return loaded;
  }
  const state = createCitySimState({
    ...(options.money !== undefined ? { money: options.money } : {}),
    ...(options.level !== undefined ? { level: options.level } : {}),
    ...(options.xp !== undefined ? { xp: options.xp } : {}),
  });
  rebuildRoadGridAndGraph(state, config);
  return state;
}

function drainDirtyChunks(rt: SessionRuntime): DirtyChunkCoord[] {
  if (rt.pendingDirtyChunkIndices.size === 0) return [];
  const out: DirtyChunkCoord[] = [];
  for (const index of rt.pendingDirtyChunkIndices) {
    out.push({
      cx: index % CHUNKS_PER_AXIS,
      cy: Math.floor(index / CHUNKS_PER_AXIS),
      index,
    });
  }
  rt.pendingDirtyChunkIndices.clear();
  out.sort((a, b) => a.index - b.index);
  return out;
}

function createSessionRuntime(
  options: CitySimSessionOptions,
  config: BalanceConfig,
): SessionRuntime {
  const terrain = toSimTerrainView(options.terrain);
  const climate: Climate =
    options.climate ??
    (isTerrainData(options.terrain) ? options.terrain.header.climate : 'temperate');
  const state = createInitialState(options, config);

  const rt: SessionRuntime = {
    terrain,
    climate,
    config,
    clockOriginMs: options.clockOriginMs ?? null,
    scheduler: null as unknown as SimScheduler,
    listeners: new Set(),
    pendingDirtyChunkIndices: new Set(),
    flashes: [],
    state,
    version: 1,
    lastSimNowMs: null,
    subSecondRemainderMs: 0,
    perfNowOverride: null,
    cachedSnapshot: null,
    cachedSnapshotVersion: 0,
    cachedSnapshotSimNowMs: -1,
  };

  const nowMsFn = (): number => {
    if (options.perfNow) return options.perfNow();
    if (rt.perfNowOverride !== null) return rt.perfNowOverride;
    return typeof performance !== 'undefined' ? performance.now() : 0;
  };
  const scheduler = new SimScheduler({
    nowMs: nowMsFn,
    frameBudgetMs: options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS,
    config,
  });
  scheduler.initializeFromState(state);
  rt.scheduler = scheduler;
  return rt;
}

function markAllRuntimeChunksDirty(rt: SessionRuntime): void {
  const total = CHUNKS_PER_AXIS * CHUNKS_PER_AXIS;
  for (let i = 0; i < total; i += 1) rt.pendingDirtyChunkIndices.add(i);
}

/** 创建驱动客户端模拟与渲染快照的城市模拟会话（4 ms 帧预算调度 + CTSV v1/v2 存档）。 */
export function createCitySimSession(options: CitySimSessionOptions): CitySimSession {
  const config = options.config ?? BALANCE_CONFIG_V1;
  const rt = createSessionRuntime(options, config);

  return {
    getState: () => rt.state,
    getTerrainView: () => rt.terrain,
    getClimate: () => rt.climate,
    getConfig: () => rt.config,
    getVersion: () => rt.version,
    getGameClock: (simNowMs) => computeGameClock(simNowMs, rt.clockOriginMs ?? 0),
    loadSave(save, overrides) {
      rt.state = loadCitySaveIntoState(save, rt.config);
      applyMetaPatch(rt.state, overrides);
      rt.scheduler.initializeFromState(rt.state);
      rt.flashes.length = 0;
      rt.subSecondRemainderMs = 0;
      markAllRuntimeChunksDirty(rt);
      rt.version += 1;
      emitSnapshot(rt, rt.lastSimNowMs ?? 0);
    },
    exportSave(saveSeq) {
      if (saveSeq !== undefined) rt.state.saveSeq = saveSeq;
      return exportCitySave(rt.state);
    },
    syncMeta(patch) {
      applyMetaPatch(rt.state, patch);
      rt.version += 1;
      emitSnapshot(rt, rt.lastSimNowMs ?? 0);
    },
    stepFrame: (simNowMs, perfNowMs) => runStepFrame(rt, simNowMs, perfNowMs),
    markTilesDirty: (tiles) => recordDirtyTiles(rt, tiles),
    markAllChunksDirty: () => {
      markAllRuntimeChunksDirty(rt);
    },
    consumeDirtyChunks: () => drainDirtyChunks(rt),
    notifyStateMutated(dirtyTiles, simNowMs) {
      if (dirtyTiles) recordDirtyTiles(rt, dirtyTiles);
      rt.version += 1;
      emitSnapshot(rt, simNowMs ?? rt.lastSimNowMs ?? 0);
    },
    getRenderSnapshot: (simNowMs) => buildRenderSnapshot(rt, simNowMs ?? rt.lastSimNowMs ?? 0),
    subscribe(listener) {
      rt.listeners.add(listener);
      return () => {
        rt.listeners.delete(listener);
      };
    },
    registerRealtimeStep: (name, run) => {
      rt.scheduler.registerRealtimeStep(name, run);
    },
    registerHourlyStep: (name, run) => {
      rt.scheduler.registerHourlyStep(name, run);
    },
    registerDailyStep: (hourSlot, name, run) => {
      rt.scheduler.registerDailyStep(hourSlot, name, run);
    },
  };
}
