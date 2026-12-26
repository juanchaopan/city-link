import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { installMockCanvasAdapter } from '../ui/test-helpers';
import { BORDER_GALLERY_SCREENS, buildBorderGalleryShowcase } from './border-showcase';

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

describe('邻居和线头效果页场景（#35）', () => {
  it.each(BORDER_GALLERY_SCREENS)('场景 %s 能构造出来', async (id) => {
    const view = await buildBorderGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });
});
