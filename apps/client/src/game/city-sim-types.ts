/** 城市模拟会话对绘制和界面公开的只读数据，以及会话本身的接口。 */

import type {
  BudgetByService,
  ConstructionKind,
  ObjectStatus,
  RegionResultSummary,
  RoadGrade,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncSummaryReport,
  TaxByClass,
} from '@city-link/protocol';
import type {
  BalanceConfig,
  BankruptcyTransitionEvent,
  CityMaintenanceBreakdown,
  CityPopulationSummary,
  CitySatisfactionBreakdown,
  CitySaveData,
  CitySimState,
  CityWasteStatus,
  EmptyZoneTileDiagnosis,
  IntersectionKind,
  OfflineCatchUp,
  OfflineCatchUpTarget,
  ParkClusterInfo,
  ParkVariant,
  PolicyTier,
  PublicServiceBudgetGroup,
  SatisfactionTier,
  ServiceCoverageSummary,
  SetPublicServiceBudgetResult,
  SimSchedulerEvent,
  SimStepHandler,
  SimTerrainView,
  SimTickResult,
  TaxRateByClass,
  ThroughRouteBorderPort,
  WasteSiteVariant,
} from '@city-link/sim';
import type { Climate, TerrainData } from '@city-link/terrain/codec';
import type { ActiveDataViewState, DataViewMode, ServiceViewSubMode } from './build-catalog';
import type { BuildSyncBatchInput } from './build-sync-input';
import type { FacilityInspectDetail, ReadonlyBuildingRenderItem } from './city-sim-helpers';
import type { GameClockSnapshot } from './game-clock';
import type { Store } from './store';
import type { TransportRenderView } from './transport-view';

/** 工程完工后地图金色高亮闪光持续时长（毫秒）。 */
export const COMPLETION_FLASH_DURATION_MS = 400;

/** 离线或刚升星楼宇金色高亮淡出持续时长（毫秒）。 */
export const STAR_UPGRADE_FLASH_DURATION_MS = 600;

/** E4 调预算后全城同种公共服务建筑头顶浮动表情持续时长（毫秒）。 */
export const BUDGET_EMOJI_DURATION_MS = 800;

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
  /** 换路口的工程不指向任何对象，用路口的中心格说明在哪里施工。 */
  readonly junctionTile?: number;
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
  /** 属于这个路口的全部格子，合并的大路口有好几格。 */
  readonly tiles: readonly number[];
  readonly x: number;
  readonly y: number;
  readonly kind: IntersectionKind;
  readonly userOverride: boolean;
  readonly legCount: number;
  readonly capacityPcu: number;
}

/** 面向渲染与 UI 的只读设施项（公共服务、水电厂、公园、垃圾、奖励建筑、火车站、地铁站、匝道/立交等）。 */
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

/** 供 render 与 ui 层只读消费的城市道路/铁路/线路/分区/楼宇/设施/人口/满意度/环境快照。 */
export interface ReadonlyRoadRenderSnapshot {
  readonly version: number;
  readonly listVersion: number;
  readonly money: number;
  readonly level: number;
  readonly xp: number;
  readonly xpTotal: number;
  readonly bankruptSince: number | null;
  readonly bankruptDeadline: number | null;
  readonly bankruptOnlineLeftSec: number | null;
  readonly simTime: number;
  readonly simNowMs: number;
  readonly roads: readonly ReadonlyRoadRenderItem[];
  readonly intersections: readonly ReadonlyIntersectionRenderItem[];
  readonly facilities: readonly ReadonlyFacilityRenderItem[];
  readonly buildings: readonly ReadonlyBuildingRenderItem[];
  readonly transport: TransportRenderView;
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
  readonly hourlyXpDelta: number;
  readonly bankruptcyEvent: BankruptcyTransitionEvent;
  readonly demolitionNotices: readonly CityNoticeItem[];
}

/** 构造城市模拟会话的参数。 */
export interface CitySimSessionOptions {
  readonly terrain: TerrainData | SimTerrainView;
  readonly climate?: Climate;
  readonly coastal?: boolean;
  readonly citySeed?: number;
  readonly initialSave?: CitySaveData;
  readonly initialSimTime?: number;
  readonly money?: number;
  readonly level?: number;
  readonly xp?: number;
  readonly xpTotal?: number;
  readonly taxByClass?: TaxRateByClass;
  readonly bankruptSince?: number | null;
  readonly bankruptDeadline?: number | null;
  readonly bankruptOnlineLeftSec?: number | null;
  readonly clockOriginMs?: number;
  readonly config?: BalanceConfig;
  readonly frameBudgetMs?: number;
  readonly perfNow?: () => number;
  /** 本城本地通知信写入或过期清理后触发，供站内信控制器实时刷新 H2 列表与未读灰点。 */
  readonly onLocalMailsChanged?: () => void;
  /** 可选：读取当前已接好边界接口列表，供穿城拥堵上报与每日货车交通注入复用。 */
  readonly getMatchedBorderPorts?: () => readonly ThroughRouteBorderPort[];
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
  readonly xpTotal?: number;
  readonly taxByClass?: TaxRateByClass;
  readonly bankruptSince?: number | null;
  readonly bankruptDeadline?: number | null;
  readonly bankruptOnlineLeftSec?: number | null;
  readonly saveSeq?: number;
  readonly creditsApplied?: number;
  readonly nowMs?: number;
}

/** 封装 `CitySimState` 与 4 ms 预算 `SimScheduler` 的客户端模拟会话。 */
export interface CitySimSession {
  readonly noticeStore: Store<readonly CityNoticeItem[]>;
  getState(): CitySimState;
  getTerrainView(): SimTerrainView;
  getClimate(): Climate;
  isCoastal(): boolean;
  getConfig(): BalanceConfig;
  getVersion(): number;
  getGameClock(simNowMs: number): GameClockSnapshot;
  loadSave(save: CitySaveData, overrides?: CitySimMetaPatch): void;
  exportSave(saveSeq?: number): CitySaveData;
  syncMeta(patch: CitySimMetaPatch): void;
  setMoney(money: number): void;
  setBankruptcyCheckSuspended(suspended: boolean): void;
  evaluateBankruptcyNow(simNowMs: number): BankruptcyTransitionEvent;
  setOfflinePopXpHourCap(hoursRemaining: number | null): void;
  createOfflineCatchUp(target: OfflineCatchUpTarget): OfflineCatchUp;
  commitOfflineCatchUp(
    departureSave: CitySaveData,
    events: readonly SimSchedulerEvent[],
    simNowMs: number,
  ): {
    readonly syncChanges: Partial<SyncChanges> | null;
    readonly conversionCancels: readonly BuildSyncBatchInput[];
  };
  skipOfflineCatchUpTo(departureSave: CitySaveData, targetSimTime: number, simNowMs: number): void;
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
  setMatchedBorderPorts(ports: readonly ThroughRouteBorderPort[]): void;
  applyRegionResult(regionResult: RegionResultSummary, simNowMs?: number): boolean;
  buildSyncSummaryReport(matchedBorderPorts?: readonly ThroughRouteBorderPort[]): SyncSummaryReport;
  projectBuildingsForSync(buildings: readonly SyncBuilding[]): SyncBuilding[];
  registerRealtimeStep(name: string, run: SimStepHandler): void;
  registerHourlyStep(name: string, run: SimStepHandler): void;
  registerDailyStep(hourSlot: number, name: string, run: SimStepHandler): void;
}
