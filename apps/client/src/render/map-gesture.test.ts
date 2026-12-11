import { Container } from 'pixi.js';
import { describe, expect, it, vi } from 'vitest';
import { EDGE_GUARD_PX, type WheelZoomEvent } from '../platform/types';
import { CITY_CENTER_WORLD, MapCamera, ZOOM_TIERS } from './map-camera';
import { attachMapGestures, createMapGestureState, TAP_SLOP_PX } from './map-gesture';

describe('map-gesture 统一触控与鼠标手势状态机', () => {
  const viewport = { width: 390, height: 844 };

  it('位移 <= 8px 判定为点选，超过 8px 判定为单指拖动且不触发点选', () => {
    const camera = new MapCamera(viewport);
    const onTap = vi.fn();
    const onPanStart = vi.fn();
    const onPanEnd = vi.fn();
    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      onTap,
      onPanStart,
      onPanEnd,
    });

    // 刚好 8px 位移仍算点选。
    gesture.pointerDown(1, 200, 300);
    gesture.pointerMove(1, 200 + TAP_SLOP_PX, 300);
    gesture.pointerUp(1, 200 + TAP_SLOP_PX, 300);
    expect(onTap).toHaveBeenCalledTimes(1);
    expect(onPanStart).not.toHaveBeenCalled();
    expect(camera.getState().worldX).toBe(CITY_CENTER_WORLD.x);

    // 超过 8px 进入拖动，即便再拖回起点松手也不触发点选。
    onTap.mockClear();
    gesture.pointerDown(2, 200, 300);
    gesture.pointerMove(2, 224, 300);
    expect(onPanStart).toHaveBeenCalledTimes(1);
    expect(camera.getState().worldX).toBeLessThan(CITY_CENTER_WORLD.x);
    gesture.pointerMove(2, 200, 300);
    gesture.pointerUp(2, 200, 300);
    expect(onTap).not.toHaveBeenCalled();
    expect(onPanEnd).toHaveBeenCalledTimes(1);
  });

  it('正确标记左右与底部 16px 边缘防误触区 inEdgeGuardZone', () => {
    const camera = new MapCamera(viewport);
    const taps: boolean[] = [];
    const pans: boolean[] = [];
    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      onTap: (e) => taps.push(e.inEdgeGuardZone),
      onPanStart: (e) => pans.push(e.inEdgeGuardZone),
    });

    // 左边缘 <= 16px。
    gesture.pointerDown(1, EDGE_GUARD_PX, 400);
    gesture.pointerUp(1, EDGE_GUARD_PX, 400);
    // 右边缘 >= width - 16px。
    gesture.pointerDown(2, viewport.width - 4, 400);
    gesture.pointerUp(2, viewport.width - 4, 400);
    // 底边缘 >= height - 16px 拖动。
    gesture.pointerDown(3, 180, viewport.height - 6);
    gesture.pointerMove(3, 180, viewport.height - 30);
    gesture.pointerUp(3, 180, viewport.height - 30);
    // 屏幕中央非边缘区。
    gesture.pointerDown(4, 180, 400);
    gesture.pointerUp(4, 180, 400);

    expect(taps).toEqual([true, true, false]);
    expect(pans).toEqual([true]);
  });

  it('双指无缝切入围绕中点捏合缩放且退回单指重锚不跳变', () => {
    const camera = new MapCamera(viewport);
    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.district);
    const onTap = vi.fn();
    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      onTap,
    });

    // 第一指按下拖动少许，第二指落下：落下瞬间镜头不跳变。
    gesture.pointerDown(1, 145, 422);
    const beforeSecondDown = camera.getState();
    gesture.pointerDown(2, 245, 422);
    expect(camera.getState()).toEqual(beforeSecondDown);

    // 围绕中点 (195, 422) 张开 2 倍（间距 100 -> 200）。
    const midWorldBefore = camera.screenToWorld(195, 422);
    gesture.pointerMove(1, 95, 422);
    gesture.pointerMove(2, 295, 422);
    const afterPinch = camera.getState();
    expect(afterPinch.zoom).toBeCloseTo(ZOOM_TIERS.district * 2, 2);
    const midWorldAfter = camera.screenToWorld(195, 422);
    expect(midWorldAfter.x).toBeCloseTo(midWorldBefore.x, 1);
    expect(midWorldAfter.y).toBeCloseTo(midWorldBefore.y, 1);

    // 抬起第二指回退单指：瞬间不跳变，继续移动平滑平移且不误触发点选。
    const beforeLift = camera.getState();
    gesture.pointerUp(2, 295, 422);
    expect(camera.getState().worldX).toBeCloseTo(beforeLift.worldX, 6);
    expect(camera.getState().worldY).toBeCloseTo(beforeLift.worldY, 6);

    gesture.pointerMove(1, 115, 422);
    expect(camera.getState().worldX).toBeCloseTo(beforeLift.worldX - 20 / beforeLift.zoom, 3);
    gesture.pointerUp(1, 115, 422);
    expect(onTap).not.toHaveBeenCalled();
  });

  it('浮层打开时点浮层外仅关闭浮层不透传地图点选，拖动超过 8px 照常平移地图', () => {
    const camera = new MapCamera(viewport);
    let overlayOpen = true;
    const onDismissOverlay = vi.fn(() => {
      overlayOpen = false;
    });
    const onTap = vi.fn();
    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      isOverlayOpen: () => overlayOpen,
      onDismissOverlay,
      onTap,
    });

    // 浮层打开时拖动 > 8px：照常平移地图，既不关闭浮层也不触发地图点选。
    const beforeX = camera.getState().worldX;
    gesture.pointerDown(1, 200, 300);
    gesture.pointerMove(1, 240, 300);
    gesture.pointerUp(1, 240, 300);
    expect(camera.getState().worldX).not.toBe(beforeX);
    expect(onDismissOverlay).not.toHaveBeenCalled();
    expect(onTap).not.toHaveBeenCalled();

    // 浮层打开时点击浮层外：仅关闭浮层，不触发地图 onTap。
    gesture.pointerDown(2, 200, 300);
    gesture.pointerUp(2, 202, 301);
    expect(onDismissOverlay).toHaveBeenCalledTimes(1);
    expect(onTap).not.toHaveBeenCalled();

    // 浮层已关闭后再次点击：正常触发地图 onTap。
    gesture.pointerDown(3, 200, 300);
    gesture.pointerUp(3, 201, 300);
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('鼠标滚轮围绕光标位置缩放，且 attachMapGestures 清理函数正确解绑', () => {
    const camera = new MapCamera(viewport);
    const wheelListeners: ((e: WheelZoomEvent) => void)[] = [];
    const unsubscribe = vi.fn(() => {
      wheelListeners.length = 0;
    });
    const hitTarget = new Container();

    const detach = attachMapGestures(hitTarget, camera, {
      viewport: () => viewport,
      subscribeWheelZoom: (listener) => {
        wheelListeners.push(listener);
        return unsubscribe;
      },
    });

    expect(hitTarget.eventMode).toBe('static');
    expect(wheelListeners).toHaveLength(1);

    const cursor = { x: 140, y: 280 };
    const worldBefore = camera.screenToWorld(cursor.x, cursor.y);
    const zoomBefore = camera.getState().zoom;
    wheelListeners[0]?.({ x: cursor.x, y: cursor.y, deltaY: -200 });

    expect(camera.getState().zoom).toBeGreaterThan(zoomBefore);
    const worldAfter = camera.screenToWorld(cursor.x, cursor.y);
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 3);
    expect(worldAfter.y).toBeCloseTo(worldBefore.y, 3);

    detach();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('pointerCancel 与 isInteractionDisabled 中途进入禁用态时中止进行中拖拽并回弹，不误触发点选', () => {
    const camera = new MapCamera(viewport);
    let disabled = false;
    const onTap = vi.fn();
    const onPanEnd = vi.fn();
    const onDismissOverlay = vi.fn();
    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      isInteractionDisabled: () => disabled,
      onTap,
      onPanEnd,
      onDismissOverlay,
    });

    // 1. 按下后收到 pointerCancel：清空活跃指针且不触发点选
    gesture.pointerDown(1, 180, 300);
    gesture.pointerCancel(1);
    expect(gesture.getDebugSnapshot().activePointerCount).toBe(0);
    expect(onTap).not.toHaveBeenCalled();

    // 2. 拖拽进行中进入禁用态（如弹整屏或 N2 强提示）：move/up 立即 reset 并调用 releaseDrag
    const releaseSpy = vi.spyOn(camera, 'releaseDrag');
    gesture.pointerDown(2, 180, 300);
    gesture.pointerMove(2, 220, 300);
    expect(gesture.getDebugSnapshot().hasDragged).toBe(true);

    disabled = true;
    gesture.pointerMove(2, 260, 300);
    expect(gesture.getDebugSnapshot().activePointerCount).toBe(0);
    expect(gesture.getDebugSnapshot().hasDragged).toBe(false);
    expect(releaseSpy).toHaveBeenCalled();
    expect(onPanEnd).toHaveBeenCalledTimes(1);

    // 3. 禁用态下按压未拖动时的 pointerUp 也不触发点选
    disabled = false;
    gesture.pointerDown(3, 180, 300);
    disabled = true;
    gesture.pointerUp(3, 180, 300);
    expect(gesture.getDebugSnapshot().activePointerCount).toBe(0);
    expect(onTap).not.toHaveBeenCalled();

    // 4. cancelAll 在拖拽中正确中止并清理全部指针
    disabled = false;
    gesture.pointerDown(4, 150, 300);
    gesture.pointerDown(5, 250, 300);
    gesture.cancelAll();
    expect(gesture.getDebugSnapshot().activePointerCount).toBe(0);
    expect(gesture.getDebugSnapshot().hasDragged).toBe(false);
  });

  it('建造模式单指拖动触发画路回调且不平移镜头，画入 16px 边缘触发边缘自动平移，点选仍触发 onTap', () => {
    const camera = new MapCamera(viewport);
    const onStrokeStart = vi.fn();
    const onStrokeMove = vi.fn();
    const onStrokeEnd = vi.fn();
    const onStrokeCancel = vi.fn();
    const onEdgeAutoPan = vi.fn();
    const onTap = vi.fn();

    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      isBuildStrokeMode: () => true,
      onStrokeStart,
      onStrokeMove,
      onStrokeEnd,
      onStrokeCancel,
      onEdgeAutoPan,
      onTap,
    });

    // 1. 避开 16px 边缘按下并拖动超过 8px：进入画路态，相机保持不动。
    const worldBefore = camera.getState();
    gesture.pointerDown(1, 180, 300);
    gesture.pointerMove(1, 220, 300);
    expect(gesture.getDebugSnapshot().strokeActive).toBe(true);
    expect(onStrokeStart).toHaveBeenCalledTimes(1);
    expect(onStrokeMove).toHaveBeenCalledTimes(1);
    expect(camera.getState().worldX).toBe(worldBefore.worldX);

    // 2. 拖到右边缘 16px 内触发边缘自动平移事件，松手结束画路并停止边缘平移。
    gesture.pointerMove(1, viewport.width - 4, 300);
    expect(onEdgeAutoPan).toHaveBeenCalledWith(expect.objectContaining({ dirX: 1, dirY: 0 }));
    gesture.pointerUp(1, viewport.width - 4, 300);
    expect(onStrokeEnd).toHaveBeenCalledTimes(1);
    expect(onStrokeCancel).not.toHaveBeenCalled();
    expect(onTap).not.toHaveBeenCalled();
    expect(onEdgeAutoPan).toHaveBeenLastCalledWith(expect.objectContaining({ dirX: 0, dirY: 0 }));

    // 3. 在 16px 边缘防误触区内开始拖动不进入画路，防止与系统返回手势冲突。
    onStrokeStart.mockClear();
    gesture.pointerDown(2, EDGE_GUARD_PX - 4, 300);
    gesture.pointerMove(2, 60, 300);
    gesture.pointerUp(2, 60, 300);
    expect(onStrokeStart).not.toHaveBeenCalled();

    // 4. 建造模式下短按（<= 8px）仍触发 onTap（点新路口切换图标或拆除点选）。
    gesture.pointerDown(3, 180, 300);
    gesture.pointerUp(3, 183, 301);
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('建造模式画路途中第二根手指落下立即作废当前笔并无缝切为双指平移/捏合缩放', () => {
    const camera = new MapCamera(viewport);
    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.street);
    const onStrokeStart = vi.fn();
    const onStrokeMove = vi.fn();
    const onStrokeEnd = vi.fn();
    const onStrokeCancel = vi.fn();

    const gesture = createMapGestureState(camera, {
      viewport: () => viewport,
      isBuildStrokeMode: () => true,
      onStrokeStart,
      onStrokeMove,
      onStrokeEnd,
      onStrokeCancel,
    });

    // 第一指开始画路。
    gesture.pointerDown(1, 140, 400);
    gesture.pointerMove(1, 180, 400);
    expect(gesture.getDebugSnapshot().strokeActive).toBe(true);
    expect(onStrokeStart).toHaveBeenCalledTimes(1);

    // 画到一半第二指落下：立刻触发 onStrokeCancel 并退出画路态。
    const zoomBeforePinch = camera.getState().zoom;
    gesture.pointerDown(2, 260, 400);
    expect(onStrokeCancel).toHaveBeenCalledTimes(1);
    expect(gesture.getDebugSnapshot().strokeActive).toBe(false);

    // 两指张开即刻捏合缩放，且不触发 onStrokeEnd。
    gesture.pointerMove(1, 100, 400);
    gesture.pointerMove(2, 340, 400);
    expect(camera.getState().zoom).toBeGreaterThan(zoomBeforePinch);

    gesture.pointerUp(2, 340, 400);
    gesture.pointerUp(1, 100, 400);
    expect(onStrokeEnd).not.toHaveBeenCalled();
  });
});
