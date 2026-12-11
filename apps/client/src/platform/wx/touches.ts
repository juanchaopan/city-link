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
  target: ICanvas,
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

/** 把微信多点触摸事件转成 Pixi 事件系统能识别的指针事件，保持主指针标识稳定。 */
export function connectTouches(events: EventSystem, target: ICanvas): void {
  const entry = events as unknown as PointerEntryPoints;
  let primaryPointerId: number | null = null;

  const onTouchStart = (event: WechatMinigame.OnTouchStartListenerResult) => {
    for (const touch of event.changedTouches) {
      primaryPointerId ??= touch.identifier;
      const isPrimary = touch.identifier === primaryPointerId;
      entry._onPointerDown.call(events, toPointerEvent(touch, 'pointerdown', isPrimary, target));
    }
  };

  const onTouchMove = (event: WechatMinigame.OnTouchStartListenerResult) => {
    for (const touch of event.changedTouches) {
      const isPrimary = touch.identifier === primaryPointerId;
      entry._onPointerMove.call(events, toPointerEvent(touch, 'pointermove', isPrimary, target));
    }
  };

  const onTouchEndOrCancel = (event: WechatMinigame.OnTouchStartListenerResult) => {
    for (const touch of event.changedTouches) {
      const isPrimary = touch.identifier === primaryPointerId;
      entry._onPointerUp.call(events, toPointerEvent(touch, 'pointerup', isPrimary, target));
      if (touch.identifier === primaryPointerId) {
        primaryPointerId = null;
      }
    }
    if (event.touches.length === 0) {
      primaryPointerId = null;
    }
  };

  wx.onTouchStart(onTouchStart);
  wx.onTouchMove(onTouchMove);
  wx.onTouchEnd(onTouchEndOrCancel);
  wx.onTouchCancel(onTouchEndOrCancel);
}
