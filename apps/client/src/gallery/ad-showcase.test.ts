import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { AD_GALLERY_SCREENS, buildAdGalleryShowcase } from './ad-showcase';
import { createZoneShowcaseTerrain } from './zone-showcase';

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

function mustButton(root: Container, label: string): ButtonContainer {
  const node = findByLabel(root, label);
  if (!(node instanceof ButtonContainer)) {
    throw new Error(`找不到按钮：${label}`);
  }
  return node;
}

describe('激励视频与广告不可用直接领取效果页场景', () => {
  const terrain = createZoneShowcaseTerrain(false);

  it.each(AD_GALLERY_SCREENS)('场景 %s 能正常构造', (id) => {
    const view = buildAdGalleryShowcase(id, METRICS, terrain);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });

  it('B6a 展示顶部资金转圈、3 枚飞金币与 +¥3,600 飘字且资金保持原值', () => {
    const view = buildAdGalleryShowcase('B6a', METRICS, terrain);
    const spinner = findByLabel(view, 'city-money-pending-spinner');
    expect(spinner?.visible).toBe(true);
    expect(findByLabel(view, 'ad-pending-fx-coin-0')).not.toBeNull();
    expect(findByLabel(view, 'ad-pending-fx-coin-2')).not.toBeNull();
    const texts = collectTexts(view);
    expect(texts).toContain('48,203');
    expect(texts).toContain('+¥3,600');
    view.destroy({ children: true });
  });

  it('B6b 三态准确区分可用直接领取、用完灰态与点击转圈态', () => {
    const available = buildAdGalleryShowcase('B6b', METRICS, terrain);
    const availBtn = mustButton(available, 'economy-video-money-btn');
    expect(availBtn.enabled).toBe(true);
    expect(collectTexts(availBtn)).toContain('直接领取 ¥3,600 今天还剩 2 次');
    expect(collectTexts(availBtn).join('')).not.toContain('▶');
    available.destroy({ children: true });

    const exhausted = buildAdGalleryShowcase('B6b-exhausted', METRICS, terrain);
    const exBtn = mustButton(exhausted, 'economy-video-money-btn');
    expect(exBtn.enabled).toBe(false);
    expect(collectTexts(exBtn)).toContain('直接领取 今天还剩 0 次');
    exhausted.destroy({ children: true });

    const loading = buildAdGalleryShowcase('B6b-loading', METRICS, terrain);
    const loadBtn = mustButton(loading, 'economy-video-money-btn');
    expect(loadBtn.enabled).toBe(false);
    expect(collectTexts(loadBtn)).toContain('直接领取');
    loading.destroy({ children: true });
  });

  it('A1b-free 与 A1b-exhausted 分别展示剩余次数与用完灰态且不带 ▶', () => {
    const free = buildAdGalleryShowcase('A1b-free', METRICS, terrain);
    const freeBtn = mustButton(free, 'preview-reroll-btn');
    expect(freeBtn.enabled).toBe(true);
    expect(collectTexts(freeBtn)).toContain('换一个 今天还剩 2 次');
    expect(collectTexts(freeBtn).join('')).not.toContain('▶');
    free.destroy({ children: true });

    const exhausted = buildAdGalleryShowcase('A1b-exhausted', METRICS, terrain);
    const exBtn = mustButton(exhausted, 'preview-reroll-btn');
    expect(exBtn.enabled).toBe(false);
    expect(collectTexts(exBtn)).toContain('换一个 今天还剩 0 次');
    exhausted.destroy({ children: true });
  });
});
