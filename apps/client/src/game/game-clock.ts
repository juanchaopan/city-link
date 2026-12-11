import { BALANCE_CONFIG_V1 } from '@city-link/sim';

const CALENDAR = BALANCE_CONFIG_V1.time.calendar;

/** 游戏日历换算常量，与 BALANCE_CONFIG_V1.time.calendar 保持单一事实来源。 */
export const GAME_MINUTES_PER_HOUR = 60;
export const REAL_MS_PER_GAME_MINUTE = (CALENDAR.secPerGameHour * 1_000) / GAME_MINUTES_PER_HOUR;
export const GAME_HOURS_PER_DAY = CALENDAR.gameHoursPerDay;
export const GAME_DAYS_PER_MONTH = CALENDAR.gameDaysPerMonth;
export const GAME_MONTHS_PER_YEAR = CALENDAR.gameMonthsPerYear;

/** 昼夜分界：06:00 起为昼，20:00 起至次日 05:59 为夜。 */
export const DAY_START_HOUR = 6;
export const NIGHT_START_HOUR = 20;

export interface GameClockSnapshot {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly isNight: boolean;
}

/**
 * 按服务端当前时间戳与城市开局时钟原点换算游戏日历与昼夜状态。
 * 起始为第 1 年 1 月 1 日 00:00；1 现实分钟 = 1 游戏小时，24 小时 = 1 日，30 日 = 1 月，12 月 = 1 年。
 */
export function computeGameClock(serverNowMs: number, clockOriginMs: number): GameClockSnapshot {
  const elapsedMs = Math.max(0, serverNowMs - clockOriginMs);
  const totalMinutes = Math.floor(elapsedMs / REAL_MS_PER_GAME_MINUTE);
  const minute = totalMinutes % GAME_MINUTES_PER_HOUR;

  const totalHours = Math.floor(totalMinutes / GAME_MINUTES_PER_HOUR);
  const hour = totalHours % GAME_HOURS_PER_DAY;

  const totalDays = Math.floor(totalHours / GAME_HOURS_PER_DAY);
  const day = (totalDays % GAME_DAYS_PER_MONTH) + 1;

  const totalMonths = Math.floor(totalDays / GAME_DAYS_PER_MONTH);
  const month = (totalMonths % GAME_MONTHS_PER_YEAR) + 1;
  const year = Math.floor(totalMonths / GAME_MONTHS_PER_YEAR) + 1;

  return {
    year,
    month,
    day,
    hour,
    minute,
    isNight: hour < DAY_START_HOUR || hour >= NIGHT_START_HOUR,
  };
}
