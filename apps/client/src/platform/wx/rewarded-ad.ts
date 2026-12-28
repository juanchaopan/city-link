import wechatConfig from '../../../config/wechat.json';
import type { RewardedVideoAdOptions, RewardedVideoAdOutcome } from '../types';

/** 微信激励视频 SSV（setServerSideVerificationData）最低支持基础库版本。 */
export const MIN_WX_REWARDED_AD_SDK_VERSION = '3.10.3';

interface WxRewardedVideoAdCloseResult {
  readonly isEnded?: boolean;
}

interface WxRewardedVideoAdInstance {
  load(): Promise<unknown>;
  show(): Promise<unknown>;
  onClose(listener: (res?: WxRewardedVideoAdCloseResult) => void): void;
  offClose(listener: (res?: WxRewardedVideoAdCloseResult) => void): void;
  onError(listener: (err?: unknown) => void): void;
  offError(listener: (err?: unknown) => void): void;
  setServerSideVerificationData?(data: { customData: string; userId: string }): void;
}

interface MaybeWxRewardedAdApi {
  getAppBaseInfo?: () => { SDKVersion?: string };
  getSystemInfoSync?: () => { SDKVersion?: string };
  createRewardedVideoAd?: (options: { adUnitId: string }) => WxRewardedVideoAdInstance;
}

export interface WxRewardedVideoAdConfig {
  readonly adUnitId?: string;
}

export interface WxRewardedVideoAdAdapter {
  readonly isRewardedVideoAdConfigured: () => boolean;
  readonly showRewardedVideoAd: (
    options: RewardedVideoAdOptions,
  ) => Promise<RewardedVideoAdOutcome>;
}

const DIGITS_ONLY = /^\d+$/;

function parseVersionSegments(version: string | undefined): number[] | null {
  if (typeof version !== 'string' || version.length === 0) return null;
  const parts = version.split('.');
  const segments: number[] = [];
  for (const part of parts) {
    if (!DIGITS_ONLY.test(part)) return null;
    segments.push(Number.parseInt(part, 10));
  }
  return segments;
}

