import type { EventSystem, ICanvas } from 'pixi.js';

type PointerHandler = (event: PointerEvent) => void;

interface PointerEntryPoints {
  _onPointerDown: PointerHandler;
  _onPointerMove: PointerHandler;
  _onPointerUp: PointerHandler;
}

function toPointerEvent(
  touch: WechatMinigame.Touch,
  type: string,
  primary: boolean,
  target: ICanvas | null,
) {
  return {
    type,
    pointerId: touch.identifier,
    pointerType: 'touch',
    isPrimary: primary,
    clientX: touch.clientX,
    clientY: touch.clientY,
    pageX: touch.clientX,
    pageY: touch.clientY,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    width: 1,
    height: 1,
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    movementX: 0,
    movementY: 0,
    composedPath: () => [],
    preventDefault: () => undefined,
    target,
    cancelable: false,
  } as unknown as PointerEvent;
}

function makeFallbackTouch(identifier: number): WechatMinigame.Touch {
  return {
    identifier,
    clientX: 0,
    clientY: 0,
    pageX: 0,
    pageY: 0,
  } as WechatMinigame.Touch;
}

interface TouchBridgeState {
  readonly events: EventSystem;
  readonly entry: PointerEntryPoints;
  readonly target: ICanvas;
  readonly activeTouchIds: Set<number>;
  readonly onPointerCancel?: (pointerId: number | null) => void;
  primaryPointerId: number | null;
}

function cancelSingleTouch(state: TouchBridgeState, touch: WechatMinigame.Touch): void {
  const isPrimary = touch.identifier === state.primaryPointerId;
  state.activeTouchIds.delete(touch.identifier);
  state.onPointerCancel?.(touch.identifier);
  state.entry._onPointerUp.call(state.events, toPointerEvent(touch, 'pointerup', isPrimary, null));
  if (isPrimary) {
    state.primaryPointerId = null;
  }
}

function cancelRemainingTouches(state: TouchBridgeState): boolean {
  const hadLeftover = state.activeTouchIds.size > 0;
  for (const id of Array.from(state.activeTouchIds)) {
    cancelSingleTouch(state, makeFallbackTouch(id));
  }
  state.primaryPointerId = null;
  return hadLeftover;
}

/** 把微信多点触摸事件转成 Pixi 事件系统能识别的指针事件，保持主指针标识稳定并正确处理取消事件。 */
export function connectTouches(
  events: EventSystem,
  target: ICanvas,
  onPointerCancel?: (pointerId: number | null) => void,
): void {
  const state: TouchBridgeState = {
    events,
    entry: events as unknown as PointerEntryPoints,
    target,
    activeTouchIds: new Set<number>(),
    onPointerCancel,
    primaryPointerId: null,
  };

  wx.onTouchStart((event) => {
    for (const touch of event.changedTouches) {
      state.activeTouchIds.add(touch.identifier);
      state.primaryPointerId ??= touch.identifier;
      const isPrimary = touch.identifier === state.primaryPointerId;
      state.entry._onPointerDown.call(
        events,
        toPointerEvent(touch, 'pointerdown', isPrimary, target),
      );
    }
  });

  wx.onTouchMove((event) => {
    for (const touch of event.changedTouches) {
      state.activeTouchIds.add(touch.identifier);
      const isPrimary = touch.identifier === state.primaryPointerId;
      state.entry._onPointerMove.call(
        events,
        toPointerEvent(touch, 'pointermove', isPrimary, target),
      );
    }
  });

  wx.onTouchEnd((event) => {
    for (const touch of event.changedTouches) {
      const isPrimary = touch.identifier === state.primaryPointerId;
      state.activeTouchIds.delete(touch.identifier);
      state.entry._onPointerUp.call(events, toPointerEvent(touch, 'pointerup', isPrimary, target));
      if (isPrimary) state.primaryPointerId = null;
    }
    if (event.touches.length === 0) {
      cancelRemainingTouches(state);
    }
  });

  wx.onTouchCancel((event) => {
    const hadChanged = event.changedTouches.length > 0;
    for (const touch of event.changedTouches) {
      cancelSingleTouch(state, touch);
    }
    if (event.touches.length === 0) {
      const hadLeftover = cancelRemainingTouches(state);
      if (!hadChanged && !hadLeftover) {
        onPointerCancel?.(null);
      }
    }
  });
}
