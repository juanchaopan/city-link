import { createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import type { UiLayoutMetrics } from '../ui/screens/types';
import {
  BUILD_GALLERY_SCREENS,
  type BuildGalleryScreenId,
  buildRoadGalleryShowcase,
} from './build-showcase';

const EXPECTED_SIGNATURES: Record<
  BuildGalleryScreenId,
  { readonly requiredLabels: readonly string[]; readonly requiredTextSubstr?: string }
> = {
  D1: { requiredLabels: ['build-tray-root', 'build-tray-demolish'] },
  D2: { requiredLabels: ['build-tray-root'], requiredTextSubstr: '城里已有' },
  D3: { requiredLabels: ['build-price-bubble', 'build-preview-confirm'] },
  D4: { requiredLabels: ['build-price-bubble'], requiredTextSubstr: '匝道' },
  D7: {
    requiredLabels: ['build-undo-countdown-root', 'build-undo-button'],
    requiredTextSubstr: '7',
  },
  D8: { requiredLabels: ['construction-bubble-content', 'construction-cancel-hold-button'] },
  D9: {
    requiredLabels: ['demolish-bubble-content', 'demolish-confirm-button'],
    requiredTextSubstr: '拆',
  },
  D12: { requiredLabels: ['build-option-strip-highway-elev', 'build-option-strip-interchange'] },
  D15: { requiredLabels: ['build-price-bubble'], requiredTextSubstr: '含桥' },
  E3: {
    requiredLabels: ['road-inspect-bubble-content', 'road-inspect-flow-button'],
    requiredTextSubstr: '四车道',
  },
  E8: {
    requiredLabels: ['intersection-bubble-content', 'intersection-toggle-button'],
    requiredTextSubstr: '环岛',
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

function makeShowcaseBaseTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 1,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

describe('道路建造效果页 D 系列确定性场景', () => {
  let cleanupCanvas: () => void;

  beforeAll(() => {
    cleanupCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    cleanupCanvas();
  });

  it.each(BUILD_GALLERY_SCREENS)('场景 %s 无错构建且核心 UI 元素就位', (id) => {
    const terrain = makeShowcaseBaseTerrain();
    const view = buildRoadGalleryShowcase(id, METRICS, terrain);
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
