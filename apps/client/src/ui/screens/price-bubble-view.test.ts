import { describe, expect, it } from 'vitest';
import { computePriceBubblePosition } from './price-bubble-view';

const SIZE = { width: 140, height: 40 };
const AREA = { width: 390, top: 100, bottom: 700 };

describe('造价气泡的位置', () => {
  it('放在指着的点上方，左右不出屏幕', () => {
    expect(computePriceBubblePosition(SIZE, { x: 200, y: 400 }, AREA)).toEqual({ x: 130, y: 334 });
    expect(computePriceBubblePosition(SIZE, { x: 5, y: 400 }, AREA).x).toBe(10);
    expect(computePriceBubblePosition(SIZE, { x: 385, y: 400 }, AREA).x).toBe(240);
  });

  it('上面放不下时放到下面', () => {
    expect(computePriceBubblePosition(SIZE, { x: 200, y: 130 }, AREA).y).toBe(154);
  });

  it('会挡住路口图标时挪到图标下面', () => {
    const keepClear = [
      { x: 200, y: 350 },
      { x: 60, y: 380 },
    ];
    const { y } = computePriceBubblePosition(SIZE, { x: 200, y: 400, keepClear }, AREA);
    expect(y).toBe(402);
  });

  it('图标不在气泡的位置上时不用挪', () => {
    const keepClear = [{ x: 330, y: 350 }];
    expect(computePriceBubblePosition(SIZE, { x: 200, y: 400, keepClear }, AREA).y).toBe(334);
  });

  it('图标下面也放不下时留在原处', () => {
    const keepClear = [
      { x: 200, y: 630 },
      { x: 200, y: 690 },
    ];
    expect(computePriceBubblePosition(SIZE, { x: 200, y: 690, keepClear }, AREA).y).toBe(624);
  });
});
