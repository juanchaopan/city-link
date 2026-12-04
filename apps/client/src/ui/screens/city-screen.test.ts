import { splitGraphemes } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { computeCityHudPlateLayout, truncateTextToWidth } from './city-screen';
import type { UiLayoutMetrics } from './types';

function approxMeasurePx(text: string): number {
  let width = 0;
  for (const ch of splitGraphemes(text)) {
    // 汉字与表情按 16px，ASCII 字母/数字按 9px，省略号按 12px 估算。
    if (ch === '…') {
      width += 12;
    } else if (/^[\u0020-\u007e]$/.test(ch)) {
      width += 9;
    } else {
      width += 16;
    }
  }
  return width;
}

describe('1 级空城顶栏 HUD 布局与长名截断（COR-16）', () => {
  it('topY 位于微信胶囊下方时不再扣除 capsuleRight，保证 375px 竖屏有充足名牌宽度', () => {
    const wxMetrics: UiLayoutMetrics = {
      width: 375,
      height: 812,
      top: 80,
      bottom: 34,
      capsuleRight: 95,
      capsuleTop: 48,
      capsuleBottom: 80,
    };

    const layout = computeCityHudPlateLayout(wxMetrics, { sproutWidth: 70, hasOffline: false });
    expect(layout.topY).toBeGreaterThanOrEqual(wxMetrics.capsuleBottom);
    expect(layout.plateW).toBe(313);
    expect(layout.nameMaxWidth).toBe(313 - 14 - 8 - 8 - 70);
  });

  it('当顶栏与胶囊同行时正确避让 capsuleRight，但仍优先保留保护期嫩芽标与断网图标空间', () => {
    const tightMetrics: UiLayoutMetrics = {
      width: 375,
      height: 667,
      top: 20,
      bottom: 0,
      capsuleRight: 95,
      capsuleTop: 24,
      capsuleBottom: 56,
    };

    const layout = computeCityHudPlateLayout(tightMetrics, { sproutWidth: 70, hasOffline: true });
    expect(layout.topY).toBeLessThan(tightMetrics.capsuleBottom);
    expect(layout.plateW).toBe(375 - 10 - (95 + 8) - 42);
    // 名牌左内边距 + 城市名最大宽度 + 嫩芽标 + 间距 + 断网图标 + 右内边距 不超过名牌总宽。
    const usedWidth = 14 + layout.nameMaxWidth + 8 + 70 + 6 + 20 + 8;
    expect(usedWidth).toBeLessThanOrEqual(layout.plateW);
  });

  it('短名青川市完整保留，10–12 字长名与降级默认名在窄宽度下按字素安全截断加省略号', () => {
    expect(truncateTextToWidth('青川市', 200, approxMeasurePx)).toBe('青川市');
    expect(truncateTextToWidth('规划师1234的城市', 200, approxMeasurePx)).toBe('规划师1234的城市');

    const truncatedDefault = truncateTextToWidth('规划师1234的城市', 96, approxMeasurePx);
    expect(truncatedDefault.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedDefault)).toBeLessThanOrEqual(96);

    // 含 ZWJ 组合表情与国旗的 12 字素名称截断时绝不拆分表情序列。
    const emojiCity = '海港👨‍👩‍👧‍👦🇨🇳超级大都会城市名';
    const truncatedEmoji = truncateTextToWidth(emojiCity, 80, approxMeasurePx);
    expect(truncatedEmoji.endsWith('…')).toBe(true);
    expect(approxMeasurePx(truncatedEmoji)).toBeLessThanOrEqual(80);
    expect(truncatedEmoji).toContain('👨‍👩‍👧‍👦');
  });
});
