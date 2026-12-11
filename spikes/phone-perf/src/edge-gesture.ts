/**
 * 边缘手势实测覆盖层（C6）：
 * 在屏幕左右边缘绘制 0-8 / 8-16 / 16-24 / 24-32 逻辑像素标尺带，
 * 记录用户从边缘 16px 以内开始画线时是否收到 touchcancel 或触发系统返回（onHide）。
 */

import { Container, Graphics, Text } from 'pixi.js';
import type { ProbeEnv, RawTouchSample } from './env-types';
import { round2 } from './prng';

export interface EdgeStrokeRecord {
  side: 'left' | 'right' | 'center';
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  distanceFromEdgePx: number;
  within16px: boolean;
  moveCount: number;
  travelPx: number;
  cancelled: boolean;
  triggeredHide: boolean;
  durationMs: number;
}

export interface EdgeGestureReport {
  totalStrokes: number;
  within16pxCount: number;
  within16pxCancelledCount: number;
  within16pxHiddenCount: number;
  strokes: EdgeStrokeRecord[];
}

interface ActiveStroke {
  id: number;
  side: 'left' | 'right' | 'center';
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  distanceFromEdgePx: number;
  startTimeMs: number;
  moveCount: number;
  triggeredHide: boolean;
}

export class EdgeGestureOverlay {
  readonly container = new Container();
  private readonly rulerGfx = new Graphics();
  private readonly traceGfx = new Graphics();
  private readonly infoText: Text;
  private readonly strokes: EdgeStrokeRecord[] = [];
  private active: ActiveStroke | null = null;
  private enabled = false;

  constructor(private readonly env: ProbeEnv) {
    this.container.visible = false;
    this.container.addChild(this.rulerGfx);
    this.container.addChild(this.traceGfx);

    this.infoText = new Text({
      text: '',
      style: {
        fontFamily: 'sans-serif',
        fontSize: 13,
        fill: 0xf8fafc,
        wordWrap: true,
        wordWrapWidth: Math.max(220, env.viewport().width - 90),
      },
    });
    this.container.addChild(this.infoText);
    this.drawRulers();

    env.onRawTouch((sample) => this.handleTouch(sample));
    env.onHide(() => {
      if (this.enabled && this.active) {
        this.active.triggeredHide = true;
      }
    });
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.container.visible = on;
    if (on) {
      this.drawRulers();
      this.refreshText();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getReport(): EdgeGestureReport {
    const within = this.strokes.filter((s) => s.within16px);
    return {
      totalStrokes: this.strokes.length,
      within16pxCount: within.length,
      within16pxCancelledCount: within.filter((s) => s.cancelled).length,
      within16pxHiddenCount: within.filter((s) => s.triggeredHide).length,
      strokes: this.strokes,
    };
  }

  private drawRulers(): void {
    const { width, height } = this.env.viewport();
    const insets = this.env.safeInsets();
    const g = this.rulerGfx;
    g.clear();

    // 半透明背景便于看清标尺与画线
    g.rect(0, 0, width, height).fill({ color: 0x0f172a, alpha: 0.72 });

    // 左右 0-8（红）、8-16（橙）、16-24（黄）、24-32（绿）逻辑像素标尺带
    const bands: readonly [number, number, number][] = [
      [0, 8, 0xef4444],
      [8, 8, 0xf97316],
      [16, 8, 0xeab308],
      [24, 8, 0x22c55e],
    ];
    for (const [offset, w, color] of bands) {
      g.rect(offset, 0, w, height).fill({ color, alpha: 0.35 });
      g.rect(width - offset - w, 0, w, height).fill({ color, alpha: 0.35 });
    }
    // 16px 验收红线
    g.moveTo(16, 0).lineTo(16, height).stroke({ color: 0xfef08a, width: 1.5 });
    g.moveTo(width - 16, 0).lineTo(width - 16, height).stroke({ color: 0xfef08a, width: 1.5 });

    this.infoText.x = 44;
    this.infoText.y = Math.max(24, insets.top + 12);
    this.refreshText();
  }

  private handleTouch(sample: RawTouchSample): void {
    if (!this.enabled) return;
    const { width, height } = this.env.viewport();
    // 底部 96px 留给返回/复制按钮，不计入边缘手势测试轨迹
    if (sample.type === 'start' && sample.y > height - 110) return;

    if (sample.type === 'start') {
      const distLeft = sample.x;
      const distRight = width - sample.x;
      const side: 'left' | 'right' | 'center' =
        distLeft <= 32 ? 'left' : distRight <= 32 ? 'right' : 'center';
      const dist = side === 'left' ? distLeft : side === 'right' ? distRight : Math.min(distLeft, distRight);
      this.active = {
        id: sample.id,
        side,
        startX: sample.x,
        startY: sample.y,
        lastX: sample.x,
        lastY: sample.y,
        distanceFromEdgePx: round2(dist),
        startTimeMs: sample.timeMs,
        moveCount: 0,
        triggeredHide: false,
      };
      this.traceGfx.circle(sample.x, sample.y, 4).fill({ color: 0x38bdf8 });
      return;
    }

    if (!this.active || this.active.id !== sample.id) return;

    if (sample.type === 'move') {
      this.traceGfx
        .moveTo(this.active.lastX, this.active.lastY)
        .lineTo(sample.x, sample.y)
        .stroke({ color: this.active.distanceFromEdgePx <= 16 ? 0xfacc15 : 0x38bdf8, width: 3 });
      this.active.lastX = sample.x;
      this.active.lastY = sample.y;
      this.active.moveCount++;
      return;
    }

    if (sample.type === 'end' || sample.type === 'cancel') {
      const dx = sample.x - this.active.startX;
      const dy = sample.y - this.active.startY;
      this.strokes.push({
        side: this.active.side,
        startX: round2(this.active.startX),
        startY: round2(this.active.startY),
        endX: round2(sample.x),
        endY: round2(sample.y),
        distanceFromEdgePx: this.active.distanceFromEdgePx,
        within16px: this.active.distanceFromEdgePx <= 16,
        moveCount: this.active.moveCount,
        travelPx: round2(Math.hypot(dx, dy)),
        cancelled: sample.type === 'cancel',
        triggeredHide: this.active.triggeredHide,
        durationMs: round2(sample.timeMs - this.active.startTimeMs),
      });
      this.active = null;
      this.refreshText();
    }
  }

  private refreshText(): void {
    const rep = this.getReport();
    const recent = rep.strokes
      .slice(-5)
      .map(
        (s, idx) =>
          `${String(rep.strokes.length - Math.min(5, rep.strokes.length) + idx + 1)}. ${s.side} 距边 ${String(s.distanceFromEdgePx)}px | 滑 ${String(s.travelPx)}px (${String(s.moveCount)}点) | ${s.cancelled ? 'CANCEL!' : s.triggeredHide ? 'HIDE!' : 'OK'}`,
      )
      .join('\n');

    this.infoText.text =
      `【边缘手势实测 C6】\n` +
      `红=0~8px  橙=8~16px  黄=16~24px  绿=24~32px\n` +
      `请分别从屏幕左右红/橙区(≤16px)向中间拖动画线。\n` +
      `已测 ${String(rep.totalStrokes)} 次 | ≤16px: ${String(rep.within16pxCount)} 次 | 被拦截(cancel/hide): ${String(rep.within16pxCancelledCount)}/${String(rep.within16pxHiddenCount)}\n` +
      `${recent || '（尚未画线）'}`;
  }
}
