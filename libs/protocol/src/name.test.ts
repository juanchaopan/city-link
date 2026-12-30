import { describe, expect, it } from 'vitest';
import {
  buildFallbackCityName,
  buildViolatedCityDisplayName,
  buildViolatedNicknameDisplayName,
  countGraphemes,
  getSystemAvatarById,
  MAX_CITY_NAME_CODE_UNITS,
  MAX_CITY_NAME_LENGTH,
  MAX_GRAPHEME_CODE_POINTS,
  pickDefaultAvatarId,
  RANDOM_CITY_NAMES,
  splitGraphemes,
  SYSTEM_AVATARS,
  validateCityName,
} from './name';

describe('字素聚类计数与切分', () => {
  it('正确切分普通汉字、ASCII 与空字符串', () => {
    expect(splitGraphemes('')).toEqual([]);
    expect(countGraphemes('')).toBe(0);
    expect(splitGraphemes('青川市')).toEqual(['青', '川', '市']);
    expect(countGraphemes('CityLink01')).toBe(10);
  });

  it('将代理对表情、变体选择符与组合附加符号按 1 个字计', () => {
    expect(splitGraphemes('🏙️🌸🚀')).toEqual(['🏙️', '🌸', '🚀']);
    expect(countGraphemes('🏙️🌸🚀')).toBe(3);
    expect(countGraphemes('☀\uFE0E')).toBe(1);
    expect(countGraphemes('☀\uFE0F')).toBe(1);
    expect(splitGraphemes('Cafe\u0301')).toEqual(['C', 'a', 'f', 'e\u0301']);
    expect(countGraphemes('Cafe\u0301')).toBe(4);
  });

  it('将肤色修饰符与 ZWJ 组合表情按 1 个字计，且不被孤立 ZWJ 绕过', () => {
    expect(countGraphemes('👋🏽')).toBe(1);
    expect(countGraphemes('👨‍👩‍👧‍👦')).toBe(1);
    expect(countGraphemes('👩🏽‍💻')).toBe(1);
    expect(countGraphemes('❤️‍🔥')).toBe(1);
    expect(countGraphemes('🏳️‍🌈')).toBe(1);
    expect(countGraphemes('🐻‍❄️')).toBe(1);
    expect(countGraphemes('城\u200D市')).toBeGreaterThan(1);
  });

  it('将区域指示符国旗对与键帽序列按 1 个字计', () => {
    expect(splitGraphemes('🇨🇳')).toEqual(['🇨🇳']);
    expect(countGraphemes('🇨🇳')).toBe(1);
    expect(splitGraphemes('🇨🇳🇺🇸')).toEqual(['🇨🇳', '🇺🇸']);
    expect(countGraphemes('🇨🇳🇺🇸')).toBe(2);
    expect(countGraphemes('🇨')).toBe(1);

    expect(splitGraphemes('1️⃣#️⃣*️⃣')).toEqual(['1️⃣', '#️⃣', '*️⃣']);
    expect(countGraphemes('1️⃣#️⃣*️⃣')).toBe(3);
    expect(countGraphemes('#\u20E3')).toBe(1);
  });
});

