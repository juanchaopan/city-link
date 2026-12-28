import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWxRewardedVideoAd,
  getWxRewardedVideoAdUnitId,
  isWechatSdkVersionAtLeast,
  MIN_WX_REWARDED_AD_SDK_VERSION,
} from './rewarded-ad';

interface FakeAdInstance {
  load: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  show: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  onClose: ReturnType<typeof vi.fn<(cb: (res?: { isEnded?: boolean }) => void) => void>>;
  offClose: ReturnType<typeof vi.fn<(cb: (res?: { isEnded?: boolean }) => void) => void>>;
  onError: ReturnType<typeof vi.fn<(cb: (err?: unknown) => void) => void>>;
  offError: ReturnType<typeof vi.fn<(cb: (err?: unknown) => void) => void>>;
  setServerSideVerificationData: ReturnType<
    typeof vi.fn<(data: { customData: string; userId: string }) => void>
  >;
  emitClose: (res?: { isEnded?: boolean }) => void;
  emitError: (err?: unknown) => void;
  closeListenerCount: () => number;
  errorListenerCount: () => number;
}

function createFakeWxAd(): FakeAdInstance {
  const closeListeners = new Set<(res?: { isEnded?: boolean }) => void>();
  const errorListeners = new Set<(err?: unknown) => void>();

  return {
    load: vi.fn(() => Promise.resolve()),
    show: vi.fn(() => Promise.resolve()),
    onClose: vi.fn((cb) => {
      closeListeners.add(cb);
    }),
    offClose: vi.fn((cb) => {
      closeListeners.delete(cb);
    }),
    onError: vi.fn((cb) => {
      errorListeners.add(cb);
    }),
    offError: vi.fn((cb) => {
      errorListeners.delete(cb);
    }),
    setServerSideVerificationData: vi.fn(),
    emitClose: (res) => {
      for (const cb of [...closeListeners]) cb(res);
    },
    emitError: (err) => {
      for (const cb of [...errorListeners]) cb(err);
    },
    closeListenerCount: () => closeListeners.size,
    errorListenerCount: () => errorListeners.size,
  };
}

function setMockWx(mockWx: Record<string, unknown>): void {
  (globalThis as unknown as Record<string, unknown>).wx = mockWx;
}

