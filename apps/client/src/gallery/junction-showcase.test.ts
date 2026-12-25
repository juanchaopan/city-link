import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, installMockCanvasAdapter } from '../ui/test-helpers';
import {
  buildJunctionGalleryShowcase,
  JUNCTION_GALLERY_SCREENS,
  type JunctionGalleryScreenId,
} from './junction-showcase';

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

/** 每个场景里一定看得到的字。 */
const EXPECTED_TEXT: Readonly<Record<JunctionGalleryScreenId, RegExp>> = {
  'D3-roundabout': /🏠 ×\d+ {2}👥 \d+/,
  'D3-roundabout-unfit': /¥/,
  'D3-on-roundabout': /此处是环岛，先换成红绿灯/,
  'D7-junction': /撤销/,
  'D8-junction': /路口换环岛/,
  'E8-buildings': /拆 \d+ 栋楼，搬走 \d+ 人/,
  'E8-unfit': /旁边有公共建筑，放不下/,
  'E8-roundabout': /换成 红绿灯 · ¥100/,
  'E8-no-money': /换成 环岛 · ¥600/,
  'F1-roundabout': /交通/,
  'F1-roundabout-bus': /交通/,
};

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('路口效果页场景', () => {
  it.each(JUNCTION_GALLERY_SCREENS)('场景 %s 能构造出来', (id) => {
    const view = buildJunctionGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    expect(collectTexts(view).join('\n')).toMatch(EXPECTED_TEXT[id]);
    view.destroy({ children: true });
  });
});
