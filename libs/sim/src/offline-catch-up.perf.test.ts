import { describe, expect, it } from 'vitest';
import { beginCatchUp, cloneCity, runOnlineHours } from './catch-up-test-kit';
import { createFullCity, FULL_CITY_BUILDING_COUNT } from './full-city-test-kit';
import { logInfo, nowMs } from './perf-test-kit';

/** 离开 8 个现实小时。 */
const AWAY_HOURS = 480;
const REPEATS = 3;
/** 中端安卓上全部补完最多 5 秒；桌面机快得多，超过它在手机上一定太慢。 */
const TOTAL_LIMIT_MS = 5_000;
/** 每帧留给补算的时间，最长的一小步也要在里面。 */
const FRAME_LIMIT_MS = 24;
/** 建城、在线预热和三次补算一共给这么多时间；耗时的上限由上面两项把关。 */
const TEST_TIMEOUT_MS = 60_000;

describe('离线补算的耗时', () => {
  it(
    '满城离开 8 小时：5 秒内补完，每一小步都能在一帧里做完',
    () => {
      const city = createFullCity();
      runOnlineHours(city, 3);
      const totals: number[] = [];
      // 每次补算的小步完全相同，各取最快的一次，排除垃圾回收和别的进程的干扰
      const fastest: number[] = [];
      for (let i = 0; i < REPEATS; i++) {
        const copy = cloneCity(city);
        const start = nowMs();
        const catchUp = beginCatchUp(copy, AWAY_HOURS);
        for (let step = 0, isDone = false; !isDone; step++) {
          const stepStart = nowMs();
          isDone = catchUp.run(() => false);
          fastest[step] = Math.min(fastest[step] ?? Infinity, nowMs() - stepStart);
        }
        totals.push(nowMs() - start);
        expect(copy.state.buildings.size).toBeGreaterThanOrEqual(FULL_CITY_BUILDING_COUNT);
      }
      const longest = [...fastest].sort((a, b) => b - a).slice(0, 12);
      logInfo(
        `[catch-up-bench] totals=${totals.map((ms) => ms.toFixed(0)).join(',')} ` +
          `steps=${String(fastest.length)} ` +
          `longest=${longest.map((ms) => ms.toFixed(1)).join(',')} (ms)`,
      );
      expect(Math.min(...totals)).toBeLessThan(TOTAL_LIMIT_MS);
      expect(longest[0]).toBeLessThan(FRAME_LIMIT_MS);
    },
    TEST_TIMEOUT_MS,
  );
});
