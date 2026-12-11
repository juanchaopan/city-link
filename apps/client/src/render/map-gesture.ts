import type { Container, FederatedPointerEvent } from 'pixi.js';
import {
  EDGE_GUARD_PX,
  isInEdgeGuardZone,
  type Viewport,
  type WheelZoomEvent,
} from '../platform/types';
import { type MapCamera, type TilePoint, worldToTile } from './map-camera';

/** 按下到松手位移不超过该逻辑像素阈值判定为点选，超过则判定为拖动。 */
export const TAP_SLOP_PX = 8;

const DEFAULT_WHEEL_ZOOM_SPEED = 0.0015;
const MIN_WHEEL_FACTOR = 0.5;
const MAX_WHEEL_FACTOR = 2.0;
const MIN_PINCH_DISTANCE_PX = 2;

export interface MapTapEvent {
  readonly screenX: number;
  readonly screenY: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly inEdgeGuardZone: boolean;
}

export interface MapPanStartEvent {
  readonly screenX: number;
  readonly screenY: number;
  readonly inEdgeGuardZone: boolean;
}

/** 建造模式单指画路/拖把手/清森林/框选拆除事件负载。 */
export interface MapStrokeEvent {
  readonly screenX: number;
  readonly screenY: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly inEdgeGuardZone: boolean;
}

/** 画路拖入屏幕边缘 16 px 区域时触发的自动缓慢平移方向事件。 */
export interface MapEdgeAutoPanEvent {
  readonly dirX: -1 | 0 | 1;
  readonly dirY: -1 | 0 | 1;
  readonly screenX: number;
  readonly screenY: number;
}

export interface MapGestureOptions {
  readonly viewport: () => Pick<Viewport, 'width' | 'height'>;
  readonly isOverlayOpen?: () => boolean;
  readonly isInteractionDisabled?: () => boolean;
  readonly isBuildStrokeMode?: () => boolean;
  readonly resolveTile?: (worldX: number, worldY: number) => TilePoint;
  readonly onDismissOverlay?: () => void;
  readonly onTap?: (event: MapTapEvent) => void;
  readonly onPanStart?: (event: MapPanStartEvent) => void;
  readonly onPanEnd?: () => void;
  readonly shouldAcceptStroke?: (event: MapStrokeEvent) => boolean;
  readonly onStrokeStart?: (event: MapStrokeEvent) => void;
  readonly onStrokeMove?: (event: MapStrokeEvent) => void;
  readonly onStrokeEnd?: (event: MapStrokeEvent) => void;
  readonly onStrokeCancel?: () => void;
  readonly onEdgeAutoPan?: (event: MapEdgeAutoPanEvent) => void;
  readonly onCameraChange?: () => void;
  readonly wheelZoomSpeed?: number;
}

export interface AttachMapGesturesOptions extends MapGestureOptions {
  readonly subscribeWheelZoom?: (listener: (event: WheelZoomEvent) => void) => () => void;
  readonly subscribePointerCancel?: (listener: (pointerId: number | null) => void) => () => void;
}

export interface MapGestureDebugSnapshot {
  readonly activePointerCount: number;
  readonly hasDragged: boolean;
  readonly inEdgeGuardZone: boolean;
  readonly strokeActive: boolean;
}

export interface MapGestureState {
  pointerDown(pointerId: number, x: number, y: number): void;
  pointerMove(pointerId: number, x: number, y: number): void;
  pointerUp(pointerId: number, x?: number, y?: number): void;
  pointerCancel(pointerId: number): void;
  cancelAll(): void;
  handleWheel(event: WheelZoomEvent): void;
  reset(): void;
  getDebugSnapshot(): MapGestureDebugSnapshot;
}

interface TrackedPointer {
  x: number;
  y: number;
  startX: number;
  startY: number;
  maxDisplacement: number;
}

interface GestureSession {
  readonly pointers: Map<number, TrackedPointer>;
  hasDragged: boolean;
  inEdgeGuardZone: boolean;
  startedWithOverlayOpen: boolean;
  startedInBuildStroke: boolean;
  strokeActive: boolean;
  strokeCancelledByMultiTouch: boolean;
  strokeFallbackToPan: boolean;
  edgeAutoPanActive: boolean;
  pinchDistance: number | null;
  pinchMidX: number;
  pinchMidY: number;
}

