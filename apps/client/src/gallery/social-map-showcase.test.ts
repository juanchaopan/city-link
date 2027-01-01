import { createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installMockCanvasAdapter } from '../ui/test-helpers';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { buildSocialMapGalleryShowcase, SOCIAL_MAP_GALLERY_SCREENS } from './social-map-showcase';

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

function makeShowcaseTerrain(): TerrainData {
  const golden = createGoldenTestTerrain();
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 101,
      salt: 0,
      terrainScore: 85,
      mineralArea: 12,
      flags: { coastal: false, gateway: true, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface: golden.surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

describe('社交地图与参观效果页场景（#40）', () => {
  const terrain = makeShowcaseTerrain();

  for (const screenId of SOCIAL_MAP_GALLERY_SCREENS) {
    it(`场景 ${screenId} 能正常构造并挂载`, () => {
      const view = buildSocialMapGalleryShowcase(screenId, METRICS, terrain);
      expect(view.label).toBe(`gallery-screen-${screenId}`);
      expect(view.children.length).toBeGreaterThan(0);
      view.destroy({ children: true });
    });
  }
});
