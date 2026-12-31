/** 按住 1 秒才生效的红色按钮：取消工程（D8）和拆线路（E9）共用。 */

import { Container, type FederatedPointerEvent, Graphics, Rectangle } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';

const { color, fontSize, radius, size } = tokens;

/** 要按住多久（毫秒）。 */
export const HOLD_CONFIRM_DURATION_MS = 1_000;

const HEIGHT = size.minTouch;
const BEVEL = 3;

export interface HoldButtonOptions {
  /** 节点名。 */
  readonly name: string;
  readonly text: string;
  readonly width: number;
  /** 一开始填满多少，0 到 1；效果页定格用。 */
  readonly initialProgress?: number;
  readonly disabled?: boolean;
  readonly onConfirmed: () => void;
}

export interface HoldButtonHandle {
  readonly view: Container;
  step(deltaMs: number): void;
  setText(text: string): void;
  cancelHold(): void;
  resetHold(): void;
  getHoldProgress(): number;
}

function drawHoldButton(g: Graphics, width: number, progress: number, disabled: boolean): void {
  const bodyH = HEIGHT - BEVEL;
  const border = disabled ? color.grayBorder : color.dangerBorder;
  g.clear();
  g.roundRect(0, BEVEL, width, bodyH, radius.m).fill(border);
  g.roundRect(0, 0, width, bodyH, radius.m)
    .fill(disabled ? color.gray : color.dangerLight)
    .stroke({ color: border, width: 1.8 });

  const innerW = Math.round((width - 4) * progress);
  if (innerW > 2) {
    g.roundRect(2, 2, innerW, bodyH - 4, Math.max(4, radius.m - 2)).fill(color.danger);
  }
  g.roundRect(4, 3, Math.max(0, width - 8), Math.max(6, bodyH * 0.34), radius.s).fill({
    color: color.textPrimary,
    alpha: 0.22,
  });
}

/** 一次按住的进度；触发以后停在填满的样子，不会再触发。 */
class HoldProgress {
  private elapsedMs: number;
  private pointerId: number | null = null;
  private isTriggered = false;
  private readonly redraw: (progress: number) => void;
  private readonly onConfirmed: () => void;

  constructor(initialMs: number, redraw: (progress: number) => void, onConfirmed: () => void) {
    this.elapsedMs = initialMs;
    this.redraw = redraw;
    this.onConfirmed = onConfirmed;
  }

  get ratio(): number {
    return this.elapsedMs / HOLD_CONFIRM_DURATION_MS;
  }

  begin(pointerId: number): void {
    if (this.isTriggered || this.pointerId !== null) return;
    this.pointerId = pointerId;
    this.setElapsed(0);
  }

  end(pointerId: number): void {
    if (this.pointerId === pointerId) this.cancel();
  }

  cancel(): void {
    this.pointerId = null;
    if (!this.isTriggered) this.setElapsed(0);
  }

  reset(): void {
    this.pointerId = null;
    this.isTriggered = false;
    this.setElapsed(0);
  }

  step(deltaMs: number): void {
    if (this.pointerId === null || this.isTriggered) return;
    this.setElapsed(Math.min(HOLD_CONFIRM_DURATION_MS, this.elapsedMs + Math.max(0, deltaMs)));
    if (this.elapsedMs < HOLD_CONFIRM_DURATION_MS) return;
    this.pointerId = null;
    this.isTriggered = true;
    this.onConfirmed();
  }

  private setElapsed(elapsedMs: number): void {
    this.elapsedMs = elapsedMs;
    this.redraw(this.ratio);
  }
}

function bindHoldEvents(view: Container, hold: HoldProgress): void {
  view.on('pointerdown', (event: FederatedPointerEvent) => {
    event.stopPropagation();
    hold.begin(event.pointerId);
  });
  const onEnd = (event: FederatedPointerEvent) => {
    hold.end(event.pointerId);
  };
  view.on('pointerup', onEnd);
  view.on('pointerupoutside', onEnd);
  view.on('pointercancel', onEnd);
  view.on('pointerout', onEnd);
  view.on('pointerleave', onEnd);
}

/** 创建按住确认的按钮；变灰时仍挡住点击，但按不动。 */
export function createHoldButton(options: HoldButtonOptions): HoldButtonHandle {
  const { width, disabled = false } = options;
  const view = new Container();
  view.label = options.name;
  const background = new Graphics();
  const label = createText(
    options.text,
    { fill: color.textPrimary, fontSize: fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.anchor.set(0.5, 0.5);
  label.position.set(width / 2, (HEIGHT - BEVEL) / 2);
  view.addChild(background, label);
  view.eventMode = 'static';
  view.hitArea = new Rectangle(0, 0, width, HEIGHT);

  const redraw = (progress: number) => {
    drawHoldButton(background, width, progress, disabled);
  };
  const initialProgress = Math.max(0, Math.min(1, options.initialProgress ?? 0));
  const hold = new HoldProgress(
    initialProgress * HOLD_CONFIRM_DURATION_MS,
    redraw,
    options.onConfirmed,
  );
  redraw(initialProgress);
  if (disabled) {
    view.on('pointerdown', (event) => {
      event.stopPropagation();
    });
  } else {
    bindHoldEvents(view, hold);
  }

  return {
    view,
    step: (deltaMs) => {
      hold.step(deltaMs);
    },
    setText: (text) => {
      if (label.text !== text) label.text = text;
    },
    cancelHold: () => {
      hold.cancel();
    },
    resetHold: () => {
      hold.reset();
    },
    getHoldProgress: () => hold.ratio,
  };
}
