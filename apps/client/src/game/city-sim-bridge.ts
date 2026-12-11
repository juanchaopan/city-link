import type {
  BuildingType,
  ConstructionKind,
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CitySaveData,
  type CitySimState,
  createCitySimState,
  decodeObjectStatus,
  decodeRoadGrade,
  DEFAULT_FRAME_BUDGET_MS,
  exportCitySave,
  getRoadSegment,
  getRoadSegmentTiles,
  INTERSECTION_KIND_CODE,
  type IntersectionKind,
  loadCitySaveIntoState,
  rebuildRoadGridAndGraph,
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
  readonly type: BuildingType;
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
  readonly syncChanges: Partial<SyncChanges> | null;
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
  setMoney(money: number): void;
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

interface CachedStaticRenderLists {
  readonly version: number;
  readonly roadsBase: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly facilitiesBase: readonly ReadonlyFacilityRenderItem[];
  readonly buildings: readonly ReadonlyBuildingRenderItem[];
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
  cachedStatic: CachedStaticRenderLists | null;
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

type ExpiringObjectKind = 'road' | 'facility' | 'building' | 'rail';

interface ExpiringTargetInfo {
  readonly kind: ExpiringObjectKind;
  readonly tiles: number[];
}

interface PreTickExpiringSnapshot {
  readonly targets: Map<number, ExpiringTargetInfo> | null;
  readonly vacatingBuildingIds: Set<number> | null;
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

function inspectExpiringObject(state: CitySimState, objectId: number): ExpiringTargetInfo | null {
  const road = getRoadSegment(state, objectId);
  if (road) return { kind: 'road', tiles: [...road.tiles] };
  const fac = state.facilities.get(objectId);
  if (fac) return { kind: 'facility', tiles: collectTilesForRect(fac) };
  const bld = state.buildings.get(objectId);
  if (bld) return { kind: 'building', tiles: collectTilesForRect(bld) };
  const rail = state.rails.get(objectId);
  if (rail) return { kind: 'rail', tiles: [...rail.tiles] };
  return null;
}

function collectExpiringDemolishTargets(
  state: CitySimState,
  simNowMs: number,
): { targets: Map<number, ExpiringTargetInfo> | null; hasRoadDemolish: boolean } {
  let targets: Map<number, ExpiringTargetInfo> | null = null;
  let hasRoadDemolish = false;
  for (const c of state.constructions.values()) {
    if (c.kind !== 'demolish' || c.undoUntil >= simNowMs) continue;
    const info = inspectExpiringObject(state, c.objectId);
    if (!info) continue;
    targets ??= new Map<number, ExpiringTargetInfo>();
    targets.set(c.objectId, info);
    if (info.kind === 'road') hasRoadDemolish = true;
  }
  return { targets, hasRoadDemolish };
}

function snapshotExpiringTargetTiles(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): PreTickExpiringSnapshot {
  const { targets: initialTargets, hasRoadDemolish } = collectExpiringDemolishTargets(
    state,
    simNowMs,
  );
  let targets = initialTargets;
  const vacateMs = config.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
  let vacatingBuildingIds: Set<number> | null = null;

  for (const b of state.buildings.values()) {
    if (b.status !== 'vacating') continue;
    if (hasRoadDemolish) {
      vacatingBuildingIds ??= new Set<number>();
      vacatingBuildingIds.add(b.id);
    }
    if (b.statusSince + vacateMs <= simNowMs) {
      targets ??= new Map<number, ExpiringTargetInfo>();
      targets.set(b.id, { kind: 'building', tiles: collectTilesForRect(b) });
    }
  }
  return { targets, vacatingBuildingIds };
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

function buildRoadItemsBase(state: CitySimState): ReadonlyRoadRenderItem[] {
  const { roads } = state;
  const items: ReadonlyRoadRenderItem[] = [];
  for (let slot = 0; slot < roads.count; slot += 1) {
    const id = roads.id[slot] ?? 0;
    const tileView = getRoadSegmentTiles(state, slot);
    items.push({
      id,
      grade: decodeRoadGrade(roads.grade[slot] ?? 0),
      elevated: (roads.elevated[slot] ?? 0) !== 0,
      status: decodeObjectStatus(roads.status[slot] ?? 1),
      tiles: Array.from(tileView),
      length: roads.length[slot] ?? tileView.length,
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

function buildFacilityItemsBase(state: CitySimState): ReadonlyFacilityRenderItem[] {
  const items: ReadonlyFacilityRenderItem[] = [];
  for (const fac of state.facilities.values()) {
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
      type: b.type,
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

function getCachedStaticLists(rt: SessionRuntime): CachedStaticRenderLists {
  if (rt.cachedStatic?.version === rt.version) {
    return rt.cachedStatic;
  }
  const built: CachedStaticRenderLists = {
    version: rt.version,
    roadsBase: buildRoadItemsBase(rt.state),
    intersections: buildIntersectionItems(rt.state),
    facilitiesBase: buildFacilityItemsBase(rt.state),
    buildings: buildBuildingItems(rt.state),
  };
  rt.cachedStatic = built;
  return built;
}

function attachConstructionsToItems<T extends { readonly id: number }>(
  items: readonly T[],
  byObjectId: Map<number, ReadonlyConstructionProgress>,
): readonly (T & { readonly construction?: ReadonlyConstructionProgress })[] {
  if (byObjectId.size === 0 || items.length === 0) return items;
  let out: (T & { readonly construction?: ReadonlyConstructionProgress })[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const construction = byObjectId.get(item.id);
    if (!construction) continue;
    out ??= items.slice();
    out[i] = { ...item, construction };
  }
  return out ?? items;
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

  const staticLists = getCachedStaticLists(rt);
  const snapshot: ReadonlyRoadRenderSnapshot = {
    version: rt.version,
    money: rt.state.money,
    level: rt.state.level,
    xp: rt.state.xp,
    simTime: rt.state.simTime,
    simNowMs,
    roads: attachConstructionsToItems(staticLists.roadsBase, byObjectId),
    intersections: staticLists.intersections,
    facilities: attachConstructionsToItems(staticLists.facilitiesBase, byObjectId),
    buildings: staticLists.buildings,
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

interface TickSyncBuffers {
  readonly roadsUpsert: SyncRoadSegment[];
  readonly roadsRemove: number[];
  readonly railsRemove: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
}

function createTickSyncBuffers(): TickSyncBuffers {
  return {
    roadsUpsert: [],
    roadsRemove: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
  };
}

const TICK_SYNC_KEYS: readonly (keyof TickSyncBuffers)[] = [
  'roadsUpsert',
  'roadsRemove',
  'railsRemove',
  'objectsUpsert',
  'objectsRemove',
  'buildingsUpsert',
  'buildingsRemove',
];

function finalizeTickSyncChanges(buf: TickSyncBuffers): Partial<SyncChanges> | null {
  const out: Partial<Record<keyof TickSyncBuffers, TickSyncBuffers[keyof TickSyncBuffers]>> = {};
  let hasAny = false;
  for (const key of TICK_SYNC_KEYS) {
    if (buf[key].length > 0) {
      out[key] = buf[key];
      hasAny = true;
    }
  }
  return hasAny ? (out as Partial<SyncChanges>) : null;
}

function collectCompletionSync(state: CitySimState, objectId: number, buf: TickSyncBuffers): void {
  const road = getRoadSegment(state, objectId);
  if (road) {
    buf.roadsUpsert.push({
      id: road.id,
      grade: road.grade,
      elevated: road.elevated,
      tiles: [...road.tiles],
      length: road.length,
    });
    return;
  }
  const fac = state.facilities.get(objectId);
  if (fac) {
    buf.objectsUpsert.push({ ...fac });
    return;
  }
  const bld = state.buildings.get(objectId);
  if (bld) {
    buf.buildingsUpsert.push({ ...bld });
  }
}

function recordDemolitionRemoval(
  kind: ExpiringObjectKind,
  objectId: number,
  buf: TickSyncBuffers,
): boolean {
  if (kind === 'road') {
    buf.roadsRemove.push(objectId);
    return true;
  }
  if (kind === 'facility') buf.objectsRemove.push(objectId);
  else if (kind === 'building') buf.buildingsRemove.push(objectId);
  else buf.railsRemove.push(objectId);
  return false;
}

function collectNewlyVacatingBuildings(
  state: CitySimState,
  preVacating: Set<number> | null,
  buf: TickSyncBuffers,
  dirtyTiles: number[],
): void {
  for (const b of state.buildings.values()) {
    if (b.status === 'vacating' && !preVacating?.has(b.id)) {
      buf.buildingsUpsert.push({ ...b });
      dirtyTiles.push(...collectTilesForRect(b));
    }
  }
}

function handleCompletedEvent(
  rt: SessionRuntime,
  objectId: number,
  simNowMs: number,
  out: { dirtyTiles: number[]; newFlashes: CompletionFlashItem[]; buf: TickSyncBuffers },
): void {
  const tiles = collectObjectTiles(rt.state, objectId);
  out.dirtyTiles.push(...tiles);
  collectCompletionSync(rt.state, objectId, out.buf);
  if (tiles.length === 0) return;
  const entry: ActiveFlashEntry = {
    objectId,
    tiles,
    startedAtMs: simNowMs,
    expiresAtMs: simNowMs + COMPLETION_FLASH_DURATION_MS,
  };
  rt.flashes.push(entry);
  out.newFlashes.push({ ...entry, intensity: 1 });
}

function processSingleTickEvent(
  rt: SessionRuntime,
  ev: SimSchedulerEvent,
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
  out: { dirtyTiles: number[]; newFlashes: CompletionFlashItem[]; buf: TickSyncBuffers },
): boolean {
  if (ev.type === 'construction_completed') {
    handleCompletedEvent(rt, ev.objectId, simNowMs, out);
    return false;
  }
  if (ev.type === 'demolition_finalized') {
    const info = preTick.targets?.get(ev.objectId);
    if (!info) return false;
    out.dirtyTiles.push(...info.tiles);
    return recordDemolitionRemoval(info.kind, ev.objectId, out.buf);
  }
  if (ev.type === 'vacating_removed') {
    const info = preTick.targets?.get(ev.objectId);
    if (info) out.dirtyTiles.push(...info.tiles);
    out.buf.buildingsRemove.push(ev.objectId);
  }
  return false;
}

function handleTickEvents(
  rt: SessionRuntime,
  events: readonly SimSchedulerEvent[],
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
): {
  dirtyTiles: number[];
  newFlashes: CompletionFlashItem[];
  syncChanges: Partial<SyncChanges> | null;
} {
  const dirtyTiles: number[] = [];
  const newFlashes: CompletionFlashItem[] = [];
  if (events.length === 0) return { dirtyTiles, newFlashes, syncChanges: null };

  const buf = createTickSyncBuffers();
  let finalizedRoadDemolish = false;

  for (const ev of events) {
    if (processSingleTickEvent(rt, ev, preTick, simNowMs, { dirtyTiles, newFlashes, buf })) {
      finalizedRoadDemolish = true;
    }
  }
  if (finalizedRoadDemolish) {
    collectNewlyVacatingBuildings(rt.state, preTick.vacatingBuildingIds, buf, dirtyTiles);
  }
  return { dirtyTiles, newFlashes, syncChanges: finalizeTickSyncChanges(buf) };
}

function runStepFrame(
  rt: SessionRuntime,
  simNowMs: number,
  perfNowMs?: number,
): SimFrameStepResult {
  const deltaSimSec = computeDeltaSimSec(rt, simNowMs);
  rt.lastSimNowMs = simNowMs;
  const preTick = snapshotExpiringTargetTiles(rt.state, simNowMs, rt.config);

  rt.perfNowOverride = perfNowMs ?? null;
  let tick: SimTickResult;
  try {
    tick = rt.scheduler.tick(rt.state, simNowMs, deltaSimSec);
  } finally {
    rt.perfNowOverride = null;
  }

  const pruned = pruneExpiredFlashes(rt, simNowMs);
  const { dirtyTiles, newFlashes, syncChanges } = handleTickEvents(
    rt,
    tick.events,
    preTick,
    simNowMs,
  );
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
    syncChanges,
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
    cachedStatic: null,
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

function applyLoadedSave(
  rt: SessionRuntime,
  save: CitySaveData,
  overrides?: CitySimMetaPatch,
): void {
  rt.state = loadCitySaveIntoState(save, rt.config);
  applyMetaPatch(rt.state, overrides);
  rt.scheduler.initializeFromState(rt.state);
  rt.flashes.length = 0;
  rt.subSecondRemainderMs = 0;
  markAllRuntimeChunksDirty(rt);
  rt.version += 1;
  emitSnapshot(rt, rt.lastSimNowMs ?? 0);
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
    loadSave: (save, overrides) => {
      applyLoadedSave(rt, save, overrides);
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
    setMoney(money) {
      if (rt.state.money === money) return;
      rt.state.money = money;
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
