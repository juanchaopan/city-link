import { describe, expect, it } from 'vitest';
import {
  formatCardMoney,
  formatCountdown,
  formatGameDateLabel,
  formatGameTimeHM,
  formatPopulation,
  formatTopMoney,
  MINUS_SIGN,
  SATISFACTION_META,
} from './format';
import { tokens } from './tokens';

describe('ui/format 数字、时间、倒计时与满意度格式化', () => {
  it('formatTopMoney 不带 ¥、负数用真减号 −，按 99,999 / 万 / 亿分档格式化', () => {
    expect(formatTopMoney(0)).toBe('0');
    expect(formatTopMoney(500_000)).toBe('5,000');
    expect(formatTopMoney(4_820_300)).toBe('48,203');
    expect(formatTopMoney(9_999_900)).toBe('99,999');

    expect(formatTopMoney(10_000_000)).toBe('10万');
    expect(formatTopMoney(12_500_000)).toBe('12.5万');
    expect(formatTopMoney(12_000_000)).toBe('12万');
    expect(formatTopMoney(9_999_999_900)).toBe('9999.9万');

    expect(formatTopMoney(10_000_000_000)).toBe('1亿');
    expect(formatTopMoney(12_000_000_000)).toBe('1.2亿');

    expect(formatTopMoney(-500_000)).toBe(`${MINUS_SIGN}5,000`);
    expect(formatTopMoney(-12_500_000)).toBe(`${MINUS_SIGN}12.5万`);
    expect(formatTopMoney(-12_000_000_000)).toBe(`${MINUS_SIGN}1.2亿`);
    // 不应使用 ASCII 连字符 '-'
    expect(formatTopMoney(-100)).not.toContain('-');
  });

  it('formatCardMoney 带 ¥，负数写 −¥...', () => {
    expect(formatCardMoney(0)).toBe('¥0');
    expect(formatCardMoney(4_820_300)).toBe('¥48,203');
    expect(formatCardMoney(12_500_000)).toBe('¥12.5万');
    expect(formatCardMoney(12_000_000_000)).toBe('¥1.2亿');
    expect(formatCardMoney(-500_000)).toBe(`${MINUS_SIGN}¥5,000`);
    expect(formatCardMoney(-12_500_000)).toBe(`${MINUS_SIGN}¥12.5万`);
  });

  it('formatPopulation 沿用千分位/万/亿规则且负值归零', () => {
    expect(formatPopulation(-10)).toBe('0');
    expect(formatPopulation(0)).toBe('0');
    expect(formatPopulation(8_450)).toBe('8,450');
    expect(formatPopulation(99_999)).toBe('99,999');
    expect(formatPopulation(100_000)).toBe('10万');
    expect(formatPopulation(125_000)).toBe('12.5万');
    expect(formatPopulation(120_000_000)).toBe('1.2亿');
  });

  it('formatGameTimeHM 补零输出 HH:MM，formatGameDateLabel 输出年月日', () => {
    expect(formatGameTimeHM({ hour: 0, minute: 5 })).toBe('00:05');
    expect(formatGameTimeHM({ hour: 14, minute: 0 })).toBe('14:00');
    expect(formatGameDateLabel({ year: 1, month: 3, day: 12 })).toBe('第 1 年 3 月 12 日');
  });

  it('formatCountdown 按 1 小时界限切换「N 时 N 分」与「MM:SS」', () => {
    expect(formatCountdown(0)).toBe('00:00');
    expect(formatCountdown(725)).toBe('12:05');
    expect(formatCountdown(3_599)).toBe('59:59');
    expect(formatCountdown(3_600)).toBe('1 时 0 分');
    expect(formatCountdown(3 * 3_600 + 12 * 60 + 45)).toBe('3 时 12 分');
  });

  it('SATISFACTION_META 覆盖五档统一词且最差档为深橙非红色', () => {
    expect(SATISFACTION_META.terrible.label).toBe('很差');
    expect(SATISFACTION_META.poor.label).toBe('较差');
    expect(SATISFACTION_META.normal.label).toBe('一般');
    expect(SATISFACTION_META.good.label).toBe('好');
    expect(SATISFACTION_META.great.label).toBe('很好');

    // 最差一档使用深橙，绝不能与危险红相同
    expect(SATISFACTION_META.terrible.color).toBe(tokens.color.satisfactionTerrible);
    expect(SATISFACTION_META.terrible.color).not.toBe(tokens.color.danger);
    const uniqueColors = new Set(Object.values(SATISFACTION_META).map((m) => m.color));
    expect(uniqueColors.size).toBe(5);
  });
});
