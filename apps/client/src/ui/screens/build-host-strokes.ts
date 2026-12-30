/** 把地图上的拖动和点击转给建造状态机。 */

import { SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import { isFacilityPlaceTool, isRailStationTool } from '../../game/build-catalog';
import type {
  ReadonlyBuildStateSnapshot,
  TransitTapRejection,
  TransitTapResult,
} from '../../game/build-controller';
import type { MapStrokeEvent, MapTapEvent } from '../../render/map-gesture';
import { openInspectBubble } from './build-host-inspect';
import {
  type BuildHostRuntime,
  clearActiveBubble,
  resolveSimNowMs,
  showToastMessage,
} from './build-host-runtime';
import { ROUNDABOUT_ERROR_LABEL, ROUNDABOUT_SITE_LABELS } from './roundabout-text';

function shouldAppendFromHandle(
  snapshot: ReadonlyBuildStateSnapshot,
  role: 'start' | 'end' | 'joint',
  tileX: number,
  tileY: number,
): boolean {
  if (role === 'joint' || snapshot.waypoints.length < 2) return false;
  const endIdx = role === 'start' ? 0 : snapshot.waypoints.length - 1;
  const prevIdx = role === 'start' ? 1 : snapshot.waypoints.length - 2;
  const endPt = snapshot.waypoints[endIdx];
  const prevPt = snapshot.waypoints[prevIdx];
  if (!endPt || !prevPt) return false;

  const segDx = endPt.x - prevPt.x;
  const segDy = endPt.y - prevPt.y;
  const dragDx = tileX - endPt.x;
  const dragDy = tileY - endPt.y;
  if (Math.max(Math.abs(dragDx), Math.abs(dragDy)) < 2) return false;

  const cross = Math.abs(segDx * dragDy - segDy * dragDx);
  const dot = Math.abs(segDx * dragDx + segDy * dragDy);
  return cross > dot;
}

function readSnapshot(rt: BuildHostRuntime): ReadonlyBuildStateSnapshot {
  return rt.buildController.getSnapshot(resolveSimNowMs(rt));
}

function startStroke(rt: BuildHostRuntime, event: MapStrokeEvent): void {
  const hitHandle =
    rt.buildController.getMode() === 'build'
      ? rt.mapView?.hitTestPreviewHandle(event.screenX, event.screenY)
      : null;
  if (hitHandle) {
    rt.strokeDrag.mode = 'handle';
    rt.strokeDrag.handleIdx = hitHandle.handle.handleIdx;
    rt.strokeDrag.handleRole = hitHandle.handle.role;
    rt.strokeDrag.appended = false;
    rt.callbacks.onOfflineGateChanged?.();
    return;
  }
  rt.strokeDrag.mode = 'stroke';
  rt.borderBridge?.handleBeginNewStroke();
  rt.buildController.beginStroke(event.tileX, event.tileY);
  rt.callbacks.onOfflineGateChanged?.();
}

function moveStroke(rt: BuildHostRuntime, { tileX, tileY }: MapStrokeEvent): void {
  const drag = rt.strokeDrag;
  if (drag.mode === 'stroke') rt.buildController.updateStroke(tileX, tileY);
  if (drag.mode !== 'handle') return;
  if (drag.appended || !shouldAppendFromHandle(readSnapshot(rt), drag.handleRole, tileX, tileY)) {
    rt.buildController.dragHandle(drag.handleIdx, tileX, tileY);
    return;
  }
  const endpoint = drag.handleRole === 'start' ? 'start' : 'end';
  rt.buildController.appendSegmentFromEndpoint(endpoint, tileX, tileY);
  drag.appended = true;
  drag.handleIdx = endpoint === 'start' ? 0 : Math.max(0, readSnapshot(rt).waypoints.length - 1);
}

function endStroke(rt: BuildHostRuntime): void {
  if (rt.strokeDrag.mode === 'stroke') rt.buildController.endStroke();
  rt.strokeDrag.mode = 'none';
  rt.strokeDrag.appended = false;
  rt.callbacks.onOfflineGateChanged?.();
}

function isInsidePlacementRect(
  snapshot: ReadonlyBuildStateSnapshot,
  { tileX, tileY }: MapStrokeEvent,
): boolean {
  const rect = snapshot.facilityPlacePreview?.rect ?? snapshot.railStationPreview?.rect;
  if (!rect) return false;
  return (
    tileX >= rect.anchorX &&
    tileX < rect.anchorX + rect.width &&
    tileY >= rect.anchorY &&
    tileY < rect.anchorY + rect.depth
  );
}

/** 拖动是用来建造还是移动地图：放设施时只有按在虚影上才算建造，公交线只靠点。 */
function shouldAcceptStroke(rt: BuildHostRuntime, event: MapStrokeEvent): boolean {
  const snapshot = readSnapshot(rt);
  if (snapshot.mode !== 'build') return snapshot.mode === 'demolish';
  const { activeTool } = snapshot;
  if (activeTool === 'bus_line') return false;
  if (isFacilityPlaceTool(activeTool) || isRailStationTool(activeTool)) {
    return isInsidePlacementRect(snapshot, event);
  }
  return true;
}

/** 图标说不清的几种拒绝另外写一句话。 */
function resolveRejectionToast(rejection: TransitTapRejection): string | null {
  switch (rejection.reason) {
    case 'too_many_stops':
      return '这条线的站已经放满';
    case 'path_too_long':
      return '这条线太长了';
    case 'invalid_stop':
      return rejection.stopErrorCode === 'BLOCKED_BY_ROUNDABOUT' ? ROUNDABOUT_ERROR_LABEL : null;
    case 'no_route':
      return null;
  }
}

function notifyTapRejection(rt: BuildHostRuntime, result: TransitTapResult): void {
  if (result.kind !== 'rejected') return;
  const message = resolveRejectionToast(result.rejection);
  if (message) showToastMessage(rt, message);
}

/** 点了修路预览里的路口图标：换另一种；环岛放不下时写原因。 */
function tapPreviewJunction(rt: BuildHostRuntime, tileIndex: number): void {
  const result = rt.buildController.togglePreviewIntersectionKind(tileIndex);
  if (result.kind === 'blocked') showToastMessage(rt, ROUNDABOUT_SITE_LABELS[result.siteReason]);
}

function tapInBuildMode(rt: BuildHostRuntime, event: MapTapEvent): void {
  const { tileX, tileY } = event;
  const { buildController } = rt;
  const { activeTool } = readSnapshot(rt);
  const hitInter = rt.mapView?.hitTestPreviewIntersection(event.screenX, event.screenY);
  if (hitInter) {
    tapPreviewJunction(rt, hitInter.tileIndex);
  } else if (activeTool === 'bus_line' || activeTool === 'metro_line') {
    notifyTapRejection(rt, buildController.tapTransitTile(tileX, tileY, resolveSimNowMs(rt)));
  } else if (isRailStationTool(activeTool)) {
    buildController.setRailStationAnchor(tileX, tileY);
  } else if (isFacilityPlaceTool(activeTool)) {
    buildController.setFacilityPlacementAnchor(tileX, tileY);
  } else if (activeTool === 'clear_forest') {
    buildController.beginStroke(tileX, tileY);
    buildController.endStroke();
  }
}

function tapMap(rt: BuildHostRuntime, event: MapTapEvent): void {
  switch (rt.buildController.getMode()) {
    case 'tray':
      rt.buildController.closeTray();
      return;
    case 'build':
      tapInBuildMode(rt, event);
      return;
    case 'demolish':
      rt.buildController.tapDemolishTile(event.tileX, event.tileY);
      return;
    case 'idle': {
      if (rt.activeBubble) {
        clearActiveBubble(rt);
        return;
      }
      const hitPort = rt.mapView?.hitTestBorderPort(event.screenX, event.screenY);
      if (hitPort && rt.borderBridge) {
        rt.borderBridge.openBorderPortBubble(hitPort.port);
        return;
      }
      openInspectBubble(rt, tileIndexOf(event.tileX, event.tileY, SIM_MAP_SIZE));
    }
  }
}

/** 创建交给地图手势的一组处理函数。 */
export function createBuildHostGestureHandlers(rt: BuildHostRuntime) {
  return {
    shouldAcceptStroke: (event: MapStrokeEvent) => shouldAcceptStroke(rt, event),
    handleStrokeStart: (event: MapStrokeEvent) => {
      startStroke(rt, event);
    },
    handleStrokeMove: (event: MapStrokeEvent) => {
      moveStroke(rt, event);
    },
    handleStrokeEnd: () => {
      endStroke(rt);
    },
    handleStrokeCancel() {
      rt.strokeDrag.mode = 'none';
      rt.strokeDrag.appended = false;
      rt.buildController.cancelActiveStroke();
      rt.borderBridge?.handleDiscardOrCancelStroke();
      rt.callbacks.onOfflineGateChanged?.();
    },
    handleMapTap: (event: MapTapEvent) => {
      tapMap(rt, event);
    },
  };
}
