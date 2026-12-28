import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import {
  buildTradeGalleryShowcase,
  TRADE_GALLERY_SCREENS,
  type TradeGalleryScreenId,
} from './trade-showcase';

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

const EXPECTED_SIGNATURES: Record<
  TradeGalleryScreenId,
  {
    readonly requiredLabels: readonly string[];
    readonly requiredTexts: readonly string[];
    readonly forbiddenLabels?: readonly string[];
  }
> = {
  'D15-river-port': {
    requiredLabels: ['build-price-bubble', 'build-preview-confirm'],
    requiredTexts: ['¥12,000'],
  },
  'D15-intl-port': {
    requiredLabels: ['build-price-bubble', 'build-preview-confirm'],
    requiredTexts: ['¥55万'],
  },
  'D15-airport-upgrade': {
    requiredLabels: ['build-price-bubble', 'build-preview-confirm'],
    requiredTexts: ['升级差价 ¥30万'],
  },
  'E2-neighbor': {
    requiredLabels: [
      'workplace-bubble-content',
      'building-missing-channel-button',
      'building-inspect-traffic-button',
    ],
    requiredTexts: ['食品厂', '只卖本市'],
  },
  'E2-sold': {
    requiredLabels: ['workplace-bubble-content', 'building-inspect-traffic-button'],
    requiredTexts: ['食品厂', '销往云川地区'],
    forbiddenLabels: ['building-missing-channel-button'],
  },
  E10: {
    requiredLabels: ['hub-bubble-content', 'hub-bubble-toll-row'],
    requiredTexts: ['内河码头', '120', '45', '货/天', '+¥95/天'],
  },
  'E10-airport': {
    requiredLabels: ['hub-bubble-content', 'hub-bubble-toll-row'],
    requiredTexts: ['国际机场', '180', '65', '货/天', '+¥120/天'],
  },
  F7: {
    requiredLabels: [
      'service-view-root',
      'freight-tab-all',
      'freight-tab-highway',
      'freight-tab-rail',
      'freight-tab-waterway',
      'freight-tab-air',
    ],
    requiredTexts: ['货运 ▾', '全部'],
  },
};

function countButtons(node: Container): number {
  let count = node instanceof ButtonContainer ? 1 : 0;
  for (const child of node.children) {
    if ('children' in child) count += countButtons(child);
  }
  return count;
}

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('地区结算与货运效果页场景（#36）', () => {
  it.each(TRADE_GALLERY_SCREENS)('场景 %s 无错构建且核心 UI 元素就位', async (id) => {
    const view = await buildTradeGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);

    const spec = EXPECTED_SIGNATURES[id];
    for (const label of spec.requiredLabels) {
      const node = findByLabel(view, label);
      expect(node).not.toBeNull();
      expect(node?.visible).toBe(true);
    }
    for (const label of spec.forbiddenLabels ?? []) {
      expect(findByLabel(view, label)).toBeNull();
    }
    const texts = collectTexts(view);
    for (const expected of spec.requiredTexts) {
      expect(texts.some((t) => t.includes(expected))).toBe(true);
    }
    if (id === 'E10' || id === 'E10-airport') {
      const bubble = findByLabel(view, 'hub-bubble-content');
      expect(bubble).not.toBeNull();
      if (bubble) expect(countButtons(bubble)).toBe(0);
    }
    view.destroy({ children: true });
  });
});
