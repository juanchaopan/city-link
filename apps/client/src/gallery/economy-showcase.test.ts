import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { installMockCanvasAdapter } from '../ui/test-helpers';
import { buildEconomyGalleryShowcase, ECONOMY_GALLERY_SCREENS } from './economy-showcase';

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

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('经济、等级与站内信效果页场景', () => {
  it.each(ECONOMY_GALLERY_SCREENS)('场景 %s 能构造出来', (id) => {
    const view = buildEconomyGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });
});
