import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installMockCanvasAdapter } from '../ui/test-helpers';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildTransportGalleryShowcase, TRANSPORT_GALLERY_SCREENS } from './transport-showcase';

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

describe('交通效果页场景', () => {
  it.each(TRANSPORT_GALLERY_SCREENS)('场景 %s 能构造出来', (id) => {
    const view = buildTransportGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });
});