/** 逐段整数比对微信基础库版本号，非法或空版本串返回 `false`。 */
export function isWechatSdkVersionAtLeast(
  sdkVersion: string | undefined,
  minVersion: string,
): boolean {
  const actual = parseVersionSegments(sdkVersion);
  const minimum = parseVersionSegments(minVersion);
  if (!actual || !minimum) return false;

  const maxLen = Math.max(actual.length, minimum.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = actual[i] ?? 0;
    const b = minimum[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

/** 读取微信激励视频广告位 ID（来自 `apps/client/config/wechat.json` 并去除首尾空白）。 */
export function getWxRewardedVideoAdUnitId(adUnitIdOverride?: string): string {
  const raw: unknown =
    adUnitIdOverride ??
    (wechatConfig as { readonly rewardedVideoAdUnitId?: unknown }).rewardedVideoAdUnitId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function getWxApi(): MaybeWxRewardedAdApi {
  return (globalThis as unknown as { wx?: MaybeWxRewardedAdApi }).wx ?? {};
}

function readWxSdkVersion(wxApi: MaybeWxRewardedAdApi): string | undefined {
  try {
    const baseInfo = wxApi.getAppBaseInfo?.();
    if (typeof baseInfo?.SDKVersion === 'string') return baseInfo.SDKVersion;
  } catch {
    // 忽略低版本不支持 getAppBaseInfo 的异常，回退 getSystemInfoSync。
  }
  try {
    const sysInfo = wxApi.getSystemInfoSync?.();
    if (typeof sysInfo?.SDKVersion === 'string') return sysInfo.SDKVersion;
  } catch {
    // 忽略获取系统信息失败。
  }
  return undefined;
}

type ShowPhase = 'initial_show' | 'retrying_load' | 'retrying_show' | 'showing';

function detachRewardedAdListeners(
  ad: WxRewardedVideoAdInstance,
  onClose: (res?: WxRewardedVideoAdCloseResult) => void,
  onError: () => void,
): void {
  try {
    ad.offClose(onClose);
  } catch {
    // 忽略注销异常。
  }
  try {
    ad.offError(onError);
  } catch {
    // 忽略注销异常。
  }
}

function attachAndPlayRewardedAd(ad: WxRewardedVideoAdInstance): Promise<RewardedVideoAdOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let phase: ShowPhase = 'initial_show';

    const finish = (outcome: RewardedVideoAdOutcome) => {
      if (settled) return;
      settled = true;
      detachRewardedAdListeners(ad, onClose, onError);
      resolve(outcome);
    };

    const onClose = (res?: WxRewardedVideoAdCloseResult) => {
      finish(res?.isEnded !== false ? { status: 'completed' } : { status: 'dismissed' });
    };

    const onError = () => {
      if (phase === 'initial_show') return;
      finish({
        status: 'unavailable',
        reason: phase === 'retrying_load' ? 'load_failed' : 'show_failed',
      });
    };

    ad.onClose(onClose);
    ad.onError(onError);

    const retryLoadAndShow = () => {
      phase = 'retrying_load';
      ad.load().then(
        () => {
          if (settled) return;
          phase = 'retrying_show';
          ad.show().then(
            () => {
              phase = 'showing';
            },
            () => {
              finish({ status: 'unavailable', reason: 'show_failed' });
            },
          );
        },
        () => {
          finish({ status: 'unavailable', reason: 'load_failed' });
        },
      );
    };

    ad.show().then(
      () => {
        phase = 'showing';
      },
      () => {
        if (!settled) retryLoadAndShow();
      },
    );
  });
}

function setSsvVerificationData(
  ad: WxRewardedVideoAdInstance,
  options: RewardedVideoAdOptions,
): void {
  try {
    ad.setServerSideVerificationData?.({
      customData: options.adGrantId,
      userId: options.playerId,
    });
  } catch {
    // 忽略低版本或模拟器对 SSV 透传接口的异常，退路模式下仍可正常播放。
  }
}

/**
 * 微信激励视频广告封装：
 * - 按 `adUnitId` 单例复用 `wx.createRewardedVideoAd`；
 * - 校验非空广告位与基础库 `>= 3.10.3`；
 * - 每次播放前透传 SSV `customData` / `userId`，`show()` 失败时自动 `load()` 重试一次并保证清理监听。
 */
export function createWxRewardedVideoAd(
  config?: WxRewardedVideoAdConfig,
): WxRewardedVideoAdAdapter {
  const adCache = new Map<string, WxRewardedVideoAdInstance>();

  const getOrCreateAd = (
    wxApi: MaybeWxRewardedAdApi,
    adUnitId: string,
  ): WxRewardedVideoAdInstance | null => {
    const cached = adCache.get(adUnitId);
    if (cached) return cached;
    if (typeof wxApi.createRewardedVideoAd !== 'function') return null;
    try {
      const created = wxApi.createRewardedVideoAd({ adUnitId });
      adCache.set(adUnitId, created);
      return created;
    } catch {
      return null;
    }
  };

  return {
    isRewardedVideoAdConfigured() {
      const adUnitId = getWxRewardedVideoAdUnitId(config?.adUnitId);
      if (adUnitId.length === 0) return false;
      const wxApi = getWxApi();
      if (typeof wxApi.createRewardedVideoAd !== 'function') return false;
      return isWechatSdkVersionAtLeast(readWxSdkVersion(wxApi), MIN_WX_REWARDED_AD_SDK_VERSION);
    },

    async showRewardedVideoAd(options) {
      const adUnitId = getWxRewardedVideoAdUnitId(config?.adUnitId);
      if (adUnitId.length === 0) {
        return { status: 'unavailable', reason: 'no_unit_id' };
      }
      const wxApi = getWxApi();
      const sdkOk =
        typeof wxApi.createRewardedVideoAd === 'function' &&
        isWechatSdkVersionAtLeast(readWxSdkVersion(wxApi), MIN_WX_REWARDED_AD_SDK_VERSION);
      if (!sdkOk) {
        return { status: 'unavailable', reason: 'sdk_too_old' };
      }
      const ad = getOrCreateAd(wxApi, adUnitId);
      if (!ad) {
        return { status: 'unavailable', reason: 'load_failed' };
      }
      setSsvVerificationData(ad, options);
      return attachAndPlayRewardedAd(ad);
    },
  };
}
