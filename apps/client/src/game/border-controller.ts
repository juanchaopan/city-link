/**
 * 边界接口业务状态机与当场确认控制器（无 Pixi 依赖）。
 *
 * 职责：
 * - 维护 `borderPairs` / `portsVersion` / `runningPort` 缓存，按 `ports_version` 自动去重拉取 `border.list`；
 * - 提供单笔绘制内 `border.checkEdge` 缓存与 D3b/D3c/D4b/G3/G2d/D10 规划选择器；
 * - 封装 4 类当场确认操作（断网立即 `OFFLINE_REQUIRED` 拒绝，严禁写入离线队列）；
 * - 发现服务端取消工程（`status === 'cancelled'` 或 `border.list` 的 `cancelledConstruction`）时
 *   自动本地全额冲减退款、登记 `clientCancelledBorderConstructionIds` 并派发 UI 事件。
 */

import type {
  BorderCheckEdgeBlockReason,
  BorderCheckEdgeResult,
  BorderPairView,
  BorderPortActiveHead,
  BorderPortKind,
  CitySyncResult,
  EdgeDirection,
  ImmediateOp,
  ImmediateOpReasonCode,
  ImmediateOpResult,
  ImmediateOpStatus,
  RunningPortRef,
  SyncBuilding,
  SyncChanges,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  SyncSummaryReport,
} from '@city-link/protocol';
import {
  cancelConstruction,
  cancelFacilityConstruction,
  type CitySimState,
  getBorderTileIndex,
  listRailSegments,
  listRoadSegments,
  type MainRoadComponentsResult,
} from '@city-link/sim';
import {
  formatUserFacingError,
  type GameClient,
  type GameClientError,
  toGameClientError,
} from '../net/game-client';
import {
  type BorderDemolishImpact,
  type BorderDragPreviewResult,
  type BorderEdgeBlockIcon,
  collectConnectRailStubHighlights,
  type ConnectHighwayStubPlan,
  type ConnectRailStubHighlights,
  type ConnectRailStubPlan,
  evaluateBorderDemolishImpact,
  evaluateBorderDragPreview,
  mapBlockReasonToIcon,
  planConnectHighwayStub,
  planConnectRailStub,
} from './border-preview';
import {
  type BorderEdgeSummary,
  type BorderPortDisplayItem,
  selectEdgeSummaries,
  selectMainRoadHighlightTiles,
} from './border-selectors';
import { isFacilityActionConstruction } from './build-undo';
import { collectTilesForRect } from './city-building-changes';
import type { CitySimSession } from './city-sim-types';
import type { NeighborMapEntry } from './neighbor-loader';
import {
  clearPendingConnectGuideSync,
  hasSeenFirstConnectStubGuide,
  markFirstConnectStubGuideSeen,
  markPendingConnectGuideSync,
} from './player-hints';
import type { StartFlowStorage } from './start-flow-types';
import { createStore, type Store } from './store';
import type { LocalSyncInput, SyncController } from './sync-controller';

/** 面向 UI 层的结构化边界提示与镜头事件。 */
export type BorderUiEvent =
  | {
      readonly kind: 'money_float';
      readonly amount: number;
      readonly text: string;
      readonly constructionId: number;
      readonly pairId: string;
      readonly portKind: BorderPortKind;
    }
  | {
      readonly kind: 'fly_to_port_and_open_g2';
      readonly pairId: string;
      readonly portKind: BorderPortKind;
      readonly edge: EdgeDirection;
      readonly cell: number;
      readonly tileIndex: number;
      readonly reasonCode: 'TAKEN_BY_NEIGHBOR';
    }
  | {
      readonly kind: 'border_reason_hint';
      readonly pairId: string;
      readonly portKind: BorderPortKind;
      readonly edge?: EdgeDirection;
      readonly cell?: number;
      readonly reasonCode: BorderCheckEdgeBlockReason;
      readonly icon: BorderEdgeBlockIcon;
      readonly message: string;
    };

/** 单笔绘制内 `border.checkEdge` 缓存条目。 */
export interface BorderEdgeCheckState {
  readonly status: 'ready' | 'offline' | 'error';
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly result: BorderCheckEdgeResult | null;
  readonly blockReason: BorderCheckEdgeBlockReason | null;
}

/** 首次“去接上”两段轻引导状态（按玩家持久化，跨设备与开新城不重复）。 */
export type FirstConnectGuideStage = 'idle' | 'g2_button' | 'g3_d4b_place' | 'done';

/** 首次“去接上”轻引导只读状态快照（供 G2 / G3 / D4b 展示与关闭）。 */
export interface FirstConnectGuideState {
  readonly stage: FirstConnectGuideStage;
  readonly pairId: string | null;
  readonly kind: BorderPortKind | null;
}

/** 边界状态机面向 render / ui 的只读视图模型。 */
export interface BorderViewModel {
  readonly portsVersion: number;
  readonly runningPort: RunningPortRef | null;
  readonly pairs: readonly BorderPairView[];
  readonly edgeSummaries: readonly BorderEdgeSummary[];
  readonly firstConnectGuide: FirstConnectGuideState;
  readonly isLoading: boolean;
  readonly isOnline: boolean;
  readonly errorMessage: string | null;
}

/** 当场确认边界操作共享可选同步负载。 */
export interface BorderImmediateSyncPayload {
  readonly changes?: Partial<SyncChanges>;
  readonly moneyDelta?: number;
  readonly expenseReported?: number;
  readonly summaryReport?: SyncSummaryReport;
}

export interface SubmitBuildBorderInput extends BorderImmediateSyncPayload {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly cell: number;
  readonly head?: BorderPortActiveHead;
  readonly constructionId?: number;
  readonly schemeCost?: number;
  readonly schemeFinishAt?: number;
}

export interface SubmitConnectBorderInput extends BorderImmediateSyncPayload {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly head: BorderPortActiveHead;
  readonly cell?: number;
  readonly constructionId?: number;
  readonly schemeCost?: number;
  readonly schemeFinishAt?: number;
}

export interface SubmitDemolishOrCancelBorderInput extends BorderImmediateSyncPayload {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly constructionId?: number;
}

export interface SubmitDemolishBordersInput extends BorderImmediateSyncPayload {
  readonly ports: readonly {
    readonly pairId: string;
    readonly kind: BorderPortKind;
    readonly constructionId?: number;
  }[];
}