describe('城市名校验', () => {
  it('12 字通过、13 字拒绝（含组合表情与国旗）', () => {
    expect(MAX_CITY_NAME_LENGTH).toBe(12);

    const exact12 = '一二三四五六七八九十十一';
    expect(validateCityName(exact12)).toEqual({ ok: true, normalized: exact12, length: 12 });

    const over13 = '一二三四五六七八九十十一二';
    expect(validateCityName(over13)).toEqual({ ok: false, reason: 'too_long', length: 13 });

    const twelveMixed = '青川🏙️👨‍👩‍👧‍👦🇨🇳👋🏽1️⃣e\u0301🌸🚀明月';
    expect(validateCityName(twelveMixed)).toEqual({
      ok: true,
      normalized: twelveMixed,
      length: 12,
    });

    const thirteenMixed = `${twelveMixed}湾`;
    expect(validateCityName(thirteenMixed)).toEqual({
      ok: false,
      reason: 'too_long',
      length: 13,
    });
  });

  it('裁剪首尾空白并拒绝空串与纯空白', () => {
    expect(validateCityName('  \t 青川市 \n ')).toEqual({
      ok: true,
      normalized: '青川市',
      length: 3,
    });
    expect(validateCityName('')).toEqual({ ok: false, reason: 'empty', length: 0 });
    expect(validateCityName('   \t\r\n  ')).toEqual({ ok: false, reason: 'empty', length: 0 });
  });

  it('拒绝 ASCII 控制字符（U+0000..U+001F 与 U+007F）', () => {
    expect(validateCityName('青川\u0000市')).toEqual({
      ok: false,
      reason: 'control_char',
      length: 4,
    });
    expect(validateCityName('青川\n市')).toEqual({
      ok: false,
      reason: 'control_char',
      length: 4,
    });
    expect(validateCityName('青川\t市')).toEqual({
      ok: false,
      reason: 'control_char',
      length: 4,
    });
    expect(validateCityName('青川\u001f市')).toEqual({
      ok: false,
      reason: 'control_char',
      length: 4,
    });
    expect(validateCityName('青川\u007f市')).toEqual({
      ok: false,
      reason: 'control_char',
      length: 4,
    });
  });

  it('放行合法 ZWJ 家庭表情，拒绝 Zalgo 组合符洪水、超长 ZWJ 链与超长码元输入', () => {
    expect(MAX_CITY_NAME_CODE_UNITS).toBe(96);
    expect(MAX_GRAPHEME_CODE_POINTS).toBe(16);

    expect(validateCityName('👨‍👩‍👧‍👦')).toEqual({
      ok: true,
      normalized: '👨‍👩‍👧‍👦',
      length: 1,
    });

    // 刚好达到单字素簇 16 码点上限时仍可通过，超过 16 码点即按 too_long 拒绝
    const exactClusterLimit = `a${'\u0301'.repeat(MAX_GRAPHEME_CODE_POINTS - 1)}`;
    expect(validateCityName(exactClusterLimit)).toEqual({
      ok: true,
      normalized: exactClusterLimit,
      length: 1,
    });

    const zalgoShort = `a${'\u0301'.repeat(MAX_GRAPHEME_CODE_POINTS)}`;
    expect(zalgoShort.length).toBeLessThanOrEqual(MAX_CITY_NAME_CODE_UNITS);
    expect(validateCityName(zalgoShort)).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });
    expect(splitGraphemes(zalgoShort).length).toBeGreaterThan(1);

    const zalgoFlood = `a${'\u0301'.repeat(2000)}`;
    expect(validateCityName(zalgoFlood)).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });

    // 短 ZWJ 链（UTF-16 长度 <= 96，但单簇 17 码点 > 16）与超长 ZWJ 链均被拒绝
    const zwjShortOver = `😀${'\u200d😀'.repeat(8)}`;
    expect(zwjShortOver.length).toBeLessThanOrEqual(MAX_CITY_NAME_CODE_UNITS);
    expect(validateCityName(zwjShortOver)).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });

    const zwjFlood = `😀${'\u200d😀'.repeat(800)}`;
    expect(validateCityName(zwjFlood)).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });

    // 超过 12 个字素时提前终止扫描（返回 13 而非完整长度）
    expect(validateCityName('一'.repeat(20))).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });

    // 超过总 UTF-16 码元上限直接拒绝
    expect(validateCityName('一'.repeat(MAX_CITY_NAME_CODE_UNITS + 1))).toEqual({
      ok: false,
      reason: 'too_long',
      length: MAX_CITY_NAME_LENGTH + 1,
    });
  });
});