interface GestureRuntime {
  readonly session: GestureSession;
  readonly camera: MapCamera;
  readonly options: MapGestureOptions;
}

function readPinchPair(
  pointers: Map<number, TrackedPointer>,
): { midX: number; midY: number; distance: number } | null {
  const iterator = pointers.values();
  const first = iterator.next().value;
  const second = iterator.next().value;
  if (!first || !second) return null;
  return {
    midX: (first.x + second.x) / 2,
    midY: (first.y + second.y) / 2,
    distance: Math.hypot(second.x - first.x, second.y - first.y),
  };
}

function anchorPinch(session: GestureSession): void {
  const pair = readPinchPair(session.pointers);
  if (!pair) {
    session.pinchDistance = null;
    return;
  }
  session.pinchMidX = pair.midX;
  session.pinchMidY = pair.midY;
  session.pinchDistance = pair.distance;
}

function buildPointerMapEvent(
  rt: GestureRuntime,
  screenX: number,
  screenY: number,
  inEdgeGuardZone: boolean,
): MapStrokeEvent {
  const world = rt.camera.screenToWorld(screenX, screenY);
  const tile = rt.options.resolveTile
    ? rt.options.resolveTile(world.x, world.y)
    : worldToTile(world.x, world.y);
  return {
    screenX,
    screenY,
    worldX: world.x,
    worldY: world.y,
    tileX: tile.tx,
    tileY: tile.ty,
    inEdgeGuardZone,
  };
}

function computeEdgeAutoPanDir(
  screenX: number,
  screenY: number,
  viewport: Pick<Viewport, 'width' | 'height'>,
): { dirX: -1 | 0 | 1; dirY: -1 | 0 | 1 } {
  const dirX: -1 | 0 | 1 =
    screenX <= EDGE_GUARD_PX ? -1 : screenX >= viewport.width - EDGE_GUARD_PX ? 1 : 0;
  const dirY: -1 | 0 | 1 =
    screenY <= EDGE_GUARD_PX ? -1 : screenY >= viewport.height - EDGE_GUARD_PX ? 1 : 0;
  return { dirX, dirY };
}

function updateEdgeAutoPan(rt: GestureRuntime, screenX: number, screenY: number): void {
  const { session, options } = rt;
  const { dirX, dirY } = computeEdgeAutoPanDir(screenX, screenY, options.viewport());
  const active = dirX !== 0 || dirY !== 0;
  if (active || session.edgeAutoPanActive) {
    session.edgeAutoPanActive = active;
    options.onEdgeAutoPan?.({ dirX, dirY, screenX, screenY });
  }
}

function stopEdgeAutoPan(rt: GestureRuntime, screenX: number, screenY: number): void {
  if (!rt.session.edgeAutoPanActive) return;
  rt.session.edgeAutoPanActive = false;
  rt.options.onEdgeAutoPan?.({ dirX: 0, dirY: 0, screenX, screenY });
}

function resetStrokeFlags(session: GestureSession): void {
  session.startedInBuildStroke = false;
  session.strokeActive = false;
  session.strokeCancelledByMultiTouch = false;
  session.strokeFallbackToPan = false;
  session.edgeAutoPanActive = false;
}

function tryActivateBuildStroke(rt: GestureRuntime, ptr: TrackedPointer): boolean {
  const { session, options } = rt;
  if (ptr.maxDisplacement <= TAP_SLOP_PX) return true;
  const startEvt = buildPointerMapEvent(rt, ptr.startX, ptr.startY, session.inEdgeGuardZone);
  if (options.shouldAcceptStroke?.(startEvt) === false) {
    session.strokeFallbackToPan = true;
    return false;
  }
  options.onStrokeStart?.(startEvt);
  session.strokeActive = true;
  session.hasDragged = true;
  return true;
}

