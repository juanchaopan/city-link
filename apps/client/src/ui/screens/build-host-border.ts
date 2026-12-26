/**
 * 主城建造宿主与边界接口状态机的联动模块：
 * 承接 G2/G5/G6 气泡挂载、首次“去接上”一步引导、D3b/D3c 修线头、D4b/G3/G2d 接线头、
 * D10 拆除边界段与 D8 取消在建线头，以及 `BorderUiEvent` 飘字与镜头飞行。
 */

import type { BorderPortActiveHead, BorderPortKind, EdgeDirection } from '@city-link/protocol';
import {
  type DemolishPreview,
  type FacilityDemolishPreview,
  getBorderTileCoord,
  getBorderTileIndex,
  listRailSegments,
  listRoadSegments,
  SIM_MAP_SIZE,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { BorderController, BorderUiEvent } from '../../game/border-controller';
import {
  type BorderDemolishImpact,
  type BorderDragPreviewResult,
  type ConnectHighwayStubPlan,
  type ConnectRailStubPlan,
  detectNearBorderEdges,
} from '../../game/border-preview';
import type { BorderPortDisplayItem } from '../../game/border-selectors';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import { ZOOM_TIERS } from '../../render/map-camera';
import { formatCardMoney } from '../format';
import { createBorderPortBubbleContent } from './border-bubbles';
import type {
  BorderConnectSession,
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
  formatPriceBubbleModel,
  formatShortfall,
  joinMaintenance,
  type PriceBubbleModel,
} from './price-bubble-model';
import type { PreviewAnchor } from './price-bubble-view';

export type {
  BorderConnectSession,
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

function isIncomingBorderPort(port: BorderPortDisplayItem): boolean {
  return (
    port.displayStatus === 'incoming_running' ||
    port.displayStatus === 'incoming_last_day' ||
    port.displayStatus === 'incoming_waiting' ||
    port.displayStatus === 'incoming_frozen' ||
    port.displayStatus === 'both_unmatched'
  );
}

function isBorderOnline(ctx: BridgeContext): boolean {
  return (
    resolveConnectionStatus(ctx.rt.cityState) === 'online' && ctx.controller.getViewModel().isOnline
  );
}

function resolveHighwayConnectError(errorCode: ConnectHighwayStubPlan['errorCode']): string {
  if (errorCode === 'NOT_TOUCHING_STUB') return '请拖到邻居高速线头旁';
  if (errorCode === 'LEVEL_REQUIRED') return '需 Lv7 解锁高速公路';
  return '此处地形无法放置匝道';
}

function buildConnectHighwayPrimary(plan: ConnectHighwayStubPlan, roadCost: number): string {
  const rampCost = Math.max(0, plan.buildCost - roadCost);
  if (plan.head === 'ramp' && rampCost > 0) {
    return `${formatCardMoney(roadCost)} + 匝道 ${formatCardMoney(rampCost)}`;
  }
  return formatCardMoney(plan.totalCost);
}

function buildConnectHighwayPriceModel(
  plan: ConnectHighwayStubPlan,
  isOnline: boolean,
  roadCost: number,
): PriceBubbleModel {
  if (!plan.ok) {
    return {
      primaryLine: plan.head === 'ramp' ? '接邻居高速（自动匝道）' : '高速延伸接入',
      detailLine: null,
      expropriatedCount: 0,
      expropriatedPopulation: 0,
      shortfallText: null,
      errorText: resolveHighwayConnectError(plan.errorCode),
      canConfirm: false,
    };
  }
  const details = [
    plan.dailyMaintenance > 0 ? `每天 −${formatCardMoney(plan.dailyMaintenance)}` : null,
    plan.forestCost > 0 ? `清森林 ${formatCardMoney(plan.forestCost)}` : null,
    plan.showDisconnectedWarning ? '未连主路网（期限照常走）' : null,
  ].filter((item): item is string => item !== null);
  return {
    primaryLine: buildConnectHighwayPrimary(plan, roadCost),
    detailLine: details.length > 0 ? details.join(' · ') : null,
    expropriatedCount: plan.expropriatedBuildingIds.length,
    expropriatedPopulation: plan.expropriatedPopulation,
    shortfallText: formatShortfall(plan),
    errorText: isOnline ? null : '需联网才能接通边界线头',
    canConfirm: plan.canConfirm && isOnline,
    showVideoTopUp: !plan.canAfford,
  };
}

function resolveRailConnectError(errorCode: ConnectRailStubPlan['errorCode']): string {
  if (errorCode === 'LEVEL_REQUIRED') return '需 Lv3 解锁铁路';
  if (errorCode === 'NOT_TOUCHING_STUB') return '请垂直连接到邻居铁路线头';
  return '请点选线头旁发亮格子放置货运站';
}

function buildConnectRailPriceModel(
  plan: ConnectRailStubPlan,
  isOnline: boolean,
): PriceBubbleModel {
  if (!plan.ok) {
    return {
      primaryLine: plan.head === 'freight_station' ? '接铁路线头 · 货运站' : '铁路延伸接入',
      detailLine: null,
      expropriatedCount: 0,
      expropriatedPopulation: 0,
      shortfallText: null,
      errorText: resolveRailConnectError(plan.errorCode),
      canConfirm: false,
    };
  }
  const details = [
    plan.forestCost > 0 ? `清森林 ${formatCardMoney(plan.forestCost)}` : null,
    plan.showDisconnectedWarning ? '未连主路网（期限照常走）' : null,
  ].filter((item): item is string => item !== null);
  return {
    primaryLine: joinMaintenance(formatCardMoney(plan.totalCost), plan.dailyMaintenance),
    detailLine: details.length > 0 ? details.join(' · ') : null,
    expropriatedCount: plan.expropriatedBuildingIds.length,
    expropriatedPopulation: plan.expropriatedPopulation,
    shortfallText: formatShortfall(plan),
    errorText: isOnline ? null : '需联网才能接通边界线头',
    canConfirm: plan.canConfirm && isOnline,
    showVideoTopUp: !plan.canAfford,
  };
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
    const cx = plan.stationRect.anchorX + Math.floor((plan.stationRect.width - 1) / 2);
    const cy = plan.stationRect.anchorY + Math.floor((plan.stationRect.depth - 1) / 2);
    return rt.mapView.tileToScreen(cx, cy, false);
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

function syncConnectHighwayPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
  session: BorderConnectSession,
): BorderPreviewSyncResult {
  ctx.lastRailPlan = null;
  const input = resolveConnectHighwayInput(snapshot);
  if (!input) {
    ctx.lastHighwayPlan = null;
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
  if (!plan) return EMPTY_PREVIEW_SYNC;
  const borderTile = getBorderTileIndex(session.edge, session.cell);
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
): boolean {
  const cached = ctx.controller.getCachedEdgeCheck(edge, kind);
  if (cached || !online) return false;
  void ctx.controller.checkEdgeForStroke(edge, kind).then(() => {
    if (!ctx.disposed) ctx.onRequestResyncUi();
  });
  return true;
}

function applyDragOverlayToMap(
  ctx: BridgeContext,
  params: {
    readonly edge: EdgeDirection;
    readonly dragPreview: BorderDragPreviewResult;
    readonly checkingEdge: boolean;
    readonly tipTileIndex: number | null;
  },
): void {
  const edgeSummary = ctx.controller
    .getEdgeSummaries(resolveSimNowMs(ctx.rt))
    .find((item) => item.edge === params.edge);
  ctx.rt.mapView?.setBorderDragOverlay({
    preview: params.dragPreview,
    checkingEdge: params.checkingEdge,
    tipTileIndex: params.tipTileIndex,
    neighborProtectionDaysLeft: edgeSummary?.protectionDaysLeft,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(params.dragPreview.mainRoadHighlightTiles);
}

function syncNormalDragBorderPreview(
  ctx: BridgeContext,
  snapshot: ReadonlyBuildStateSnapshot,
): BorderPreviewSyncResult {
  const input = extractDragBorderInput(snapshot);
  const edge = input ? detectNearBorderEdges(input.plannedTiles)[0] : undefined;
  if (!input || !edge) {
    ctx.lastDragPreview = null;
    ctx.rt.mapView?.setBorderDragOverlay(null);
    if (input) ctx.rt.mapView?.setMainRoadHighlightTiles([]);
    return EMPTY_PREVIEW_SYNC;
  }
  const checkingEdge = requestEdgeCheckIfNeeded(ctx, edge, input.kind, isBorderOnline(ctx));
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
    checkingEdge,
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
    { nowMs: resolveSimNowMs(ctx.rt), showFirstConnectGuide: showGuide },
  );
  mountAnchoredBubble(ctx.rt, {
    kind: 'border_port',
    tile: getBorderTileCoord(port.edge, port.cell),
    built,
  });
  ctx.rt.mapView?.setMainRoadHighlightTiles(
    isIncomingBorderPort(port) ? ctx.controller.getMainRoadHighlightTiles().mainComponentTiles : [],
  );
}

function flyToPortAction(
  ctx: BridgeContext,
  target: Parameters<BuildHostBorderBridge['flyToPortAndOpenG2']>[0],
): void {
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

function submitConnectOutcome(
  ctx: BridgeContext,
  session: BorderConnectSession,
  head: BorderPortActiveHead,
  meta: {
    readonly constructionId?: number;
    readonly totalCost: number;
    readonly durationSec: number;
  },
  nowMs: number,
): void {
  void ctx.controller
    .submitConnectBorder({
      pairId: session.pairId,
      kind: session.kind,
      head,
      cell: session.cell,
      ...(meta.constructionId !== undefined ? { constructionId: meta.constructionId } : {}),
      schemeCost: meta.totalCost,
      schemeFinishAt: nowMs + meta.durationSec * 1_000,
    })
    .then((outcome) => {
      if (ctx.disposed) return;
      if (outcome.ok && meta.durationSec === 0) {
        ctx.rt.mapView?.triggerBorderConnectedFlash(session.pairId, session.kind);
      } else if (!outcome.ok && outcome.message) {
        showToastMessage(ctx.rt, outcome.message);
      }
      syncSummaries(ctx);
    });
}

function resetConnectSessionState(ctx: BridgeContext): void {
  ctx.connectSession = null;
  ctx.lastHighwayPlan = null;
  ctx.lastRailPlan = null;
  clearMapBorderPreviewOverlays(ctx.rt);
}

function confirmLocalBuildOrDiscard(ctx: BridgeContext, nowMs: number): number | undefined {
  const localRes = ctx.rt.buildController.confirmPreview(nowMs);
  if (localRes.ok) return localRes.createdConstructionIds[0];
  ctx.rt.buildController.discardPreview();
  return undefined;
}

function confirmConnectSessionAction(ctx: BridgeContext, nowMs: number): boolean {
  const session = ctx.connectSession;
  if (!session) return false;
  if (!isBorderOnline(ctx)) {
    showToastMessage(ctx.rt, '需联网才能接通边界线头');
    return true;
  }
  const plan = session.kind === 'highway' ? ctx.lastHighwayPlan : ctx.lastRailPlan;
  if (!plan?.ok || !plan.canConfirm) {
    showToastMessage(
      ctx.rt,
      plan?.canAfford === false ? '资金不足，可看视频补钱' : '当前位置无法接通',
    );
    return true;
  }
  const createdId = confirmLocalBuildOrDiscard(ctx, nowMs);
  resetConnectSessionState(ctx);
  ctx.rt.buildController.exitBuildMode();
  submitConnectOutcome(
    ctx,
    session,
    plan.head,
    { constructionId: createdId, totalCost: plan.totalCost, durationSec: plan.durationSec },
    nowMs,
  );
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
    readonly nowMs: number;
  },
): void {
  void ctx.controller
    .submitBuildBorder({
      pairId: meta.pairId,
      kind: drag.kind,
      cell: meta.cell,
      head: drag.kind,
      ...(meta.createdId !== undefined ? { constructionId: meta.createdId } : {}),
      schemeCost: meta.totalCost,
      schemeFinishAt: meta.nowMs,
    })
    .then((outcome) => {
      if (!ctx.disposed && !outcome.ok && outcome.message)
        showToastMessage(ctx.rt, outcome.message);
      syncSummaries(ctx);
    });
}

function clearDragPreviewAfterCommit(ctx: BridgeContext): void {
  ctx.controller.clearStrokeEdgeCheckCache();
  ctx.lastDragPreview = null;
  ctx.rt.mapView?.setBorderDragOverlay(null);
  ctx.rt.mapView?.setMainRoadHighlightTiles([]);
}

function resolveDragBuildTotalCost(snapshot: ReadonlyBuildStateSnapshot): number {
  return snapshot.roadPreview?.totalCost ?? snapshot.railPreview?.totalCost ?? 0;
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
  const createdId = confirmLocalBuildOrDiscard(ctx, nowMs);
  clearDragPreviewAfterCommit(ctx);
  submitDragBorderToServer(ctx, drag, {
    pairId: drag.pairId,
    cell: entry.cell,
    createdId,
    totalCost: resolveDragBuildTotalCost(snapshot),
    nowMs,
  });
  return true;
}

function resolveConstructionTiles(
  state: ReturnType<BuildHostRuntime['simSession']['getState']>,
  objectId: number,
): Set<number> {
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
  if (!fac) return tiles;
  for (let dy = 0; dy < fac.depth; dy += 1) {
    for (let dx = 0; dx < fac.width; dx += 1) {
      tiles.add((fac.anchorY + dy) * SIM_MAP_SIZE + (fac.anchorX + dx));
    }
  }
  return tiles;
}

function findPortByTileOverlap(
  pairs: ReturnType<BorderController['getViewModel']>['pairs'],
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

function findConstructionBorderPortAction(
  ctx: BridgeContext,
  constructionId: number,
): { readonly pairId: string; readonly kind: BorderPortKind } | null {
  const pairs = ctx.controller.getViewModel(resolveSimNowMs(ctx.rt)).pairs;
  for (const pair of pairs) {
    for (const kind of ['highway', 'rail'] as const) {
      if (pair.ports[kind]?.ourSide.connectConstruction === constructionId) {
        return { pairId: pair.pairId, kind };
      }
    }
  }
  const state = ctx.rt.simSession.getState();
  const c = state.constructions.get(constructionId);
  return c ? findPortByTileOverlap(pairs, resolveConstructionTiles(state, c.objectId)) : null;
}

function handleBorderUiEventAction(ctx: BridgeContext, event: BorderUiEvent): void {
  if (ctx.disposed) return;
  if (event.kind === 'money_float') {
    ctx.onMoneyFloat?.(event.text);
    showToastMessage(ctx.rt, `边界工程已退款 ${event.text}`);
    return;
  }
  if (event.kind === 'fly_to_port_and_open_g2') {
    ctx.connectSession = null;
    ctx.rt.buildController.discardPreview();
    clearMapBorderPreviewOverlays(ctx.rt);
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
    confirmDemolishWithBorder(impact: BorderDemolishImpact | null, nowMs: number): boolean {
      if (!impact?.affectsBorderPort) return false;
      if (impact.blockedByOffline || !isBorderOnline(ctx)) {
        showToastMessage(ctx.rt, '需联网才能拆除边界接口');
        return true;
      }
      const localRes = ctx.rt.buildController.confirmDemolish(nowMs);
      if (!localRes.ok) return true;
      clearActiveBubble(ctx.rt);
      for (const affected of impact.affectedPorts) {
        void ctx.controller
          .submitDemolishBorder({ pairId: affected.pairId, kind: affected.kind })
          .then((outcome) => {
            if (!ctx.disposed && !outcome.ok && outcome.message) {
              showToastMessage(ctx.rt, outcome.message);
            }
            syncSummaries(ctx);
          });
      }
      return true;
    },
    findBorderPortForConstruction: (id: number) => findConstructionBorderPortAction(ctx, id),
    cancelBorderConstruction(
      constructionId: number,
      portRef: { readonly pairId: string; readonly kind: BorderPortKind },
      nowMs: number,
    ): boolean {
      if (!isBorderOnline(ctx)) {
        showToastMessage(ctx.rt, '需联网才能取消边界线头');
        return true;
      }
      if (ctx.rt.buildController.cancelConstructionSite(constructionId, nowMs).ok) {
        clearActiveBubble(ctx.rt);
      }
      void ctx.controller
        .submitCancelStub({ pairId: portRef.pairId, kind: portRef.kind, constructionId })
        .then((outcome) => {
          if (!ctx.disposed && !outcome.ok && outcome.message) {
            showToastMessage(ctx.rt, outcome.message);
          }
          syncSummaries(ctx);
        });
      return true;
    },
  };
}

function createPreviewAndSessionMethods(ctx: BridgeContext) {
  return {
    getConnectSession: () => ctx.connectSession,
    clearConnectSession() {
      ctx.connectSession = null;
      ctx.lastHighwayPlan = null;
      ctx.lastRailPlan = null;
      clearMapBorderPreviewOverlays(ctx.rt);
    },
    handleBackFromBuild() {
      if (!ctx.connectSession) return false;
      const returnPort =
        ctx.controller.getPortDisplay(
          ctx.connectSession.pairId,
          ctx.connectSession.kind,
          resolveSimNowMs(ctx.rt),
        ) ?? ctx.connectSession.port;
      ctx.connectSession = null;
      ctx.lastHighwayPlan = null;
      ctx.lastRailPlan = null;
      clearMapBorderPreviewOverlays(ctx.rt);
      ctx.rt.buildController.exitBuildMode();
      openPortBubbleAction(ctx, returnPort);
      return true;
    },
    handleDiscardOrCancelStroke() {
      ctx.lastDragPreview = null;
      ctx.lastHighwayPlan = null;
      ctx.lastRailPlan = null;
      ctx.controller.clearStrokeEdgeCheckCache();
      ctx.rt.mapView?.setBorderDragOverlay(null);
      if (!ctx.connectSession) {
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
    enterConnectMode: (port: BorderPortDisplayItem) => {
      enterConnectModeAction(ctx, port);
    },
    flyToPortAndOpenG2: (target: Parameters<BuildHostBorderBridge['flyToPortAndOpenG2']>[0]) => {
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