export interface SubmitCancelConnectInput extends BorderImmediateSyncPayload {
  readonly constructionId: number;
}

/** D8 在建边界工地归属：区分取消己方线头（`cancel_stub`）与取消接线工程解冻（`cancel_connect`）。 */
export interface BorderConstructionRef {
  readonly pairId: string;
  readonly kind: BorderPortKind;
  readonly action: 'cancel_stub' | 'cancel_connect';
}

/** 当场确认边界操作统一返回结果。 */
export interface BorderImmediateOpOutcome {
  readonly ok: boolean;
  readonly status: ImmediateOpStatus;
  readonly opId: string;
  readonly reasonCode?: ImmediateOpReasonCode;
  readonly freezesDeadline?: boolean;
  readonly cancelledRefund?: number;
  readonly message: string;
  readonly opResult?: ImmediateOpResult;
  readonly syncResult?: CitySyncResult;
  readonly error?: GameClientError;
}

export type BorderSyncExecutor = Pick<
  SyncController,
  'executeImmediateSync' | 'enqueueLocalChanges' | 'queueCancelledBorderConstructionAck'
>;

export interface BorderControllerOptions {
  readonly cityId: string;
  readonly session: CitySimSession;
  readonly client: Pick<GameClient, 'listBorderPorts' | 'checkBorderEdge'>;
  readonly syncExecutor?: BorderSyncExecutor;
  readonly storage: StartFlowStorage;
  readonly getPlayerId: () => string | null;
  readonly getIsOnline: () => boolean;
  readonly initialPortsVersion?: number;
  readonly initialRunningPort?: RunningPortRef | null;
  readonly initialNeighbors?: readonly NeighborMapEntry[];
  readonly saveManager?: { markDirty(): void };
  readonly onCompleteConnectGuide?: () => Promise<boolean>;
  readonly onServerError?: (error: GameClientError) => void;
  readonly onUiEvent?: (event: BorderUiEvent) => void;
  readonly now?: () => number;
}

/** 边界接口业务状态机与预览规划控制器接口（供单元 5 render / ui 只读消费与触发操作）。 */
export interface BorderController {
  readonly store: Store<BorderViewModel>;
  getViewModel(nowMs?: number): BorderViewModel;
  getEdgeSummaries(nowMs?: number): readonly BorderEdgeSummary[];
  getPortDisplay(
    pairId: string,
    kind: BorderPortKind,
    nowMs?: number,
  ): BorderPortDisplayItem | null;
  getMainRoadHighlightTiles(includeConstructingRoads?: boolean): MainRoadComponentsResult;
  setNeighbors(neighbors: readonly NeighborMapEntry[]): void;
  observePortsVersion(nextVersion: number): Promise<void>;
  refreshBorderPorts(): Promise<void>;
  notifyOnline(): Promise<void>;
  checkEdgeForStroke(edge: EdgeDirection, kind: BorderPortKind): Promise<BorderEdgeCheckState>;
  getCachedEdgeCheck(edge: EdgeDirection, kind: BorderPortKind): BorderEdgeCheckState | null;
  clearStrokeEdgeCheckCache(): void;
  evaluateDragPreview(params: {
    readonly edge: EdgeDirection;
    readonly kind: BorderPortKind;
    readonly plannedTiles: readonly number[];
    readonly elevated?: boolean;
  }): BorderDragPreviewResult;
  planConnectHighway(params: {
    readonly pairId: string;
    readonly roadPlanTiles: readonly number[];
    readonly grade: 'two_lane' | 'highway';
    readonly elevated?: boolean;
    readonly roadBuildCost?: number;
    readonly roadDurationSec?: number;
  }): ConnectHighwayStubPlan | null;
  getConnectRailHighlights(edge: EdgeDirection, cell: number): ConnectRailStubHighlights;
  planConnectRail(params: {
    readonly pairId: string;
    readonly mode: 'freight_station' | 'rail';
    readonly anchorX?: number;
    readonly anchorY?: number;
    readonly railPlanTiles?: readonly number[];
    readonly railBuildCost?: number;
    readonly railDurationSec?: number;
  }): ConnectRailStubPlan | null;
  previewDemolishImpact(params: {
    readonly excludedRoadIds?: readonly number[];
    readonly excludedRailIds?: readonly number[];
    readonly excludedObjectIds?: readonly number[];
  }): BorderDemolishImpact;
  findBorderPortForConstruction(constructionId: number): BorderConstructionRef | null;
  submitBuildBorder(input: SubmitBuildBorderInput): Promise<BorderImmediateOpOutcome>;
  submitConnectBorder(input: SubmitConnectBorderInput): Promise<BorderImmediateOpOutcome>;
  submitDemolishBorder(input: SubmitDemolishOrCancelBorderInput): Promise<BorderImmediateOpOutcome>;
  submitDemolishBorders(input: SubmitDemolishBordersInput): Promise<BorderImmediateOpOutcome>;
  submitCancelStub(input: SubmitDemolishOrCancelBorderInput): Promise<BorderImmediateOpOutcome>;
  submitCancelConnect(input: SubmitCancelConnectInput): Promise<BorderImmediateOpOutcome>;
  shouldShowFirstConnectStubGuide(): boolean;
  markFirstConnectStubGuideSeen(): void;
  getFirstConnectGuideState(): FirstConnectGuideState;
  openPortBubbleForGuide(
    pairId: string,
    kind: BorderPortKind,
    nowMs?: number,
  ): FirstConnectGuideState;
  enterConnectPlacementForGuide(pairId: string, kind: BorderPortKind): FirstConnectGuideState;
  dismissFirstConnectGuide(): void;
  syncServerConnectGuideDone(done: boolean): void;
  subscribeUiEvents(listener: (event: BorderUiEvent) => void): () => void;
  dispose(): void;
}