function handleBuildStrokeMove(rt: GestureRuntime, ptr: TrackedPointer): boolean {
  const { session, options } = rt;
  if (
    !session.startedInBuildStroke ||
    session.strokeCancelledByMultiTouch ||
    session.strokeFallbackToPan
  ) {
    return false;
  }

  const dist = Math.hypot(ptr.x - ptr.startX, ptr.y - ptr.startY);
  if (dist > ptr.maxDisplacement) ptr.maxDisplacement = dist;

  if (!session.strokeActive && !tryActivateBuildStroke(rt, ptr)) {
    return false;
  }
  if (!session.strokeActive) return true;

  const inEdge = isInEdgeGuardZone(ptr.x, ptr.y, options.viewport());
  options.onStrokeMove?.(buildPointerMapEvent(rt, ptr.x, ptr.y, inEdge));
  updateEdgeAutoPan(rt, ptr.x, ptr.y);
  return true;
}

function handleSinglePointerMove(
  rt: GestureRuntime,
  ptr: TrackedPointer,
  prevX: number,
  prevY: number,
): void {
  if (handleBuildStrokeMove(rt, ptr)) return;

  const { session, camera, options } = rt;
  const dist = Math.hypot(ptr.x - ptr.startX, ptr.y - ptr.startY);
  if (dist > ptr.maxDisplacement) {
    ptr.maxDisplacement = dist;
  }
  if (!session.hasDragged && ptr.maxDisplacement > TAP_SLOP_PX) {
    session.hasDragged = true;
    options.onPanStart?.({
      screenX: ptr.x,
      screenY: ptr.y,
      inEdgeGuardZone: session.inEdgeGuardZone,
    });
  }
  if (session.hasDragged) {
    camera.panByScreenDelta(ptr.x - prevX, ptr.y - prevY);
    options.onCameraChange?.();
  }
}

function handleMultiPointerMove(rt: GestureRuntime): void {
  const { session, camera, options } = rt;
  const pair = readPinchPair(session.pointers);
  if (!pair) return;

  if (session.pinchDistance !== null) {
    const dx = pair.midX - session.pinchMidX;
    const dy = pair.midY - session.pinchMidY;
    if (dx !== 0 || dy !== 0) {
      camera.panByScreenDelta(dx, dy);
    }
    if (session.pinchDistance >= MIN_PINCH_DISTANCE_PX && pair.distance >= MIN_PINCH_DISTANCE_PX) {
      const scale = pair.distance / session.pinchDistance;
      camera.zoomAroundScreenPoint(pair.midX, pair.midY, camera.getState().zoom * scale);
    }
    options.onCameraChange?.();
  }

  session.pinchMidX = pair.midX;
  session.pinchMidY = pair.midY;
  session.pinchDistance = pair.distance;
}

function dispatchTapOrDismiss(rt: GestureRuntime, endX: number, endY: number): void {
  const { session, options } = rt;
  if (session.startedWithOverlayOpen || options.isOverlayOpen?.()) {
    options.onDismissOverlay?.();
    return;
  }
  options.onTap?.(buildPointerMapEvent(rt, endX, endY, session.inEdgeGuardZone));
}

function finishStrokeSession(
  rt: GestureRuntime,
  endX: number,
  endY: number,
  cancelled: boolean,
): void {
  const { session, options } = rt;
  stopEdgeAutoPan(rt, endX, endY);
  session.strokeActive = false;
  if (cancelled) {
    options.onStrokeCancel?.();
  } else {
    const inEdge = isInEdgeGuardZone(endX, endY, options.viewport());
    options.onStrokeEnd?.(buildPointerMapEvent(rt, endX, endY, inEdge));
  }
  session.hasDragged = false;
  session.startedWithOverlayOpen = false;
  resetStrokeFlags(session);
}

function finishPointerSession(
  rt: GestureRuntime,
  ptr: TrackedPointer,
  endX: number,
  endY: number,
  cancelled: boolean,
): void {
  const { session, camera, options } = rt;
  session.pinchDistance = null;

  if (session.strokeActive) {
    finishStrokeSession(rt, endX, endY, cancelled);
    return;
  }

  const endDist = Math.hypot(endX - ptr.startX, endY - ptr.startY);
  const maxDist = Math.max(ptr.maxDisplacement, endDist);
  const isTap = !cancelled && !session.hasDragged && maxDist <= TAP_SLOP_PX;

  if (isTap) {
    dispatchTapOrDismiss(rt, endX, endY);
  } else if (session.hasDragged) {
    camera.releaseDrag();
    options.onPanEnd?.();
    options.onCameraChange?.();
  }

  session.hasDragged = false;
  session.startedWithOverlayOpen = false;
  resetStrokeFlags(session);
}