describe('微信激励视频广告适配', () => {
  afterEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).wx;
    vi.clearAllMocks();
  });

  it('isWechatSdkVersionAtLeast 按整数段精确比对版本号并拒绝空串与非法串', () => {
    expect(MIN_WX_REWARDED_AD_SDK_VERSION).toBe('3.10.3');

    // 小于 3.10.3
    expect(isWechatSdkVersionAtLeast('3.10.2', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3.9.99', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('2.99.99', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3.10', '3.10.3')).toBe(false);

    // 等于 3.10.3
    expect(isWechatSdkVersionAtLeast('3.10.3', '3.10.3')).toBe(true);
    expect(isWechatSdkVersionAtLeast('3.10.3.0', '3.10.3')).toBe(true);

    // 大于 3.10.3
    expect(isWechatSdkVersionAtLeast('3.10.4', '3.10.3')).toBe(true);
    expect(isWechatSdkVersionAtLeast('3.10.10', '3.10.3')).toBe(true);
    expect(isWechatSdkVersionAtLeast('3.11.0', '3.10.3')).toBe(true);
    expect(isWechatSdkVersionAtLeast('4.0.0', '3.10.3')).toBe(true);

    // 空串、undefined 或非法段一律返回 false
    expect(isWechatSdkVersionAtLeast(undefined, '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3.10.3-beta', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3..3', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast(' 3.10.3 ', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3.-1.3', '3.10.3')).toBe(false);
    expect(isWechatSdkVersionAtLeast('3.10.3', 'invalid')).toBe(false);
  });

  it('未配置或空 adUnitId 时 isRewardedVideoAdConfigured 返回 false 且直接返回 no_unit_id', async () => {
    const createAd = vi.fn();
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.11.0' }),
      createRewardedVideoAd: createAd,
    });

    // 默认 wechat.json 为空字符串
    expect(getWxRewardedVideoAdUnitId()).toBe('');
    expect(getWxRewardedVideoAdUnitId('  adunit-123  ')).toBe('adunit-123');

    const defaultAdapter = createWxRewardedVideoAd();
    expect(defaultAdapter.isRewardedVideoAdConfigured()).toBe(false);
    await expect(
      defaultAdapter.showRewardedVideoAd({
        adGrantId: 'g1',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'no_unit_id' });

    const blankAdapter = createWxRewardedVideoAd({ adUnitId: '   ' });
    expect(blankAdapter.isRewardedVideoAdConfigured()).toBe(false);
    await expect(
      blankAdapter.showRewardedVideoAd({
        adGrantId: 'g2',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'no_unit_id' });
    expect(createAd).not.toHaveBeenCalled();
  });

  it('基础库低于 3.10.3 或缺少 createRewardedVideoAd 时不可用并返回 sdk_too_old', async () => {
    const createAd = vi.fn();
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.10.2' }),
      createRewardedVideoAd: createAd,
    });

    const adapter = createWxRewardedVideoAd({ adUnitId: 'adunit-abc' });
    expect(adapter.isRewardedVideoAdConfigured()).toBe(false);
    await expect(
      adapter.showRewardedVideoAd({
        adGrantId: 'g1',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'sdk_too_old' });
    expect(createAd).not.toHaveBeenCalled();

    // getAppBaseInfo 缺失时回退到 getSystemInfoSync 校验版本
    setMockWx({
      getSystemInfoSync: () => ({ SDKVersion: '3.10.3' }),
      createRewardedVideoAd: createAd,
    });
    expect(adapter.isRewardedVideoAdConfigured()).toBe(true);

    // 缺少 createRewardedVideoAd 时同样判定不可用
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.12.0' }),
    });
    expect(adapter.isRewardedVideoAdConfigured()).toBe(false);
    await expect(
      adapter.showRewardedVideoAd({
        adGrantId: 'g2',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'sdk_too_old' });
  });

  it('透传 setServerSideVerificationData、区分看完与中途关闭、按 adUnitId 单例复用并彻底清理监听', async () => {
    const fakeAd = createFakeWxAd();
    const createAd = vi.fn(() => fakeAd);
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.10.3' }),
      createRewardedVideoAd: createAd,
    });

    const adapter = createWxRewardedVideoAd({ adUnitId: 'adunit-main' });
    expect(adapter.isRewardedVideoAdConfigured()).toBe(true);

    // 第一次播放：看完（isEnded: true）
    const p1 = adapter.showRewardedVideoAd({
      adGrantId: 'grant-101',
      playerId: 'player-1',
      purpose: 'video_money',
    });
    await Promise.resolve();
    expect(fakeAd.setServerSideVerificationData).toHaveBeenCalledWith({
      customData: 'grant-101',
      userId: 'player-1',
    });
    expect(fakeAd.closeListenerCount()).toBe(1);
    expect(fakeAd.errorListenerCount()).toBe(1);

    fakeAd.emitClose({ isEnded: true });
    // 再次触发 onClose 与 onError 必须被忽略且不会重复 resolve
    fakeAd.emitClose({ isEnded: false });
    fakeAd.emitError({ errCode: 1004 });

    await expect(p1).resolves.toEqual({ status: 'completed' });
    expect(fakeAd.offClose).toHaveBeenCalledTimes(1);
    expect(fakeAd.offError).toHaveBeenCalledTimes(1);
    expect(fakeAd.closeListenerCount()).toBe(0);
    expect(fakeAd.errorListenerCount()).toBe(0);

    // 第二次播放：中途关闭（isEnded: false），复用同一实例
    const p2 = adapter.showRewardedVideoAd({
      adGrantId: 'grant-102',
      playerId: 'player-1',
      purpose: 'reroll_slot',
    });
    await Promise.resolve();
    expect(createAd).toHaveBeenCalledTimes(1);
    expect(fakeAd.setServerSideVerificationData).toHaveBeenLastCalledWith({
      customData: 'grant-102',
      userId: 'player-1',
    });

    fakeAd.emitClose({ isEnded: false });
    await expect(p2).resolves.toEqual({ status: 'dismissed' });
    expect(fakeAd.offClose).toHaveBeenCalledTimes(2);
    expect(fakeAd.offError).toHaveBeenCalledTimes(2);
    expect(fakeAd.closeListenerCount()).toBe(0);
    expect(fakeAd.errorListenerCount()).toBe(0);
  });

  it('首次 show 失败后自动 load 并重试 show，成功看完后清理监听', async () => {
    const fakeAd = createFakeWxAd();
    fakeAd.show.mockImplementationOnce(() => {
      // 模拟微信在首次 show 失败前伴随一次 onError
      fakeAd.emitError({ errCode: 1004 });
      return Promise.reject(new Error('not loaded'));
    });
    fakeAd.load.mockResolvedValueOnce(undefined);
    fakeAd.show.mockResolvedValueOnce(undefined);

    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.11.0' }),
      createRewardedVideoAd: vi.fn(() => fakeAd),
    });

    const adapter = createWxRewardedVideoAd({ adUnitId: 'adunit-retry' });
    const pending = adapter.showRewardedVideoAd({
      adGrantId: 'grant-retry',
      playerId: 'player-2',
      purpose: 'speed_up_construction',
    });

    // 等待微任务让 load -> show 重试完成
    await vi.waitFor(() => {
      expect(fakeAd.load).toHaveBeenCalledTimes(1);
      expect(fakeAd.show).toHaveBeenCalledTimes(2);
    });

    fakeAd.emitClose({ isEnded: true });
    await expect(pending).resolves.toEqual({ status: 'completed' });
    expect(fakeAd.closeListenerCount()).toBe(0);
    expect(fakeAd.errorListenerCount()).toBe(0);
  });

  it('重试 load 失败返回 load_failed，load 成功但二次 show 失败返回 show_failed，并均清理监听', async () => {
    const fakeAd1 = createFakeWxAd();
    fakeAd1.show.mockRejectedValueOnce(new Error('need load'));
    fakeAd1.load.mockRejectedValueOnce(new Error('no fill'));
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.11.0' }),
      createRewardedVideoAd: vi.fn(() => fakeAd1),
    });

    const adapter1 = createWxRewardedVideoAd({ adUnitId: 'adunit-fail-1' });
    await expect(
      adapter1.showRewardedVideoAd({
        adGrantId: 'g-fail-1',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'load_failed' });
    expect(fakeAd1.closeListenerCount()).toBe(0);
    expect(fakeAd1.errorListenerCount()).toBe(0);

    const fakeAd2 = createFakeWxAd();
    fakeAd2.show.mockRejectedValueOnce(new Error('need load'));
    fakeAd2.load.mockResolvedValueOnce(undefined);
    fakeAd2.show.mockRejectedValueOnce(new Error('show rejected'));
    setMockWx({
      getAppBaseInfo: () => ({ SDKVersion: '3.11.0' }),
      createRewardedVideoAd: vi.fn(() => fakeAd2),
    });

    const adapter2 = createWxRewardedVideoAd({ adUnitId: 'adunit-fail-2' });
    await expect(
      adapter2.showRewardedVideoAd({
        adGrantId: 'g-fail-2',
        playerId: 'p1',
        purpose: 'video_money',
      }),
    ).resolves.toEqual({ status: 'unavailable', reason: 'show_failed' });
    expect(fakeAd2.closeListenerCount()).toBe(0);
    expect(fakeAd2.errorListenerCount()).toBe(0);
  });
});