const REASON_MESSAGES: Readonly<Record<BorderCheckEdgeBlockReason, string>> = {
  TAKEN_BY_NEIGHBOR: '对方已抢先修出边界接口',
  NEIGHBOR_PROTECTED: '邻居尚在新手保护期内，暂不可修到该边界',
  NOT_CONNECTED_MAIN_NET: '线路尚未连到本城主路网',
  CELL_UNBUILDABLE: '该边界位置无法修建接口',
  TOO_CLOSE: '与相邻异种接口距离过近（至少间隔 8 格）',
  COOLDOWN: '拆除无人接线头后的冷却期内暂不可重修',
  ALREADY_EXISTS: '该边界已有同种接口',
  OFFLINE_REQUIRED: '需联网才能操作边界接口',
  EMPTY_SLOT: '对面为空白位置，暂不可新修边界接口',
  QUEUED_CANNOT_CONNECT: '该接口正在排队中，需先处理当前期限',
  LEVEL_REQUIRED: '城市等级未达到接通该接口要求',
  NO_NEIGHBOR: '该方向没有相邻位置或跨地区口岸',
};

function formatReasonMessage(code: BorderCheckEdgeBlockReason): string {
  return REASON_MESSAGES[code];
}

function formatRefundFloatText(amountFen: number): string {
  const yuan = Math.floor(Math.max(0, amountFen) / 100);
  return `+¥${yuan.toLocaleString('en-US')}`;
}

interface BorderRuntime {
  readonly options: BorderControllerOptions;
  readonly now: () => number;
  readonly store: Store<BorderViewModel>;
  readonly uiListeners: Set<(event: BorderUiEvent) => void>;
  readonly edgeCache: Map<string, BorderEdgeCheckState>;
  readonly edgeInFlight: Map<string, Promise<BorderEdgeCheckState>>;
  readonly reconciledCancelledIds: Set<number>;
  readonly seenGuideCache: Map<string, boolean>;
  firstConnectGuide: FirstConnectGuideState;
  pairs: BorderPairView[];
  neighbors: NeighborMapEntry[];
  portsVersion: number;
  loadedPortsVersion: number | null;
  runningPort: RunningPortRef | null;
  isLoading: boolean;
  errorMessage: string | null;
  inFlightList: Promise<void> | null;
  pendingRefreshAfterFlight: boolean;
  pendingRefreshWaiter: Promise<void> | null;
  resolvePendingRefreshWaiter: (() => void) | null;
  strokeEpoch: number;
  opSeq: number;
  disposed: boolean;
}

function edgeCacheKey(edge: EdgeDirection, kind: BorderPortKind): string {
  return `${edge}:${kind}`;
}

function emitUiEvent(rt: BorderRuntime, event: BorderUiEvent): void {
  if (rt.disposed) return;
  rt.options.onUiEvent?.(event);
  for (const listener of rt.uiListeners) listener(event);
}

function readHasSeenGuide(rt: BorderRuntime): boolean {
  const playerId = rt.options.getPlayerId();
  if (!playerId) return true;
  const cached = rt.seenGuideCache.get(playerId);
  if (cached !== undefined) return cached;
  const seen = hasSeenFirstConnectStubGuide(rt.options.storage, playerId);
  rt.seenGuideCache.set(playerId, seen);
  return seen;
}

function resolveFirstConnectGuideState(rt: BorderRuntime): FirstConnectGuideState {
  if (readHasSeenGuide(rt)) {
    return { stage: 'done', pairId: null, kind: null };
  }
  return rt.firstConnectGuide;
}

function buildViewModel(rt: BorderRuntime, nowMs: number): BorderViewModel {
  const state = rt.options.session.getState();
  const isOnline = rt.options.getIsOnline();
  const edgeSummaries = selectEdgeSummaries({
    neighbors: rt.neighbors,
    pairs: rt.pairs,
    context: {
      nowMs,
      cityLevel: state.level,
      isOnline,
      hasSeenFirstConnectGuide: readHasSeenGuide(rt),
    },
  });
  return {
    portsVersion: rt.portsVersion,
    runningPort: rt.runningPort,
    pairs: rt.pairs.slice(),
    edgeSummaries,
    firstConnectGuide: resolveFirstConnectGuideState(rt),
    isLoading: rt.isLoading,
    isOnline,
    errorMessage: rt.errorMessage,
  };
}

function publishView(rt: BorderRuntime, nowMs?: number): BorderViewModel {
  const next = buildViewModel(rt, nowMs ?? rt.now());
  rt.store.set(next);
  return next;
}

function resolveConstructionTiles(state: CitySimState, objectId: number): Set<number> {
  const tiles = new Set<number>();
  const road = listRoadSegments(state).find((item) => item.id === objectId);
  if (road) {
    for (const t of road.tiles) tiles.add(t);
    return tiles;
  }
  const rail = listRailSegments(state).find((item) => item.id === objectId);
  if (rail) {
    for (const t of rail.tiles) tiles.add(t);
    return tiles;
  }
  const fac = state.facilities.get(objectId);
  if (fac) {
    for (const t of collectTilesForRect(fac)) tiles.add(t);
  }
  return tiles;
}

function findPortByTileOverlap(
  pairs: readonly BorderPairView[],
  objTiles: ReadonlySet<number>,
): { readonly pairId: string; readonly kind: BorderPortKind } | null {
  for (const pair of pairs) {
    for (const kind of ['highway', 'rail'] as const) {
      const port = pair.ports[kind];
      if (
        port &&
        port.ourSide.head !== 'none' &&
        objTiles.has(getBorderTileIndex(pair.edge, port.cell))
      ) {
        return { pairId: pair.pairId, kind };
      }
    }
  }
  return null;
}

function findBorderPortForConstructionInRuntime(
  rt: BorderRuntime,
  constructionId: number,
): BorderConstructionRef | null {
  for (const pair of rt.pairs) {
    for (const kind of ['highway', 'rail'] as const) {
      const side = pair.ports[kind]?.ourSide;
      if (side?.state === 'frozen' && side.connectConstruction === constructionId) {
        return { pairId: pair.pairId, kind, action: 'cancel_connect' };
      }
    }
  }
  const state = rt.options.session.getState();
  const construction = state.constructions.get(constructionId);
  if (!construction) return null;
  const overlap = findPortByTileOverlap(
    rt.pairs,
    resolveConstructionTiles(state, construction.objectId),
  );
  return overlap ? { ...overlap, action: 'cancel_stub' } : null;
}

