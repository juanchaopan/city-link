import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { buildMyCityGalleryShowcase, MY_CITY_GALLERY_SCREENS } from './my-city-showcase';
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

describe('我的城市、城市结束与账号效果页场景（K1/K2/J1/I3b/J2/J3/J4/S2）', () => {
  const terrain = createZoneShowcaseTerrain(false);

  it.each(MY_CITY_GALLERY_SCREENS)('场景 %s 能正常构造', (id) => {
    const view = buildMyCityGalleryShowcase(id, METRICS, terrain);
    expect(view.label).toBe(`gallery-screen-${id}`);
    view.destroy({ children: true });
  });

  it('K1、K2、K2-free 展示城市结束原因短语、日期人口与长按按钮文案', () => {
    const k1 = buildMyCityGalleryShowcase('K1', METRICS, terrain);
    const k1Texts = collectTexts(k1);
    expect(k1Texts).toContain('青川市结束了');
    expect(k1Texts).toContain('邻居的线头 7 天没接上');
    expect(k1Texts).toContain('2026-11-10 · Lv4 · 8,450 人');
    expect(k1Texts).toContain('开新城');
    expect(k1Texts).toContain('看历史城市');
    k1.destroy({ children: true });

    const k2 = buildMyCityGalleryShowcase('K2', METRICS, terrain);
    expect(collectTexts(k2)).toContain('▶ 按住结束');
    expect(collectTexts(k2)).toContain('按住约 1 秒，再看一次视频');
    k2.destroy({ children: true });

    const k2Free = buildMyCityGalleryShowcase('K2-free', METRICS, terrain);
    expect(collectTexts(k2Free)).toContain('按住结束');
    expect(collectTexts(k2Free)).toContain('按住就结束，不限次数');
    k2Free.destroy({ children: true });
  });

  it('J1、J1-empty 与 I3b 覆盖当前城、两座历史城、空态插画与只读参观条', () => {
    const j1 = buildMyCityGalleryShowcase('J1', METRICS, terrain);
    const j1Texts = collectTexts(j1);
    expect(j1Texts).toContain('青川市');
    expect(j1Texts).toContain('临江地区');
    expect(j1Texts).toContain('南屿');
    expect(j1Texts).toContain('石湾');
    expect(j1Texts).toContain('2026-09-12');
    expect(j1Texts).toContain('2026-07-30');
    j1.destroy({ children: true });

    const j1Empty = buildMyCityGalleryShowcase('J1-empty', METRICS, terrain);
    expect(collectTexts(j1Empty)).toContain('还没有结束过的城市');
    j1Empty.destroy({ children: true });

    const i3b = buildMyCityGalleryShowcase('I3b', METRICS, terrain);
    const i3bTexts = collectTexts(i3b);
    expect(i3bTexts).toContain('南屿 · Lv3');
    expect(i3bTexts).toContain('2026-09-12');
    i3b.destroy({ children: true });
  });

  it('J2、J2-paid、J3、J3-delete、J4 与 S2 完整呈现核心字段与浮层状态', () => {
    const j2 = buildMyCityGalleryShowcase('J2', METRICS, terrain);
    expect(collectTexts(j2)).toContain('改名 · 免费');
    j2.destroy({ children: true });

    const j2Paid = buildMyCityGalleryShowcase('J2-paid', METRICS, terrain);
    expect(collectTexts(j2Paid)).toContain('改名 · ¥5,000');
    j2Paid.destroy({ children: true });

    const j3 = buildMyCityGalleryShowcase('J3', METRICS, terrain);
    expect(findByLabel(j3, 'account-avatar-1')).not.toBeNull();
    expect(findByLabel(j3, 'account-avatar-12')).not.toBeNull();
    j3.destroy({ children: true });

    const j3Del = buildMyCityGalleryShowcase('J3-delete', METRICS, terrain);
    expect(findByLabel(j3Del, 'account-delete-confirm-modal')).not.toBeNull();
    expect(collectTexts(j3Del)).toContain('按住注销');
    j3Del.destroy({ children: true });

    const j4 = buildMyCityGalleryShowcase('J4', METRICS, terrain);
    expect(collectTexts(j4)).toContain('帮助 · 铁路与货运站');
    expect(collectTexts(j4)).toContain('货运站');
    j4.destroy({ children: true });

    const s2 = buildMyCityGalleryShowcase('S2', METRICS, terrain);
    const s2Texts = collectTexts(s2);
    expect(s2Texts).toContain('考拉的城市');
    expect(s2Texts).toContain('城市名要改一下');
    expect(s2Texts).toContain('免费改名');
    expect(findByLabel(s2, 'forced-rename-close')).toBeNull();
    s2.destroy({ children: true });
  });
});
