import type {
  BudgetByService,
  ConstructionKind,
  DensityTier,
  ObjectStatus,
  RoadGrade,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
  SyncSummaryReport,
  TaxByClass,
  ZonePatch,
} from '@city-link/protocol';
import {
  analyzeParkClusters,
  analyzeWasteClusters,
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  buildDeltaZonePatches,
  type CityMaintenanceBreakdown,
  type CityPopulationSummary,
  type CitySatisfactionBreakdown,
  type CitySaveData,
  type CitySimState,
  type CityWasteStatus,
  computeCityPopulationSummary,
  computeCitySatisfactionBreakdown,
  computeWasteStatus,
  createCitySimState,
  decodeObjectStatus,
  decodeRoadGrade,
  DEFAULT_FRAME_BUDGET_MS,
  diagnoseEmptyZoneTile as diagnoseEmptyZoneTileSim,
  type EmptyZoneTileDiagnosis,
  ensureEnvDynamicFresh,
  ensureServiceCoverageFresh,
  ensureUtilitiesFresh,
  estimateFacilityDemolishImpact,
  type FacilityDemolishImpact,
  getDisconnectedFacilityIds,
  getFacilitySpec,
  getNonActiveBuildingsCache,
  getPublicServiceBudgetGroup,
  getRoadSegment,
  getRoadSegmentTiles,
  type HourlyLocalMarketTaxSummary,
  INTERSECTION_KIND_CODE,
  type IntersectionKind,
  normalizePublicServiceSubtype,
  type ParkClusterInfo,
  type ParkVariant,
  type PolicyTier,
  type PublicServiceBudgetGroup,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeServiceCoverage,
  recomputeUtilities,
  registerHourlySimPipeline,
  restoreCitySimState,
  type SatisfactionTier,
  type ServiceCoverageSummary,
  setPublicServiceBudget as setPublicServiceBudgetSim,
  type SetPublicServiceBudgetResult,
  SIM_MAP_SIZE,
  SimScheduler,
  type SimSchedulerEvent,
  type SimStepHandler,
  type SimTerrainView,
  type SimTickResult,
  snapshotCitySimState,
  syncServiceGraceForCityLevel,
  type TaxRateByClass,
  tileIndexOf,
  tileXOf,
  tileYOf,
  type WasteSiteVariant,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import type { ActiveDataViewState, DataViewMode, ServiceViewSubMode } from './build-catalog';
import {
  buildDetailedBuildingItems,
  buildEmployerWorkersByEduMap,
  buildFacilityInspectDetail,
  buildSyncSummaryReportFromState,
  countCityTotalPopulation,
  type FacilityInspectDetail,
  hasActiveVocationalCollege,
  projectBuildingsForSync,
  projectEmployedJobsByStars,
  type ReadonlyBuildingRenderItem,
  resolveFacilityDisplayName,
} from './city-sim-helpers';
import { computeGameClock, type GameClockSnapshot } from './game-clock';
import { createStore, type Store } from './store';

export type { ActiveDataViewState, DataViewMode, ServiceViewSubMode } from './build-catalog';
export type {
  FacilityInspectDetail,
  GenericFacilityInspectDetail,
  ParkInspectDetail,
  PublicServiceInspectDetail,
  ReadonlyBuildingRenderItem,
  RewardBuildingInspectDetail,
  RewardEffectCircle,
  UtilityPlantInspectDetail,
  WasteSiteInspectDetail,
} from './city-sim-helpers';
export { resolveFacilityDisplayName, resolveRewardEffectCircle } from './city-sim-helpers';

/** 工程完工后地图金色高亮闪光持续时长（毫秒）。 */
export const COMPLETION_FLASH_DURATION_MS = 400;

/** 离线或刚升星楼宇金色高亮淡出持续时长（毫秒）。 */
export const STAR_UPGRADE_FLASH_DURATION_MS = 600;

/** E4 调预算后全城同种公共服务建筑头顶浮动表情持续时长（毫秒）。 */
export const BUDGET_EMOJI_DURATION_MS = 800;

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

/** 面向渲染与 UI 的只读设施项（公共服务、水电厂、公园、垃圾、奖励建筑、匝道/立交等）。 */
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
  readonly connectedToRoad?: boolean;
  readonly parkVariant?: ParkVariant;
  readonly wasteVariant?: WasteSiteVariant;
  readonly budgetTier?: PolicyTier;
  readonly coverageRadius?: number;
  readonly construction?: ReadonlyConstructionProgress;
}

/** E4 调整公共服务预算后触发的全城同种建筑浮动表情事件（800 ms）。 */
export interface BudgetEmojiTriggerEvent {
  readonly group: PublicServiceBudgetGroup;
  readonly tier: PolicyTier;
  readonly triggeredAtMs: number;
  readonly expiresAtMs: number;
}

/** 城市非阻塞提示条事件（如设施 10 秒拆除落地后的受影响楼宇/分区提示）。 */
export interface CityNoticeItem {
  readonly id: number;
  readonly kind: 'facility_demolished';
  readonly message: string;
  readonly facilityId: number;
  readonly facilityName: string;
  readonly affectedBuildingCount: number;
  readonly affectedZoneTileCount: number;
  readonly createdAtMs: number;
}

/** 近期完工或升星闪光项（400 ms / 600 ms 淡出）。 */
export interface CompletionFlashItem {
  readonly objectId: number;
  readonly tiles: readonly number[];
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly intensity: number;
}

/** 供 render 与 ui 层只读消费的城市道路/分区/楼宇/设施/人口/满意度/环境快照。 */
export interface ReadonlyRoadRenderSnapshot {
  readonly version: number;
  readonly listVersion: number;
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
  readonly starUpgradeFlashes: readonly CompletionFlashItem[];
  readonly zoneGrid: Uint8Array;
  readonly densityGrid: Uint8Array;
  readonly zoneVersion: number;
  readonly demandBars: readonly [number, number, number, number];
  readonly populationSummary: CityPopulationSummary;
  readonly populationDelta1h: number;
  readonly averageSatisfactionTier: SatisfactionTier;
  readonly taxByClass: Readonly<TaxRateByClass>;
  readonly budgetByService: Readonly<BudgetByService>;
  readonly dataView: ActiveDataViewState;
  readonly disconnectedFacilityIds: readonly number[];
  readonly budgetEmojiEvents: readonly BudgetEmojiTriggerEvent[];
  readonly serviceCoverageSummary: ServiceCoverageSummary;
  readonly wasteStatus: CityWasteStatus;
  readonly satisfactionBreakdown: CitySatisfactionBreakdown;
  readonly parkClusters: readonly ParkClusterInfo[];
  readonly envScoreGrid: Int16Array;
  readonly envPollutionGrid: Int16Array;
  readonly envNoiseGrid: Int16Array;
  readonly envExhaustGrid: Int16Array;
}

/** 单帧或待上报的整点本城市场税收增量。 */
export interface HourlyTaxDelta {
  readonly moneyDelta: number;
  readonly taxByClass: TaxByClass;
}

/** 单帧或待上报的整点城市维护费扣减增量。 */
export interface HourlyMaintenanceDelta {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  readonly breakdown: CityMaintenanceBreakdown;
}

/** 单帧模拟推进摘要。 */
export interface SimFrameStepResult {
  readonly tick: SimTickResult;
  readonly events: readonly SimSchedulerEvent[];
  readonly dirtyChunks: readonly DirtyChunkCoord[];
  readonly completedFlashes: readonly CompletionFlashItem[];
  readonly starUpgradeFlashes: readonly CompletionFlashItem[];
  readonly hasActiveFlashes: boolean;
  readonly syncChanges: Partial<SyncChanges> | null;
  readonly hourlyTaxDelta: HourlyTaxDelta | null;
  readonly hourlyMaintenanceDelta: HourlyMaintenanceDelta | null;
  readonly demolitionNotices: readonly CityNoticeItem[];
}