function abortActiveSession(rt: GestureRuntime): void {
  const { session, camera, options } = rt;
  const hadSession = session.pointers.size > 0 || session.hasDragged;
  const wasDragged = session.hasDragged;
  const wasStroke = session.strokeActive;
  stopEdgeAutoPan(rt, 0, 0);
  session.pointers.clear();
  session.hasDragged = false;
  session.inEdgeGuardZone = false;
  session.startedWithOverlayOpen = false;
  session.pinchDistance = null;
  resetStrokeFlags(session);

  if (wasStroke) {
    options.onStrokeCancel?.();
  }
  if (hadSession && !wasStroke) {
    camera.releaseDrag();
  }
  if (wasDragged && !wasStroke) {
    options.onPanEnd?.();
    options.onCameraChange?.();
  }
}

function handlePointerEnd(
  rt: GestureRuntime,
  pointerId: number,
  cancelled: boolean,
  x?: number,
  y?: number,
): void {
  if (rt.options.isInteractionDisabled?.()) {
    abortActiveSession(rt);
    return;
  }
  const { session } = rt;
  const ptr = session.pointers.get(pointerId);
  if (!ptr) return;
  session.pointers.delete(pointerId);

  const endX = x ?? ptr.x;
  const endY = y ?? ptr.y;

  if (session.pointers.size >= 2) {
    anchorPinch(session);
    return;
  }
  if (session.pointers.size === 1) {
    const remaining = session.pointers.values().next().value;
    if (remaining) {
      remaining.startX = remaining.x;
      remaining.startY = remaining.y;
    }
    session.pinchDistance = null;
    return;
  }

  finishPointerSession(rt, ptr, endX, endY, cancelled);
}

function initFirstPointerSession(rt: GestureRuntime, x: number, y: number): void {
  const { session, options } = rt;
  session.hasDragged = false;
  session.inEdgeGuardZone = isInEdgeGuardZone(x, y, options.viewport());
  session.startedWithOverlayOpen = options.isOverlayOpen?.() ?? false;
  resetStrokeFlags(session);
  const inBuildMode = options.isBuildStrokeMode?.() ?? false;
  session.startedInBuildStroke =
    inBuildMode && !session.inEdgeGuardZone && !session.startedWithOverlayOpen;
  session.pinchDistance = null;
}

function transitionToMultiTouch(rt: GestureRuntime, x: number, y: number): void {
  const { session, options } = rt;
  if (session.strokeActive) {
    stopEdgeAutoPan(rt, x, y);
    session.strokeActive = false;
    options.onStrokeCancel?.();
  }
  session.strokeCancelledByMultiTouch = true;
  session.hasDragged = true;
  anchorPinch(session);
}

function handlePointerDown(rt: GestureRuntime, pointerId: number, x: number, y: number): void {
  if (rt.options.isInteractionDisabled?.()) return;
  if (rt.session.pointers.size === 0) {
    initFirstPointerSession(rt, x, y);
  }
  rt.session.pointers.set(pointerId, { x, y, startX: x, startY: y, maxDisplacement: 0 });
  if (rt.session.pointers.size >= 2) {
    transitionToMultiTouch(rt, x, y);
  }
}

function handlePointerMove(rt: GestureRuntime, pointerId: number, x: number, y: number): void {
  if (rt.options.isInteractionDisabled?.()) {
    abortActiveSession(rt);
    return;
  }
  const ptr = rt.session.pointers.get(pointerId);
  if (!ptr) return;
  const prevX = ptr.x;
  const prevY = ptr.y;
  ptr.x = x;
  ptr.y = y;

  if (rt.session.pointers.size >= 2) {
    handleMultiPointerMove(rt);
  } else {
    handleSinglePointerMove(rt, ptr, prevX, prevY);
  }
}

