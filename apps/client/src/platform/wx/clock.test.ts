import { describe, expect, it, vi } from 'vitest';
import { createWxMonotonicClock } from './clock';

describe('微信单调时钟单位校准（createWxMonotonicClock）', () => {
  it('宿主原生 performance.now 存在时优先使用，不依赖 wx.getPerformance 且保持单调非递减', () => {
    const samples = [100, 125.5, 120, Number.NaN, 150];
    let idx = 0;
    const nativePerformanceNow = vi.fn(() => samples[idx++] ?? 150);
    const wxPerformanceNow = vi.fn(() => 999_999_999);

    const clock = createWxMonotonicClock({ nativePerformanceNow, wxPerformanceNow });

    expect(clock()).toBe(100);
    expect(clock()).toBe(125.5);
    expect(clock()).toBe(125.5);
    expect(clock()).toBe(125.5);
    expect(clock()).toBe(150);
    expect(wxPerformanceNow).not.toHaveBeenCalled();
  });

  it('wx.getPerformance().now() 返回微秒（真机）时在首跳校准为毫秒，无 1000 倍误差', () => {
    let wallMs = 1_700_000_000_000;
    let rawUs = 5_000_000_000;

    const clock = createWxMonotonicClock({
      wxPerformanceNow: () => rawUs,
      wallNow: () => wallMs,
    });

    // 首跳推进 16ms（微秒源推进 16_000µs）
    wallMs += 16;
    rawUs += 16_000;
    expect(clock()).toBeCloseTo(16, 6);

    // 后续推进 100ms（微秒源推进 100_000µs）
    wallMs += 100;
    rawUs += 100_000;
    expect(clock()).toBeCloseTo(116, 6);
  });

  it('wx.getPerformance().now() 返回毫秒（开发者工具）时在首跳校准为毫秒，无 1000 倍缩小', () => {
    let wallMs = 1_700_000_000_000;
    let rawMs = 12_345;

    const clock = createWxMonotonicClock({
      wxPerformanceNow: () => rawMs,
      wallNow: () => wallMs,
    });

    // 首跳推进 20ms（毫秒源推进 20ms）
    wallMs += 20;
    rawMs += 20;
    expect(clock()).toBeCloseTo(20, 6);

    // 后续推进 250ms
    wallMs += 250;
    rawMs += 250;
    expect(clock()).toBeCloseTo(270, 6);
  });

  it('遇到系统时间回拨或底层读数负跳变时不会倒退且后续仍能正确校准', () => {
    let wallMs = 1_700_000_000_000;
    let rawMs = 1_000;

    const clock = createWxMonotonicClock({
      wxPerformanceNow: () => rawMs,
      wallNow: () => wallMs,
    });

    // 墙钟回拨 5 秒，触发锚点重置但不误判单位
    wallMs -= 5_000;
    rawMs += 2;
    const afterRollback = clock();
    expect(afterRollback).toBeGreaterThanOrEqual(0);

    // 之后正常推进 50ms（毫秒源）完成校准
    wallMs += 50;
    rawMs += 50;
    const afterCalibrated = clock();
    expect(afterCalibrated - afterRollback).toBeCloseTo(50, 6);

    // 底层发生负跳变或 NaN 时不倒退
    rawMs -= 30;
    expect(clock()).toBeCloseTo(afterCalibrated, 6);

    rawMs = Number.NaN;
    expect(clock()).toBeCloseTo(afterCalibrated, 6);
  });

  it('无 performance.now 与 wx.getPerformance 时回退到单调墙钟', () => {
    let wallMs = 10_000;
    const clock = createWxMonotonicClock({ wallNow: () => wallMs });

    wallMs += 30;
    expect(clock()).toBe(30);
    wallMs -= 100;
    expect(clock()).toBe(30);
    wallMs += 40;
    expect(clock()).toBe(70);
  });

  it('wx.getPerformance().now() 构造首读为 NaN 时不以 0 锚定导致骤跳，首条有限读数仅初始化锚点', () => {
    let wallMs = 1_700_000_000_000;
    let rawUs = Number.NaN;

    const clock = createWxMonotonicClock({
      wxPerformanceNow: () => rawUs,
      wallNow: () => wallMs,
    });

    // 持续返回 NaN 时保持 0
    expect(clock()).toBe(0);

    // 首条有限读数（开机已 50 秒 = 50_000_000 µs）：仅初始化锚点，返回 0 不骤跳
    wallMs += 100;
    rawUs = 50_000_000;
    expect(clock()).toBe(0);

    // 下次正常推进 25ms（微秒源推进 25_000 µs）：正确校准微秒比例并返回 25ms
    wallMs += 25;
    rawUs += 25_000;
    expect(clock()).toBeCloseTo(25, 6);

    // 毫秒源首读 NaN 场景同样不骤跳并正确校准为 1:1
    let msWall = 2_000_000;
    let rawMs = Number.NaN;
    const msClock = createWxMonotonicClock({
      wxPerformanceNow: () => rawMs,
      wallNow: () => msWall,
    });
    msWall += 50;
    rawMs = 98_000;
    expect(msClock()).toBe(0);
    msWall += 30;
    rawMs += 30;
    expect(msClock()).toBeCloseTo(30, 6);
  });
});