describe('降级默认城市名', () => {
  it('老玩家有过审昵称时截断至最多 9 字素并拼接“的城市”', () => {
    expect(buildFallbackCityName({ playerId: 'p_1', approvedNickname: '海风' })).toBe('海风的城市');

    const longNick = '一二三四五六七八👨‍👩‍👧‍👦十十一';
    const fallback = buildFallbackCityName({ playerId: 'p_1', approvedNickname: longNick });
    expect(fallback).toBe('一二三四五六七八👨‍👩‍👧‍👦的城市');
    expect(countGraphemes(fallback)).toBe(12);
    expect(validateCityName(fallback).ok).toBe(true);
  });

  it('新玩家无过审昵称时按 playerId 确定性生成规划师编号城市名', () => {
    const a1 = buildFallbackCityName({ playerId: 'p_alpha', approvedNickname: null });
    const a2 = buildFallbackCityName({ playerId: 'p_alpha', approvedNickname: '   ' });
    const b = buildFallbackCityName({ playerId: 'p_beta' });

    expect(a1).toBe(a2);
    expect(a1).toMatch(/^规划师[1-9]\d{3}的城市$/);
    expect(b).toMatch(/^规划师[1-9]\d{3}的城市$/);
    expect(a1).not.toBe(b);
    expect(countGraphemes(a1)).toBeLessThanOrEqual(MAX_CITY_NAME_LENGTH);
    expect(validateCityName(a1).ok).toBe(true);
  });
});

describe('系统动物头像与随机城市名表', () => {
  it('包含 12 种系统动物头像且按 playerId 确定性映射 1..12', () => {
    expect(SYSTEM_AVATARS).toHaveLength(12);
    expect(SYSTEM_AVATARS.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(SYSTEM_AVATARS.map((item) => item.name)).toEqual([
      '考拉',
      '水獭',
      '柴犬',
      '企鹅',
      '熊猫',
      '狐狸',
      '兔子',
      '松鼠',
      '浣熊',
      '海豹',
      '鹿',
      '鲸鱼',
    ]);

    const seen = new Set<number>();
    for (let i = 0; i < 64; i += 1) {
      const id = pickDefaultAvatarId(`player_${String(i)}`);
      expect(id).toBeGreaterThanOrEqual(1);
      expect(id).toBeLessThanOrEqual(12);
      expect(pickDefaultAvatarId(`player_${String(i)}`)).toBe(id);
      seen.add(id);
    }
    expect(seen.size).toBeGreaterThan(6);
  });

  it('包含 32 个互不重复且全部通过校验的随机城市名', () => {
    expect(RANDOM_CITY_NAMES).toHaveLength(32);
    expect(new Set(RANDOM_CITY_NAMES).size).toBe(32);
    for (const cityName of RANDOM_CITY_NAMES) {
      const result = validateCityName(cityName);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.normalized).toBe(cityName);
      }
    }
  });

  it('根据头像编号返回系统动物头像及违规默认城市名与昵称，越界时回退考拉', () => {
    expect(getSystemAvatarById(1)).toEqual({ id: 1, key: 'koala', name: '考拉' });
    expect(getSystemAvatarById(12)).toEqual({ id: 12, key: 'whale', name: '鲸鱼' });
    expect(getSystemAvatarById(0)).toEqual({ id: 1, key: 'koala', name: '考拉' });
    expect(getSystemAvatarById(13)).toEqual({ id: 1, key: 'koala', name: '考拉' });
    expect(getSystemAvatarById(1.5)).toEqual({ id: 1, key: 'koala', name: '考拉' });

    expect(buildViolatedCityDisplayName(1)).toBe('考拉的城市');
    expect(buildViolatedCityDisplayName(5)).toBe('熊猫的城市');
    expect(buildViolatedCityDisplayName(99)).toBe('考拉的城市');

    expect(buildViolatedNicknameDisplayName(1)).toBe('考拉市长');
    expect(buildViolatedNicknameDisplayName(11)).toBe('鹿市长');
    expect(buildViolatedNicknameDisplayName(-1)).toBe('考拉市长');
  });
});
