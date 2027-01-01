import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { buildOnboardingGalleryShowcase, ONBOARDING_GALLERY_SCREENS } from './onboarding-showcase';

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

describe('新手引导与首次“去接上”效果页 8 个场景', () => {
  it.each(ONBOARDING_GALLERY_SCREENS)('场景 %s 能正常构造', async (id) => {
    const view = await buildOnboardingGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });

  it('A3 / 跳过确认 / A3c / A3b / 结束河船关键帧 / 首次接线头均包含预期 UI 元素与文案', async () => {
    const a3 = await buildOnboardingGalleryShowcase('onboarding-a3-step1', METRICS);
    expect(findByLabel(a3, 'onboarding-dimmed-scrim')).not.toBeNull();
    expect(findByLabel(a3, 'onboarding-guide-banner')).not.toBeNull();
    expect(findByLabel(a3, 'city-onboarding-skip-button')?.visible).toBe(true);
    expect(collectTexts(a3).join(' ')).toContain('先修一条路');
    a3.destroy({ children: true });

    const skip = await buildOnboardingGalleryShowcase('onboarding-a3-skip-confirm', METRICS);
    expect(findByLabel(skip, 'onboarding-skip-confirm-card')).not.toBeNull();
    expect(collectTexts(skip)).toContain('跳过新手引导?');
    expect(collectTexts(skip)).toContain('设置里可以重看');
    expect(collectTexts(skip)).toContain('接着学');
    skip.destroy({ children: true });

    const a3c = await buildOnboardingGalleryShowcase('onboarding-a3c-road-guide', METRICS);
    expect(findByLabel(a3c, 'onboarding-dimmed-scrim')).toBeNull();
    expect(findByLabel(a3c, 'onboarding-map-guide-graphics')).not.toBeNull();
    expect(findByLabel(a3c, 'onboarding-map-pointer')?.visible).toBe(true);
    expect(findByLabel(a3c, 'onboarding-build-skip-button')).not.toBeNull();
    expect(collectTexts(a3c).join(' ')).toContain('沿着虚线拖一条路');
    a3c.destroy({ children: true });

    const a3b = await buildOnboardingGalleryShowcase('onboarding-a3b-step5', METRICS);
    expect(findByLabel(a3b, 'onboarding-dimmed-scrim')).toBeNull();
    expect(findByLabel(a3b, 'onboarding-goal-chips')).not.toBeNull();
    expect(findByLabel(a3b, 'city-level-badge-glow')).not.toBeNull();
    expect(findByLabel(a3b, 'onboarding-hud-pointer')?.visible).toBe(true);
    a3b.destroy({ children: true });

    for (const id of [
      'onboarding-outro-k0',
      'onboarding-outro-k5',
      'onboarding-outro-k10',
    ] as const) {
      const outro = await buildOnboardingGalleryShowcase(id, METRICS);
      expect(findByLabel(outro, 'onboarding-outro-boat')).not.toBeNull();
      expect(findByLabel(outro, 'onboarding-guide-banner')).toBeNull();
      expect(collectTexts(outro)).toContain('Lv2');
      expect(findByLabel(outro, 'city-dock-new-star')).not.toBeNull();
      outro.destroy({ children: true });
    }

    const firstConn = await buildOnboardingGalleryShowcase('onboarding-first-connect', METRICS);
    expect(findByLabel(firstConn, 'onboarding-first-connect-g2_button')).not.toBeNull();
    expect(findByLabel(firstConn, 'onboarding-first-connect-pointer')?.visible).toBe(true);
    expect(collectTexts(firstConn)).toContain('第一次接线头：点“去接上”拿起对应工具连上邻居');
    firstConn.destroy({ children: true });
  });
});