function createEmptyGestureSession(): GestureSession {
  return {
    pointers: new Map(),
    hasDragged: false,
    inEdgeGuardZone: false,
    startedWithOverlayOpen: false,
    startedInBuildStroke: false,
    strokeActive: false,
    strokeCancelledByMultiTouch: false,
    strokeFallbackToPan: false,
    edgeAutoPanActive: false,
    pinchDistance: null,
    pinchMidX: 0,
    pinchMidY: 0,
  };
}

/** 创建脱离 Pixi 的纯地图手势状态机（单指平移、双指捏合、建造画线分流、双指作废转平移与浮层互斥）。 */
export function createMapGestureState(
  camera: MapCamera,
  options: MapGestureOptions,
): MapGestureState {
  const session = createEmptyGestureSession();
  const rt: GestureRuntime = { session, camera, options };
  const wheelSpeed = options.wheelZoomSpeed ?? DEFAULT_WHEEL_ZOOM_SPEED;

  return {
    pointerDown(pointerId, x, y) {
      handlePointerDown(rt, pointerId, x, y);
    },

    pointerMove(pointerId, x, y) {
      handlePointerMove(rt, pointerId, x, y);
    },

    pointerUp(pointerId, x, y) {
      handlePointerEnd(rt, pointerId, false, x, y);
    },

    pointerCancel(pointerId) {
      handlePointerEnd(rt, pointerId, true);
    },

    cancelAll() {
      abortActiveSession(rt);
    },

    handleWheel(event) {
      if (options.isInteractionDisabled?.()) return;
      const rawFactor = Math.exp(-event.deltaY * wheelSpeed);
      const factor = Math.max(MIN_WHEEL_FACTOR, Math.min(MAX_WHEEL_FACTOR, rawFactor));
      camera.zoomAroundScreenPoint(event.x, event.y, camera.getState().zoom * factor);
      camera.releaseDrag();
      options.onCameraChange?.();
    },

    reset() {
      session.pointers.clear();
      session.hasDragged = false;
      session.inEdgeGuardZone = false;
      session.startedWithOverlayOpen = false;
      session.pinchDistance = null;
      resetStrokeFlags(session);
    },

    getDebugSnapshot() {
      return {
        activePointerCount: session.pointers.size,
        hasDragged: session.hasDragged,
        inEdgeGuardZone: session.inEdgeGuardZone,
        strokeActive: session.strokeActive,
      };
    },
  };
}

/** 将地图手势状态机绑定到 Pixi 交互层与滚轮订阅，返回清理函数。 */
export function attachMapGestures(
  hitTarget: Container,
  camera: MapCamera,
  options: AttachMapGesturesOptions,
): () => void {
  const state = createMapGestureState(camera, options);
  hitTarget.eventMode = 'static';

  const onDown = (event: FederatedPointerEvent) => {
    state.pointerDown(event.pointerId, event.global.x, event.global.y);
  };
  const onMove = (event: FederatedPointerEvent) => {
    state.pointerMove(event.pointerId, event.global.x, event.global.y);
  };
  const onUp = (event: FederatedPointerEvent) => {
    state.pointerUp(event.pointerId, event.global.x, event.global.y);
  };
  const onCancel = (event: FederatedPointerEvent) => {
    state.pointerCancel(event.pointerId);
  };

  hitTarget.on('pointerdown', onDown);
  hitTarget.on('globalpointermove', onMove);
  hitTarget.on('pointerup', onUp);
  hitTarget.on('pointerupoutside', onUp);
  hitTarget.on('pointercancel', onCancel);

  const unsubscribeWheel = options.subscribeWheelZoom?.((wheelEvent) => {
    state.handleWheel(wheelEvent);
  });
  const unsubscribeCancel = options.subscribePointerCancel?.((pointerId) => {
    if (pointerId === null) {
      state.cancelAll();
    } else {
      state.pointerCancel(pointerId);
    }
  });

  return () => {
    hitTarget.off('pointerdown', onDown);
    hitTarget.off('globalpointermove', onMove);
    hitTarget.off('pointerup', onUp);
    hitTarget.off('pointerupoutside', onUp);
    hitTarget.off('pointercancel', onCancel);
    unsubscribeWheel?.();
    unsubscribeCancel?.();
    state.reset();
  };
}
