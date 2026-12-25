import { tileIndexOf } from '@city-link/sim';
import type { Rectangle } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GALLERY_FIXED_TIME } from '../../gallery/fixtures';
import { createTransportCity, type TilePoint } from '../../gallery/transport-city';
import { TILE_H } from '../../render/map-camera';
import { BUBBLE_ANCHOR_GAP, BUBBLE_ARROW_SIZE, computeBubblePosition } from '../overlay';
import { findByLabel, installMockCanvasAdapter } from '../test-helpers';
import type { UiLayoutMetrics } from './types';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};
const SCREEN_MIDDLE = METRICS.height / 2;
const JUNCTION: TilePoint = [26, 60];
const PLAIN_ROAD: TilePoint = [29, 60];
/** 环岛占地是 5×5 格，菱形的顶角离中心 2.5 格。 */
const FOOTPRINT_REACH = 2.5 * TILE_H;
const TIP_LENGTH = BUBBLE_ANCHOR_GAP + BUBBLE_ARROW_SIZE;

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

interface OpenOptions {
  readonly zoom: number;
  /** 镜头对着路口往画面下方多少格的地方，路口就靠上这么多格。 */
  readonly below?: number;
  readonly isConverting?: boolean;
}

/** 点开一格的气泡，返回气泡卡片在屏幕上的上下边。 */
function openBubble([x, y]: TilePoint, { zoom, below = 0, isConverting }: OpenOptions) {
  const city = createTransportCity({ metrics: METRICS });
  if (isConverting) {
    city.controller.toggleBuiltIntersectionKind(tileIndexOf(x, y), GALLERY_FIXED_TIME - 15_000);
  }
  const screen = city.mount({ focus: [x + below, y + below], zoom });
  expect(screen.buildHost?.openInspectBubbleAtTile(tileIndexOf(x, y))).toBe(true);
  const card = findByLabel(screen.view, 'bubble-overlay')?.children[0];
  if (!card) throw new Error('气泡没有打开');
  const { height } = card.hitArea as Rectangle;
  const top = card.y - height / 2;
  screen.destroy();
  return { top, bottom: top + height };
}

describe('气泡不挡锚点四周', () => {
  const size = { width: 200, height: 100 };
  const viewport = { width: 390, height: 844 };

  it('上方放得下时抬高，放不下时翻到下方，也让开同样的距离', () => {
    const above = computeBubblePosition({ x: 195, y: 400 }, size, viewport, 80, 60);
    expect(above).toMatchObject({ placement: 'above', y: 400 - 60 - TIP_LENGTH - size.height });
    const below = computeBubblePosition({ x: 195, y: 250 }, size, viewport, 80, 60);
    expect(below).toMatchObject({ placement: 'below', y: 250 + 60 + TIP_LENGTH });
  });

  it('要让开的地方超出屏幕，锚点还在屏幕里，气泡不消失', () => {
    const placement = computeBubblePosition({ x: 195, y: 20 }, size, viewport, 80, 60);
    expect(placement.outOfView).toBe(false);
  });
});

describe('路口气泡停在环岛占地的外面', () => {
  it.each([0.85, 1.5])('缩放 %s：路口气泡的尖角指着占地的顶角', (zoom) => {
    const { bottom } = openBubble(JUNCTION, { zoom });
    expect(SCREEN_MIDDLE - bottom).toBeCloseTo(FOOTPRINT_REACH * zoom + TIP_LENGTH, -1);
  });

  it('换环岛的工地气泡也让开占地', () => {
    const { bottom } = openBubble(JUNCTION, { zoom: 1.5, isConverting: true });
    expect(SCREEN_MIDDLE - bottom).toBeCloseTo(FOOTPRINT_REACH * 1.5 + TIP_LENGTH, -1);
  });

  it('路口靠近屏幕上方时翻到占地下面', () => {
    const below = 14;
    const { top } = openBubble(JUNCTION, { zoom: 1, below });
    const center = SCREEN_MIDDLE - below * TILE_H;
    expect(top - center).toBeCloseTo(FOOTPRINT_REACH + TIP_LENGTH, -1);
  });

  it('普通路的气泡贴着点的那一格', () => {
    const { bottom } = openBubble(PLAIN_ROAD, { zoom: 1.5 });
    expect(SCREEN_MIDDLE - bottom).toBeCloseTo(TIP_LENGTH, -1);
  });
});