/** 构造城市模拟会话的参数。 */
export interface CitySimSessionOptions {
  readonly terrain: TerrainData | SimTerrainView;
  readonly climate?: Climate;
  readonly citySeed?: number;
  readonly initialSave?: CitySaveData;
  readonly money?: number;
  readonly level?: number;
  readonly xp?: number;
  readonly clockOriginMs?: number;
  readonly config?: BalanceConfig;
  readonly frameBudgetMs?: number;
  readonly perfNow?: () => number;
  /** 是否默认挂载 22 步整点模拟管道（默认 true；纯合成调度器单测可显式置 false）。 */
  readonly enableHourlyPipeline?: boolean;
  /** 整点市场步后是否自动将四类税收计入 `state.money`（默认 true）。 */
  readonly creditHourlyTax?: boolean;
  /** 整点维护步后是否自动从 `state.money` 扣减小时维护费（默认 true）。 */
  readonly debitHourlyMaintenance?: boolean;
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
  readonly noticeStore: Store<readonly CityNoticeItem[]>;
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
  notifyStateMutated(
    dirtyTiles?: Iterable<number>,
    simNowMs?: number,
    options?: { readonly zoneChanged?: boolean; readonly refreshDerived?: boolean },
  ): void;
  getRenderSnapshot(simNowMs?: number): ReadonlyRoadRenderSnapshot;
  subscribe(listener: (snapshot: ReadonlyRoadRenderSnapshot) => void): () => void;
  diagnoseEmptyZoneTile(tileIndex: number): EmptyZoneTileDiagnosis;
  triggerStarUpgradeFlashes(buildingIds: Iterable<number>, simNowMs?: number): void;
  getTaxRates(): Readonly<TaxRateByClass>;
  setTaxRate(cls: keyof TaxRateByClass, tier: PolicyTier): void;
  getBudgetByService(): Readonly<BudgetByService>;
  setPublicServiceBudget(
    group: PublicServiceBudgetGroup,
    tier: PolicyTier,
    simNowMs?: number,
  ): SetPublicServiceBudgetResult;
  getDataViewState(): ActiveDataViewState;
  setDataViewState(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode): void;
  getSatisfactionSummary(): CitySatisfactionBreakdown;
  getServiceCoverageSummary(): ServiceCoverageSummary;
  getWasteStatus(): CityWasteStatus;
  getDisconnectedFacilityIds(): readonly number[];
  getFacilityDetail(facilityId: number): FacilityInspectDetail | null;
  hitTestFacilityAtTile(tileIndex: number): SyncFacilityObject | null;
  getNotices(): readonly CityNoticeItem[];
  dismissNotice(noticeId: number): void;
  buildSyncSummaryReport(): SyncSummaryReport;
  projectBuildingsForSync(buildings: readonly SyncBuilding[]): SyncBuilding[];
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

interface TrackedBuildingMeta {
  readonly stars: number;
  readonly visualStars: number;
  readonly density: DensityTier;
  readonly status: ObjectStatus;
  readonly res0: number;
  readonly res1: number;
  readonly res2: number;
  readonly res3: number;
  readonly job0: number;
  readonly job1: number;
  readonly job2: number;
  readonly job3: number;
}

interface MutableTaxAccum {
  moneyDelta: number;
  residential: number;
  commercial: number;
  industrial: number;
  agricultural: number;
}

interface MutableMaintenanceAccum {
  moneyDelta: number;
  expenseReported: number;
  breakdown: CityMaintenanceBreakdown;
}

interface CachedStaticRenderLists {
  readonly listVersion: number;
  readonly buildingsVersion: number;
  readonly buildingStatusVersion: number;
  readonly buildingMetaVersion: number;
  readonly facilitiesVersion: number;
  readonly zoneVersion: number;
  readonly roadCount: number;
  readonly intersectionCount: number;
  readonly level: number;
  readonly roadsBase: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly facilitiesBase: readonly ReadonlyFacilityRenderItem[];
  readonly buildings: readonly ReadonlyBuildingRenderItem[];
  readonly populationSummary: CityPopulationSummary;
  readonly averageSatisfactionTier: SatisfactionTier;
  readonly disconnectedFacilityIds: readonly number[];
  readonly serviceCoverageSummary: ServiceCoverageSummary;
  readonly wasteStatus: CityWasteStatus;
  readonly satisfactionBreakdown: CitySatisfactionBreakdown;
  readonly parkClusters: readonly ParkClusterInfo[];
}

interface SessionRuntime {
  readonly terrain: SimTerrainView;
  readonly climate: Climate;
  readonly citySeed: number;
  readonly config: BalanceConfig;
  readonly clockOriginMs: number | null;
  readonly creditHourlyTax: boolean;
  readonly debitHourlyMaintenance: boolean;
  scheduler: SimScheduler;
  readonly noticeStore: Store<readonly CityNoticeItem[]>;
  nextNoticeId: number;
  readonly listeners: Set<(snapshot: ReadonlyRoadRenderSnapshot) => void>;
  readonly pendingDirtyChunkIndices: Set<number>;
  readonly flashes: ActiveFlashEntry[];
  readonly starFlashes: ActiveFlashEntry[];
  readonly budgetEmojiEvents: BudgetEmojiTriggerEvent[];
  readonly knownBuildings: Map<number, TrackedBuildingMeta>;
  dataView: ActiveDataViewState;
  state: CitySimState;
  version: number;
  listVersion: number;
  zoneVersion: number;
  lastHourlyPopulation: number;
  populationDelta1h: number;
  lastSimNowMs: number | null;
  subSecondRemainderMs: number;
  perfNowOverride: number | null;
  frameTaxDelta: MutableTaxAccum | null;
  frameMaintenanceDelta: MutableMaintenanceAccum | null;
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
  readonly facilityName?: string;
  readonly facilityImpact?: FacilityDemolishImpact;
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

function inspectExpiringObject(
  state: CitySimState,
  objectId: number,
  config: BalanceConfig,
): ExpiringTargetInfo | null {
  const road = getRoadSegment(state, objectId);
  if (road) return { kind: 'road', tiles: [...road.tiles] };
  const fac = state.facilities.get(objectId);
  if (fac) {
    return {
      kind: 'facility',
      tiles: collectTilesForRect(fac),
      facilityName: resolveFacilityDisplayName(fac, config),
      facilityImpact: estimateFacilityDemolishImpact(state, fac, config),
    };
  }
  const bld = state.buildings.get(objectId);
  if (bld) return { kind: 'building', tiles: collectTilesForRect(bld) };
  const rail = state.rails.get(objectId);
  if (rail) return { kind: 'rail', tiles: [...rail.tiles] };
  return null;
}

function appendPendingZoneDemolishTargets(
  state: CitySimState,
  simNowMs: number,
  targets: Map<number, ExpiringTargetInfo> | null,
): Map<number, ExpiringTargetInfo> | null {
  let out = targets;
  for (const pending of state.pendingZoneDemolitions.values()) {
    if (pending.undoUntil >= simNowMs) continue;
    for (const bId of pending.buildingIds) {
      const b = state.buildings.get(bId);
      if (!b) continue;
      out ??= new Map<number, ExpiringTargetInfo>();
      out.set(bId, { kind: 'building', tiles: collectTilesForRect(b) });
    }
  }
  return out;
}

function collectExpiringDemolishTargets(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): { targets: Map<number, ExpiringTargetInfo> | null; hasRoadDemolish: boolean } {
  let targets: Map<number, ExpiringTargetInfo> | null = null;
  let hasRoadDemolish = false;
  for (const c of state.constructions.values()) {
    if (c.kind !== 'demolish' || c.undoUntil >= simNowMs) continue;
    const info = inspectExpiringObject(state, c.objectId, config);
    if (!info) continue;
    targets ??= new Map<number, ExpiringTargetInfo>();
    targets.set(c.objectId, info);
    if (info.kind === 'road') hasRoadDemolish = true;
  }
  return { targets: appendPendingZoneDemolishTargets(state, simNowMs, targets), hasRoadDemolish };
}

function snapshotExpiringTargetTiles(
  state: CitySimState,
  simNowMs: number,
  config: BalanceConfig,
): PreTickExpiringSnapshot {
  const { targets: initialTargets, hasRoadDemolish } = collectExpiringDemolishTargets(
    state,
    simNowMs,
    config,
  );
  let targets = initialTargets;
  const vacateMs = config.time.constructionSec.expropriateOrDisconnectVacate * 1_000;
  let vacatingBuildingIds: Set<number> | null = null;
  const { vacating } = getNonActiveBuildingsCache(state);

  for (const b of vacating) {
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

function applyMetaPatch(
  state: CitySimState,
  patch: CitySimMetaPatch | undefined,
  config: BalanceConfig,
): void {
  if (!patch) return;
  if (patch.money !== undefined) state.money = patch.money;
  if (patch.level !== undefined) {
    state.level = patch.level;
    syncServiceGraceForCityLevel(state, config);
  }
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

function buildFacilityVariantMaps(
  parkClusters: readonly ParkClusterInfo[],
  wasteClusters: readonly {
    readonly facilityIds: readonly number[];
    readonly variant: WasteSiteVariant;
  }[],
): { parkByFac: Map<number, ParkVariant>; wasteByFac: Map<number, WasteSiteVariant> } {
  const parkByFac = new Map<number, ParkVariant>();
  for (const cluster of parkClusters) {
    for (const id of cluster.facilityIds) parkByFac.set(id, cluster.variant);
  }
  const wasteByFac = new Map<number, WasteSiteVariant>();
  for (const cluster of wasteClusters) {
    for (const id of cluster.facilityIds) wasteByFac.set(id, cluster.variant);
  }
  return { parkByFac, wasteByFac };
}

function resolveFacilityRenderExtras(
  state: CitySimState,
  fac: SyncFacilityObject,
  config: BalanceConfig,
  maps: {
    readonly disconnectedSet: ReadonlySet<number>;
    readonly parkByFac: ReadonlyMap<number, ParkVariant>;
    readonly wasteByFac: ReadonlyMap<number, WasteSiteVariant>;
  },
): Pick<
  ReadonlyFacilityRenderItem,
  'connectedToRoad' | 'parkVariant' | 'wasteVariant' | 'budgetTier' | 'coverageRadius'
> {
  const connectedToRoad = !maps.disconnectedSet.has(fac.id);
  const parkVariant = fac.kind === 'park' ? maps.parkByFac.get(fac.id) : undefined;
  const wasteVariant = fac.kind === 'waste_site' ? maps.wasteByFac.get(fac.id) : undefined;
  let budgetTier: PolicyTier | undefined;
  let coverageRadius: number | undefined;
  if (fac.kind === 'public_service') {
    const key = normalizePublicServiceSubtype(fac.subtype);
    if (key) budgetTier = state.budgetByService[getPublicServiceBudgetGroup(key)];
    coverageRadius = getFacilitySpec(fac.kind, fac.subtype, fac.level, config)?.coverageRadius;
  }
  return {
    connectedToRoad,
    ...(parkVariant ? { parkVariant } : {}),
    ...(wasteVariant ? { wasteVariant } : {}),
    ...(budgetTier ? { budgetTier } : {}),
    ...(coverageRadius !== undefined ? { coverageRadius } : {}),
  };
}

function buildFacilityItemsBase(
  state: CitySimState,
  config: BalanceConfig,
  disconnectedIds: readonly number[],
  parkClusters: readonly ParkClusterInfo[],
): ReadonlyFacilityRenderItem[] {
  const disconnectedSet = new Set(disconnectedIds);
  const wasteClusters = analyzeWasteClusters(state, config);
  const maps = {
    disconnectedSet,
    ...buildFacilityVariantMaps(parkClusters, wasteClusters),
  };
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
      ...resolveFacilityRenderExtras(state, fac, config, maps),
    });
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

function isStaticListsCacheFresh(rt: SessionRuntime, cached: CachedStaticRenderLists): boolean {
  const st = rt.state;
  return (
    cached.listVersion === rt.listVersion &&
    cached.buildingsVersion === st.buildingsVersion &&
    cached.buildingStatusVersion === st.buildingStatusVersion &&
    cached.buildingMetaVersion === st.buildingMetaVersion &&
    cached.facilitiesVersion === st.facilitiesVersion &&
    cached.zoneVersion === rt.zoneVersion &&
    cached.roadCount === st.roads.count &&
    cached.intersectionCount === st.intersections.count &&
    cached.level === st.level
  );
}

function hasDirtyDerivedFields(st: CitySimState): boolean {
  return (
    st.serviceCoverageDirty ||
    st.utilitiesDirty ||
    st.envTerrainDirty ||
    st.envDynamicDirty ||
    st.roadGraphDirty
  );
}

function syncDerivedListsIfDirty(
  st: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): ServiceCoverageSummary {
  const serviceCoverageSummary = ensureServiceCoverageFresh(st, config);
  if (st.utilitiesDirty || st.roadGraphDirty) ensureUtilitiesFresh(st, config);
  if (st.envTerrainDirty || st.envDynamicDirty || st.roadGraphDirty) {
    ensureEnvDynamicFresh(st, terrain, config);
  }
  return serviceCoverageSummary;
}

function getCachedStaticLists(rt: SessionRuntime): CachedStaticRenderLists {
  const st = rt.state;
  if (
    !hasDirtyDerivedFields(st) &&
    rt.cachedStatic &&
    isStaticListsCacheFresh(rt, rt.cachedStatic)
  ) {
    return rt.cachedStatic;
  }
  const serviceCoverageSummary = syncDerivedListsIfDirty(st, rt.terrain, rt.config);
  const wasteStatus = computeWasteStatus(st, rt.config);
  const parkClusters = analyzeParkClusters(st, rt.terrain, rt.config);
  const disconnectedFacilityIds = getDisconnectedFacilityIds(st, rt.config);
  const satisfactionBreakdown = computeCitySatisfactionBreakdown(st, rt.config);
  const summary = computeCityPopulationSummary(st, st.level, rt.config, rt.lastHourlyPopulation);
  const built: CachedStaticRenderLists = {
    listVersion: rt.listVersion,
    buildingsVersion: st.buildingsVersion,
    buildingStatusVersion: st.buildingStatusVersion,
    buildingMetaVersion: st.buildingMetaVersion,
    facilitiesVersion: st.facilitiesVersion,
    zoneVersion: rt.zoneVersion,
    roadCount: st.roads.count,
    intersectionCount: st.intersections.count,
    level: st.level,
    roadsBase: buildRoadItemsBase(st),
    intersections: buildIntersectionItems(st),
    facilitiesBase: buildFacilityItemsBase(st, rt.config, disconnectedFacilityIds, parkClusters),
    buildings: buildDetailedBuildingItems(st, rt.config),
    populationSummary: {
      ...summary,
      populationDelta1h: rt.populationDelta1h,
    },
    averageSatisfactionTier: satisfactionBreakdown.tier,
    disconnectedFacilityIds,
    serviceCoverageSummary,
    wasteStatus,
    satisfactionBreakdown,
    parkClusters,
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

function filterActiveBudgetEmojiEvents(
  events: readonly BudgetEmojiTriggerEvent[],
  simNowMs: number,
): BudgetEmojiTriggerEvent[] {
  const out: BudgetEmojiTriggerEvent[] = [];
  for (const ev of events) {
    if (ev.expiresAtMs > simNowMs) out.push(ev);
  }
  return out;
}

function collectSnapshotConstructions(
  state: CitySimState,
  simNowMs: number,
): {
  readonly constructions: ReadonlyConstructionProgress[];
  readonly byObjectId: Map<number, ReadonlyConstructionProgress>;
} {
  const constructions: ReadonlyConstructionProgress[] = [];
  const byObjectId = new Map<number, ReadonlyConstructionProgress>();
  for (const c of state.constructions.values()) {
    const item = buildConstructionProgress(c, simNowMs);
    constructions.push(item);
    byObjectId.set(c.objectId, item);
  }
  constructions.sort((a, b) => a.constructionId - b.constructionId);
  return { constructions, byObjectId };
}

function buildRenderSnapshot(rt: SessionRuntime, simNowMs: number): ReadonlyRoadRenderSnapshot {
  if (
    rt.cachedSnapshot &&
    rt.cachedSnapshotVersion === rt.version &&
    rt.cachedSnapshotSimNowMs === simNowMs &&
    !hasDirtyDerivedFields(rt.state)
  ) {
    return rt.cachedSnapshot;
  }

  const { constructions, byObjectId } = collectSnapshotConstructions(rt.state, simNowMs);
  const staticLists = getCachedStaticLists(rt);
  const db = rt.state.demandBars;
  const snapshot: ReadonlyRoadRenderSnapshot = {
    version: rt.version,
    listVersion: staticLists.listVersion,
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
    starUpgradeFlashes: buildFlashItems(rt.starFlashes, simNowMs),
    zoneGrid: rt.state.zoneGrid,
    densityGrid: rt.state.densityGrid,
    zoneVersion: rt.zoneVersion,
    demandBars: [db[0], db[1], db[2], db[3]],
    populationSummary: staticLists.populationSummary,
    populationDelta1h: rt.populationDelta1h,
    averageSatisfactionTier: staticLists.averageSatisfactionTier,
    taxByClass: { ...rt.state.taxByClass },
    budgetByService: { ...rt.state.budgetByService },
    dataView: { ...rt.dataView },
    disconnectedFacilityIds: staticLists.disconnectedFacilityIds,
    budgetEmojiEvents: filterActiveBudgetEmojiEvents(rt.budgetEmojiEvents, simNowMs),
    serviceCoverageSummary: staticLists.serviceCoverageSummary,
    wasteStatus: staticLists.wasteStatus,
    satisfactionBreakdown: staticLists.satisfactionBreakdown,
    parkClusters: staticLists.parkClusters,
    envScoreGrid: rt.state.envScoreGrid,
    envPollutionGrid: rt.state.envPollutionGrid,
    envNoiseGrid: rt.state.envNoiseGrid,
    envExhaustGrid: rt.state.envExhaustGrid,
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

function pruneFlashList(list: ActiveFlashEntry[], simNowMs: number): boolean {
  let removed = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || item.expiresAtMs <= simNowMs) {
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function captureTrackedBuildingMeta(
  rt: SessionRuntime,
  b: SyncBuilding,
  employedJobs: readonly [number, number, number, number],
): TrackedBuildingMeta {
  const runtime = rt.state.buildingRuntime.get(b.id);
  return {
    stars: b.stars,
    visualStars: runtime?.visualStars ?? b.stars,
    density: b.density,
    status: b.status,
    res0: b.residentsByEdu[0],
    res1: b.residentsByEdu[1],
    res2: b.residentsByEdu[2],
    res3: b.residentsByEdu[3],
    job0: employedJobs[0],
    job1: employedJobs[1],
    job2: employedJobs[2],
    job3: employedJobs[3],
  };
}

function syncKnownBuildings(rt: SessionRuntime): void {
  rt.knownBuildings.clear();
  const workersByEdu = buildEmployerWorkersByEduMap(rt.state);
  const hasVocational = hasActiveVocationalCollege(rt.state, rt.config);
  for (const b of rt.state.buildings.values()) {
    const employedJobs = projectEmployedJobsByStars(b, workersByEdu, hasVocational);
    rt.knownBuildings.set(b.id, captureTrackedBuildingMeta(rt, b, employedJobs));
  }
}

function pruneRemovedKnownBuildings(rt: SessionRuntime): void {
  if (rt.knownBuildings.size === rt.state.buildings.size) return;
  for (const id of Array.from(rt.knownBuildings.keys())) {
    if (!rt.state.buildings.has(id)) {
      rt.knownBuildings.delete(id);
    }
  }
}

function pushStarUpgradeFlash(
  rt: SessionRuntime,
  b: SyncBuilding,
  simNowMs: number,
  out?: CompletionFlashItem[],
): void {
  const tiles = collectTilesForRect(b);
  if (tiles.length === 0) return;
  const entry: ActiveFlashEntry = {
    objectId: b.id,
    tiles,
    startedAtMs: simNowMs,
    expiresAtMs: simNowMs + STAR_UPGRADE_FLASH_DURATION_MS,
  };
  rt.starFlashes.push(entry);
  out?.push({ ...entry, intensity: 1 });
}

interface TickSyncBuffers {
  readonly zonePatches: ZonePatch[];
  readonly roadsUpsert: SyncRoadSegment[];
  readonly roadsRemove: number[];
  readonly railsRemove: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly buildingsUpsertIds: Set<number>;
  readonly buildingsRemoveIds: Set<number>;
  workersByEdu: Map<number, [number, number, number, number]> | null;
  hasVocational: boolean | null;
}

function createTickSyncBuffers(): TickSyncBuffers {
  return {
    zonePatches: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    buildingsUpsertIds: new Set<number>(),
    buildingsRemoveIds: new Set<number>(),
    workersByEdu: null,
    hasVocational: null,
  };
}

function getBufWorkersByEdu(
  state: CitySimState,
  buf: TickSyncBuffers,
): Map<number, [number, number, number, number]> {
  buf.workersByEdu ??= buildEmployerWorkersByEduMap(state);
  return buf.workersByEdu;
}

function getBufHasVocational(
  state: CitySimState,
  buf: TickSyncBuffers,
  config: BalanceConfig,
): boolean {
  buf.hasVocational ??= hasActiveVocationalCollege(state, config);
  return buf.hasVocational;
}

function pushUniqueBuildingUpsert(
  state: CitySimState,
  buf: TickSyncBuffers,
  b: SyncBuilding,
  config: BalanceConfig,
  employedJobs?: readonly [number, number, number, number],
): [number, number, number, number] {
  const jobs: [number, number, number, number] = employedJobs
    ? [employedJobs[0], employedJobs[1], employedJobs[2], employedJobs[3]]
    : projectEmployedJobsByStars(
        b,
        getBufWorkersByEdu(state, buf),
        getBufHasVocational(state, buf, config),
      );
  if (buf.buildingsUpsertIds.has(b.id)) return jobs;
  buf.buildingsUpsertIds.add(b.id);
  buf.buildingsUpsert.push({
    ...b,
    residentsByEdu: [...b.residentsByEdu],
    jobsByStars: jobs,
  });
  return jobs;
}

function pushUniqueBuildingRemove(buf: TickSyncBuffers, id: number): void {
  if (buf.buildingsRemoveIds.has(id)) return;
  buf.buildingsRemoveIds.add(id);
  buf.buildingsRemove.push(id);
}

const TICK_SYNC_ARRAY_KEYS = [
  'zonePatches',
  'roadsUpsert',
  'roadsRemove',
  'railsRemove',
  'objectsUpsert',
  'objectsRemove',
  'buildingsUpsert',
  'buildingsRemove',
] as const;

/** 注意：长楼清除已预付森林格绝不写入 `clearedForestTiles`，由服务端按划区清林抵扣核对。 */
function finalizeTickSyncChanges(buf: TickSyncBuffers): Partial<SyncChanges> | null {
  const out: Partial<Record<(typeof TICK_SYNC_ARRAY_KEYS)[number], unknown>> = {};
  let hasAny = false;
  for (const key of TICK_SYNC_ARRAY_KEYS) {
    if (buf[key].length > 0) {
      out[key] = buf[key];
      hasAny = true;
    }
  }
  return hasAny ? (out as Partial<SyncChanges>) : null;
}

function collectCompletionSync(
  state: CitySimState,
  objectId: number,
  buf: TickSyncBuffers,
  config: BalanceConfig,
): void {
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
    pushUniqueBuildingUpsert(state, buf, bld, config);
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
  else if (kind === 'building') pushUniqueBuildingRemove(buf, objectId);
  else buf.railsRemove.push(objectId);
  return false;
}

function collectNewlyVacatingBuildings(
  rt: SessionRuntime,
  preVacating: Set<number> | null,
  buf: TickSyncBuffers,
  dirtyTiles: number[],
): void {
  const { vacating } = getNonActiveBuildingsCache(rt.state);
  for (const b of vacating) {
    if (!preVacating?.has(b.id)) {
      const jobs = pushUniqueBuildingUpsert(rt.state, buf, b, rt.config);
      rt.knownBuildings.set(b.id, captureTrackedBuildingMeta(rt, b, jobs));
      dirtyTiles.push(...collectTilesForRect(b));
    }
  }
}

function formatFacilityDemolishNoticeMessage(
  facilityName: string,
  impact?: FacilityDemolishImpact,
): string {
  const bldCount = impact?.affectedBuildingCount ?? 0;
  const zoneCount = impact?.affectedZoneTileCount ?? 0;
  if (bldCount > 0 && zoneCount > 0) {
    return `已拆除${facilityName}，受影响楼宇 ${String(bldCount)} 栋 · 分区 ${String(zoneCount)} 格`;
  }
  if (bldCount > 0) {
    return `已拆除${facilityName}，受影响楼宇 ${String(bldCount)} 栋`;
  }
  if (zoneCount > 0) {
    return `已拆除${facilityName}，受影响分区 ${String(zoneCount)} 格`;
  }
  return `已拆除${facilityName}`;
}

function pushDemolitionNotice(
  rt: SessionRuntime,
  objectId: number,
  info: ExpiringTargetInfo,
  simNowMs: number,
  outNotices: CityNoticeItem[],
): void {
  const facilityName = info.facilityName ?? '设施';
  const item: CityNoticeItem = {
    id: rt.nextNoticeId,
    kind: 'facility_demolished',
    message: formatFacilityDemolishNoticeMessage(facilityName, info.facilityImpact),
    facilityId: objectId,
    facilityName,
    affectedBuildingCount: info.facilityImpact?.affectedBuildingCount ?? 0,
    affectedZoneTileCount: info.facilityImpact?.affectedZoneTileCount ?? 0,
    createdAtMs: simNowMs,
  };
  rt.nextNoticeId += 1;
  outNotices.push(item);
  const current = rt.noticeStore.get();
  const next =
    current.length >= 16 ? [...current.slice(current.length - 15), item] : [...current, item];
  rt.noticeStore.set(next);
}

function handleCompletedEvent(
  rt: SessionRuntime,
  objectId: number,
  simNowMs: number,
  out: {
    dirtyTiles: number[];
    newFlashes: CompletionFlashItem[];
    buf: TickSyncBuffers;
    facilityMutated: boolean;
  },
): void {
  const tiles = collectObjectTiles(rt.state, objectId);
  out.dirtyTiles.push(...tiles);
  collectCompletionSync(rt.state, objectId, out.buf, rt.config);
  if (rt.state.facilities.has(objectId) || getRoadSegment(rt.state, objectId) !== undefined) {
    out.facilityMutated = true;
  }
  const completedBld = rt.state.buildings.get(objectId);
  if (completedBld) {
    const jobs = projectEmployedJobsByStars(
      completedBld,
      getBufWorkersByEdu(rt.state, out.buf),
      getBufHasVocational(rt.state, out.buf, rt.config),
    );
    rt.knownBuildings.set(objectId, captureTrackedBuildingMeta(rt, completedBld, jobs));
  }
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

function handleZoneDemolitionEvent(
  rt: SessionRuntime,
  ev: Extract<SimSchedulerEvent, { type: 'zone_demolition_finalized' }>,
  preTick: PreTickExpiringSnapshot,
  out: { dirtyTiles: number[]; clearedZoneTiles: number[]; buf: TickSyncBuffers },
): void {
  for (const bId of ev.removedBuildingIds) {
    const info = preTick.targets?.get(bId);
    if (info) out.dirtyTiles.push(...info.tiles);
    pushUniqueBuildingRemove(out.buf, bId);
    rt.knownBuildings.delete(bId);
  }
  if (ev.clearedZoneTiles.length > 0) {
    out.dirtyTiles.push(...ev.clearedZoneTiles);
    out.clearedZoneTiles.push(...ev.clearedZoneTiles);
    rt.zoneVersion += 1;
  }
}

function handleDemolitionFinalizedEvent(
  rt: SessionRuntime,
  objectId: number,
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
  out: {
    dirtyTiles: number[];
    buf: TickSyncBuffers;
    notices: CityNoticeItem[];
    facilityMutated: boolean;
  },
): boolean {
  const info = preTick.targets?.get(objectId);
  if (!info) return false;
  out.dirtyTiles.push(...info.tiles);
  if (info.kind === 'building') rt.knownBuildings.delete(objectId);
  if (info.kind === 'facility') {
    out.facilityMutated = true;
    pushDemolitionNotice(rt, objectId, info, simNowMs, out.notices);
  }
  if (info.kind === 'road') {
    out.facilityMutated = true;
  }
  return recordDemolitionRemoval(info.kind, objectId, out.buf);
}

function handleVacatingRemovedEvent(
  rt: SessionRuntime,
  objectId: number,
  preTick: PreTickExpiringSnapshot,
  out: { dirtyTiles: number[]; buf: TickSyncBuffers },
): void {
  const info = preTick.targets?.get(objectId);
  if (info) out.dirtyTiles.push(...info.tiles);
  pushUniqueBuildingRemove(out.buf, objectId);
  rt.knownBuildings.delete(objectId);
}

function processSingleTickEvent(
  rt: SessionRuntime,
  ev: SimSchedulerEvent,
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
  out: {
    dirtyTiles: number[];
    clearedZoneTiles: number[];
    newFlashes: CompletionFlashItem[];
    buf: TickSyncBuffers;
    notices: CityNoticeItem[];
    facilityMutated: boolean;
  },
): boolean {
  if (ev.type === 'construction_completed' || ev.type === 'building_completed') {
    handleCompletedEvent(rt, ev.objectId, simNowMs, out);
    return false;
  }
  if (ev.type === 'demolition_finalized') {
    return handleDemolitionFinalizedEvent(rt, ev.objectId, preTick, simNowMs, out);
  }
  if (ev.type === 'vacating_removed') {
    handleVacatingRemovedEvent(rt, ev.objectId, preTick, out);
    return false;
  }
  if (ev.type === 'zone_demolition_finalized') {
    handleZoneDemolitionEvent(rt, ev, preTick, out);
  }
  return false;
}

function hasBuildingVisualChanged(
  b: SyncBuilding,
  visStars: number,
  prev: TrackedBuildingMeta,
): { changed: boolean; starUp: boolean } {
  const starUp = b.stars > prev.stars || visStars > prev.visualStars;
  const changed =
    starUp ||
    b.stars !== prev.stars ||
    visStars !== prev.visualStars ||
    b.density !== prev.density ||
    b.status !== prev.status;
  return { changed, starUp };
}

function hasBuildingPopOrJobsChanged(
  b: SyncBuilding,
  employedJobs: readonly [number, number, number, number],
  prev: TrackedBuildingMeta,
): boolean {
  const r = b.residentsByEdu;
  return (
    r[0] !== prev.res0 ||
    r[1] !== prev.res1 ||
    r[2] !== prev.res2 ||
    r[3] !== prev.res3 ||
    employedJobs[0] !== prev.job0 ||
    employedJobs[1] !== prev.job1 ||
    employedJobs[2] !== prev.job2 ||
    employedJobs[3] !== prev.job3
  );
}

function diffSingleHourlyBuilding(
  rt: SessionRuntime,
  b: SyncBuilding,
  simNowMs: number,
  out: {
    dirtyTiles: number[];
    starFlashes: CompletionFlashItem[];
    buf: TickSyncBuffers;
  },
): boolean {
  const employedJobs = projectEmployedJobsByStars(
    b,
    getBufWorkersByEdu(rt.state, out.buf),
    getBufHasVocational(rt.state, out.buf, rt.config),
  );
  const prev = rt.knownBuildings.get(b.id);
  if (!prev) {
    out.dirtyTiles.push(...collectTilesForRect(b));
    pushUniqueBuildingUpsert(rt.state, out.buf, b, rt.config, employedJobs);
    rt.knownBuildings.set(b.id, captureTrackedBuildingMeta(rt, b, employedJobs));
    return true;
  }
  const visStars = rt.state.buildingRuntime.get(b.id)?.visualStars ?? b.stars;
  const visual = hasBuildingVisualChanged(b, visStars, prev);
  const popOrJobsChanged = hasBuildingPopOrJobsChanged(b, employedJobs, prev);
  if (visual.starUp) pushStarUpgradeFlash(rt, b, simNowMs, out.starFlashes);
  if (visual.changed) out.dirtyTiles.push(...collectTilesForRect(b));
  if (visual.changed || popOrJobsChanged) {
    pushUniqueBuildingUpsert(rt.state, out.buf, b, rt.config, employedJobs);
    rt.knownBuildings.set(b.id, captureTrackedBuildingMeta(rt, b, employedJobs));
    return true;
  }
  return false;
}

function diffHourlyBuildingMutations(
  rt: SessionRuntime,
  simNowMs: number,
  out: {
    dirtyTiles: number[];
    starFlashes: CompletionFlashItem[];
    buf: TickSyncBuffers;
  },
): boolean {
  let changed = false;
  for (const b of rt.state.buildings.values()) {
    if (diffSingleHourlyBuilding(rt, b, simNowMs, out)) {
      changed = true;
    }
  }
  pruneRemovedKnownBuildings(rt);
  return changed;
}

function diffNewlyVacatingStatusTransitions(rt: SessionRuntime, buf: TickSyncBuffers): boolean {
  const { vacating } = getNonActiveBuildingsCache(rt.state);
  if (vacating.length === 0) return false;
  let transitioned = false;
  for (const b of vacating) {
    const prev = rt.knownBuildings.get(b.id);
    if (prev?.status !== 'vacating') {
      const jobs = pushUniqueBuildingUpsert(rt.state, buf, b, rt.config);
      rt.knownBuildings.set(b.id, captureTrackedBuildingMeta(rt, b, jobs));
      transitioned = true;
    }
  }
  return transitioned;
}

function handleTickEvents(
  rt: SessionRuntime,
  events: readonly SimSchedulerEvent[],
  preTick: PreTickExpiringSnapshot,
  simNowMs: number,
  buf: TickSyncBuffers,
): {
  dirtyTiles: number[];
  newFlashes: CompletionFlashItem[];
  notices: CityNoticeItem[];
} {
  const dirtyTiles: number[] = [];
  const clearedZoneTiles: number[] = [];
  const newFlashes: CompletionFlashItem[] = [];
  const notices: CityNoticeItem[] = [];
  if (events.length === 0) return { dirtyTiles, newFlashes, notices };

  const out = {
    dirtyTiles,
    clearedZoneTiles,
    newFlashes,
    buf,
    notices,
    facilityMutated: false,
  };
  let finalizedRoadDemolish = false;
  for (const ev of events) {
    if (processSingleTickEvent(rt, ev, preTick, simNowMs, out)) {
      finalizedRoadDemolish = true;
    }
  }
  if (clearedZoneTiles.length > 0) {
    for (const patch of buildDeltaZonePatches(rt.state, clearedZoneTiles)) {
      buf.zonePatches.push(patch);
    }
  }
  if (finalizedRoadDemolish) {
    collectNewlyVacatingBuildings(rt, preTick.vacatingBuildingIds, buf, dirtyTiles);
  }
  if (out.facilityMutated) {
    ensureFacilityDerivedFieldsFresh(rt.state, rt.terrain, rt.config);
  }
  return { dirtyTiles, newFlashes, notices };
}

function ensureFacilityDerivedFieldsFresh(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  ensureServiceCoverageFresh(state, config);
  ensureUtilitiesFresh(state, config);
  ensureEnvDynamicFresh(state, terrain, config);
}

function pruneBudgetEmojiEvents(list: BudgetEmojiTriggerEvent[], simNowMs: number): boolean {
  let removed = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || item.expiresAtMs <= simNowMs) {
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function recordHourlyMaintenance(rt: SessionRuntime, summary: CityMaintenanceBreakdown): void {
  if (!rt.debitHourlyMaintenance || summary.totalHourlyMaintenance <= 0) return;
  if (!rt.frameMaintenanceDelta) {
    rt.frameMaintenanceDelta = {
      moneyDelta: -summary.totalHourlyMaintenance,
      expenseReported: summary.totalHourlyMaintenance,
      breakdown: summary,
    };
    return;
  }
  rt.frameMaintenanceDelta.moneyDelta -= summary.totalHourlyMaintenance;
  rt.frameMaintenanceDelta.expenseReported += summary.totalHourlyMaintenance;
  rt.frameMaintenanceDelta.breakdown = summary;
}

function toHourlyMaintenanceDelta(
  accum: MutableMaintenanceAccum | null,
): HourlyMaintenanceDelta | null {
  if (!accum || accum.expenseReported <= 0) return null;
  return {
    moneyDelta: accum.moneyDelta,
    expenseReported: accum.expenseReported,
    breakdown: accum.breakdown,
  };
}

function accumulateTaxDelta(
  target: MutableTaxAccum | null,
  summary: HourlyLocalMarketTaxSummary,
): MutableTaxAccum {
  const tax = summary.hourlyTaxByClass;
  if (!target) {
    return {
      moneyDelta: summary.totalHourlyTax,
      residential: tax.residential,
      commercial: tax.commercial,
      industrial: tax.industrial,
      agricultural: tax.agricultural,
    };
  }
  target.moneyDelta += summary.totalHourlyTax;
  target.residential += tax.residential;
  target.commercial += tax.commercial;
  target.industrial += tax.industrial;
  target.agricultural += tax.agricultural;
  return target;
}

function recordHourlyMarketTax(rt: SessionRuntime, summary: HourlyLocalMarketTaxSummary): void {
  if (!rt.creditHourlyTax || summary.totalHourlyTax <= 0) return;
  rt.frameTaxDelta = accumulateTaxDelta(rt.frameTaxDelta, summary);
}

function toHourlyTaxDelta(accum: MutableTaxAccum | null): HourlyTaxDelta | null {
  if (!accum || accum.moneyDelta <= 0) return null;
  return {
    moneyDelta: accum.moneyDelta,
    taxByClass: {
      residential: accum.residential,
      commercial: accum.commercial,
      industrial: accum.industrial,
      agricultural: accum.agricultural,
    },
  };
}

function updatePopulationDeltaIfHourAdvanced(rt: SessionRuntime, prevSimHourCount: number): void {
  if (rt.state.simHourCount === prevSimHourCount) return;
  const curPop = countCityTotalPopulation(rt.state);
  rt.populationDelta1h = curPop - rt.lastHourlyPopulation;
  rt.lastHourlyPopulation = curPop;
}

function didStepFrameMutate(
  tick: SimTickResult,
  pruned: boolean,
  deltaSimSec: number,
  vacatingChanged: boolean,
): boolean {
  return (
    tick.events.length > 0 ||
    tick.hourlyStepsRun > 0 ||
    tick.dailyStepsRun > 0 ||
    pruned ||
    deltaSimSec > 0 ||
    vacatingChanged
  );
}

function didStaticListsMutate(tick: SimTickResult, vacatingChanged: boolean): boolean {
  return (
    tick.events.length > 0 || tick.hourlyStepsRun > 0 || tick.dailyStepsRun > 0 || vacatingChanged
  );
}

function executeSchedulerTick(
  rt: SessionRuntime,
  simNowMs: number,
  deltaSimSec: number,
  perfNowMs?: number,
): SimTickResult {
  rt.frameTaxDelta = null;
  rt.frameMaintenanceDelta = null;
  rt.perfNowOverride = perfNowMs ?? null;
  try {
    return rt.scheduler.tick(rt.state, simNowMs, deltaSimSec);
  } finally {
    rt.perfNowOverride = null;
  }
}

function runStepFrame(
  rt: SessionRuntime,
  simNowMs: number,
  perfNowMs?: number,
): SimFrameStepResult {
  const deltaSimSec = computeDeltaSimSec(rt, simNowMs);
  rt.lastSimNowMs = simNowMs;
  const preTick = snapshotExpiringTargetTiles(rt.state, simNowMs, rt.config);
  const prevSimHourCount = rt.state.simHourCount;

  const tick = executeSchedulerTick(rt, simNowMs, deltaSimSec, perfNowMs);
  const hourlyTaxDelta = toHourlyTaxDelta(rt.frameTaxDelta);
  const hourlyMaintenanceDelta = toHourlyMaintenanceDelta(rt.frameMaintenanceDelta);
  rt.frameTaxDelta = null;
  rt.frameMaintenanceDelta = null;
  const pruned =
    pruneFlashList(rt.flashes, simNowMs) ||
    pruneFlashList(rt.starFlashes, simNowMs) ||
    pruneBudgetEmojiEvents(rt.budgetEmojiEvents, simNowMs);
  const buf = createTickSyncBuffers();
  const { dirtyTiles, newFlashes, notices } = handleTickEvents(
    rt,
    tick.events,
    preTick,
    simNowMs,
    buf,
  );
  const newStarFlashes: CompletionFlashItem[] = [];
  if (tick.hourlyStepsRun > 0) {
    diffHourlyBuildingMutations(rt, simNowMs, { dirtyTiles, starFlashes: newStarFlashes, buf });
  }
  const vacatingTransitioned = diffNewlyVacatingStatusTransitions(rt, buf);
  updatePopulationDeltaIfHourAdvanced(rt, prevSimHourCount);

  const dirtyChunks = dirtyTiles.length > 0 ? recordDirtyTiles(rt, dirtyTiles) : [];
  if (didStaticListsMutate(tick, vacatingTransitioned)) rt.listVersion += 1;
  if (didStepFrameMutate(tick, pruned, deltaSimSec, vacatingTransitioned)) {
    rt.version += 1;
    emitSnapshot(rt, simNowMs);
  }
  return {
    tick,
    events: tick.events,
    dirtyChunks,
    completedFlashes: newFlashes,
    starUpgradeFlashes: newStarFlashes,
    hasActiveFlashes:
      rt.flashes.length > 0 || rt.starFlashes.length > 0 || rt.budgetEmojiEvents.length > 0,
    syncChanges: finalizeTickSyncChanges(buf),
    hourlyTaxDelta,
    hourlyMaintenanceDelta,
    demolitionNotices: notices,
  };
}

function refreshDerivedFieldsAfterRestore(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  if (state.roads.count === 0 && state.facilities.size === 0 && state.buildings.size === 0) {
    return;
  }
  recomputeServiceCoverage(state, config);
  recomputeUtilities(state, config);
  recomputeEnvironmentField(state, terrain, config);
  recomputeNearbyMallMask(state, config);
}

function createInitialState(
  options: CitySimSessionOptions,
  terrain: SimTerrainView,
  config: BalanceConfig,
): CitySimState {
  if (options.initialSave) {
    const effectiveLevel = Math.max(1, options.level ?? 1);
    const loaded = restoreCitySimState(options.initialSave, config, effectiveLevel);
    applyMetaPatch(
      loaded,
      {
        ...(options.money !== undefined ? { money: options.money } : {}),
        ...(options.level !== undefined ? { level: options.level } : {}),
        ...(options.xp !== undefined ? { xp: options.xp } : {}),
      },
      config,
    );
    syncServiceGraceForCityLevel(loaded, config);
    refreshDerivedFieldsAfterRestore(loaded, terrain, config);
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

function attachSessionScheduler(rt: SessionRuntime, options: CitySimSessionOptions): void {
  const nowMsFn = (): number => {
    if (options.perfNow) return options.perfNow();
    if (rt.perfNowOverride !== null) return rt.perfNowOverride;
    return typeof performance !== 'undefined' ? performance.now() : 0;
  };
  const scheduler = new SimScheduler({
    nowMs: nowMsFn,
    frameBudgetMs: options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS,
    config: rt.config,
  });
  if (options.enableHourlyPipeline !== false) {
    registerHourlySimPipeline(scheduler, {
      terrain: rt.terrain,
      climate: rt.climate,
      citySeed: rt.citySeed,
      config: rt.config,
      creditHourlyTax: options.creditHourlyTax,
      debitHourlyMaintenance: rt.debitHourlyMaintenance,
      onHourlyMarketComputed: (summary) => {
        recordHourlyMarketTax(rt, summary);
      },
      onHourlyMaintenanceComputed: (summary) => {
        recordHourlyMaintenance(rt, summary);
      },
    });
  }
  scheduler.initializeFromState(rt.state);
  rt.scheduler = scheduler;
}

function createSessionRuntime(
  options: CitySimSessionOptions,
  config: BalanceConfig,
): SessionRuntime {
  const terrain = toSimTerrainView(options.terrain);
  const climate: Climate =
    options.climate ??
    (isTerrainData(options.terrain) ? options.terrain.header.climate : 'temperate');
  const citySeed =
    options.citySeed ?? (isTerrainData(options.terrain) ? options.terrain.header.seed : 1);
  const state = createInitialState(options, terrain, config);

  const rt: SessionRuntime = {
    terrain,
    climate,
    citySeed,
    config,
    clockOriginMs: options.clockOriginMs ?? null,
    creditHourlyTax: options.creditHourlyTax !== false,
    debitHourlyMaintenance: options.debitHourlyMaintenance !== false,
    scheduler: null as unknown as SimScheduler,
    noticeStore: createStore<readonly CityNoticeItem[]>([]),
    nextNoticeId: 1,
    listeners: new Set(),
    pendingDirtyChunkIndices: new Set(),
    flashes: [],
    starFlashes: [],
    budgetEmojiEvents: [],
    knownBuildings: new Map(),
    dataView: { mode: 'none', serviceSubMode: 'police' },
    state,
    version: 1,
    listVersion: 1,
    zoneVersion: 1,
    lastHourlyPopulation: countCityTotalPopulation(state),
    populationDelta1h: 0,
    lastSimNowMs: null,
    subSecondRemainderMs: 0,
    perfNowOverride: null,
    frameTaxDelta: null,
    frameMaintenanceDelta: null,
    cachedStatic: null,
    cachedSnapshot: null,
    cachedSnapshotVersion: 0,
    cachedSnapshotSimNowMs: -1,
  };

  syncKnownBuildings(rt);
  attachSessionScheduler(rt, options);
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
  const effectiveLevel = Math.max(1, overrides?.level ?? rt.state.level);
  rt.state = restoreCitySimState(save, rt.config, effectiveLevel);
  applyMetaPatch(rt.state, overrides, rt.config);
  syncServiceGraceForCityLevel(rt.state, rt.config);
  refreshDerivedFieldsAfterRestore(rt.state, rt.terrain, rt.config);
  rt.scheduler.initializeFromState(rt.state);
  rt.flashes.length = 0;
  rt.starFlashes.length = 0;
  rt.budgetEmojiEvents.length = 0;
  rt.subSecondRemainderMs = 0;
  rt.frameTaxDelta = null;
  rt.frameMaintenanceDelta = null;
  rt.lastHourlyPopulation = countCityTotalPopulation(rt.state);
  rt.populationDelta1h = 0;
  rt.zoneVersion += 1;
  syncKnownBuildings(rt);
  markAllRuntimeChunksDirty(rt);
  rt.listVersion += 1;
  rt.version += 1;
  emitSnapshot(rt, rt.lastSimNowMs ?? 0);
}

function triggerStarFlashesForIds(
  rt: SessionRuntime,
  buildingIds: Iterable<number>,
  simNowMs: number,
): void {
  let added = false;
  for (const id of buildingIds) {
    const b = rt.state.buildings.get(id);
    if (!b) continue;
    pushStarUpgradeFlash(rt, b, simNowMs);
    added = true;
  }
  if (added) {
    rt.version += 1;
    emitSnapshot(rt, simNowMs);
  }
}

function applyPublicServiceBudgetChange(
  rt: SessionRuntime,
  group: PublicServiceBudgetGroup,
  tier: PolicyTier,
  simNowMs?: number,
): SetPublicServiceBudgetResult {
  const result = setPublicServiceBudgetSim(rt.state, group, tier);
  const nowMs = simNowMs ?? rt.lastSimNowMs ?? 0;
  if (result.changed) {
    rt.budgetEmojiEvents.push({
      group,
      tier,
      triggeredAtMs: nowMs,
      expiresAtMs: nowMs + BUDGET_EMOJI_DURATION_MS,
    });
    rt.listVersion += 1;
    rt.version += 1;
    emitSnapshot(rt, nowMs);
  }
  return result;
}

function createSessionQueryMethods(rt: SessionRuntime) {
  return {
    getBudgetByService: (): Readonly<BudgetByService> => ({ ...rt.state.budgetByService }),
    setPublicServiceBudget: (
      group: PublicServiceBudgetGroup,
      tier: PolicyTier,
      simNowMs?: number,
    ) => applyPublicServiceBudgetChange(rt, group, tier, simNowMs),
    getDataViewState: (): ActiveDataViewState => ({ ...rt.dataView }),
    setDataViewState(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode) {
      const nextSub = serviceSubMode ?? rt.dataView.serviceSubMode;
      if (rt.dataView.mode === mode && rt.dataView.serviceSubMode === nextSub) return;
      rt.dataView = { mode, serviceSubMode: nextSub };
      rt.version += 1;
      emitSnapshot(rt, rt.lastSimNowMs ?? 0);
    },
    getSatisfactionSummary: () => computeCitySatisfactionBreakdown(rt.state, rt.config),
    getServiceCoverageSummary: () => ensureServiceCoverageFresh(rt.state, rt.config),
    getWasteStatus: () => computeWasteStatus(rt.state, rt.config),
    getDisconnectedFacilityIds: () => getDisconnectedFacilityIds(rt.state, rt.config),
    getFacilityDetail: (facilityId: number) =>
      buildFacilityInspectDetail(rt.state, rt.terrain, facilityId, rt.config),
    hitTestFacilityAtTile(tileIndex: number): SyncFacilityObject | null {
      if (tileIndex < 0 || tileIndex >= SIM_MAP_SIZE * SIM_MAP_SIZE) return null;
      const facId = rt.state.facilityGrid[tileIndex] ?? 0;
      const fac = facId > 0 ? rt.state.facilities.get(facId) : undefined;
      return fac ? { ...fac } : null;
    },
    getNotices: () => rt.noticeStore.get(),
    dismissNotice(noticeId: number) {
      const cur = rt.noticeStore.get();
      const next = cur.filter((item) => item.id !== noticeId);
      if (next.length !== cur.length) rt.noticeStore.set(next);
    },
  };
}

function createSessionExtraMethods(rt: SessionRuntime) {
  return {
    diagnoseEmptyZoneTile: (tileIndex: number) =>
      diagnoseEmptyZoneTileSim(rt.state, rt.terrain, tileIndex, rt.config),
    triggerStarUpgradeFlashes(buildingIds: Iterable<number>, simNowMs?: number) {
      triggerStarFlashesForIds(rt, buildingIds, simNowMs ?? rt.lastSimNowMs ?? 0);
    },
    getTaxRates: () => ({ ...rt.state.taxByClass }),
    setTaxRate(cls: keyof TaxRateByClass, tier: PolicyTier) {
      if (rt.state.taxByClass[cls] === tier) return;
      rt.state.taxByClass[cls] = tier;
      rt.listVersion += 1;
      rt.version += 1;
      emitSnapshot(rt, rt.lastSimNowMs ?? 0);
    },
    ...createSessionQueryMethods(rt),
    buildSyncSummaryReport: () => buildSyncSummaryReportFromState(rt.state),
    projectBuildingsForSync: (buildings: readonly SyncBuilding[]) =>
      projectBuildingsForSync(rt.state, buildings, rt.config),
    registerRealtimeStep: (name: string, run: SimStepHandler) => {
      rt.scheduler.registerRealtimeStep(name, run);
    },
    registerHourlyStep: (name: string, run: SimStepHandler) => {
      rt.scheduler.registerHourlyStep(name, run);
    },
    registerDailyStep: (hourSlot: number, name: string, run: SimStepHandler) => {
      rt.scheduler.registerDailyStep(hourSlot, name, run);
    },
  };
}

/** 创建驱动客户端模拟与渲染快照的城市模拟会话（4 ms 帧预算调度 + 整点模拟管道 + CTSV v1–v4 存档）。 */
export function createCitySimSession(options: CitySimSessionOptions): CitySimSession {
  const config = options.config ?? BALANCE_CONFIG_V1;
  const rt = createSessionRuntime(options, config);

  return {
    noticeStore: rt.noticeStore,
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
      return snapshotCitySimState(rt.state);
    },
    syncMeta(patch) {
      const prevLevel = rt.state.level;
      applyMetaPatch(rt.state, patch, rt.config);
      if (rt.state.level !== prevLevel) rt.listVersion += 1;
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
    notifyStateMutated(dirtyTiles, simNowMs, mutateOptions) {
      if (dirtyTiles) recordDirtyTiles(rt, dirtyTiles);
      if (mutateOptions?.zoneChanged) rt.zoneVersion += 1;
      if (mutateOptions?.refreshDerived) {
        ensureFacilityDerivedFieldsFresh(rt.state, rt.terrain, rt.config);
      }
      syncKnownBuildings(rt);
      rt.listVersion += 1;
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
    ...createSessionExtraMethods(rt),
  };
}
