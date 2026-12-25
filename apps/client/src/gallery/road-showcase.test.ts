import { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROAD_SHAPES } from '../render/road-test-kit';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, installMockCanvasAdapter } from '../ui/test-helpers';
import { ROAD_GALLERY_SCREENS, ROAD_SHEETS, type RoadGalleryScreenId } from './road-sheets';
import { buildRoadSheetShowcase } from './road-showcase';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 0,
  bottom: 0,
  capsuleRight: 0,
  capsuleTop: 0,
  capsuleBottom: 0,
  safeAreaTop: 0,
};
/** 一张图要建十来座城，和别的测试抢处理器时比默认时限长。 */
const SHEET_TIMEOUT_MS = 30_000;

const listTitles = (id: RoadGalleryScreenId): string[] =>
  ROAD_SHEETS[id].cells.map(({ title }) => title);

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('道路效果页场景', () => {
  it('两张形状图合起来正好是设计图上的 20 种路口', () => {
    const titles = [...listTitles('road-shapes-1'), ...listTitles('road-shapes-2')];
    expect(titles).toEqual(ROAD_SHAPES.map(({ name }) => name));
    expect(titles).toHaveLength(20);
  });

  it('周期图有两车道和四车道各 6 个时刻', () => {
    const titles = listTitles('road-cycle');
    expect(titles.filter((title) => title.startsWith('两车道'))).toHaveLength(6);
    expect(titles.filter((title) => title.startsWith('四车道'))).toHaveLength(6);
  });

  it.each(ROAD_GALLERY_SCREENS)(
    '%s 的每张小图都在画面里，互不重叠',
    (id) => {
      let captured = 0;
      const view = buildRoadSheetShowcase(id, METRICS, (cell, { width, height }) => {
        captured += cell.children.length;
        expect(width).toBeGreaterThan(150);
        expect(height).toBeGreaterThan(130);
        return new Container();
      });
      const titles = listTitles(id);
      expect(view.label).toBe(`gallery-screen-${id}`);
      expect(collectTexts(view)).toEqual(titles);
      expect(captured).toBe(titles.length);
      const places = view.children.map(({ x, y }) => `${String(x)},${String(y)}`);
      expect(new Set(places).size).toBe(titles.length);
      for (const { x, y } of view.children) {
        expect(x).toBeLessThan(METRICS.width);
        expect(y).toBeLessThan(METRICS.height);
      }
    },
    SHEET_TIMEOUT_MS,
  );
});
