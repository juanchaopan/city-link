import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import {
  computeGameClock,
  GAME_DAYS_PER_MONTH,
  GAME_HOURS_PER_DAY,
  GAME_MINUTES_PER_HOUR,
  GAME_MONTHS_PER_YEAR,
  REAL_MS_PER_GAME_MINUTE,
} from './game-clock';

const ORIGIN = 1_700_000_000_000;
const REAL_MIN_MS = 60_000;

describe('游戏日历时钟换算（computeGameClock）', () => {
  it('时钟原点对应第 1 年 1 月 1 日 00:00（夜），且负时间差钳制到起始时刻', () => {
    expect(computeGameClock(ORIGIN, ORIGIN)).toEqual({
      year: 1,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      isNight: true,
    });
    expect(computeGameClock(ORIGIN - 120_000, ORIGIN)).toEqual({
      year: 1,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      isNight: true,
    });
  });

  it('按 1 现实分钟 = 1 游戏小时、24 小时 = 1 日、30 日 = 1 月、12 月 = 1 年精确进位', () => {
    // 1 现实分钟 + 35 现实秒 = 01:35
    expect(computeGameClock(ORIGIN + REAL_MIN_MS + 35_000, ORIGIN)).toEqual({
      year: 1,
      month: 1,
      day: 1,
      hour: 1,
      minute: 35,
      isNight: true,
    });

    // 24 现实分钟 = 1 游戏日 -> 第 1 年 1 月 2 日 00:00
    expect(computeGameClock(ORIGIN + GAME_HOURS_PER_DAY * REAL_MIN_MS, ORIGIN)).toEqual({
      year: 1,
      month: 1,
      day: 2,
      hour: 0,
      minute: 0,
      isNight: true,
    });

    // 30 游戏日 = 1 游戏月 -> 第 1 年 2 月 1 日 00:00
    const oneMonthMs = GAME_DAYS_PER_MONTH * GAME_HOURS_PER_DAY * REAL_MIN_MS;
    expect(computeGameClock(ORIGIN + oneMonthMs, ORIGIN)).toEqual({
      year: 1,
      month: 2,
      day: 1,
      hour: 0,
      minute: 0,
      isNight: true,
    });

    // 12 游戏月 = 1 游戏年 -> 第 2 年 1 月 1 日 14:22
    const oneYearMs = GAME_MONTHS_PER_YEAR * oneMonthMs;
    expect(computeGameClock(ORIGIN + oneYearMs + 14 * REAL_MIN_MS + 22_000, ORIGIN)).toEqual({
      year: 2,
      month: 1,
      day: 1,
      hour: 14,
      minute: 22,
      isNight: false,
    });
  });

  it('准确判定昼夜边界（06:00 起为昼，20:00 起为夜）', () => {
    expect(computeGameClock(ORIGIN + 5 * REAL_MIN_MS + 59_000, ORIGIN).isNight).toBe(true);
    expect(computeGameClock(ORIGIN + 6 * REAL_MIN_MS, ORIGIN).isNight).toBe(false);
    expect(computeGameClock(ORIGIN + 19 * REAL_MIN_MS + 59_000, ORIGIN).isNight).toBe(false);
    expect(computeGameClock(ORIGIN + 20 * REAL_MIN_MS, ORIGIN).isNight).toBe(true);
    expect(computeGameClock(ORIGIN + 23 * REAL_MIN_MS + 59_000, ORIGIN).isNight).toBe(true);
  });

  it('日历换算常量严格对齐 BALANCE_CONFIG_V1.time.calendar', () => {
    const cal = BALANCE_CONFIG_V1.time.calendar;
    expect(REAL_MS_PER_GAME_MINUTE * GAME_MINUTES_PER_HOUR).toBe(cal.secPerGameHour * 1_000);
    expect(GAME_HOURS_PER_DAY).toBe(cal.gameHoursPerDay);
    expect(GAME_DAYS_PER_MONTH).toBe(cal.gameDaysPerMonth);
    expect(GAME_MONTHS_PER_YEAR).toBe(cal.gameMonthsPerYear);
  });
});
