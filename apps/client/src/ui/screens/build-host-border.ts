/**
 * 主城建造宿主与边界接口状态机的联动模块：
 * 承接 G2/G5/G6 气泡挂载、首次“去接上”一步引导、D3b/D3c 修线头、D4b/G3/G2d 接线头、
 * D10 拆除边界段与 D8 取消在建线头，以及 `BorderUiEvent` 飘字与镜头飞行。
 */

import type {
  BorderCellRange,
  BorderPortActiveHead,
  BorderPortKind,
  EdgeDirection,
} from '@city-link/protocol';
import {
  type CitySaveData,
  type DemolishPreview,
  type FacilityDemolishPreview,
  getBorderTileCoord,
  getBorderTileIndex,
  SIM_MAP_SIZE,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type {
  BorderConstructionRef,
  BorderController,
  BorderImmediateOpOutcome,
  BorderImmediateSyncPayload,
  BorderUiEvent,
} from '../../game/border-controller';
import {
  type BorderDemolishImpact,
  type BorderDragPreviewResult,
  type ConnectHighwayStubPlan,
  type ConnectRailStubPlan,
  pickDragBorderEdge,
} from '../../game/border-preview';
import { type BorderPortDisplayItem, isIncomingStatus } from '../../game/border-selectors';
import type {
  BorderBuildConstraints,
  BuildConfirmResult,
  ReadonlyBuildStateSnapshot,
} from '../../game/build-controller';
import { mergeCapturedBuildSyncBatches } from '../../game/build-sync-input';
import { getBorderPortTradeInfo } from '../../game/trade-controller';
import { ZOOM_TIERS } from '../../render/map-camera';
import { formatCardMoney } from '../format';
import { createBorderPortBubbleContent } from './border-bubbles';
import { resolveRectCenterTile } from './build-host-anchors';
import type {
  BorderConnectSession,
  BorderPortFlyTarget,
  BorderPreviewSyncResult,
  BuildHostBorderBridge,
} from './build-host-border-types';
import {
  type BuildHostRuntime,
  clearActiveBubble,
  mountAnchoredBubble,
  resolveSimNowMs,
  showToastMessage,
} from './build-host-runtime';
import { resolveConnectionStatus } from './city-hud';
import {
  createModel,
  formatDailyMaintenance,
  formatPriceBubbleModel,
  formatShortfall,
  joinDetails,
  joinMaintenance,
  type PriceBubbleModel,
} from './price-bubble-model';
import type { PreviewAnchor } from './price-bubble-view';

export type {
  BorderConnectSession,
  BorderPortFlyTarget,
  BorderPreviewSyncResult,
  BuildHostBorderBridge,
} from './build-host-border-types';

const FLY_TO_PORT_DURATION_MS = 450;
const EMPTY_PREVIEW_SYNC: BorderPreviewSyncResult = {
  borderPriceOverride: null,
  anchorOverride: null,
};

interface BridgeContext {
  readonly rt: BuildHostRuntime;
  readonly controller: BorderController;
  readonly onRequestResyncUi: () => void;
  readonly onMoneyFloat?: (text: string) => void;
  connectSession: BorderConnectSession | null;
  lastDragPreview: BorderDragPreviewResult | null;
  lastHighwayPlan: ConnectHighwayStubPlan | null;
  lastRailPlan: ConnectRailStubPlan | null;
  firstGuidePendingOnBubble: boolean;
  disposed: boolean;
}

function isBorderOnline(ctx: BridgeContext): boolean {
  return (
    resolveConnectionStatus(ctx.rt.cityState) === 'online' && ctx.controller.store.get().isOnline
  );
}

function resolveHighwayConnectError(errorCode: ConnectHighwayStubPlan['errorCode']): string {
  if (errorCode === 'NOT_TOUCHING_STUB') return '请拖到邻居高速线头旁';
  if (errorCode === 'LEVEL_REQUIRED') return '需 Lv7 解锁高速公路';
  return '此处地形无法放置匝道';
}

function resolveRailConnectError(errorCode: ConnectRailStubPlan['errorCode']): string {
  if (errorCode === 'LEVEL_REQUIRED') return '需 Lv3 解锁铁路';
  if (errorCode === 'NOT_TOUCHING_STUB') return '请垂直连接到邻居铁路线头';
  return '请点选线头旁发亮格子放置货运站';
}

function buildConnectHighwayPrimary(plan: ConnectHighwayStubPlan, roadCost: number): string {
  const rampCost = Math.max(0, plan.buildCost - roadCost);
  if (plan.head === 'ramp' && rampCost > 0) {
    return `${formatCardMoney(roadCost)} + 匝道 ${formatCardMoney(rampCost)}`;
  }
  return formatCardMoney(plan.totalCost);
}

type ConnectStubPlanBase = Pick<
  ConnectHighwayStubPlan,
  | 'ok'
  | 'canConfirm'
  | 'canAfford'
  | 'shortfall'
  | 'forestCost'
  | 'expropriatedBuildingIds'
  | 'expropriatedPopulation'
  | 'showDisconnectedWarning'
>;

function buildConnectStubPriceModel(params: {
  readonly plan: ConnectStubPlanBase;
  readonly isOnline: boolean;
  readonly failedPrimaryLine: string;
  readonly failedErrorText: string;
  readonly primaryLine: string;
  readonly extraDetails?: readonly string[];
}): PriceBubbleModel {
  const { plan, isOnline } = params;
  if (!plan.ok) {
    return createModel({
      primaryLine: params.failedPrimaryLine,
      errorText: params.failedErrorText,
      canConfirm: false,
    });
  }
  const details: string[] = [...(params.extraDetails ?? [])];
  if (plan.forestCost > 0) details.push(`清森林 ${formatCardMoney(plan.forestCost)}`);
  if (plan.showDisconnectedWarning) details.push('未连主路网（期限照常走）');
  return createModel({
    primaryLine: params.primaryLine,
    detailLine: joinDetails(details),
    expropriatedCount: plan.expropriatedBuildingIds.length,
    expropriatedPopulation: plan.expropriatedPopulation,
    shortfallText: formatShortfall(plan),
    errorText: isOnline ? null : '需联网才能接通边界线头',
    canConfirm: plan.canConfirm && isOnline,
    showVideoTopUp: !plan.canAfford,
  });
}

function buildConnectHighwayPriceModel(
  plan: ConnectHighwayStubPlan,
  isOnline: boolean,
  roadCost: number,
): PriceBubbleModel {
  return buildConnectStubPriceModel({
    plan,
    isOnline,
    failedPrimaryLine: plan.head === 'ramp' ? '接邻居高速（自动匝道）' : '高速延伸接入',
    failedErrorText: resolveHighwayConnectError(plan.errorCode),
    primaryLine: buildConnectHighwayPrimary(plan, roadCost),
    extraDetails:
      plan.dailyMaintenance > 0 ? [formatDailyMaintenance(plan.dailyMaintenance)] : undefined,
  });
}

function buildConnectRailPriceModel(
  plan: ConnectRailStubPlan,
  isOnline: boolean,
): PriceBubbleModel {
  return buildConnectStubPriceModel({
    plan,
    isOnline,
    failedPrimaryLine: plan.head === 'freight_station' ? '接铁路线头 · 货运站' : '铁路延伸接入',
    failedErrorText: resolveRailConnectError(plan.errorCode),
    primaryLine: joinMaintenance(formatCardMoney(plan.totalCost), plan.dailyMaintenance),
  });
}

function resolveDragBorderError(dragPreview: BorderDragPreviewResult): string | null {
  if (!dragPreview.isOnline) return '需联网才能修到边界';
  if (dragPreview.showDisconnectedLinkIcon) return '线路未连到本城主路网';
  return dragPreview.canConfirmBorderBuild ? null : '当前边界位置不可修出线头';
}

function buildDragBorderPriceOverride(
  snapshot: ReadonlyBuildStateSnapshot,
  dragPreview: BorderDragPreviewResult,
): PriceBubbleModel | null {
  if (!dragPreview.touchedBorderEntry) return null;
  const base = formatPriceBubbleModel(snapshot);
  if (!base) return null;
  const railEdgeOnlyError =
    snapshot.railPreview?.errorCodes.length === 1 &&
    snapshot.railPreview.errorCodes[0] === 'RAIL_AT_MAP_EDGE';
  const baseCanConfirm = railEdgeOnlyError ? snapshot.railPreview.canAfford : base.canConfirm;
  const borderError = resolveDragBorderError(dragPreview);
  return {
    ...base,
    errorText: borderError ?? (railEdgeOnlyError ? null : base.errorText),
    canConfirm: baseCanConfirm && dragPreview.canConfirmBorderBuild,
  };
}

function extractDemolishExcludedIds(
  preview: DemolishPreview,
  facilityPreview?: FacilityDemolishPreview | null,
) {
  return {
    excludedRoadIds: preview.roadSegmentIds,
    excludedRailIds: Array.from(new Set((preview.railSections ?? []).map((sec) => sec.railId))),
    excludedObjectIds:
      facilityPreview?.valid && facilityPreview.facility
        ? [facilityPreview.facility.id]
        : preview.facilityIds,
  };
}

function clearMapBorderPreviewOverlays(rt: BuildHostRuntime): void {
  rt.mapView?.setBorderDragOverlay(null);
  rt.mapView?.setBorderConnectHighlight(null);
  if (rt.activeBubble?.kind !== 'border_port') {
    rt.mapView?.setMainRoadHighlightTiles([]);
  }
}

function resolveConnectRailAnchor(
  rt: BuildHostRuntime,
  plan: ConnectRailStubPlan,
  fallbackTile: number,
): PreviewAnchor | null {
  if (!rt.mapView) return null;
  if (plan.stationRect) {
    const center = resolveRectCenterTile(plan.stationRect);
    return rt.mapView.tileToScreen(center.x, center.y, false);
  }
  return rt.mapView.tileToScreen(
    tileXOf(fallbackTile, SIM_MAP_SIZE),
    tileYOf(fallbackTile, SIM_MAP_SIZE),
    false,
  );
}

function resolveConnectHighwayInput(snapshot: ReadonlyBuildStateSnapshot): {
  readonly grade: 'highway' | 'two_lane';
  readonly roadTiles: readonly number[];
  readonly roadCost: number;
} | null {
  const isHighway = snapshot.activeTool === 'highway';
  const isTwoLane = snapshot.activeTool === 'two_lane';
  const roadTiles = snapshot.roadPreview?.pathTiles ?? [];
  if ((!isHighway && !isTwoLane) || roadTiles.length === 0) return null;
  return {
    grade: isHighway ? 'highway' : 'two_lane',
    roadTiles,
    roadCost: snapshot.roadPreview?.totalCost ?? 0,
  };
}

function buildAllowedBorderTilesFromRanges(
  edge: EdgeDirection,
  ranges: readonly BorderCellRange[],
): Set<number> {
  const tiles = new Set<number>();
  for (const range of ranges) {
    for (let cell = range.start; cell <= range.end; cell += 1) {
      tiles.add(getBorderTileIndex(edge, cell));
    }
  }
  return tiles;
}

function resolveRailDragConstraints(
  ctx: BridgeContext,
  edge: EdgeDirection,
): BorderBuildConstraints | null {
  const cached = ctx.controller.getCachedEdgeCheck(edge, 'rail');
  if (cached?.status !== 'ready' || !cached.result?.allowed) return null;
  const tiles = buildAllowedBorderTilesFromRanges(edge, cached.result.allowedCellRanges);
  return tiles.size > 0 ? { allowedBorderRailTiles: tiles } : null;
}

function buildConnectRailConstraints(
  session: BorderConnectSession,
  stationRect?: ConnectRailStubPlan['stationRect'],
): BorderBuildConstraints {
  const borderTile = getBorderTileIndex(session.edge, session.cell);
  const borderTiles = new Set<number>([borderTile]);
  return {
    allowedBorderRailTiles: borderTiles,
    allowedBorderStationTiles: borderTiles,
    ...(stationRect
      ? {
          stationPlacementOverride: {
            anchorX: stationRect.anchorX,
            anchorY: stationRect.anchorY,
            orientation: stationRect.width >= stationRect.depth ? 'horizontal' : 'vertical',
          },
        }
      : {}),
  };
}

function syncConnectHighwayPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
  session: BorderConnectSession,
): BorderPreviewSyncResult {
  ctx.lastRailPlan = null;
  const input = resolveConnectHighwayInput(snapshot);
  if (!input) {
    ctx.lastHighwayPlan = null;
    ctx.rt.buildController.setBorderConstraints(null);
    ctx.rt.mapView?.setBorderConnectHighlight(null);
    return EMPTY_PREVIEW_SYNC;
  }
  const plan = ctx.controller.planConnectHighway({
    pairId: session.pairId,
    roadPlanTiles: input.roadTiles,
    grade: input.grade,
    elevated: snapshot.highwayElevated,
    roadBuildCost: input.roadCost,
  });
  ctx.lastHighwayPlan = plan;
  if (!plan) {
    ctx.rt.buildController.setBorderConstraints(null);
    return EMPTY_PREVIEW_SYNC;
  }
  const borderTile = getBorderTileIndex(session.edge, session.cell);
  ctx.rt.buildController.setBorderConstraints(
    plan.ok && plan.head === 'ramp' && plan.rampRect
      ? { stubRampOverride: { borderTile, rect: plan.rampRect } }
      : null,
  );
  ctx.rt.mapView?.setBorderConnectHighlight({
    stubRampRect: plan.rampRect,
    disconnectedTileIndex: plan.showDisconnectedWarning ? borderTile : null,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(plan.mainRoadHighlightTiles);
  return {
    borderPriceOverride: buildConnectHighwayPriceModel(plan, isBorderOnline(ctx), input.roadCost),
    anchorOverride: null,
  };
}

function applyRailConnectVisuals(
  ctx: BridgeContext,
  plan: ConnectRailStubPlan | null,
  borderTile: number,
  railStubHighlightTiles?: readonly number[],
): void {
  const disconnectedTileIndex = plan?.showDisconnectedWarning ? borderTile : null;
  ctx.rt.mapView?.setBorderConnectHighlight({
    ...(railStubHighlightTiles ? { railStubHighlightTiles } : {}),
    stubStationRect: plan?.stationRect ?? null,
    disconnectedTileIndex,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(plan?.mainRoadHighlightTiles ?? []);
}

function syncConnectRailStationPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
  session: BorderConnectSession,
  borderTile: number,
): BorderPreviewSyncResult {
  const highlights = ctx.controller.getConnectRailHighlights(session.edge, session.cell);
  const anchor = snapshot.facilityPlaceAnchor;
  if (!anchor) {
    ctx.lastRailPlan = null;
    ctx.rt.buildController.setBorderConstraints(buildConnectRailConstraints(session));
    applyRailConnectVisuals(ctx, null, borderTile, highlights.highlightTiles);
    return EMPTY_PREVIEW_SYNC;
  }
  const plan = ctx.controller.planConnectRail({
    pairId: session.pairId,
    mode: 'freight_station',
    anchorX: anchor.x,
    anchorY: anchor.y,
  });
  ctx.lastRailPlan = plan;
  ctx.rt.buildController.setBorderConstraints(
    buildConnectRailConstraints(session, plan?.ok ? plan.stationRect : null),
  );
  applyRailConnectVisuals(ctx, plan, borderTile, highlights.highlightTiles);
  return {
    borderPriceOverride: plan ? buildConnectRailPriceModel(plan, isBorderOnline(ctx)) : null,
    anchorOverride: plan ? resolveConnectRailAnchor(ctx.rt, plan, borderTile) : null,
  };
}

function syncConnectRailPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
  session: BorderConnectSession,
): BorderPreviewSyncResult {
  ctx.lastHighwayPlan = null;
  const borderTile = getBorderTileIndex(session.edge, session.cell);
  if (snapshot.activeTool === 'rail_freight_station') {
    return syncConnectRailStationPreview(ctx, snapshot, session, borderTile);
  }
  ctx.rt.buildController.setBorderConstraints(buildConnectRailConstraints(session));
  const railTiles = snapshot.railPreview?.pathTiles ?? [];
  if (snapshot.activeTool !== 'rail_track' || railTiles.length === 0) {
    ctx.lastRailPlan = null;
    ctx.rt.mapView?.setBorderConnectHighlight(null);
    return EMPTY_PREVIEW_SYNC;
  }
  const plan = ctx.controller.planConnectRail({
    pairId: session.pairId,
    mode: 'rail',
    railPlanTiles: railTiles,
    railBuildCost: snapshot.railPreview?.totalCost ?? 0,
  });
  ctx.lastRailPlan = plan;
  applyRailConnectVisuals(ctx, plan, borderTile);
  return {
    borderPriceOverride: plan ? buildConnectRailPriceModel(plan, isBorderOnline(ctx)) : null,
    anchorOverride: null,
  };
}

function extractDragBorderInput(
  snapshot: ReadonlyBuildStateSnapshot,
): { readonly kind: BorderPortKind; readonly plannedTiles: readonly number[] } | null {
  if (snapshot.activeTool === 'highway') {
    return { kind: 'highway', plannedTiles: snapshot.roadPreview?.pathTiles ?? [] };
  }
  if (snapshot.activeTool === 'rail_track') {
    return { kind: 'rail', plannedTiles: snapshot.railPreview?.pathTiles ?? [] };
  }
  return null;
}

function requestEdgeCheckIfNeeded(
  ctx: BridgeContext,
  edge: EdgeDirection,
  kind: BorderPortKind,
  online: boolean,
): void {
  const cached = ctx.controller.getCachedEdgeCheck(edge, kind);
  if (cached || !online) return;
  void ctx.controller.checkEdgeForStroke(edge, kind).then((resolved) => {
    if (ctx.disposed || ctx.controller.getCachedEdgeCheck(edge, kind) !== resolved) return;
    if (kind === 'rail') {
      ctx.rt.buildController.setBorderConstraints(resolveRailDragConstraints(ctx, edge));
    }
    ctx.onRequestResyncUi();
  });
}

function applyDragOverlayToMap(
  ctx: BridgeContext,
  params: {
    readonly edge: EdgeDirection;
    readonly dragPreview: BorderDragPreviewResult;
    readonly tipTileIndex: number | null;
  },
): void {
  const edgeSummary = ctx.controller.store
    .get()
    .edgeSummaries.find((item) => item.edge === params.edge);
  ctx.rt.mapView?.setBorderDragOverlay({
    preview: params.dragPreview,
    tipTileIndex: params.tipTileIndex,
    neighborProtectionDaysLeft: edgeSummary?.protectionDaysLeft,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(params.dragPreview.mainRoadHighlightTiles);
}

function clearNormalDragBorderPreview(
  ctx: BridgeContext,
  isRail: boolean,
): BorderPreviewSyncResult {
  ctx.lastDragPreview = null;
  if (isRail) ctx.rt.buildController.setBorderConstraints(null);
  ctx.rt.mapView?.setBorderDragOverlay(null);
  return EMPTY_PREVIEW_SYNC;
}

function syncNormalDragBorderPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
): BorderPreviewSyncResult {
  const input = extractDragBorderInput(snapshot);
  if (!input) return clearNormalDragBorderPreview(ctx, false);
  const edge = pickDragBorderEdge(input.plannedTiles);
  if (!edge) {
    ctx.rt.mapView?.setMainRoadHighlightTiles([]);
    return clearNormalDragBorderPreview(ctx, input.kind === 'rail');
  }
  requestEdgeCheckIfNeeded(ctx, edge, input.kind, isBorderOnline(ctx));
  if (input.kind === 'rail') {
    ctx.rt.buildController.setBorderConstraints(resolveRailDragConstraints(ctx, edge));
  }
  const dragPreview = ctx.controller.evaluateDragPreview({
    edge,
    kind: input.kind,
    plannedTiles: input.plannedTiles,
    elevated: input.kind === 'highway' && snapshot.highwayElevated,
  });
  ctx.lastDragPreview = dragPreview;
  applyDragOverlayToMap(ctx, {
    edge,
    dragPreview,
    tipTileIndex: input.plannedTiles.at(-1) ?? null,
  });
  return {
    borderPriceOverride: buildDragBorderPriceOverride(snapshot, dragPreview),
    anchorOverride: null,
  };
}

function resolvePortRefByLocation(
  controller: BorderController,
  params: {
    readonly pairId?: string;
    readonly kind?: BorderPortKind;
    readonly edge?: EdgeDirection;
    readonly cell?: number;
  },
  nowMs: number,
): BorderPortDisplayItem | null {
  if (params.pairId && params.kind) {
    const direct = controller.getPortDisplay(params.pairId, params.kind, nowMs);
    if (direct) return direct;
  }
  for (const edgeSummary of controller.getEdgeSummaries(nowMs)) {
    if (params.edge && edgeSummary.edge !== params.edge) continue;
    const hit = edgeSummary.ports.find(
      (port) =>
        (!params.kind || port.kind === params.kind) &&
        (params.cell === undefined || port.cell === params.cell),
    );
    if (hit) return hit;
  }
  return null;
}

function syncSummaries(ctx: BridgeContext): void {
  if (ctx.disposed || !ctx.rt.mapView) return;
  ctx.rt.mapView.setBorderSummaries(ctx.controller.getEdgeSummaries(resolveSimNowMs(ctx.rt)));
}

function enterConnectModeAction(ctx: BridgeContext, port: BorderPortDisplayItem): void {
  clearActiveBubble(ctx.rt);
  ctx.controller.clearStrokeEdgeCheckCache();
  ctx.connectSession = {
    port,
    pairId: port.pairId,
    edge: port.edge,
    kind: port.kind,
    cell: port.cell,
  };
  const tool = port.connectButton.recommendedTool;
  const res = ctx.rt.buildController.selectTool(tool);
  if (!res.ok) {
    ctx.connectSession = null;
    showToastMessage(ctx.rt, `需 Lv${String(res.requiredLevel)} 解锁该工具`);
    return;
  }
  if (port.kind === 'rail') {
    ctx.rt.buildController.setBorderConstraints(buildConnectRailConstraints(ctx.connectSession));
  }
  if (tool === 'rail_freight_station') {
    const highlights = ctx.controller.getConnectRailHighlights(port.edge, port.cell);
    ctx.rt.mapView?.setBorderConnectHighlight({
      railStubHighlightTiles: highlights.highlightTiles,
    });
  }
  ctx.onRequestResyncUi();
}

function openPortBubbleAction(
  ctx: BridgeContext,
  port: BorderPortDisplayItem,
  options?: { readonly showFirstConnectGuide?: boolean },
): void {
  const showGuide =
    options?.showFirstConnectGuide ??
    (ctx.controller.shouldShowFirstConnectStubGuide() &&
      port.connectButton.visible &&
      port.connectButton.enabled);
  ctx.firstGuidePendingOnBubble = showGuide;

  const tradeInfo =
    port.displayStatus === 'connected'
      ? getBorderPortTradeInfo(ctx.rt.simSession.getState(), port.pairId, port.kind)
      : undefined;

  const built = createBorderPortBubbleContent(
    port,
    {
      onPressConnect: (target) => {
        enterConnectModeAction(ctx, target);
      },
      onDismissFirstConnectGuide: () => {
        ctx.firstGuidePendingOnBubble = false;
        ctx.controller.markFirstConnectStubGuideSeen();
      },
    },
    { nowMs: resolveSimNowMs(ctx.rt), showFirstConnectGuide: showGuide, tradeInfo },
  );
  mountAnchoredBubble(ctx.rt, {
    kind: 'border_port',
    tile: getBorderTileCoord(port.edge, port.cell),
    built,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(
    isIncomingStatus(port.displayStatus)
      ? ctx.controller.getMainRoadHighlightTiles().mainComponentTiles
      : [],
  );
}

function flyToPortAction(ctx: BridgeContext, target: BorderPortFlyTarget): void {
  const port = resolvePortRefByLocation(ctx.controller, target, resolveSimNowMs(ctx.rt));
  const coord = port
    ? getBorderTileCoord(port.edge, port.cell)
    : target.edge && target.cell !== undefined
      ? getBorderTileCoord(target.edge, target.cell)
      : target.targetX !== undefined && target.targetY !== undefined
        ? { x: target.targetX, y: target.targetY }
        : null;
  if (coord) {
    ctx.rt.mapView?.flyToTile(coord.x, coord.y, ZOOM_TIERS.street, FLY_TO_PORT_DURATION_MS);
  }
  if (port) openPortBubbleAction(ctx, port);
}

function rollbackBorderMutation(ctx: BridgeContext, rollbackSave: CitySaveData): void {
  ctx.rt.simSession.loadSave(rollbackSave);
  ctx.rt.buildController.clearActiveUndo();
  ctx.onRequestResyncUi();
}

function handleImmediateMutationOutcome(
  ctx: BridgeContext,
  outcome: BorderImmediateOpOutcome,
  rollbackSave: CitySaveData,
  onAccepted?: () => void,
): void {
  if (ctx.disposed) return;
  if (!outcome.ok && outcome.status === 'rejected') {
    rollbackBorderMutation(ctx, rollbackSave);
  }
  if (outcome.ok) {
    onAccepted?.();
  } else if (outcome.message) {
    showToastMessage(ctx.rt, outcome.message);
  }
  syncSummaries(ctx);
}

function findRampConstructionId(
  ctx: BridgeContext,
  localRes: Extract<BuildConfirmResult, { ok: true }>,
): number | undefined {
  const state = ctx.rt.simSession.getState();
  const rampFacilityIds = new Set(
    localRes.createdFacilityIds.filter((id) => state.facilities.get(id)?.subtype === 'ramp'),
  );
  if (rampFacilityIds.size === 0) return localRes.createdConstructionIds[0];
  for (const constructionId of localRes.createdConstructionIds) {
    const site = state.constructions.get(constructionId);
    if (site && rampFacilityIds.has(site.objectId)) return constructionId;
  }
  return localRes.createdConstructionIds[0];
}

function resolveConstructionFinishAt(
  ctx: BridgeContext,
  constructionId: number | undefined,
  fallbackFinishAt: number,
): number {
  if (constructionId === undefined) return fallbackFinishAt;
  return (
    ctx.rt.simSession.getState().constructions.get(constructionId)?.finishAt ?? fallbackFinishAt
  );
}

function resolveCapturedSchemeCost(
  payload: BorderImmediateSyncPayload,
  fallbackCost: number,
): number {
  if (payload.expenseReported !== undefined) return Math.max(0, payload.expenseReported);
  if (payload.moneyDelta !== undefined && payload.moneyDelta < 0) return -payload.moneyDelta;
  return Math.max(0, fallbackCost);
}

function submitConnectOutcome(
  ctx: BridgeContext,
  session: BorderConnectSession,
  head: BorderPortActiveHead,
  meta: {
    readonly constructionId?: number;
    readonly totalCost: number;
    readonly durationSec: number;
    readonly finishAt: number;
    readonly payload: BorderImmediateSyncPayload;
    readonly rollbackSave: CitySaveData;
  },
): void {
  void ctx.controller
    .submitConnectBorder({
      ...meta.payload,
      pairId: session.pairId,
      kind: session.kind,
      head,
      cell: session.cell,
      ...(meta.constructionId !== undefined ? { constructionId: meta.constructionId } : {}),
      schemeCost: meta.totalCost,
      schemeFinishAt: meta.finishAt,
    })
    .then((outcome) => {
      handleImmediateMutationOutcome(ctx, outcome, meta.rollbackSave, () => {
        if (meta.durationSec === 0) {
          ctx.rt.mapView?.triggerBorderConnectedFlash(session.pairId, session.kind);
        }
      });
    });
}

function resetConnectSessionState(ctx: BridgeContext): void {
  ctx.connectSession = null;
  ctx.lastHighwayPlan = null;
  ctx.lastRailPlan = null;
  ctx.rt.buildController.setBorderConstraints(null);
  clearMapBorderPreviewOverlays(ctx.rt);
}

function applyConnectConstraintsBeforeCommit(
  ctx: BridgeContext,
  session: BorderConnectSession,
  plan: ConnectHighwayStubPlan | ConnectRailStubPlan,
): void {
  const borderTile = getBorderTileIndex(session.edge, session.cell);
  if (session.kind === 'highway') {
    const hwPlan = plan as ConnectHighwayStubPlan;
    ctx.rt.buildController.setBorderConstraints(
      hwPlan.head === 'ramp' && hwPlan.rampRect
        ? { stubRampOverride: { borderTile, rect: hwPlan.rampRect } }
        : null,
    );
    return;
  }
  const railPlan = plan as ConnectRailStubPlan;
  ctx.rt.buildController.setBorderConstraints(
    buildConnectRailConstraints(
      session,
      railPlan.head === 'freight_station' ? railPlan.stationRect : null,
    ),
  );
}

function validateConnectConfirmReady(
  ctx: BridgeContext,
  session: BorderConnectSession,
): ConnectHighwayStubPlan | ConnectRailStubPlan | null {
  if (!isBorderOnline(ctx)) {
    showToastMessage(ctx.rt, '需联网才能接通边界线头');
    return null;
  }
  const plan = session.kind === 'highway' ? ctx.lastHighwayPlan : ctx.lastRailPlan;
  if (!plan?.ok || !plan.canConfirm) {
    showToastMessage(
      ctx.rt,
      plan?.canAfford === false ? '资金不足，可看视频补钱' : '当前位置无法接通',
    );
    return null;
  }
  return plan;
}

function confirmConnectSessionAction(ctx: BridgeContext, nowMs: number): boolean {
  const session = ctx.connectSession;
  if (!session) return false;
  const plan = validateConnectConfirmReady(ctx, session);
  if (!plan) return true;
  applyConnectConstraintsBeforeCommit(ctx, session, plan);
  const rollbackSave = ctx.rt.simSession.exportSave();
  const { result: localRes, batches } = ctx.rt.buildController.captureLocalSync(() =>
    ctx.rt.buildController.confirmPreview(nowMs),
  );
  if (!localRes.ok) {
    showToastMessage(
      ctx.rt,
      localRes.errorCode === 'INSUFFICIENT_FUNDS' ? '资金不足，可看视频补钱' : '当前位置无法接通',
    );
    return true;
  }
  const payload = mergeCapturedBuildSyncBatches(batches);
  const createdId =
    plan.head === 'ramp'
      ? findRampConstructionId(ctx, localRes)
      : localRes.createdConstructionIds[0];
  const finishAt = resolveConstructionFinishAt(ctx, createdId, nowMs + plan.durationSec * 1_000);
  const totalCost = resolveCapturedSchemeCost(payload, plan.totalCost);
  ctx.rt.buildController.clearActiveUndo();
  resetConnectSessionState(ctx);
  ctx.rt.buildController.exitBuildMode();
  submitConnectOutcome(ctx, session, plan.head, {
    constructionId: createdId,
    totalCost,
    durationSec: plan.durationSec,
    finishAt,
    payload,
    rollbackSave,
  });
  return true;
}

function submitDragBorderToServer(
  ctx: BridgeContext,
  drag: BorderDragPreviewResult,
  meta: {
    readonly pairId: string;
    readonly cell: number;
    readonly createdId?: number;
    readonly totalCost: number;
    readonly finishAt: number;
    readonly payload: BorderImmediateSyncPayload;
    readonly rollbackSave: CitySaveData;
  },
): void {
  void ctx.controller
    .submitBuildBorder({
      ...meta.payload,
      pairId: meta.pairId,
      kind: drag.kind,
      cell: meta.cell,
      head: drag.kind,
      ...(meta.createdId !== undefined ? { constructionId: meta.createdId } : {}),
      schemeCost: meta.totalCost,
      schemeFinishAt: meta.finishAt,
    })
    .then((outcome) => {
      handleImmediateMutationOutcome(ctx, outcome, meta.rollbackSave);
    });
}

function clearDragPreviewAfterCommit(ctx: BridgeContext): void {
  ctx.controller.clearStrokeEdgeCheckCache();
  ctx.lastDragPreview = null;
  ctx.rt.buildController.setBorderConstraints(null);
  ctx.rt.mapView?.setBorderDragOverlay(null);
  ctx.rt.mapView?.setMainRoadHighlightTiles([]);
}

function resolveDragBuildTotalCost(snapshot: ReadonlyBuildStateSnapshot): number {
  return snapshot.roadPreview?.totalCost ?? snapshot.railPreview?.totalCost ?? 0;
}

function applyDragRailConstraintsBeforeCommit(
  ctx: BridgeContext,
  drag: BorderDragPreviewResult,
): void {
  if (drag.kind !== 'rail') return;
  const allowedTiles = buildAllowedBorderTilesFromRanges(drag.edge, drag.allowedCellRanges);
  if (allowedTiles.size > 0) {
    ctx.rt.buildController.setBorderConstraints({ allowedBorderRailTiles: allowedTiles });
  }
}

function confirmDragBuildAction(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
  nowMs: number,
): boolean {
  const drag = ctx.lastDragPreview;
  const entry = drag?.touchedBorderEntry;
  if (!drag || !entry) return false;
  if (!drag.canConfirmBorderBuild || !drag.pairId) {
    showToastMessage(ctx.rt, drag.isOnline ? '当前边界位置不可修出线头' : '需联网才能修到边界');
    return true;
  }
  applyDragRailConstraintsBeforeCommit(ctx, drag);
  const rollbackSave = ctx.rt.simSession.exportSave();
  const { result: localRes, batches } = ctx.rt.buildController.captureLocalSync(() =>
    ctx.rt.buildController.confirmPreview(nowMs),
  );
  if (!localRes.ok) {
    showToastMessage(
      ctx.rt,
      localRes.errorCode === 'INSUFFICIENT_FUNDS'
        ? '资金不足，可拖动把手缩短路线'
        : '当前边界位置不可修出线头',
    );
    return true;
  }
  const payload = mergeCapturedBuildSyncBatches(batches);
  const createdId = localRes.createdConstructionIds[0];
  const finishAt = resolveConstructionFinishAt(ctx, createdId, nowMs);
  const totalCost = resolveCapturedSchemeCost(payload, resolveDragBuildTotalCost(snapshot));
  ctx.rt.buildController.clearActiveUndo();
  clearDragPreviewAfterCommit(ctx);
  submitDragBorderToServer(ctx, drag, {
    pairId: drag.pairId,
    cell: entry.cell,
    createdId,
    totalCost,
    finishAt,
    payload,
    rollbackSave,
  });
  return true;
}

function handleBorderUiEventAction(ctx: BridgeContext, event: BorderUiEvent): void {
  if (ctx.disposed) return;
  if (event.kind === 'money_float') {
    ctx.onMoneyFloat?.(event.text);
    showToastMessage(ctx.rt, `边界工程已退款 ${event.text}`);
    return;
  }
  if (event.kind === 'fly_to_port_and_open_g2') {
    resetConnectSessionState(ctx);
    ctx.rt.buildController.discardPreview();
    flyToPortAction(ctx, {
      pairId: event.pairId,
      kind: event.portKind,
      edge: event.edge,
      cell: event.cell,
    });
    return;
  }
  showToastMessage(ctx.rt, event.message);
}

function confirmDemolishWithBorderAction(
  ctx: BridgeContext,
  impact: BorderDemolishImpact | null,
  nowMs: number,
): boolean {
  if (!impact?.affectsBorderPort) return false;
  if (impact.blockedByOffline || !isBorderOnline(ctx)) {
    showToastMessage(ctx.rt, '需联网才能拆除边界接口');
    return true;
  }
  const rollbackSave = ctx.rt.simSession.exportSave();
  const { result: localRes, batches } = ctx.rt.buildController.captureLocalSync(() =>
    ctx.rt.buildController.confirmDemolish(nowMs),
  );
  if (!localRes.ok) return true;
  clearActiveBubble(ctx.rt);
  ctx.rt.buildController.clearActiveUndo();
  const payload = mergeCapturedBuildSyncBatches(batches);
  void ctx.controller
    .submitDemolishBorders({
      ...payload,
      ports: impact.affectedPorts.map((affected) => ({
        pairId: affected.pairId,
        kind: affected.kind,
      })),
    })
    .then((outcome) => {
      handleImmediateMutationOutcome(ctx, outcome, rollbackSave);
    });
  return true;
}

function cancelBorderConstructionAction(
  ctx: BridgeContext,
  constructionId: number,
  portRef: BorderConstructionRef,
  nowMs: number,
): boolean {
  if (!isBorderOnline(ctx)) {
    showToastMessage(ctx.rt, '需联网才能取消边界线头');
    return true;
  }
  const rollbackSave = ctx.rt.simSession.exportSave();
  const { result: localRes, batches } = ctx.rt.buildController.captureLocalSync(() =>
    ctx.rt.buildController.cancelConstructionSite(constructionId, nowMs),
  );
  if (!localRes.ok) return true;
  clearActiveBubble(ctx.rt);
  const payload = mergeCapturedBuildSyncBatches(batches);
  const pending =
    portRef.action === 'cancel_connect'
      ? ctx.controller.submitCancelConnect({ ...payload, constructionId })
      : ctx.controller.submitCancelStub({
          ...payload,
          pairId: portRef.pairId,
          kind: portRef.kind,
          constructionId,
        });
  void pending.then((outcome) => {
    handleImmediateMutationOutcome(ctx, outcome, rollbackSave);
  });
  return true;
}

function createDemolishAndCancelMethods(ctx: BridgeContext) {
  return {
    evaluateDemolishImpact(
      preview: DemolishPreview,
      facilityPreview?: FacilityDemolishPreview | null,
    ): BorderDemolishImpact | null {
      const ids = extractDemolishExcludedIds(preview, facilityPreview);
      const hasAny =
        ids.excludedRoadIds.length > 0 ||
        ids.excludedRailIds.length > 0 ||
        ids.excludedObjectIds.length > 0;
      return hasAny ? ctx.controller.previewDemolishImpact(ids) : null;
    },
    confirmDemolishWithBorder: (impact: BorderDemolishImpact | null, nowMs: number) =>
      confirmDemolishWithBorderAction(ctx, impact, nowMs),
    findBorderPortForConstruction: (id: number) => ctx.controller.findBorderPortForConstruction(id),
    cancelBorderConstruction: (
      constructionId: number,
      portRef: BorderConstructionRef,
      nowMs: number,
    ) => cancelBorderConstructionAction(ctx, constructionId, portRef, nowMs),
  };
}

function handleBackFromBuildAction(ctx: BridgeContext): boolean {
  ctx.controller.clearStrokeEdgeCheckCache();
  ctx.lastDragPreview = null;
  ctx.rt.mapView?.setBorderDragOverlay(null);
  if (!ctx.connectSession) {
    ctx.rt.buildController.setBorderConstraints(null);
    return false;
  }
  const returnPort =
    ctx.controller.getPortDisplay(
      ctx.connectSession.pairId,
      ctx.connectSession.kind,
      resolveSimNowMs(ctx.rt),
    ) ?? ctx.connectSession.port;
  resetConnectSessionState(ctx);
  ctx.rt.buildController.exitBuildMode();
  openPortBubbleAction(ctx, returnPort);
  return true;
}

function createPreviewAndSessionMethods(ctx: BridgeContext) {
  return {
    handleBackFromBuild: () => handleBackFromBuildAction(ctx),
    handleLeaveOrSwitchTool() {
      ctx.controller.clearStrokeEdgeCheckCache();
      ctx.lastDragPreview = null;
      ctx.rt.mapView?.setBorderDragOverlay(null);
      if (!ctx.connectSession) {
        ctx.rt.buildController.setBorderConstraints(null);
        ctx.rt.mapView?.setMainRoadHighlightTiles([]);
      }
    },
    handleBeginNewStroke() {
      ctx.controller.clearStrokeEdgeCheckCache();
      ctx.lastDragPreview = null;
    },
    handleDiscardOrCancelStroke() {
      ctx.lastDragPreview = null;
      ctx.lastHighwayPlan = null;
      ctx.lastRailPlan = null;
      ctx.controller.clearStrokeEdgeCheckCache();
      ctx.rt.mapView?.setBorderDragOverlay(null);
      if (!ctx.connectSession) {
        ctx.rt.buildController.setBorderConstraints(null);
        ctx.rt.mapView?.setBorderConnectHighlight(null);
        ctx.rt.mapView?.setMainRoadHighlightTiles([]);
      }
    },
    syncBuildPreview(snapshot: ReadonlyBuildStateSnapshot): BorderPreviewSyncResult {
      if (snapshot.mode !== 'build') {
        if (ctx.connectSession && snapshot.mode === 'idle') ctx.connectSession = null;
        ctx.lastDragPreview = null;
        clearMapBorderPreviewOverlays(ctx.rt);
        return EMPTY_PREVIEW_SYNC;
      }
      if (ctx.connectSession) {
        return ctx.connectSession.kind === 'highway'
          ? syncConnectHighwayPreview(ctx, snapshot, ctx.connectSession)
          : syncConnectRailPreview(ctx, snapshot, ctx.connectSession);
      }
      return syncNormalDragBorderPreview(ctx, snapshot);
    },
    confirmBorderPreview(snapshot: ReadonlyBuildStateSnapshot, nowMs: number): boolean {
      if (ctx.connectSession) return confirmConnectSessionAction(ctx, nowMs);
      return confirmDragBuildAction(ctx, snapshot, nowMs);
    },
  };
}

function createBubbleAndNavMethods(ctx: BridgeContext) {
  return {
    syncBorderSummaries: () => {
      syncSummaries(ctx);
    },
    openBorderPortBubble: (
      port: BorderPortDisplayItem,
      options?: { readonly showFirstConnectGuide?: boolean },
    ) => {
      openPortBubbleAction(ctx, port, options);
    },
    openBorderPortById(pairId: string, kind: BorderPortKind) {
      const port = ctx.controller.getPortDisplay(pairId, kind, resolveSimNowMs(ctx.rt));
      if (!port) return false;
      openPortBubbleAction(ctx, port);
      return true;
    },
    flyToPortAndOpenG2: (target: BorderPortFlyTarget) => {
      flyToPortAction(ctx, target);
    },
    onActiveBubbleCleared() {
      if (ctx.firstGuidePendingOnBubble) {
        ctx.firstGuidePendingOnBubble = false;
        ctx.controller.markFirstConnectStubGuideSeen();
      }
      if (!ctx.connectSession && !ctx.lastDragPreview) {
        ctx.rt.mapView?.setMainRoadHighlightTiles([]);
      }
    },
  };
}

/** 创建主城建造宿主与边界控制器的联动桥接器。 */
export function createBuildHostBorderBridge(params: {
  readonly rt: BuildHostRuntime;
  readonly borderController: BorderController;
  readonly onRequestResyncUi: () => void;
  readonly onMoneyFloat?: (text: string) => void;
}): BuildHostBorderBridge {
  const ctx: BridgeContext = {
    rt: params.rt,
    controller: params.borderController,
    onRequestResyncUi: params.onRequestResyncUi,
    onMoneyFloat: params.onMoneyFloat,
    connectSession: null,
    lastDragPreview: null,
    lastHighwayPlan: null,
    lastRailPlan: null,
    firstGuidePendingOnBubble: false,
    disposed: false,
  };
  const unsubStore = ctx.controller.store.subscribe(() => {
    syncSummaries(ctx);
  });
  const unsubEvents = ctx.controller.subscribeUiEvents((event) => {
    handleBorderUiEventAction(ctx, event);
  });

  return {
    ...createBubbleAndNavMethods(ctx),
    ...createPreviewAndSessionMethods(ctx),
    ...createDemolishAndCancelMethods(ctx),
    dispose() {
      ctx.disposed = true;
      unsubStore();
      unsubEvents();
      ctx.connectSession = null;
      ctx.lastDragPreview = null;
    },
  };
}
