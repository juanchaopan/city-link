import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import {
  buildZoneGalleryShowcase,
  ZONE_GALLERY_SCREENS,
  type ZoneGalleryScreenId,
} from './zone-showcase';

const EXPECTED_SIGNATURES: Record<
  ZoneGalleryScreenId,
  { readonly requiredLabels: readonly string[]; readonly requiredTextSubstr?: string }
> = {
  D5: {
    requiredLabels: [
      'build-zone-density-row',
      'build-zone-demand-card',
      'build-price-bubble',
      'build-preview-confirm',
    ],
    requiredTextSubstr: '×',
  },
  E1: {
    requiredLabels: ['residential-bubble-content', 'building-inspect-traffic-button'],
    requiredTextSubstr: '多层公寓',
  },
  E2: {
    requiredLabels: [
      'workplace-bubble-content',
      'building-missing-channel-button',
      'building-inspect-traffic-button',
    ],
    requiredTextSubstr: '食品厂',
  },
  E6: {
    requiredLabels: ['farm-bubble-content', 'farm-bubble-output'],
    requiredTextSubstr: '稻田',
  },
  'E12-zone': {
    requiredLabels: ['empty-zone-bubble-content', 'empty-zone-bubble-title'],
    requiredTextSubstr: '住宅用地',
  },
  C3: {
    requiredLabels: ['population-mini-card', 'population-card-view-map'],
    requiredTextSubstr: '+32/小时',
  },
  F4: {
    requiredLabels: ['population-view-root', 'population-view-compact-card'],
    requiredTextSubstr: '人口岗位',
  },
  F4a: {
    requiredLabels: [
      'population-view-root',
      'population-view-compact-card',
      'population-view-edu-legend',
    ],
  },
  F4b: {
    requiredLabels: ['population-view-root', 'population-view-mall-legend'],
  },
};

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

describe('分区、楼宇与人口效果页 9 个确定性场景', () => {
  let cleanupCanvas: () => void;

  beforeAll(() => {
    cleanupCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    cleanupCanvas();
  });

  it.each(ZONE_GALLERY_SCREENS)('场景 %s 无错构建且核心 UI 元素就位', (id) => {
    const view = buildZoneGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);

    const spec = EXPECTED_SIGNATURES[id];
    for (const label of spec.requiredLabels) {
      const node = findByLabel(view, label);
      expect(node).not.toBeNull();
      expect(node?.visible).toBe(true);
    }
    if (spec.requiredTextSubstr) {
      const texts = collectTexts(view);
      expect(texts.some((t) => t.includes(spec.requiredTextSubstr ?? ''))).toBe(true);
    }
    view.destroy({ children: true });
  });
});
