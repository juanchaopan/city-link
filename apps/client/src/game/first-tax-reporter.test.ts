import {
  BALANCE_CONFIG_V1,
  createCitySimState,
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import {
  computeFirstTaxDurationSec,
  createFirstTaxReporter,
  FIRST_TAX_EVENT_NAME,
  type FirstTaxAnalyticsData,
  type FirstTaxEnvVersion,
} from './first-tax-reporter';

describe('REQ-028 首笔税时长上报（first-tax-reporter）', () => {
  it('第一座城首次收到正税收时上报 first_tax_received，仅含 duration_sec 与 env_version，且 CTSV v7 往返后换机不重报', () => {
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const createdAt = 1_700_000_000_000;
    const firstTaxTime = createdAt + 245_900; // 245 秒（向下取整）
    const events: { eventName: string; data: FirstTaxAnalyticsData }[] = [];
    const markDirty = vi.fn();
    let envVersion: FirstTaxEnvVersion = 'trial';

    const reporter = createFirstTaxReporter({
      getState: () => state,
      getPlayerCityCount: () => 1,
      getCityCreatedAtMs: () => createdAt,
      getAppEnvVersion: () => envVersion,
      reportAnalyticsEvent: (eventName, data) => {
        events.push({ eventName, data });
      },
      markDirty,
    });

    // 零税或负税不触发
    expect(reporter.reportIfEligible({ taxAmount: 0, serverTimeMs: firstTaxTime })).toBe(false);
    expect(reporter.reportIfEligible({ taxAmount: -10, serverTimeMs: firstTaxTime })).toBe(false);
    expect(state.firstTaxReported).toBe(false);
    expect(events).toHaveLength(0);

    // 首笔正税触发上报
    expect(reporter.reportIfEligible({ taxAmount: 320, serverTimeMs: firstTaxTime })).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe(FIRST_TAX_EVENT_NAME);
    expect(events[0]?.data).toEqual({
      duration_sec: 245,
      env_version: 'trial',
    });
    // 严格校验零 PII 字段
    expect(Object.keys(events[0]?.data ?? {}).sort()).toEqual(['duration_sec', 'env_version']);
    expect(state.firstTaxReported).toBe(true);
    expect(markDirty).toHaveBeenCalledTimes(1);

    // 再次收税不重报
    expect(reporter.reportIfEligible({ taxAmount: 500, serverTimeMs: firstTaxTime + 60_000 })).toBe(
      false,
    );
    expect(events).toHaveLength(1);

    // 模拟换手机恢复完整存档（CTSV v7 编码/解码往返）：绝不重报
    const encoded = encodeCitySave(exportCitySave(state));
    const restoredState = loadCitySaveIntoState(
      decodeCitySave(encoded.bytes),
      BALANCE_CONFIG_V1,
      1,
    );
    expect(restoredState.firstTaxReported).toBe(true);

    envVersion = 'release';
    const reporterAfterRestore = createFirstTaxReporter({
      getState: () => restoredState,
      getPlayerCityCount: () => 1,
      getCityCreatedAtMs: () => createdAt,
      getAppEnvVersion: () => envVersion,
      reportAnalyticsEvent: (eventName, data) => {
        events.push({ eventName, data });
      },
      markDirty,
    });
    expect(
      reporterAfterRestore.reportIfEligible({
        taxAmount: 800,
        serverTimeMs: firstTaxTime + 120_000,
      }),
    ).toBe(false);
    expect(events).toHaveLength(1);
  });

  it('第二座城（playerCityCount=2）与未知城市数不上报，时钟回退时 duration_sec 兜底为 0', () => {
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const reportAnalyticsEvent = vi.fn();
    const markDirty = vi.fn();

    const secondCityReporter = createFirstTaxReporter({
      getState: () => state,
      getPlayerCityCount: () => 2,
      getCityCreatedAtMs: () => 1_700_000_000_000,
      getAppEnvVersion: () => 'release',
      reportAnalyticsEvent,
      markDirty,
    });
    expect(
      secondCityReporter.reportIfEligible({
        taxAmount: 500,
        serverTimeMs: 1_700_000_120_000,
      }),
    ).toBe(false);
    expect(reportAnalyticsEvent).not.toHaveBeenCalled();
    expect(state.firstTaxReported).toBe(false);
    expect(markDirty).not.toHaveBeenCalled();

    expect(computeFirstTaxDurationSec(1_700_000_100_000, 1_700_000_050_000)).toBe(0);
    expect(computeFirstTaxDurationSec(1_700_000_000_000, 1_700_000_000_999)).toBe(0);
    expect(computeFirstTaxDurationSec(1_700_000_000_000, 1_700_000_001_000)).toBe(1);
  });

  it('平台 reportAnalyticsEvent 抛错时静默降级、不中断调用方，且仍置位 firstTaxReported 防止死循环重试', () => {
    const state = createCitySimState({ level: 1, money: 3_500_000 });
    const markDirty = vi.fn();
    const reportAnalyticsEvent = vi.fn(() => {
      throw new Error('wx.reportEvent unavailable');
    });

    const reporter = createFirstTaxReporter({
      getState: () => state,
      getPlayerCityCount: () => 1,
      getCityCreatedAtMs: () => 1_700_000_000_000,
      getAppEnvVersion: () => 'develop',
      reportAnalyticsEvent,
      markDirty,
    });

    expect(() =>
      reporter.reportIfEligible({ taxAmount: 100, serverTimeMs: 1_700_000_030_000 }),
    ).not.toThrow();
    expect(reportAnalyticsEvent).toHaveBeenCalledTimes(1);
    expect(state.firstTaxReported).toBe(true);
    expect(markDirty).toHaveBeenCalledTimes(1);

    // 下一整点不再重试
    expect(reporter.reportIfEligible({ taxAmount: 200, serverTimeMs: 1_700_000_090_000 })).toBe(
      false,
    );
    expect(reportAnalyticsEvent).toHaveBeenCalledTimes(1);
  });
});
