import type { EventSystem, ICanvas } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectTouches } from './touches';

type TouchListener = (event: WechatMinigame.OnTouchStartListenerResult) => void;

interface CapturedPointer {
  type: string;
  pointerId: number;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
  buttons: number;
  target: unknown;
}

function makeTouch(identifier: number, x: number, y: number): WechatMinigame.Touch {
  return {
    identifier,
    clientX: x,
    clientY: y,
    pageX: x,
    pageY: y,
  } as WechatMinigame.Touch;
}

function setupTouchHarness() {
  const listeners: Record<'start' | 'move' | 'end' | 'cancel', TouchListener | null> = {
    start: null,
    move: null,
    end: null,
    cancel: null,
  };

  const root = globalThis as unknown as Record<string, unknown>;
  root.wx = {
    onTouchStart: (cb: TouchListener) => {
      listeners.start = cb;
    },
    onTouchMove: (cb: TouchListener) => {
      listeners.move = cb;
    },
    onTouchEnd: (cb: TouchListener) => {
      listeners.end = cb;
    },
    onTouchCancel: (cb: TouchListener) => {
      listeners.cancel = cb;
    },
  };

  const canvasTarget = {} as ICanvas;
  const received: CapturedPointer[] = [];
  const cancelledOrder: string[] = [];
  const record = (event: PointerEvent) => {
    received.push({
      type: event.type,
      pointerId: event.pointerId,
      isPrimary: event.isPrimary,
      clientX: event.clientX,
      clientY: event.clientY,
      buttons: event.buttons,
      target: event.target,
    });
    if (event.type === 'pointerup' && event.target === null) {
      cancelledOrder.push(`upOutside:${String(event.pointerId)}`);
    }
  };

  const fakeEvents = {
    _onPointerDown: vi.fn(record),
    _onPointerMove: vi.fn(record),
    _onPointerUp: vi.fn(record),
  } as unknown as EventSystem;

  const cancelledIds: (number | null)[] = [];
  connectTouches(fakeEvents, canvasTarget, (pointerId) => {
    cancelledIds.push(pointerId);
    cancelledOrder.push(`cancel:${String(pointerId)}`);
  });

  return {
    canvasTarget,
    received,
    cancelledIds,
    cancelledOrder,
    emit(
      kind: 'start' | 'move' | 'end' | 'cancel',
      changedTouches: WechatMinigame.Touch[],
      touches: WechatMinigame.Touch[],
    ) {
      listeners[kind]?.({
        changedTouches,
        touches,
        timeStamp: 0,
      });
    },
  };
}

describe('微信多点触摸转发（connectTouches）', () => {
  afterEach(() => {
    const root = globalThis as unknown as Record<string, unknown>;
    delete root.wx;
    vi.clearAllMocks();
  });

  it('双指捏合期间首个按下手指始终保持 isPrimary=true，第二根手指为 isPrimary=false', () => {
    const h = setupTouchHarness();
    const f1 = makeTouch(1, 100, 200);
    const f2 = makeTouch(2, 220, 260);

    h.emit('start', [f1], [f1]);
    h.emit('start', [f2], [f1, f2]);
    h.emit('move', [makeTouch(1, 110, 210), makeTouch(2, 240, 280)], [f1, f2]);
    h.emit('end', [f2], [f1]);
    h.emit('move', [makeTouch(1, 120, 220)], [f1]);
    h.emit('end', [f1], []);

    expect(
      h.received.map((e) => ({
        type: e.type,
        pointerId: e.pointerId,
        isPrimary: e.isPrimary,
        clientX: e.clientX,
        clientY: e.clientY,
        buttons: e.buttons,
      })),
    ).toEqual([
      {
        type: 'pointerdown',
        pointerId: 1,
        isPrimary: true,
        clientX: 100,
        clientY: 200,
        buttons: 1,
      },
      {
        type: 'pointerdown',
        pointerId: 2,
        isPrimary: false,
        clientX: 220,
        clientY: 260,
        buttons: 1,
      },
      {
        type: 'pointermove',
        pointerId: 1,
        isPrimary: true,
        clientX: 110,
        clientY: 210,
        buttons: 1,
      },
      {
        type: 'pointermove',
        pointerId: 2,
        isPrimary: false,
        clientX: 240,
        clientY: 280,
        buttons: 1,
      },
      { type: 'pointerup', pointerId: 2, isPrimary: false, clientX: 220, clientY: 260, buttons: 0 },
      {
        type: 'pointermove',
        pointerId: 1,
        isPrimary: true,
        clientX: 120,
        clientY: 220,
        buttons: 1,
      },
      { type: 'pointerup', pointerId: 1, isPrimary: true, clientX: 100, clientY: 200, buttons: 0 },
    ]);
  });

  it('主手指先抬起后重置主指针，且第二根手指不会中途误变为主指针，直到下次新按下', () => {
    const h = setupTouchHarness();
    const f1 = makeTouch(10, 50, 50);
    const f2 = makeTouch(20, 150, 150);
    const f3 = makeTouch(30, 80, 90);

    h.emit('start', [f1], [f1]);
    h.emit('start', [f2], [f1, f2]);
    // 主手指 10 先抬起
    h.emit('end', [f1], [f2]);
    // 剩余手指 20 移动与抬起仍保持 isPrimary=false
    h.emit('move', [makeTouch(20, 160, 160)], [f2]);
    h.emit('end', [f2], []);
    // 新手指 30 按下成为新主指针
    h.emit('start', [f3], [f3]);

    expect(h.received.map((e) => [e.type, e.pointerId, e.isPrimary])).toEqual([
      ['pointerdown', 10, true],
      ['pointerdown', 20, false],
      ['pointerup', 10, true],
      ['pointermove', 20, false],
      ['pointerup', 20, false],
      ['pointerdown', 30, true],
    ]);
  });

  it('touchcancel 先通知 onPointerCancel 再以 target=null 走 pointerupoutside，并对残留活跃 ID 做兜底取消', () => {
    const h = setupTouchHarness();
    const f1 = makeTouch(7, 40, 60);
    const f2 = makeTouch(8, 140, 160);
    const f3 = makeTouch(9, 90, 110);

    h.emit('start', [f1], [f1]);
    h.emit('start', [f2], [f1, f2]);
    // changedTouches 仅报了 f1，但 touches 已清空 -> 残留活跃 ID 8 也必须兜底取消
    h.emit('cancel', [f1], []);
    h.emit('start', [f3], [f3]);

    expect(h.cancelledIds).toEqual([7, 8]);
    // 严格先回调 onPointerCancel，再以 target=null 通知 Pixi 释放按下态，防止误触点击
    expect(h.cancelledOrder).toEqual(['cancel:7', 'upOutside:7', 'cancel:8', 'upOutside:8']);

    const cancelUps = h.received.filter((e) => e.type === 'pointerup');
    expect(cancelUps).toHaveLength(2);
    expect(cancelUps[0]).toMatchObject({ pointerId: 7, isPrimary: true, target: null, buttons: 0 });
    expect(cancelUps[1]).toMatchObject({
      pointerId: 8,
      isPrimary: false,
      target: null,
      buttons: 0,
    });
    // 重置 primaryPointerId 后新按下手指 9 成为主指针且带正常画布 target
    expect(h.received[h.received.length - 1]).toMatchObject({
      type: 'pointerdown',
      pointerId: 9,
      isPrimary: true,
      target: h.canvasTarget,
    });
  });
});
