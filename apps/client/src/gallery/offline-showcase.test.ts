import { ButtonContainer } from '@pixi/ui';
import type { Container } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MINUS_SIGN } from '../ui/format';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { buildOfflineGalleryShowcase, OFFLINE_GALLERY_SCREENS } from './offline-showcase';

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

describe('离线回来效果页场景（B2、B2a–B2f）', () => {
  it.each(OFFLINE_GALLERY_SCREENS)('场景 %s 能正常构造', (id) => {
    const view = buildOfflineGalleryShowcase(id, METRICS);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });

  it('B2a 显示 62% 补算进度条且置灰底部三钮与右侧信封/我的城市', () => {
    const view = buildOfflineGalleryShowcase('B2a', METRICS);
    const bar = findByLabel(view, 'offline-catchup-bar');
    expect(bar?.visible).toBe(true);
    const barTexts = bar ? collectTexts(bar) : [];
    expect(barTexts).toContain('城市正在赶上来');
    expect(barTexts).toContain('62%');

    for (const btnLabel of [
      'city-dock-build',
      'city-dock-view',
      'city-dock-region',
      'city-mail-button',
      'city-my-cities-button',
    ]) {
      expect(mustButton(view, btnLabel).enabled).toBe(false);
    }
    expect(mustButton(view, 'city-dock-overview').enabled).toBe(true);
    view.destroy({ children: true });
  });

  it('B2 / B2b / B2c / B2d / B2e 五张卡片字段与按钮状态完全匹配设计稿', () => {
    const b2 = buildOfflineGalleryShowcase('B2', METRICS);
    const b2Texts = collectTexts(b2);
    expect(b2Texts).toContain('欢迎回来');
    expect(b2Texts).toContain('离开了 9 时 30 分');
    expect(b2Texts).toContain('只补算 8 小时');
    expect(b2Texts).toContain('¥3,640');
    expect(b2Texts).toContain(`维护费 ${MINUS_SIGN}¥1,120`);
    expect(b2Texts).toContain('过路费 +¥420 已到账');
    expect(mustButton(b2, 'offline-card-double-btn').enabled).toBe(true);
    expect(mustButton(b2, 'offline-card-extend-btn').enabled).toBe(true);
    expect(collectTexts(mustButton(b2, 'offline-card-extend-btn'))).toContain('延长 1 时 30 分');
    expect(mustButton(b2, 'offline-card-collect-btn').enabled).toBe(true);
    b2.destroy({ children: true });

    const b2b = buildOfflineGalleryShowcase('B2b', METRICS);
    const b2bTexts = collectTexts(b2b);
    expect(b2bTexts).toContain('欢迎回来');
    expect(b2bTexts).toContain('离开了 3 时 12 分');
    expect(b2bTexts).toContain('¥1,280');
    expect(b2bTexts).toContain(`维护费 ${MINUS_SIGN}¥410`);
    expect(findByLabel(b2b, 'offline-card-freeze-tag')).toBeNull();
    expect(findByLabel(b2b, 'offline-card-tolls')).toBeNull();
    expect(findByLabel(b2b, 'offline-card-extend-btn')).toBeNull();
    expect(mustButton(b2b, 'offline-card-double-btn').enabled).toBe(true);
    b2b.destroy({ children: true });

    const b2c = buildOfflineGalleryShowcase('B2c', METRICS);
    expect(collectTexts(b2c)).toContain('¥7,280');
    expect(findByLabel(b2c, 'offline-card-double-stamp')).not.toBeNull();
    expect(findByLabel(b2c, 'offline-card-double-btn')).toBeNull();
    expect(mustButton(b2c, 'offline-card-extend-btn').enabled).toBe(true);
    b2c.destroy({ children: true });

    const b2d = buildOfflineGalleryShowcase('B2d', METRICS);
    const dDouble = mustButton(b2d, 'offline-card-double-btn');
    const dExtend = mustButton(b2d, 'offline-card-extend-btn');
    expect(dDouble.enabled).toBe(true);
    expect(collectTexts(dDouble)).toContain('直接翻倍');
    expect(collectTexts(dDouble)).toContain('今天还剩 2 次');
    expect(dExtend.enabled).toBe(false);
    expect(collectTexts(dExtend)).toContain('直接延长 1 时 30 分');
    expect(collectTexts(dExtend)).toContain('今天还剩 0 次');
    b2d.destroy({ children: true });

    const b2e = buildOfflineGalleryShowcase('B2e', METRICS);
    const b2eTexts = collectTexts(b2e);
    expect(b2eTexts).toContain('网络恢复了');
    expect(b2eTexts).toContain('断网了 20 分');
    expect(b2eTexts).toContain('¥152');
    expect(b2eTexts).toContain(`维护费 ${MINUS_SIGN}¥47`);
    expect(findByLabel(b2e, 'offline-card-freeze-tag')).toBeNull();
    b2e.destroy({ children: true });
  });

  it('B2f 展示飞金币、+¥2,940 净额飘字与升星闪光且不显示卡片', () => {
    const view = buildOfflineGalleryShowcase('B2f', METRICS);
    expect(findByLabel(view, 'offline-return-card-panel')).toBeNull();
    const fxLayer = findByLabel(view, 'offline-collect-fx-layer');
    expect(fxLayer?.visible).toBe(true);
    expect(findByLabel(view, 'offline-collect-fx-coin-0')?.visible).toBe(true);
    expect(findByLabel(view, 'offline-collect-fx-stars')).not.toBeNull();
    const texts = collectTexts(view);
    expect(texts).toContain('+¥2,940');
    expect(texts).toContain('48,203');
    view.destroy({ children: true });
  });
});
