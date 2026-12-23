/** 底部的 10 秒撤销倒数按钮（D7）；退出建造模式以后，倒数结束前仍然留着。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ActiveUndoInfo } from '../../game/build-controller';
import { createText } from '../text';
import { tokens } from '../tokens';
import { stopPointerDown } from './bubble-parts';
import { computeCityDockTopY } from './city-dock';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, size, space } = tokens;

const PILL_WIDTH = 132;
const PILL_HEIGHT = 46;
const PIE_RADIUS = 14;
const PIE_X = 26;

export interface UndoCountdownHandle {
  readonly view: Container;
  update(undo: ActiveUndoInfo | null, bottomOffsetY?: number): void;
  destroy(): void;
}

function drawCountdownPie(g: Graphics, ratio: number): void {
  const cy = PILL_HEIGHT / 2;
  g.clear();
  g.circle(PIE_X, cy, PIE_RADIUS)
    .fill(color.navyDark)
    .stroke({ color: color.navyBorder, width: 1.5 });
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped > 0) {
    const start = -Math.PI / 2;
    const end = start + Math.PI * 2 * clamped;
    g.moveTo(PIE_X, cy)
      .arc(PIE_X, cy, PIE_RADIUS - 1.5, start, end)
      .lineTo(PIE_X, cy)
      .fill(color.gold);
  }
  g.circle(PIE_X, cy, PIE_RADIUS - 4.5)
    .fill(color.navyDark)
    .stroke({ color: color.navyBorder, width: 0.8 });
}

function buildPillVisual(): {
  readonly visual: Container;
  readonly pie: Graphics;
  readonly secondsText: ReturnType<typeof createText>;
} {
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 2, PILL_WIDTH, PILL_HEIGHT, PILL_HEIGHT / 2)
      .fill({ color: color.scrim, alpha: 0.34 })
      .roundRect(0, 0, PILL_WIDTH, PILL_HEIGHT, PILL_HEIGHT / 2)
      .fill({ color: color.navy, alpha: 0.96 })
      .stroke({ color: color.gold, width: 2.2 }),
  );
  const pie = new Graphics();
  const secondsText = createText(
    '10',
    {
      fill: color.textPrimary,
      fontSize: fontSize.caption,
      fontWeight: 'bold',
      stroke: { color: color.navyDark, width: 2 },
    },
    false,
  );
  secondsText.label = 'build-undo-seconds-text';
  secondsText.anchor.set(0.5, 0.5);
  secondsText.position.set(PIE_X, PILL_HEIGHT / 2);
  const labelText = createText(
    '撤销',
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  labelText.anchor.set(0, 0.5);
  labelText.position.set(54, PILL_HEIGHT / 2);
  visual.addChild(pie, secondsText, labelText);
  return { visual, pie, secondsText };
}

/** 创建撤销倒数按钮。 */
export function createUndoCountdownButton(
  metrics: UiLayoutMetrics,
  onUndo: () => void,
): UndoCountdownHandle {
  const view = new Container();
  view.label = 'build-undo-countdown-root';
  view.visible = false;

  const { visual, pie, secondsText } = buildPillVisual();
  const button = new ButtonContainer(visual);
  button.label = 'build-undo-button';
  button.hitArea = new Rectangle(0, 0, PILL_WIDTH, Math.max(size.minTouch, PILL_HEIGHT));
  stopPointerDown(button);
  button.onPress.connect(() => {
    onUndo();
  });
  view.addChild(button);

  const centerX = Math.round((metrics.width - PILL_WIDTH) / 2);
  button.position.set(centerX, computeCityDockTopY(metrics) - PILL_HEIGHT - space.m);

  return {
    view,
    update(undo, bottomOffsetY) {
      if (!undo || undo.remainingMs <= 0) {
        view.visible = false;
        return;
      }
      view.visible = true;
      drawCountdownPie(pie, undo.remainingMs / Math.max(1, undo.totalWindowMs));
      secondsText.text = String(Math.max(1, Math.ceil(undo.remainingMs / 1_000)));
      const defaultY = metrics.height - metrics.bottom - PILL_HEIGHT - space.l;
      button.position.set(centerX, Math.round(bottomOffsetY ?? defaultY));
    },
    destroy() {
      view.destroy({ children: true });
    },
  };
}