interface CancelDeltaShape {
  readonly roadsUpsert?: SyncRoadSegment[];
  readonly roadsRemove?: number[];
  readonly railsUpsert?: SyncRailSegment[];
  readonly railsRemove?: number[];
  readonly objectsUpsert: SyncFacilityObject[];
  readonly objectsRemove: number[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
}

function buildRollbackSyncInput(
  constructionId: number,
  totalRefunded: number,
  syncDelta: CancelDeltaShape,
): LocalSyncInput {
  return {
    moneyDelta: totalRefunded,
    applyLocalMoneyDelta: true,
    changes: {
      roadsUpsert: syncDelta.roadsUpsert ?? [],
      roadsRemove: syncDelta.roadsRemove ?? [],
      railsUpsert: syncDelta.railsUpsert ?? [],
      railsRemove: syncDelta.railsRemove ?? [],
      objectsUpsert: syncDelta.objectsUpsert,
      objectsRemove: syncDelta.objectsRemove,
      buildingsUpsert: syncDelta.buildingsUpsert,
      buildingsRemove: syncDelta.buildingsRemove,
      constructionsCancel: {
        cancelledIds: [],
        clientCancelledBorderConstructionIds: [constructionId],
      },
    },
  };
}

function cancelLocalConstructionForFullRefund(
  rt: BorderRuntime,
  constructionId: number,
  refundHint: number,
): { readonly refunded: number; readonly rollbackInput: LocalSyncInput | null } {
  const { session } = rt.options;
  const state = session.getState();
  const construction = state.constructions.get(constructionId);
  if (!construction) {
    if (refundHint > 0) session.setMoney(state.money + refundHint);
    return { refunded: Math.max(0, refundHint), rollbackInput: null };
  }

  const fullTarget = Math.max(construction.paid, refundHint);
  const config = session.getConfig();
  const res = isFacilityActionConstruction(state, constructionId)
    ? cancelFacilityConstruction(state, constructionId, construction.startedAt, config)
    : cancelConstruction(state, constructionId, construction.startedAt, config);
  if (!res.ok) {
    state.constructions.delete(constructionId);
    if (fullTarget > 0) session.setMoney(state.money + fullTarget);
    return { refunded: fullTarget, rollbackInput: null };
  }

  const extraTopUp = Math.max(0, fullTarget - res.refunded);
  if (extraTopUp > 0) state.money += extraTopUp;
  const totalRefunded = res.refunded + extraTopUp;
  session.notifyStateMutated(undefined, rt.now(), { refreshDerived: true });
  return {
    refunded: totalRefunded,
    rollbackInput: buildRollbackSyncInput(constructionId, totalRefunded, res.syncDelta),
  };
}

function recordCancelledConstructionRollback(params: {
  readonly rt: BorderRuntime;
  readonly constructionId: number;
  readonly pairId: string;
  readonly portKind: BorderPortKind;
  readonly refundHint: number;
}): number {
  const { rt, constructionId, pairId, portKind, refundHint } = params;
  if (rt.reconciledCancelledIds.has(constructionId)) return 0;
  rt.reconciledCancelledIds.add(constructionId);

  const { refunded, rollbackInput } = cancelLocalConstructionForFullRefund(
    rt,
    constructionId,
    refundHint,
  );
  rt.options.syncExecutor?.queueCancelledBorderConstructionAck(constructionId);
  if (rollbackInput) {
    rt.options.syncExecutor?.enqueueLocalChanges(rollbackInput);
  }
  rt.options.saveManager?.markDirty();

  if (refunded > 0) {
    emitUiEvent(rt, {
      kind: 'money_float',
      amount: refunded,
      text: formatRefundFloatText(refunded),
      constructionId,
      pairId,
      portKind,
    });
  }
  return refunded;
}

function emitCancellationReasonEvent(
  rt: BorderRuntime,
  pairId: string,
  portKind: BorderPortKind,
  reasonCode: ImmediateOpReasonCode | undefined,
): void {
  if (!reasonCode) return;
  const pair = rt.pairs.find((p) => p.pairId === pairId);
  const port = pair?.ports[portKind];
  if (reasonCode === 'TAKEN_BY_NEIGHBOR' && pair && port) {
    emitUiEvent(rt, {
      kind: 'fly_to_port_and_open_g2',
      pairId,
      portKind,
      edge: pair.edge,
      cell: port.cell,
      tileIndex: getBorderTileIndex(pair.edge, port.cell),
      reasonCode: 'TAKEN_BY_NEIGHBOR',
    });
    return;
  }
  emitUiEvent(rt, {
    kind: 'border_reason_hint',
    pairId,
    portKind,
    ...(pair ? { edge: pair.edge } : {}),
    ...(port ? { cell: port.cell } : {}),
    reasonCode,
    icon: mapBlockReasonToIcon(reasonCode),
    message: formatReasonMessage(reasonCode),
  });
}

function reconcileCancelledConstructionsFromPairs(
  rt: BorderRuntime,
  pairs: readonly BorderPairView[],
): void {
  for (const pair of pairs) {
    for (const kind of ['highway', 'rail'] as const) {
      const cancelledId = pair.ports[kind]?.ourSide.cancelledConstruction;
      if (cancelledId == null) continue;
      recordCancelledConstructionRollback({
        rt,
        constructionId: cancelledId,
        pairId: pair.pairId,
        portKind: kind,
        refundHint: 0,
      });
    }
  }
}

function settlePendingRefreshWaiter(rt: BorderRuntime): void {
  const resolveWaiter = rt.resolvePendingRefreshWaiter;
  rt.pendingRefreshWaiter = null;
  rt.resolvePendingRefreshWaiter = null;
  resolveWaiter?.();
}

async function runRefreshBorderPorts(rt: BorderRuntime): Promise<void> {
  if (rt.disposed) return;
  if (!rt.options.getIsOnline()) {
    rt.isLoading = false;
    publishView(rt);
    return;
  }
  if (rt.inFlightList) {
    rt.pendingRefreshAfterFlight = true;
    rt.pendingRefreshWaiter ??= new Promise<void>((resolve) => {
      rt.resolvePendingRefreshWaiter = resolve;
    });
    return rt.pendingRefreshWaiter;
  }

  rt.isLoading = true;
  rt.errorMessage = null;
  publishView(rt);

  const task = rt.options.client
    .listBorderPorts(rt.options.cityId)
    .then((res) => {
      if (rt.disposed) return;
      rt.pairs = res.pairs.slice();
      rt.portsVersion = Math.max(rt.portsVersion, res.portsVersion);
      rt.loadedPortsVersion = Math.max(rt.loadedPortsVersion ?? 0, res.portsVersion);
      rt.runningPort = res.runningPort;
      rt.errorMessage = null;
      reconcileCancelledConstructionsFromPairs(rt, res.pairs);
    })
    .catch((rawError: unknown) => {
      if (rt.disposed) return;
      const err = toGameClientError(rawError, '边界接口加载失败');
      rt.errorMessage = formatUserFacingError(err, '边界接口加载失败');
      rt.options.onServerError?.(err);
    })
    .finally(() => {
      rt.inFlightList = null;
      rt.isLoading = false;
      if (!rt.disposed) {
        publishView(rt);
        if (rt.pendingRefreshAfterFlight) {
          rt.pendingRefreshAfterFlight = false;
          const resolveWaiter = rt.resolvePendingRefreshWaiter;
          rt.pendingRefreshWaiter = null;
          rt.resolvePendingRefreshWaiter = null;
          void runRefreshBorderPorts(rt).finally(() => {
            resolveWaiter?.();
          });
          return;
        }
      }
      settlePendingRefreshWaiter(rt);
    });

  rt.inFlightList = task;
  return task;
}

async function runCheckEdgeForStroke(
  rt: BorderRuntime,
  edge: EdgeDirection,
  kind: BorderPortKind,
): Promise<BorderEdgeCheckState> {
  if (!rt.options.getIsOnline()) {
    return { status: 'offline', edge, kind, result: null, blockReason: 'OFFLINE_REQUIRED' };
  }
  const key = edgeCacheKey(edge, kind);
  const cached = rt.edgeCache.get(key);
  if (cached) return cached;
  const existingFlight = rt.edgeInFlight.get(key);
  if (existingFlight) return existingFlight;

  const epoch = rt.strokeEpoch;
  const promise = rt.options.client
    .checkBorderEdge({ cityId: rt.options.cityId, edge, kind })
    .then((result): BorderEdgeCheckState => {
      const entry: BorderEdgeCheckState = {
        status: 'ready',
        edge,
        kind,
        result,
        blockReason: result.allowed ? null : (result.blockReason ?? 'CELL_UNBUILDABLE'),
      };
      if (!rt.disposed && rt.strokeEpoch === epoch) rt.edgeCache.set(key, entry);
      return entry;
    })
    .catch((rawError: unknown): BorderEdgeCheckState => {
      const err = toGameClientError(rawError, '检查边界失败');
      if (err.kind === 'network' || err.kind === 'timeout') {
        return { status: 'offline', edge, kind, result: null, blockReason: 'OFFLINE_REQUIRED' };
      }
      rt.options.onServerError?.(err);
      return { status: 'error', edge, kind, result: null, blockReason: 'CELL_UNBUILDABLE' };
    })
    .finally(() => {
      if (rt.edgeInFlight.get(key) === promise) rt.edgeInFlight.delete(key);
    });

  rt.edgeInFlight.set(key, promise);
  return promise;
}

function makeOfflineOpRejection(opId: string): BorderImmediateOpOutcome {
  return {
    ok: false,
    status: 'rejected',
    opId,
    reasonCode: 'OFFLINE_REQUIRED',
    message: REASON_MESSAGES.OFFLINE_REQUIRED,
  };
}

function buildImmediateSyncInput(
  ops: readonly ImmediateOp[],
  payload: BorderImmediateSyncPayload,
): LocalSyncInput {
  return {
    ...(payload.changes ? { changes: payload.changes } : {}),
    ...(payload.moneyDelta !== undefined ? { moneyDelta: payload.moneyDelta } : {}),
    ...(payload.expenseReported !== undefined ? { expenseReported: payload.expenseReported } : {}),
    ...(payload.summaryReport ? { summaryReport: payload.summaryReport } : {}),
    ...(ops.length > 0 ? { immediateOps: [...ops] } : {}),
  };
}

function recordCancelledOpRollbackBeforeRefresh(
  rt: BorderRuntime,
  op: ImmediateOp,
  opResult: ImmediateOpResult | undefined,
): number {
  const refundHint = opResult?.cancelledRefund ?? op.schemeCost ?? 0;
  if (op.constructionId !== undefined) {
    recordCancelledConstructionRollback({
      rt,
      constructionId: op.constructionId,
      pairId: op.pairId,
      portKind: op.kind,
      refundHint,
    });
  }
  return refundHint;
}

function finalizeCancelledOpOutcome(
  rt: BorderRuntime,
  op: ImmediateOp,
  opResult: ImmediateOpResult | undefined,
  syncResult: CitySyncResult,
  refundHint: number,
): BorderImmediateOpOutcome {
  const reasonCode = opResult?.reasonCode;
  emitCancellationReasonEvent(rt, op.pairId, op.kind, reasonCode);
  publishView(rt);
  return {
    ok: false,
    status: 'cancelled',
    opId: op.opId,
    reasonCode,
    cancelledRefund: refundHint,
    message: reasonCode ? formatReasonMessage(reasonCode) : '边界工程已取消并全额退款',
    opResult,
    syncResult,
  };
}

function finalizeRejectedOpOutcome(
  rt: BorderRuntime,
  op: ImmediateOp,
  opResult: ImmediateOpResult | undefined,
  syncResult: CitySyncResult,
): BorderImmediateOpOutcome {
  const reasonCode = opResult?.reasonCode;
  emitCancellationReasonEvent(rt, op.pairId, op.kind, reasonCode ?? 'CELL_UNBUILDABLE');
  return {
    ok: false,
    status: 'rejected',
    opId: op.opId,
    reasonCode,
    message: reasonCode ? formatReasonMessage(reasonCode) : '边界操作未通过校验',
    opResult,
    syncResult,
  };
}

function matchOpsWithResults(
  ops: readonly ImmediateOp[],
  results: readonly ImmediateOpResult[],
): {
  readonly op: ImmediateOp;
  readonly opResult: ImmediateOpResult | undefined;
  readonly status: ImmediateOpStatus;
}[] {
  return ops.map((op) => {
    const opResult = results.find((item) => item.opId === op.opId);
    return { op, opResult, status: opResult?.status ?? 'accepted' };
  });
}

async function finalizeCancelledOpsBatch(
  rt: BorderRuntime,
  cancelledItems: readonly {
    readonly op: ImmediateOp;
    readonly opResult: ImmediateOpResult | undefined;
  }[],
  syncResult: CitySyncResult,
): Promise<BorderImmediateOpOutcome> {
  // 先按当次响应的 cancelledRefund/schemeCost 冲减退款并发飘字，再拉 border.list 避免被退回 0 覆盖
  const refunds = cancelledItems.map((item) =>
    recordCancelledOpRollbackBeforeRefresh(rt, item.op, item.opResult),
  );
  await runRefreshBorderPorts(rt);
  const [first] = cancelledItems;
  return finalizeCancelledOpOutcome(
    rt,
    first?.op ?? { opId: '', type: 'build_border', pairId: '', kind: 'highway' },
    first?.opResult,
    syncResult,
    refunds[0] ?? 0,
  );
}

async function handleImmediateOpsOutcome(
  rt: BorderRuntime,
  ops: readonly ImmediateOp[],
  syncResult: CitySyncResult,
): Promise<BorderImmediateOpOutcome> {
  const paired = matchOpsWithResults(ops, syncResult.immediateOpResults);
  const firstRejected = paired.find((item) => item.status === 'rejected');
  if (firstRejected) {
    if (paired.some((item) => item.opResult?.reasonCode === 'TAKEN_BY_NEIGHBOR')) {
      await runRefreshBorderPorts(rt);
    }
    return finalizeRejectedOpOutcome(rt, firstRejected.op, firstRejected.opResult, syncResult);
  }
  const cancelledItems = paired.filter((item) => item.status === 'cancelled');
  if (cancelledItems.length > 0) {
    return finalizeCancelledOpsBatch(rt, cancelledItems, syncResult);
  }
  await runRefreshBorderPorts(rt);
  clearEdgeCache(rt);
  const [first] = paired;
  return {
    ok: true,
    status: 'accepted',
    opId: first?.op.opId ?? '',
    freezesDeadline: first?.opResult?.freezesDeadline,
    message: '操作成功',
    opResult: first?.opResult,
    syncResult,
  };
}

function isRuntimeDisposed(rt: BorderRuntime): boolean {
  return rt.disposed;
}

function formatImmediateSyncCatch(
  rt: BorderRuntime,
  opId: string,
  rawError: unknown,
): BorderImmediateOpOutcome {
  const err = toGameClientError(rawError, '边界操作失败');
  if (err.kind === 'network' || err.kind === 'timeout') {
    publishView(rt);
    return { ...makeOfflineOpRejection(opId), error: err };
  }
  rt.options.onServerError?.(err);
  return {
    ok: false,
    status: 'rejected',
    opId,
    message: formatUserFacingError(err, '边界操作失败'),
    error: err,
  };
}

async function executeImmediateBorderOps(
  rt: BorderRuntime,
  ops: readonly ImmediateOp[],
  payload: BorderImmediateSyncPayload,
): Promise<BorderImmediateOpOutcome> {
  const primaryOpId = ops[0]?.opId ?? `imm_empty_${String(rt.now())}`;
  if (isRuntimeDisposed(rt) || !rt.options.getIsOnline() || !rt.options.syncExecutor) {
    publishView(rt);
    return makeOfflineOpRejection(primaryOpId);
  }
  try {
    const syncResult = await rt.options.syncExecutor.executeImmediateSync(
      buildImmediateSyncInput(ops, payload),
    );
    if (isRuntimeDisposed(rt)) return makeOfflineOpRejection(primaryOpId);
    return await handleImmediateOpsOutcome(rt, ops, syncResult);
  } catch (rawError) {
    return formatImmediateSyncCatch(rt, primaryOpId, rawError);
  }
}

function mergeCancelledConnectChanges(
  changes: Partial<SyncChanges> | undefined,
  constructionId: number,
): Partial<SyncChanges> {
  const prevCancel = changes?.constructionsCancel;
  const cancelledIds = Array.from(new Set([...(prevCancel?.cancelledIds ?? []), constructionId]));
  return {
    ...changes,
    constructionsCancel: {
      cancelledIds,
      clientCancelledBorderConstructionIds: [
        ...(prevCancel?.clientCancelledBorderConstructionIds ?? []),
      ],
    },
  };
}

async function executeImmediateCancelConnect(
  rt: BorderRuntime,
  input: SubmitCancelConnectInput,
): Promise<BorderImmediateOpOutcome> {
  const opId = nextOpId(rt, 'cancel_stub').replace('cancel_stub', 'cancel_connect');
  if (isRuntimeDisposed(rt) || !rt.options.getIsOnline() || !rt.options.syncExecutor) {
    publishView(rt);
    return makeOfflineOpRejection(opId);
  }
  try {
    const syncPayload: BorderImmediateSyncPayload = {
      ...input,
      changes: mergeCancelledConnectChanges(input.changes, input.constructionId),
    };
    const syncResult = await rt.options.syncExecutor.executeImmediateSync(
      buildImmediateSyncInput([], syncPayload),
    );
    if (isRuntimeDisposed(rt)) return makeOfflineOpRejection(opId);
    await runRefreshBorderPorts(rt);
    clearEdgeCache(rt);
    return {
      ok: true,
      status: 'accepted',
      opId,
      message: '已取消接线工程',
      syncResult,
    };
  } catch (rawError) {
    return formatImmediateSyncCatch(rt, opId, rawError);
  }
}

function clearEdgeCache(rt: BorderRuntime): void {
  rt.strokeEpoch += 1;
  rt.edgeCache.clear();
  rt.edgeInFlight.clear();
}

function nextOpId(rt: BorderRuntime, type: ImmediateOp['type']): string {
  rt.opSeq += 1;
  return `imm_${type}_${String(rt.now())}_${String(rt.opSeq)}`;
}

function buildDemolishOps(
  rt: BorderRuntime,
  ports: SubmitDemolishBordersInput['ports'],
): ImmediateOp[] {
  return ports.map((port) => ({
    opId: nextOpId(rt, 'demolish_border'),
    type: 'demolish_border',
    pairId: port.pairId,
    kind: port.kind,
    ...(port.constructionId !== undefined ? { constructionId: port.constructionId } : {}),
  }));
}

function buildBuildOrConnectOp(
  rt: BorderRuntime,
  input: SubmitBuildBorderInput | SubmitConnectBorderInput,
  type: 'build_border' | 'connect_border',
): ImmediateOp {
  return {
    opId: nextOpId(rt, type),
    type,
    pairId: input.pairId,
    kind: input.kind,
    ...(input.cell !== undefined ? { cell: input.cell } : {}),
    ...(input.head ? { head: input.head } : {}),
    ...(input.constructionId !== undefined ? { constructionId: input.constructionId } : {}),
    ...(input.schemeCost !== undefined ? { schemeCost: input.schemeCost } : {}),
    ...(input.schemeFinishAt !== undefined ? { schemeFinishAt: input.schemeFinishAt } : {}),
  };
}

function createImmediateSubmitters(rt: BorderRuntime) {
  const submitDemolishBorders = (input: SubmitDemolishBordersInput) =>
    executeImmediateBorderOps(rt, buildDemolishOps(rt, input.ports), input);
  return {
    submitBuildBorder: (input: SubmitBuildBorderInput) =>
      executeImmediateBorderOps(rt, [buildBuildOrConnectOp(rt, input, 'build_border')], input),
    submitConnectBorder: (input: SubmitConnectBorderInput) => {
      if (!readHasSeenGuide(rt)) {
        completeFirstConnectGuideInRuntime(rt);
      }
      return executeImmediateBorderOps(
        rt,
        [buildBuildOrConnectOp(rt, input, 'connect_border')],
        input,
      );
    },
    submitDemolishBorder: (input: SubmitDemolishOrCancelBorderInput) =>
      submitDemolishBorders({
        ...input,
        ports: [
          {
            pairId: input.pairId,
            kind: input.kind,
            ...(input.constructionId !== undefined ? { constructionId: input.constructionId } : {}),
          },
        ],
      }),
    submitDemolishBorders,
    submitCancelStub(input: SubmitDemolishOrCancelBorderInput) {
      const op: ImmediateOp = {
        opId: nextOpId(rt, 'cancel_stub'),
        type: 'cancel_stub',
        pairId: input.pairId,
        kind: input.kind,
        ...(input.constructionId !== undefined ? { constructionId: input.constructionId } : {}),
      };
      return executeImmediateBorderOps(rt, [op], input);
    },
    submitCancelConnect: (input: SubmitCancelConnectInput) =>
      executeImmediateCancelConnect(rt, input),
  };
}

function createEdgeCheckHelpers(rt: BorderRuntime) {
  return {
    checkEdgeForStroke: (edge: EdgeDirection, kind: BorderPortKind) =>
      runCheckEdgeForStroke(rt, edge, kind),
    getCachedEdgeCheck: (edge: EdgeDirection, kind: BorderPortKind) =>
      rt.edgeCache.get(edgeCacheKey(edge, kind)) ?? null,
    clearStrokeEdgeCheckCache: () => {
      clearEdgeCache(rt);
    },
    evaluateDragPreview(params: {
      readonly edge: EdgeDirection;
      readonly kind: BorderPortKind;
      readonly plannedTiles: readonly number[];
      readonly elevated?: boolean;
    }): BorderDragPreviewResult {
      const cached = rt.edgeCache.get(edgeCacheKey(params.edge, params.kind));
      return evaluateBorderDragPreview({
        state: rt.options.session.getState(),
        pairs: rt.pairs,
        ...params,
        isOnline: rt.options.getIsOnline(),
        edgeCheck: cached?.result ?? null,
      });
    },
  };
}

function createStubPlanningHelpers(rt: BorderRuntime) {
  const { session } = rt.options;
  const findPair = (pairId: string) => rt.pairs.find((p) => p.pairId === pairId);
  return {
    planConnectHighway: (params: Parameters<BorderController['planConnectHighway']>[0]) => {
      const pair = findPair(params.pairId);
      return pair
        ? planConnectHighwayStub({
            state: session.getState(),
            terrain: session.getTerrainView(),
            pair,
            pairs: rt.pairs,
            config: session.getConfig(),
            ...params,
          })
        : null;
    },
    getConnectRailHighlights: (edge: EdgeDirection, cell: number) =>
      collectConnectRailStubHighlights(
        session.getState(),
        session.getTerrainView(),
        edge,
        cell,
        session.getConfig(),
      ),
    planConnectRail: (params: Parameters<BorderController['planConnectRail']>[0]) => {
      const pair = findPair(params.pairId);
      return pair
        ? planConnectRailStub({
            state: session.getState(),
            terrain: session.getTerrainView(),
            pair,
            pairs: rt.pairs,
            config: session.getConfig(),
            ...params,
          })
        : null;
    },
    previewDemolishImpact: (params: Parameters<BorderController['previewDemolishImpact']>[0]) =>
      evaluateBorderDemolishImpact({
        state: session.getState(),
        pairs: rt.pairs,
        isOnline: rt.options.getIsOnline(),
        ...params,
      }),
    findBorderPortForConstruction: (constructionId: number) =>
      findBorderPortForConstructionInRuntime(rt, constructionId),
  };
}

function initBorderRuntime(options: BorderControllerOptions): BorderRuntime {
  const now = options.now ?? (() => Date.now());
  const rt: BorderRuntime = {
    options,
    now,
    store: null as unknown as Store<BorderViewModel>,
    uiListeners: new Set(),
    edgeCache: new Map(),
    edgeInFlight: new Map(),
    reconciledCancelledIds: new Set(),
    seenGuideCache: new Map(),
    firstConnectGuide: { stage: 'idle', pairId: null, kind: null },
    pairs: [],
    neighbors: (options.initialNeighbors ?? []).slice(),
    portsVersion: Math.max(0, Math.trunc(options.initialPortsVersion ?? 0)),
    loadedPortsVersion: null,
    runningPort: options.initialRunningPort ?? null,
    isLoading: false,
    errorMessage: null,
    inFlightList: null,
    pendingRefreshAfterFlight: false,
    pendingRefreshWaiter: null,
    resolvePendingRefreshWaiter: null,
    strokeEpoch: 0,
    opSeq: 0,
    disposed: false,
  };
  (rt as { store: Store<BorderViewModel> }).store = createStore(buildViewModel(rt, now()));
  return rt;
}

function persistConnectGuideCompletionToServer(rt: BorderRuntime, playerId: string): void {
  const { storage, onCompleteConnectGuide, getIsOnline } = rt.options;
  if (!onCompleteConnectGuide) return;
  if (!getIsOnline()) {
    markPendingConnectGuideSync(storage, playerId);
    return;
  }
  void Promise.resolve()
    .then(() => onCompleteConnectGuide())
    .then((ok) => {
      if (!ok) {
        markPendingConnectGuideSync(storage, playerId);
      } else {
        clearPendingConnectGuideSync(storage, playerId);
      }
    })
    .catch(() => {
      markPendingConnectGuideSync(storage, playerId);
    });
}

function completeFirstConnectGuideInRuntime(rt: BorderRuntime): void {
  const playerId = rt.options.getPlayerId();
  rt.firstConnectGuide = { stage: 'done', pairId: null, kind: null };
  if (playerId) {
    rt.seenGuideCache.set(playerId, true);
    markFirstConnectStubGuideSeen(rt.options.storage, playerId);
    persistConnectGuideCompletionToServer(rt, playerId);
  }
  publishView(rt);
}

function findPortDisplayInSummaries(
  summaries: readonly BorderEdgeSummary[],
  pairId: string,
  kind: BorderPortKind,
): BorderPortDisplayItem | null {
  for (const edge of summaries) {
    const hit = edge.ports.find((p) => p.pairId === pairId && p.kind === kind);
    if (hit) return hit;
  }
  return null;
}

function openPortBubbleForGuideInRuntime(
  rt: BorderRuntime,
  pairId: string,
  kind: BorderPortKind,
  nowMs?: number,
): FirstConnectGuideState {
  if (readHasSeenGuide(rt)) {
    rt.firstConnectGuide = { stage: 'done', pairId: null, kind: null };
    return rt.firstConnectGuide;
  }
  const vm = buildViewModel(rt, nowMs ?? rt.now());
  const port = findPortDisplayInSummaries(vm.edgeSummaries, pairId, kind);
  if (port?.connectButton.visible && port.connectButton.enabled) {
    rt.firstConnectGuide = { stage: 'g2_button', pairId, kind };
    publishView(rt, nowMs);
  }
  return resolveFirstConnectGuideState(rt);
}

function enterConnectPlacementForGuideInRuntime(
  rt: BorderRuntime,
  pairId: string,
  kind: BorderPortKind,
): FirstConnectGuideState {
  if (readHasSeenGuide(rt)) {
    rt.firstConnectGuide = { stage: 'done', pairId: null, kind: null };
    return rt.firstConnectGuide;
  }
  rt.firstConnectGuide = { stage: 'g3_d4b_place', pairId, kind };
  publishView(rt);
  return rt.firstConnectGuide;
}

function syncServerConnectGuideDoneInRuntime(rt: BorderRuntime, done: boolean): void {
  if (!done) return;
  const playerId = rt.options.getPlayerId();
  rt.firstConnectGuide = { stage: 'done', pairId: null, kind: null };
  if (playerId) {
    rt.seenGuideCache.set(playerId, true);
    markFirstConnectStubGuideSeen(rt.options.storage, playerId);
    clearPendingConnectGuideSync(rt.options.storage, playerId);
  }
  publishView(rt);
}

function createBorderGuideAndEventActions(rt: BorderRuntime) {
  return {
    shouldShowFirstConnectStubGuide: () => !readHasSeenGuide(rt),
    markFirstConnectStubGuideSeen() {
      completeFirstConnectGuideInRuntime(rt);
    },
    getFirstConnectGuideState: () => resolveFirstConnectGuideState(rt),
    openPortBubbleForGuide: (pairId: string, kind: BorderPortKind, nowMs?: number) =>
      openPortBubbleForGuideInRuntime(rt, pairId, kind, nowMs),
    enterConnectPlacementForGuide: (pairId: string, kind: BorderPortKind) =>
      enterConnectPlacementForGuideInRuntime(rt, pairId, kind),
    dismissFirstConnectGuide() {
      completeFirstConnectGuideInRuntime(rt);
    },
    syncServerConnectGuideDone(done: boolean) {
      syncServerConnectGuideDoneInRuntime(rt, done);
    },
    subscribeUiEvents(listener: (event: BorderUiEvent) => void) {
      rt.uiListeners.add(listener);
      return () => {
        rt.uiListeners.delete(listener);
      };
    },
    dispose() {
      rt.disposed = true;
      rt.pendingRefreshAfterFlight = false;
      settlePendingRefreshWaiter(rt);
      rt.uiListeners.clear();
      clearEdgeCache(rt);
    },
  };
}

/** 创建城市边界接口状态机、预览规划与当场确认控制器。 */
export function createBorderController(options: BorderControllerOptions): BorderController {
  const rt = initBorderRuntime(options);
  return {
    store: rt.store,
    getViewModel: (nowMs) => buildViewModel(rt, nowMs ?? rt.now()),
    getEdgeSummaries: (nowMs) => buildViewModel(rt, nowMs ?? rt.now()).edgeSummaries,
    getPortDisplay(pairId, kind, nowMs) {
      const summaries = buildViewModel(rt, nowMs ?? rt.now()).edgeSummaries;
      for (const edge of summaries) {
        const hit = edge.ports.find((p) => p.pairId === pairId && p.kind === kind);
        if (hit) return hit;
      }
      return null;
    },
    getMainRoadHighlightTiles: (includeConstructingRoads = false) =>
      selectMainRoadHighlightTiles(options.session.getState(), includeConstructingRoads),
    setNeighbors(neighbors) {
      if (rt.disposed) return;
      rt.neighbors = neighbors.slice();
      publishView(rt);
    },
    async observePortsVersion(nextVersion: number) {
      const safe = Math.max(0, Math.trunc(nextVersion));
      rt.portsVersion = Math.max(rt.portsVersion, safe);
      if (rt.loadedPortsVersion === null || safe > rt.loadedPortsVersion) {
        await runRefreshBorderPorts(rt);
      }
    },
    refreshBorderPorts: () => runRefreshBorderPorts(rt),
    async notifyOnline() {
      if (rt.disposed || !options.getIsOnline()) return;
      rt.errorMessage = null;
      publishView(rt);
      await runRefreshBorderPorts(rt);
    },
    ...createEdgeCheckHelpers(rt),
    ...createStubPlanningHelpers(rt),
    ...createImmediateSubmitters(rt),
    ...createBorderGuideAndEventActions(rt),
  };
}
